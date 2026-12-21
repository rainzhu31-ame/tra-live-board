// 台鐵即時看板 API proxy (Cloudflare Worker, free tier).
// The GitHub Pages frontend cannot call the upstream MCP services directly
// (no CORS headers), so this Worker fetches and parses them server-side.
// Data source credit: 資料介接「交通部TDX平臺」
// Upstreams are public free services with shared quotas — cache ~30s per
// station and never hammer them.

const FORMOSA_URL = "https://formosa-mcp.ycsmiley.workers.dev/mcp";
const OPENDATA_URL = "https://opendata-mcp.dragonheartliu1440.workers.dev/mcp";
const CACHE_MS = 30_000;
const cache = new Map(); // station -> { at, payload }

const ALLOWED_ORIGINS = new Set(["https://rainzhu31-ame.github.io"]);

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed =
    ALLOWED_ORIGINS.has(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    "Access-Control-Allow-Origin": allowed ? origin : "https://rainzhu31-ame.github.io",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(request, payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(request) },
  });
}

function normalizeStation(raw) {
  let s = (raw || "").trim().replace(/\s+/g, "");
  s = s.replace(/台/g, "臺");
  if (s.endsWith("站") && s !== "蘇澳新站") s = s.slice(0, -1);
  if (s === "蘇澳新") s = "蘇澳新站";
  return s;
}

function addMinutes(hhmm, delta) {
  const [h, m] = hhmm.split(":").map(Number);
  let t = (h * 60 + m + delta) % 1440;
  if (t < 0) t += 1440;
  return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0");
}

async function mcpCall(url, toolName, args) {
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "User-Agent": "Mozilla/5.0 (compatible; tra-live-board/1.0)",
  };
  const post = (payload) =>
    fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
  await post({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tra-live-board", version: "1.0" } },
  }).then((r) => r.text()).catch(() => "");
  const resp = await post({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: toolName, arguments: args },
  });
  const body = await resp.text();
  const dataLines = body.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  const parsed = JSON.parse(dataLines.length ? dataLines[dataLines.length - 1] : body);
  const text = parsed?.result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error("unexpected upstream response");
  return text;
}

function parseDelay(s) {
  if (!s || s.includes("準點")) return 0;
  const m = s.match(/(?:晚|誤點約?|延誤)\s*(\d+)\s*分/);
  return m ? Number(m[1]) : 0;
}

// Returns { kind: "live"|"scheduled"|"nostation"|"error", trains, dataUpdatedAt }
function parseFormosa(text) {
  if (text.includes("查無車站即時資料")) return { kind: "nostation", trains: [] };
  const trains = [];
  let dataUpdatedAt = null;
  for (const line of text.split("\n")) {
    let m = line.match(/^(\d+)\s*次｜(.+?)｜往\s*(.+?)｜表訂到站\s*(\d{2}:\d{2})／離站\s*(\d{2}:\d{2})｜(.+)$/);
    if (m) {
      const delay = parseDelay(m[6]);
      trains.push({
        trainNo: m[1], type: m[2].trim(), destination: m[3].trim(),
        scheduledArrival: m[4], scheduledDeparture: m[5],
        delayMinutes: delay, estimatedArrival: addMinutes(m[4], delay),
      });
      continue;
    }
    m = line.match(/^(\d+)\s*次｜(.+?)｜往\s*(.+?)｜表訂時間\s*(\d{2}:\d{2})/);
    if (m) {
      trains.push({
        trainNo: m[1], type: m[2].trim(), destination: m[3].trim(),
        scheduledArrival: m[4], scheduledDeparture: m[4],
        delayMinutes: null, estimatedArrival: m[4],
      });
      continue;
    }
    m = line.match(/資料更新：(.+?)（臺北時間）/) || line.match(/時刻表資料：(.+?)（臺北時間）/);
    if (m && !dataUpdatedAt) dataUpdatedAt = m[1].trim();
  }
  if (!trains.length) return { kind: "error", trains: [] };
  const scheduled = text.includes("表訂看板") || text.includes("即時誤點暫時無法提供");
  return { kind: scheduled ? "scheduled" : "live", trains, dataUpdatedAt };
}

