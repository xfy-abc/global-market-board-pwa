import { Blowfish } from "./vendor/blowfish.mjs";

const INSTRUMENTS = {
  brent: {
    key: "brent",
    name: "布伦特原油",
    symbol: "Brent · B00Y",
    unit: "美元/桶",
    decimals: 2,
    source: "东方财富",
  },
  dxy: {
    key: "dxy",
    name: "美元指数",
    symbol: "DXY · UDI",
    unit: "点",
    decimals: 2,
    source: "东方财富",
  },
  xauusd: {
    key: "xauusd",
    name: "国际现货黄金",
    symbol: "XAU / USD",
    unit: "美元/盎司",
    decimals: 2,
    source: "东方财富",
  },
  rongtong: {
    key: "rongtong",
    name: "融通金金价",
    symbol: "国内现货 · 回购价",
    unit: "人民币/克",
    decimals: 2,
    source: "融通金实时报价",
  },
};

const INSTRUMENT_ORDER = ["brent", "dxy", "xauusd", "rongtong"];
const POLL_INTERVAL_MS = 2000;
const EASTMONEY_URL =
  "https://push2.eastmoney.com/api/qt/ulist.np/get" +
  "?secids=112.B00Y,122.XAU,100.UDI,118.AU9999" +
  "&fields=f2,f3,f4,f12,f13,f14,f15,f16,f17,f18";
const RONGTONG_URLS = [
  "http://beijingrtj.com/admin/get_price5.php",
  "http://www.shanghairtj.com/admin/get_price5.php",
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const hub = env.MARKET_HUB.get(env.MARKET_HUB.idFromName("global-market-v2"));

    if (url.pathname === "/ws") return hub.fetch(request);
    if (url.pathname === "/proxy-test") return hub.fetch(request);
    if (url.pathname === "/api/quotes") {
      return hub.fetch(new Request("https://market-hub.internal/snapshot"));
    }
    if (url.pathname === "/healthz") {
      return hub.fetch(new Request("https://market-hub.internal/health"));
    }

    const assetResponse = env.ASSETS
      ? await env.ASSETS.fetch(request)
      : embeddedAssetResponse(url.pathname, request.method);
    const headers = new Headers(assetResponse.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    headers.set(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'self'; connect-src 'self' ws: wss:; font-src 'self'; img-src 'self' data:; manifest-src 'self'; object-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'",
    );
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};

export class MarketHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.refreshPromise = null;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);

      const cached = await this.getSnapshot();
      server.send(JSON.stringify(cached));
      await this.ctx.storage.setAlarm(Date.now() + 100);
      this.ctx.waitUntil(this.refreshAndBroadcast());

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/health") {
      const snapshot = await this.getSnapshot(true);
      const sources = snapshot.sourceStatus || {};
      const internationalHealthy =
        sources.eastmoney?.healthy === true || sources.sinaFallback?.healthy === true;
      return json({
        ok: internationalHealthy && sources.rongtong?.healthy === true,
        uptimeSeconds: null,
        sources,
      });
    }

    if (url.pathname === "/snapshot") {
      return json(await this.getSnapshot(true));
    }

    if (url.pathname === "/proxy-test") {
      return json(await testRongTongCandidates());
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    if (message === "ping") {
      ws.send("pong");
      return;
    }
    if (message === "refresh") {
      await this.refreshAndBroadcast();
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    try {
      ws.close(code, reason);
    } catch {
      // The peer may already be closed.
    }
  }

  async webSocketError() {
    // Reconnection is handled by the browser.
  }

  async alarm() {
    await this.refreshAndBroadcast();
    if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
    }
  }

  async getSnapshot(forceRefresh = false) {
    const cached = await this.ctx.storage.get("snapshot");
    const age = cached
      ? Date.now() - new Date(cached.serverTime).getTime()
      : Number.POSITIVE_INFINITY;

    if (!cached || (forceRefresh && age > 1500)) {
      return this.refreshSnapshot();
    }
    return cached;
  }

  async refreshAndBroadcast() {
    const snapshot = await this.refreshSnapshot();
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(JSON.stringify(snapshot));
      } catch {
        // The socket will be removed by the runtime.
      }
    }
    return snapshot;
  }

  async refreshSnapshot() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.doRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async doRefresh() {
    const previous =
      (await this.ctx.storage.get("snapshot")) || createEmptySnapshot();
    const instruments = Object.fromEntries(
      previous.instruments.map((instrument) => [instrument.key, { ...instrument }]),
    );
    const sourceStatus = {
      eastmoney: { ...previous.sourceStatus?.eastmoney },
      sinaFallback: { ...previous.sourceStatus?.sinaFallback },
      rongtong: { ...previous.sourceStatus?.rongtong },
    };

    try {
      await refreshEastmoney(instruments, sourceStatus);
    } catch (error) {
      console.error("International quote refresh failed:", error.message);
    }
    try {
      await refreshRongTong(instruments, this.ctx.storage, sourceStatus);
    } catch (error) {
      console.error("Rongtong quote refresh failed:", error.message);
    }

    const snapshot = {
      type: "quotes",
      sequence: Number(previous.sequence || 0) + 1,
      serverTime: new Date().toISOString(),
      instruments: INSTRUMENT_ORDER.map((key) => instruments[key]),
      sourceStatus,
    };
    await this.ctx.storage.put("snapshot", snapshot);
    return snapshot;
  }
}

