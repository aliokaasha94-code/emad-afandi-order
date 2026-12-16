import { createHash, createHmac, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";

export const STAFF_COOKIE_NAME = "emad_staff_session";
export const STAFF_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours

export interface StaffSessionPayload {
  sub: "staff";
  iat: number;
  exp: number;
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function b64urlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Buffer | null {
  if (!s || !B64URL_RE.test(s)) return null;
  let padded = s.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) padded += "=";
  return Buffer.from(padded, "base64");
}

function getStaffAuthSecret(): string | null {
  const secret = process.env.STAFF_AUTH_SECRET?.trim();
  return secret ? secret : null;
}

function getStaffPasscode(): string | null {
  const passcode = process.env.STAFF_PASSCODE?.trim();
  return passcode ? passcode : null;
}

export function isStaffAuthConfigured(): boolean {
  return Boolean(getStaffAuthSecret() && getStaffPasscode());
}

/**
 * Compare two strings in constant time by hashing both to fixed 32-byte digests
 * before calling crypto.timingSafeEqual.
 */
function constantTimeStringEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function verifyStaffPasscode(candidate: string): boolean {
  const expected = getStaffPasscode();
  if (!expected || !candidate) return false;
  return constantTimeStringEqual(candidate, expected);
}

/**
 * Create an HMAC-SHA256 signed staff session token: <payloadB64Url>.<sigB64Url>
 * Fails closed (throws) when STAFF_AUTH_SECRET is not configured.
 */
export function signStaffSession(ttlSeconds = STAFF_SESSION_TTL_SECONDS): string {
  const secret = getStaffAuthSecret();
  if (!secret) {
    throw new Error("STAFF_AUTH_SECRET is not configured");
  }
  const now = Math.floor(Date.now() / 1000);
  const payload: StaffSessionPayload = {
    sub: "staff",
    iat: now,
    exp: now + ttlSeconds,
  };
  const pB64 = b64urlEncode(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = createHmac("sha256", secret).update(pB64).digest();
  return `${pB64}.${b64urlEncode(sig)}`;
}

/**
 * Verify an HMAC-SHA256 signed staff session token using crypto.timingSafeEqual.
 * Returns null if the secret is unset, or if the token is missing, malformed, or expired.
 */
export function verifyStaffSession(token: string): StaffSessionPayload | null {
  try {
    const secret = getStaffAuthSecret();
    if (!secret || !token) return null;

    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [pB64, sB64] = parts;
    if (!pB64 || !sB64) return null;

    const got = b64urlDecode(sB64);
    const payloadBuf = b64urlDecode(pB64);
    if (!got || !payloadBuf) return null;

    const expected = createHmac("sha256", secret).update(pB64).digest();
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      return null;
    }

    const payload = JSON.parse(payloadBuf.toString("utf8")) as Partial<StaffSessionPayload>;
    if (
      payload.sub !== "staff" ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp) ||
      payload.exp * 1000 <= Date.now()
    ) {
      return null;
    }

    return {
      sub: "staff",
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

function extractStaffToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    return match ? match[1].trim() : null;
  }
  return req.cookies.get(STAFF_COOKIE_NAME)?.value ?? null;
}

/**
 * Shared guard for staff-only API routes.
 * Returns a 401 NextResponse when authentication fails (or when secrets are unset),
 * or null when the request carries a valid signed staff session.
 */
export function requireStaffAuth(req: NextRequest): NextResponse | null {
  const token = extractStaffToken(req);
  if (!token || !verifyStaffSession(token)) {
    return NextResponse.json(
      { ok: false, error: "غير مصرح - يرجى تسجيل الدخول" },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }
  return null;
}

export function setStaffSessionCookie(
  res: NextResponse,
  token: string,
  maxAgeSeconds = STAFF_SESSION_TTL_SECONDS
): void {
  res.cookies.set(STAFF_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: maxAgeSeconds,
  });
}

export function clearStaffSessionCookie(res: NextResponse): void {
  res.cookies.set(STAFF_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
}
