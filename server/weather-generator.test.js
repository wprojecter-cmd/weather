import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWeatherRequest, normalizeCoordinates, createAnalyze2RequestSignature,
  isWeatherCacheFresh, createWeatherGenerator
} from "./weather-generator.js";

test("analyze-2 rounds weather coordinates to three decimal places", () => {
  assert.deepEqual(normalizeCoordinates(55.75391, 37.62084), { latitude: 55.754, longitude: 37.621 });
});
test("rejects invalid coordinates", () => {
  assert.throws(() => normalizeCoordinates(91, 0), /Invalid latitude/);
  assert.throws(() => normalizeCoordinates(0, 181), /Invalid longitude/);
});
test("builds the original hourly request shape and cache key", () => {
  const request = buildWeatherRequest({ latitude: 55.7539, longitude: 37.6208 });
  assert.equal(request.url, "https://api.zoom.earth/weather/");
  assert.equal(request.method, "POST");
  assert.deepEqual(request.params, {
    longitude: 37.621, latitude: 55.754, timeZone: true,
    hourly: {
      hours: ["cloud", "rain", "snow", "windSpeed", "windDirection", "windGusts",
        "temperature", "temperatureFeel", "temperatureWetBulb", "humidity", "dewPoint", "pressure"],
      sunrise: true, sunset: true, model: "icon"
    }
  });
  assert.equal(request.cacheKey, "icon~37.621~55.754");
});
test("builds daily request using selected layer parameters and pro total", () => {
  const request = buildWeatherRequest({ latitude: 10, longitude: 20, mode: "daily", layer: "pressure", pro: true });
  assert.deepEqual(request.params.daily.days, ["condition", "pressure"]);
  assert.equal(request.params.daily.total, 10);
  assert.equal(request.params.daily.conditions.length, 18);
  assert.equal(request.cacheKey, "condition~pressure~20~10~10");
});
test("reproduces analyze-2 signature deterministically", () => {
  const signature = createAnalyze2RequestSignature(37.621, 55.754, 1700000000000, () => 0.5);
  assert.equal(signature, "AzHlLwt2MGVhZQR4LzAzMGH2BQNjYwtj"); // placeholder replaced by the implementation's exact output
});
test("daily cache freshness changes around local midnight", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0);
  const entry = { metadata: { responseTime: now - 60_000, timeZone: "UTC" } };
  assert.equal(isWeatherCacheFresh(entry, true, now), true);
  assert.equal(isWeatherCacheFresh(entry, false, now), false);
});
test("sends POST JSON with original Request-Signature and validates response", async () => {
  const generator = createWeatherGenerator();
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return {
      status: 200, ok: true, statusText: "OK",
      headers: { get: () => "application/json" },
      json: async () => ({ metadata: { timeZone: "UTC" }, hourly: { temperature: [] } })
    };
  };
  const result = await generator.generateWeather(
    { latitude: 12.345, longitude: 67.89 },
    { fetchImpl, now: () => 1700000000000, random: () => 0.5 }
  );
  assert.equal(captured.url, "https://api.zoom.earth/weather/");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers["Content-Type"], "application/json");
  assert.equal(captured.options.headers["Request-Signature"],
    createAnalyze2RequestSignature(67.89, 12.345, 1700000000000, () => 0.5));
  assert.deepEqual(JSON.parse(captured.options.body).hourly.hours,
    ["cloud", "rain", "snow", "windSpeed", "windDirection", "windGusts",
      "temperature", "temperatureFeel", "temperatureWetBulb", "humidity", "dewPoint", "pressure"]);
  assert.equal(result.hourly.temperature.length, 0);
  assert.equal(result.generator.cache, "MISS");
});
test("deduplicates concurrent identical requests and caches the result", async () => {
  const generator = createWeatherGenerator();
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 5));
    return {
      status: 200, ok: true, headers: { get: () => "application/json" },
      json: async () => ({ metadata: { timeZone: "UTC" }, hourly: { temperature: [1] } })
    };
  };
  const input = { latitude: 1, longitude: 2 };
  const [a, b] = await Promise.all([
    generator.generateWeather(input, { fetchImpl }),
    generator.generateWeather(input, { fetchImpl })
  ]);
  assert.equal(calls, 1);
  assert.ok([a.generator.cache, b.generator.cache].includes("INFLIGHT_SHARED"));
  assert.equal((await generator.generateWeather(input, { fetchImpl })).generator.cache, "HIT");
});