function createEmptySnapshot() {
  return {
    type: "quotes",
    sequence: 0,
    serverTime: new Date(0).toISOString(),
    instruments: INSTRUMENT_ORDER.map((key) => ({
      ...INSTRUMENTS[key],
      price: null,
      previousClose: null,
      change: null,
      changePercent: null,
      high: null,
      low: null,
      quoteTime: null,
      receivedAt: null,
      extra: null,
      direction: 0,
    })),
    sourceStatus: {
      eastmoney: emptySource(),
      sinaFallback: emptySource(),
      rongtong: emptySource(),
    },
  };
}

function emptySource() {
  return { healthy: false, lastSuccess: null, lastError: null };
}

async function refreshEastmoney(instruments, sourceStatus) {
  try {
    const response = await fetch(EASTMONEY_URL, {
      headers: {
        Accept: "application/json,text/plain,*/*",
        Referer: "https://quote.eastmoney.com/",
        "User-Agent": "Mozilla/5.0 CloudflareMarketBoard/1.0",
      },
      cf: { cacheTtl: 0, cacheEverything: false },
      signal: AbortSignal.timeout(6500),
    });
    if (!response.ok) throw new Error(`Eastmoney HTTP ${response.status}`);
    const body = await response.json();
    const rows = body?.data?.diff;
    if (!Array.isArray(rows)) throw new Error("Eastmoney returned no quote rows");
    const byCode = new Map(rows.map((row) => [row.f12, row]));

    setQuote(instruments.brent, byCode.get("B00Y"), "东方财富");
    setQuote(instruments.dxy, byCode.get("UDI"), "东方财富");
    setQuote(instruments.xauusd, byCode.get("XAU"), "东方财富");
    setSgeFallback(instruments.rongtong, byCode.get("AU9999"));

    sourceStatus.eastmoney = {
      healthy: true,
      lastSuccess: new Date().toISOString(),
      lastError: null,
    };
  } catch (error) {
    sourceStatus.eastmoney = {
      ...sourceStatus.eastmoney,
      healthy: false,
      lastError: error.message,
    };
    await refreshSinaFallback(instruments, sourceStatus);
  }
}

function setQuote(instrument, row, source) {
  if (!instrument || !row) return;
  const price = asNumber(row.f2) / 100;
  if (!Number.isFinite(price) || price <= 0) return;
  applyPrice(instrument, {
    price,
    previousClose: asNumber(row.f18) / 100,
    change: asNumber(row.f4) / 100,
    changePercent: asNumber(row.f3) / 100,
    high: asNumber(row.f15) / 100,
    low: asNumber(row.f16) / 100,
    source,
  });
}

function setSgeFallback(instrument, row) {
  if (!instrument || !row) return;
  const price = asNumber(row.f2) / 100;
  if (!Number.isFinite(price) || price <= 0) return;
  instrument.name = "国内现货黄金";
  instrument.symbol = "上金所 Au99.99 · 参考";
  applyPrice(instrument, {
    price,
    previousClose: asNumber(row.f18) / 100,
    change: asNumber(row.f4) / 100,
    changePercent: asNumber(row.f3) / 100,
    high: asNumber(row.f15) / 100,
    low: asNumber(row.f16) / 100,
    source: "上金所 Au99.99 参考",
    extra: {
      buyPrice: round(price),
      sellPrice: null,
      referenceLabel: "上金所参考",
    },
  });
}

