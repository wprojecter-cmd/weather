import test from "node:test";
import assert from "node:assert/strict";
import { buildWeatherRequest, normalizeCoordinates, generateWeather, clearWeatherCache } from "./weather-generator.js";

test("normalizes coordinates to three decimal places", () => {
  assert.deepEqual(normalizeCoordinates(55.75391, 37.62084), { latitude: 55.754, longitude: 37.621 });
});
test("rejects invalid coordinates", () => {
  assert.throws(() => normalizeCoordinates(91, 0), /Invalid latitude/);
  assert.throws(() => normalizeCoordinates(0, 181), /Invalid longitude/);
});
test("builds summary request with current, hourly, daily and automatic timezone", () => {
  const request = buildWeatherRequest({ latitude: 55.7539, longitude: 37.6208 });
  assert.equal(request.mode, "summary");
  assert.equal(request.params.timezone, "auto");
  assert.ok(request.params.current.includes("temperature_2m"));
  assert.ok(request.params.hourly.includes("precipitation_probability"));
  assert.ok(request.params.daily.includes("sunrise"));
  assert.match(request.cacheKey, /^summary~/);
});
test("supports independent hourly and daily request modes", () => {
  const hourly = buildWeatherRequest({ latitude: 0, longitude: 0, mode: "hourly" });
  const daily = buildWeatherRequest({ latitude: 0, longitude: 0, mode: "daily" });
  assert.ok(hourly.params.hourly);
  assert.equal(hourly.params.daily, undefined);
  assert.ok(daily.params.daily);
  assert.equal(daily.params.hourly, undefined);
});
test("shares concurrent identical requests and caches the response", async () => {
  clearWeatherCache();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { ok: true, json: async () => ({ timezone: "UTC", current: { temperature_2m: 12 }, hourly: { time: [], temperature_2m: [] }, daily: { time: [], weather_code: [] } }) };
  };
  try {
    const input = { latitude: 12.345, longitude: 67.89 };
    const [one, two] = await Promise.all([generateWeather(input), generateWeather(input)]);
    assert.equal(calls, 1);
    assert.equal(one.current.temperature_2m, 12);
    assert.ok(["MISS", "INFLIGHT_SHARED"].includes(one.generator.cache));
    assert.ok(["MISS", "INFLIGHT_SHARED"].includes(two.generator.cache));
    const cached = await generateWeather(input);
    assert.equal(cached.generator.cache, "HIT");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    clearWeatherCache();
  }
});

import { isWeatherCacheFresh } from "./weather-generator.js";

test("daily cache has a longer freshness window than live weather", () => {
  const now = 1_000_000;
  const entry = { metadata: { responseTime: now - 60_000 } };
  assert.equal(isWeatherCacheFresh(entry, "summary", now), false);
  assert.equal(isWeatherCacheFresh(entry, "hourly", now), false);
  assert.equal(isWeatherCacheFresh(entry, "daily", now), true);
});
