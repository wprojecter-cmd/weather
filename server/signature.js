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
