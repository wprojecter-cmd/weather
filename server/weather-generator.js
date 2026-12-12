const API_URL = "https://api.zoom.earth/weather/";
const CACHE_LIMIT = 10;
const REQUEST_TIMEOUT_MS = 6000;
const DAILY_TTL_MS = 600000;
const LIVE_TTL_MS = 55000;
const CONDITIONS = Object.freeze([
  "sunShower", "rainVeryLight", "rainLight", "rainModerate", "rainHeavy",
  "rainExtreme", "hail", "snowLight", "snowModerate", "snowHeavy",
  "clearDay", "clearNight", "clearMostlyDay", "clearMostlyNight",
  "cloudPartlyDay", "cloudPartlyNight", "cloudOvercast", "windStrong"
]);
const HOURLY_FIELDS = Object.freeze([
  "cloud", "rain", "snow", "windSpeed", "windDirection", "windGusts",
  "temperature", "temperatureFeel", "temperatureWetBulb", "humidity",
  "dewPoint", "pressure"
]);
const DAILY_LAYER_PARAMETERS = Object.freeze({
  default: ["condition", "temperature"],
  precipitation: ["condition", "precipitation"],
  "wind-speed": ["windDirection", "windSpeed"],
  "wind-gusts": ["windDirection", "windGusts"],
  "temperature-feel": ["condition", "temperatureFeel"],
  humidity: ["condition", "humidity"],
  "dew-point": ["condition", "dewPoint"],
  "temperature-wet-bulb": ["condition", "temperatureWetBulb"],
  pressure: ["condition", "pressure"]
});

const JtProParameter = "total";

const httpError = (message, status = 502) => Object.assign(new Error(message), { status });

export function normalizeCoordinates(latitude, longitude) {
  const lat = Number(latitude), lon = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw httpError("Invalid latitude", 400);
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw httpError("Invalid longitude", 400);
  return { latitude: Math.round(lat * 1000) / 1000, longitude: Math.round(lon * 1000) / 1000 };
}

// Exact analyze-2 Request-Signature construction: DJB2 hash + timestamp/random
// suffix, base64, and the original Yt character transform (not HMAC).
const hex = (value, width = 2) => Number(value).toString(16).padStart(width, "0");
function hashDjb2(value) {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  return hash;
}
function transformSignature(value) {
  return value.replace(/[a-z]/gi, character => {
    const code = character.charCodeAt(0);
    const index = (31 & code) - 1;
    return String.fromCharCode(code - index + (index + 13) % 26);
  });
}
export function createAnalyze2RequestSignature(longitude, latitude, timestamp = Date.now(), random = Math.random) {
  const signaturePayload = [
    hex(hashDjb2([longitude, latitude, timestamp].join("~")), 8),
    hex(timestamp, 12),
    hex((256 * random()) | 0)
  ].join(".");
  return transformSignature(Buffer.from(signaturePayload, "utf8").toString("base64"));
}

export function buildWeatherRequest({
  latitude, longitude, mode = "summary", layer = "satellite",
  model = "icon", modelVersion, pro = false, forecastDays
}) {
  const point = normalizeCoordinates(latitude, longitude);
  const isDaily = mode === "daily";
  const params = {
    longitude: point.longitude,
    latitude: point.latitude,
    timeZone: true
  };
  let cacheParts;
  if (isDaily) {
    const parameters = DAILY_LAYER_PARAMETERS[layer] || DAILY_LAYER_PARAMETERS.default;
    params.daily = {
      days: parameters,
      conditions: parameters.includes("condition") ? CONDITIONS : []
    };
    cacheParts = [...parameters, point.longitude, point.latitude];
    if (pro) {
      params.daily.total = 10;
      cacheParts.push(10);
    }
  } else {
    params.hourly = {
      hours: HOURLY_FIELDS,
      sunrise: true,
      sunset: true,
      model,
      ...({ modelVersion: modelVersion ?? "1" })
    };
    cacheParts = [model, point.longitude, point.latitude];
  }
  return {
    mode: isDaily ? "daily" : "summary",
    isDaily,
    latitude: point.latitude,
    longitude: point.longitude,
    params,
    cacheKey: cacheParts.join("~"),
    url: API_URL,
    method: "POST"
  };
}

function timezoneOffset(date, timeZone) {
  if (!timeZone) return date.getTimezoneOffset() * 60000;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const asUtc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute), Number(values.second));
    return asUtc - date.getTime();
  } catch { return 0; }
}
export function isWeatherCacheFresh(entry, isDaily, now = Date.now()) {
  if (!entry?.metadata?.responseTime) return false;
  const local = new Date(now - timezoneOffset(new Date(now), entry.metadata.timeZone));
  const minuteOfDay = 60 * local.getUTCHours() + local.getUTCMinutes();
  const ttl = isDaily && !(minuteOfDay <= 15 || minuteOfDay >= 1425) ? DAILY_TTL_MS : LIVE_TTL_MS;
  return entry.metadata.responseTime > now - ttl;
}

