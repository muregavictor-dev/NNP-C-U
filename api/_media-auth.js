import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";

const FIREBASE_PROJECT_ID = "nnp-christian-union";
const FIREBASE_DATABASE_URL =
  "https://nnp-christian-union-default-rtdb.firebaseio.com/";
const OWNER_UID = "lxg9a4sm2Sf92pzdjVhUWrQr6lx2";

let databaseInitialized = false;

function parseServiceAccount() {
  const value = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!value) {
    throw new MediaAuthError(
      "FIREBASE_SERVICE_ACCOUNT_JSON is not configured",
      503,
      "service_unavailable"
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    try {
      parsed = JSON.parse(
        Buffer.from(value, "base64").toString("utf8")
      );
    } catch {
      throw new MediaAuthError(
        "FIREBASE_SERVICE_ACCOUNT_JSON is invalid",
        503,
        "service_unavailable"
      );
    }
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.project_id !== "string" ||
    typeof parsed.private_key !== "string" ||
    typeof parsed.client_email !== "string"
  ) {
    throw new MediaAuthError(
      "FIREBASE_SERVICE_ACCOUNT_JSON is incomplete",
      503,
      "service_unavailable"
    );
  }

  if (parsed.project_id !== FIREBASE_PROJECT_ID) {
    throw new MediaAuthError(
      "The Firebase service account is for the wrong project",
      503,
      "service_unavailable"
    );
  }

  return parsed;
}

function getFirebaseServices() {
  if (!databaseInitialized) {
    const serviceAccount = parseServiceAccount();
    const app = getApps().length
      ? getApps()[0]
      : initializeApp({
          credential: cert(serviceAccount),
          databaseURL: FIREBASE_DATABASE_URL
        });

    databaseInitialized = true;
    return {
      auth: getAuth(app),
      database: getDatabase(app)
    };
  }

  const app = getApps()[0];
  return {
    auth: getAuth(app),
    database: getDatabase(app)
  };
}

export class MediaAuthError extends Error {
  constructor(message, status = 401, code = "unauthorized") {
    super(message);
    this.name = "MediaAuthError";
    this.status = status;
    this.code = code;
  }
}

function getBearerToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== "string") {
    throw new MediaAuthError("Missing Firebase ID token", 401);
  }

  const matches = header.match(/^Bearer ([^\s]+)$/i);
  if (!matches) {
    throw new MediaAuthError("Missing Firebase ID token", 401);
  }

  return matches[1];
}

function normaliseEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export async function authorizeMediaRequest(req) {
  const { auth, database } = getFirebaseServices();
  const token = getBearerToken(req);
  const decoded = await auth.verifyIdToken(token, true);

  if (
    decoded.aud !== FIREBASE_PROJECT_ID ||
    decoded.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`
  ) {
    throw new MediaAuthError(
      "Firebase ID token is for the wrong project",
      401,
      "wrong_project"
    );
  }

  if (!decoded.uid) {
    throw new MediaAuthError("Firebase ID token has no UID", 401);
  }

  const uid = decoded.uid;
  const email = normaliseEmail(decoded.email);

  if (uid === OWNER_UID) {
    return {
      uid,
      email,
      role: "owner",
      profile: {
        active: true,
        role: "owner",
        email
      }
    };
  }

  const snapshot = await database.ref(`adminData/admins/${uid}`).get();
  const profile = snapshot.val();

  if (
    !profile ||
    typeof profile !== "object" ||
    profile.active !== true
  ) {
    throw new MediaAuthError(
      "This account is inactive or is not authorized",
      403,
      "account_inactive"
    );
  }

  if (
    typeof profile.email !== "string" ||
    normaliseEmail(profile.email) !== email
  ) {
    throw new MediaAuthError(
      "The authenticated email does not match the administrator profile",
      403,
      "email_mismatch"
    );
  }

  if (!["admin", "content", "executive"].includes(profile.role)) {
    throw new MediaAuthError(
      "This account does not have media management permission",
      403,
      "role_not_allowed"
    );
  }

  if (
    profile.role === "executive" &&
    (typeof profile.office !== "string" || !profile.office.trim())
  ) {
    throw new MediaAuthError(
      "This executive account has no valid office",
      403,
      "office_required"
    );
  }

  return {
    uid,
    email,
    role: profile.role,
    profile
  };
}

export async function requireMediaAuthorization(req) {
  try {
    return await authorizeMediaRequest(req);
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("auth/")) {
      const requestReference =
        req?.headers?.["x-vercel-id"] || req?.headers?.["x-request-id"];
      const safeCode = /^auth\/[a-z0-9-]+$/.test(error.code)
        ? error.code
        : "auth/unknown";
      const safeReference =
        typeof requestReference === "string" &&
        /^[A-Za-z0-9._:-]{1,128}$/.test(requestReference)
          ? requestReference
          : "unavailable";
      console.error("Firebase ID token verification failed.", {
        code: safeCode,
        requestId: safeReference
      });
    }

    if (error?.code === "auth/id-token-expired") {
      throw new MediaAuthError(
        "Firebase ID token has expired",
        401,
        "token_expired"
      );
    }

    if (
      error?.code === "auth/id-token-revoked" ||
      error?.code === "auth/user-disabled"
    ) {
      throw new MediaAuthError(
        "Firebase account is revoked or disabled",
        401,
        "account_revoked"
      );
    }

    if (
      typeof error?.code === "string" &&
      error.code.startsWith("auth/")
    ) {
      throw new MediaAuthError(
        "Firebase ID token is invalid",
        401,
        "invalid_token"
      );
    }

    throw error;
  }
}

export function sendMediaAuthError(res, error) {
  const status =
    error instanceof MediaAuthError && Number.isInteger(error.status)
      ? error.status
      : 500;
  const code =
    error instanceof MediaAuthError ? error.code : "authorization_failed";
  const message =
    error instanceof MediaAuthError
      ? error.message
      : "Unable to authorize this request";

  return res.status(status).json({
    success: false,
    error: message,
    code
  });
}

export {
  FIREBASE_PROJECT_ID,
  FIREBASE_DATABASE_URL,
  OWNER_UID
};