// Returns { kind: "live"|"none"|"busy"|"error", trains, dataUpdatedAt }
function parseOpendata(text) {
  if (text.includes("429") || text.includes("回應錯誤")) return { kind: "busy", trains: [] };
  if (text.includes("查無") && text.includes("符合條件")) return { kind: "none", trains: [] };
  const trains = [];
  let dataUpdatedAt = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^-\s*(.+?)\s*(\d+)\s*次（開往\s*(.+?)）：預計到站\s*(\d{2}:\d{2})(?::\d{2})?／預計離站\s*(\d{2}:\d{2})(?::\d{2})?[，,](.+)$/);
    if (m) {
      const delay = parseDelay(m[6]);
      trains.push({
        trainNo: m[2], type: m[1].trim(), destination: m[3].trim(),
        scheduledArrival: addMinutes(m[4], -delay),
        scheduledDeparture: addMinutes(m[5], -delay),
        delayMinutes: delay, estimatedArrival: m[4],
      });
      continue;
    }
    const u = line.match(/資料更新時間：(\S+)/);
    if (u) dataUpdatedAt = u[1];
  }
  if (!trains.length) return { kind: "error", trains: [] };
  return { kind: "live", trains, dataUpdatedAt };
}

async function getBoard(station) {
  const hit = cache.get(station);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.payload;

  let payload = null;
  let formosa = null;
  try {
    formosa = parseFormosa(await mcpCall(FORMOSA_URL, "tra_live", { station }));
  } catch { formosa = { kind: "error", trains: [] }; }

  if (formosa.kind === "live") {
    payload = { station, mode: "live", trains: formosa.trains, dataUpdatedAt: formosa.dataUpdatedAt, notice: null };
  } else {
    // Small stations are not covered by formosa; opendata covers them.
    let open = null;
    try {
      open = parseOpendata(await mcpCall(OPENDATA_URL, "tw_rail", { stationName: station }));
    } catch { open = { kind: "error", trains: [] }; }

    if (open.kind === "live") {
      payload = { station, mode: "live", trains: open.trains, dataUpdatedAt: open.dataUpdatedAt, notice: null };
    } else if (formosa.kind === "scheduled") {
      payload = {
        station, mode: "scheduled", trains: formosa.trains, dataUpdatedAt: formosa.dataUpdatedAt,
        notice: "即時誤點暫時無法提供，以下為表訂時間。",
      };
    } else if (open.kind === "none") {
      payload = {
        station, mode: "none", trains: [], dataUpdatedAt: null,
        notice: `目前「${station}」沒有即將到站的班次（班次較少的站可能要等下一班）。`,
      };
    } else if (open.kind === "busy") {
      payload = {
        station, mode: "busy", trains: [], dataUpdatedAt: null,
        notice: "即時資料忙碌中（共用額度），稍後會自動重試。",
      };
    } else {
      payload = {
        station, mode: "none", trains: [], dataUpdatedAt: null,
        notice: `目前查無「${station}」的即時資料，請確認站名或稍後再試。`,
      };
    }
  }

  payload.trains.sort((a, b) => a.estimatedArrival.localeCompare(b.estimatedArrival));
  cache.set(station, { at: Date.now(), payload });
  return payload;
}

// ===== 台北捷運（TDX Metro LiveBoard, TRTC）=====
// 金鑰由站長本人在 Cloudflare 後台以 Secret 綁定（TDX_CLIENT_ID /
// TDX_CLIENT_SECRET），不進 repo、不進前端。整份看板快取 25 秒，
// 一次 TDX 呼叫服務所有站，省額度（免費約 4,500 次/月）。
let tdxToken = null; // { value, expiresAt }
let metroCache = null; // { at, entries }

async function getTdxToken(env) {
  if (tdxToken && Date.now() < tdxToken.expiresAt - 60_000) return tdxToken.value;
  const resp = await fetch(
    "https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: env.TDX_CLIENT_ID,
        client_secret: env.TDX_CLIENT_SECRET,
      }),
    });
  if (!resp.ok) throw new Error("tdx token " + resp.status);
  const data = await resp.json();
  tdxToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 86400) * 1000 };
  return tdxToken.value;
}

async function getMetroEntries(env) {
  if (metroCache && Date.now() - metroCache.at < 25_000) return metroCache.entries;
  const token = await getTdxToken(env);
  const resp = await fetch(
    "https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/LiveBoard/TRTC?$format=JSON",
    { headers: { Authorization: "Bearer " + token, "Accept-Encoding": "gzip" } });
  if (!resp.ok) throw new Error("tdx liveboard " + resp.status);
  const entries = await resp.json();
  metroCache = { at: Date.now(), entries: Array.isArray(entries) ? entries : [] };
  return metroCache.entries;
}

