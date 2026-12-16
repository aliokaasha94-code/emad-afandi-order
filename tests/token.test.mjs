import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { getSecret, signOrderToken, verifyOrderToken } from "../lib/token.ts";

const VALID_SECRET = "0123456789abcdef0123456789abcdef"; // 32 chars
const OLD_FALLBACK_LITERAL = "emad-effendi-order-ready-secret-key-32chars-min";

function forgeToken(orderId, secret, exp = Math.floor(Date.now() / 1000) + 3600) {
  const payload = JSON.stringify({ oid: orderId, exp });
  const pB64 = Buffer.from(payload, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const sig = createHmac("sha256", secret)
    .update(pB64)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${pB64}.${sig}`;
}

describe("lib/token QR_SECRET fail-closed enforcement", () => {
  let savedQrSecret;
  let savedStaffAuthSecret;
  let savedNodeEnv;

  beforeEach(() => {
    savedQrSecret = process.env.QR_SECRET;
    savedStaffAuthSecret = process.env.STAFF_AUTH_SECRET;
    savedNodeEnv = process.env.NODE_ENV;
    delete process.env.QR_SECRET;
    delete process.env.STAFF_AUTH_SECRET;
  });

  afterEach(() => {
    if (savedQrSecret === undefined) delete process.env.QR_SECRET;
    else process.env.QR_SECRET = savedQrSecret;

    if (savedStaffAuthSecret === undefined) delete process.env.STAFF_AUTH_SECRET;
    else process.env.STAFF_AUTH_SECRET = savedStaffAuthSecret;

    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
  });

  it("getSecret throws when QR_SECRET is unset in development and production", () => {
    process.env.NODE_ENV = "development";
    assert.throws(() => getSecret(), /QR_SECRET/);

    process.env.NODE_ENV = "production";
    assert.throws(() => getSecret(), /QR_SECRET/);
  });

  it("getSecret does not fall back to STAFF_AUTH_SECRET", () => {
    process.env.STAFF_AUTH_SECRET = "a".repeat(64);
    assert.throws(() => getSecret(), /QR_SECRET/);
  });

  it("getSecret throws when QR_SECRET is empty, whitespace-only, or shorter than 32 chars after trimming", () => {
    const shortSecret = "short-secret-value-12345678901"; // 30 chars
    for (const candidate of ["", "   \t\n  ", shortSecret, "a".repeat(31), `   ${"b".repeat(31)}   `]) {
      process.env.QR_SECRET = candidate;
      assert.throws(
        () => getSecret(),
        (err) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /QR_SECRET/);
          if (candidate.trim().length > 0) {
            assert.ok(!err.message.includes(candidate.trim()), "error message must not leak secret value");
          }
          return true;
        }
      );
    }
  });

  it("getSecret returns the trimmed secret when QR_SECRET is at least 32 characters", () => {
    process.env.QR_SECRET = `  ${VALID_SECRET}  `;
    assert.equal(getSecret(), VALID_SECRET);
  });

  it("signOrderToken throws when QR_SECRET is unset or shorter than 32 characters", () => {
    assert.throws(() => signOrderToken("order-1"), /QR_SECRET/);

    const shortSecret = "too-short-secret-only-25c";
    process.env.QR_SECRET = shortSecret;
    assert.throws(
      () => signOrderToken("order-1"),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /QR_SECRET/);
        assert.ok(!err.message.includes(shortSecret), "error message must not leak secret value");
        return true;
      }
    );
  });

  it("verifyOrderToken returns null when QR_SECRET is unset, rejecting offline-forged fallback tokens", () => {
    const forged = forgeToken("sec-verify-order-01", OLD_FALLBACK_LITERAL);
    assert.equal(verifyOrderToken(forged), null);
  });

  it("verifyOrderToken returns null when QR_SECRET is shorter than 32 characters", () => {
    const shortSecret = "x".repeat(31);
    process.env.QR_SECRET = shortSecret;
    const forged = forgeToken("sec-verify-order-01", shortSecret);
    assert.equal(verifyOrderToken(forged), null);
  });

  it("signs and verifies valid tokens when a 32+ character QR_SECRET is configured", () => {
    process.env.QR_SECRET = ` ${VALID_SECRET} `;
    const token = signOrderToken("order-42", 3600);
    const verified = verifyOrderToken(token);
    assert.ok(verified);
    assert.equal(verified.orderId, "order-42");
    assert.ok(verified.exp > Math.floor(Date.now() / 1000));

    // Tampered token must be rejected
    const [payloadB64, sigB64] = token.split(".");
    const tamperedSig = (sigB64[0] === "A" ? "B" : "A") + sigB64.slice(1);
    assert.equal(verifyOrderToken(`${payloadB64}.${tamperedSig}`), null);

    // Token signed with old fallback literal must be rejected
    const oldForged = forgeToken("order-42", OLD_FALLBACK_LITERAL);
    assert.equal(verifyOrderToken(oldForged), null);

    // Expired token must be rejected
    const expired = signOrderToken("order-42", -10);
    assert.equal(verifyOrderToken(expired), null);
  });
});
