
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

const PUBLIC_ID_PATTERN =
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError("Invalid JSON body");
  }

  if (Buffer.byteLength(JSON.stringify(body), "utf8") > 1024) {
    throw new RequestError(
      "Request body is too large",
      413,
      "body_too_large"
    );
  }

  return body;
}

function getDatabaseInstance() {
  const app = getApps()[0];

  if (!app) {
    throw new Error("Firebase Admin is not initialized");
  }

  return getDatabase(app);
}

function validCloudinaryUrl(value, cloudName, publicId) {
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

  const escapedPublicId = publicId.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

  const expectedAssetPath = new RegExp(
    `/${escapedPublicId}\\.(?:jpe?g|png|webp)$`,
    "i"
  );

  return (
    path.startsWith(`/${cloudName}/image/upload/`) &&
    expectedAssetPath.test(path)
  );
}

function getAssetFolder(asset) {
  return (
    asset?.asset_folder === CLOUDINARY_FOLDER ||
    asset?.folder === CLOUDINARY_FOLDER
  );
}

function isNotFound(error) {
  const messages = [
    error?.message,
    error?.error?.message,
    error?.response?.error?.message,
    error?.response?.body?.error?.message
  ];

  return (
    Number(error?.http_code) === 404 ||
    Number(error?.error?.http_code) === 404 ||
    Number(error?.statusCode) === 404 ||
    Number(error?.status) === 404 ||
    messages.some(
      (message) =>
        typeof message === "string" &&
        /resource\s+not\s+found|not\s+found/i.test(message)
    )
  );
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
        : "Unable to delete image",
    code: error?.code || "image_deletion_failed"
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
      code: "method_not_allowed"
    });
  }

  try {
    const user = await requireMediaAuthorization(req);

    const body = parseBody(req);

    const resourceId = String(body.resourceId || "");

    if (!PUBLIC_ID_PATTERN.test(resourceId)) {
      throw new RequestError("Invalid resource ID");
    }

    const database = getDatabaseInstance();

    const resourceRef = database.ref(
      `adminData/resources/${resourceId}`
    );

    const snapshot = await resourceRef.get();

    const record = snapshot.val();

    if (!record || typeof record !== "object") {
      return res.status(404).json({
        success: false,
        error: "Media record was not found",
        code: "resource_not_found"
      });
    }

    const publicId = record.cloudinaryPublicId;
    const assetId = record.cloudinaryAssetId;
    const originalUrl = record.url;
    const alreadyPending = record.pendingDeletion === true;

    const { cloudName } = getPublicCloudinaryConfig();

    /*
     * FIX:
     * Firebase resource IDs remain UUIDs.
     * Cloudinary public IDs include the managed folder.
     */
    const expectedPublicId =
      `${CLOUDINARY_FOLDER}/${resourceId}`;

    if (
      String(record.type || "").toLowerCase() !== "photo" ||
      typeof publicId !== "string" ||
      publicId !== expectedPublicId ||
      typeof assetId !== "string" ||
      !assetId ||
      !validCloudinaryUrl(
        originalUrl,
        cloudName,
        expectedPublicId
      )
    ) {
      return res.status(409).json({
        success: false,
        error: "This record is not a verified NNP CU Cloudinary photo",
        code: "not_cloudinary_photo"
      });
    }

    const marked = await resourceRef.transaction((current) => {
      if (
        !current ||
        current.cloudinaryPublicId !== publicId ||
        current.cloudinaryAssetId !== assetId ||
        current.url !== originalUrl
      ) {
        return;
      }

      return {
        ...current,
        pendingDeletion: true,
        deletionWasPublished:
          current.pendingDeletion === true
            ? current.deletionWasPublished === true
            : current.published === true,
        published: false,
        deletionStartedAt:
          current.deletionStartedAt || Date.now(),
        deletionStartedBy:
          current.deletionStartedBy || user.uid,
        updatedAt: Date.now(),
        updatedBy: user.uid
      };
    });

    if (!marked.committed) {
      return res.status(409).json({
        success: false,
        error: "Media record changed before deletion could begin; retry",
        code: "resource_changed"
      });
    }

    const cloudinary = configureCloudinary();

    let asset;

    try {
      asset = await cloudinary.api.resource(publicId, {
        resource_type: "image",
        type: "upload"
      });
    } catch (error) {
      if (!(alreadyPending && isNotFound(error))) {
        console.error(
          "Cloudinary asset verification failed during deletion.",
          {
            resourceId,
            publicId,
            errorName: error?.name,
            errorMessage: error?.message,
            httpCode: error?.http_code || null
          }
        );

        return res.status(isNotFound(error) ? 409 : 502).json({
          success: false,
          error: isNotFound(error)
            ? "Cloudinary image was not found; record remains hidden for safe retry"
            : "Could not verify Cloudinary image; record remains hidden for retry",
          code: isNotFound(error)
            ? "cloudinary_asset_not_found"
            : "cloudinary_verification_failed",
          resourceId
        });
      }
    }

    if (asset) {
      if (
        asset.public_id !== publicId ||
        asset.asset_id !== assetId ||
        asset.resource_type !== "image" ||
        !getAssetFolder(asset) ||
        !validCloudinaryUrl(
          asset.secure_url,
          cloudName,
          publicId
        ) ||
        asset.secure_url !== originalUrl
      ) {
        return res.status(409).json({
          success: false,
          error: "Cloudinary asset does not match the stored media record; record remains hidden",
          code: "cloudinary_asset_mismatch",
          resourceId
        });
      }

      let destroyed;

      try {
        destroyed = await cloudinary.uploader.destroy(
          publicId,
          {
            invalidate: true,
            resource_type: "image",
            type: "upload"
          }
        );
      } catch (error) {
        console.error(
          "Cloudinary image deletion failed.",
          {
            resourceId,
            publicId,
            errorName: error?.name,
            errorMessage: error?.message,
            httpCode: error?.http_code || null
          }
        );

        return res.status(502).json({
          success: false,
          error: "Cloudinary image could not be deleted; record remains hidden for retry",
          code: "cloudinary_deletion_failed",
          resourceId
        });
      }

      if (
        destroyed?.result !== "ok" &&
        destroyed?.result !== "not found"
      ) {
        return res.status(502).json({
          success: false,
          error: "Cloudinary image could not be deleted; record remains hidden for retry",
          code: "cloudinary_deletion_failed",
          resourceId
        });
      }
    }

    try {
      const removed = await resourceRef.transaction((current) => {
        if (!current) {
          return null;
        }

        if (
          current.cloudinaryPublicId === publicId &&
          current.cloudinaryAssetId === assetId
        ) {
          return null;
        }

        return {
          ...current,
          pendingDeletion: true,
          published: false,
          cloudinaryDeletionRecovery: {
            publicId,
            assetId,
            completedAt: Date.now()
          },
          updatedAt: Date.now(),
          updatedBy: user.uid
        };
      });

      if (!removed.committed || removed.snapshot.val() !== null) {
        return res.status(409).json({
          success: false,
          error: "Cloudinary image was deleted; the hidden Firebase record requires recovery",
          code: "recovery_record_changed",
          resourceId
        });
      }
    } catch (error) {
      console.error(
        "Cloudinary image was deleted but Firebase cleanup failed.",
        resourceId
      );

      try {
        await resourceRef.transaction((current) => {
          if (!current) {
            return null;
          }

          return {
            ...current,
            pendingDeletion: true,
            published: false,
            cloudinaryDeletionRecovery: {
              publicId,
              assetId,
              completedAt: Date.now()
            },
            updatedAt: Date.now(),
            updatedBy: user.uid
          };
        });
      } catch {
        console.error(
          "Could not restore the hidden Firebase recovery record.",
          resourceId
        );
      }

      return res.status(502).json({
        success: false,
        error: "Cloudinary image was deleted; Firebase recovery is required",
        code: "database_cleanup_failed",
        resourceId
      });
    }

    return res.status(200).json({
      success: true,
      resourceId,
      duplicate: alreadyPending && !asset
    });

  } catch (error) {
    if (
      error instanceof MediaAuthError ||
      error instanceof RequestError
    ) {
      return respondError(res, error);
    }

    console.error(
      "Media deletion failed.",
      error?.code || error?.name
    );

    return respondError(res, error);
  }
}
