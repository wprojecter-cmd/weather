# Weather Atlas

Interactive weather map with live conditions, forecast, radar layer and a safe request-signature diagnostics lab.

## Stack
- React + Vite + Leaflet
- Node.js + Express API
- Open-Meteo for current conditions, hourly/daily forecasts and geocoding
- RainViewer radar tiles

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

The response always contains `send: false` and `networkAttempted: false`.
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