function normalizeMetro(raw) {
  return (raw || "").trim().replace(/\s+/g, "").replace(/臺/g, "台");
}

async function getMetroBoard(env, station) {
  if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) {
    return { station, mode: "setup", trains: [], dataUpdatedAt: null,
             notice: "捷運資料尚未設定完成。" };
  }
  const entries = await getMetroEntries(env);
  const mine = entries.filter((e) => normalizeMetro(e.StationName?.Zh_tw || "") === station);
  const trains = mine.map((e) => ({
    line: e.LineName?.Zh_tw || e.LineID || "",
    destination: e.DestinationStationName?.Zh_tw || "",
    headSign: e.TripHeadSign || "",
    estimateMinutes: typeof e.EstimateTime === "number" ? e.EstimateTime : null,
  })).sort((a, b) => (a.estimateMinutes ?? 99999) - (b.estimateMinutes ?? 99999));
  const updated = mine[0]?.SrcUpdateTime || mine[0]?.UpdateTime || entries[0]?.SrcUpdateTime || null;
  return {
    station, mode: trains.length ? "live" : "none", trains, dataUpdatedAt: updated,
    notice: trains.length ? null
      : `目前「${station}」沒有即將到站的捷運列車（北捷即時資料只顯示即將進站的車，班距短，稍等一下就有）。`,
  };
}

let metroStationsCache = null; // { at, lines }
async function getMetroStations(env) {
  if (metroStationsCache && Date.now() - metroStationsCache.at < 6 * 3600_000)
    return metroStationsCache.lines;
  const token = await getTdxToken(env);
  const resp = await fetch(
    "https://tdx.transportdata.tw/api/basic/v2/Rail/Metro/StationOfLine/TRTC?$format=JSON",
    { headers: { Authorization: "Bearer " + token, "Accept-Encoding": "gzip" } });
  if (!resp.ok) throw new Error("tdx stations " + resp.status);
  const data = await resp.json();
  const lines = (Array.isArray(data) ? data : []).map((l) => ({
    line: l.LineName?.Zh_tw || ({ BL: "板南線", BR: "文湖線", G: "松山新店線", O: "中和新蘆線", R: "淡水信義線" })[l.LineID] || l.LineID || "",
    stations: (l.Stations || []).slice()
      .sort((a, b) => (a.Sequence || 0) - (b.Sequence || 0))
      .map((st) => st.StationName?.Zh_tw || "").filter(Boolean),
  })).filter((l) => l.stations.length);
  metroStationsCache = { at: Date.now(), lines };
  return lines;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (url.pathname === "/health") return json(request, { ok: true });
    if (url.pathname === "/api/board") {
      const station = normalizeStation(url.searchParams.get("station") || "");
      if (!station || station.length > 10) {
        return json(request, { error: "請提供車站名稱，例如 ?station=鳳鳴" }, 400);
      }
      try {
        return json(request, await getBoard(station));
      } catch {
        return json(request, {
          station, mode: "busy", trains: [], dataUpdatedAt: null,
          notice: "即時資料忙碌中，稍後會自動重試。",
        });
      }
    }
    if (url.pathname === "/api/metro/stations") {
      if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET)
        return json(request, { lines: [], notice: "捷運資料尚未設定完成。" });
      try {
        return json(request, { lines: await getMetroStations(env) });
      } catch {
        return json(request, { lines: [], notice: "捷運站清單暫時無法取得。" });
      }
    }
    if (url.pathname === "/api/metro") {
      const station = normalizeMetro(url.searchParams.get("station") || "");
      if (!station || station.length > 12) {
        return json(request, { error: "請提供捷運站名稱，例如 ?station=市政府" }, 400);
      }
      try {
        return json(request, await getMetroBoard(env, station));
      } catch (err) {
        return json(request, {
          station, mode: "busy", trains: [], dataUpdatedAt: null,
          notice: "捷運即時資料暫時無法取得，稍後會自動重試。",
        });
      }
    }
    return json(request, { ok: true, service: "tra-live-board-api", usage: "/api/board?station=鳳鳴 或 /api/metro?station=市政府" });
  },
};
