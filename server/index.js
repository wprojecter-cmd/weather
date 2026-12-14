import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateWeather, buildWeatherRequest } from "./weather-generator.js";
import { resolveWeatherTileMetadata, weatherTileLayers } from "./weather-tiles.js";
import { recordWeatherEvent, getWeatherEvents } from "./weather-logs.js";
import { createDiagnosticSignature, verifyDiagnosticSignature } from "./signature.js";

const app = express();
const PORT = Number(process.env.PORT || 4175);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({ limit: "32kb" }));

const signatureSecret = () => {
  if (process.env.DIAGNOSTIC_HMAC_SECRET) return process.env.DIAGNOSTIC_HMAC_SECRET;
  if (process.env.NODE_ENV === "production") throw new Error("DIAGNOSTIC_HMAC_SECRET must be configured in production");
  return "weather-atlas-local-diagnostics-only";
};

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


let zoomEarthStormsCache = { data: null, expiresAt: 0 };
app.get("/api/storms", async (_req, res) => {
  try {
    if (!zoomEarthStormsCache.data || Date.now() >= zoomEarthStormsCache.expiresAt) {
      const date = new Date();
      date.setUTCMinutes(0, 0, 0);
      const dateParam = encodeURIComponent(date.toISOString().slice(0, 16) + "Z");
      const upstream = await fetch("https://zoom.earth/data/storms/?date=" + dateParam + "&to=12", {
        headers: {
          "Accept": "application/json, text/plain, */*",
          "Origin": "https://zoom.earth",
          "Referer": "https://zoom.earth/",
          "User-Agent": "Mozilla/5.0 (compatible; WeatherAtlas/1.1)"
        },
        signal: AbortSignal.timeout(15000)
      });
      if (!upstream.ok) {
        const detail = (await upstream.text()).slice(0, 300);
        throw new Error("Zoom Earth storms HTTP " + upstream.status + ": " + detail);
      }
      const data = await upstream.json();
      if (!data || (typeof data !== "object")) throw new Error("Zoom Earth returned invalid storms data");
      zoomEarthStormsCache = { data, expiresAt: Date.now() + 300000 };
    }
    res.set("Cache-Control", "public, max-age=120");
    res.json(zoomEarthStormsCache.data);
  } catch (error) {
    res.status(502).json({ error: "Не удалось загрузить штормы Zoom Earth: " + error.message });
  }
});


let zoomEarthRadarCache = { data: null, expiresAt: 0 };
async function getZoomEarthRadarManifest() {
  if (zoomEarthRadarCache.data && Date.now() < zoomEarthRadarCache.expiresAt) return zoomEarthRadarCache.data;
  const upstream = await fetch("https://tiles.zoom.earth/times/radar.json", {
    headers: {
      "Accept": "application/json",
      "Origin": "https://zoom.earth",
      "Referer": "https://zoom.earth/",
      "User-Agent": "Mozilla/5.0 (compatible; WeatherAtlas/1.1)"
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!upstream.ok) throw new Error("Zoom Earth radar metadata HTTP " + upstream.status);
  const data = await upstream.json();
  if (!data || typeof data !== "object" || !data.reflectivity || typeof data.reflectivity !== "object") {
    throw new Error("Zoom Earth returned invalid radar metadata");
  }
  zoomEarthRadarCache = { data, expiresAt: Date.now() + 60000 };
  return data;
}

app.get("/api/radar/times", async (_req, res) => {
  try {
    const data = await getZoomEarthRadarManifest();
    res.set("Cache-Control", "public, max-age=60");
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: "Не удалось получить манифест радара Zoom Earth: " + error.message });
  }
});

