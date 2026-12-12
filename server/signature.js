import crypto from "node:crypto";

export function canonicalizePayload(value) {
  const normalize = input => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && input !== null && typeof input === "object") {
      return Object.fromEntries(Object.keys(input).sort().map(key => [key, normalize(input[key])]));
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

function hmac(secret, message) {
  return crypto.createHmac("sha256", secret).update(message, "utf8").digest("hex");
}
function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createDiagnosticSignature(payload, secret, { timestamp = Date.now(), nonce = crypto.randomBytes(12).toString("hex") } = {}) {
  if (!secret) throw new Error("A diagnostic HMAC secret is required.");
  const canonicalPayload = canonicalizePayload(payload);
  const payloadSha256 = crypto.createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
  const signature = hmac(secret, `${timestamp}.${nonce}.${canonicalPayload}`);
  return { timestamp, nonce, canonicalPayload, payloadBytes: Buffer.byteLength(canonicalPayload, "utf8"),
    payloadSha256, signature: `v1.${nonce}.${signature}` };
}

export function verifyDiagnosticSignature({ payload, timestamp, nonce, signature, secret }) {
  if (!secret || !payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Number.isSafeInteger(Number(timestamp)) || typeof nonce !== "string" ||
      !/^[a-f0-9]{24}$/.test(nonce) || typeof signature !== "string" ||
      !/^v1\.[a-f0-9]{24}\.[a-f0-9]{64}$/.test(signature)) return false;
  const canonicalPayload = canonicalizePayload(payload);
  const expected = `v1.${nonce}.${hmac(secret, `${Number(timestamp)}.${nonce}.${canonicalPayload}`)}`;
  return safeEqual(expected, signature);
}

const consumedNonces = new Map();
const SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000;

export function createWeatherRequestSignature(payload, secret, { timestamp = Date.now(), nonce = crypto.randomBytes(12).toString("hex") } = {}) {
  if (!secret || Buffer.byteLength(String(secret), "utf8") < 32) throw new Error("WEATHER_REQUEST_SIGNING_SECRET must contain at least 32 bytes.");
  if (!Number.isSafeInteger(Number(timestamp)) || !/^[a-f0-9]{24}$/.test(nonce)) throw new Error("Invalid timestamp or nonce.");
  const canonicalPayload = canonicalizePayload(payload);
  const message = ["WEATHER-ATLAS", "v1", "GET", "/api/weather", String(timestamp), nonce, canonicalPayload].join("\n");
  const mac = hmac(secret, message);
  return { algorithm: "HMAC-SHA256", version: "v1", timestamp: Number(timestamp), nonce,
    canonicalPayload, payloadSha256: crypto.createHash("sha256").update(canonicalPayload, "utf8").digest("hex"),
    signature: `v1.${timestamp}.${nonce}.${mac}` };
}

export function verifyWeatherRequestSignature({
  payload, timestamp, nonce, signature, secret, now = Date.now(),
  maxAgeMs = SIGNATURE_MAX_AGE_MS, consumeNonce = true
}) {
  if (!secret || Buffer.byteLength(String(secret), "utf8") < 32 ||
      !Number.isSafeInteger(Number(timestamp)) || typeof nonce !== "string" ||
      !/^[a-f0-9]{24}$/.test(nonce) || typeof signature !== "string" ||
      !/^v1\.\d{1,16}\.[a-f0-9]{24}\.[a-f0-9]{64}$/.test(signature)) return false;
  const issuedAt = Number(timestamp);
  if (Math.abs(now - issuedAt) > maxAgeMs) return false;
  const nonceKey = `${issuedAt}:${nonce}`;
  for (const [key, expiry] of consumedNonces) if (expiry < now) consumedNonces.delete(key);
  if (consumeNonce && consumedNonces.has(nonceKey)) return false;
  const canonicalPayload = canonicalizePayload(payload);
  const message = ["WEATHER-ATLAS", "v1", "GET", "/api/weather", String(issuedAt), nonce, canonicalPayload].join("\n");
  const expected = `v1.${issuedAt}.${nonce}.${hmac(secret, message)}`;
  if (!safeEqual(expected, signature)) return false;
  if (consumeNonce) consumedNonces.set(nonceKey, now + maxAgeMs);
  return true;
}
