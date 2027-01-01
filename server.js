import http from "node:http";

const PORT = Number.parseInt(process.env.PORT || "8787", 10);
const ONE_MINUTE = 60 * 1000;
const THIRTY_MINUTES = 30 * ONE_MINUTE;
const BLOCKED_PAGE_TEXT = ["请保持打开", "数据来源", "人民币"];
const DISPLAY_TIME_ZONE = "Asia/Shanghai";

const state = {
  market: null,
  marketFetchedAt: 0,
  marketPromise: null,
  news: [],
  newsFetchedAt: 0,
  newsPromise: null
};

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatUsd(value) {
  if (!Number.isFinite(value)) return "--";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: value >= 10 ? 2 : 4,
    maximumFractionDigits: value >= 10 ? 2 : 4
  }).format(value);
}

function formatPercent(value) {
  if (!Number.isFinite(value)) return "--";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function formatDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: DISPLAY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function formatTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: DISPLAY_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function decodeEntities(value) {
  return value
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .trim();
}

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "accept": "application/json",
        "user-agent": "kindle-sui-price/1.0"
      }
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchText(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "accept": "application/rss+xml, application/xml, text/xml",
        "user-agent": "kindle-sui-price/1.0"
      }
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchMarketFromCoinGecko() {
  const data = await fetchJson(
    "https://api.coingecko.com/api/v3/coins/sui?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false"
  );
  const market = data.market_data || {};
  return {
    price: Number(market.current_price?.usd),
    change24h: Number(market.price_change_percentage_24h),
    high24h: Number(market.high_24h?.usd),
    low24h: Number(market.low_24h?.usd),
    updatedAt: data.last_updated || new Date().toISOString()
  };
}

async function fetchMarketFromCoinbase() {
  const stats = await fetchJson("https://api.exchange.coinbase.com/products/SUI-USD/stats");
  const price = Number(stats.last);
  const open = Number(stats.open);
  return {
    price,
    change24h: Number.isFinite(price) && Number.isFinite(open) && open !== 0
      ? ((price - open) / open) * 100
      : Number.NaN,
    high24h: Number(stats.high),
    low24h: Number(stats.low),
    updatedAt: new Date().toISOString()
  };
}

async function refreshMarket() {
  try {
    state.market = await fetchMarketFromCoinGecko();
  } catch (error) {
    console.error("CoinGecko market fetch failed:", error.message);
    state.market = await fetchMarketFromCoinbase();
  }
  state.marketFetchedAt = Date.now();
  return state.market;
}

async function getMarket() {
  if (state.market && Date.now() - state.marketFetchedAt < ONE_MINUTE) {
    return state.market;
  }
  if (!state.marketPromise) {
    state.marketPromise = refreshMarket().finally(() => {
      state.marketPromise = null;
    });
  }
  try {
    return await state.marketPromise;
  } catch (error) {
    console.error("Market refresh failed:", error.message);
    return state.market;
  }
}

function parseRssItems(xml) {
  const items = [];
  const itemMatches = xml.matchAll(/<item\b[\s\S]*?<\/item>/gi);
  for (const match of itemMatches) {
    const item = match[0];
    const title = item.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    const pubDate = item.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1];
    if (!title || !pubDate) continue;
    items.push({
      title: decodeEntities(title),
      publishedAt: new Date(decodeEntities(pubDate))
    });
  }
  return items.filter((item) => {
    if (Number.isNaN(item.publishedAt.getTime())) return false;
    return !BLOCKED_PAGE_TEXT.some((text) => item.title.includes(text));
  });
}

async function refreshNews() {
  const feeds = [
    "https://www.panewslab.com/rss.xml",
    "https://cn.cointelegraph.com/rss"
  ];
  const settled = await Promise.allSettled(feeds.map((feed) => fetchText(feed)));
  const items = settled
    .flatMap((result) => (result.status === "fulfilled" ? parseRssItems(result.value) : []))
    .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
    .slice(0, 5);

  if (items.length > 0) {
    state.news = items;
    state.newsFetchedAt = Date.now();
  }
  return state.news;
}

async function getNews() {
  if (state.news.length > 0 && Date.now() - state.newsFetchedAt < THIRTY_MINUTES) {
    return state.news;
  }
  if (!state.newsPromise) {
    state.newsPromise = refreshNews().finally(() => {
      state.newsPromise = null;
    });
  }
  try {
    return await state.newsPromise;
  } catch (error) {
    console.error("News refresh failed:", error.message);
    return state.news;
  }
}

function renderPage({ market, news }) {
  const hasMarket = Boolean(market);
  const updatedAt = hasMarket ? formatTime(market.updatedAt) : "--";
  const generatedAt = formatDateTime(new Date());
  const fallbackNews = Array.from({ length: 5 }, () => ({
    title: "快讯暂时不可用，稍后自动更新",
    publishedAt: new Date()
  }));
  const newsItems = [...news, ...fallbackNews].slice(0, 5);

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="60">
  <title>SUI/USD</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      background: #fff;
      color: #000;
      font-family: Arial, Helvetica, "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
      line-height: 1.35;
    }
    body {
      padding: 28px 24px;
    }
    h1 {
      margin: 0 0 18px;
      font-size: 36px;
      font-weight: normal;
      letter-spacing: 1px;
    }
    .price-line {
      margin: 0 0 12px;
      white-space: nowrap;
    }
    .price {
      display: inline;
      font-size: 68px;
      font-weight: bold;
    }
    .change {
      display: inline;
      margin-left: 14px;
      font-size: 34px;
      font-weight: bold;
    }
    .stats {
      margin: 18px 0 28px;
      font-size: 30px;
    }
    .stats div {
      margin: 8px 0;
    }
    .news-item {
      border-top: 1px solid #000;
      padding: 14px 0;
    }
    .news-time {
      font-size: 22px;
      margin-bottom: 5px;
    }
    .news-title {
      font-size: 26px;
      font-weight: bold;
    }
    .foot {
      border-top: 1px solid #000;
      margin-top: 22px;
      padding-top: 12px;
      font-size: 20px;
    }
  </style>
</head>
<body>
  <h1>SUI/USD</h1>
  <div class="price-line">
    <span class="price">${escapeHtml(formatUsd(market?.price))}</span><span class="change">${escapeHtml(formatPercent(market?.change24h))}</span>
  </div>
  <div class="stats">
    <div>更新时间：${escapeHtml(updatedAt)}</div>
  </div>
  ${newsItems.map((item) => `<div class="news-item">
    <div class="news-time">${escapeHtml(formatDateTime(item.publishedAt))}</div>
    <div class="news-title">${escapeHtml(item.title)}</div>
  </div>`).join("\n  ")}
  <div class="foot">页面生成：${escapeHtml(generatedAt)}</div>
</body>
</html>`;
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

  if (url.pathname === "/healthz") {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end("ok");
    return;
  }

  if (url.pathname !== "/") {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not Found");
    return;
  }

  const [market, news] = await Promise.all([getMarket(), getNews()]);
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(renderPage({ market, news }));
});

server.listen(PORT, () => {
  console.log(`SUI/USD Kindle page listening on ${PORT}`);
});
