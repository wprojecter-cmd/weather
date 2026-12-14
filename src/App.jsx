import { useCallback, useEffect, useMemo, useState } from "react";
import { MapContainer, TileLayer, Marker, Popup, Pane, useMapEvents, useMap } from "react-leaflet";
import L from "leaflet";

const pin = new L.Icon({
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
  iconSize: [25, 41], iconAnchor: [12, 41]
});
const initial = { lat: 55.7539, lon: 37.6208 };
const weatherText = {};
const WEATHER_LAYERS = [
  { id: "precipitation", label: "Осадки" },
  { id: "wind-speed", label: "Скорость ветра" },
  { id: "wind-gusts", label: "Порывы ветра" },
  { id: "temperature", label: "Температура" },
  { id: "temperature-feel", label: "Ощущаемая температура" },
  { id: "temperature-wet-bulb", label: "Температура влажного термометра" },
  { id: "humidity", label: "Влажность" },
  { id: "dew-point", label: "Точка росы" },
  { id: "pressure", label: "Атмосферное давление" }
];
const HOURLY_FIELDS = ["cloud","rain","snow","windSpeed","windDirection","windGusts","temperature","temperatureFeel","temperatureWetBulb","humidity","dewPoint","pressure"];
const fmt = (v, unit = "") => Number.isFinite(v) ? `${Math.round(v)}${unit}` : "—";

function MapClick({ onPick }) {
  useMapEvents({ click(e) { onPick({ lat: e.latlng.lat, lon: e.latlng.lng }); } });
  return null;
}
function FlyTo({ point }) {
  const map = useMap();
  useEffect(() => { map.flyTo([point.lat, point.lon], Math.max(map.getZoom(), 7), { duration: 0.8 }); }, [point, map]);
  return null;
}

function StormsLayer({ visible, onStatus }) {
  const map = useMap();
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let group = L.layerGroup().addTo(map);
    const esc = value => String(value ?? "—").replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[ch]));
    const coords = value => Array.isArray(value) && value.length >= 2 &&
      Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))
      ? [Number(value[1]), Number(value[0])] : null;
    const render = payload => {
      const storms = Array.isArray(payload) ? payload : Array.isArray(payload?.storms) ? payload.storms :
        Array.isArray(payload?.data) ? payload.data : payload && Array.isArray(payload.track) ? [payload] : [];
      for (const storm of storms) {
        if (!storm || !Array.isArray(storm.track)) continue;
        const cone = Array.isArray(storm.cone) ? storm.cone.map(coords).filter(Boolean) : [];
        if (cone.length >= 3) L.polygon(cone, {
          color: "#f59e0b", weight: 1.5, opacity: 0.85,
          fillColor: "#f59e0b", fillOpacity: 0.13, dashArray: "5 5"
        }).bindPopup("<b>" + esc(storm.title || storm.name) + " — прогнозная область</b>").addTo(group);
        const track = storm.track.filter(p => coords(p.coordinates));
        for (let i = 1; i < track.length; i++) {
          const point = track[i], previous = track[i - 1];
          const spline = Array.isArray(point.spline) ? point.spline.map(coords).filter(Boolean) : [];
          const segment = spline.length >= 2 ? spline : [coords(previous.coordinates), coords(point.coordinates)].filter(Boolean);
          if (segment.length >= 2) L.polyline(segment, {
            color: point.forecast ? "#fbbf24" : "#38bdf8",
            weight: 3, opacity: 0.95, dashArray: point.forecast ? "7 7" : null
          }).addTo(group);
        }
        track.forEach(point => {
          const position = coords(point.coordinates);
          if (!position) return;
          const popup = "<b>" + esc(storm.title || storm.name) + "</b><br/>" +
            esc(point.description || point.code) + "<br/>" +
            "Время: " + esc(new Date(point.date).toLocaleString("ru-RU", { timeZone: "UTC" }) + " UTC") + "<br/>" +
            "Ветер: " + esc(point.wind) + " узлов<br/>" +
            "Давление: " + esc(point.pressure == null ? "—" : point.pressure + " гПа") +
            "<br/>" + (point.forecast ? "Прогноз" : "Наблюдение");
          L.circleMarker(position, {
            radius: point.forecast ? 4 : 5,
            color: point.forecast ? "#fbbf24" : "#e0f2fe",
            weight: 2, fillColor: point.forecast ? "#f59e0b" : "#0284c7", fillOpacity: 0.95
          }).bindPopup(popup).addTo(group);
        });
      }
      if (!storms.length && onStatus) onStatus({ count: 0, message: "Активных штормов не найдено" });
      else if (onStatus) onStatus({ count: storms.length, names: storms.map(x => x.title || x.name).filter(Boolean) });
    };
    fetch("/api/storms", { cache: "no-store" })
      .then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Zoom Earth storms HTTP " + response.status);
        return data;
      })
      .then(data => { if (!disposed) render(data); })
      .catch(error => { if (!disposed && onStatus) onStatus({ error: error.message }); });
    return () => { disposed = true; map.removeLayer(group); };
  }, [map, visible, onStatus]);
  return null;
}


