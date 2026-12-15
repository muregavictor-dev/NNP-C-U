
import { randomUUID } from "node:crypto";
import { getApps } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import {
  requireMediaAuthorization,
  MediaAuthError,
  sendMediaAuthError
} from "./_media-auth.js";
import {
  configureCloudinary,
  getPublicCloudinaryConfig
} from "./_media-cloudinary.js";

const CLOUDINARY_FOLDER = "NNP-CU/Media";
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

const ALLOWED_FORMATS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp"
]);

const OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class RequestError extends Error {
  constructor(message, status = 400, code = "invalid_request") {
    super(message);
    this.name = "RequestError";
    this.status = status;
    this.code = code;
  }
}

function setRequestId(req, res) {
  const vercelId = req.headers["x-vercel-id"];

  const requestId =
    typeof vercelId === "string" &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(vercelId)
      ? vercelId
      : randomUUID();

  res.setHeader("X-Request-ID", requestId);
  return requestId;
}

function parseBody(req) {
  const contentType = String(
    req.headers["content-type"] || ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    throw new RequestError(
      "Content-Type must be application/json",
      415,
      "unsupported_media_type"
    );
  }

  let body = req.body;

  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      throw new RequestError("Invalid JSON body");
    }
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    throw new RequestError("Invalid JSON body");
  }

  if (
    Buffer.byteLength(JSON.stringify(body), "utf8") > 8192
  ) {
    throw new RequestError(
      "Request body is too large",
      413,
      "body_too_large"
    );
  }

  return body;
}

function validateMetadata(body) {
  const title =
    typeof body.title === "string"
      ? body.title.trim()
      : "";

  const description =
    typeof body.description === "string"
      ? body.description.trim()
      : "";

  if (!title || title.length > 160) {
    throw new RequestError(
      "Title must be between 1 and 160 characters"
    );
  }

  if (description.length > 2000) {
    throw new RequestError(
      "Description must be at most 2000 characters"
    );
  }

  if (
    body.published !== undefined &&
    typeof body.published !== "boolean"
  ) {
    throw new RequestError(
      "Published must be a boolean"
    );
  }

  return {
    title,
    description,
    published: body.published === true
  };
}

function getCloudinaryContext(asset) {
  const custom = asset?.context?.custom;

  if (
    custom &&
    typeof custom === "object" &&
    !Array.isArray(custom)
  ) {
    return custom;
  }

  if (typeof asset?.context === "string") {
    return Object.fromEntries(
      asset.context.split("|").map((part) => {
        const separator = part.indexOf("=");

        return separator < 0
          ? [part, ""]
          : [
              part.slice(0, separator),
              part.slice(separator + 1)
            ];
      })
    );
  }

  return {};
}

function isInManagedFolder(asset) {
  return (
    asset?.asset_folder === CLOUDINARY_FOLDER ||
    asset?.folder === CLOUDINARY_FOLDER
  );
}

function validateCloudinaryUrl(
  value,
  cloudName,
  actualPublicId,
  format
) {
  let url;

  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !== "res.cloudinary.com" ||
    url.username ||
    url.password ||
    url.port
  ) {
    return false;
  }

  let path;

  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }

  const expectedSuffix =
    `/${actualPublicId}.${String(format).toLowerCase()}`;

  return (
    path.startsWith(`/${cloudName}/image/upload/`) &&
    path.endsWith(expectedSuffix)
  );
}

function getDatabaseInstance() {
  const app = getApps()[0];

  if (!app) {
    throw new Error(
      "Firebase Admin is not initialized"
    );
  }

  return getDatabase(app);
}

function respondError(res, error) {
  if (error instanceof MediaAuthError) {
    return sendMediaAuthError(res, error);
  }

  const status = Number.isInteger(error?.status)
    ? error.status
    : 500;

  return res.status(status).json({
    success: false,
    error:
      error instanceof RequestError
        ? error.message
        : "Unable to confirm image upload",
    code: error?.code || "upload_confirmation_failed"
  });
}

function getErrorDetails(error) {
  const nested =
    error?.error ||
    error?.response?.error ||
    error?.response?.body?.error ||
    null;

  const messageCandidates = [
    error?.message,
    error?.error?.message,
    error?.response?.error?.message,
    error?.response?.body?.error?.message
  ];

  const codeCandidates = [
    error?.code,
    error?.error?.code,
    error?.response?.error?.code
  ];

  const message = messageCandidates.find(
    (value) => typeof value === "string" && value.length
  );

  const code = codeCandidates.find(
    (value) =>
      typeof value === "string" ||
      typeof value === "number"
  );

  return {
    errorName: error?.name || "UnknownError",
    errorCode: code ?? "unavailable",
    errorMessage: message
      ? message.slice(0, 500)
      : "No error message",
    httpCode:
      error?.http_code ??
      error?.statusCode ??
      error?.status ??
      error?.response?.status ??
      null,
    nestedError: nested && typeof nested === "object"
      ? {
          message:
            typeof nested.message === "string"
              ? nested.message.slice(0, 300)
              : undefined,
          code: nested.code
        }
      : null
  };
}

