import crypto from "node:crypto";
import { createWeatherRequestSignature, verifyWeatherRequestSignature } from "./signature.js";

const API_BASE = "https://api.open-meteo.com/v1/forecast";
const WEATHER_MODELS = new Set([
  "best_match", "icon_seamless", "icon_global", "icon_eu", "icon_d2",
  "gfs_seamless", "ncep_gfs_global", "ncep_gfs_graphcast025",
  "ecmwf_ifs", "ecmwf_ifs025", "jma_seamless", "gem_global",
  "meteofrance_seamless", "cma_grapes_global", "bom_access_global"
]);
const processSigningSecret = process.env.WEATHER_REQUEST_SIGNING_SECRET ||
  process.env.DIAGNOSTIC_HMAC_SECRET || crypto.randomBytes(32).toString("hex");

const CACHE_LIMIT = 500;
const cache = new Map();
const inflight = new Map();

const HOURLY_FIELDS = [
  "temperature_2m", "precipitation_probability", "precipitation",
  "relative_humidity_2m", "cloud_cover", "pressure_msl", "wind_speed_10m"
];
const DAILY_FIELDS = [
  "weather_code", "temperature_2m_max", "temperature_2m_min",
  "sunrise", "sunset", "precipitation_sum",
  "precipitation_probability_max", "wind_speed_10m_max"
];
const CURRENT_FIELDS = [
  "temperature_2m", "relative_humidity_2m", "apparent_temperature",
  "is_day", "precipitation", "rain", "showers", "snowfall",
  "weather_code", "cloud_cover", "pressure_msl", "wind_speed_10m",
  "wind_direction_10m"
];

const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

export function normalizeCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw httpError("Invalid latitude: expected -90..90");
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw httpError("Invalid longitude: expected -180..180");
  }
  return {
    latitude: Math.round(lat * 1000) / 1000,
    longitude: Math.round(lon * 1000) / 1000
  };
}

// Pl(type): normalize coordinates, construct provider parameters and a stable cache key.
export function buildWeatherRequest({
  latitude,
  longitude,
  mode = "summary",
  forecastDays = 7,
  hourlyHours = 48
}) {
  const point = normalizeCoordinates(latitude, longitude);
  if (!["summary", "hourly", "daily"].includes(mode)) {
    throw httpError("mode must be summary, hourly, or daily");
  }

  if (!WEATHER_MODELS.has(model)) throw httpError("Unsupported weather model");\n  const days = Math.max(1, Math.min(16, Math.trunc(Number(forecastDays) || 7)));
  const hours = Math.max(1, Math.min(168, Math.trunc(Number(hourlyHours) || 48)));
  const params = {
    latitude: point.latitude,
    longitude: point.longitude,
    timezone: "auto",
    forecast_days: String(days)
  };

  if (mode === "summary" || mode === "hourly") {
    params.hourly = HOURLY_FIELDS.join(",");
    params.forecast_hours = String(hours);
  }
  if (mode === "summary") params.current = CURRENT_FIELDS.join(",");
  if (mode === "summary" || mode === "daily") params.daily = DAILY_FIELDS.join(",");

  const cacheKey = [
    mode,
    point.latitude.toFixed(3),
    point.longitude.toFixed(3),
    days,
    mode === "summary" || mode === "hourly" ? hours : 0,
    params.current || "",
    params.hourly || "",
    params.daily || ""
  ].join("~");

  return {
    mode,
    cacheKey,
    latitude: point.latitude,
    longitude: point.longitude,
    params,
    url: `${API_BASE}?${new URLSearchParams(params)}`
  };
}

// zl(request): cache freshness. Daily products are refreshed less frequently.
export function isWeatherCacheFresh(entry, mode, now = Date.now()) {
  if (!entry?.metadata?.responseTime) return false;
  const ttl = mode === "daily" ? 600_000 : 55_000;
  return now - entry.metadata.responseTime <= ttl;
}

function readFreshCache(request) {
  const entry = cache.get(request.cacheKey);
  if (!entry || !isWeatherCacheFresh(entry, request.mode)) return null;
  // Refresh insertion order to keep the Map as a small LRU cache.
  cache.delete(request.cacheKey);
  cache.set(request.cacheKey, entry);
  return entry;
}