async function refreshSinaFallback(instruments, sourceStatus) {
  try {
    const response = await fetch(
      "https://hq.sinajs.cn/list=hf_OIL,hf_XAU,DINIW,gds_AU9999",
      {
      headers: {
        Accept: "text/plain,*/*",
        Referer: "https://finance.sina.com.cn/",
        "User-Agent": "Mozilla/5.0 CloudflareMarketBoard/1.0",
      },
      signal: AbortSignal.timeout(6500),
      },
    );
    if (!response.ok) throw new Error(`Sina HTTP ${response.status}`);
    const text = new TextDecoder("gbk").decode(await response.arrayBuffer());
    const values = Object.fromEntries(
      [...text.matchAll(/hq_str_([^=]+)="([^"]*)"/g)].map((match) => [
        match[1],
        match[2].split(","),
      ]),
    );
    applySina(instruments.brent, values.hf_OIL);
    applySina(instruments.xauusd, values.hf_XAU);
    applySinaDxy(instruments.dxy, values.DINIW);
    applySgeSina(instruments.rongtong, values.gds_AU9999);
    sourceStatus.sinaFallback = {
      healthy: true,
      lastSuccess: new Date().toISOString(),
      lastError: null,
    };
  } catch (error) {
    sourceStatus.sinaFallback = {
      ...sourceStatus.sinaFallback,
      healthy: false,
      lastError: error.message,
    };
  }
}

function applySina(instrument, fields) {
  if (!Array.isArray(fields)) return;
  const price = asNumber(fields[0]);
  if (!Number.isFinite(price) || price <= 0) return;
  applyPrice(instrument, {
    price,
    previousClose: asNumber(fields[7]),
    high: asNumber(fields[4]),
    low: asNumber(fields[5]),
    source: "新浪财经",
  });
}

function applySinaDxy(instrument, fields) {
  if (!Array.isArray(fields)) return;
  const price = asNumber(fields[1]);
  if (!Number.isFinite(price) || price <= 0) return;
  applyPrice(instrument, {
    price,
    previousClose: asNumber(fields[3]),
    high: asNumber(fields[6]),
    low: asNumber(fields[7]),
    source: "新浪财经",
  });
}

function applySgeSina(instrument, fields) {
  if (!Array.isArray(fields)) return;
  const price = asNumber(fields[0]);
  if (!Number.isFinite(price) || price <= 0) return;
  instrument.name = "国内现货黄金";
  instrument.symbol = "上金所 Au99.99 · 参考";
  applyPrice(instrument, {
    price,
    previousClose: asNumber(fields[7]),
    high: asNumber(fields[4]),
    low: asNumber(fields[5]),
    source: "上金所 Au99.99 参考",
    extra: {
      buyPrice: round(price),
      sellPrice: null,
      referenceLabel: "上金所参考",
    },
  });
}

async function refreshRongTong(instruments, storage, sourceStatus) {
  const errors = [];
  const retryAt = Number((await storage.get("rtj-official-retry-at")) || 0);
  if (Date.now() < retryAt) {
    sourceStatus.rongtong = {
      ...sourceStatus.rongtong,
      healthy: false,
      lastError: "融通金官方源暂不可用，当前显示上金所参考",
    };
    return;
  }

  try {
    const official = await withTimeout(
      fetchRongTongOfficial(),
      5000,
      "Official WSS timeout",
    );
    instruments.rongtong.name = "融通金金价";
    instruments.rongtong.symbol = "国内现货 · 回购价";
    const day = shanghaiDayKey();
    applyPrice(instruments.rongtong, {
      price: official.buyPrice,
      previousClose: official.buyPreClose,
      source: "融通金官方行情",
      quoteTime: new Date().toISOString(),
      extra: {
        buyPrice: round(official.buyPrice),
        sellPrice: round(official.sellPrice),
        referenceLabel: "官方前收",
      },
    });
    await storage.put("rongtong-reference", {
      day,
      price: round(official.buyPrice),
      createdAt: new Date().toISOString(),
    });
    sourceStatus.rongtong = {
      healthy: true,
      lastSuccess: new Date().toISOString(),
      lastError: null,
    };
    await storage.delete("rtj-official-retry-at");
    return;
  } catch (error) {
    errors.push(`official: ${error.message}`);
    await storage.put("rtj-official-retry-at", Date.now() + 10 * 60 * 1000);
  }

  sourceStatus.rongtong = {
    ...sourceStatus.rongtong,
    healthy: false,
    lastError: errors.join(" | ") || "Rongtong quote unavailable",
  };
}

