import { randomBytes, randomUUID } from "node:crypto";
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
const ALLOWED_FORMATS = "jpg,jpeg,png,webp";

async function getEnforcedUploadPreset(cloudinary) {
  const presetName = process.env.CLOUDINARY_UPLOAD_PRESET?.trim();
  if (!presetName) {
    throw new Error("Cloudinary media upload preset is not configured");
  }

  const preset = await cloudinary.api.upload_preset(presetName);
  if (
    !preset ||
    typeof preset !== "object" ||
    typeof preset.unsigned !== "boolean" ||
    preset.unsigned !== false
  ) {
    throw new Error("Cloudinary media upload preset is missing or is not signed");
  }

  return presetName;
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

function respondError(res, error) {
  if (error instanceof MediaAuthError) {
    return sendMediaAuthError(res, error);
  }

  const status = Number.isInteger(error?.status) ? error.status : 500;
  return res.status(status).json({
    success: false,
    error: error?.publicMessage || "Unable to prepare image upload",
    code: error?.code || "upload_signing_failed"
  });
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

  try {
    const user = await requireMediaAuthorization(req);
    const cloudinary = configureCloudinary();
    const { cloudName, apiKey } = getPublicCloudinaryConfig();
    const uploadPreset = await getEnforcedUploadPreset(cloudinary);
    const operationId = randomUUID();
    const uploadNonce = randomBytes(24).toString("hex");
    const timestamp = Math.floor(Date.now() / 1000);
    const publicId = operationId;
    const context =
      `operation_id=${operationId}|uploader_uid=${user.uid}|upload_nonce=${uploadNonce}`;
    const signedParams = {
      allowed_formats: ALLOWED_FORMATS,
      context,
      folder: CLOUDINARY_FOLDER,
      overwrite: false,
      public_id: publicId,
      timestamp,
      upload_preset: uploadPreset,
      unique_filename: false
    };

    const signature = cloudinary.utils.api_sign_request(
      signedParams,
      process.env.CLOUDINARY_API_SECRET
    );

    return res.status(200).json({
      success: true,
      cloudName,
      apiKey,
      uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`,
      signedParams,
      signature,
      operationId,
      uploadNonce,
      maxFileSizeBytes: MAX_FILE_SIZE_BYTES
    });
  } catch (error) {
    if (error instanceof MediaAuthError) {
      return respondError(res, error);
    }

    if (
      error?.message === "Cloudinary environment configuration is incomplete"
    ) {
      return res.status(503).json({
        success: false,
        error: "Image uploads are not configured",
        code: "cloudinary_not_configured"
      });
    }

    if (
      error?.message === "Cloudinary media upload preset is not configured" ||
      error?.message === "Cloudinary media upload preset is missing or is not signed"
    ) {
      console.error("Media upload preset is missing or misconfigured.", requestId);
      return res.status(503).json({
        success: false,
        error: "Image uploads are not configured with a signed preset",
        code: "cloudinary_upload_policy_not_configured"
      });
    }

    console.error("Media upload signing failed.", requestId);
    return respondError(res, error);
  }
}
