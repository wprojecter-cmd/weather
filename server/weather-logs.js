const MAX_EVENTS = 100;
const events = [];
export function recordWeatherEvent(event) {
  const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...event };
  events.unshift(item);
  if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
  const safe = { ...item };
  delete safe.body;
  console.log("[weather-atlas]", JSON.stringify(safe));
  return item;
}
export function getWeatherEvents(limit = 50) {
  return events.slice(0, Math.max(1, Math.min(100, Number(limit) || 50)));
}