function writeCache(key, entry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetry(url, { attempts = 3, timeoutMs = 12_000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "WeatherAtlas/1.2 (weather dashboard)" },
        signal: controller.signal
      });
      if (!response.ok) {
        const error = new Error(`Weather provider returned HTTP ${response.status}`);
        error.retryable = response.status === 429 || response.status >= 500;
        throw error;
      }
      return await response.json();
    } catch (error) {
      lastError = controller.signal.aborted
        ? Object.assign(new Error("Weather provider request timed out"), { retryable: true })
        : error;
      const retryable = lastError.retryable || lastError instanceof TypeError;
      if (!retryable || attempt === attempts) break;
      await sleep(400 * attempt);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError || new Error("Weather provider request failed");
}

function validateResponse(data, mode) {
  if (!data || typeof data !== "object" || !data.timezone) {
    throw new Error("Weather provider response failed metadata validation");
  }
  if (mode === "hourly" && !data.hourly) throw new Error("Weather response is missing hourly data");
  if (mode === "daily" && !data.daily) throw new Error("Weather response is missing daily data");
  if (mode === "summary" && (!data.current || !data.hourly || !data.daily)) {
    throw new Error("Weather response is missing current, hourly, or daily data");
  }
}

// jl(request): the single provider-loading path used by normal loads and prefetches.
async function loadWeatherRequest(request, options = {}) {
  const data = await fetchWithRetry(request.url, options);
  validateResponse(data, request.mode);
  const entry = {
    data,
    metadata: {
      responseTime: Date.now(),
      timezone: data.timezone,
      mode: request.mode,
      latitude: request.latitude,
      longitude: request.longitude
    }
  };
  writeCache(request.cacheKey, entry);
  return entry;
}

function serializeEntry(entry, request, cacheStatus, options = {}) {
  return {
    ...entry.data,
    generator: {
      mode: request.mode,
      cacheKey: request.cacheKey,
      cache: cacheStatus,
      responseTime: entry.metadata.responseTime,
      ageMs: Date.now() - entry.metadata.responseTime,
      timezone: entry.metadata.timezone,
      normalizedCoordinates: {
        latitude: request.latitude,
        longitude: request.longitude
      },
      params: request.params,
      retryPolicy: {
        maxAttempts: options.attempts || 3,
        backoffMs: [400, 800],
        timeoutMs: options.timeoutMs || 12_000
      }
    }
  };
}

// Fl(type): background prefetch skips summary, valid cache and duplicate in-flight work.
export function prefetchWeather(input, options = {}) {
  const request = buildWeatherRequest(input);
  if (request.mode === "summary") {
    return Promise.resolve({ skipped: true, reason: "summary-prefetch-disabled", cacheKey: request.cacheKey });
  }
  if (readFreshCache(request)) {
    return Promise.resolve({ skipped: true, reason: "fresh-cache", cacheKey: request.cacheKey });
  }
  if (inflight.has(request.cacheKey)) {
    return Promise.resolve({ skipped: true, reason: "already-in-flight", cacheKey: request.cacheKey });
  }

  const task = loadWeatherRequest(request, options)
    .finally(() => {
      if (inflight.get(request.cacheKey) === task) inflight.delete(request.cacheKey);
    });
  inflight.set(request.cacheKey, task);
  return task
    .then(() => ({ prefetched: true, cacheKey: request.cacheKey, mode: request.mode }))
    .catch(error => ({ prefetched: false, cacheKey: request.cacheKey, error: error.message }));
}

// load(...): cache -> shared in-flight request -> provider load -> stale fallback.
export async function generateWeather(input, options = {}) {
  const request = buildWeatherRequest(input);
  const cached = readFreshCache(request);
  if (cached) return serializeEntry(cached, request, "HIT", options);

  let task = inflight.get(request.cacheKey);
  const shared = Boolean(task);
  if (!task) {
    task = loadWeatherRequest(request, options)
      .catch(error => {
        const stale = cache.get(request.cacheKey);
        if (stale) return { ...stale, stale: true, staleError: error.message };
        throw error;
      })
      .finally(() => {
        if (inflight.get(request.cacheKey) === task) inflight.delete(request.cacheKey);
      });
    inflight.set(request.cacheKey, task);
  }

  const entry = await task;
  const status = entry.stale ? "STALE_FALLBACK" : shared ? "INFLIGHT_SHARED" : "MISS";
  return {
    ...serializeEntry(entry, request, status, options),
    ...(entry.stale ? { generator: {
      ...serializeEntry(entry, request, status, options).generator,
      staleError: entry.staleError
    } } : {})
  };
}

export function clearWeatherCache() {
  cache.clear();
}

export const weatherGeneratorInternals = { cache, inflight };