/*
 * FIX:
 * Cloudinary's SDK may return "Resource not found"
 * without exposing an HTTP 404 status.
 *
 * Recognize that message so findCloudinaryAsset()
 * continues to the folder-prefixed public ID candidate.
 */
function isCloudinaryNotFound(error) {
  const details = getErrorDetails(error);

  const messages = [
    error?.message,
    error?.error?.message,
    error?.response?.error?.message,
    error?.response?.body?.error?.message,
    details.errorMessage,
    details.nestedError?.message
  ];

  const isNotFoundMessage = messages.some(
    (message) =>
      typeof message === "string" &&
      /resource\s+not\s+found|not\s+found/i.test(message)
  );

  return (
    Number(details.httpCode) === 404 ||
    Number(error?.http_code) === 404 ||
    Number(error?.statusCode) === 404 ||
    Number(error?.status) === 404 ||
    Number(error?.response?.status) === 404 ||
    isNotFoundMessage
  );
}

async function findCloudinaryAsset(
  cloudinary,
  operationId,
  requestId
) {
  const possiblePublicIds = [
    operationId,
    `${CLOUDINARY_FOLDER}/${operationId}`
  ];

  let lastNotFoundError = null;

  for (const candidate of possiblePublicIds) {
    try {
      const asset = await cloudinary.api.resource(
        candidate,
        {
          resource_type: "image",
          type: "upload",
          context: true
        }
      );

      if (asset && typeof asset === "object") {
        return asset;
      }

      throw new Error(
        "Cloudinary returned an empty resource response"
      );

    } catch (error) {
      const details = getErrorDetails(error);

      console.error(
        "Cloudinary resource lookup diagnostic:",
        {
          requestId,
          candidate,
          ...details
        }
      );

      if (isCloudinaryNotFound(error)) {
        lastNotFoundError = error;
        continue;
      }

      throw error;
    }
  }

  if (lastNotFoundError) {
    throw new RequestError(
      "The uploaded image could not be found in Cloudinary",
      404,
      "cloudinary_asset_not_found"
    );
  }

  throw new RequestError(
    "The uploaded image could not be found in Cloudinary",
    404,
    "cloudinary_asset_not_found"
  );
}

async function cleanupAsset(
  cloudinary,
  actualPublicId
) {
  try {
    const result = await cloudinary.uploader.destroy(
      actualPublicId,
      {
        invalidate: true,
        resource_type: "image",
        type: "upload"
      }
    );

    return (
      result?.result === "ok" ||
      result?.result === "not found"
    );
  } catch (error) {
    console.error(
      "Cloudinary asset cleanup diagnostic:",
      getErrorDetails(error)
    );

    return false;
  }
}

function logDiagnostic(
  requestId,
  stage,
  error,
  extra = {}
) {
  console.error(
    "Media upload confirmation failed.",
    {
      requestId,
      stage,
      ...getErrorDetails(error),
      ...extra
    }
  );
}

