import { createServer } from "node:http";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const dataDir = process.env.DATA_DIR || path.join(__dirname, "data");
const port = Number(process.env.PORT) || 3000;
const pollMs = clamp(Number(process.env.QUOTE_POLL_MS) || 1600, 1000, 10000);
const rongTongPollMs = clamp(Number(process.env.RTJ_POLL_MS) || 2800, 1500, 15000);
const requestTimeoutMs = 7000;

const rongTongUrls = (
  process.env.RTJ_URLS ||
  [
    "http://beijingrtj.com/admin/get_price5.php",
    "http://www.shanghairtj.com/admin/get_price5.php",
  ].join(",")
)
  .split(",")
  .map((url) => url.trim())
  .filter(Boolean);

const instruments = {
  brent: createInstrument({
    key: "brent",
    name: "布伦特原油",
    symbol: "Brent · B00Y",
    unit: "美元/桶",
    decimals: 2,
    source: "东方财富",
  }),
  dxy: createInstrument({
    key: "dxy",
    name: "美元指数",
    symbol: "DXY · UDI",
    unit: "点",
    decimals: 2,
    source: "东方财富",
  }),
  xauusd: createInstrument({
    key: "xauusd",
    name: "国际现货黄金",
    symbol: "XAU / USD",
    unit: "美元/盎司",
    decimals: 2,
    source: "东方财富",
  }),
  rongtong: createInstrument({
    key: "rongtong",
    name: "融通金金价",
    symbol: "国内现货 · 回购价",
    unit: "人民币/克",
    decimals: 2,
    source: "融通金实时报价",
  }),
};

const sourceStatus = {
  eastmoney: { healthy: false, lastSuccess: null, lastError: null },
  sinaFallback: { healthy: false, lastSuccess: null, lastError: null },
  rongtong: { healthy: false, lastSuccess: null, lastError: null },
};

let sequence = 0;
let stopping = false;
let broadcastTimer = null;
let rongTongReference = null;
const wsClients = new Set();

