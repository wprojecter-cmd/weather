const API_BASE = "https://api.open-meteo.com/v1/forecast";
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

export function normalizeCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw Object.assign(new Error("Invalid latitude: expected -90..90"), { status: 400 });
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw Object.assign(new Error("Invalid longitude: expected -180..180"), { status: 400 });
  }
  return {
    latitude: Math.round(lat * 1000) / 1000,
    longitude: Math.round(lon * 1000) / 1000
  };
}

export function buildWeatherRequest({ latitude, longitude, mode = "summary", forecastDays = 7, hourlyHours = 48 }) {
  const point = normalizeCoordinates(latitude, longitude);
  if (!["summary", "hourly", "daily"].includes(mode)) {
    throw Object.assign(new Error("mode must be summary, hourly, or daily"), { status: 400 });
  }
  const days = Math.max(1, Math.min(16, Math.trunc(Number(forecastDays) || 7)));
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
    mode, point.latitude.toFixed(3), point.longitude.toFixed(3),
    days, mode === "summary" || mode === "hourly" ? hours : 0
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

function ttlFor(entry, mode) {
  if (mode !== "daily" && mode !== "summary") return 55_000;
  const zone = entry?.timezone;
  if (!zone) return 55_000;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date());
    const hour = Number(parts.find(p => p.type === "hour")?.value);
    const minute = Number(parts.find(p => p.type === "minute")?.value);
    const localMinute = hour * 60 + minute;
    return localMinute <= 15 || localMinute >= 1425 ? 600_000 : 55_000;
  } catch {
    return 55_000;
  }
}

function freshEntry(key, mode) {
  const entry = cache.get(key);
  if (!entry) return null;
  return Date.now() - entry.metadata.responseTime <= ttlFor(entry.data, mode) ? entry : null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetry(url, { attempts = 3, timeoutMs = 12_000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Weather provider timed out")), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "WeatherAtlas/1.1 (weather dashboard)" },
        signal: controller.signal
      });
      if (!response.ok) {
        const error = new Error(`Weather provider returned HTTP ${response.status}`);
        error.retryable = response.status === 429 || response.status >= 500;
        throw error;
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      const retryable = error.name === "AbortError" || error.retryable || error instanceof TypeError;
      if (!retryable || attempt === attempts) break;
      await sleep(500 * attempt);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError || new Error("Weather provider request failed");
}

export async function generateWeather(input, options = {}) {
  const request = buildWeatherRequest(input);
  const cached = freshEntry(request.cacheKey, request.mode);
  if (cached) {
    return { ...cached.data, generator: { ...cached.metadata, cache: "HIT", cacheKey: request.cacheKey, mode: request.mode } };
  }

  let task = inflight.get(request.cacheKey);
  let shared = Boolean(task);
  if (!task) {
    task = (async () => {
      try {
        const data = await fetchWithRetry(request.url, options);
        if (!data || typeof data !== "object" || !data.timezone) {
          throw new Error("Weather provider response failed metadata validation");
        }
        if (request.mode === "hourly" && !data.hourly) throw new Error("Weather response is missing hourly data");
        if (request.mode === "daily" && !data.daily) throw new Error("Weather response is missing daily data");
        if (request.mode === "summary" && (!data.current || !data.hourly || !data.daily)) {
          throw new Error("Weather response is missing current, hourly, or daily data");
        }
        const metadata = { responseTime: Date.now(), timezone: data.timezone };
        const entry = { data, metadata };
        cache.set(request.cacheKey, entry);
        return entry;
      } catch (error) {
        const stale = cache.get(request.cacheKey);
        if (stale) return { ...stale, stale: true };
        throw error;
      } finally {
        inflight.delete(request.cacheKey);
      }
    })();
    inflight.set(request.cacheKey, task);
  }

  const entry = await task;
  const status = entry.stale ? "STALE_FALLBACK" : shared ? "INFLIGHT_SHARED" : "MISS";
  return {
    ...entry.data,
    generator: {
      mode: request.mode,
      cacheKey: request.cacheKey,
      cache: status,
      responseTime: entry.metadata.responseTime,
      ageMs: Date.now() - entry.metadata.responseTime,
      timezone: entry.metadata.timezone,
      normalizedCoordinates: { latitude: request.latitude, longitude: request.longitude },
      params: request.params,
      retryPolicy: { maxAttempts: 3, backoffMs: [500, 1000], timeoutMs: options.timeoutMs || 12000 }
    }
  };
}

export function clearWeatherCache() {
  cache.clear();
}

export const weatherGeneratorInternals = { cache, inflight };
