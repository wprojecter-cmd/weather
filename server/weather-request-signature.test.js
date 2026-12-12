import test from "node:test";
import assert from "node:assert/strict";
import { createWeatherRequestSignature, verifyWeatherRequestSignature, canonicalizePayload } from "./signature.js";
const secret = "weather-atlas-test-secret-0123456789abcdef";
const nonce = "0123456789abcdef01234567";

test("canonical payload sorts nested keys and preserves array order", () => {
  assert.equal(canonicalizePayload({ z: 1, a: { y: 2, x: 3 }, list: [2, 1] }), '{"a":{"x":3,"y":2},"list":[2,1],"z":1}');
});
test("creates and verifies a Weather Atlas request signature", () => {
  const payload = { model: "best_match", coordinates: { latitude: 10, longitude: 20 } };
  const signed = createWeatherRequestSignature(payload, secret, { timestamp: 1700000000000, nonce });
  assert.equal(signed.algorithm, "HMAC-SHA256");
  assert.equal(verifyWeatherRequestSignature({ payload, timestamp: signed.timestamp, nonce: signed.nonce, signature: signed.signature, secret, now: signed.timestamp }), true);
});
test("rejects changed payload, expired timestamp and malformed signatures", () => {
  const payload = { lat: 1, lon: 2 };
  const signed = createWeatherRequestSignature(payload, secret, { timestamp: 1700000000000, nonce });
  const base = { timestamp: signed.timestamp, nonce, signature: signed.signature, secret, now: signed.timestamp };
  assert.equal(verifyWeatherRequestSignature({ ...base, payload: { lat: 9, lon: 2 } }), false);
  assert.equal(verifyWeatherRequestSignature({ ...base, payload, now: signed.timestamp + 300001 }), false);
  assert.equal(verifyWeatherRequestSignature({ ...base, payload, signature: "invalid" }), false);
});
test("rejects replay of a nonce after successful verification", () => {
  const payload = { mode: "hourly" };
  const signed = createWeatherRequestSignature(payload, secret, { timestamp: Date.now(), nonce });
  const args = { payload, timestamp: signed.timestamp, nonce, signature: signed.signature, secret };
  assert.equal(verifyWeatherRequestSignature(args), true);
  assert.equal(verifyWeatherRequestSignature(args), false);
});