async function fetchRongTongOfficial() {
  const cipher = new Blowfish(
    "tdc5%y4yaU@xFi",
    Blowfish.MODE.CBC,
    Blowfish.PADDING.PKCS5,
  );
  cipher.setIv("5X4f$^hp");
  const token = cipher.encode(`plaintractrtj${Date.now()}`);

  const response = await fetch("https://rtjwbqt.ytj9999.com:8443/gateway", {
    headers: {
      Upgrade: "websocket",
      Origin: "https://i.jzj9999.com",
      "User-Agent": "Mozilla/5.0 CloudflareMarketBoard/1.0",
    },
    signal: AbortSignal.timeout(10000),
  });
  const socket = response.webSocket;
  if (!socket) throw new Error(`Official WSS HTTP ${response.status}`);
  socket.accept();

  return new Promise((resolve, reject) => {
    const quotes = new Map();
    let finished = false;
    const timer = setTimeout(() => finish(new Error("Official WSS timeout")), 9000);

    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Socket may already be closed.
      }
      if (error) {
        reject(error);
        return;
      }
      const buy = quotes.get("JZJ_au_PB");
      const sell = quotes.get("JZJ_au_PS");
      if (!buy || !sell) {
        reject(new Error("Official WSS did not return Rongtong quotes"));
        return;
      }
      resolve({
        buyPrice: buy.last,
        sellPrice: sell.last,
        buyPreClose: buy.preClose,
      });
    }

    socket.addEventListener("message", (event) => {
      try {
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : new Uint8Array(event.data.buffer || event.data);
        const fields = decodeProtoFields(bytes);
        const msgid = fields.find((item) => item.field === 1 && item.wire === 0)?.value;

        if (msgid === 32) {
          socket.send(
            encodeRtjSubscribe(["JZJ_au_PB", "JZJ_au_PS"], 1),
          );
        }

        for (const responseField of fields.filter(
          (item) => item.field === 5 && item.wire === 2,
        )) {
          const responseFields = decodeProtoFields(responseField.value);
          for (const quotationField of responseFields.filter(
            (item) => item.field === 1 && item.wire === 2,
          )) {
            const quoteFields = decodeProtoFields(quotationField.value);
            const codeField = quoteFields.find(
              (item) => item.field === 1 && item.wire === 2,
            );
            if (!codeField) continue;
            const code = new TextDecoder().decode(codeField.value);
            if (code !== "JZJ_au_PB" && code !== "JZJ_au_PS") continue;
            const preCloseField = quoteFields.find(
              (item) => item.field === 13 && item.wire === 1,
            );
            const rtField = quoteFields.find(
              (item) => item.field === 7 && item.wire === 2,
            );
            const rtFields = rtField ? decodeProtoFields(rtField.value) : [];
            const lastField = rtFields.find(
              (item) => item.field === 1 && item.wire === 1,
            );
            if (!lastField) continue;
            quotes.set(code, {
              last: readLittleDouble(lastField.value),
              preClose: preCloseField
                ? readLittleDouble(preCloseField.value)
                : null,
            });
            if (quotes.has("JZJ_au_PB") && quotes.has("JZJ_au_PS")) {
              finish();
            }
          }
        }
      } catch (error) {
        finish(error);
      }
    });
    socket.addEventListener("error", () => finish(new Error("Official WSS error")));
    socket.send(encodeRtjAuth(token));
  });
}

function encodeRtjAuth(token) {
  const auth = concatBytes(
    protoString(1, "rtj"),
    protoBytes(2, token),
  );
  const request = protoBytes(5, auth);
  return concatBytes(protoVarint(1, 32), protoVarint(2, 0), protoBytes(4, request));
}

function encodeRtjSubscribe(codes, sequence) {
  const codeFields = codes.map((code) => protoString(1, code));
  const freq = Uint8Array.from(codes.map(() => 0));
  const request = concatBytes(...codeFields, protoBytes(2, freq));
  return concatBytes(
    protoVarint(1, 18),
    protoVarint(2, sequence),
    protoBytes(4, request),
  );
}

function protoVarint(value) {
  const bytes = [];
  let number = Number(value);
  while (number > 127) {
    bytes.push((number & 127) | 128);
    number = Math.floor(number / 128);
  }
  bytes.push(number);
  return Uint8Array.from(bytes);
}

