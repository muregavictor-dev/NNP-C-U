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
const ALLOWED_FORMATS = new Set(["jpg", "jpeg", "png", "webp"]);
const OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class RequestError extends Error {
  constructor(message, status = 400, code = "invalid_request") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parseBody(req) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    throw new RequestError("Content-Type must be application/json", 415, "unsupported_media_type");
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      throw new RequestError("Invalid JSON body");
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError("Invalid JSON body");
  }
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > 8192) {
    throw new RequestError("Request body is too large", 413, "body_too_large");
  }
  return body;
}

function validateMetadata(body) {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description =
    typeof body.description === "string" ? body.description.trim() : "";

  if (!title || title.length > 160) {
    throw new RequestError("Title must be between 1 and 160 characters");
  }
  if (description.length > 2000) {
    throw new RequestError("Description must be at most 2000 characters");
  }
  if (body.published !== undefined && typeof body.published !== "boolean") {
    throw new RequestError("Published must be a boolean");
  }

  return {
    title,
    description,
    published: body.published === true
  };
}

function getCloudinaryContext(asset) {
  const custom = asset?.context?.custom;
  if (custom && typeof custom === "object") return custom;

  if (typeof asset?.context === "string") {
    return Object.fromEntries(
      asset.context.split("|").map((part) => {
        const separator = part.indexOf("=");
        return separator < 0
          ? [part, ""]
          : [part.slice(0, separator), part.slice(separator + 1)];
      })
    );
  }
  return {};
}

function validateCloudinaryUrl(value, cloudName, publicId, format) {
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
    url.password
  ) {
    return false;
  }

  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  return path.startsWith(`/${cloudName}/image/upload/`) &&
    path.endsWith(`/${publicId}.${format}`);
}

function isInManagedFolder(asset) {
  const assetFolder = asset?.asset_folder;
  const legacyFolder = asset?.folder;
  return assetFolder === CLOUDINARY_FOLDER || legacyFolder === CLOUDINARY_FOLDER;
}

function getDatabaseInstance() {
  const app = getApps()[0];
  if (!app) throw new Error("Firebase Admin is not initialized");
  return getDatabase(app);
}

function respondError(res, error) {
  if (error instanceof MediaAuthError) {
    return sendMediaAuthError(res, error);
  }
  const status = Number.isInteger(error?.status) ? error.status : 500;
  return res.status(status).json({
    success: false,
    error: error instanceof RequestError
      ? error.message
      : "Unable to confirm image upload",
    code: error?.code || "upload_confirmation_failed"
  });
}

async function cleanupAsset(cloudinary, publicId) {
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      invalidate: true,
      resource_type: "image",
      type: "upload"
    });
    return result?.result === "ok" || result?.result === "not found";
  } catch {
    return false;
  }
}

function setRequestId(req, res) {
  const vercelId = req.headers["x-vercel-id"];
  const requestId =
    typeof vercelId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(vercelId)
      ? vercelId
      : randomUUID();
  res.setHeader("X-Request-ID", requestId);
  return requestId;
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

  let cloudinary;
  let publicId;
  let ownedAssetVerified = false;
  try {
    const user = await requireMediaAuthorization(req);
    const body = parseBody(req);
    const metadata = validateMetadata(body);
    const { cloudName } = getPublicCloudinaryConfig();
    cloudinary = configureCloudinary();

    const operationId = String(body.operationId || "");
    const uploadNonce = String(body.uploadNonce || "");
    const timestamp = Number(body.timestamp);
    publicId = String(body.publicId || "");
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (!OPERATION_ID_PATTERN.test(operationId)) {
      throw new RequestError("Invalid upload operation ID");
    }
    if (
      publicId !== operationId ||
      !/^[0-9a-f]{48}$/i.test(uploadNonce) ||
      !Number.isInteger(timestamp) ||
      timestamp > nowSeconds + 120 ||
      nowSeconds - timestamp > 3600
    ) {
      throw new RequestError("Upload operation is invalid or expired", 403, "invalid_upload_operation");
    }

    const asset = await cloudinary.api.resource(publicId, {
      resource_type: "image",
      type: "upload",
      context: true
    });
    const context = getCloudinaryContext(asset);
    const assetTimestamp = Date.parse(asset?.created_at) / 1000;

    if (
      asset?.public_id !== publicId ||
      asset?.resource_type !== "image" ||
      typeof asset?.asset_id !== "string" ||
      !isInManagedFolder(asset) ||
      !Number.isFinite(assetTimestamp) ||
      assetTimestamp < timestamp - 300 ||
      assetTimestamp > nowSeconds + 300 ||
      context.operation_id !== operationId ||
      context.uploader_uid !== user.uid ||
      context.upload_nonce !== uploadNonce ||
      !validateCloudinaryUrl(asset?.secure_url, cloudName, publicId, asset.format)
    ) {
      return res.status(403).json({
        success: false,
        error: "Cloudinary asset does not match this authorized upload",
        code: "asset_operation_mismatch",
        operationId,
        publicId
      });
    }
    ownedAssetVerified = true;

    if (
      !ALLOWED_FORMATS.has(String(asset?.format || "").toLowerCase()) ||
      !Number.isSafeInteger(asset?.bytes) ||
      asset.bytes < 1 ||
      asset.bytes > MAX_FILE_SIZE_BYTES
    ) {
      const cleaned = await cleanupAsset(cloudinary, publicId);
      return res.status(422).json({
        success: false,
        error: cleaned
          ? "Uploaded image format or size is not allowed; asset was removed"
          : "Uploaded image format or size is not allowed; cleanup is required",
        code: cleaned ? "asset_validation_failed" : "asset_cleanup_required",
        operationId,
        publicId
      });
    }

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
      cloudinaryPublicId: asset.public_id,
      cloudinaryAssetId: asset.asset_id
    };
    const resourceRef = database.ref(`adminData/resources/${operationId}`);
    const result = await resourceRef.transaction((current) => {
      if (current === null) return resource;
      return;
    });
    const saved = result.snapshot.val();
    const sameAsset =
      saved?.cloudinaryPublicId === asset.public_id &&
      saved?.cloudinaryAssetId === asset.asset_id;

    if (!result.committed && !sameAsset) {
      const cleaned = await cleanupAsset(cloudinary, publicId);
      return res.status(cleaned ? 409 : 502).json({
        success: false,
        error: cleaned
          ? "Resource ID is already in use"
          : "Resource ID collision; uploaded asset cleanup is required",
        code: cleaned ? "resource_id_conflict" : "asset_cleanup_required",
        operationId,
        publicId
      });
    }

    return res.status(200).json({
      success: true,
      resourceId: operationId,
      duplicate: !result.committed
    });
  } catch (error) {
    if (error instanceof MediaAuthError || error instanceof RequestError) {
      return respondError(res, error);
    }

    if (ownedAssetVerified && publicId && cloudinary) {
      const cleaned = await cleanupAsset(cloudinary, publicId);
      if (!cleaned) {
        console.error("Image upload confirmation failed; asset cleanup is required.", requestId);
        return res.status(502).json({
          success: false,
          error: "Could not save the image record; asset cleanup is required",
          code: "asset_cleanup_required",
          publicId
        });
      }
    }

    console.error("Image upload confirmation failed.", requestId);
    return respondError(res, error);
  }
}