// Zoom Earth radar companion layers: static Blue Marble base and radar coverage.
app.get("/api/radar/bluemarble/:z/:x/:y.jpg", async (req, res) => {
  try {
    const z = numberParam(req.params.z, 0, 8, "zoom");
    const max = 2 ** z - 1;
    const x = numberParam(req.params.x, 0, max, "tile x");
    const y = numberParam(req.params.y, 0, max, "tile y");
    const upstream = await fetch(`https://tiles.zoom.earth/static/bluemarble/dec/${z}/${x}/${y}.jpg`, {
      headers: { "Accept": "image/jpeg,image/*,*/*;q=0.8", "Origin": "https://zoom.earth", "Referer": "https://zoom.earth/", "User-Agent": "Mozilla/5.0 (compatible; WeatherAtlas/1.1)" },
      signal: AbortSignal.timeout(15000)
    });
    if (!upstream.ok) return res.status(upstream.status).json({ error: "Zoom Earth Blue Marble HTTP " + upstream.status });
    const type = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (type !== "image/jpeg" && type !== "image/png") return res.status(502).json({ error: "Unsupported Blue Marble tile type", contentType: type });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    res.set({ "Content-Type": type, "Cache-Control": "public, max-age=2592000, immutable", "X-Content-Type-Options": "nosniff" });
    res.send(bytes);
  } catch (error) { res.status(502).json({ error: "Blue Marble proxy failed: " + error.message }); }
});

app.get("/api/radar/coverage/:hash/:z/:x/:y.webp", async (req, res) => {
  try {
    const { hash } = req.params;
    if (!/^[a-f0-9]{8}$/i.test(hash)) return res.status(400).json({ error: "Invalid Zoom Earth coverage hash" });
    const z = numberParam(req.params.z, 0, 8, "zoom");
    const max = 2 ** z - 1;
    const x = numberParam(req.params.x, 0, max, "tile x");
    const y = numberParam(req.params.y, 0, max, "tile y");
    const upstream = await fetch(`https://tiles.zoom.earth/radar/coverage/${hash}/${z}/${x}/${y}.webp`, {
      headers: { "Accept": "image/webp,image/*,*/*;q=0.8", "Origin": "https://zoom.earth", "Referer": "https://zoom.earth/", "User-Agent": "Mozilla/5.0 (compatible; WeatherAtlas/1.1)" },
      signal: AbortSignal.timeout(15000)
    });
    if (!upstream.ok) return res.status(upstream.status).json({ error: "Zoom Earth coverage HTTP " + upstream.status });
    const type = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!["image/webp", "image/png"].includes(type)) return res.status(502).json({ error: "Unsupported coverage tile type", contentType: type });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    res.set({ "Content-Type": type, "Cache-Control": "public, max-age=2592000, immutable", "X-Content-Type-Options": "nosniff" });
    res.send(bytes);
  } catch (error) { res.status(502).json({ error: "Coverage proxy failed: " + error.message }); }
});

app.get("/api/radar/reflectivity/:date/:time/:hash/:z/:x/:y.webp", async (req, res) => {
  try {
    const { date, time, hash } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}$/.test(time) || !/^[a-f0-9]{8}$/i.test(hash)) {
      return res.status(400).json({ error: "Invalid Zoom Earth radar frame" });
    }
    const z = numberParam(req.params.z, 0, 8, "zoom");
    const max = 2 ** z - 1;
    const x = numberParam(req.params.x, 0, max, "tile x");
    const y = numberParam(req.params.y, 0, max, "tile y");
    const upstreamUrl = `https://tiles.zoom.earth/radar/reflectivity/${date}/${time}/${hash}/${z}/${x}/${y}.webp`;
    const upstream = await fetch(upstreamUrl, {
      headers: {
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "Origin": "https://zoom.earth",
        "Referer": "https://zoom.earth/",
        "User-Agent": "Mozilla/5.0 (compatible; WeatherAtlas/1.1)"
      },
      signal: AbortSignal.timeout(15000),
      redirect: "follow"
    });
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 200);
      return res.status(upstream.status).json({ error: "Zoom Earth radar tile HTTP " + upstream.status, detail });
    }
    const contentType = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!["image/webp", "image/png"].includes(contentType)) {
      return res.status(502).json({ error: "Zoom Earth returned unsupported radar tile type", contentType });
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (!bytes.length) return res.status(502).json({ error: "Zoom Earth returned an empty radar tile" });
    res.set({
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "public, max-age=86400, immutable",
      "X-Content-Type-Options": "nosniff"
    });
    res.send(bytes);
  } catch (error) {
    res.status(502).json({ error: "Zoom Earth radar proxy failed: " + error.message });
  }
});

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "weather-atlas-api" }));

