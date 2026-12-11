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
