import http from "node:http";
import { createHash } from "node:crypto";

const PORT = Number.parseInt(process.env.PORT || "8787", 10);
const ONE_MINUTE = 60 * 1000;
const THIRTY_SECONDS = 30 * 1000;
const TEN_MINUTES = 10 * ONE_MINUTE;
const BLOCKED_PAGE_TEXT = ["请保持打开", "数据来源", "人民币"];
const DISPLAY_TIME_ZONE = "Asia/Shanghai";
const DEFAULT_TOKEN = "sui";
const TOKEN_PATTERN = /^[a-z0-9-]{2,24}$/;
const KNOWN_COIN_IDS = {
  "1inch": "1inch",
  aave: "aave",
  ada: "cardano",
  apt: "aptos",
  arb: "arbitrum",
  atom: "cosmos",
  avax: "avalanche-2",
  bch: "bitcoin-cash",
  bnb: "binancecoin",
  bonk: "bonk",
  btc: "bitcoin",
  doge: "dogecoin",
  dot: "polkadot",
  ena: "ethena",
  eth: "ethereum",
  fil: "filecoin",
  hbar: "hedera-hashgraph",
  hype: "hyperliquid",
  inj: "injective-protocol",
  jup: "jupiter-exchange-solana",
  ldo: "lido-dao",
  link: "chainlink",
  ltc: "litecoin",
  near: "near",
  okb: "okb",
  op: "optimism",
  pepe: "pepe",
  pol: "polygon-ecosystem-token",
  render: "render-token",
  shib: "shiba-inu",
  sol: "solana",
  sui: "sui",
  tia: "celestia",
  ton: "the-open-network",
  trx: "tron",
  uni: "uniswap",
  usdc: "usd-coin",
  usdt: "tether",
  wif: "dogwifcoin",
  xlm: "stellar",
  xrp: "ripple"
};