class LruMap extends Map {
  constructor(limit) { super(); this.limit = limit; }
  get(key) {
    if (!super.has(key)) return undefined;
    const value = super.get(key);
    super.delete(key);
    super.set(key, value);
    return value;
  }
  set(key, value) {
    if (super.has(key)) super.delete(key);
    else if (this.size >= this.limit) super.delete(super.keys().next().value);
    super.set(key, value);
    return this;
  }
}

async function requestWeather(request, { fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS, now = Date.now, random = Math.random, onEvent = () => {} } = {}) {
  const startedAt = Date.now();
  const requestId = `wx-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;
  const log = (event) => onEvent({ requestId, mode: request.mode, latitude: request.latitude, longitude: request.longitude, model: request.params.hourly?.model || null, layer: request.params.hourly ? "hourly" : "daily", ...event });
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {
    "Content-Type": "application/json",
    "Request-Signature": createAnalyze2RequestSignature(request.longitude, request.latitude, now(), random)
  };
  try {
    log({ phase: "request-start", method: "POST", target: request.url, signatureHeaderAttached: Boolean(headers["Request-Signature"]), payloadKeys: Object.keys(request.params), attemptStartedAt: new Date(startedAt).toISOString() });
    const response = await fetchImpl(request.url, {
      method: "POST", headers, body: JSON.stringify(request.params), signal: controller.signal
    });
    log({ phase: "response-headers", upstreamStatus: response.status, upstreamStatusText: response.statusText || "", contentType: response.headers?.get?.("Content-Type") || "", durationMs: Date.now() - startedAt });
    if (response.status === 204) {
      log({ phase: "response-empty", upstreamStatus: 204, durationMs: Date.now() - startedAt });
      return undefined;
    }
    const contentType = response.headers?.get?.("Content-Type") || "";
    let data;
    if (contentType.includes("json")) data = await response.json();
    else {
      const body = await response.text();
      const error = httpError(response.ok ? "Weather API returned a non-JSON response" : "Weather API request failed", response.status);
      error.providerBody = String(body || "").slice(0, 4000);
      error.providerStatus = response.status;
      log({ phase: "response-invalid", upstreamStatus: response.status, responseBytes: String(body || "").length, bodyPreview: String(body || "").slice(0, 500), durationMs: Date.now() - startedAt });
      error.providerStatusText = response.statusText || "";
      throw error;
    }
    if (!response.ok) {
      const error = httpError(typeof data?.error === "string" ? data.error : "Weather API returned HTTP " + response.status, response.status);
      error.providerBody = JSON.stringify(data).slice(0, 4000);
      error.providerStatusText = response.statusText || "";
      error.providerStatus = response.status;
      log({ phase: "response-error", upstreamStatus: response.status, bodyPreview: error.providerBody.slice(0, 500), durationMs: Date.now() - startedAt });
      throw error;
    }
    if (data && typeof data === "object" && data.error) {
      const error = httpError(String(data.error), response.status);
      error.providerBody = JSON.stringify(data).slice(0, 4000);
      error.providerStatus = response.status;
      log({ phase: "provider-error", upstreamStatus: response.status, bodyPreview: error.providerBody.slice(0, 500), durationMs: Date.now() - startedAt });
      throw error;
    }
    if (data && (data.metadata == null || (request.isDaily ? data.daily == null : data.hourly == null))) {
      const error = httpError("Weather API response is missing required fields", 502);
      error.providerBody = JSON.stringify(data).slice(0, 4000);
      error.providerStatus = response.status;
      log({ phase: "response-invalid-shape", upstreamStatus: response.status, responseKeys: Object.keys(data || {}), metadataKeys: Object.keys(data?.metadata || {}), hourlyShape: summarizeHourlyShape(data?.hourly), durationMs: Date.now() - startedAt });
      throw error;
    }
    if (!request.isDaily && !hasHourlyForecastValues(data?.hourly)) {
      const error = httpError("Zoom Earth returned HTTP 200, but hourly forecast values are missing (only request metadata was returned).", 502);
      error.providerBody = JSON.stringify(data).slice(0, 4000);
      error.providerStatus = response.status;
      log({ phase: "response-no-forecast-values", upstreamStatus: response.status, responseKeys: Object.keys(data || {}), hourlyShape: summarizeHourlyShape(data?.hourly), durationMs: Date.now() - startedAt });
      throw error;
    }
    log({ phase: "response-success", upstreamStatus: response.status, responseKeys: Object.keys(data || {}), metadataKeys: Object.keys(data?.metadata || {}), hourlyShape: summarizeHourlyShape(data?.hourly), dailyKeys: Object.keys(data?.daily || {}), durationMs: Date.now() - startedAt });
    return { data, upstreamStatus: response.status, upstreamStatusText: response.statusText || "OK" };
  } catch (error) {
    if (controller.signal.aborted) {
      log({ phase: "timeout", durationMs: Date.now() - startedAt, error: "Timeout" });
      throw httpError("Timeout", 408);
    }
    if (error?.status) throw error;
    log({ phase: "network-error", durationMs: Date.now() - startedAt, error: error?.message || "Network error" });
    throw httpError(error?.message || "Network error", 502);
  } finally {
    clearTimeout(timeout);
  }
}

function summarizeHourlyShape(hourly) {
  if (!hourly || typeof hourly !== "object") return { type: typeof hourly, keys: [], valueTypes: {}, numericArrayFields: {} };
  const valueTypes = {};
  const numericArrayFields = {};
  for (const [key, value] of Object.entries(hourly)) {
    valueTypes[key] = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    if (Array.isArray(value)) {
      const numericCount = value.filter(item => typeof item === "number" && Number.isFinite(item)).length;
      numericArrayFields[key] = { length: value.length, numericCount };
    }
  }
  return { type: "object", keys: Object.keys(hourly), valueTypes, numericArrayFields };
}

function hasHourlyForecastValues(hourly) {
  if (!hourly || typeof hourly !== "object" || !Array.isArray(hourly.hours)) return false;
  return hourly.hours.some(row => row && typeof row === "object" &&
    HOURLY_FIELDS.some(field => typeof row[field] === "number" && Number.isFinite(row[field])));
}
export function createWeatherGenerator() {
  const cache = new LruMap(CACHE_LIMIT);
  const inflight = new Map();
  const getFresh = request => {
    const entry = cache.get(request.cacheKey);
    return entry && isWeatherCacheFresh(entry, request.isDaily) ? entry : null;
  };
  const save = (key, entry) => {
    entry.metadata.responseTime = Date.now();
    cache.set(key, entry);
  };
  const load = async (request, options = {}, attempt = 1) => {
    try {
      const upstream = await requestWeather(request, { ...options, onEvent: options.onEvent });
      const data = upstream?.data;
      if (!data || !data.metadata || (request.isDaily ? !data.daily : !data.hourly)) {
        throw httpError("Invalid weather API response", 502);
      }
      const entry = {
        ...data,
        metadata: { ...data.metadata },
        weatherAtlas: {
          upstreamStatus: upstream.upstreamStatus,
          upstreamStatusText: upstream.upstreamStatusText,
          receivedAt: new Date().toISOString(),
          responseKeys: Object.keys(data || {}),
          metadataKeys: Object.keys(data.metadata || {})
        }
      };
      save(request.cacheKey, entry);
      return entry;
    } catch (error) {
      if (attempt < 3 && !/^(Invalid|Missing|Bad)/.test(error?.message || "")) {
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        return load(request, options, attempt + 1);
      }
      const stale = cache.get(request.cacheKey);
      if (stale) return stale;
      throw error;
    }
  };
  const generateWeather = async (input, options = {}) => {
    const request = buildWeatherRequest(input);
    const cached = getFresh(request);
    if (cached) return { ...cached, generator: { ...(cached.weatherAtlas || {}), cache: "HIT", cacheKey: request.cacheKey } };
    let task = inflight.get(request.cacheKey);
    const shared = Boolean(task);
    if (!task) {
      task = load(request, options).finally(() => {
        if (inflight.get(request.cacheKey) === task) inflight.delete(request.cacheKey);
      });
      inflight.set(request.cacheKey, task);
    }
    const entry = await task;
    return {
      ...entry,
      generator: { ...(entry.weatherAtlas || {}), cache: shared ? "INFLIGHT_SHARED" : "MISS", cacheKey: request.cacheKey }
    };
  };
  const prefetchWeather = async (input, options = {}) => {
    const request = buildWeatherRequest({ ...input, mode: "daily" });
    if (getFresh(request)) return { skipped: true, reason: "fresh-cache", cacheKey: request.cacheKey };
    if (inflight.has(request.cacheKey)) return { skipped: true, reason: "already-in-flight", cacheKey: request.cacheKey };
    const task = load(request, options).finally(() => {
      if (inflight.get(request.cacheKey) === task) inflight.delete(request.cacheKey);
    });
    inflight.set(request.cacheKey, task);
    try {
      await task;
      return { prefetched: true, cacheKey: request.cacheKey, mode: "daily" };
    } catch (error) {
      return { prefetched: false, cacheKey: request.cacheKey, error: error.message };
    }
  };
  return { generateWeather, prefetchWeather, clearWeatherCache: () => cache.clear(), cache, inflight };
}

const defaultGenerator = createWeatherGenerator();
export const generateWeather = (input, options) => defaultGenerator.generateWeather(input, options);
export const prefetchWeather = (input, options) => defaultGenerator.prefetchWeather(input, options);
export const clearWeatherCache = () => defaultGenerator.clearWeatherCache();
export const weatherGeneratorInternals = { cache: defaultGenerator.cache, inflight: defaultGenerator.inflight, API_URL, CONDITIONS, HOURLY_FIELDS };