app.get("/api/weather/logs", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ events: getWeatherEvents(req.query.limit) });
});

let geocolorTimesCache = { data: null, expiresAt: 0 };
app.get("/api/satellite/geocolor/times", async (_req, res) => {
  try {
    if (!geocolorTimesCache.data || Date.now() >= geocolorTimesCache.expiresAt) {
      const upstream = await fetch("https://tiles.zoom.earth/times/geocolor.json", {
        headers: {
          "Accept": "application/json, text/plain, */*",
          "Origin": "https://zoom.earth",
          "Referer": "https://zoom.earth/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
        },
        signal: AbortSignal.timeout(15000)
      });
      if (!upstream.ok) {
        const detail = (await upstream.text()).slice(0, 300);
        throw new Error(`Zoom Earth metadata HTTP ${upstream.status}: ${detail || upstream.statusText}`);
      }
      const data = await upstream.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Zoom Earth returned invalid GeoColor metadata");
      }
      geocolorTimesCache = { data, expiresAt: Date.now() + 60000 };
    }
    res.set("Cache-Control", "public, max-age=60");
    res.json(geocolorTimesCache.data);
  } catch (error) {
    res.status(502).json({ error: "Не удалось получить временные метки Zoom Earth GeoColor: " + error.message });
  }
});

const GEOCOLOR_SOURCES = new Set(["goes-west", "goes-east", "mtg-zero", "msg-iodc", "himawari"]);
app.get("/api/satellite/geocolor/:source/:date/:time/:z/:y/:x.jpg", async (req, res) => {
  try {
    const { source, date, time } = req.params;
    if (!GEOCOLOR_SOURCES.has(source)) return res.status(400).json({ error: "Unsupported GeoColor source" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}$/.test(time)) {
      return res.status(400).json({ error: "Invalid GeoColor timestamp" });
    }
    const z = numberParam(req.params.z, 0, 8, "zoom");
    const max = 2 ** z - 1;
    const x = numberParam(req.params.x, 0, max, "tile x");
    const y = numberParam(req.params.y, 0, max, "tile y");
    const upstreamUrl = `https://tiles.zoom.earth/geocolor/${source}/${date}/${time}/${z}/${y}/${x}.jpg`;
    const upstream = await fetch(upstreamUrl, {
      headers: {
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "Origin": "https://zoom.earth",
        "Referer": "https://zoom.earth/",
        "User-Agent": "Mozilla/5.0 (compatible; WeatherAtlas/1.1)"
      },
      signal: AbortSignal.timeout(15000),
      redirect: "follow"
    });
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 200);
      return res.status(upstream.status).json({ error: `Zoom Earth GeoColor HTTP ${upstream.status}`, detail });
    }
    const contentType = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!["image/jpeg", "image/png"].includes(contentType)) {
      return res.status(502).json({ error: "Zoom Earth returned an unsupported GeoColor tile type", contentType });
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    res.set({
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff"
    });
    res.send(bytes);
  } catch (error) {
    res.status(502).json({ error: "GeoColor proxy failed: " + error.message });
  }
});

app.get("/api/weather/tiles", async (req, res) => {
  try {
    const layer = String(req.query.layer || "temperature");
    const model = String(req.query.model || "icon");
    const modelVersion = String(req.query.version || process.env.WEATHER_MODEL_VERSION || "1");
    const tile = await resolveWeatherTileMetadata({ layer, model, modelVersion });
    recordWeatherEvent({ phase: "tile-metadata", layer, model, modelVersion, validTime: tile.validTime, forecastHour: tile.forecastHour });
    res.set("Cache-Control", "public, max-age=60");
    res.json({ ...tile, availableLayers: weatherTileLayers });
  } catch (error) {
    recordWeatherEvent({ phase: "tile-metadata-error", layer: req.query.layer || "temperature", model: req.query.model || "icon", error: error.message, status: error.status || 502 });
    res.status(error.status || 502).json({ error: error.message });
  }
});