function concatBytes(...parts) {
  const output = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function protoVarintField(field, value) {
  return concatBytes(protoVarint(field * 8), protoVarint(value));
}

function protoBytes(field, bytes) {
  return concatBytes(protoVarint(field * 8 + 2), protoVarint(bytes.length), bytes);
}

function protoString(field, value) {
  return protoBytes(field, new TextEncoder().encode(value));
}

function readProtoVarint(bytes, state) {
  let value = 0;
  let shift = 0;
  while (state.position < bytes.length) {
    const byte = bytes[state.position++];
    value += (byte & 127) * 2 ** shift;
    if (!(byte & 128)) return value;
    shift += 7;
  }
  throw new Error("Truncated protobuf varint");
}

function decodeProtoFields(bytes) {
  const state = { position: 0 };
  const fields = [];
  while (state.position < bytes.length) {
    const tag = readProtoVarint(bytes, state);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      fields.push({ field, wire, value: readProtoVarint(bytes, state) });
    } else if (wire === 2) {
      const length = readProtoVarint(bytes, state);
      const value = bytes.slice(state.position, state.position + length);
      state.position += length;
      fields.push({ field, wire, value });
    } else if (wire === 1) {
      const value = bytes.slice(state.position, state.position + 8);
      state.position += 8;
      fields.push({ field, wire, value });
    } else if (wire === 5) {
      const value = bytes.slice(state.position, state.position + 4);
      state.position += 4;
      fields.push({ field, wire, value });
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function readLittleDouble(bytes) {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getFloat64(0, true);
}

function withTimeout(promise, milliseconds, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function parseRongTongPayload(payload) {
  const match = payload.match(/price,\s*([\d.]+),\s*([\d.]+),[\s\S]*?,\s*(\d{2}:\d{2}:\d{2})/);
  if (!match) return null;
  return {
    buyPrice: asNumber(match[1]),
    sellPrice: asNumber(match[2]),
    time: match[3],
  };
}

async function testRongTongCandidates() {
  const sourceUrl = `${RONGTONG_URLS[0]}?t=${Date.now()}`;
  const candidates = buildProxyCandidates(sourceUrl);
  return Promise.all(
    candidates.map(async (url) => {
      try {
        const response = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 CloudflareMarketBoard/1.0" },
          signal: AbortSignal.timeout(8000),
        });
        const text = await response.text();
        return {
          url,
          status: response.status,
          valid: Boolean(parseRongTongPayload(text)),
          preview: text.slice(0, 120),
        };
      } catch (error) {
        return { url, status: null, error: error.message };
      }
    }),
  );
}

function buildProxyCandidates(sourceUrl) {
  return [
    `https://api.allorigins.win/raw?url=${encodeURIComponent(sourceUrl)}`,
    `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(sourceUrl)}`,
    `https://corsproxy.io/?url=${encodeURIComponent(sourceUrl)}`,
    `https://r.jina.ai/${sourceUrl}`,
    `https://cors.isomorphic-git.org/${sourceUrl}`,
    `https://thingproxy.freeboard.io/fetch/${sourceUrl}`,
    `https://api.cors.lol/?url=${encodeURIComponent(sourceUrl)}`,
    `https://beijingrtj-com.translate.goog/admin/get_price5.php?t=${Date.now()}&_x_tr_sl=auto&_x_tr_tl=zh-CN&_x_tr_hl=zh-CN`,
    `https://translate.google.com/translate?sl=auto&tl=zh-CN&u=${encodeURIComponent(sourceUrl)}`,
    sourceUrl,
  ];
}

function applyPrice(instrument, next) {
  if (!instrument || !Number.isFinite(next.price)) return;
  const ticks = instrument.price;
  const change = Number.isFinite(next.change)
    ? next.change
    : Number.isFinite(next.previousClose)
      ? next.price - next.previousClose
      : null;
  const changePercent = Number.isFinite(next.changePercent)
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
      Number.isFinite(ticks) && instrument.price !== ticks
        ? Math.sign(instrument.price - ticks)
        : instrument.direction || 0,
    source: next.source || instrument.source,
    extra: next.extra || instrument.extra,
  });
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

function shanghaiDayKey() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function rongTongTime(time) {
  if (!time) return new Date().toISOString();
  const parsed = new Date(`${shanghaiDayKey()}T${time}+08:00`);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function embeddedAssetResponse(pathname, method = "GET") {
  const assets = globalThis.__MARKET_BOARD_ASSETS__ || {};
  const normalized = pathname === "/" ? "/index.html" : pathname;
  const asset = assets[normalized];
  if (!asset) {
    return new Response("Not found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const binary = Uint8Array.from(atob(asset.body), (character) =>
    character.charCodeAt(0),
  );
  return new Response(method === "HEAD" ? null : binary, {
    status: 200,
    headers: {
      "Content-Type": asset.contentType,
      "Content-Length": String(binary.length),
      "Cache-Control":
        normalized === "/index.html" || normalized === "/sw.js"
          ? "no-cache"
          : "public, max-age=3600",
    },
  });
}
