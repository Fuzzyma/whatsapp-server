import { errors, jwtVerify, type JWTPayload } from "jose";
import { AppError } from "../lib/errors.js";

export const JWT_ISSUER = "whatsapp-api-client";
export const JWT_AUDIENCE = "whatsapp-api";
export const JWT_SUBJECT = "trusted-client";
export const JWT_MAX_LIFETIME_SECONDS = 30;
export const JWT_CLOCK_TOLERANCE_SECONDS = 5;

export async function verifyAccessToken(
  token: string,
  secret: Uint8Array,
  now = new Date()
): Promise<JWTPayload> {
  try {
    const result = await jwtVerify(token, secret, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      subject: JWT_SUBJECT,
      clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
      currentDate: now,
      requiredClaims: ["iss", "aud", "sub", "iat", "nbf", "exp"]
    });
    const { iat, nbf, exp } = result.payload;
    if (
      typeof iat !== "number" ||
      typeof nbf !== "number" ||
      typeof exp !== "number" ||
      exp <= iat ||
      exp - iat > JWT_MAX_LIFETIME_SECONDS ||
      nbf < iat - JWT_CLOCK_TOLERANCE_SECONDS ||
      nbf > exp
    ) {
      throw new AppError(401, "INVALID_TOKEN", "JWT claim window is invalid");
    }
    return result.payload;
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof errors.JOSEError) {
      throw new AppError(401, "INVALID_TOKEN", "Access token is invalid or expired");
    }
    throw error;
  }
}

export function extractBearerToken(header: string | undefined): string {
  if (!header) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "Bearer token is required");
  }
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match?.[1]) {
    throw new AppError(
      401,
      "INVALID_AUTHORIZATION",
      "Authorization must use the Bearer scheme"
    );
  }
  return match[1];
}