function GeoColorLayer({ opacity = 1, onStatus }) {
  const map = useMap();
  useEffect(() => {
    let disposed = false, grid = null, refreshTimer = null;
    let timesBySource = {};
    const metadataUrl = "/api/satellite/geocolor/times";
    const satelliteLongitude = {
      "goes-west": -137.2,
      "goes-east": -75.0,
      "mtg-zero": 0,
      "msg-iodc": 63.0,
      "himawari": 140.7
    };
    const normalizeLon = lon => ((lon + 180) % 360 + 360) % 360 - 180;
    const availableSources = () => Object.keys(timesBySource).filter(id =>
      Array.isArray(timesBySource[id]) && timesBySource[id].length > 0 && satelliteLongitude[id] !== undefined
    );
    const sourcesForTile = lon => {
      const normalized = normalizeLon(lon);
      return availableSources().sort((a, b) => {
        const distance = id => Math.abs(normalizeLon(normalized - satelliteLongitude[id]));
        return distance(a) - distance(b);
      });
    };
    const closestTime = (list, now) => {
      if (!Array.isArray(list) || !list.length) return null;
      let best = null, distance = Infinity;
      for (const value of list) {
        const timestamp = Number(value) * 1000;
        if (!Number.isFinite(timestamp)) continue;
        const delta = Math.abs(timestamp - now);
        if (delta < distance) { distance = delta; best = timestamp; }
      }
      return best !== null && distance <= 14400000 ? new Date(best) : null;
    };
    const datePath = date => {
      const iso = date.toISOString();
      return iso.slice(0, 10) + "/" + iso.slice(11, 13) + iso.slice(14, 16);
    };
    const report = (source, date, extra = {}) => {
      if (!disposed && onStatus) onStatus({ source, date, metadataReady: true, ...extra });
    };
    const install = () => {
      if (disposed || !availableSources().length) return;
      if (grid) map.removeLayer(grid);
      const SatelliteGrid = L.GridLayer.extend({
        createTile(coords, done) {
          const tile = document.createElement("img");
          tile.alt = "";
          tile.setAttribute("role", "presentation");
          tile.decoding = "async";
          const n = Math.pow(2, coords.z);
          const wrappedX = ((coords.x % n) + n) % n;
          if (coords.y < 0 || coords.y >= n) {
            done(null, tile);
            return tile;
          }
          const center = map.unproject([wrappedX * 256 + 128, coords.y * 256 + 128], coords.z);
          const candidates = sourcesForTile(center.lng);
          const attempted = [];
          let candidateIndex = 0, completed = false;
          const finish = error => {
            if (completed) return;
            completed = true;
            done(error || null, tile);
          };
          const tryNextSource = () => {
            if (disposed || completed) return;
            if (candidateIndex >= candidates.length) {
              finish(new Error("GeoColor: нет доступного снимка для этой области (проверены " + attempted.join(", ") + ")"));
              return;
            }
            const source = candidates[candidateIndex++];
            const date = closestTime(timesBySource[source], Date.now());
            if (!date) { attempted.push(source + ":нет свежего снимка"); tryNextSource(); return; }
            attempted.push(source);
            tile.onload = () => {
              // Zoom Earth may redirect uncovered satellite tiles to blank.png with HTTP 200.
              // A tiny image is treated as an unavailable tile and another real satellite is tried.
              if (tile.naturalWidth <= 2 || tile.naturalHeight <= 2) {
                attempted[attempted.length - 1] += ":пустой тайл";
                tile.onload = null;
                tile.onerror = null;
                tryNextSource();
                return;
              }
              report(source, date, { latitude: center.lat, longitude: center.lng, fallback: attempted.length > 1 });
              finish(null);
            };
            tile.onerror = () => {
              attempted[attempted.length - 1] += ":ошибка загрузки";
              tile.onload = null;
              tile.onerror = null;
              tryNextSource();
            };
            tile.src = "/api/satellite/geocolor/" + source + "/" + datePath(date) + "/" + coords.z + "/" + coords.y + "/" + wrappedX + ".jpg";
          };
          if (!candidates.length) {
            finish(new Error("В метаданных Zoom Earth нет поддерживаемых спутниковых источников"));
          } else {
            tryNextSource();
          }
          return tile;
        }
      });
      grid = new SatelliteGrid({
        tileSize: 256,
        opacity,
        maxZoom: 8,
        minZoom: 0,
        noWrap: false,
        updateWhenIdle: true,
        keepBuffer: 2
      });
      grid.addTo(map);
    };
    const loadMetadata = () => fetch(metadataUrl, { cache: "no-cache" })
      .then(response => {
        if (!response.ok) throw new Error("GeoColor metadata HTTP " + response.status);
        return response.json();
      })
      .then(data => {
        if (disposed) return;
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Некорректные метаданные Zoom Earth GeoColor");
        timesBySource = data;
        if (!availableSources().length) throw new Error("В метаданных нет доступных спутниковых источников GeoColor");
        install();
        if (onStatus) onStatus({ metadataReady: true, sources: availableSources(), refreshedAt: new Date() });
      });
    loadMetadata().catch(error => {
      if (!disposed && onStatus) onStatus({ error: error.message, metadataReady: false });
    });
    refreshTimer = setInterval(() => loadMetadata().catch(error => {
      if (!disposed && onStatus) onStatus({ error: error.message, metadataReady: false });
    }), 60000);
    return () => {
      disposed = true;
      if (refreshTimer) clearInterval(refreshTimer);
      if (grid) map.removeLayer(grid);
    };
  }, [map, opacity, onStatus]);
  return null;
}

