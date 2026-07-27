import { SignJWT } from "jose";
import {
  JWT_AUDIENCE,
  JWT_ISSUER,
  JWT_SUBJECT,
  verifyAccessToken
} from "../src/auth/jwt.js";

const secret = new Uint8Array(Buffer.alloc(32, 7));

async function token(options: {
  lifetime?: number;
  algorithm?: "HS256" | "HS384";
  issuer?: string;
} = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: options.algorithm ?? "HS256" })
    .setIssuer(options.issuer ?? JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setSubject(JWT_SUBJECT)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + (options.lifetime ?? 30))
    .sign(secret);
}

describe("verifyAccessToken", () => {
  it("accepts the required HS256 claims", async () => {
    const payload = await verifyAccessToken(await token(), secret);
    expect(payload.iss).toBe(JWT_ISSUER);
    expect(payload.aud).toBe(JWT_AUDIENCE);
  });

  it("rejects tokens whose requested lifetime exceeds 30 seconds", async () => {
    await expect(verifyAccessToken(await token({ lifetime: 31 }), secret)).rejects.toMatchObject({
      statusCode: 401,
      code: "INVALID_TOKEN"
    });
  });

  it("rejects another HMAC algorithm", async () => {
    await expect(
      verifyAccessToken(await token({ algorithm: "HS384" }), secret)
    ).rejects.toMatchObject({ statusCode: 401, code: "INVALID_TOKEN" });
  });

  it("rejects the wrong issuer", async () => {
    await expect(
      verifyAccessToken(await token({ issuer: "someone-else" }), secret)
    ).rejects.toMatchObject({ statusCode: 401, code: "INVALID_TOKEN" });
  });
});
