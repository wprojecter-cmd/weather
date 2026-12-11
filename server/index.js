import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = Number(process.env.PORT || 4175);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({ limit: "32kb" }));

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
    headers: { "User-Agent": "WeatherAtlas/1.0 (weather dashboard)" },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Upstream weather provider returned HTTP ${response.status}`);
  return response.json();
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "weather-atlas-api" }));

app.get("/api/weather", async (req, res, next) => {
  try {
    const latitude = numberParam(req.query.lat, -90, 90, "latitude");
    const longitude = numberParam(req.query.lon, -180, 180, "longitude");
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.search = new URLSearchParams({
      latitude: String(latitude),
      longitude: String(longitude),
      current: "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,snowfall,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m",
      hourly: "temperature_2m,precipitation_probability,precipitation,relative_humidity_2m,cloud_cover,pressure_msl,wind_speed_10m",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_sum,precipitation_probability_max,wind_speed_10m_max",
      timezone: "auto",
      forecast_days: "7"
    }).toString();
    const data = await fetchJson(url);
    res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=300");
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

// Local-only diagnostic signing. The .invalid target is reserved and send is hard-disabled.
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

    // Stable key ordering makes the diagnostic payload reproducible for inspection.
    const sortObject = (value) => {
      if (Array.isArray(value)) return value.map(sortObject);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObject(value[key])]));
      }
      return value;
    };
    const canonical = JSON.stringify(sortObject(payload));
    if (Buffer.byteLength(canonical, "utf8") > 12000) {
      return res.status(413).json({ error: "Payload is too large (12 KB maximum)." });
    }

    const createdAt = new Date().toISOString();
    const timestamp = Date.now();
    const nonce = crypto.randomBytes(12).toString("hex");
    const secret = process.env.DIAGNOSTIC_HMAC_SECRET || "weather-atlas-local-diagnostics-only";
    const signature = crypto.createHmac("sha256", secret)
      .update(`${timestamp}.${nonce}.${canonical}`, "utf8")
      .digest("hex");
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
      note: "Weather Atlas diagnostic HMAC only. This is not the Zoom Earth algorithm. The .invalid target is reserved and no network request was sent."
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
