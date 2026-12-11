import test from "node:test";
import assert from "node:assert/strict";
import { createDiagnosticSignature, verifyDiagnosticSignature } from "./signature.js";
const secret = "test-only-secret-with-enough-entropy";

test("creates a valid deterministic HMAC signature", () => {
  const payload = { longitude: 37.62, latitude: 55.75, params: { hourly: ["temperature_2m"] } };
  const signed = createDiagnosticSignature(payload, secret, { timestamp: 1700000000000, nonce: "0123456789abcdef01234567" });
  assert.equal(signed.signature.length, 3 + 24 + 1 + 64);
  assert.equal(signed.payloadBytes, Buffer.byteLength(signed.canonicalPayload));
  assert.ok(verifyDiagnosticSignature({ payload, timestamp: signed.timestamp, nonce: signed.nonce, signature: signed.signature, secret }));
});

test("rejects altered payload and signature", () => {
  const payload = { latitude: 1, longitude: 2 };
  const signed = createDiagnosticSignature(payload, secret, { timestamp: 1700000000000, nonce: "abcdef0123456789abcdef01" });
  assert.equal(verifyDiagnosticSignature({ payload: { ...payload, latitude: 3 }, timestamp: signed.timestamp, nonce: signed.nonce, signature: signed.signature, secret }), false);
  assert.equal(verifyDiagnosticSignature({ payload, timestamp: signed.timestamp, nonce: signed.nonce, signature: signed.signature.slice(0, -1) + "0", secret }), false);
});

test("canonicalization ignores object key insertion order", () => {
  const first = createDiagnosticSignature({ a: 1, b: { y: 2, x: 3 } }, secret, { timestamp: 42, nonce: "0123456789abcdef01234567" });
  const second = createDiagnosticSignature({ b: { x: 3, y: 2 }, a: 1 }, secret, { timestamp: 42, nonce: "0123456789abcdef01234567" });
  assert.equal(first.canonicalPayload, second.canonicalPayload);
  assert.equal(first.signature, second.signature);
});