export default function App() {
  const [point, setPoint] = useState(initial);
  const [weather, setWeather] = useState(null);
  const [tileInfo, setTileInfo] = useState(null);
  const [tileError, setTileError] = useState("");
  const [requestEvents, setRequestEvents] = useState([]);
  const [tileOpacity, setTileOpacity] = useState(0.72);
  const [tileStats, setTileStats] = useState({ loaded: 0, errors: 0, lastError: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("Moscow");
  const [places, setPlaces] = useState([]);
  const [layer, setLayer] = useState("weather");
  const [baseMap, setBaseMap] = useState("dark");
  const [satelliteStatus, setSatelliteStatus] = useState(null);
  const [stormsVisible, setStormsVisible] = useState(false);
  const [stormStatus, setStormStatus] = useState(null);
  const [weatherLayer, setWeatherLayer] = useState("temperature");
  const [opacity, setOpacity] = useState(0.72);
  const [radarManifest, setRadarManifest] = useState(null);
  const [radarError, setRadarError] = useState("");
  const [radarIndex, setRadarIndex] = useState(-1);
  const [radarPlaying, setRadarPlaying] = useState(false);
  const [tab, setTab] = useState("map");
  const [diagPayload, setDiagPayload] = useState('{"latitude":55.7539,"longitude":37.6208,"timeZone":true}');
  const [diagResult, setDiagResult] = useState(null);
  const [diagError, setDiagError] = useState("");
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagVerification, setDiagVerification] = useState(null);
  const [diagVerifyBusy, setDiagVerifyBusy] = useState(false);

  const loadWeather = useCallback(async (p) => {
    setBusy(true); setError("");
    try {
      const r = await fetch("/api/weather", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ latitude: p.lat, longitude: p.lon, mode: "summary", model: "icon" }) });
      const data = await r.json();
      if (!r.ok) {
        const details = data.upstream?.body ? " · Ответ провайдера: " + data.upstream.body : "";
        throw new Error((data.error || "Не удалось загрузить погоду") + (data.upstream?.status ? " (HTTP " + data.upstream.status + ")" : "") + details);
      }
      setWeather(data);
      try {
        const logsResponse = await fetch("/api/weather/logs?limit=20");
        const logsData = await logsResponse.json();
        setRequestEvents(logsData.events || []);
      } catch { /* diagnostics are best-effort */ }
    } catch (e) {
      setError(e.message); setWeather(null); setTileInfo(null);
      try {
        const logsResponse = await fetch("/api/weather/logs?limit=20");
        const logsData = await logsResponse.json();
        setRequestEvents(logsData.events || []);
      } catch { /* keep the original request error visible */ }
    }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { loadWeather(point); }, [point, loadWeather]);

  useEffect(() => {
    let cancelled = false;
    const refreshRadar = async () => {
      try {
        const response = await fetch("/api/radar/times", { cache: "no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Zoom Earth radar metadata HTTP " + response.status);
        if (!data?.reflectivity || typeof data.reflectivity !== "object") throw new Error("В манифесте Zoom Earth нет кадров reflectivity");
        if (!cancelled) {
          setRadarManifest(data);
          setRadarError("");
        }
      } catch (error) {
        if (!cancelled) setRadarError(error.message);
      }
    };
    refreshRadar();
    const timer = setInterval(refreshRadar, 60000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  const radarFrames = useMemo(() => {
    const entries = Object.entries(radarManifest?.reflectivity || {})
      .map(([timestamp, hash]) => ({ timestamp: Number(timestamp), hash: String(hash) }))
      .filter(frame => Number.isFinite(frame.timestamp) && /^[a-f0-9]{8}$/i.test(frame.hash))
      .sort((a, b) => a.timestamp - b.timestamp);
    return entries;
  }, [radarManifest]);

  useEffect(() => {
    if (!radarFrames.length) { setRadarIndex(-1); return; }
    setRadarIndex(current => current < 0 ? radarFrames.length - 1 : Math.min(current, radarFrames.length - 1));
  }, [radarFrames.length]);

  useEffect(() => {
    if (!radarPlaying || layer !== "radar" || radarFrames.length < 2) return;
    const timer = setInterval(() => {
      setRadarIndex(current => current >= radarFrames.length - 1 ? 0 : current + 1);
    }, 500);
    return () => clearInterval(timer);
  }, [radarPlaying, layer, radarFrames.length]);

  const radarFrame = radarIndex >= 0 ? radarFrames[radarIndex] : null;
  const radarFrameDate = radarFrame ? new Date(radarFrame.timestamp * 1000) : null;
  const radarTileUrl = radarFrame && radarFrameDate
    ? `/api/radar/reflectivity/${radarFrameDate.toISOString().slice(0,10)}/${radarFrameDate.toISOString().slice(11,16).replace(":","")}/${radarFrame.hash}/{z}/{x}/{y}.webp`
    : null;

  const radarCoverageHash = useMemo(() => {
    const entries = Object.entries(radarManifest?.coverage || {}).filter(([timestamp, hash]) =>
      Number.isFinite(Number(timestamp)) && /^[a-f0-9]{8}$/i.test(String(hash))
    ).sort((a, b) => Number(b[0]) - Number(a[0]));
    return entries[0]?.[1] || null;
  }, [radarManifest]);
  const radarCoverageUrl = radarCoverageHash
    ? `/api/radar/coverage/${radarCoverageHash}/{z}/{x}/{y}.webp`
    : null;


  useEffect(() => {
    let cancelled = false;
    setTileInfo(null);
    setTileError("");
    setTileStats({ loaded: 0, errors: 0, lastError: "" });
    const modelVersion = weather?.hourly?.modelVersion || "1";
    fetch(`/api/weather/tiles?layer=${encodeURIComponent(weatherLayer)}&model=icon&version=${encodeURIComponent(modelVersion)}`)
      .then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Tile metadata HTTP ${response.status}`);
        return data;
      })
      .then(data => { if (!cancelled) setTileInfo(data); })
      .catch(error => { if (!cancelled) setTileError(error.message); });
    return () => { cancelled = true; };
  }, [weatherLayer, weather?.hourly?.modelVersion]);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => fetch("/api/weather/logs?limit=30")
      .then(response => response.json())
      .then(data => { if (!cancelled) setRequestEvents(data.events || []); })
      .catch(() => {});
    refresh();
    const interval = setInterval(refresh, 5000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  const search = async (e) => {
    e?.preventDefault();
    if (!query.trim()) return;
    setError("");
    try {
      const r = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      setPlaces(data.results || []);
      if (!data.results?.length) setError("Место не найдено.");
    } catch (e2) { setError(e2.message); }
  };
  const choosePlace = (p) => {
    setPoint({ lat: p.latitude, lon: p.longitude });
    setQuery([p.name, p.country].filter(Boolean).join(", "));
    setPlaces([]);
  };
  const runDiagnostic = async () => {
    setDiagBusy(true); setDiagError(""); setDiagResult(null);
    try {
      const payload = JSON.parse(diagPayload);
      if (!payload || Array.isArray(payload) || typeof payload !== "object") throw new Error("Нужен JSON-объект.");
      const r = await fetch("/api/weather/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Ошибка диагностики");
      setDiagResult(data);
    } catch (e) { setDiagError(e.message); }
    finally { setDiagBusy(false); }
  };

  const verifyDiagnostic = async () => {
    if (!diagResult) return;
    setDiagVerifyBusy(true); setDiagVerification(null); setDiagError("");
    try {
      const r = await fetch("/api/diagnostics/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload: diagResult.payload, timestamp: diagResult.timestamp, nonce: diagResult.nonce, signature: diagResult.headers["x-weather-test-signature"] }) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Ошибка проверки подписи");
      setDiagVerification(data);
    } catch (e) { setDiagError(e.message); }
    finally { setDiagVerifyBusy(false); }
  };

  const hourly = weather?.hourly;
  const current = hourly?.hours?.[0] || hourly?.data?.[0] || hourly?.[0] || hourly?.current || hourly;
  const daily = weather?.daily;
  const hourlyValue = (key) => { const value = current?.[key] ?? current?.[key.replace(/[A-Z]/g, m => "_" + m.toLowerCase())]; return Array.isArray(value) ? value[0] : value; };
  const tileEventHandlers = useMemo(() => ({
    tileload: () => setTileStats(current => ({ ...current, loaded: current.loaded + 1 })),
    tileerror: event => setTileStats(current => ({ ...current, errors: current.errors + 1, lastError: event?.tile?.src || "Не удалось загрузить тайл с tiles.zoom.earth" }))
  }), []);
  const selectedLayer = useMemo(() => {
    if (layer === "weather" && tileInfo?.urlTemplate) return tileInfo.urlTemplate;
    return null;
  }, [layer, tileInfo]);

  return <main className="app-shell">
    <header className="topbar">
      <a className="brand" href="#"><span className="brand-mark">W</span><span>WEATHER<span className="brand-light"> ATLAS</span></span></a>
      <nav><button className={tab === "map" ? "nav-active" : ""} onClick={() => setTab("map")}>Карта</button><button className={tab === "diagnostics" ? "nav-active" : ""} onClick={() => setTab("diagnostics")}>Request diagnostics</button></nav>
      <span className="live-pill"><i /> WEATHER DATA</span>
    </header>

    {tab === "map" ? <section className="workspace">
      <aside className="sidebar">
        <div className="eyebrow">LIVE WEATHER / GLOBAL</div>
        <h1>Погодная<br/><em>карта мира</em></h1>
        <p className="muted">Выберите точку на карте, чтобы получить актуальные условия и прогноз на 7 дней.</p>
        <form className="search" onSubmit={search}><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Найти город..." /><button aria-label="Найти">⌕</button></form>
        {places.length > 0 && <div className="place-results">{places.map((p,i)=><button key={p.id || i} onClick={() => choosePlace(p)}><b>{p.name}</b><small>{[p.admin1,p.country].filter(Boolean).join(", ")}</small></button>)}</div>}
        <div className="coords"><span>SELECTED LOCATION</span><b>{point.lat.toFixed(3)}° / {point.lon.toFixed(3)}°</b></div>
        <div className="weather-now">
          <div className="weather-icon">{current?.is_day ? "☀" : "☾"}</div>
          <div><div className="temperature">{current ? fmt(hourlyValue("temperature"), "°") : "—"}</div><div className="muted">{(busy ? "Загрузка..." : (current ? "Прогноз Zoom Earth" : "Нет данных"))}</div></div>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="metrics">
          <Metric label="ОЩУЩАЕТСЯ" value={fmt(hourlyValue("temperatureFeel"),"°")} icon="◉"/>
          <Metric label="ВЛАЖНОСТЬ" value={fmt(hourlyValue("humidity"),"%")} icon="⌁"/>
          <Metric label="ВЕТЕР" value={fmt(hourlyValue("windSpeed")," км/ч")} icon="↗"/>
          <Metric label="ДАВЛЕНИЕ" value={fmt(hourlyValue("pressure")," гПа")} icon="◌"/>
          <Metric label="ОБЛАЧНОСТЬ" value={fmt(hourlyValue("cloud"),"%")} icon="☁"/>
          <Metric label="ОСАДКИ" value={fmt(hourlyValue("rain")," мм")} icon="⌁"/>
        </div>
        <div className="section-heading"><span>ПРОГНОЗ НА 7 ДНЕЙ</span><span>{weather?.timezone_abbreviation || ""}</span></div>
        <div className="forecast-list">{daily?.time?.map((day,i)=><div className="forecast-row" key={day}><span>{new Date(day+"T12:00:00").toLocaleDateString("ru-RU",{weekday:"short",day:"numeric"})}</span><span>{weatherText[daily.weather_code[i]] || "—"}</span><b>{fmt(daily.temperature_2m_max[i],"°")} <small>{fmt(daily.temperature_2m_min[i],"°")}</small></b></div>) || <div className="muted">{busy ? "Получаем прогноз…" : "Прогноз появится после загрузки."}</div>}</div>
        <div className="updated">{busy ? "ОБНОВЛЕНИЕ…" : current ? "ДАННЫЕ ZOOM EARTH · ОБНОВЛЯЮТСЯ ПРИ ВЫБОРЕ ТОЧКИ" : "ОЖИДАНИЕ ДАННЫХ"}</div>
      </aside>

      <section className="map-area">
        <div className="map-toolbar">
          <div><span className="eyebrow">INTERACTIVE MAP</span><b>Исследуйте атмосферу</b></div>
          <div className="layer-switch"><button className={baseMap==="dark"?"selected":""} onClick={()=>setBaseMap("dark")}>Тёмная</button><button className={baseMap==="street"?"selected":""} onClick={()=>setBaseMap("street")}>Улицы</button><button className={baseMap==="satellite"?"selected":""} onClick={()=>setBaseMap("satellite")}>Спутник</button></div>
          <div className="layer-switch"><button className={stormsVisible?"selected":""} onClick={()=>setStormsVisible(v=>!v)}>Штормы</button><button className={layer==="none"?"selected":""} onClick={()=>setLayer("none")}>Без слоя</button><button className={layer==="radar"?"selected":""} onClick={()=>setLayer("radar")}>Радар</button><button className={layer==="weather"?"selected":""} onClick={()=>setLayer("weather")}>Прогноз</button></div><select value={weatherLayer} onChange={e=>{setWeatherLayer(e.target.value);setLayer("weather");}}>{WEATHER_LAYERS.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select>
        </div>
        <div className="map-frame">
          <MapContainer center={[point.lat,point.lon]} zoom={5} zoomControl={true} worldCopyJump>
            {layer === "radar" && <Pane name="radarBasePane" style={{ zIndex: 200 }}>
              <TileLayer key="base-zoom-earth-bluemarble" url="/api/radar/bluemarble/{z}/{x}/{y}.jpg" maxNativeZoom={8} maxZoom={18} opacity={1} attribution="Zoom Earth Blue Marble"/>
            </Pane>}
            {layer !== "radar" && baseMap === "dark" && <TileLayer key="base-dark" attribution='&copy; <a href="https://carto.com/">CARTO</a>' url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"/>}
            {layer !== "radar" && baseMap === "street" && <TileLayer key="base-street" attribution='&copy; OpenStreetMap' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"/>}
            {layer !== "radar" && baseMap === "satellite" && <GeoColorLayer key="base-geocolor" opacity={1} onStatus={setSatelliteStatus}/>}
            {layer === "radar" && radarTileUrl && <Pane name="radarReflectivityPane" style={{ zIndex: 410 }}>
              <TileLayer key={radarTileUrl} url={radarTileUrl} opacity={opacity} attribution="Zoom Earth radar reflectivity" maxNativeZoom={8} maxZoom={18}/>
            </Pane>}
            {layer === "radar" && radarCoverageUrl && <Pane name="radarCoveragePane" style={{ zIndex: 420 }}>
              <TileLayer key={radarCoverageUrl} url={radarCoverageUrl} opacity={0.35} attribution="Zoom Earth radar coverage" maxNativeZoom={8} maxZoom={18}/>
            </Pane>}
            {layer === "weather" && selectedLayer && <TileLayer key={selectedLayer} url={selectedLayer} opacity={tileOpacity} attribution="Zoom Earth forecast" eventHandlers={tileEventHandlers} />}
            <StormsLayer visible={stormsVisible} onStatus={setStormStatus}/><MapClick onPick={setPoint}/><FlyTo point={point}/>
            <Marker position={[point.lat,point.lon]} icon={pin}><Popup>{current ? fmt(current.temperature_2m,"°C") : "Загрузка погоды"}<br/>{weatherText[current?.weather_code] || "Выбранная точка"}</Popup></Marker>
          </MapContainer>
          <div className="map-hint">Нажмите на любую точку карты · координаты и погода обновятся</div>
          {layer==="weather" && <div className="tile-status">{tileInfo ? `ZOOM EARTH · ${tileInfo.model.toUpperCase()} · ${WEATHER_LAYERS.find(x=>x.id===tileInfo.layer)?.label || tileInfo.layer} · ${new Date(tileInfo.validTime).toLocaleString("ru-RU")} · тайлы: ${tileStats.loaded} · ошибки: ${tileStats.errors}${tileStats.lastError ? " · " + tileStats.lastError : ""}` : tileError || "Получение метаданных погодных тайлов…"}</div>}
          {layer==="weather" && <div className="opacity-control"><label>ПРОЗРАЧНОСТЬ ПРОГНОЗА <b>{Math.round(tileOpacity*100)}%</b></label><input type="range" min="0.1" max="1" step="0.05" value={tileOpacity} onChange={e=>setTileOpacity(Number(e.target.value))}/></div>}
          {baseMap==="satellite" && <div className="tile-status">{satelliteStatus?.error ? "GeoColor: " + satelliteStatus.error : satelliteStatus?.date ? "ZOOM EARTH GEOCOLOR · " + satelliteStatus.source + " · снимок " + satelliteStatus.date.toLocaleString("ru-RU", { timeZone: "UTC" }) + " UTC" : "Получение списка актуальных спутниковых снимков Zoom Earth…"}</div>}
          {stormsVisible && <div className="tile-status">{stormStatus?.error ? "Zoom Earth: " + stormStatus.error : stormStatus ? `ZOOM EARTH STORMS · ${stormStatus.count} · ${(stormStatus.names || []).join(", ") || stormStatus.message || ""}` : "Загрузка штормов Zoom Earth…"}</div>}
          {layer==="radar" && <div className="radar-controls">
            <div className="radar-play-row">
              <button onClick={()=>setRadarPlaying(value=>!value)} disabled={!radarFrames.length}>{radarPlaying ? "Ⅱ Пауза" : "▶ Воспроизвести"}</button>
              <button onClick={()=>setRadarIndex(0)} disabled={!radarFrames.length}>К началу</button>
              <button onClick={()=>setRadarIndex(Math.max(0,radarFrames.length-1))} disabled={!radarFrames.length}>Последний кадр</button>
            </div>
            <input aria-label="Время радара" className="radar-range" type="range" min="0" max={Math.max(0,radarFrames.length-1)} step="1" value={Math.max(0,radarIndex)} disabled={!radarFrames.length} onChange={e=>{setRadarPlaying(false);setRadarIndex(Number(e.target.value));}}/>
            <div className="radar-meta"><span>{radarFrameDate ? radarFrameDate.toLocaleString("ru-RU",{timeZone:"UTC"})+" UTC" : (radarError || "Загрузка кадров Zoom Earth…")}</span><span>{radarFrames.length ? (radarIndex+1)+" / "+radarFrames.length+" кадров" : "Нет кадров"}</span></div>
            <label className="radar-opacity">ПРОЗРАЧНОСТЬ <b>{Math.round(opacity*100)}%</b></label>
            <input type="range" min="0.1" max="1" step="0.05" value={opacity} onChange={e=>setOpacity(Number(e.target.value))}/>
          </div>}
          <div className="map-attribution">ZOOM EARTH GEOCOLOR · RADAR · WEATHER TILES</div>
        </div>
        <div className="hourly-strip"><div className="section-heading"><span>ПОЧАСОВОЙ ПРОГНОЗ</span><span>ЛОКАЛЬНОЕ ВРЕМЯ</span></div><div className="hours">{Array.isArray(hourly?.hours) ? hourly.hours.slice(0,12).map((row,i)=><div className="hour" key={row.date || i}><small>{row.date ? new Date(row.date).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"}) : `+${i} ч`}</small><b>{fmt(row.temperature,"°")}</b><span>☁ {fmt(row.cloud,"%")}</span></div>) : <p className="muted">Загрузка почасового прогноза…</p>}</div></div>
        <div className="hourly-strip request-log">
          <div className="section-heading"><span>ПОСЛЕДНИЕ ЗАПРОСЫ ПРОГНОЗА</span><button onClick={async()=>{const r=await fetch("/api/weather/logs?limit=30");const d=await r.json();setRequestEvents(d.events||[]);}}>ОБНОВИТЬ</button></div>
          {requestEvents.length ? requestEvents.slice(0,12).map(event=><div className="request-log-row" key={event.id}><b>{event.phase}</b><span>{event.model || "—"} / {event.layer || "—"}</span><span>{event.upstreamStatus ? `HTTP ${event.upstreamStatus}` : event.status ? `HTTP ${event.status}` : ""}</span><small>{event.error || (event.durationMs !== undefined ? `${event.durationMs} ms` : event.at)}</small></div>) : <p className="muted">Логи появятся после первого запроса.</p>}
        </div>
      </section>
    </section> : <Diagnostics payload={diagPayload} setPayload={setDiagPayload} result={diagResult} error={diagError} busy={diagBusy} run={runDiagnostic} verify={()=>{}} verification={null} verifyBusy={false}/>}
    <footer><span>WEATHER ATLAS <b>•</b> GLOBAL WEATHER INTELLIGENCE</span><span>Данные: Zoom Earth · Спутник: Zoom Earth GeoColor · Карта: CARTO / OpenStreetMap · Радар: Zoom Earth</span></footer>
  </main>;
}

function Metric({label,value,icon}) { return <div className="metric"><span>{icon}</span><div><small>{label}</small><b>{value}</b></div></div>; }

function Diagnostics({payload,setPayload,result,error,busy,run,verify,verification,verifyBusy}) {
  return <section className="diagnostics">
    <div className="eyebrow">DEVELOPER TOOLKIT / LOCAL ONLY</div>
    <h1>Request <em>diagnostics</em></h1>
    <p className="muted diag-intro">Предпросмотр реальной структуры JSON-запроса Zoom Earth. Подпись формируется сервером только при отправке прогноза; предпросмотр не вызывает внешний API.</p>
    <div className="diag-grid">
      <div className="diag-panel"><div className="section-heading"><span>01 / TEST PAYLOAD</span><span>JSON</span></div><textarea spellCheck="false" value={payload} onChange={e=>setPayload(e.target.value)}/><button className="primary-btn" onClick={run} disabled={busy}>{busy ? "ГЕНЕРАЦИЯ…" : "ПОКАЗАТЬ СТРУКТУРУ ЗАПРОСА →"}</button>{error && <div className="error">{error}</div>}</div>
      <div className="diag-panel"><div className="section-heading"><span>02 / REQUEST PREVIEW</span><span>SIMULATION</span></div>{result ? <><div className="diag-kv"><small>METHOD</small><b>{result.method}</b></div><div className="diag-kv"><small>ALGORITHM</small><b>ZOOM EARTH REQUEST PREVIEW</b></div><div className="diag-kv"><small>TARGET</small><b>{result.target}</b></div><div className="diag-kv"><small>NETWORK</small><b className="safe">PREVIEW ONLY</b></div><div className="diag-kv vertical"><small>ПОДПИСЬ</small><code>{JSON.stringify({ header: result.signature?.header || "Request-Signature", generated: result.signature?.generated ?? "server-side", value: result.signature?.value ?? "not exposed" },null,2)}</code></div><div className="diag-kv vertical"><small>HEADERS (PREVIEW)</small><code>{JSON.stringify({ "Content-Type":"application/json", "Request-Signature":"generated at send time; not exposed" },null,2)}</code></div><div className="diag-kv vertical"><small>PAYLOAD</small><code>{JSON.stringify(result.payload,null,2)}</code></div><div className="diag-kv"><small>ОЖИДАЕМЫЕ ПОЛЯ</small><b>{(result.expectedResponse || []).join(" + ")}</b></div><div className="diag-kv"><small>ЗАГОЛОВОК ПОДПИСИ</small><b>{result.signature?.header || "Request-Signature"}</b></div>{verification && <div className={verification.valid ? "notice verify-ok" : "notice verify-fail"}><b>{verification.valid ? "ПОДПИСЬ ПОДТВЕРЖДЕНА" : "ПОДПИСЬ НЕ ПРОШЛА ПРОВЕРКУ"}</b><br/>{verification.note}<br/>Алгоритм: {verification.algorithm} · Сеть: не использовалась</div>}<div className="notice">{result.note}</div></> : <div className="empty-result">Результат диагностики появится здесь после запуска.</div>}</div>
    </div>
    <div className="notice wide-notice"><b>Preview.</b> Здесь показаны метод, endpoint, тело запроса и ожидаемые поля ответа. Внешний запрос выполняется только при выборе точки на карте.</div>
  </section>;
}