app.post("/api/weather/preview", (req, res, next) => {
  try {
    const body = req.body || {};
    const request = buildWeatherRequest({
      latitude: numberParam(body.latitude, -90, 90, "latitude"),
      longitude: numberParam(body.longitude, -180, 180, "longitude"),
      mode: String(body.mode || "summary"),
      layer: String(body.layer || "temperature"),
      model: String(body.model || "icon"),
      modelVersion: body.modelVersion || process.env.WEATHER_MODEL_VERSION || undefined,
      pro: String(body.pro || "false") === "true"
    });
    res.set("Cache-Control", "no-store");
    res.json({
      method: request.method,
      target: request.url,
      signature: { header: "Request-Signature", generated: true, value: null, exposure: "not returned by server" },
      cacheKey: request.cacheKey,
      expectedResponse: ["metadata", request.isDaily ? "daily" : "hourly"],
      payload: request.params,
      networkAttempted: false
    });
  } catch (error) { next(error); }
});

const handleWeatherRequest = async (req, res, next) => {
  try {
    const input = req.method === "POST" ? (req.body || {}) : (req.query || {});
    const data = await generateWeather({
      latitude: numberParam(input.latitude ?? input.lat, -90, 90, "latitude"),
      longitude: numberParam(input.longitude ?? input.lon, -180, 180, "longitude"),
      mode: String(input.mode || "summary"),
      layer: String(input.layer || "temperature"),
      model: String(input.model || "icon"),
      modelVersion: input.modelVersion || process.env.WEATHER_MODEL_VERSION || undefined,
      pro: String(input.pro || "false") === "true"
    }, {
      onEvent: event => recordWeatherEvent(event)
    });
    res.set("Cache-Control", "no-store");
    res.json(data);
  } catch (error) {
    res.status(error.status || 502).json({
      error: error.message || "Weather provider request failed",
      upstream: {
        status: error.providerStatus ?? error.status ?? null,
        statusText: error.providerStatusText || null,
        body: error.providerBody || null
      },
      networkAttempted: true
    });
  }
};
app.get("/api/weather", handleWeatherRequest);
app.post("/api/weather", handleWeatherRequest);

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
    const signed = createDiagnosticSignature(payload, signatureSecret());
    if (signed.payloadBytes > 12000) {
      return res.status(413).json({ error: "Payload is too large (12 KB maximum)." });
    }
    const createdAt = new Date().toISOString();
    res.set("Cache-Control", "no-store");
    res.json({
      mode: "SIMULATION_ONLY",
      target: "https://diagnostic.invalid/request",
      method: "POST",
      createdAt,
      timestamp: signed.timestamp,
      nonce: signed.nonce,
      canonicalPayload: signed.canonicalPayload,
      payloadBytes: signed.payloadBytes,
      payloadSha256: signed.payloadSha256,
      headers: {
        "content-type": "application/json",
        "x-weather-test-timestamp": String(signed.timestamp),
        "x-weather-test-signature": signed.signature
      },
      payload: JSON.parse(signed.canonicalPayload),
      send: false,
      networkAttempted: false,
      note: "Weather Atlas local HMAC self-test. No external request was sent."
    });
  } catch (error) { next(error); }
});

app.post("/api/diagnostics/verify", (req, res, next) => {
  try {
    const { payload, timestamp, nonce, signature } = req.body || {};
    const valid = verifyDiagnosticSignature({ payload, timestamp, nonce, signature, secret: signatureSecret() });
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
  recordWeatherEvent({ phase: "express-error", error: error.message, status: error.status || 502 });
  console.error("[api]", error.message);
  res.status(error.status || 502).json({ error: error.message || "Unexpected server error" });
});

app.listen(PORT, "0.0.0.0", () => console.log(`Weather Atlas API listening on :${PORT}`));
