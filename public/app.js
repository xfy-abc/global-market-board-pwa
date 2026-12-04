const quoteRows = new Map(
  [...document.querySelectorAll(".quote-row")].map((row) => [row.dataset.key, row]),
);
const connectionPill = document.querySelector("#connectionPill");
const connectionText = document.querySelector("#connectionText");
const clock = document.querySelector("#clock");
const marketNote = document.querySelector("#marketNote");
const updateLine = document.querySelector("#updateLine");
const installCard = document.querySelector("#installCard");
const installDialog = document.querySelector("#installDialog");
const toast = document.querySelector("#toast");

let socket = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let fallbackTimer = null;
let toastTimer = null;
let lastPayload = null;
let lastMessageAt = 0;

connect();
registerServiceWorker();
setupInstallTip();
updateClock();
setInterval(updateClock, 1000);
setInterval(checkFreshness, 2500);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  updateClock();
  if (!socket || socket.readyState > WebSocket.OPEN) {
    connect();
  } else {
    fetchSnapshot();
  }
});

window.addEventListener("online", () => {
  showToast("网络已恢复，正在重连");
  connect();
});

window.addEventListener("offline", () => {
  setConnection("offline", "网络离线");
  marketNote.textContent = "等待网络恢复";
});

connectionPill.addEventListener("click", () => {
  showToast("正在重新连接行情");
  reconnectAttempt = 0;
  connect();
});

function connect() {
  clearTimeout(reconnectTimer);
  if (socket) {
    socket.onclose = null;
    socket.close();
  }

  setConnection("connecting", "连接中");
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const currentSocket = new WebSocket(`${protocol}//${location.host}/ws`);
  socket = currentSocket;

  currentSocket.addEventListener("open", () => {
    if (currentSocket !== socket) return;
    reconnectAttempt = 0;
    lastMessageAt = Date.now();
    setConnection("live", "实时");
    clearInterval(fallbackTimer);
    fallbackTimer = null;
  });

  currentSocket.addEventListener("message", (event) => {
    if (currentSocket !== socket) return;
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === "quotes") receiveSnapshot(payload);
    } catch {
      // Ignore malformed frames; the next snapshot will replace them.
    }
  });

  currentSocket.addEventListener("close", () => {
    if (currentSocket !== socket) return;
    if (!navigator.onLine) {
      setConnection("offline", "网络离线");
    } else {
      setConnection("connecting", "重连中");
    }
    scheduleReconnect();
    startFallbackPolling();
  });

  currentSocket.addEventListener("error", () => {
    currentSocket.close();
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const delay = Math.min(15_000, 1000 * 1.65 ** reconnectAttempt);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(connect, Math.round(delay));
}

function startFallbackPolling() {
  if (fallbackTimer) return;
  fetchSnapshot();
  fallbackTimer = setInterval(fetchSnapshot, 5000);
}

async function fetchSnapshot() {
  if (!navigator.onLine) return;
  try {
    const response = await fetch("./api/quotes", {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6500),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const payload = await response.json();
    receiveSnapshot(payload);
  } catch {
    if (!socket || socket.readyState > WebSocket.OPEN) {
      setConnection("offline", "行情中断");
    }
  }
}

function receiveSnapshot(payload) {
  if (!Array.isArray(payload.instruments)) return;
  lastPayload = payload;
  lastMessageAt = Date.now();
  if (socket?.readyState === WebSocket.OPEN) setConnection("live", "实时");

  for (const quote of payload.instruments) {
    renderQuote(quote);
  }

  const now = new Date(payload.serverTime || Date.now());
  const stamp = formatShanghaiTime(now, true);
  updateLine.textContent = `最近更新 ${stamp} · WebSocket 实时推送`;
  marketNote.textContent = allSourcesHealthy(payload.sourceStatus)
    ? "全球市场 · 实时同步"
    : "部分数据源延迟";
}

function renderQuote(quote) {
  const row = quoteRows.get(quote.key);
  if (!row || !Number.isFinite(quote.price)) return;

  const priceElement = row.querySelector(".quote-price");
  const nameElement = row.querySelector(".asset-copy strong");
  const unitElement = row.querySelector(".quote-unit");
  const percentElement = row.querySelector(".quote-percent");
  const changeElement = row.querySelector(".quote-change");
  const detailElement = row.querySelector(".dynamic-detail");
  const previousRenderedPrice = Number(priceElement.dataset.price);

  const changePercent = Number.isFinite(quote.changePercent) ? quote.changePercent : 0;
  row.classList.toggle("is-up", changePercent > 0);
  row.classList.toggle("is-down", changePercent < 0);
  row.classList.toggle("is-flat", changePercent === 0);
  row.classList.toggle(
    "is-stale",
    quote.receivedAt && Date.now() - new Date(quote.receivedAt).getTime() > 25_000,
  );

  priceElement.textContent = formatNumber(quote.price, quote.decimals ?? 2);
  if (quote.name) nameElement.textContent = quote.name;
  priceElement.dataset.price = String(quote.price);
  unitElement.textContent = quote.unit || "";
  percentElement.textContent = formatPercent(quote.changePercent);
  changeElement.textContent = formatSigned(quote.change, quote.decimals ?? 2);
  changeElement.textContent += " 今日";

  if (quote.key === "rongtong" && quote.source?.includes("参考")) {
    detailElement.textContent = "融通金暂不可用 · 上金所 Au99.99 参考";
    detailElement.title = "融通金官方价格源暂时不可用";
  } else if (quote.key === "rongtong" && quote.extra) {
    const buy = formatNumber(quote.extra.buyPrice, 2);
    const sell = Number.isFinite(quote.extra.sellPrice)
      ? formatNumber(quote.extra.sellPrice, 2)
      : "--";
    detailElement.textContent = `回购 ${buy} · 销售 ${sell}`;
    detailElement.title = "涨跌幅以上海时间今日首次回购报价为参考";
  }

  if (Number.isFinite(previousRenderedPrice) && previousRenderedPrice !== quote.price) {
    priceElement.classList.remove("tick-up", "tick-down");
    void priceElement.offsetWidth;
    priceElement.classList.add(quote.price > previousRenderedPrice ? "tick-up" : "tick-down");
    setTimeout(() => priceElement.classList.remove("tick-up", "tick-down"), 550);
  }
}

function checkFreshness() {
  if (!socket || socket.readyState !== WebSocket.OPEN || !lastMessageAt) return;
  if (Date.now() - lastMessageAt > 12_000) {
    setConnection("stale", "数据延迟");
    marketNote.textContent = "行情推送较慢";
  }
}

function setConnection(state, label) {
  connectionPill.className = `connection-pill is-${state}`;
  connectionText.textContent = label;
}

function updateClock() {
  const now = new Date();
  clock.textContent = formatShanghaiTime(now);
  clock.dateTime = now.toISOString();
  if (!lastPayload && !navigator.onLine) marketNote.textContent = "等待网络恢复";
}

function formatShanghaiTime(date, includeDate = false) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    ...(includeDate
      ? { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }
      : { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    hour12: false,
  }).format(date);
}

function formatNumber(value, decimals) {
  return new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    useGrouping: false,
  }).format(value);
}

