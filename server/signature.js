import crypto from "node:crypto";

export function canonicalizePayload(value) {
  const sortObject = (input) => {
    if (Array.isArray(input)) return input.map(sortObject);
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.keys(input).sort().map(key => [key, sortObject(input[key])]));
    }
    return input;
  };
  return JSON.stringify(sortObject(value));
}

export function createDiagnosticSignature(payload, secret, { timestamp = Date.now(), nonce = crypto.randomBytes(12).toString("hex") } = {}) {
  if (!secret) throw new Error("A diagnostic HMAC secret is required.");
  const canonical = canonicalizePayload(payload);
  const digest = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  const mac = crypto.createHmac("sha256", secret)
    .update(`${timestamp}.${nonce}.${canonical}`, "utf8")
    .digest("hex");
  return {
    timestamp,
    nonce,
    canonicalPayload: canonical,
    payloadBytes: Buffer.byteLength(canonical, "utf8"),
    payloadSha256: digest,
    signature: `v1.${nonce}.${mac}`
  };
}

export function verifyDiagnosticSignature({ payload, timestamp, nonce, signature, secret }) {
  if (!secret || !payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Number.isSafeInteger(Number(timestamp)) ||
      typeof nonce !== "string" || !/^[a-f0-9]{24}$/.test(nonce) ||
      typeof signature !== "string" || !/^v1\.[a-f0-9]{24}\.[a-f0-9]{64}$/.test(signature)) {
    return false;
  }
  const canonical = canonicalizePayload(payload);
  const mac = crypto.createHmac("sha256", secret)
    .update(`${Number(timestamp)}.${nonce}.${canonical}`, "utf8")
    .digest("hex");
  const expected = Buffer.from(`v1.${nonce}.${mac}`);
  const actual = Buffer.from(signature);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}


const consumedNonces = new Map();
const SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000;

export function createWeatherRequestSignature(payload, secret, {
  timestamp = Date.now(),
  nonce = crypto.randomBytes(12).toString("hex")
} = {}) {
  if (!secret || Buffer.byteLength(String(secret), "utf8") < 32) {
    throw new Error("WEATHER_REQUEST_SIGNING_SECRET must contain at least 32 bytes.");
  }
  if (!Number.isSafeInteger(Number(timestamp)) || !/^[a-f0-9]{24}$/.test(nonce)) {
    throw new Error("Invalid timestamp or nonce.");
  }
  const canonicalPayload = canonicalizePayload(payload);
  const signedMessage = ["WEATHER-ATLAS", "v1", "GET", "/api/weather", String(timestamp), nonce, canonicalPayload].join("\\n");
  const signature = crypto.createHmac("sha256", secret).update(signedMessage, "utf8").digest("hex");
  return {
    algorithm: "HMAC-SHA256",
    version: "v1",
    timestamp: Number(timestamp),
    nonce,
    canonicalPayload,
    payloadSha256: crypto.createHash("sha256").update(canonicalPayload, "utf8").digest("hex"),
    signature: `v1.${timestamp}.${nonce}.${signature}`
  };
}

export function verifyWeatherRequestSignature({
  payload, timestamp, nonce, signature, secret, now = Date.now(),
  maxAgeMs = SIGNATURE_MAX_AGE_MS, consumeNonce = true
}) {
  if (!secret || Buffer.byteLength(String(secret), "utf8") < 32 ||
      !Number.isSafeInteger(Number(timestamp)) ||
      typeof nonce !== "string" || !/^[a-f0-9]{24}$/.test(nonce) ||
      typeof signature !== "string" || !/^v1\\.\\d{1,16}\\.[a-f0-9]{24}\\.[a-f0-9]{64}$/.test(signature)) return false;
  const issuedAt = Number(timestamp);
  if (Math.abs(now - issuedAt) > maxAgeMs) return false;
  const nonceKey = `${issuedAt}:${nonce}`;
  for (const [key, expiry] of consumedNonces) if (expiry < now) consumedNonces.delete(key);
  if (consumeNonce && consumedNonces.has(nonceKey)) return false;
  const canonicalPayload = canonicalizePayload(payload);
  const signedMessage = ["WEATHER-ATLAS", "v1", "GET", "/api/weather", String(issuedAt), nonce, canonicalPayload].join("\\n");
  const mac = crypto.createHmac("sha256", secret).update(signedMessage, "utf8").digest("hex");
  const expected = Buffer.from(`v1.${issuedAt}.${nonce}.${mac}`);
  const actual = Buffer.from(signature);
  const valid = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  if (valid && consumeNonce) consumedNonces.set(nonceKey, now + maxAgeMs);
  return valid;
}
