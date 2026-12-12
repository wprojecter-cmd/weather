import crypto from "node:crypto";
import { createWeatherRequestSignature, verifyWeatherRequestSignature } from "./signature.js";

const API_BASE = "https://api.open-meteo.com/v1/forecast";
const WEATHER_MODELS = new Set([
  "best_match", "ecmwf_ifs", "ecmwf_ifs025", "ecmwf_aifs025_single",
  "cma_grapes_global", "bom_access_global", "ncep_gfs_seamless", "ncep_gfs_global",
  "ncep_hrrr_conus", "ncep_nbm_conus", "ncep_nam_conus", "ncep_gfs_graphcast025",
  "ncep_aigfs025", "ncep_hgefs025_ensemble_mean", "jma_seamless", "jma_msm", "jma_gsm",
  "kma_seamless", "kma_ldps", "kma_gdps", "icon_seamless", "icon_global", "icon_eu", "icon_d2",
  "cmc_gem_seamless", "cmc_gem_gdps", "cmc_gem_rdps", "cmc_gem_hrdps", "cmc_gem_hrdps_west",
  "meteofrance_seamless", "meteofrance_arpege_world", "meteofrance_arpege_europe",
  "meteofrance_arome_france", "meteofrance_arome_france_hd", "italia_meteo_arpae_icon_2i",
  "metno_seamless", "metno_nordic", "knmi_seamless", "knmi_harmonie_arome_europe",
  "knmi_harmonie_arome_netherlands", "dmi_seamless", "dmi_harmonie_arome_europe",
  "ukmo_seamless", "ukmo_global_deterministic_10km", "ukmo_uk_deterministic_2km",
  "meteoswiss_icon_seamless", "meteoswiss_icon_ch1", "meteoswiss_icon_ch2",
  "geosphere_seamless", "geosphere_arome_austria", "geosphere_claef_austria"
]);
const signingSecret = process.env.WEATHER_REQUEST_SIGNING_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : crypto.randomBytes(32).toString("hex"));
const CACHE_LIMIT = 500;
const cache = new Map();
const inflight = new Map();

const HOURLY_FIELDS = [
  "temperature_2m", "precipitation_probability", "precipitation",
  "relative_humidity_2m", "cloud_cover", "pressure_msl",
  "wind_speed_10m", "wind_direction_10m", "wind_gusts_10m",
  "visibility", "dew_point_2m", "apparent_temperature", "weather_code"
];
const DAILY_FIELDS = [
  "weather_code", "temperature_2m_max", "temperature_2m_min",
  "apparent_temperature_max", "apparent_temperature_min", "sunrise",
  "sunset", "precipitation_sum", "precipitation_probability_max",
  "wind_speed_10m_max", "wind_gusts_10m_max", "uv_index_max",
  "daylight_duration", "sunshine_duration"
];
const CURRENT_FIELDS = [
  "temperature_2m", "relative_humidity_2m",
  "apparent_temperature", "is_day", "precipitation", "rain",
  "showers", "snowfall", "weather_code", "cloud_cover",
  "pressure_msl", "surface_pressure", "wind_speed_10m",
  "wind_direction_10m", "wind_gusts_10m"
];

const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

export function normalizeCoordinates(latitude, longitude) {
  const lat = Number(latitude), lon = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw httpError("Invalid latitude: expected -90..90");
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw httpError("Invalid longitude: expected -180..180");
  return { latitude: Math.round(lat * 1000) / 1000, longitude: Math.round(lon * 1000) / 1000 };
}

export function buildWeatherRequest({
  latitude, longitude, mode = "summary", forecastDays = 7,
  hourlyHours = 48, model = "best_match", temperatureUnit = "celsius",
  windSpeedUnit = "kmh", precipitationUnit = "mm", timezone = "auto"
}) {
  const point = normalizeCoordinates(latitude, longitude);
  if (!["summary", "hourly", "daily"].includes(mode)) throw httpError("mode must be summary, hourly, or daily");
  if (!WEATHER_MODELS.has(model)) throw httpError("Unsupported weather model");
  if (!["celsius", "fahrenheit"].includes(temperatureUnit)) throw httpError("Unsupported temperature unit");
  if (!["kmh", "ms", "mph", "kn"].includes(windSpeedUnit)) throw httpError("Unsupported wind speed unit");
  if (!["mm", "inch"].includes(precipitationUnit)) throw httpError("Unsupported precipitation unit");
  const days = Math.max(1, Math.min(16, Math.trunc(Number(forecastDays) || 7)));
  const hours = Math.max(1, Math.min(168, Math.trunc(Number(hourlyHours) || 48)));
  const params = {
    latitude: point.latitude, longitude: point.longitude, timezone,
    forecast_days: String(days), models: model,
    temperature_unit: temperatureUnit, wind_speed_unit: windSpeedUnit,
    precipitation_unit: precipitationUnit
  };
  if (mode === "summary" || mode === "hourly") {
    params.hourly = HOURLY_FIELDS.join(",");
    params.forecast_hours = String(hours);
  }
  if (mode === "summary") params.current = CURRENT_FIELDS.join(",");
  if (mode === "summary" || mode === "daily") params.daily = DAILY_FIELDS.join(",");
  const cacheKey = [mode, model, point.latitude.toFixed(3), point.longitude.toFixed(3),
    days, hours, temperatureUnit, windSpeedUnit, precipitationUnit, timezone].join("~");
  return { mode, model, cacheKey, latitude: point.latitude, longitude: point.longitude,
    params, url: `${API_BASE}?${new URLSearchParams(params)}` };
}