export default async function handler(req, res) {
  const requestId = setRequestId(req, res);

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
      code: "method_not_allowed"
    });
  }

  let cloudinary = null;
  let actualPublicId = null;
  let ownedAssetVerified = false;
  let databaseTransactionStarted = false;
  let stage = "authorization";
  let operationId = null;

  try {
    const user = await requireMediaAuthorization(req);

    stage = "request_validation";

    const body = parseBody(req);
    const metadata = validateMetadata(body);

    operationId = String(body.operationId || "");

    const uploadNonce = String(
      body.uploadNonce || ""
    );

    const timestamp = Number(body.timestamp);

    const suppliedPublicId = String(
      body.publicId || ""
    );

    const nowSeconds = Math.floor(
      Date.now() / 1000
    );

    if (!OPERATION_ID_PATTERN.test(operationId)) {
      throw new RequestError(
        "Invalid upload operation ID"
      );
    }

    if (
      suppliedPublicId !== operationId ||
      !/^[0-9a-f]{48}$/i.test(uploadNonce) ||
      !Number.isInteger(timestamp) ||
      timestamp > nowSeconds + 120 ||
      nowSeconds - timestamp > 3600
    ) {
      throw new RequestError(
        "Upload operation is invalid or expired",
        403,
        "invalid_upload_operation"
      );
    }

    stage = "cloudinary_initialization";

    const { cloudName } = getPublicCloudinaryConfig();

    cloudinary = configureCloudinary();

    stage = "cloudinary_asset_lookup";

    const asset = await findCloudinaryAsset(
      cloudinary,
      operationId,
      requestId
    );

    actualPublicId = asset.public_id;

    stage = "cloudinary_asset_verification";

    const context = getCloudinaryContext(asset);

    const assetTimestamp =
      Date.parse(asset?.created_at) / 1000;

    const assetFormat = String(
      asset?.format || ""
    ).toLowerCase();

    const validPublicId =
      asset?.public_id === operationId ||
      asset?.public_id ===
        `${CLOUDINARY_FOLDER}/${operationId}`;

    const validUrl = validateCloudinaryUrl(
      asset?.secure_url,
      cloudName,
      actualPublicId,
      assetFormat
    );

    if (
      !validPublicId ||
      asset?.resource_type !== "image" ||
      typeof asset?.asset_id !== "string" ||
      !asset.asset_id ||
      !isInManagedFolder(asset) ||
      !Number.isFinite(assetTimestamp) ||
      assetTimestamp < timestamp - 300 ||
      assetTimestamp > nowSeconds + 300 ||
      context.operation_id !== operationId ||
      context.uploader_uid !== user.uid ||
      context.upload_nonce !== uploadNonce ||
      !validUrl
    ) {
      logDiagnostic(
        requestId,
        stage,
        new Error(
          "Cloudinary asset verification failed"
        ),
        {
          operationId,
          publicId: actualPublicId,
          folder:
            asset?.asset_folder ||
            asset?.folder ||
            null,
          resourceType:
            asset?.resource_type || null
        }
      );

      return res.status(403).json({
        success: false,
        error:
          "Cloudinary asset does not match this authorized upload",
        code: "asset_operation_mismatch",
        operationId
      });
    }

    ownedAssetVerified = true;

    stage = "asset_policy_validation";

    if (
      !ALLOWED_FORMATS.has(assetFormat) ||
      !Number.isSafeInteger(asset?.bytes) ||
      asset.bytes < 1 ||
      asset.bytes > MAX_FILE_SIZE_BYTES
    ) {
      const cleaned = await cleanupAsset(
        cloudinary,
        actualPublicId
      );

      if (!cleaned) {
        logDiagnostic(
          requestId,
          stage,
          new Error(
            "Rejected asset cleanup failed"
          ),
          {
            operationId,
            publicId: actualPublicId
          }
        );
      }

      return res.status(422).json({
        success: false,
        error: cleaned
          ? "Uploaded image format or size is not allowed; asset was removed"
          : "Uploaded image format or size is not allowed; cleanup is required",
        code: cleaned
          ? "asset_validation_failed"
          : "asset_cleanup_required",
        operationId
      });
    }

    stage = "firebase_database_initialization";

    const database = getDatabaseInstance();

    const createdAt = Date.now();

    const resource = {
      title: metadata.title,
      type: "Photo",
      url: asset.secure_url,
      description: metadata.description,
      published: metadata.published,
      createdAt,
      createdBy: user.uid,
      updatedAt: createdAt,
      updatedBy: user.uid,
      cloudinaryPublicId: actualPublicId,
      cloudinaryAssetId: asset.asset_id
    };

    const resourceRef = database.ref(
      `adminData/resources/${operationId}`
    );

    stage = "firebase_resource_transaction";

    databaseTransactionStarted = true;

    const result = await resourceRef.transaction(
      (current) => {
        if (current === null) {
          return resource;
        }

        return;
      }
    );

    const saved = result.snapshot.val();

    const sameAsset =
      saved?.cloudinaryPublicId === actualPublicId &&
      saved?.cloudinaryAssetId === asset.asset_id;

    if (!result.committed && !sameAsset) {
      const cleaned = await cleanupAsset(
        cloudinary,
        actualPublicId
      );

      return res.status(cleaned ? 409 : 502).json({
        success: false,
        error: cleaned
          ? "Resource ID is already in use"
          : "Resource ID collision; uploaded asset cleanup is required",
        code: cleaned
          ? "resource_id_conflict"
          : "asset_cleanup_required",
        operationId
      });
    }

    return res.status(200).json({
      success: true,
      resourceId: operationId,
      duplicate: !result.committed
    });

  } catch (error) {
    if (
      error instanceof MediaAuthError ||
      error instanceof RequestError
    ) {
      return respondError(res, error);
    }

    logDiagnostic(
      requestId,
      stage,
      error,
      {
        operationId: operationId || undefined,
        publicId: actualPublicId || undefined
      }
    );

    /*
     * Do not remove the Cloudinary image if a Firebase
     * transaction has started. Its final commit status
     * may be unknown if the network request failed.
     */
    if (
      ownedAssetVerified &&
      !databaseTransactionStarted &&
      actualPublicId &&
      cloudinary
    ) {
      const cleaned = await cleanupAsset(
        cloudinary,
        actualPublicId
      );

      if (!cleaned) {
        return res.status(502).json({
          success: false,
          error:
            "Image confirmation failed; asset cleanup is required",
          code: "asset_cleanup_required"
        });
      }
    }

    return respondError(res, error);
  }
}
