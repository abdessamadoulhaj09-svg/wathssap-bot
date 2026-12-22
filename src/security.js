import crypto from "node:crypto";

/**
 * Compares two strings in constant time to prevent timing attacks.
 */
function safeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies Meta webhook GET subscription token (`hub.verify_token`).
 * Fails closed if VERIFY_TOKEN is not configured on the server.
 */
export function verifyWebhookToken(providedToken, expectedToken) {
  if (!expectedToken || typeof expectedToken !== "string") return false;
  return safeEqualString(String(providedToken ?? ""), expectedToken);
}

/**
 * Verifies Meta `X-Hub-Signature-256` HMAC-SHA256 header against raw request bytes.
 * Fails closed if APP_SECRET, rawBody, or signature header is missing.
 */
export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || typeof appSecret !== "string") return false;
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) return false;
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const providedHex = signatureHeader.slice("sha256=".length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  const expectedHex = crypto
    .createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex");

  const providedBuf = Buffer.from(providedHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Produces a Firestore-safe document ID free of slashes or path traversal characters.
 */
export function sanitizeDocId(raw, fallback = "item") {
  const clean = String(raw ?? "")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return clean || fallback;
}

/**
 * Normalizes a WhatsApp wa_id into both digits-only (for Meta Graph API) and +E.164 display form.
 */
export function normalizePhone(rawWaId) {
  const digits = String(rawWaId ?? "").replace(/\D/g, "").slice(0, 20);
  return {
    digits,
    display: digits ? `+${digits}` : "",
    docKey: sanitizeDocId(digits, "unknown_phone"),
  };
}