const state = {
  markets: new Map(),
  marketPromises: new Map(),
  coinIds: new Map(Object.entries(KNOWN_COIN_IDS)),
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

function createEtag(value) {
  return `"${createHash("sha1").update(value).digest("base64url")}"`;
}

function requestMatchesEtag(request, etag) {
  return String(request.headers["if-none-match"] || "")
    .split(/\s*,\s*/)
    .includes(etag);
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

function normalizeTokenPath(pathname) {
  if (pathname === "/" || pathname === "") return DEFAULT_TOKEN;
  const token = decodeURIComponent(pathname).replace(/^\/+|\/+$/g, "").trim().toLowerCase();
  if (token.includes("/")) return null;
  if (!TOKEN_PATTERN.test(token)) return null;
  return token;
}

async function resolveCoinGeckoId(token) {
  if (state.coinIds.has(token)) {
    return state.coinIds.get(token);
  }

  const data = await fetchJson(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(token)}`);
  const coins = Array.isArray(data.coins) ? data.coins : [];
  const exactSymbol = coins
    .filter((coin) => String(coin.symbol || "").toLowerCase() === token)
    .sort((a, b) => (a.market_cap_rank || Number.MAX_SAFE_INTEGER) - (b.market_cap_rank || Number.MAX_SAFE_INTEGER))[0];
  const exactId = coins.find((coin) => String(coin.id || "").toLowerCase() === token);
  const coin = exactSymbol || exactId || coins[0];

  if (!coin?.id) {
    throw new Error(`No CoinGecko match for ${token}`);
  }

  state.coinIds.set(token, coin.id);
  return coin.id;
}

async function fetchMarketFromCoinGecko(token) {
  const coinId = await resolveCoinGeckoId(token);
  const data = await fetchJson(
    `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(coinId)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false`
  );
  const market = data.market_data || {};
  return {
    symbol: String(data.symbol || token).toUpperCase(),
    price: Number(market.current_price?.usd),
    change24h: Number(market.price_change_percentage_24h),
    high24h: Number(market.high_24h?.usd),
    low24h: Number(market.low_24h?.usd),
    updatedAt: data.last_updated || new Date().toISOString()
  };
}

async function fetchMarketFromCoinbase(token) {
  const symbol = token.toUpperCase();
  const stats = await fetchJson(`https://api.exchange.coinbase.com/products/${encodeURIComponent(symbol)}-USD/stats`);
  const price = Number(stats.last);
  const open = Number(stats.open);
  return {
    symbol,
    price,
    change24h: Number.isFinite(price) && Number.isFinite(open) && open !== 0
      ? ((price - open) / open) * 100
      : Number.NaN,
    high24h: Number(stats.high),
    low24h: Number(stats.low),
    updatedAt: new Date().toISOString()
  };
}

async function refreshMarket(token) {
  try {
    const market = await fetchMarketFromCoinGecko(token);
    state.markets.set(token, { market, fetchedAt: Date.now() });
    return market;
  } catch (error) {
    console.error(`CoinGecko market fetch failed for ${token}:`, error.message);
    const market = await fetchMarketFromCoinbase(token);
    state.markets.set(token, { market, fetchedAt: Date.now() });
    return market;
  }
}

async function getMarket(token) {
  const cached = state.markets.get(token);
  if (cached?.market && Date.now() - cached.fetchedAt < THIRTY_SECONDS) {
    return cached.market;
  }
  if (!state.marketPromises.has(token)) {
    const promise = refreshMarket(token).finally(() => {
      state.marketPromises.delete(token);
    });
    state.marketPromises.set(token, promise);
  }
  try {
    return await state.marketPromises.get(token);
  } catch (error) {
    console.error(`Market refresh failed for ${token}:`, error.message);
    return cached?.market || null;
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
  if (state.news.length > 0 && Date.now() - state.newsFetchedAt < TEN_MINUTES) {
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

function renderPage({ market, news, token }) {
  const symbol = market?.symbol || token.toUpperCase();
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
  <meta http-equiv="refresh" content="180">
  <title>${escapeHtml(symbol)}/USD</title>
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
      padding: 12px 24px 24px;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 30px;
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
    .news-item {
      border-top: 1px solid #000;
      padding: 8px 0;
    }
    .news-time {
      font-size: 14px;
      margin-bottom: 3px;
    }
    .news-title {
      font-size: 20px;
      font-weight: normal;
    }
  </style>
</head>
<body>
  <h1>${escapeHtml(symbol)}/USD</h1>
  <div class="price-line">
    <span class="price">${escapeHtml(formatUsd(market?.price))}</span><span class="change">${escapeHtml(formatPercent(market?.change24h))}</span>
  </div>
  ${newsItems.map((item) => `<div class="news-item">
    <div class="news-time">${escapeHtml(formatDateTime(item.publishedAt))}</div>
    <div class="news-title">${escapeHtml(item.title)}</div>
  </div>`).join("\n  ")}
  <script>
    (function () {
      var wakeLock = null;

      function requestWakeLock() {
        if (!("wakeLock" in navigator) || document.visibilityState !== "visible") {
          return;
        }

        navigator.wakeLock.request("screen").then(function (lock) {
          wakeLock = lock;
          wakeLock.addEventListener("release", function () {
            wakeLock = null;
          });
        }).catch(function () {});
      }

      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "visible") {
          requestWakeLock();
        }
      });

      requestWakeLock();
    })();
  </script>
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

  const token = normalizeTokenPath(url.pathname);
  if (!token) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not Found");
    return;
  }

  const [market, news] = await Promise.all([getMarket(token), getNews()]);
  const body = renderPage({ market, news, token });
  const etag = createEtag(body);
  const cacheHeaders = {
    "cache-control": "no-cache, max-age=0, must-revalidate",
    "etag": etag
  };

  if (requestMatchesEtag(request, etag)) {
    response.writeHead(304, cacheHeaders);
    response.end();
    return;
  }

  response.writeHead(200, {
    ...cacheHeaders,
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  response.end(body);
});

server.listen(PORT, () => {
  console.log(`Kindle price page listening on ${PORT}`);
});