const server = createServer(async (request, response) => {
  try {
    const requestUrl = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

    if (requestUrl.pathname === "/healthz") {
      return sendJson(response, 200, {
        ok: true,
        uptimeSeconds: Math.round(process.uptime()),
        sources: sourceStatus,
      });
    }

    if (requestUrl.pathname === "/api/quotes") {
      return sendJson(response, 200, buildSnapshot(), {
        "Cache-Control": "no-store",
      });
    }

    if (requestUrl.pathname.startsWith("/api/")) {
      return sendJson(response, 404, { error: "Not found" });
    }

    return await serveStatic(requestUrl.pathname, request, response);
  } catch (error) {
    console.error("[http]", error);
    if (!response.headersSent) {
      sendJson(response, 500, { error: "Internal server error" });
    } else {
      response.end();
    }
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (request, socket, head) => {
  const requestUrl = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (requestUrl.pathname !== "/ws") {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
});

wss.on("connection", (ws) => {
  ws.isAlive = true;
  wsClients.add(ws);
  ws.on("pong", () => {
    ws.isAlive = true;
  });
  ws.on("close", () => {
    wsClients.delete(ws);
  });
  ws.on("error", () => {
    wsClients.delete(ws);
  });
  safeSend(ws, buildSnapshot());
});

const heartbeat = setInterval(() => {
  for (const ws of wsClients) {
    if (!ws.isAlive) {
      ws.terminate();
      wsClients.delete(ws);
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25_000);

const snapshotHeartbeat = setInterval(() => {
  if (wsClients.size) broadcast(buildSnapshot());
}, 10_000);

server.listen(port, () => {
  console.log(`Market board listening on http://localhost:${port}`);
  startPolling();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, shutdown);
}

function createInstrument(base) {
  return {
    ...base,
    price: null,
    previousClose: null,
    change: null,
    changePercent: null,
    high: null,
    low: null,
    quoteTime: null,
    receivedAt: null,
    extra: null,
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function asNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, decimals = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function setQuote(key, next) {
  const instrument = instruments[key];
  if (!instrument || !Number.isFinite(next.price)) return;

  const previousTick = instrument.price;
  const change =
    Number.isFinite(next.change)
      ? next.change
      : Number.isFinite(next.previousClose)
        ? next.price - next.previousClose
        : null;
  const changePercent =
    Number.isFinite(next.changePercent)
      ? next.changePercent
      : Number.isFinite(change) && next.previousClose
        ? (change / next.previousClose) * 100
        : null;

  Object.assign(instrument, {
    price: round(next.price, instrument.decimals),
    previousClose: Number.isFinite(next.previousClose)
      ? round(next.previousClose, instrument.decimals)
      : null,
    change: Number.isFinite(change) ? round(change, instrument.decimals) : null,
    changePercent: Number.isFinite(changePercent) ? round(changePercent, 2) : null,
    high: Number.isFinite(next.high) ? round(next.high, instrument.decimals) : null,
    low: Number.isFinite(next.low) ? round(next.low, instrument.decimals) : null,
    quoteTime: next.quoteTime || new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    direction:
      Number.isFinite(previousTick) && instrument.price !== previousTick
        ? Math.sign(instrument.price - previousTick)
        : instrument.direction || 0,
    source: next.source || instrument.source,
    extra: next.extra || instrument.extra,
  });

  scheduleBroadcast();
}

function scheduleBroadcast() {
  if (broadcastTimer || stopping) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcast(buildSnapshot());
  }, 80);
}

function buildSnapshot() {
  return {
    type: "quotes",
    sequence: ++sequence,
    serverTime: new Date().toISOString(),
    instruments: Object.values(instruments),
    sourceStatus,
  };
}

function broadcast(snapshot) {
  for (const ws of wsClients) {
    safeSend(ws, snapshot);
  }
}

function safeSend(ws, payload) {
  if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 64 * 1024) {
    ws.send(JSON.stringify(payload));
  }
}

async function startPolling() {
  await loadRongTongReference();
  void pollLoop(pollInternationalQuotes, pollMs);
  void pollLoop(pollRongTong, rongTongPollMs);
}

async function pollLoop(poll, intervalMs) {
  while (!stopping) {
    const startedAt = Date.now();
    try {
      await poll();
    } catch (error) {
      console.error("[poll]", error.message);
    }
    const remaining = Math.max(250, intervalMs - (Date.now() - startedAt));
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

async function pollInternationalQuotes() {
  try {
    const url =
      "https://push2.eastmoney.com/api/qt/ulist.np/get" +
      "?secids=112.B00Y,122.XAU,100.UDI" +
      "&fields=f2,f3,f4,f12,f13,f14,f15,f16,f17,f18";
    const response = await fetchWithTimeout(url, {
      headers: {
        Accept: "application/json,text/plain,*/*",
        Referer: "https://quote.eastmoney.com/",
        "User-Agent": "Mozilla/5.0 MarketBoardPWA/1.0",
      },
    });
    if (!response.ok) throw new Error(`Eastmoney HTTP ${response.status}`);
    const body = await response.json();
    const rows = body?.data?.diff;
    if (!Array.isArray(rows)) throw new Error("Eastmoney returned no quote rows");

    const byCode = new Map(rows.map((row) => [row.f12, row]));
    const map = {
      brent: byCode.get("B00Y"),
      dxy: byCode.get("UDI"),
      xauusd: byCode.get("XAU"),
    };

    for (const [key, row] of Object.entries(map)) {
      if (!row) continue;
      const price = asNumber(row.f2) / 100;
      const previousClose = asNumber(row.f18) / 100;
      const change = asNumber(row.f4) / 100;
      const changePercent = asNumber(row.f3) / 100;
      if (!Number.isFinite(price) || price <= 0) continue;
      setQuote(key, {
        price,
        previousClose,
        change,
        changePercent,
        high: asNumber(row.f15) / 100,
        low: asNumber(row.f16) / 100,
        source: "东方财富",
      });
    }

    sourceStatus.eastmoney.healthy = true;
    sourceStatus.eastmoney.lastSuccess = new Date().toISOString();
    sourceStatus.eastmoney.lastError = null;
  } catch (error) {
    sourceStatus.eastmoney.healthy = false;
    sourceStatus.eastmoney.lastError = error.message;
    await pollSinaFallback();
  }
}

async function pollSinaFallback() {
  try {
    const response = await fetchWithTimeout(
      "https://hq.sinajs.cn/list=hf_OIL,hf_XAU,DINIW",
      {
        headers: {
          Accept: "text/plain,*/*",
          Referer: "https://finance.sina.com.cn/",
          "User-Agent": "Mozilla/5.0 MarketBoardPWA/1.0",
        },
      },
    );
    if (!response.ok) throw new Error(`Sina HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const text = new TextDecoder("gbk").decode(bytes);
    const values = Object.fromEntries(
      [...text.matchAll(/hq_str_([^=]+)="([^"]*)"/g)].map((match) => [match[1], match[2].split(",")]),
    );

    applySinaQuote("brent", values.hf_OIL, "新浪财经");
    applySinaQuote("xauusd", values.hf_XAU, "新浪财经");
    applySinaDxy(values.DINIW);

    sourceStatus.sinaFallback.healthy = true;
    sourceStatus.sinaFallback.lastSuccess = new Date().toISOString();
    sourceStatus.sinaFallback.lastError = null;
  } catch (error) {
    sourceStatus.sinaFallback.healthy = false;
    sourceStatus.sinaFallback.lastError = error.message;
  }
}

function applySinaQuote(key, fields, source) {
  if (!Array.isArray(fields)) return;
  const price = asNumber(fields[0]);
  const previousClose = asNumber(fields[7]);
  if (!Number.isFinite(price) || price <= 0) return;
  setQuote(key, {
    price,
    previousClose,
    high: asNumber(fields[4]),
    low: asNumber(fields[5]),
    source,
    quoteTime: sinaTimeToIso(fields[6], fields[12]),
  });
}

function applySinaDxy(fields) {
  if (!Array.isArray(fields)) return;
  const price = asNumber(fields[1]);
  if (!Number.isFinite(price) || price <= 0) return;
  setQuote("dxy", {
    price,
    high: asNumber(fields[6]),
    low: asNumber(fields[7]),
    source: "新浪财经",
    quoteTime: sinaTimeToIso(fields[0], fields[10]),
  });
}

function sinaTimeToIso(time, date) {
  if (!time || !date) return new Date().toISOString();
  const parsed = new Date(`${date}T${time}+08:00`);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

async function pollRongTong() {
  let lastError = null;
  for (const url of rongTongUrls) {
    try {
      const response = await fetchWithTimeout(`${url}?t=${Date.now()}`, {
        headers: {
          Accept: "text/plain,*/*",
          Referer: new URL(url).origin + "/",
          "User-Agent": "Mozilla/5.0 MarketBoardPWA/1.0",
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const values = (await response.text()).trim().split(",");
      const buyPrice = asNumber(values[1]);
      const sellPrice = asNumber(values[2]);
      const quoteTimeText = values[16] || "";
      if (!Number.isFinite(buyPrice) || buyPrice <= 0) {
        throw new Error("Invalid Rongtong quote payload");
      }

      const reference = await ensureRongTongReference(buyPrice);
      setQuote("rongtong", {
        price: buyPrice,
        previousClose: reference.price,
        source: "融通金实时报价",
        quoteTime: rongTongTimeToIso(quoteTimeText),
        extra: {
          buyPrice: round(buyPrice, 2),
          sellPrice: Number.isFinite(sellPrice) ? round(sellPrice, 2) : null,
          referenceLabel: "今日首次报价",
        },
      });

      sourceStatus.rongtong.healthy = true;
      sourceStatus.rongtong.lastSuccess = new Date().toISOString();
      sourceStatus.rongtong.lastError = null;
      return;
    } catch (error) {
      lastError = error;
    }
  }

  sourceStatus.rongtong.healthy = false;
  sourceStatus.rongtong.lastError = lastError?.message || "Rongtong quote unavailable";
}

function rongTongTimeToIso(time) {
  if (!time) return new Date().toISOString();
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const parsed = new Date(`${day}T${time}+08:00`);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function shanghaiDayKey() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function loadRongTongReference() {
  const file = path.join(dataDir, "rongtong-reference.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (parsed.day === shanghaiDayKey() && Number.isFinite(parsed.price)) {
      rongTongReference = parsed;
    }
  } catch {
    rongTongReference = null;
  }
}

async function ensureRongTongReference(currentPrice) {
  const today = shanghaiDayKey();
  if (rongTongReference?.day === today && Number.isFinite(rongTongReference.price)) {
    return rongTongReference;
  }

  rongTongReference = {
    day: today,
    price: round(currentPrice, 2),
    createdAt: new Date().toISOString(),
  };
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(dataDir, "rongtong-reference.json"),
      JSON.stringify(rongTongReference, null, 2),
      "utf8",
    );
  } catch (error) {
    console.warn("[reference]", error.message);
  }
  return rongTongReference;
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function serveStatic(pathname, request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end("Method not allowed");
    return;
  }

  const decoded = decodeURIComponent(pathname);
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const filePath = path.resolve(publicDir, relative);
  if (!filePath.startsWith(`${publicDir}${path.sep}`) && filePath !== publicDir) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Not a file");
    const body = request.method === "HEAD" ? null : await readFile(filePath);
    const extension = path.extname(filePath).toLowerCase();
    const headers = securityHeaders();
    headers["Content-Type"] = mimeTypes[extension] || "application/octet-stream";
    headers["Content-Length"] = info.size;
    headers["Cache-Control"] =
      path.basename(filePath) === "index.html" || path.basename(filePath) === "sw.js"
        ? "no-cache"
        : "public, max-age=3600";
    response.writeHead(200, headers);
    response.end(body);
  } catch {
    const headers = securityHeaders();
    headers["Content-Type"] = "text/plain; charset=utf-8";
    headers["Cache-Control"] = "no-store";
    response.writeHead(404, headers);
    response.end("Not found");
  }
}

function sendJson(response, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...securityHeaders(),
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  response.end(body);
}

function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy":
      "default-src 'self'; base-uri 'self'; connect-src 'self' ws: wss:; font-src 'self'; img-src 'self' data:; manifest-src 'self'; object-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'",
  };
}

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

async function shutdown() {
  stopping = true;
  clearInterval(heartbeat);
  clearInterval(snapshotHeartbeat);
  if (broadcastTimer) clearTimeout(broadcastTimer);
  for (const ws of wsClients) ws.close(1001, "Server shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
