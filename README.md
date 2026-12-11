# Weather Atlas

Interactive weather map with live conditions, forecast, radar layer and a safe request-signature diagnostics lab.

## Stack
- React + Vite + Leaflet
- Node.js + Express API
- Open-Meteo for current conditions, hourly/daily forecasts and geocoding
- RainViewer radar tiles
- Server-side weather generator with normalized coordinates, hourly/daily/summary modes, timezone-aware caching, in-flight request deduplication, response validation and retry handling

## Local development
```bash
npm install
npm run dev
```
The Vite development server proxies `/api` to the Node API on port 4175. For production: `npm run build` then `npm start`.

## Environment
Copy `.env.example` to `.env`:
- `PORT` — server port (default 4175)
- `DIAGNOSTIC_HMAC_SECRET` — optional secret used only for local diagnostic signatures; set a long random value in production
- `NODE_ENV` — `development` or `production`

No Zoom Earth private signature algorithm is implemented. The diagnostics lab signs a local test payload and has a hard-coded `.invalid` target with network sending disabled.

## Request-signature diagnostics

The diagnostics panel accepts a JSON object and sends it only to the local
Weather Atlas backend at `POST /api/diagnostics/signature`. The backend:

- validates optional `latitude`/`lat` and `longitude`/`lon` values;
- canonicalizes JSON by sorting object keys (array order is preserved);
- reports the canonical JSON, UTF-8 byte length and SHA-256 payload digest;
- generates a fresh timestamp and nonce, then signs the canonical test payload
  with HMAC-SHA256 using `DIAGNOSTIC_HMAC_SECRET`;
- returns a simulated request description targeting
  `https://diagnostic.invalid/request`.

The response always contains `send: false` and `networkAttempted: false`. The diagnostics UI also has a verification button that posts the generated test payload, timestamp, nonce and signature to `POST /api/diagnostics/verify`; the server recomputes HMAC-SHA256 and uses a constant-time comparison. This verifies only Weather Atlas test signatures, not Zoom Earth signatures.

## Weather generator

- `GET /api/weather?lat=55.7539&lon=37.6208` — complete current + hourly + daily forecast.
- Add `mode=hourly` or `mode=daily` for focused responses; `days` and `hours` are bounded by the server.
- Coordinates are validated and rounded to three decimals. Cache keys include mode, normalized coordinates and forecast range. Concurrent identical requests share one upstream request.
- Successful responses are cached with a short TTL (55 seconds; daily/summary data may use a 10-minute window near local midnight). Failed refreshes may return a previously cached response.
- Run `npm test` for request-builder, caching and local-signature tests.
There is no code path that forwards this diagnostic request to that URL or to
Zoom Earth's API. The generated `x-weather-test-signature` is an application-
specific test value; it is not compatible with, derived from, or a recreation
of Zoom Earth's private request-signing mechanism.

Example request body:

```json
{
  "payload": {
    "latitude": 55.7539,
    "longitude": 37.6208,
    "params": {
      "interval": "hourly"
    }
  }
}
```

Invalid coordinates return HTTP 400; payloads larger than 12 KB return HTTP 413.
