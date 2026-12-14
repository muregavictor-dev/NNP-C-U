import { v2 as cloudinary } from "cloudinary";

let configured = false;

function readEnvironment() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error("Cloudinary environment configuration is incomplete");
  }

  return {
    cloudName,
    apiKey,
    apiSecret
  };
}

export function configureCloudinary() {
  if (!configured) {
    const environment = readEnvironment();
    cloudinary.config({
      cloud_name: environment.cloudName,
      api_key: environment.apiKey,
      api_secret: environment.apiSecret,
      secure: true
    });
    configured = true;
  }

  return cloudinary;
}

export function getCloudinaryConfigStatus() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  return {
    configured: Boolean(cloudName && apiKey && apiSecret),
    cloudName: cloudName || null,
    apiKeyConfigured: Boolean(apiKey)
  };
}

export function getPublicCloudinaryConfig() {
  const environment = readEnvironment();

  return {
    cloudName: environment.cloudName,
    apiKey: environment.apiKey
  };
}

export { cloudinary };
