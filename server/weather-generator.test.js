import test from "node:test";
import assert from "node:assert/strict";
import { buildWeatherRequest, normalizeCoordinates } from "./weather-generator.js";

test("normalizes coordinates to three decimal places", () => {
  assert.deepEqual(normalizeCoordinates(55.75391, 37.62084), {
    latitude: 55.754, longitude: 37.621
  });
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