function formatPercent(value) {
  if (!Number.isFinite(value)) return "--";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function formatSigned(value, decimals) {
  if (!Number.isFinite(value)) return "--";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(decimals)}`;
}

function allSourcesHealthy(status) {
  if (!status) return false;
  return status.eastmoney?.healthy || status.sinaFallback?.healthy
    ? status.rongtong?.healthy
    : false;
}

function setupInstallTip() {
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isStandalone =
    window.navigator.standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches;
  if (isIOS && !isStandalone) installCard.hidden = false;

  const openDialog = () => {
    if (typeof installDialog.showModal === "function") installDialog.showModal();
    else installDialog.setAttribute("open", "");
  };
  const closeDialog = () => {
    if (typeof installDialog.close === "function") installDialog.close();
    else installDialog.removeAttribute("open");
  };

  document.querySelector("#installTipButton").addEventListener("click", openDialog);
  document.querySelector("#dialogClose").addEventListener("click", closeDialog);
  document.querySelector("#dialogDone").addEventListener("click", closeDialog);
  installDialog.addEventListener("click", (event) => {
    if (event.target === installDialog) closeDialog();
  });
}

function showToast(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.add("is-visible");
  toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 1800);
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
  try {
    const registration = await navigator.serviceWorker.register("./sw.js");
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          showToast("新版本已就绪，下次打开自动更新");
        }
      });
    });
  } catch {
    // The live board continues to work without offline caching.
  }
}
