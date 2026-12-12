const TILE_BASE = "https://tiles.zoom.earth";
const TIME_INDEX_BASE = `${TILE_BASE}/times`;
const HEIGHT_BY_LAYER = Object.freeze({
  precipitation: "surface",
  "wind-speed": "10m",
  "wind-gusts": "surface",
  temperature: "2m",
  "temperature-feel": "2m",
  "temperature-wet-bulb": "2m",
  humidity: "2m",
  "dew-point": "2m",
  pressure: "msl"
});
const MODEL_NAMES = new Set(["icon", "gfs"]);
const metadataCache = new Map();
const METADATA_TTL_MS = 60_000;

const fail = (message, status = 502) => Object.assign(new Error(message), { status });

function formatRunDate(date) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)}/${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

async function loadModelTimes(model, fetchImpl = globalThis.fetch) {
  const cached = metadataCache.get(model);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const url = `${TIME_INDEX_BASE}/${model}.json`;
  const response = await fetchImpl(url, {
    headers: { "User-Agent": "WeatherAtlas/1.2" },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw fail(`Zoom Earth times index returned HTTP ${response.status}`, response.status);
  const data = await response.json();
  if (!data || typeof data !== "object") throw fail("Zoom Earth times index is not a JSON object");
  metadataCache.set(model, { data, expiresAt: Date.now() + METADATA_TTL_MS });
  return data;
}

export async function resolveWeatherTileMetadata({ model = "icon", layer = "temperature", modelVersion = process.env.WEATHER_MODEL_VERSION || "1", now = Date.now(), fetchImpl } = {}) {
  if (!MODEL_NAMES.has(model)) throw fail("Unsupported forecast model", 400);
  const height = HEIGHT_BY_LAYER[layer];
  if (!height) throw fail("Unsupported weather tile layer", 400);
  const index = await loadModelTimes(model, fetchImpl);
  const runs = index?.[layer]?.[height];
  if (!runs || typeof runs !== "object") {
    throw fail(`Zoom Earth has no tile time index for ${model}/${layer}/${height}`, 404);
  }
  let closest = null;
  for (const [runTimestamp, hours] of Object.entries(runs)) {
    const runSeconds = Number(runTimestamp);
    if (!Number.isFinite(runSeconds) || !Array.isArray(hours)) continue;
    for (const hourValue of hours) {
      const hour = Number(hourValue);
      if (!Number.isFinite(hour) || hour < 0 || hour > 999) continue;
      const validTime = runSeconds * 1000 + hour * 3_600_000;
      const distance = Math.abs(validTime - now);
      if (!closest || distance < closest.distance) {
        closest = { runDate: new Date(runSeconds * 1000), forecastHour: hour, validTime: new Date(validTime), distance };
      }
    }
  }
  if (!closest || Number.isNaN(closest.runDate.getTime())) throw fail("No valid Zoom Earth forecast tile time is currently available", 404);
  const urlTemplate = `${TILE_BASE}/${model}/${encodeURIComponent(String(modelVersion))}/${layer}/webp/${height}/${formatRunDate(closest.runDate)}/f${String(closest.forecastHour).padStart(3, "0")}/{z}/{y}/{x}.webp`;
  return {
    provider: "Zoom Earth",
    model,
    modelVersion: String(modelVersion),
    layer,
    height,
    runDate: closest.runDate.toISOString(),
    forecastHour: closest.forecastHour,
    validTime: closest.validTime.toISOString(),
    urlTemplate,
    indexUrl: `${TIME_INDEX_BASE}/${model}.json`,
    expiresInSeconds: 60
  };
}

export const weatherTileLayers = Object.freeze(Object.keys(HEIGHT_BY_LAYER));
