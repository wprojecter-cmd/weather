import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateWeather } from "./weather-generator.js";

const app = express();
const PORT = Number(process.env.PORT || 4175);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({ limit: "32kb" }));

const sortObject = (value) => {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObject(value[key])]));
  }
  return value;
};
const canonicalize = payload => JSON.stringify(sortObject(payload));
const signatureSecret = () => {
  if (process.env.DIAGNOSTIC_HMAC_SECRET) return process.env.DIAGNOSTIC_HMAC_SECRET;
  if (process.env.NODE_ENV === "production") throw new Error("DIAGNOSTIC_HMAC_SECRET must be configured in production");
  return "weather-atlas-local-diagnostics-only";
};
const signDiagnostic = (timestamp, nonce, canonical) =>
  crypto.createHmac("sha256", signatureSecret()).update(`${timestamp}.${nonce}.${canonical}`, "utf8").digest("hex");

const numberParam = (value, min, max, name) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    const error = new Error(`Invalid ${name}`);
    error.status = 400;
    throw error;
  }
  return n;
};

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "WeatherAtlas/1.1 (weather dashboard)" },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Upstream provider returned HTTP ${response.status}`);
  return response.json();
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "weather-atlas-api" }));

app.get("/api/weather", async (req, res, next) => {
  try {
    const data = await generateWeather({
      latitude: numberParam(req.query.lat, -90, 90, "latitude"),
      longitude: numberParam(req.query.lon, -180, 180, "longitude"),
      mode: String(req.query.mode || "summary"),
      forecastDays: req.query.days || 7,
      hourlyHours: req.query.hours || 48
    });
    res.set("Cache-Control", "no-store");
    res.json(data);
  } catch (error) { next(error); }
});

app.get("/api/geocode", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 120);
    if (q.length < 2) return res.status(400).json({ error: "Enter at least two characters." });
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.search = new URLSearchParams({ name: q, count: "8", language: "en", format: "json" }).toString();
    const data = await fetchJson(url);
    res.json({ results: data.results || [] });
  } catch (error) { next(error); }
});

// Local-only diagnostic HMAC. It never forwards a request to the target URL.
app.post("/api/diagnostics/signature", (req, res, next) => {
  try {
    const payload = req.body?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return res.status(400).json({ error: "payload must be a JSON object" });
    }
    const latitude = payload.latitude ?? payload.lat;
    const longitude = payload.longitude ?? payload.lon;
    if (latitude !== undefined && (!Number.isFinite(Number(latitude)) || Number(latitude) < -90 || Number(latitude) > 90)) {
      return res.status(400).json({ error: "latitude must be between -90 and 90" });
    }
    if (longitude !== undefined && (!Number.isFinite(Number(longitude)) || Number(longitude) < -180 || Number(longitude) > 180)) {
      return res.status(400).json({ error: "longitude must be between -180 and 180" });
    }
    const canonical = canonicalize(payload);
    if (Buffer.byteLength(canonical, "utf8") > 12000) {
      return res.status(413).json({ error: "Payload is too large (12 KB maximum)." });
    }
    const createdAt = new Date().toISOString();
    const timestamp = Date.now();
    const nonce = crypto.randomBytes(12).toString("hex");
    const signature = signDiagnostic(timestamp, nonce, canonical);
    const digest = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
    res.set("Cache-Control", "no-store");
    res.json({
      mode: "SIMULATION_ONLY",
      target: "https://diagnostic.invalid/request",
      method: "POST",
      createdAt,
      timestamp,
      nonce,
      canonicalPayload: canonical,
      payloadBytes: Buffer.byteLength(canonical, "utf8"),
      payloadSha256: digest,
      headers: {
        "content-type": "application/json",
        "x-weather-test-timestamp": String(timestamp),
        "x-weather-test-signature": `v1.${nonce}.${signature}`
      },
      payload: JSON.parse(canonical),
      send: false,
      networkAttempted: false,
      note: "Weather Atlas local diagnostic HMAC only. It is not the Zoom Earth signing algorithm; no external request was sent."
    });
  } catch (error) { next(error); }
});

app.post("/api/diagnostics/verify", (req, res, next) => {
  try {
    const { payload, timestamp, nonce, signature } = req.body || {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        !Number.isSafeInteger(Number(timestamp)) ||
        typeof nonce !== "string" || !/^[a-f0-9]{24}$/.test(nonce) ||
        typeof signature !== "string" || !/^v1\.[a-f0-9]{24}\.[a-f0-9]{64}$/.test(signature)) {
      return res.status(400).json({ valid: false, error: "Invalid verification input." });
    }
    const canonical = canonicalize(payload);
    const expected = `v1.${nonce}.${signDiagnostic(Number(timestamp), nonce, canonical)}`;
    const actualBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    const valid = actualBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(actualBuffer, expectedBuffer);
    res.set("Cache-Control", "no-store");
    res.json({
      valid,
      algorithm: "HMAC-SHA256",
      canonicalPayloadMatches: valid,
      networkAttempted: false,
      note: valid
        ? "Локальная тестовая подпись верна: HMAC совпадает."
        : "Подпись не совпадает с переданным payload/timestamp/nonce."
    });
  } catch (error) { next(error); }
});

if (process.env.NODE_ENV === "production") {
  const dist = path.resolve(__dirname, "../dist");
  app.use(express.static(dist));
  app.get("*", (_req, res) => res.sendFile(path.join(dist, "index.html")));
}

app.use((error, _req, res, _next) => {
  console.error("[api]", error.message);
  res.status(error.status || 502).json({ error: error.message || "Unexpected server error" });
});

app.listen(PORT, "0.0.0.0", () => console.log(`Weather Atlas API listening on :${PORT}`));