export function isWeatherCacheFresh(entry, mode, now = Date.now()) {
  if (!entry?.metadata?.responseTime) return false;
  return now - entry.metadata.responseTime <= (mode === "daily" ? 600000 : 55000);
}
function readFreshCache(request) {
  const entry = cache.get(request.cacheKey);
  if (!entry || !isWeatherCacheFresh(entry, request.mode)) return null;
  cache.delete(request.cacheKey); cache.set(request.cacheKey, entry); return entry;
}
function writeCache(key, entry) {
  cache.delete(key); cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetry(url, { attempts = 3, timeoutMs = 12000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { headers: { "User-Agent": "WeatherAtlas/1.3" }, signal: controller.signal });
      if (!response.ok) {
        const error = new Error(`Weather provider returned HTTP ${response.status}`);
        error.retryable = response.status === 429 || response.status >= 500;
        throw error;
      }
      return await response.json();
    } catch (error) {
      lastError = controller.signal.aborted ? Object.assign(new Error("Weather provider request timed out"), { retryable: true }) : error;
      if (!(lastError.retryable || lastError instanceof TypeError) || attempt === attempts) break;
      await sleep(400 * attempt);
    } finally { clearTimeout(timeout); }
  }
  throw lastError || new Error("Weather provider request failed");
}
function validateResponse(data, mode) {
  if (!data || typeof data !== "object" || !data.timezone) throw new Error("Weather provider response failed metadata validation");
  if ((mode === "hourly" || mode === "summary") && !data.hourly) throw new Error("Weather response is missing hourly data");
  if ((mode === "daily" || mode === "summary") && !data.daily) throw new Error("Weather response is missing daily data");
  if (mode === "summary" && !data.current) throw new Error("Weather response is missing current data");
}

// Server-internal signing: records and verifies the exact normalized request before upstream fetch.
async function loadWeatherRequest(request, options = {}) {
  if (!signingSecret || Buffer.byteLength(signingSecret, "utf8") < 32) {
    throw new Error("WEATHER_REQUEST_SIGNING_SECRET (minimum 32 characters) is required in production.");
  }
  const signedPayload = { method: "GET", path: "/api/weather", mode: request.mode,
    model: request.model, coordinates: { latitude: request.latitude, longitude: request.longitude },
    params: request.params, cacheKey: request.cacheKey };
  const signed = createWeatherRequestSignature(signedPayload, signingSecret);
  const signatureValid = verifyWeatherRequestSignature({ payload: signedPayload,
    timestamp: signed.timestamp, nonce: signed.nonce, signature: signed.signature,
    secret: signingSecret, consumeNonce: true });
  if (!signatureValid) throw new Error("Weather Atlas internal request signature verification failed");
  const data = await fetchWithRetry(request.url, options);
  validateResponse(data, request.mode);
  const entry = { data, metadata: { responseTime: Date.now(), timezone: data.timezone,
    mode: request.mode, model: request.model, latitude: request.latitude,
    longitude: request.longitude, requestSignature: {
      algorithm: signed.algorithm, version: signed.version, timestamp: signed.timestamp,
      nonce: signed.nonce, signature: signed.signature
    } } };
  writeCache(request.cacheKey, entry);
  return entry;
}
function serializeEntry(entry, request, cacheStatus, options = {}) {
  return { ...entry.data, generator: {
    mode: request.mode, model: request.model, cacheKey: request.cacheKey,
    cache: cacheStatus, responseTime: entry.metadata.responseTime,
    ageMs: Date.now() - entry.metadata.responseTime, timezone: entry.metadata.timezone,
    normalizedCoordinates: { latitude: request.latitude, longitude: request.longitude },
    params: request.params, requestSignature: entry.metadata.requestSignature,
    retryPolicy: { maxAttempts: options.attempts || 3, backoffMs: [400, 800], timeoutMs: options.timeoutMs || 12000 }
  } };
}

export function prefetchWeather(input, options = {}) {
  const request = buildWeatherRequest(input);
  if (readFreshCache(request)) return Promise.resolve({ skipped: true, reason: "fresh-cache", cacheKey: request.cacheKey });
  if (inflight.has(request.cacheKey)) return Promise.resolve({ skipped: true, reason: "already-in-flight", cacheKey: request.cacheKey });
  const task = loadWeatherRequest(request, options).finally(() => {
    if (inflight.get(request.cacheKey) === task) inflight.delete(request.cacheKey);
  });
  inflight.set(request.cacheKey, task);
  return task.then(() => ({ prefetched: true, cacheKey: request.cacheKey, mode: request.mode }))
    .catch(error => ({ prefetched: false, cacheKey: request.cacheKey, error: error.message }));
}
export async function generateWeather(input, options = {}) {
  const request = buildWeatherRequest(input);
  const cached = readFreshCache(request);
  if (cached) return serializeEntry(cached, request, "HIT", options);
  let task = inflight.get(request.cacheKey);
  const shared = Boolean(task);
  if (!task) {
    task = loadWeatherRequest(request, options).catch(error => {
      const stale = cache.get(request.cacheKey);
      if (stale) return { ...stale, stale: true, staleError: error.message };
      throw error;
    }).finally(() => {
      if (inflight.get(request.cacheKey) === task) inflight.delete(request.cacheKey);
    });
    inflight.set(request.cacheKey, task);
  }
  const entry = await task;
  const status = entry.stale ? "STALE_FALLBACK" : shared ? "INFLIGHT_SHARED" : "MISS";
  const result = serializeEntry(entry, request, status, options);
  if (entry.stale) result.generator.staleError = entry.staleError;
  return result;
}
export function clearWeatherCache() { cache.clear(); }
export const weatherGeneratorInternals = { cache, inflight, WEATHER_MODELS };
