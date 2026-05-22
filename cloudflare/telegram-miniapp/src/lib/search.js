import { XMLParser } from "fast-xml-parser";
import { parse as parseHtml } from "node-html-parser";
import { launch as launchBrowserRun } from "@cloudflare/playwright";
import { decode as decodeHtmlEntity } from "he";

import {
  DEFAULT_SOURCE_ORDER,
  KNOWN_LATIN_BRANDS,
  MARKETPLACE_DOMAINS,
  SEARCH_HEADERS,
  SOURCE_LABELS,
  SOURCE_ORDER,
  SOURCE_WEIGHTS,
} from "./constants.js";
import { approxLemma, enrichWithGroq, normalizeQuery, tokenize } from "./normalizer.js";
import {
  createSearchJob,
  getCachedSourceOffers,
  markSearchFailed,
  saveSearchResult,
} from "./storage.js";

const LOW_SIGNAL_MARKERS = ["apiary", "sleepingqueue", "captcha"];
const BLOCKED_PAGE_MARKERS = [
  "captcha",
  "showcaptcha",
  "robot verification",
  "are you a robot",
  "access denied",
  "temporarily blocked",
  "detected unusual traffic",
  "доступ ограничен",
  "похоже, нет соединения",
  "it looks like you're using a vpn",
];
const BROWSER_RUN_TIMEOUT_MS = 22_000;
const BROWSER_RUN_SETTLE_MS = 3_200;
const BROWSER_RUN_SCROLL_STEPS = 5;
const BROWSER_RUN_SOURCES = new Set(["yandex_market", "ozon", "wildberries", "runet"]);

// Карта search-URL для Runet ретейлеров через BROWSER binding.
// Используется только когда обычные fetch-парсеры дали недостаточно результатов
// (DNS/MVideo/Citilink — React SPA, без JS HTML не содержит карточек).
// Каждый ретейлер помечен категорией для приоритезации.
const RUNET_BROWSER_RETAILERS = [
  // ===== Оргтехника =====
  {
    host: "komus.ru",
    category: "оргтехника",
    buildUrl: (query) => `https://www.komus.ru/search?text=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/katalog/']",
    cardAnchor: "a[href*='/katalog/']",
  },
  {
    host: "vseinstrumenti.ru",
    category: "оргтехника",
    buildUrl: (query) => `https://www.vseinstrumenti.ru/search/?what=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/product/']",
    cardAnchor: "a[href*='/product/']",
  },
  // ===== Шины =====
  {
    host: "kolesa-darom.ru",
    category: "шины",
    buildUrl: (query) => `https://www.kolesa-darom.ru/search/?q=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/tovary/']",
    cardAnchor: "a[href*='/tovary/'], a[href*='/product/']",
  },
  {
    host: "autopiter.ru",
    category: "шины",
    buildUrl: (query) => `https://autopiter.ru/search?query=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/products/']",
    cardAnchor: "a[href*='/products/']",
  },
  // ===== Одежда =====
  {
    host: "lamoda.ru",
    category: "одежда",
    buildUrl: (query) => `https://www.lamoda.ru/catalogsearch/result/?q=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/p/']",
    cardAnchor: "a[href*='/p/']",
  },
  // ===== Электроника / общее =====
  {
    host: "dns-shop.ru",
    category: "электроника",
    buildUrl: (query) => `https://www.dns-shop.ru/search/?q=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/product/']",
    cardAnchor: "a[href*='/product/']",
  },
  {
    host: "citilink.ru",
    category: "электроника",
    buildUrl: (query) => `https://www.citilink.ru/search/?text=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/product/']",
    cardAnchor: "a[href*='/product/']",
  },
  {
    host: "mvideo.ru",
    category: "электроника",
    buildUrl: (query) => `https://www.mvideo.ru/product-list-page?q=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/products/']",
    cardAnchor: "a[href*='/products/']",
  },
  {
    host: "re-store.ru",
    category: "электроника",
    buildUrl: (query) => `https://re-store.ru/search/?q=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/catalog/']",
    cardAnchor: "a[href*='/catalog/']",
  },
  {
    host: "eldorado.ru",
    category: "электроника",
    buildUrl: (query) => `https://www.eldorado.ru/search/catalog.php?q=${encodeURIComponent(query)}`,
    waitSelector: "a[href*='/cat/detail/'], a[href*='/products/']",
    cardAnchor: "a[href*='/cat/detail/'], a[href*='/products/']",
  },
];

// Определяет категорию запроса по ключевым словам.
function detectQueryCategory(normalized) {
  const text = `${normalized?.canonical_query || ""} ${normalized?.original_query || ""} ${(normalized?.tokens || []).join(" ")}`.toLowerCase();
  if (/(шин[аы]?|покрышк|резин[аы]|колес[ао]|диск[иа]?|летн|зимн|шипованн|липучк|nokian|continental|michelin|bridgestone|pirelli|hankook|goodyear|yokohama)/i.test(text)) {
    return "шины";
  }
  if (/(принтер|картридж|тонер|мфу|сканер|копир|бумаг|степлер|скрепк|папк|калькулят|ламинат|термопринтер|этикет|офис|канцеляр|катридж)/i.test(text)) {
    return "оргтехника";
  }
  if (/(футболк|майк|джинс|куртк|пуховик|кроссовк|ботинк|туфл|плать|юбк|рубашк|свитер|худи|толстовк|спортивн|одежд|размер|штан|шорт|брюк|свитшот|водолазк|пиджак|костюм)/i.test(text)) {
    return "одежда";
  }
  return null;
}

function pickRetailersForCategory(category, allRetailers = RUNET_BROWSER_RETAILERS) {
  if (!category) return allRetailers;
  const matching = allRetailers.filter((r) => r.category === category);
  const others = allRetailers.filter((r) => r.category !== category);
  return [...matching, ...others];
}
const BROWSER_RESPONSE_CAPTURE_LIMIT = 36;
const BROWSER_CONTEXT_OPTIONS = {
  locale: "ru-RU",
  viewport: { width: 1440, height: 1600 },
  userAgent: (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  ),
};
const OZON_APP_HEADERS = {
  "User-Agent": "ozonapp_android/16.28.1+2401",
  "X-O3-App-Name": "ozonapp_android",
  "X-O3-App-Version": "16.28.1(2401)",
  "X-O3-Device-Type": "mobile",
  "Mobile-Lat": "0",
  "X-O3-Sample-Trace": "false",
  Accept: "application/json; charset=utf-8",
  "Accept-Encoding": "gzip, deflate",
};
const YANDEX_MOBILE_USER_AGENT = (
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
  + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
);
const LLM_TEXT_LIMIT = 6000;
const INTER_SOURCE_COOLDOWN_MS = 1800;
const CONNECTOR_RETRY_COOLDOWN_MS = 1800;
const SOURCE_RETRY_DELAYS = {
  yandex_market: 1800,
  wildberries: 3200,
  ozon: 6500,
  runet: 2600,
};
const SOURCE_INTER_DELAYS = {
  yandex_market: 2200,
  wildberries: 4200,
  ozon: 2200,
  runet: 1500,
};
const SEARCH_STOPWORDS = new Set([
  "для", "и", "в", "во", "на", "по", "под", "над", "с", "со", "без", "от", "до", "из", "к", "у",
  "the", "and", "for", "with",
  "купить", "цена", "цены", "ценой", "стоимость", "стоимости",
  "доставка", "доставкой", "наличие", "наличии", "магазин", "магазина",
  "интернет", "заказать", "товар", "товары", "руб", "рублей",
  "buy", "price", "prices", "delivery", "stock", "available", "shop", "store",
]);
const ACCESSORY_MARKERS = [
  "зарядка",
  "зарядное устройство",
  "кабель",
  "аккумулятор",
  "батарея",
  "battery",
  "чехол",
  "накладка",
  "адаптер",
  "переходник",
  "блок питания",
  "комплектующие",
  "шлейф",
  "клавиатура",
  "сумка",
  "док-станция",
  "dock",
  "case",
  "charger",
  "adapter",
  "sleeve",
  "наклейка",
  "стикер",
  "skin",
  "protective film",
  "пленка",
  "картридж",
  "тонер",
  "фотобарабан",
  "драм",
  "печатающая головка",
  "чернила",
  "ink",
];
const WEAK_COMPONENT_MARKERS = [
  "накопитель",
  "ssd",
  "pci-e",
  "pcie",
  "m.2",
];
const PRIMARY_DEVICE_CONTEXT_MARKERS = [
  "macbook",
  "iphone",
  "ipad",
  "galaxy",
  "xiaomi",
  "redmi",
  "ноутбук",
  "laptop",
  "notebook",
  "смартфон",
  "телефон",
  "планшет",
  "принтер",
  "laserjet",
  "laser jet",
  "mac book",
];
const NOISY_SPEC_KEYS = new Set([
  "keyword",
  "keywords",
  "synonym",
  "synonyms",
  "supplier",
  "supplierid",
  "brand",
  "description",
  "category",
  "seller",
  "merchant",
  "source",
  "title",
  "url",
]);
const NOISY_TEXT_PATTERNS = [
  /\b(?:keywords?|synonyms?|supplier(?:id)?|merchant|seller|source)\s*:\s*[^|;,.]{1,120}/giu,
  /\bbrand\s*:\s*anisales\b/giu,
  /\bsupplier\s*:\s*anisales\b/giu,
];
const SOURCE_RULES = {
  yandex_market: {
    hosts: ["market.yandex.ru", "m.market.yandex.ru", "yandex.market"],
    paths: ["/card/", "/product--", "/p/", "/offer/"],
    requirePrice: true,
    minFuzzy: 0.3,
  },
  ozon: {
    hosts: ["ozon.ru"],
    paths: ["/product/", "/context/detail/"],
    requirePrice: true,
    minFuzzy: 0.34,
  },
  wildberries: {
    hosts: ["wildberries.ru"],
    paths: ["/detail.aspx"],
    requirePrice: true,
    minFuzzy: 0.32,
  },
  runet: {
    hosts: [],
    paths: [],
    requirePrice: false,
    minFuzzy: 0.26,
  },
};
const TRUSTED_RUNET_RETAILERS = [
  // Универсальные
  "dns-shop.ru",
  "citilink.ru",
  "mvideo.ru",
  "eldorado.ru",
  "re-store.ru",
  "sima-land.ru",
  // Одежда
  "lamoda.ru",
  // Шины
  "kolesa-darom.ru",
  "autopiter.ru",
  "shinservice.ru",
  // Оргтехника
  "komus.ru",
  "printermo.ru",
  "vseinstrumenti.ru",
  "rbt.ru",
  // Остальные
  "detmir.ru",
  "xcom-shop.ru",
  "oldi.ru",
  "holodilnik.ru",
  "notik.ru",
  "nix.ru",
  "onlinetrade.ru",
  "megamarket.ru",
  "super01.ru",
  "kcentr.ru",
  "galaxystore.ru",
];
const RUNET_SEARCH_TEMPLATES = [
  {
    host: "sima-land.ru",
    buildUrl: (query) => `https://www.sima-land.ru/search/?q=${encodeURIComponent(query)}`,
  },
  {
    host: "xcom-shop.ru",
    buildUrl: (query) => `https://www.xcom-shop.ru/search/?text=${encodeURIComponent(query)}`,
  },
  {
    host: "oldi.ru",
    buildUrl: (query) => `https://www.oldi.ru/search/?query=${encodeURIComponent(query)}`,
  },
  {
    host: "re-store.ru",
    buildUrl: (query) => `https://re-store.ru/search/?q=${encodeURIComponent(query)}`,
  },
  {
    host: "lamoda.ru",
    buildUrl: (query) => `https://www.lamoda.ru/catalogsearch/result/?q=${encodeURIComponent(query)}`,
  },
  {
    host: "dns-shop.ru",
    buildUrl: (query) => `https://www.dns-shop.ru/search/?q=${encodeURIComponent(query)}`,
  },
  {
    host: "citilink.ru",
    buildUrl: (query) => `https://www.citilink.ru/search/?text=${encodeURIComponent(query)}`,
  },
  {
    host: "onlinetrade.ru",
    buildUrl: (query) => `https://www.onlinetrade.ru/sitesearch.html?query=${encodeURIComponent(query)}`,
  },
  {
    host: "komus.ru",
    buildUrl: (query) => `https://www.komus.ru/search?text=${encodeURIComponent(query)}`,
  },
  {
    host: "vseinstrumenti.ru",
    buildUrl: (query) => `https://www.vseinstrumenti.ru/search/?what=${encodeURIComponent(query)}`,
  },
  {
    host: "mvideo.ru",
    buildUrl: (query) => `https://www.mvideo.ru/product-list-page?q=${encodeURIComponent(query)}`,
  },
  {
    host: "eldorado.ru",
    buildUrl: (query) => `https://www.eldorado.ru/search/catalog.php?q=${encodeURIComponent(query)}`,
  },
  {
    host: "holodilnik.ru",
    buildUrl: (query) => `https://www.holodilnik.ru/search/?search_string=${encodeURIComponent(query)}`,
  },
  {
    host: "detmir.ru",
    buildUrl: (query) => `https://www.detmir.ru/search/?query=${encodeURIComponent(query)}`,
  },
  {
    host: "kcentr.ru",
    buildUrl: (query) => `https://kcentr.ru/search/?q=${encodeURIComponent(query)}`,
  },
];
const GROQ_PRIORITY_SOURCES = new Set(["yandex_market", "ozon", "runet"]);
const MARKETPLACE_ONLY_SOURCES = new Set(DEFAULT_SOURCE_ORDER);
const DISCOVERY_TIMEOUT_MS = 22000;
const SEARCH_MODE_PROFILES = {
  fast: {
    id: "fast",
    queryVariantCount: {
      default: 3,
      yandex_market: 3,
      ozon: 3,
      wildberries: 3,
      runet: 3,
    },
    earlyQueryCount: {
      default: 1,
      yandex_market: 2,
      ozon: 2,
      wildberries: 1,
      runet: 2,
    },
    providerSearchLimit: 36,
    searchResultBuildLimit: 36,
    hydrateLimitMultiplier: 0.8,
    hydrateLimitCap: 6,
    engineResultMultiplier: 4,
    engineResultMin: 30,
    engineResultMax: 56,
  },
  deep: {
    id: "deep",
    queryVariantCount: {
      default: 14,
      yandex_market: 14,
      ozon: 14,
      wildberries: 9,
      runet: 10,
    },
    earlyQueryCount: {
      default: 6,
      yandex_market: 8,
      ozon: 8,
      wildberries: 6,
      runet: 6,
    },
    providerSearchLimit: 96,
    searchResultBuildLimit: 96,
    hydrateLimitMultiplier: 2.1,
    hydrateLimitCap: 18,
    engineResultMultiplier: 7.5,
    engineResultMin: 60,
    engineResultMax: 140,
  },
};

const FAST_DELAY_FACTOR = 0.45;
const COMMON_TITLE_SELECTORS = [
  "meta[property='og:title']",
  "meta[name='twitter:title']",
  "h1",
  "title",
];
const COMMON_IMAGE_SELECTORS = [
  "meta[property='og:image']",
  "meta[property='og:image:url']",
  "meta[name='twitter:image']",
  "meta[itemprop='image']",
  "link[rel='image_src']",
  "img[itemprop='image']",
  "img[data-src]",
  "img[data-original]",
  "img[srcset]",
  "source[srcset]",
  "img[src]",
];
const COMMON_PRICE_SELECTORS = [
  "meta[property='product:price:amount']",
  "meta[itemprop='price']",
  "[itemprop='price']",
  "[data-price]",
  "[data-product-price]",
  "[class*='price']",
  "[class*='Price']",
];
const SEARCH_PROVIDER_CACHE_SECONDS = 60;
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  htmlEntities: true,
});

function createRuntimeContext() {
  return {
    startedAt: Date.now(),
    currentSource: "",
    providerCache: new Map(),
    textCache: new Map(),
    readerCache: new Map(),
    jsonCache: new Map(),
    browserCache: new Map(),
    searchProfile: SEARCH_MODE_PROFILES.fast,
    singleSource: false,
    combinedMode: false,
    aggregateMode: false,
  };
}

function cloneRuntimeWithoutCaches(runtime = null) {
  const fresh = createRuntimeContext();
  fresh.startedAt = runtime?.startedAt || Date.now();
  fresh.currentSource = runtime?.currentSource || "";
  fresh.searchProfile = getSearchProfile(runtime);
  fresh.singleSource = runtime?.singleSource === true;
  if (runtime?.combinedMode) {
    fresh.combinedMode = true;
  }
  if (runtime?.aggregateMode) {
    fresh.aggregateMode = true;
  }
  return fresh;
}

function sourceSearchBudgetMs(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  if (profile.id === "deep") {
    if (source === "ozon") return 18_000;
    if (source === "runet") return 15_000;
    return 15_000;
  }
  if (runtime?.singleSource) {
    if (source === "ozon") return 13_500;
    if (source === "runet") return 10_000;
    if (source === "yandex_market") return 9_000;
    return 8_000;
  }
  if (source === "ozon") return 6_200;
  if (source === "runet") return 5_400;
  if (source === "yandex_market") return 6_000;
  return 5_000;
}

function sourceSearchBudgetExceeded(source, runtime = null, reserveMs = 0) {
  const startedAt = runtime?.startedAt || Date.now();
  return (Date.now() - startedAt) >= Math.max(500, sourceSearchBudgetMs(source, runtime) - reserveMs);
}

function memoizeRuntimePromise(store, key, factory) {
  if (!store) {
    return factory();
  }
  if (!store.has(key)) {
    store.set(key, Promise.resolve().then(factory).catch((error) => {
      store.delete(key);
      throw error;
    }));
  }
  return store.get(key);
}

export async function runSearch(env, request, options = {}) {
  const searchId = options.search_id || crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const query = String(request.query || "").trim();
  const topK = clamp(Number(request.top_k || 36), 1, 72);
  const sourceNames = normalizeSources(request.sources ?? request.source);
  const telegramUserId = request.telegram_user_id ?? null;
  const chatId = options.chat_id ?? request.telegram_chat_id ?? null;
  const timings = {};
  const runtime = options.runtime || createRuntimeContext();
  runtime.searchProfile = resolveSearchProfile(request.search_mode, topK);
  runtime.singleSource = sourceNames.length === 1;
  runtime.combinedMode = sourceNames.length > 1;
  runtime.region = String(request.region || "spb").toLowerCase();
  runtime.regionLabel = String(request.region_label || "");
  // Yandex.Market region ID — выводит цены и доступность для выбранного города
  const candidateMarketId = Number(request.market_region_id);
  runtime.marketRegionId = Number.isFinite(candidateMarketId) && candidateMarketId > 0
    ? candidateMarketId
    : 2; // СПб по умолчанию

  if (!options.precreated) {
    await createSearchJob(env, {
      search_id: searchId,
      telegram_user_id: telegramUserId,
      chat_id: chatId,
      query,
      canonical_query: query,
      status: "running",
      offers_count: 0,
    });
  }

  try {
    const normalizeStarted = Date.now();
    let normalized = normalizeQuery(query);
    timings.normalize = secondsSince(normalizeStarted);

    const enrichStarted = Date.now();
    if (request.use_llm !== false && shouldUseLlmNormalization(query, normalized, runtime)) {
      normalized = await enrichWithGroq(env, normalized);
    }
    timings.enrich = secondsSince(enrichStarted);

    const isMultiSource = sourceNames.length > 1;
    const primaryPriority = isMultiSource
      ? ["wildberries", "ozon", "yandex_market", "runet"]
      : ["ozon", "wildberries", "yandex_market", "runet"];
    const orderedSources = [
      ...primaryPriority.filter((source) => sourceNames.includes(source)),
      ...sourceNames.filter((source) => !primaryPriority.includes(source)),
    ];

    let connectorResults = [];
    if (isMultiSource) {
      const sourceTopK = combinedSourceTopK(sourceNames.length, topK, runtime);
      for (const source of orderedSources) {
        const sourceRuntime = createRuntimeContext();
        sourceRuntime.searchProfile = runtime.searchProfile;
        sourceRuntime.aggregateMode = true;
        connectorResults.push(await runConnector(source, normalized, env, sourceTopK, sourceRuntime));
        await savePartialAggregateProgress({
          env,
          searchId,
          query,
          normalized,
          sourceNames,
          connectorResults,
          timings,
          createdAt,
          telegramUserId,
          chatId,
          topK,
          runtime,
        });
        await sleep(sourceInterDelay(source, runtime));
      }
    } else {
      connectorResults = await runConnectorPass(orderedSources, normalized, env, topK, runtime);
    }

    const allOffers = [];
    const sourceErrors = new Map();
    for (const connectorResult of connectorResults) {
      timings[`source:${connectorResult.source}`] = connectorResult.duration;
      if (connectorResult.error) {
        sourceErrors.set(connectorResult.source, [connectorResult.error]);
      }
      allOffers.push(...connectorResult.offers);
    }

    const rankStarted = Date.now();
    const { offers, summaries } = await rankOffers(normalized, allOffers, topK, env, runtime);
    timings.rank = secondsSince(rankStarted);
    const marketOverview = buildMarketOverview(offers);
    const shouldSuggestAlternatives = sourceNames.length > 1 || runtime.searchProfile.id === "deep";
    const alternativeSuggestions = shouldSuggestAlternatives
      ? await suggestAlternativeSuggestions(env, normalized, offers, marketOverview)
      : [];
    timings.total = Number(
      Object.values(timings)
        .filter((value) => typeof value === "number")
        .reduce((sum, value) => sum + value, 0)
        .toFixed(3),
    );

    const mergedSummaries = mergeSourceErrors(sourceNames, summaries, sourceErrors);
    const errors = [...sourceErrors.values()].flat();
    const status = decideStatus(errors, offers);

    const result = {
      search_id: searchId,
      status,
      original_query: query,
      normalized_query: normalized,
      source_summaries: mergedSummaries,
      offers,
      market_overview: marketOverview,
      alternative_suggestions: alternativeSuggestions,
      errors,
      timings,
      created_at: createdAt,
    };

    await saveSearchResult(env, result, {
      telegram_user_id: telegramUserId,
      chat_id: chatId,
    });

    return result;
  } catch (error) {
    await markSearchFailed(env, searchId, query, String(error?.message || error), {
      telegram_user_id: telegramUserId,
      chat_id: chatId,
      created_at: createdAt,
      timings,
    });
    throw error;
  }
}

async function savePartialAggregateProgress({
  env,
  searchId,
  query,
  normalized,
  sourceNames,
  connectorResults,
  timings,
  createdAt,
  telegramUserId,
  chatId,
  topK,
  runtime,
}) {
  const allOffers = [];
  const sourceErrors = new Map();

  for (const connectorResult of connectorResults) {
    if (!connectorResult?.source) continue;
    timings[`source:${connectorResult.source}`] = connectorResult.duration;
    if (connectorResult.error) {
      sourceErrors.set(connectorResult.source, [connectorResult.error]);
    }
    allOffers.push(...(connectorResult.offers || []));
  }

  if (!allOffers.length && !sourceErrors.size) {
    return;
  }

  const { offers, summaries } = await rankOffers(normalized, allOffers, topK, env, runtime);
  const mergedSummaries = mergeSourceErrors(sourceNames, summaries, sourceErrors);
  const errors = [...sourceErrors.values()].flat();

  await saveSearchResult(env, {
    search_id: searchId,
    status: "running",
    original_query: query,
    normalized_query: normalized,
    source_summaries: mergedSummaries,
    offers,
    market_overview: buildMarketOverview(offers),
    alternative_suggestions: [],
    errors,
    timings: {
      ...timings,
    },
    created_at: createdAt,
  }, {
    telegram_user_id: telegramUserId,
    chat_id: chatId,
  });
}

export async function debugSourceProbe(env, query) {
  const runtime = createRuntimeContext();
  let normalized = normalizeQuery(String(query || "").trim());
  if (String(query || "").trim().length >= 2) {
    normalized = await enrichWithGroq(env, normalized);
  }
  const ozonReaderPreview = await fetchReaderText(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`site:ozon.ru/product ${normalized.canonical_query}`)}&kl=ru-ru`,
    env,
    runtime,
    { cacheSeconds: 300 },
  );
  const ozonDdgReaderRaw = await searchDuckDuckGoReader(`site:ozon.ru/product ${normalized.canonical_query}`, env, runtime);

  const yandexBrave = await searchMarketplaceViaBrave({
    env,
    runtime,
    source: "yandex_market",
    query: `site:market.yandex.ru/p ${normalized.canonical_query}`,
    linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
    domainFilter: (href) => {
      const host = hostOf(href);
      return host.includes("market.yandex.ru") || host.includes("yandex.market");
    },
  });
  const ozonBrave = await searchMarketplaceViaBrave({
    env,
    runtime,
    source: "ozon",
    query: `site:ozon.ru ${normalized.canonical_query}`,
    linkPatterns: ["/product/", "/context/detail/"],
    domainFilter: (href) => hostOf(href).includes("ozon.ru"),
  });
  const ozonDdgHtml = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "ozon",
    query: `site:ozon.ru/product ${normalized.canonical_query}`,
    linkPatterns: ["/product/", "/context/detail/", "/category/", "/brand/"],
    domainFilter: (href) => hostOf(href).includes("ozon.ru"),
    provider: searchDuckDuckGoHtml,
    normalized,
    topK: 8,
  });
  const ozonDdgReader = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "ozon",
    query: `site:ozon.ru/product ${normalized.canonical_query}`,
    linkPatterns: ["/product/", "/context/detail/", "/category/", "/brand/"],
    domainFilter: (href) => hostOf(href).includes("ozon.ru"),
    provider: searchDuckDuckGoReader,
    normalized,
    topK: 8,
  });
  const yandexHtml = await searchMarketplaceHtml({
    env,
    runtime,
    source: "yandex_market",
    url: `https://market.yandex.ru/search?text=${encodeURIComponent(normalized.canonical_query)}`,
    query: normalized.canonical_query,
    linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
    domainFilter: (href) => {
      const host = hostOf(href);
      return host.includes("market.yandex.ru") || host.includes("yandex.market");
    },
    normalized,
    topK: 8,
  }).catch(() => []);
  const yandexDdgLite = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "yandex_market",
    query: `site:market.yandex.ru/card ${normalized.canonical_query}`,
    linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
    domainFilter: (href) => {
      const host = hostOf(href);
      return host.includes("market.yandex.ru") || host.includes("yandex.market");
    },
    provider: searchDuckDuckGoLite,
    normalized,
    topK: 8,
  }).catch(() => []);
  const yandexMailRu = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "yandex_market",
    query: `site:market.yandex.ru/card ${normalized.canonical_query}`,
    linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
    domainFilter: (href) => {
      const host = hostOf(href);
      return host.includes("market.yandex.ru") || host.includes("yandex.market");
    },
    provider: searchMailRu,
    normalized,
    topK: 8,
  }).catch(() => []);
  const ozonDdgLite = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "ozon",
    query: `site:ozon.ru/product ${normalized.canonical_query}`,
    linkPatterns: ["/product/", "/context/detail/"],
    domainFilter: (href) => hostOf(href).includes("ozon.ru"),
    provider: searchDuckDuckGoLite,
    normalized,
    topK: 8,
  }).catch(() => []);
  const ozonMailRu = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "ozon",
    query: `site:ozon.ru/product ${normalized.canonical_query}`,
    linkPatterns: ["/product/", "/context/detail/"],
    domainFilter: (href) => hostOf(href).includes("ozon.ru"),
    provider: searchMailRu,
    normalized,
    topK: 8,
  }).catch(() => []);
  const yandexDdgHtml = await searchMarketplaceViaProviderResults({
    env,
    runtime,
    source: "yandex_market",
    query: `site:market.yandex.ru/card ${normalized.canonical_query}`,
    linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
    domainFilter: (href) => {
      const host = hostOf(href);
      return host.includes("market.yandex.ru") || host.includes("yandex.market");
    },
    provider: searchDuckDuckGoHtml,
    normalized,
    topK: 8,
  }).catch(() => []);
  const wildberriesApi = await fetchJson(
    `https://u-search.wb.ru/exactmatch/ru/common/v18/search?ab_testing=false&appType=1&curr=rub&dest=-1257786&hide_dtype=13&lang=ru&page=1&query=${encodeURIComponent(normalized.canonical_query)}&resultset=catalog&sort=popular&spp=30&suppressSpellcheck=false`,
    env,
    runtime,
    {
      acceptStatuses: [200, 429, 500],
      headers: wildberriesRequestHeaders(normalized.canonical_query),
    },
  ).catch(() => null);
  const wildberriesApiOffers = wildberriesApi ? offersFromWildberriesPayload(wildberriesApi) : [];
  const yandexBrowser = await searchMarketplaceViaBrowserRun({
    env,
    runtime,
    source: "yandex_market",
    query: normalized.canonical_query,
    normalized,
    topK: 8,
  }).catch(() => []);
  const ozonBrowser = await searchMarketplaceViaBrowserRun({
    env,
    runtime,
    source: "ozon",
    query: normalized.canonical_query,
    normalized,
    topK: 8,
  }).catch(() => []);
  const wildberriesFinal = sanitizeOffers("wildberries", await searchWildberries(normalized, env, 16, runtime), normalized);
  const yandexFinal = sanitizeOffers("yandex_market", await searchYandexMarket(normalized, env, 16, runtime), normalized);
  const ozonFinal = sanitizeOffers("ozon", await searchOzon(normalized, env, 16, runtime), normalized);
  const runetFinal = sanitizeOffers("runet", await searchRunet(normalized, env, 16, runtime), normalized);

  return {
    normalized,
    yandex_market: {
      brave_count: yandexBrave.length,
      html_count: yandexHtml.length,
      ddg_html_count: yandexDdgHtml.length,
      ddg_lite_count: yandexDdgLite.length,
      mailru_count: yandexMailRu.length,
      browser_count: yandexBrowser.length,
      brave_titles: yandexBrave.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("yandex_market", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      html_titles: yandexHtml.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("yandex_market", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      ddg_html_titles: yandexDdgHtml.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("yandex_market", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      ddg_lite_titles: yandexDdgLite.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("yandex_market", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      mailru_titles: yandexMailRu.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("yandex_market", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      browser_titles: yandexBrowser.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        image: offer.image_url,
      })),
      final_count: yandexFinal.length,
      final_titles: yandexFinal.slice(0, 5).map((offer) => ({ title: offer.title, url: offer.url, price: offer.current_price })),
    },
    ozon: {
      brave_count: ozonBrave.length,
      brave_titles: ozonBrave.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("ozon", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      ddg_html_count: ozonDdgHtml.length,
      ddg_lite_count: ozonDdgLite.length,
      mailru_count: ozonMailRu.length,
      browser_count: ozonBrowser.length,
      ddg_html_titles: ozonDdgHtml.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("ozon", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      ddg_lite_titles: ozonDdgLite.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("ozon", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      mailru_titles: ozonMailRu.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("ozon", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      ddg_reader_count: ozonDdgReader.length,
      ddg_reader_raw_count: ozonDdgReaderRaw.length,
      ddg_reader_raw_titles: ozonDdgReaderRaw.slice(0, 5),
      ddg_reader_titles: ozonDdgReader.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("ozon", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      ddg_reader_preview: ozonReaderPreview.slice(0, 700),
      browser_titles: ozonBrowser.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        image: offer.image_url,
      })),
      final_count: ozonFinal.length,
      final_titles: ozonFinal.slice(0, 5).map((offer) => ({ title: offer.title, url: offer.url, price: offer.current_price })),
    },
    wildberries: {
      api_count: wildberriesApiOffers.length,
      api_titles: wildberriesApiOffers.slice(0, 5).map((offer) => ({
        title: offer.title,
        url: offer.url,
        price: offer.current_price,
        allowed: isOfferAllowedForSource("wildberries", offer),
        relevant: isOfferRelevantForQuery(normalized, offer),
      })),
      final_count: wildberriesFinal.length,
      final_titles: wildberriesFinal.slice(0, 5).map((offer) => ({ title: offer.title, url: offer.url, price: offer.current_price })),
    },
    runet: {
      final_count: runetFinal.length,
      final_titles: runetFinal.slice(0, 5).map((offer) => ({ title: offer.title, url: offer.url, price: offer.current_price })),
    },
  };
}

function summarizeDebugOffers(offers) {
  const list = Array.isArray(offers) ? offers : [];
  return {
    total: list.length,
    withPrice: list.filter((offer) => typeof offer?.current_price === "number").length,
    withImage: list.filter((offer) => Boolean(offer?.image_url)).length,
    inStock: list.filter((offer) => offer?.in_stock === true).length,
    sample: list.slice(0, 5).map((offer) => ({
      title: offer?.title || null,
      price: offer?.current_price ?? null,
      image: offer?.image_url || null,
      in_stock: offer?.in_stock ?? null,
      url: offer?.url || null,
    })),
  };
}

export async function debugMarketplaceSource(env, source, query, productUrl = "") {
  const runtime = createRuntimeContext();
  runtime.searchProfile = SEARCH_MODE_PROFILES.fast;
  runtime.singleSource = true;
  let normalized = normalizeQuery(String(query || "").trim());
  if (String(query || "").trim().length >= 2) {
    normalized = await enrichWithGroq(env, normalized);
  }
  const canonicalQuery = normalizeText(normalized?.canonical_query || query || "");

  if (source === "ozon") {
    if (productUrl) {
      const parsed = new URL(productUrl);
      const appText = await fetchOzonAppPayloadText(`${parsed.pathname}${parsed.search || ""}`, env);
      const appOffers = dedupeOffers([
        ...extractOzonApiCatalogOffers(appText, productUrl),
        ...extractMarketplaceStructuredPayloadOffers("ozon", appText, productUrl),
        ...extractOzonSearchOffers(appText, productUrl),
      ]);
      const html = await fetchText(productUrl, env, runtime, {
        cacheSeconds: 0,
        acceptStatuses: [200],
        readerFallback: false,
        headers: marketplaceRequestHeaders("ozon", productUrl, canonicalQuery),
      }).catch(() => "");
      const pageOffers = html
        ? await extractProductOffersFromPage(html, productUrl, "ozon", env, normalized, null).catch(() => [])
        : [];
      return {
        source,
        product_url: productUrl,
        app_text_length: appText.length,
        app_offers: summarizeDebugOffers(appOffers),
        html_length: html.length,
        page_offers: summarizeDebugOffers(pageOffers),
      };
    }
    const appText = canonicalQuery
      ? await fetchOzonAppPayloadText(`/search/?from_global=true&deny_category_prediction=true&__rr=1&text=${encodeURIComponent(canonicalQuery)}`, env)
      : "";
    const appPayload = parsePayloadJson(appText || "");
    const appOffers = dedupeOffers([
      ...extractOzonApiCatalogOffers(appText, "https://www.ozon.ru/"),
      ...extractMarketplaceStructuredPayloadOffers("ozon", appText, "https://www.ozon.ru/"),
      ...extractOzonSearchOffers(appText, "https://www.ozon.ru/"),
    ]);
    const browserOffers = canonicalQuery
      ? await searchMarketplaceViaBrowserRun({
        env,
        runtime,
        source: "ozon",
        query: canonicalQuery,
        normalized,
        topK: 12,
      }).catch(() => [])
      : [];
    const braveBrowserSearchOffers = canonicalQuery
      ? await searchMarketplaceViaSearchEngineBrowserRun({
        env,
        runtime,
        source: "ozon",
        query: `site:ozon.ru/product ${canonicalQuery}`,
        engine: "brave",
        normalized,
        topK: 12,
      }).catch(() => [])
      : [];
    const braveRaw = canonicalQuery
      ? await searchBrave(`site:ozon.ru/product ${canonicalQuery}`, env, runtime).catch(() => [])
      : [];
    const ddgHtmlRaw = canonicalQuery
      ? await searchDuckDuckGoHtml(`site:ozon.ru/product ${canonicalQuery}`, env, runtime).catch(() => [])
      : [];
    const bingRaw = canonicalQuery
      ? await searchBing(`site:ozon.ru/product ${canonicalQuery}`, env, runtime).catch(() => [])
      : [];
    const yahooRaw = canonicalQuery
      ? await searchYahoo(`site:ozon.ru/product ${canonicalQuery}`, env, runtime).catch(() => [])
      : [];
    return {
      source,
      query,
      canonical_query: canonicalQuery,
      app_text_length: appText.length,
      app_payload_keys: Object.keys(appPayload || {}).slice(0, 20),
      app_catalog_keys: Object.keys(appPayload?.catalog || {}).slice(0, 20),
      app_search_groups: Object.keys(appPayload?.catalog?.searchResultsV2 || {}).slice(0, 20),
      app_offers: summarizeDebugOffers(appOffers),
      browser_offers: summarizeDebugOffers(browserOffers),
      brave_browser_search_offers: summarizeDebugOffers(braveBrowserSearchOffers),
      brave_raw: braveRaw.slice(0, 5),
      ddg_html_raw: ddgHtmlRaw.slice(0, 5),
      bing_raw: bingRaw.slice(0, 5),
      yahoo_raw: yahooRaw.slice(0, 5),
    };
  }

  if (source === "yandex_market") {
    if (productUrl) {
      const html = await fetchText(productUrl, env, runtime, {
        cacheSeconds: 0,
        acceptStatuses: [200],
        readerFallback: false,
        headers: marketplaceRequestHeaders("yandex_market", productUrl, canonicalQuery),
      }).catch(() => "");
      const pageOffers = html
        ? await extractProductOffersFromPage(html, productUrl, "yandex_market", env, normalized, null).catch(() => [])
        : [];
      return {
        source,
        product_url: productUrl,
        html_length: html.length,
        page_offers: summarizeDebugOffers(pageOffers),
      };
    }
    const htmlOffers = canonicalQuery
      ? await searchMarketplaceHtml({
        env,
        runtime,
        source: "yandex_market",
        url: `https://m.market.yandex.ru/search?text=${encodeURIComponent(canonicalQuery)}&page=1`,
        query: canonicalQuery,
        linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
        domainFilter: (href) => {
          const host = hostOf(href);
          return host.includes("market.yandex.ru") || host.includes("yandex.market");
        },
        normalized,
        topK: 12,
      }).catch(() => [])
      : [];
    const browserOffers = canonicalQuery
      ? await searchMarketplaceViaBrowserRun({
        env,
        runtime,
        source: "yandex_market",
        query: canonicalQuery,
        normalized,
        topK: 12,
      }).catch(() => [])
      : [];
    return {
      source,
      query,
      canonical_query: canonicalQuery,
      html_offers: summarizeDebugOffers(htmlOffers),
      browser_offers: summarizeDebugOffers(browserOffers),
    };
  }

  return { source, query, error: "Unsupported source" };
}

export async function debugRunetSource(env, query) {
  const runtime = createRuntimeContext();
  runtime.searchProfile = SEARCH_MODE_PROFILES.fast;
  runtime.singleSource = true;
  let normalized = normalizeQuery(String(query || "").trim());
  if (String(query || "").trim().length >= 2) {
    normalized = await enrichWithGroq(env, normalized);
  }
  const queries = queryVariants(normalized).slice(0, sourceQueryVariantLimit("runet", runtime)).flatMap((item) => uniqueStrings([
    `${item} купить цена в наличии -site:ozon.ru -site:wildberries.ru -site:market.yandex.ru`,
    `${item} интернет магазин в наличии -site:ozon.ru -site:wildberries.ru -site:market.yandex.ru`,
    `${item} цена доставка купить -site:ozon.ru -site:wildberries.ru -site:market.yandex.ru`,
  ]));

  const ddgReaderRaw = await searchDuckDuckGoReader(queries[0], env, runtime).catch(() => []);
  const ddgHtmlRaw = await searchDuckDuckGoHtml(queries[0], env, runtime).catch(() => []);
  const broadRaw = await searchAcrossProviders(
    env,
    queries,
    (url) => {
      const host = hostOf(url);
      return !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain)) && isRunetHost(host);
    },
    16,
    runtime,
  ).catch(() => []);
  const broadFiltered = broadRaw.filter((item) => isRelevantRunetResult(item, normalized));
  const broadFallback = broadFiltered.map((item) => fallbackOfferFromSearchResult(item, "runet")).filter(Boolean);
  const broadHydrated = await hydrateSearchResults(broadFiltered, "runet", env, 8, normalized, runtime).catch(() => []);
  const broadSanitizedFallback = sanitizeOffers("runet", broadFallback, normalized);
  const broadSanitizedHydrated = sanitizeOffers("runet", broadHydrated, normalized);

  const retailerDebug = [];
  for (const retailer of TRUSTED_RUNET_RETAILERS.slice(0, 4)) {
    const retailerResults = await searchAcrossProviders(
      env,
      queryVariants(normalized).slice(0, 2).map((item) => `${item} site:${retailer}`),
      (url) => {
        const host = hostOf(url);
        return isRunetHost(host) && belongsToSameCommercialSite(retailer, host);
      },
      8,
      runtime,
    ).catch(() => []);
    const filtered = retailerResults.filter((item) => isRelevantRunetResult(item, normalized));
    const hydrated = await hydrateSearchResults(filtered, "runet", env, 6, normalized, runtime).catch(() => []);
    retailerDebug.push({
      retailer,
      raw_count: retailerResults.length,
      filtered_count: filtered.length,
      raw_titles: retailerResults.slice(0, 3).map((item) => ({ title: item.title, href: item.href })),
      hydrated: summarizeDebugOffers(hydrated),
    });
  }

  const finalOffers = await searchRunet(normalized, env, 16, runtime);
  return {
    normalized,
    queries,
    ddg_reader_count: ddgReaderRaw.length,
    ddg_reader_titles: ddgReaderRaw.slice(0, 5).map((item) => ({ title: item.title, href: item.href })),
    ddg_html_count: ddgHtmlRaw.length,
    ddg_html_titles: ddgHtmlRaw.slice(0, 5).map((item) => ({ title: item.title, href: item.href })),
    broad_count: broadRaw.length,
    broad_titles: broadRaw.slice(0, 5).map((item) => ({ title: item.title, href: item.href })),
    broad_filtered_count: broadFiltered.length,
    broad_fallback: summarizeDebugOffers(broadFallback),
    broad_sanitized_fallback: summarizeDebugOffers(broadSanitizedFallback),
    broad_hydrated: summarizeDebugOffers(broadHydrated),
    broad_sanitized_hydrated: summarizeDebugOffers(broadSanitizedHydrated),
    retailer_debug: retailerDebug,
    final: summarizeDebugOffers(finalOffers),
  };
}

async function runConnector(source, normalized, env, topK, runtime = createRuntimeContext()) {
  const startedAt = Date.now();
  const retryDelay = sourceRetryDelay(source, runtime);
  const profile = getSearchProfile(runtime);
  const executionTimeoutMs = sourceExecutionTimeout(source, runtime);
  const hardDeadline = Date.now() + executionTimeoutMs;
  const executeSearch = async (activeRuntime = runtime) => {
    let offers = [];
    if (source === "wildberries") {
      offers = await searchWildberries(normalized, env, topK, activeRuntime);
    } else if (source === "ozon") {
      offers = await searchOzon(normalized, env, topK, activeRuntime);
    } else if (source === "yandex_market") {
      offers = await searchYandexMarket(normalized, env, topK, activeRuntime);
    } else if (source === "runet") {
      offers = await searchRunet(normalized, env, topK, activeRuntime);
    }
    return sanitizeOffers(source, offers, normalized).slice(0, topK * 2);
  };
  const remainingBudget = () => Math.max(0, hardDeadline - Date.now());
  const executeSearchBounded = async (activeRuntime = runtime) => {
    const timeoutMs = remainingBudget();
    if (timeoutMs < 1200) {
      return [];
    }
    try {
      return await withPromiseTimeout(executeSearch(activeRuntime), timeoutMs);
    } catch {
      return [];
    }
  };

  try {
    let offers = await executeSearchBounded(runtime);
    const deepRuntime = {
      ...runtime,
      searchProfile: SEARCH_MODE_PROFILES.deep,
    };
    const allowAutoDeepEscalation = !(runtime?.singleSource && profile.id === "fast");

    if (
      profile.id === "fast"
      && allowAutoDeepEscalation
      && shouldEscalateConnectorSearch(source, offers, runtime, topK)
    ) {
      if (remainingBudget() > 1800) {
        await sleep(Math.min(retryDelay, Math.max(350, remainingBudget() - 900)));
      }
      const deepOffers = await executeSearchBounded(deepRuntime);
      if (deepOffers.length > offers.length) {
        offers = deepOffers;
      }
    }

    if (!offers.length && remainingBudget() > 1800) {
      await sleep(Math.min(retryDelay, Math.max(350, remainingBudget() - 900)));
      const retryRuntime = profile.id === "fast" && allowAutoDeepEscalation ? deepRuntime : runtime;
      const retriedOffers = await executeSearchBounded(retryRuntime);
      if (retriedOffers.length > offers.length) {
        offers = retriedOffers;
      }
    }

    if (profile.id === "deep" && offers.length < minimumConnectorOffers(source, runtime, topK) && remainingBudget() > 1400) {
      await sleep(Math.min(Math.max(350, Math.floor(retryDelay / 2)), Math.max(250, remainingBudget() - 700)));
      const retriedOffers = await executeSearchBounded(runtime);
      if (retriedOffers.length > offers.length) {
        offers = retriedOffers;
      }
    }

    if (offers.length < minimumConnectorOffers(source, runtime, topK)) {
      const cachedOffers = await getCachedSourceOffers(env, {
        canonicalQuery: normalized?.canonical_query || normalized?.display_query || normalized?.original_query || "",
        source,
        limit: topK * 2,
        maxAgeHours: 72,
      });
      const mergedCached = sanitizeOffers(source, [...offers, ...cachedOffers], normalized).slice(0, topK * 2);
      if (mergedCached.length > offers.length) {
        offers = mergedCached;
      }
    }

    return {
      source,
      offers,
      error: null,
      duration: secondsSince(startedAt),
    };
  } catch (error) {
    try {
      await sleep(retryDelay);
      const offers = await executeSearch();
      if (offers.length) {
        return {
          source,
          offers,
          error: null,
          duration: secondsSince(startedAt),
        };
      }
    } catch {
      // ignore retry error and return original humanized error below
    }
    return {
      source,
      offers: [],
      error: humanizeConnectorError(source, error),
      duration: secondsSince(startedAt),
    };
  }
}

async function runConnectorPass(sources, normalized, env, topK, runtime = createRuntimeContext()) {
  const connectorResults = [];
  for (const source of sources) {
    connectorResults.push(await runConnector(source, normalized, env, topK, runtime));
    await sleep(sourceInterDelay(source, runtime));
  }
  return connectorResults;
}

function sourceInterDelay(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  const baseDelay = SOURCE_INTER_DELAYS[source] || INTER_SOURCE_COOLDOWN_MS;
  if (profile.id !== "fast") {
    return baseDelay;
  }
  return Math.max(450, Math.round(baseDelay * FAST_DELAY_FACTOR));
}

function sourceRetryDelay(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  const baseDelay = SOURCE_RETRY_DELAYS[source] || CONNECTOR_RETRY_COOLDOWN_MS;
  if (profile.id !== "fast") {
    return baseDelay;
  }
  return Math.max(700, Math.round(baseDelay * 0.55));
}

function sourceExecutionTimeout(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  const aggregateMode = runtime?.aggregateMode === true;
  if (profile.id === "deep") {
    return {
      wildberries: 30_000,
      ozon: 32_000,
      yandex_market: 32_000,
      runet: 24_000,
    }[source] || 30_000;
  }
  if (aggregateMode) {
    return {
      wildberries: 9_000,
      ozon: 12_000,
      yandex_market: 12_000,
      runet: 12_000,
    }[source] || 9_500;
  }
  return {
    wildberries: 12_000,
    ozon: 15_000,
    yandex_market: 15_000,
    runet: 16_000,
  }[source] || 14_000;
}

async function withPromiseTimeout(promise, timeoutMs) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveSearchProfile(searchMode, topK = 0) {
  const normalizedMode = String(searchMode || "").toLowerCase();
  if (normalizedMode === "deep" || normalizedMode === "long") {
    return SEARCH_MODE_PROFILES.deep;
  }
  if (normalizedMode === "fast") {
    return SEARCH_MODE_PROFILES.fast;
  }
  return topK >= 14 ? SEARCH_MODE_PROFILES.deep : SEARCH_MODE_PROFILES.fast;
}

function getSearchProfile(runtime = null) {
  return runtime?.searchProfile || SEARCH_MODE_PROFILES.fast;
}

function shouldUseLlmNormalization(query, normalized, runtime = null) {
  const profile = getSearchProfile(runtime);
  if (profile.id === "deep") {
    return true;
  }

  const rawQuery = String(query || normalized?.original_query || "").trim();
  const lower = rawQuery.toLowerCase();
  const tokens = tokenize(lower);
  const intent = normalized?.expected_attributes?.intent || {};
  const hasLatinOnly = tokens.length > 0 && tokens.every((token) => /^[a-z0-9\-+./]+$/i.test(String(token)));
  const hasNaturalLanguageIntent = (
    Boolean(intent.cheaper)
    || Boolean(intent.alternative)
    || Boolean(intent.image_search)
    || Boolean(intent.delivery_focus)
    || Boolean(intent.stock_focus)
    || /(?:дешевле|подешевле|аналог|альтернатив|вместо|похож|по фото|по картинке|доставк|в наличии|есть ли|не дороже|до\s+\d)/iu.test(lower)
  );

  if (hasNaturalLanguageIntent) {
    return true;
  }
  if (hasLatinOnly) {
    return true;
  }
  if (tokens.length >= 5) {
    return true;
  }
  if (String(normalized?.layout_fixed_query || "").trim() !== rawQuery) {
    return true;
  }
  if (String(normalized?.transliterated_query || "").trim() !== rawQuery) {
    return true;
  }
  return false;
}

function discoveryTimeoutMs(runtime = null) {
  const profile = getSearchProfile(runtime);
  return profile.id === "deep" ? 26_000 : 5500;
}

function discoveryQueryLimit(source = "", runtime = null) {
  const profile = getSearchProfile(runtime);
  if (profile.id === "deep") {
    if (source === "ozon" || source === "yandex_market") {
      return 9;
    }
    if (source === "wildberries") {
      return 6;
    }
    return 5;
  }
  if (source === "ozon" || source === "yandex_market") {
    return 6;
  }
  if (source === "wildberries") {
    return 3;
  }
  return 2;
}

function minimumConnectorOffers(source, runtime = null, topK = 0) {
  const profile = getSearchProfile(runtime);
  const marketTarget = profile.id === "deep" ? 18 : 10;
  const runetTarget = profile.id === "deep" ? 6 : 2;
  return Math.min(topK || marketTarget, source === "runet" ? runetTarget : marketTarget);
}

function shouldEscalateConnectorSearch(source, offers, runtime = null, topK = 0) {
  const profile = getSearchProfile(runtime);
  if (profile.id !== "fast") {
    return false;
  }
  const weakMarketplaceSet = ["ozon", "yandex_market"].includes(source) && (
    (offers?.length || 0) < Math.max(6, Math.min(topK || 0, 8))
    || !hasImageCoverage(offers || [], source === "ozon" ? 2 : 1)
    || (offers || []).filter((offer) => typeof offer?.current_price === "number").length < 2
  );
  if (runtime?.singleSource) {
    return weakMarketplaceSet;
  }
  if (source === "runet") {
    return false;
  }
  return weakMarketplaceSet || (offers?.length || 0) < minimumConnectorOffers(source, runtime, topK);
}

function sourceQueryVariantLimit(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  return profile.queryVariantCount[source] || profile.queryVariantCount.default || 4;
}

function sourceEarlyQueryLimit(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  return profile.earlyQueryCount[source] || profile.earlyQueryCount.default || 2;
}

function sourceProviderQueryLimit(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  if (profile.id === "deep") {
    if (source === "ozon" || source === "yandex_market") {
      return 5;
    }
    return 4;
  }
  if (source === "ozon") {
    return 4;
  }
  if (source === "yandex_market") {
    return 3;
  }
  return 2;
}

function providerSearchResultLimit(topK, runtime = null) {
  const profile = getSearchProfile(runtime);
  const hardCap = profile.id === "deep" ? 80 : 42;
  return Math.min(Math.max(topK * 2, profile.providerSearchLimit || 16), hardCap);
}

function combinedSourceTopK(sourceCount, topK, runtime = null) {
  const profile = getSearchProfile(runtime);
  if (!sourceCount || sourceCount <= 1) {
    return topK;
  }
  const base = Math.ceil(topK / sourceCount) + (profile.id === "deep" ? 7 : 4);
  const cap = profile.id === "deep" ? 20 : 12;
  return clamp(base, 6, cap);
}

function marketplaceSearchPageCount(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  if (source === "wildberries") {
    return profile.id === "deep" ? 6 : 2;
  }
  if (source === "yandex_market") {
    return profile.id === "deep" ? 6 : 3;
  }
  if (source === "ozon") {
    return profile.id === "deep" ? 5 : 2;
  }
  return 1;
}

function marketplaceDiscoveryProviders(source, runtime = null) {
  const profile = getSearchProfile(runtime);
  const isFast = profile.id === "fast";
  if (source === "yandex_market") {
    return isFast
      ? [searchBing, searchYahoo, searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave]
      : [searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave, searchBing, searchMailRu, searchYahoo, searchDuckDuckGoReader];
  }
  if (source === "ozon") {
    return isFast
      ? [searchBing, searchYahoo, searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave]
      : [searchBing, searchYahoo, searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave, searchMailRu, searchDuckDuckGoReader];
  }
  if (source === "wildberries") {
    return isFast
      ? [searchDuckDuckGoLite, searchDuckDuckGoHtml]
      : [searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave, searchMailRu, searchYahoo];
  }
  return [searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave];
}

function sourceListingPathPatterns(source) {
  if (source === "ozon") {
    return ["/search/", "/category/", "/brand/"];
  }
  if (source === "yandex_market") {
    return ["/search", "/catalog--", "/list/"];
  }
  if (source === "wildberries") {
    return ["/catalog/0/search.aspx", "/brands/"];
  }
  return [];
}

function sourceDiscoveryPathPatterns(source) {
  return [...new Set([...(SOURCE_RULES[source]?.paths || []), ...sourceListingPathPatterns(source)])];
}

function buildMarketplaceSourceMatcher(source) {
  const rule = SOURCE_RULES[source];
  const allowedPatterns = sourceDiscoveryPathPatterns(source);
  return (url) => {
    const host = hostOf(url);
    const path = pathnameOf(url);
    const hostOk = rule?.hosts?.length
      ? rule.hosts.some((item) => host.includes(item))
      : isRunetHost(host);
    return hostOk && allowedPatterns.some((pattern) => path.includes(pattern));
  };
}

function searchResultBuildLimit(topK, runtime = null) {
  const profile = getSearchProfile(runtime);
  return Math.min(Math.max(topK * 2, 8), profile.searchResultBuildLimit || 16);
}

function hydratedOfferLimit(topK, runtime = null) {
  const profile = getSearchProfile(runtime);
  return Math.min(
    Math.max(Math.ceil(topK * (profile.hydrateLimitMultiplier || 1)), 6),
    profile.hydrateLimitCap || 8,
  );
}

function sourceHydratedOfferLimit(source, topK, runtime = null) {
  const base = hydratedOfferLimit(topK, runtime);
  const profile = getSearchProfile(runtime);
  if (runtime?.singleSource && profile.id === "fast") {
    if (source === "ozon") {
      return Math.min(base, 3);
    }
    if (source === "yandex_market") {
      return Math.min(base, 4);
    }
  }
  if (profile.id !== "fast") {
    return base;
  }
  if (source === "ozon") {
    return Math.min(base, 10);
  }
  if (source === "yandex_market") {
    return Math.min(base, 8);
  }
  return base;
}

function engineSearchLimit(topK, runtime = null) {
  const profile = getSearchProfile(runtime);
  return Math.min(
    Math.max(topK * (profile.engineResultMultiplier || 2), profile.engineResultMin || 18),
    profile.engineResultMax || 30,
  );
}

function imageEnrichmentLimit(topK, runtime = null) {
  const profile = getSearchProfile(runtime);
  if (runtime?.singleSource && profile.id === "fast") {
    return Math.min(Math.max(Math.ceil(topK * 0.45), 4), 6);
  }
  return Math.min(
    Math.max(topK + (profile.id === "deep" ? 8 : 4), 8),
    profile.id === "deep" ? 18 : 12,
  );
}

async function searchWildberries(normalized, env, topK, runtime = createRuntimeContext()) {
  let bestOffers = [];
  const directQueries = queryVariants(normalized).slice(0, sourceQueryVariantLimit("wildberries", runtime));
  const earlyQueries = directQueries.slice(0, sourceEarlyQueryLimit("wildberries", runtime));
  const urls = [
    "https://u-search.wb.ru/exactmatch/ru/common/v18/search",
    "https://u-search.wb.ru/exactmatch/ru/common/v5/search",
    "https://search.wb.ru/exactmatch/ru/common/v5/search",
    "https://search.wb.ru/exactmatch/ru/common/v4/search",
  ];

  for (const query of directQueries) {
    for (let page = 1; page <= marketplaceSearchPageCount("wildberries", runtime); page += 1) {
      for (const baseUrl of urls) {
        const url = `${baseUrl}?ab_testing=false&appType=1&curr=rub&dest=-1257786&hide_dtype=13&lang=ru`
          + `&page=${page}&query=${encodeURIComponent(query)}&resultset=catalog&sort=popular&spp=30&suppressSpellcheck=false`;
        try {
          const response = await fetchJson(url, env, runtime, {
            acceptStatuses: [200, 429, 500],
            headers: wildberriesRequestHeaders(query),
          });
          const offers = finalizeStrategyOffers("wildberries", offersFromWildberriesPayload(response), normalized, topK);
          bestOffers = pickBetterOfferSet(bestOffers, offers);
          if (hasEnoughOffers(bestOffers, topK)) {
            return bestOffers.slice(0, topK * 2);
          }
        } catch {
          continue;
        }
      }
    }
  }

  for (const query of discoveryQueries) {
    const rawReaderResults = await searchDuckDuckGoReader(`site:wildberries.ru/catalog ${query}`, env, runtime).catch(() => []);
    if (rawReaderResults.length) {
      const rawReaderOffers = finalizeStrategyOffers(
        "wildberries",
        await safelyBuildSearchResultOffers({
          env,
          runtime,
          source: "wildberries",
          normalized,
          searchResults: rawReaderResults
            .filter((item) => hostOf(item.href).includes("wildberries.ru"))
            .filter((item) => pathnameOf(item.href).includes("/detail.aspx")),
          topK,
        }),
        normalized,
        topK,
      );
      bestOffers = pickBetterOfferSet(bestOffers, rawReaderOffers);
      if (hasEnoughOffers(bestOffers, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }

    const ddgOffers = await searchMarketplaceViaProviderResults({
      env,
      runtime,
      source: "wildberries",
      query: `site:wildberries.ru/catalog ${query}`,
      linkPatterns: ["/detail.aspx"],
      domainFilter: (href) => hostOf(href).includes("wildberries.ru"),
      provider: searchDuckDuckGoHtml,
      normalized,
      topK,
    });
    const offers = finalizeStrategyOffers("wildberries", ddgOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, offers);
    if (hasEnoughOffers(bestOffers, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  for (const query of earlyQueries) {
    const browserOffers = await searchMarketplaceViaBrowserRun({
      env,
      runtime,
      source: "wildberries",
      query,
      normalized,
      topK,
    });
    const offers = finalizeStrategyOffers("wildberries", browserOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, offers);
    if (hasEnoughOffers(bestOffers, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  if (getSearchProfile(runtime).id === "fast") {
    if (hasEnoughOffers(bestOffers, topK) || bestOffers.length >= 8) {
      return bestOffers.slice(0, topK * 2);
    }
    const engineOffers = await searchSourceViaEngines({
      env,
      runtime,
      normalized,
      source: "wildberries",
      queries: directQueries.flatMap((query) => [
        `site:wildberries.ru/catalog "${query}"`,
        `site:wildberries.ru/catalog ${query}`,
        `site:wildberries.ru/catalog ${query} цена`,
      ]),
      domainMatcher: (url) => hostOf(url).includes("wildberries.ru") && pathnameOf(url).includes("/detail.aspx"),
      topK,
      maxSearchResults: engineSearchLimit(topK, runtime),
    });
    return pickBetterOfferSet(bestOffers, finalizeStrategyOffers("wildberries", engineOffers, normalized, topK)).slice(0, topK * 2);
  }

  for (const query of directQueries.slice(0, Math.max(earlyQueries.length, 3))) {
    for (const provider of marketplaceDiscoveryProviders("wildberries", runtime)) {
      for (const discoveryQuery of [
        `site:wildberries.ru/catalog "${query}"`,
        `site:wildberries.ru/catalog ${query}`,
        `site:wildberries.ru ${query}`,
      ].slice(0, discoveryQueryLimit("wildberries", runtime) + (getSearchProfile(runtime).id === "deep" ? 1 : 0))) {
        const providerOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime,
          source: "wildberries",
          query: discoveryQuery,
          linkPatterns: ["/detail.aspx"],
          domainFilter: (href) => hostOf(href).includes("wildberries.ru"),
          provider,
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("wildberries", providerOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasEnoughOffers(bestOffers, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  for (const query of directQueries) {
    const htmlOffers = await searchMarketplaceHtml({
      env,
      runtime,
      source: "wildberries",
      url: `https://www.wildberries.ru/catalog/0/search.aspx?search=${encodeURIComponent(query)}`,
      query,
      linkPatterns: ["/detail.aspx"],
      domainFilter: (href) => hostOf(href).includes("wildberries.ru"),
      normalized,
      topK,
    });
    const offers = finalizeStrategyOffers("wildberries", htmlOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, offers);
    if (hasEnoughOffers(bestOffers, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  const engineOffers = await searchSourceViaEngines({
    env,
    runtime,
    normalized,
    source: "wildberries",
    queries: queryVariants(normalized).flatMap((query) => [
      `site:wildberries.ru/catalog "${query}"`,
      `site:wildberries.ru/catalog ${query}`,
      `site:wildberries.ru/catalog ${query} цена`,
    ]),
    domainMatcher: (url) => hostOf(url).includes("wildberries.ru") && pathnameOf(url).includes("/detail.aspx"),
    topK,
    maxSearchResults: engineSearchLimit(topK, runtime),
  });
  return pickBetterOfferSet(bestOffers, finalizeStrategyOffers("wildberries", engineOffers, normalized, topK)).slice(0, topK * 2);
}

async function searchOzonFast(normalized, env, topK, runtime = createRuntimeContext()) {
  runtime.currentSource = "ozon";
  let bestOffers = [];
  const primaryQueries = queryVariants(normalized).slice(0, sourceQueryVariantLimit("ozon", runtime));
  const earlyQueries = primaryQueries.slice(0, Math.max(1, sourceEarlyQueryLimit("ozon", runtime)));
  const canonicalQuery = normalizeText(normalized?.canonical_query || primaryQueries[0] || "");
  const categoryAliases = deriveCategoryQueryAliases(normalized).slice(0, 2);
  const discoveryQueries = uniqueStrings([...earlyQueries, ...categoryAliases]);
  const searchProfile = getSearchProfile(runtime);
  const singleSourceFast = runtime?.singleSource && searchProfile.id === "fast";
  const broadCatalogQuery = looksBroadCatalogQuery(normalized);
  const appQueries = uniqueStrings([
    normalized?.original_query || "",
    normalized?.display_query || "",
    canonicalQuery,
    ...discoveryQueries,
  ]).slice(0, singleSourceFast ? 2 : searchProfile.id === "fast" ? 3 : 5);
  const providerQueryTemplates = (query) => [
    `site:ozon.ru/product "${query}"`,
    `site:ozon.ru/product ${query}`,
    `site:ozon.ru/product ${query} цена`,
    `site:ozon.ru/product ${query} купить`,
    `site:ozon.ru ${query}`,
    `site:ozon.ru ${query} цена`,
    `site:ozon.ru/search ${query}`,
    `Ozon ${query}`,
    `Ozon ${query} купить`,
    `Ozon ${query} в наличии`,
    `озон ${query}`,
  ];
  const providerQueryCap = singleSourceFast
    ? 4
    : sourceProviderQueryLimit("ozon", runtime) * 4;
  const providerQueries = uniqueStrings([
    ...discoveryQueries.flatMap((query) => providerQueryTemplates(query)),
    ...(!discoveryQueries.includes(canonicalQuery) && canonicalQuery ? providerQueryTemplates(canonicalQuery) : []),
  ]).slice(0, providerQueryCap);
  const maybeReturnBudgeted = async (minimum = 3) => {
    if (bestOffers.length >= minimum && sourceSearchBudgetExceeded("ozon", runtime, runtime?.singleSource ? 1_800 : 900)) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }
    return null;
  };
  const hasUsefulOzonCoverage = (offers, countTarget = Math.max(5, Math.min(topK, 8))) => (
    offers.length >= countTarget
    && offers.filter((offer) => typeof offer?.current_price === "number").length >= Math.max(2, Math.min(4, Math.ceil(countTarget * 0.3)))
    && hasImageCoverage(offers, Math.max(3, Math.min(5, Math.ceil(countTarget * 0.45))))
  );

  if (singleSourceFast) {
    const singleSourceSearchResults = [];
    const browserDiscoveryQueries = uniqueStrings([
      canonicalQuery ? `site:ozon.ru/product ${canonicalQuery}` : "",
      canonicalQuery ? `Ozon ${canonicalQuery}` : "",
      canonicalQuery ? `озон ${canonicalQuery}` : "",
      discoveryQueries[0] ? `site:ozon.ru/product ${discoveryQueries[0]}` : "",
      discoveryQueries[0] ? `Ozon ${discoveryQueries[0]}` : "",
      discoveryQueries[1] ? `site:ozon.ru/product ${discoveryQueries[1]}` : "",
    ]);
    const leanQueries = uniqueStrings([
      canonicalQuery ? `site:ozon.ru/product "${canonicalQuery}"` : "",
      canonicalQuery ? `site:ozon.ru/product ${canonicalQuery}` : "",
      canonicalQuery ? `site:ozon.ru ${canonicalQuery}` : "",
      ...discoveryQueries.flatMap((query) => [
        `site:ozon.ru/product "${query}"`,
        `site:ozon.ru/product ${query}`,
        `site:ozon.ru ${query}`,
      ]),
      canonicalQuery ? `озон ${canonicalQuery}` : "",
      canonicalQuery ? `Ozon ${canonicalQuery}` : "",
    ]).slice(0, broadCatalogQuery ? 3 : 2);

    const readerGroqOffers = await searchMarketplaceViaDuckDuckGoReaderGroq({
      env,
      runtime,
      source: "ozon",
      queries: leanQueries,
      normalized,
      topK: Math.min(topK, 6),
      maxQueries: 1,
    }).catch(() => []);
    bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", readerGroqOffers, normalized, topK));
    if (
      bestOffers.length >= Math.max(4, Math.min(topK, 6))
      && bestOffers.filter((offer) => typeof offer?.current_price === "number" || Boolean(offer?.image_url)).length >= 2
    ) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }

    for (const provider of [searchYahoo, searchDuckDuckGoHtml, searchDuckDuckGoLite, searchBing, searchBrave]) {
      for (const providerQuery of leanQueries) {
        if (!providerQuery) {
          continue;
        }
        const rawProviderResults = await provider(providerQuery, env, runtime).catch(() => []);
        const filteredProviderResults = rawProviderResults
          .filter((item) => {
            const host = hostOf(item.href);
            const path = pathnameOf(item.href);
            return host.includes("ozon.ru") && (/\/product\/|\/context\/detail\//iu.test(path));
          })
          .slice(0, 10);
        if (filteredProviderResults.length) {
          singleSourceSearchResults.push(...filteredProviderResults);
        }
        const providerOffers = filteredProviderResults
          .map((item) => fallbackOfferFromSearchResult(item, "ozon"))
          .filter(Boolean);
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", providerOffers, normalized, topK));
        if (
          bestOffers.length >= Math.max(5, Math.min(topK, 8))
          && bestOffers.filter((offer) => typeof offer?.current_price === "number" || Boolean(offer?.image_url)).length >= 3
        ) {
          return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
        }
      }
    }

    if (!hasUsefulOzonCoverage(bestOffers, Math.max(6, Math.min(topK, 8)))) {
      const hydratedProviderOffers = await safelyBuildSearchResultOffers({
        env,
        runtime,
        source: "ozon",
        normalized,
        searchResults: dedupeSearchResults(singleSourceSearchResults).slice(0, 6),
        topK: Math.min(topK, 8),
      }).catch(() => []);
      if (hydratedProviderOffers.length) {
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", hydratedProviderOffers, normalized, topK));
      }
    }

    if (runtime?.singleSource && hasLeanFastOzonSet(bestOffers, topK)) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }

    if (
      broadCatalogQuery
      && bestOffers.length >= Math.max(4, Math.min(topK, 6))
      && bestOffers.filter((offer) => typeof offer?.current_price === "number" || Boolean(offer?.image_url)).length >= 2
    ) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }

    if (
      runtime?.singleSource
      && hasLeanFastOzonSet(bestOffers, topK)
      && sourceSearchBudgetExceeded("ozon", runtime, 900)
    ) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }

    if (!hasUsefulOzonCoverage(bestOffers, Math.max(6, Math.min(topK, 8)))) {
      const browserOffers = await searchMarketplaceViaBrowserRun({
        env,
        runtime,
        source: "ozon",
        query: canonicalQuery || earlyQueries[0] || normalized?.display_query || normalized?.original_query || "",
        normalized,
        topK: Math.min(topK, 8),
      }).catch(() => []);
      if (browserOffers.length) {
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", browserOffers, normalized, topK));
      }
    }

    if (
      !hasUsefulOzonCoverage(bestOffers, Math.max(6, Math.min(topK, 8)))
      && (broadCatalogQuery || bestOffers.length < Math.max(6, Math.min(topK, 8)))
    ) {
      for (const browserQuery of browserDiscoveryQueries.slice(0, 3)) {
        const braveBrowserOffers = await searchMarketplaceViaSearchEngineBrowserRun({
          env,
          runtime,
          source: "ozon",
          query: browserQuery,
          engine: "brave",
          normalized,
          topK: Math.min(topK, 8),
        }).catch(() => []);
        if (braveBrowserOffers.length) {
          bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", braveBrowserOffers, normalized, topK));
        }
        if (hasUsefulOzonCoverage(bestOffers, Math.max(6, Math.min(topK, 8)))) {
          break;
        }
        const bingBrowserOffers = await searchMarketplaceViaSearchEngineBrowserRun({
          env,
          runtime,
          source: "ozon",
          query: browserQuery,
          engine: "bing",
          normalized,
          topK: Math.min(topK, 8),
        }).catch(() => []);
        if (bingBrowserOffers.length) {
          bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", bingBrowserOffers, normalized, topK));
        }
        if (hasUsefulOzonCoverage(bestOffers, Math.max(6, Math.min(topK, 8)))) {
          break;
        }
      }
    }

    if (
      hasUsableOfferSet("ozon", bestOffers, runtime, topK)
      || hasLeanFastOzonSet(bestOffers, topK)
      || sourceSearchBudgetExceeded("ozon", runtime, 1_400)
    ) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }
  }

  for (const appQuery of appQueries) {
    const budgeted = await maybeReturnBudgeted();
    if (budgeted) return budgeted;
    const appText = await fetchOzonAppPayloadText(
      `/search/?from_global=true&deny_category_prediction=true&__rr=1&text=${encodeURIComponent(appQuery)}`,
      env,
    ).catch(() => "");
    if (!appText) {
      continue;
    }
    const appOffers = dedupeOffers([
      ...extractOzonApiCatalogOffers(appText, "https://www.ozon.ru/"),
      ...extractMarketplaceStructuredPayloadOffers("ozon", appText, "https://www.ozon.ru/"),
      ...extractOzonSearchOffers(appText, "https://www.ozon.ru/"),
    ]);
    bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", appOffers, normalized, topK));
    if (
      hasFastMarketplaceSet("ozon", bestOffers, runtime, topK)
      && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
    ) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }
  }

  for (const query of earlyQueries) {
    const budgeted = await maybeReturnBudgeted();
    if (budgeted) return budgeted;
    const htmlOffers = await searchMarketplaceHtml({
      env,
      runtime,
      source: "ozon",
      url: `https://www.ozon.ru/search/?from_global=true&deny_category_prediction=true&__rr=1&text=${encodeURIComponent(query)}`,
      query,
      linkPatterns: ["/product/", "/context/detail/"],
      domainFilter: (href) => hostOf(href).includes("ozon.ru"),
      normalized,
      topK,
    });
    bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", htmlOffers, normalized, topK));
    if (hasFastMarketplaceSet("ozon", bestOffers, runtime, topK) && hasImageCoverage(bestOffers, 2)) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }
  }

  const primaryStructuredQueries = uniqueStrings([
    canonicalQuery ? `site:ozon.ru/product "${canonicalQuery}"` : "",
    canonicalQuery ? `site:ozon.ru/product ${canonicalQuery}` : "",
    ...discoveryQueries.flatMap((query) => [
      `site:ozon.ru/product "${query}"`,
      `site:ozon.ru/product ${query}`,
    ]),
  ]).slice(0, 4);
  for (const provider of [searchBrave, searchBing]) {
    for (const providerQuery of primaryStructuredQueries) {
      const budgeted = await maybeReturnBudgeted(Math.max(2, Math.min(topK, 4)));
      if (budgeted) return budgeted;
      const providerOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime,
        source: "ozon",
        query: providerQuery,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        provider,
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", providerOffers, normalized, topK));
      if (
        hasFastMarketplaceSet("ozon", bestOffers, runtime, topK)
        && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
      ) {
        return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  const initialProviders = searchProfile.id === "fast"
    ? (runtime?.singleSource
      ? [searchYahoo, searchDuckDuckGoHtml, searchDuckDuckGoLite, searchBing, searchBrave]
      : [searchYahoo, searchBrave, searchBing, searchDuckDuckGoHtml, searchDuckDuckGoLite, searchMailRu, searchDuckDuckGoReader])
    : [searchBrave, searchMailRu, searchDuckDuckGoHtml, searchDuckDuckGoLite, searchDuckDuckGoReader];
  for (const provider of initialProviders) {
    for (const providerQuery of providerQueries) {
      const budgeted = await maybeReturnBudgeted();
      if (budgeted) return budgeted;
      const providerOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime,
        source: "ozon",
        query: providerQuery,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        provider,
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", providerOffers, normalized, topK));
      if (
        hasFastMarketplaceSet("ozon", bestOffers, runtime, topK)
        && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
      ) {
        return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  if (
    !runtime?.combinedMode
    && (
      bestOffers.length < Math.max(6, Math.min(topK, 8))
      || !hasImageCoverage(bestOffers, 2)
      || bestOffers.filter((offer) => typeof offer?.current_price === "number").length < 2
    )
  ) {
      const braveBrowserOffers = await searchMarketplaceViaSearchEngineBrowserRun({
        env,
        runtime,
        source: "ozon",
        query: `site:ozon.ru/product ${canonicalQuery || discoveryQueries[0] || normalized?.display_query || normalized?.original_query || ""}`,
        engine: "brave",
        normalized,
        topK,
    }).catch(() => []);
    if (braveBrowserOffers.length) {
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", braveBrowserOffers, normalized, topK));
      if (
        hasFastMarketplaceSet("ozon", bestOffers, runtime, topK)
        && hasImageCoverage(bestOffers, 2)
      ) {
        return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  if (sourceSearchBudgetExceeded("ozon", runtime, 1400)) {
    return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
  }
  const engineOffers = await searchSourceViaEngines({
    env,
    runtime,
    normalized,
    source: "ozon",
    queries: providerQueries,
    domainMatcher: (url) => {
      const host = hostOf(url);
      const path = pathnameOf(url);
      return host.includes("ozon.ru") && /\/product\/|\/context\/detail\//iu.test(path);
    },
    topK,
    maxSearchResults: Math.max(18, Math.min(topK * 3, 36)),
  }).catch(() => []);
  bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", engineOffers, normalized, topK));
  if (
    bestOffers.length >= Math.max(5, Math.min(topK, 8))
    && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
  ) {
    return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
  }

  if (
    runtime?.singleSource
    && bestOffers.length >= Math.max(4, Math.min(topK, 8))
    && (
      hasImageCoverage(bestOffers, 3)
      && bestOffers.filter((offer) => typeof offer?.current_price === "number").length >= 2
    )
  ) {
    return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
  }

  if (
    !runtime?.combinedMode
    && (
      bestOffers.length < Math.max(4, Math.min(topK, 6))
      || !hasImageCoverage(bestOffers, 3)
      || bestOffers.filter((offer) => typeof offer?.current_price === "number").length < 2
    )
  ) {
    for (const query of earlyQueries.slice(0, 1)) {
      const budgeted = await maybeReturnBudgeted(Math.max(2, Math.min(topK, 4)));
      if (budgeted) return budgeted;
      const browserOffers = await searchMarketplaceViaBrowserRun({
        env,
        runtime,
        source: "ozon",
        query,
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", browserOffers, normalized, topK));
      if (hasFastMarketplaceSet("ozon", bestOffers, runtime, topK)) {
        return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  for (const provider of [searchBrave, searchBing, searchDuckDuckGoHtml]) {
    for (const providerQuery of providerQueries) {
      const budgeted = await maybeReturnBudgeted(Math.max(2, Math.min(topK, 4)));
      if (budgeted) return budgeted;
      const providerOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime,
        source: "ozon",
        query: providerQuery,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        provider,
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", providerOffers, normalized, topK));
      if (hasFastMarketplaceSet("ozon", bestOffers, runtime, topK)) {
        return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  const weakOzonCoverage = (
    bestOffers.length < Math.max(6, Math.min(topK, 10))
    || bestOffers.filter((offer) => typeof offer?.current_price === "number").length < Math.max(2, Math.min(4, Math.ceil(topK * 0.25)))
    || !hasImageCoverage(bestOffers, Math.max(2, Math.min(4, Math.ceil(topK * 0.25))))
  );
  if ((broadCatalogQuery || weakOzonCoverage) && bestOffers.length < Math.max(10, Math.min(topK * 2, 18))) {
    if (runtime?.singleSource && hasLeanFastOzonSet(bestOffers, topK)) {
      return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
    }
    const budgeted = await maybeReturnBudgeted(Math.max(2, Math.min(topK, 4)));
    if (budgeted) return budgeted;
    if (runtime?.singleSource && bestOffers.length < Math.max(4, Math.min(topK, 6))) {
      const ddgReaderGroqOffers = await searchMarketplaceViaDuckDuckGoReaderGroq({
        env,
        runtime,
        source: "ozon",
        queries: buildMarketplaceRescueQueries("ozon", normalized),
        normalized,
        topK: Math.min(topK, 8),
        maxQueries: 1,
      }).catch(() => []);
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", ddgReaderGroqOffers, normalized, topK));
      const reBudgeted = await maybeReturnBudgeted(Math.max(4, Math.min(topK, 6)));
      if (reBudgeted) return reBudgeted;
    }
    const rescueOffers = await runMarketplaceRescueQueries({
      env,
      runtime,
      source: "ozon",
      normalized,
      topK,
      bestOffers,
    });
    bestOffers = pickBetterOfferSet(bestOffers, rescueOffers);
  }

  return finalizeMarketplaceResultForReturn("ozon", bestOffers, normalized, env, runtime, topK);
}

async function searchYandexFast(normalized, env, topK, runtime = createRuntimeContext()) {
  runtime.currentSource = "yandex_market";
  let bestOffers = [];
  const primaryQueries = queryVariants(normalized).slice(0, sourceQueryVariantLimit("yandex_market", runtime));
  const earlyQueries = primaryQueries.slice(0, Math.max(1, sourceEarlyQueryLimit("yandex_market", runtime)));
  const canonicalQuery = normalizeText(normalized?.canonical_query || primaryQueries[0] || "");
  const searchProfile = getSearchProfile(runtime);
  const singleSourceFast = runtime?.singleSource && searchProfile.id === "fast";
  const broadCatalogQuery = looksBroadCatalogQuery(normalized);
  const providerQueries = uniqueStrings([
    canonicalQuery ? `site:market.yandex.ru ${canonicalQuery}` : "",
    canonicalQuery ? `site:market.yandex.ru/search ${canonicalQuery}` : "",
    canonicalQuery ? `Яндекс Маркет ${canonicalQuery}` : "",
    ...earlyQueries.flatMap((query) => [
      `site:market.yandex.ru ${query}`,
      `site:market.yandex.ru/search ${query}`,
      `Яндекс Маркет ${query}`,
    ]),
  ]).slice(0, sourceProviderQueryLimit("yandex_market", runtime));
  const yandexSearchBaseUrls = [
    "https://m.market.yandex.ru/search",
    "https://market.yandex.ru/search",
  ];

  if (singleSourceFast) {
    const leanQueries = uniqueStrings([
      canonicalQuery ? `site:market.yandex.ru/card "${canonicalQuery}"` : "",
      canonicalQuery ? `site:market.yandex.ru/product-- "${canonicalQuery}"` : "",
      canonicalQuery ? `site:market.yandex.ru/p "${canonicalQuery}"` : "",
      canonicalQuery ? `Яндекс Маркет ${canonicalQuery}` : "",
      ...earlyQueries.flatMap((query) => [
        `site:market.yandex.ru/card ${query}`,
        `site:market.yandex.ru/product-- ${query}`,
      ]),
    ]).slice(0, 2);

    const regionParam = `&hid=${runtime?.marketRegionId || 2}&lr=${runtime?.marketRegionId || 2}`;
    for (const query of earlyQueries.slice(0, 1)) {
      for (const searchBaseUrl of yandexSearchBaseUrls.slice(0, 1)) {
        const htmlOffers = await searchMarketplaceHtml({
          env,
          runtime: cloneRuntimeWithoutCaches(runtime),
          source: "yandex_market",
          url: `${searchBaseUrl}?text=${encodeURIComponent(query)}&page=1${regionParam}`,
          query,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          normalized,
          topK,
        });
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", htmlOffers, normalized, topK));
      }
    }

    if (bestOffers.length >= Math.max(4, Math.min(topK, 8)) && hasImageCoverage(bestOffers, 2)) {
      return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
    }

    for (const providerQuery of leanQueries.slice(0, 1)) {
      const providerOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime,
        source: "yandex_market",
        query: providerQuery,
        linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
        domainFilter: (href) => {
          const host = hostOf(href);
          return host.includes("market.yandex.ru") || host.includes("yandex.market");
        },
        provider: searchDuckDuckGoHtml,
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", providerOffers, normalized, topK));
      if (
        bestOffers.length >= Math.max(5, Math.min(topK, 9))
        && (
          hasImageCoverage(bestOffers, 2)
          || bestOffers.filter((offer) => typeof offer?.current_price === "number").length >= 2
        )
      ) {
        return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
      }
    }

    return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
  }

  const initialProviders = searchProfile.id === "fast"
    ? [searchBing, searchBrave, searchDuckDuckGoLite]
    : [searchBing, searchDuckDuckGoHtml, searchDuckDuckGoLite, searchDuckDuckGoReader];
  const shouldContinueFastPass = broadCatalogQuery || bestOffers.length < Math.max(6, Math.min(topK, 10));

  if (shouldContinueFastPass) {
    for (const query of earlyQueries) {
      for (const searchBaseUrl of yandexSearchBaseUrls) {
        const htmlOffers = await searchMarketplaceHtml({
          env,
          runtime: cloneRuntimeWithoutCaches(runtime),
          source: "yandex_market",
          url: `${searchBaseUrl}?text=${encodeURIComponent(query)}&page=1`,
          query,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          normalized,
          topK,
        });
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", htmlOffers, normalized, topK));
        if (hasFastMarketplaceSet("yandex_market", bestOffers, runtime, topK)) {
          return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
        }
      }
    }

    if (
      bestOffers.length >= Math.max(6, Math.min(topK, 10))
      && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
    ) {
      return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
    }

    for (const provider of initialProviders) {
      for (const providerQuery of providerQueries) {
        const providerOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime,
          source: "yandex_market",
          query: providerQuery,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          provider,
          normalized,
          topK,
        });
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", providerOffers, normalized, topK));
        if (
          hasFastMarketplaceSet("yandex_market", bestOffers, runtime, topK)
          && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
        ) {
          return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
        }
      }
    }

    if (!runtime?.combinedMode && bestOffers.length < Math.max(4, Math.min(topK, 6))) {
      for (const query of earlyQueries.slice(0, 1)) {
        const browserOffers = await searchMarketplaceViaBrowserRun({
          env,
          runtime,
          source: "yandex_market",
          query,
          normalized,
          topK,
        });
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", browserOffers, normalized, topK));
        if (hasFastMarketplaceSet("yandex_market", bestOffers, runtime, topK)) {
          return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
        }
      }
    }
  }

  const engineOffers = await searchSourceViaEngines({
    env,
    runtime,
    normalized,
    source: "yandex_market",
    queries: providerQueries,
    domainMatcher: (url) => {
      const host = hostOf(url);
      const path = pathnameOf(url);
      return (host.includes("market.yandex.ru") || host.includes("yandex.market"))
        && (
          /\/card\/|\/product--|\/product\/|\/p\/|\/offer\//iu.test(path)
          || sourceListingPathPatterns("yandex_market").some((pattern) => path.includes(pattern))
        );
    },
    topK,
    maxSearchResults: Math.max(18, Math.min(topK * 3, 36)),
  }).catch(() => []);
  bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", engineOffers, normalized, topK));
  if (
    bestOffers.length >= Math.max(5, Math.min(topK, 8))
    && (runtime?.combinedMode || hasImageCoverage(bestOffers, 2))
  ) {
    return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
  }

  if (runtime?.singleSource && bestOffers.length >= Math.max(4, Math.min(topK, 8))) {
    return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
  }

  for (const query of earlyQueries) {
    for (const searchBaseUrl of yandexSearchBaseUrls) {
      const htmlOffers = await searchMarketplaceHtml({
        env,
        runtime: cloneRuntimeWithoutCaches(runtime),
        source: "yandex_market",
        url: `${searchBaseUrl}?text=${encodeURIComponent(query)}&page=1`,
        query,
        linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
        domainFilter: (href) => {
          const host = hostOf(href);
          return host.includes("market.yandex.ru") || host.includes("yandex.market");
        },
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", htmlOffers, normalized, topK));
      if (hasFastMarketplaceSet("yandex_market", bestOffers, runtime, topK)) {
        return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  if (bestOffers.length >= Math.max(10, Math.min(topK, 14))) {
    return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
  }

  for (const provider of [searchBrave]) {
    for (const providerQuery of providerQueries) {
      const providerOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime,
        source: "yandex_market",
        query: providerQuery,
        linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
        domainFilter: (href) => {
          const host = hostOf(href);
          return host.includes("market.yandex.ru") || host.includes("yandex.market");
        },
        provider,
        normalized,
        topK,
      });
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", providerOffers, normalized, topK));
      if (hasFastMarketplaceSet("yandex_market", bestOffers, runtime, topK)) {
        return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
      }
    }
  }

  return finalizeMarketplaceResultForReturn("yandex_market", bestOffers, normalized, env, runtime, topK);
}

async function searchOzon(normalized, env, topK, runtime = createRuntimeContext()) {
  runtime.currentSource = "ozon";
  let bestOffers = [];
  const primaryQueries = queryVariants(normalized).slice(0, sourceQueryVariantLimit("ozon", runtime));
  const earlyQueries = primaryQueries.slice(0, sourceEarlyQueryLimit("ozon", runtime));
  const profile = getSearchProfile(runtime);
  const canonicalQuery = normalizeText(normalized?.canonical_query || primaryQueries[0] || "");

  if (profile.id === "fast") {
    return searchOzonFast(normalized, env, topK, runtime);
  }

  const appQueries = uniqueStrings([
    normalized?.original_query || "",
    normalized?.display_query || "",
    canonicalQuery,
    ...earlyQueries,
  ]).slice(0, 6);

  for (const appQuery of appQueries) {
    const ozonAppSearchText = await fetchOzonAppPayloadText(`/search/?from_global=true&deny_category_prediction=true&__rr=1&text=${encodeURIComponent(appQuery)}`, env);
    if (ozonAppSearchText) {
      const ozonAppOffers = dedupeOffers([
        ...extractOzonApiCatalogOffers(ozonAppSearchText, "https://www.ozon.ru/"),
        ...extractMarketplaceStructuredPayloadOffers("ozon", ozonAppSearchText, "https://www.ozon.ru/"),
        ...extractOzonSearchOffers(ozonAppSearchText, "https://www.ozon.ru/"),
      ]);
      bestOffers = pickBetterOfferSet(
        bestOffers,
        finalizeStrategyOffers("ozon", ozonAppOffers, normalized, topK),
      );
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  if (canonicalQuery) {
    for (const provider of [searchBrave, searchBing, searchYahoo, searchDuckDuckGoLite, searchDuckDuckGoHtml]) {
      const freshRuntime = cloneRuntimeWithoutCaches(runtime);
      const seededOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime: freshRuntime,
        source: "ozon",
        query: `site:ozon.ru/product ${canonicalQuery}`,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        provider,
        normalized,
        topK,
      }).catch(() => []);
      bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", seededOffers, normalized, topK));
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  for (const query of earlyQueries) {
    const pageLimit = profile.id === "deep" ? marketplaceSearchPageCount("ozon", runtime) : 1;
    for (let page = 1; page <= pageLimit; page += 1) {
      const htmlOffers = await searchMarketplaceHtml({
        env,
        runtime,
        source: "ozon",
        url: `https://www.ozon.ru/search/?from_global=true&text=${encodeURIComponent(query)}${page > 1 ? `&page=${page}` : ""}`,
        query,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        normalized,
        topK,
      });
      const offers = finalizeStrategyOffers("ozon", htmlOffers, normalized, topK);
      bestOffers = pickBetterOfferSet(bestOffers, offers);
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  if (!hasRichMarketplaceOffers(bestOffers, Math.min(4, topK))) {
    for (const query of earlyQueries) {
      const browserOffers = await searchMarketplaceViaBrowserRun({
        env,
        runtime,
        source: "ozon",
        query,
        normalized,
        topK,
      });
      const offers = finalizeStrategyOffers("ozon", browserOffers, normalized, topK);
      bestOffers = pickBetterOfferSet(bestOffers, offers);
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  for (const query of earlyQueries) {
    for (const provider of marketplaceDiscoveryProviders("ozon", runtime)) {
      for (const discoveryQuery of buildMarketplaceDiscoveryQueries("ozon", query, normalized).slice(0, discoveryQueryLimit("ozon", runtime))) {
        const providerOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime,
          source: "ozon",
          query: discoveryQuery,
          linkPatterns: ["/product/", "/context/detail/"],
          domainFilter: (href) => hostOf(href).includes("ozon.ru"),
          provider,
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("ozon", providerOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  if (!hasEnoughOffers(bestOffers, topK)) {
    bestOffers = await runMarketplaceRescueQueries({
      env,
      runtime,
      source: "ozon",
      normalized,
      topK,
      bestOffers,
    });
    if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  for (const query of earlyQueries) {
    for (const braveQuery of [
      `${query} ozon`,
      `${query} купить ozon`,
      `site:ozon.ru ${query}`,
      `site:ozon.ru/product ${query}`,
      `site:ozon.ru/product "${query}"`,
      `site:ozon.ru/product ${query} ozon`,
      `site:ozon.ru/product ${query} купить`,
    ]) {
      const braveOffers = await searchMarketplaceViaBrave({
        env,
        runtime,
        source: "ozon",
        query: braveQuery,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        normalized,
        topK,
      });
      const offers = finalizeStrategyOffers("ozon", braveOffers, normalized, topK);
      bestOffers = pickBetterOfferSet(bestOffers, offers);
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  for (const query of earlyQueries) {
    const browserOffers = await searchMarketplaceViaBrowserRun({
      env,
      runtime,
      source: "ozon",
      query,
      normalized,
      topK,
    });
    const offers = finalizeStrategyOffers("ozon", browserOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, offers);
    if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  if (profile.id === "fast") {
    if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
    const sourceMatcher = buildMarketplaceSourceMatcher("ozon");
    const engineOffers = await searchSourceViaEngines({
      env,
      runtime,
      normalized,
      source: "ozon",
      queries: primaryQueries.flatMap((query) => buildMarketplaceDiscoveryQueries("ozon", query, normalized)),
      domainMatcher: sourceMatcher,
      topK,
      maxSearchResults: engineSearchLimit(topK, runtime),
    });
    return pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", engineOffers, normalized, topK)).slice(0, topK * 2);
  }

  for (const query of earlyQueries) {
    const rawReaderResults = await searchDuckDuckGoReader(`site:ozon.ru ${query}`, env, runtime).catch(() => []);
    if (rawReaderResults.length) {
      const rawReaderOffers = finalizeStrategyOffers(
        "ozon",
        await safelyBuildSearchResultOffers({
          env,
          runtime,
          source: "ozon",
          normalized,
          searchResults: rawReaderResults
            .filter((item) => hostOf(item.href).includes("ozon.ru"))
            .filter((item) => ["/product/", "/context/detail/"].some((pattern) => pathnameOf(item.href).includes(pattern))),
          topK,
        }),
        normalized,
        topK,
      );
      bestOffers = pickBetterOfferSet(bestOffers, rawReaderOffers);
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }

    const ddgReaderOffers = await searchMarketplaceViaProviderResults({
      env,
      runtime,
      source: "ozon",
      query: `site:ozon.ru ${query}`,
      linkPatterns: ["/product/", "/context/detail/"],
      domainFilter: (href) => hostOf(href).includes("ozon.ru"),
      provider: searchDuckDuckGoReader,
      normalized,
      topK,
    });
    const readerOffers = finalizeStrategyOffers("ozon", ddgReaderOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, readerOffers);
    if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }

    const ddgHtmlOffers = await searchMarketplaceViaProviderResults({
      env,
      runtime,
      source: "ozon",
      query: `site:ozon.ru ${query}`,
      linkPatterns: ["/product/", "/context/detail/"],
      domainFilter: (href) => hostOf(href).includes("ozon.ru"),
      provider: searchDuckDuckGoHtml,
      normalized,
      topK,
    });
    const offers = finalizeStrategyOffers("ozon", ddgHtmlOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, offers);
    if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  const lateQueries = primaryQueries.slice(earlyQueries.length);

  for (const query of lateQueries) {
    for (const provider of marketplaceDiscoveryProviders("ozon", runtime)) {
      for (const discoveryQuery of buildMarketplaceDiscoveryQueries("ozon", query, normalized).slice(0, discoveryQueryLimit("ozon", runtime) + (getSearchProfile(runtime).id === "deep" ? 2 : 0))) {
        const providerOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime,
          source: "ozon",
          query: discoveryQuery,
          linkPatterns: ["/product/", "/context/detail/"],
          domainFilter: (href) => hostOf(href).includes("ozon.ru"),
          provider,
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("ozon", providerOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
    return bestOffers.slice(0, topK * 2);
  }

  for (const query of lateQueries) {
    for (let page = 1; page <= marketplaceSearchPageCount("ozon", runtime); page += 1) {
      const htmlOffers = await searchMarketplaceHtml({
        env,
        runtime,
        source: "ozon",
        url: `https://www.ozon.ru/search/?from_global=true&text=${encodeURIComponent(query)}${page > 1 ? `&page=${page}` : ""}`,
        query,
        linkPatterns: ["/product/", "/context/detail/"],
        domainFilter: (href) => hostOf(href).includes("ozon.ru"),
        normalized,
        topK,
      });
      const offers = finalizeStrategyOffers("ozon", htmlOffers, normalized, topK);
      bestOffers = pickBetterOfferSet(bestOffers, offers);
      if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  if (hasSufficientOfferSet("ozon", bestOffers, runtime, topK)) {
    return bestOffers.slice(0, topK * 2);
  }

  const engineOffers = await searchSourceViaEngines({
    env,
    runtime,
    normalized,
    source: "ozon",
    queries: primaryQueries.flatMap((query) => buildMarketplaceDiscoveryQueries("ozon", query, normalized)),
    domainMatcher: buildMarketplaceSourceMatcher("ozon"),
    topK,
    maxSearchResults: engineSearchLimit(topK, runtime),
  });
  return pickBetterOfferSet(bestOffers, finalizeStrategyOffers("ozon", engineOffers, normalized, topK)).slice(0, topK * 2);
}

async function searchYandexMarket(normalized, env, topK, runtime = createRuntimeContext()) {
  runtime.currentSource = "yandex_market";
  let bestOffers = [];
  const primaryQueries = queryVariants(normalized).slice(0, sourceQueryVariantLimit("yandex_market", runtime));
  const earlyQueries = primaryQueries.slice(0, sourceEarlyQueryLimit("yandex_market", runtime));
  const canonicalQuery = normalizeText(normalized?.canonical_query || primaryQueries[0] || "");
  const yandexSearchBaseUrls = [
    "https://m.market.yandex.ru/search",
    "https://market.yandex.ru/search",
  ];

  if (getSearchProfile(runtime).id === "fast") {
    return searchYandexFast(normalized, env, topK, runtime);
  }

  if (canonicalQuery) {
    for (const query of [
      `site:market.yandex.ru/card ${canonicalQuery}`,
      `site:market.yandex.ru/product-- ${canonicalQuery}`,
    ]) {
      for (const provider of [searchBrave, searchBing, searchYahoo, searchDuckDuckGoLite, searchDuckDuckGoHtml]) {
        const freshRuntime = cloneRuntimeWithoutCaches(runtime);
        const seededOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime: freshRuntime,
          source: "yandex_market",
          query,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          provider,
          normalized,
          topK,
        }).catch(() => []);
        bestOffers = pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", seededOffers, normalized, topK));
        if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  for (const query of earlyQueries) {
    for (let page = 1; page <= marketplaceSearchPageCount("yandex_market", runtime); page += 1) {
      for (const searchBaseUrl of yandexSearchBaseUrls) {
        const htmlOffers = await searchMarketplaceHtml({
          env,
          runtime: cloneRuntimeWithoutCaches(runtime),
          source: "yandex_market",
          url: `${searchBaseUrl}?text=${encodeURIComponent(query)}&page=${page}`,
          query,
          linkPatterns: ["/card/", "/product--", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("yandex_market", htmlOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  if (!hasRichMarketplaceOffers(bestOffers, Math.min(4, topK))) {
    for (const query of earlyQueries) {
      const browserOffers = await searchMarketplaceViaBrowserRun({
        env,
        runtime,
        source: "yandex_market",
        query,
        normalized,
        topK,
      });
      const offers = finalizeStrategyOffers("yandex_market", browserOffers, normalized, topK);
      bestOffers = pickBetterOfferSet(bestOffers, offers);
      if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  for (const query of earlyQueries) {
    for (const provider of marketplaceDiscoveryProviders("yandex_market", runtime)) {
      for (const discoveryQuery of buildMarketplaceDiscoveryQueries("yandex_market", query, normalized).slice(0, discoveryQueryLimit("yandex_market", runtime))) {
        const providerOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime,
          source: "yandex_market",
          query: discoveryQuery,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          provider,
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("yandex_market", providerOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  if (!hasEnoughOffers(bestOffers, topK)) {
    bestOffers = await runMarketplaceRescueQueries({
      env,
      runtime,
      source: "yandex_market",
      normalized,
      topK,
      bestOffers,
    });
    if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  for (const query of earlyQueries) {
    for (const braveQuery of [
      `site:m.market.yandex.ru/product-- ${query}`,
      `site:market.yandex.ru/p ${query}`,
      `site:market.yandex.ru/card ${query}`,
      `site:yandex.market ${query}`,
    ]) {
      const braveOffers = await searchMarketplaceViaBrave({
        env,
        runtime,
        source: "yandex_market",
        query: braveQuery,
        linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
        domainFilter: (href) => {
          const host = hostOf(href);
          return host.includes("market.yandex.ru") || host.includes("yandex.market");
        },
        normalized,
        topK,
      });
      const offers = finalizeStrategyOffers("yandex_market", braveOffers, normalized, topK);
      bestOffers = pickBetterOfferSet(bestOffers, offers);
      if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
        return bestOffers.slice(0, topK * 2);
      }
    }
  }

  for (const query of earlyQueries) {
    const browserOffers = await searchMarketplaceViaBrowserRun({
      env,
      runtime,
      source: "yandex_market",
      query,
      normalized,
      topK,
    });
    const offers = finalizeStrategyOffers("yandex_market", browserOffers, normalized, topK);
    bestOffers = pickBetterOfferSet(bestOffers, offers);
    if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
  }

  if (getSearchProfile(runtime).id === "fast") {
    if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
      return bestOffers.slice(0, topK * 2);
    }
    const sourceMatcher = buildMarketplaceSourceMatcher("yandex_market");
    const engineOffers = await searchSourceViaEngines({
      env,
      runtime,
      normalized,
      source: "yandex_market",
      queries: primaryQueries.flatMap((query) => buildMarketplaceDiscoveryQueries("yandex_market", query, normalized)),
      domainMatcher: sourceMatcher,
      topK,
      maxSearchResults: engineSearchLimit(topK, runtime),
    });
    return pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", engineOffers, normalized, topK)).slice(0, topK * 2);
  }

  const lateQueries = primaryQueries.slice(earlyQueries.length);

  for (const query of lateQueries) {
    for (let page = 1; page <= marketplaceSearchPageCount("yandex_market", runtime); page += 1) {
      for (const searchBaseUrl of yandexSearchBaseUrls) {
        const htmlOffers = await searchMarketplaceHtml({
          env,
          runtime: cloneRuntimeWithoutCaches(runtime),
          source: "yandex_market",
          url: `${searchBaseUrl}?text=${encodeURIComponent(query)}&page=${page}`,
          query,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("yandex_market", htmlOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  for (const query of lateQueries) {
    for (const provider of marketplaceDiscoveryProviders("yandex_market", runtime)) {
      for (const discoveryQuery of buildMarketplaceDiscoveryQueries("yandex_market", query, normalized).slice(0, discoveryQueryLimit("yandex_market", runtime) + (getSearchProfile(runtime).id === "deep" ? 2 : 0))) {
        const providerOffers = await searchMarketplaceViaProviderResults({
          env,
          runtime,
          source: "yandex_market",
          query: discoveryQuery,
          linkPatterns: ["/card/", "/product--", "/product/", "/p/", "/offer/"],
          domainFilter: (href) => {
            const host = hostOf(href);
            return host.includes("market.yandex.ru") || host.includes("yandex.market");
          },
          provider,
          normalized,
          topK,
        });
        const offers = finalizeStrategyOffers("yandex_market", providerOffers, normalized, topK);
        bestOffers = pickBetterOfferSet(bestOffers, offers);
        if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
          return bestOffers.slice(0, topK * 2);
        }
      }
    }
  }

  if (hasUsableOfferSet("yandex_market", bestOffers, runtime, topK)) {
    return bestOffers.slice(0, topK * 2);
  }

  const engineOffers = await searchSourceViaEngines({
    env,
    runtime,
    normalized,
    source: "yandex_market",
    queries: primaryQueries.flatMap((query) => buildMarketplaceDiscoveryQueries("yandex_market", query, normalized)),
    domainMatcher: buildMarketplaceSourceMatcher("yandex_market"),
    topK,
    maxSearchResults: engineSearchLimit(topK, runtime),
  });
  return pickBetterOfferSet(bestOffers, finalizeStrategyOffers("yandex_market", engineOffers, normalized, topK)).slice(0, topK * 2);
}

async function searchRunetRetailerPages(normalized, env, topK, runtime = createRuntimeContext()) {
  const profile = getSearchProfile(runtime);
  const queries = queryVariants(normalized).slice(0, profile.id === "deep" ? 3 : 1);
  // В fast-режиме берём только 3 ретейлера — иначе CPU budget Workers'а превышается на сложных запросах.
  const templates = RUNET_SEARCH_TEMPLATES.slice(0, profile.id === "deep" ? RUNET_SEARCH_TEMPLATES.length : runtime?.singleSource ? 4 : 3);
  const collected = [];
  const enoughTarget = profile.id === "deep" ? Math.max(10, Math.min(topK, 16)) : Math.max(6, Math.min(topK, 10));
  for (const template of templates) {
    for (const query of queries) {
      if (sourceSearchBudgetExceeded("runet", runtime, 1200) && dedupeOffers(collected).length >= Math.max(2, Math.min(topK, 4))) {
        return dedupeOffers(collected).slice(0, Math.max(topK * 2, 16));
      }
      try {
        const url = template.buildUrl(query);
        const html = await fetchText(url, env, runtime, {
          cacheSeconds: 900,
          timeoutMs: profile.id === "deep"
            ? Math.max(6_500, Math.min(11_000, discoveryTimeoutMs(runtime)))
            : runtime?.singleSource ? 1_900 : 4_200,
          readerFallback: true,
          headers: SEARCH_HEADERS,
        });
        if (!html || looksBlockedHtml(html)) {
          continue;
        }
        const root = parseHtml(html);
        const offers = dedupeOffers([
          ...(template.host === "sima-land.ru" ? extractSimaLandSearchOffers(html, url) : []),
          ...(template.host === "lamoda.ru" ? extractLamodaSearchOffers(html, url) : []),
          ...extractRunetListingOffers(root, url),
          ...extractRunetHtmlProductOffers(html, url),
        ])
          .filter((offer) => hostOf(offer.url).includes(template.host))
          .filter((offer) => (
            isOfferRelevantForQuery(normalized, offer)
            || (
              matchesRequestedCategory(normalized, offer)
              && hasCommercialSignals(offer)
              && (Boolean(offer.image_url) || typeof offer.current_price === "number")
            )
          ));
        if (offers.length) {
          collected.push(...offers.slice(0, runtime?.singleSource ? Math.max(6, Math.min(topK, 8)) : Math.max(4, Math.min(topK, 8))));
          if (dedupeOffers(collected).length >= enoughTarget) {
            return dedupeOffers(collected).slice(0, runtime?.singleSource ? Math.max(topK * 3, 24) : Math.max(topK * 2, 16));
          }
        }
      } catch {
        continue;
      }
    }
  }
  return dedupeOffers(collected).slice(0, runtime?.singleSource ? Math.max(topK * 3, 24) : Math.max(topK * 2, 16));
}

async function searchRunet(normalized, env, topK, runtime = createRuntimeContext()) {
  runtime.currentSource = "runet";
  const broadCatalogQuery = looksBroadCatalogQuery(normalized);
  const queries = queryVariants(normalized)
    .slice(0, Math.min(2, sourceQueryVariantLimit("runet", runtime)))
    .flatMap((query) => uniqueStrings([
      query,
      `${query} купить`,
      `${query} купить -site:ozon.ru -site:wildberries.ru -site:market.yandex.ru -site:aliexpress.ru`,
    ]));
  const activeQueries = getSearchProfile(runtime).id === "fast" && runtime?.singleSource
    ? queries.slice(0, 2)
    : queries;
  let bestOffers = [];

  const commitRunetOffers = (offers) => {
    const finalOffers = finalizeStrategyOffers("runet", offers, normalized, topK);
    if (finalOffers.length) {
      bestOffers = pickBetterOfferSet(bestOffers, finalOffers);
    }
    return finalOffers;
  };

  const hasStrongRunetSet = () => {
    const offers = bestOffers || [];
    const countTarget = getSearchProfile(runtime).id === "deep"
      ? Math.max(10, Math.min(topK, 16))
      : Math.max(6, Math.min(topK, 10));
    const imageTarget = getSearchProfile(runtime).id === "deep" ? 5 : 3;
    const priceTarget = getSearchProfile(runtime).id === "deep" ? 4 : 2;
    return offers.length >= countTarget
      && hasImageCoverage(offers, imageTarget)
      && offers.filter((offer) => typeof offer?.current_price === "number").length >= priceTarget;
  };
  const hasDiverseRunetSet = () => countDistinctOfferHosts(bestOffers) >= 2;

  const finalizeRunetReturn = async () => {
    if (
      getSearchProfile(runtime).id === "fast"
      && runtime?.singleSource
      && sourceSearchBudgetExceeded("runet", runtime, 700)
    ) {
      return finalizeStrategyOffers(
        "runet",
        limitOffersPerHost(crossFillOfferImages(bestOffers, normalized), runtime?.singleSource ? 8 : 4),
        normalized,
        topK,
      ).slice(0, topK * 2);
    }
    const enriched = await enrichOfferImagesLimited(
      bestOffers,
      env,
      runtime,
      Math.min(Math.max(topK * 2, 14), getSearchProfile(runtime).id === "fast" ? 18 : 24),
    ).catch(() => bestOffers);
    return finalizeStrategyOffers(
      "runet",
      limitOffersPerHost(enriched, runtime?.singleSource ? 8 : 4),
      normalized,
      topK,
    ).slice(0, topK * 2);
  };

  if (getSearchProfile(runtime).id === "fast") {
    // ===== Параллельный fast-режим Runet =====
    // Стратегия: 4-6 retailer-fetch параллельно через Promise.allSettled.
    // Cloudflare Workers разрешают много параллельных subrequests с минимальным CPU,
    // тяжёлая часть — HTML-parse — делается ПОСЛЕ того как все вернутся, по compact-pattern.
    // Категория запроса (одежда/шины/оргтехника/электроника) определяет какие retailers
    // приоритетные — но в pool всегда есть универсальный sima-land.
    const query = activeQueries[0] || normalized?.canonical_query || normalized?.original_query || "";
    const tryRetailerFetch = async (retailerUrl, hostFilter) => {
      try {
        const html = await fetchText(retailerUrl, env, runtime, {
          cacheSeconds: 1800,
          timeoutMs: 5500,
          headers: SEARCH_HEADERS,
        }).catch(() => "");
        if (!html || looksBlockedHtml(html)) return [];
        const extracted = dedupeOffers([
          ...(hostFilter === "sima-land.ru" ? extractSimaLandSearchOffers(html, retailerUrl) : []),
          ...(hostFilter === "lamoda.ru" ? extractLamodaSearchOffers(html, retailerUrl) : []),
          ...extractRunetHtmlProductOffers(html, retailerUrl),
        ])
          .filter((offer) => hostOf(offer.url).includes(hostFilter))
          .filter((offer) => isOfferRelevantForQuery(normalized, offer))
          .slice(0, 6);
        return extracted;
      } catch {
        return [];
      }
    };

    if (query) {
      let category = null;
      try { category = detectQueryCategory(normalized); } catch { category = null; }

      // Базовый pool: server-rendered HTML retailers
      const basePool = [
        { url: `https://www.sima-land.ru/search/?q=${encodeURIComponent(query)}`, host: "sima-land.ru" },
        { url: `https://www.onlinetrade.ru/sitesearch.html?query=${encodeURIComponent(query)}`, host: "onlinetrade.ru" },
        { url: `https://www.pleer.ru/list/?word=${encodeURIComponent(query)}`, host: "pleer.ru" },
      ];
      // Категорийные retailers — добавляются вверх pool
      const categoryPool = {
        "одежда": [
          { url: `https://www.lamoda.ru/catalogsearch/result/?q=${encodeURIComponent(query)}`, host: "lamoda.ru" },
        ],
        "оргтехника": [
          { url: `https://www.komus.ru/search?text=${encodeURIComponent(query)}`, host: "komus.ru" },
          { url: `https://www.printermo.ru/search/?q=${encodeURIComponent(query)}`, host: "printermo.ru" },
        ],
        "шины": [
          { url: `https://www.kolesa-darom.ru/search/?q=${encodeURIComponent(query)}`, host: "kolesa-darom.ru" },
          { url: `https://autopiter.ru/search?query=${encodeURIComponent(query)}`, host: "autopiter.ru" },
        ],
        "электроника": [
          { url: `https://re-store.ru/search/?q=${encodeURIComponent(query)}`, host: "re-store.ru" },
        ],
        "бытовая техника": [
          { url: `https://www.holodilnik.ru/search/?search_string=${encodeURIComponent(query)}`, host: "holodilnik.ru" },
        ],
      };
      const categoryRetailers = category && categoryPool[category] ? categoryPool[category] : [];
      // Финальный pool: категорийные первыми
      const pool = [...categoryRetailers, ...basePool];

      // Параллельно: HTTP retailers + 2 search engine (Bing + DDG) для разнообразия хостов
      const engineQuery = `${query} купить цена -site:ozon.ru -site:wildberries.ru -site:market.yandex.ru -site:aliexpress.ru`;
      const harvestEngineOffers = async (engineFn) => {
        try {
          const items = await engineFn(engineQuery, env, runtime);
          return (items || [])
            .filter((item) => {
              const host = hostOf(item.href);
              return host
                && !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain))
                && isRunetHost(host);
            })
            .map((item) => fallbackOfferFromSearchResult(item, "runet"))
            .filter(Boolean)
            .slice(0, 5);
        } catch {
          return [];
        }
      };
      const tasks = [
        ...pool.map((r) => tryRetailerFetch(r.url, r.host)),
        harvestEngineOffers(searchBing),
        harvestEngineOffers(searchDuckDuckGoLite),
      ];

      const results = await Promise.allSettled(tasks);
      for (const result of results) {
        if (result.status === "fulfilled" && Array.isArray(result.value) && result.value.length) {
          commitRunetOffers(result.value);
        }
      }
    }

    return finalizeRunetReturn();
  }

  for (const query of activeQueries.slice(0, sourceEarlyQueryLimit("runet", runtime))) {
    try {
      const readerResults = await searchDuckDuckGoReader(query, env, runtime);
      const filteredResults = readerResults
        .filter((item) => {
          const host = hostOf(item.href);
          return !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain)) && isRunetHost(host);
        })
        .filter((item) => isRelevantRunetResult(item, normalized))
        .slice(0, 10);
      if (!filteredResults.length) {
        continue;
      }
      const finalOffers = finalizeStrategyOffers(
        "runet",
        await safelyBuildSearchResultOffers({
          env,
          runtime,
          source: "runet",
          normalized,
          searchResults: filteredResults,
          topK,
        }),
        normalized,
        topK,
      );
      commitRunetOffers(finalOffers);
      if (hasStrongRunetSet()) {
        return finalizeRunetReturn();
      }
    } catch {
      continue;
    }
  }

  for (const query of activeQueries.slice(0, sourceEarlyQueryLimit("runet", runtime))) {
    try {
      const ddgResults = await searchDuckDuckGoHtml(query, env, runtime);
      const filteredResults = ddgResults
        .filter((item) => {
          const host = hostOf(item.href);
          return !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain)) && isRunetHost(host);
        })
        .filter((item) => isRelevantRunetResult(item, normalized))
        .slice(0, 10);
      if (!filteredResults.length) {
        continue;
      }
      const fallbackOffers = filteredResults
        .map((item) => fallbackOfferFromSearchResult(item, "runet"))
        .filter(Boolean);
      const groqOffers = await maybeEnhanceSearchResultOffersWithGroq(env, {
        source: "runet",
        normalized,
        searchResults: filteredResults,
        offers: fallbackOffers,
      }).catch(() => fallbackOffers);
      const hydratedOffers = await hydrateSearchResults(filteredResults, "runet", env, topK * 2, normalized, runtime).catch(() => []);
      commitRunetOffers([...hydratedOffers, ...groqOffers, ...fallbackOffers]);
      if (hasStrongRunetSet()) {
        return finalizeRunetReturn();
      }
    } catch {
      continue;
    }
  }

  for (const query of activeQueries.slice(0, sourceEarlyQueryLimit("runet", runtime))) {
    const ddgReaderText = await fetchReaderText(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=ru-ru`,
      env,
      runtime,
      { cacheSeconds: 600 },
    );
    if (!ddgReaderText) {
      continue;
    }
    const readerOffers = await extractOffersFromReaderTextWithGroq(env, {
      source: "runet",
      url: "https://duckduckgo.com/",
      normalized,
      text: ddgReaderText,
      topK,
    });
    commitRunetOffers(readerOffers);
    if (hasStrongRunetSet()) {
      return finalizeRunetReturn();
    }
  }

  const searchResults = await searchAcrossProviders(env, activeQueries, (url) => {
    const host = hostOf(url);
    return !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain)) && isRunetHost(host);
  }, Math.max(engineSearchLimit(topK, runtime), 24), runtime);

  const filteredResults = searchResults
    .filter((item) => isRelevantRunetResult(item, normalized))
    .filter((item) => Boolean(fallbackOfferFromSearchResult(item, "runet")));
  const candidateResults = filteredResults.length ? filteredResults : searchResults.slice(0, 12);
  if (!candidateResults.length) {
    return [];
  }

  const fallbackOffers = candidateResults.map((item) => fallbackOfferFromSearchResult(item, "runet")).filter(Boolean);
  const groqOffers = await maybeEnhanceSearchResultOffersWithGroq(env, {
    source: "runet",
    normalized,
    searchResults: candidateResults,
    offers: fallbackOffers,
  }).catch(() => fallbackOffers);
  const offers = await hydrateSearchResults(candidateResults, "runet", env, topK * 2, normalized, runtime).catch(() => []);
  commitRunetOffers([...offers, ...groqOffers, ...fallbackOffers]);
  if (!hasStrongRunetSet()) {
    const retailerLimit = getSearchProfile(runtime).id === "deep" ? TRUSTED_RUNET_RETAILERS.length : 4;
    for (const retailer of TRUSTED_RUNET_RETAILERS.slice(0, retailerLimit)) {
      const retailerQueries = uniqueStrings(
        queryVariants(normalized)
          .slice(0, Math.min(3, sourceQueryVariantLimit("runet", runtime)))
          .map((query) => `${query} site:${retailer}`),
      );
      const retailerResults = await searchAcrossProviders(
        env,
        retailerQueries,
        (url) => {
          const host = hostOf(url);
          return isRunetHost(host) && belongsToSameCommercialSite(retailer, host);
        },
        Math.max(6, Math.min(topK, 10)),
        runtime,
      ).catch(() => []);
      const retailerCandidates = retailerResults
        .filter((item) => isRelevantRunetResult(item, normalized))
        .filter((item) => Boolean(fallbackOfferFromSearchResult(item, "runet")));
      if (!retailerCandidates.length) {
        continue;
      }
      const retailerFallback = retailerCandidates.map((item) => fallbackOfferFromSearchResult(item, "runet")).filter(Boolean);
      const retailerGroq = await maybeEnhanceSearchResultOffersWithGroq(env, {
        source: "runet",
        normalized,
        searchResults: retailerCandidates,
        offers: retailerFallback,
      }).catch(() => retailerFallback);
      const retailerHydrated = await hydrateSearchResults(
        retailerCandidates,
        "runet",
        env,
        Math.max(6, Math.min(topK, 10)),
        normalized,
        runtime,
      ).catch(() => []);
      commitRunetOffers([...retailerHydrated, ...retailerGroq, ...retailerFallback]);
      if (hasStrongRunetSet()) {
        return finalizeRunetReturn();
      }
    }
  }
  if (bestOffers.length) {
    return finalizeRunetReturn();
  }
  return finalizeStrategyOffers("runet", [...groqOffers, ...fallbackOffers], normalized, topK);
}

async function searchSourceViaEngines({
  env,
  normalized,
  source,
  queries,
  domainMatcher,
  topK,
  maxSearchResults = 18,
  runtime = createRuntimeContext(),
}) {
  const results = await searchAcrossProviders(
    env,
    queries,
    domainMatcher,
    maxSearchResults,
    runtime,
    marketplaceDiscoveryProviders(source, runtime),
  );
  if (!results.length) {
    return [];
  }

  const fallbackOffers = results
    .map((item) => fallbackOfferFromSearchResult(item, source))
    .filter(Boolean);
  const llmEnhancedFallback = normalized
    ? await maybeEnhanceSearchResultOffersWithGroq(env, {
      source,
      normalized,
      searchResults: results,
      offers: fallbackOffers,
    }).catch(() => fallbackOffers)
    : fallbackOffers;
  const shouldHydrate = shouldHydrateProviderResults(runtime, source);
  if (!shouldHydrate) {
    return dedupeOffers([...llmEnhancedFallback, ...fallbackOffers]).slice(0, topK * 2);
  }
  const hydrationLimit = sourceHydratedOfferLimit(source, topK, runtime);
  const hydrationResults = prioritizeHydrationResults(results, source, hydrationLimit);
  const offers = await hydrateSearchResults(
    hydrationResults,
    source,
    env,
    hydrationLimit,
    normalized,
    runtime,
  ).catch(() => []);
  return (await enrichOfferImagesLimited(
    [...offers, ...llmEnhancedFallback, ...fallbackOffers],
    env,
    runtime,
    topK,
  )).slice(0, topK * 2);
}

function prioritizeHydrationResults(results, source, limit = 6) {
  const safeLimit = Math.max(2, limit);
  const productResults = [];
  const listingResults = [];

  for (const item of results || []) {
    const href = String(item?.href || "");
    if (!href) continue;
    if (canonicalizeMarketplaceProductUrl(source, href)) {
      productResults.push(item);
      continue;
    }
    if (sourceListingPathPatterns(source).some((pattern) => pathnameOf(href).includes(pattern))) {
      listingResults.push(item);
    }
  }

  return [...productResults, ...listingResults.slice(0, 1)].slice(0, safeLimit);
}

async function searchAcrossProviders(
  env,
  queries,
  domainMatcher,
  maxResults = 10,
  runtime = createRuntimeContext(),
  providers = null,
) {
  const activeProviders = Array.isArray(providers) && providers.length
    ? providers
    : [searchBing, searchYahoo, searchMailRu, searchBrave, searchDuckDuckGoLite, searchDuckDuckGoHtml, searchDuckDuckGoReader];
  const collected = [];
  for (const query of uniqueStrings(queries)) {
    for (const provider of activeProviders) {
      if (runtime?.currentSource && sourceSearchBudgetExceeded(runtime.currentSource, runtime, 1200)) {
        return dedupeSearchResults(collected).slice(0, maxResults);
      }
      try {
        const results = await provider(query, env, runtime);
        const filtered = results.filter((item) => domainMatcher(item.href));
        if (filtered.length) {
          collected.push(...filtered);
          const unique = dedupeSearchResults(collected);
          if (unique.length >= maxResults) {
            return unique.slice(0, maxResults);
          }
        }
      } catch {
        continue;
      }
    }
  }
  return dedupeSearchResults(collected).slice(0, maxResults);
}

async function searchYahoo(query, env, runtime = createRuntimeContext()) {
  const url = `https://search.yahoo.com/search?p=${encodeURIComponent(query)}&ei=UTF-8`;
  const html = await fetchText(url, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  const root = parseHtml(html);
  const items = [];

  for (const node of root.querySelectorAll("#web ol.searchCenterMiddle > li, #web .algo, #web li .algo")) {
    const scope = node.querySelector(".algo") || node;
    const anchor = scope.querySelector(".compTitle a[href]")
      || scope.querySelector("h3 a[href]")
      || scope.querySelector("a[href*='/RU=']")
      || scope.querySelector("a[href]");
    const titleNode = scope.querySelector(".compTitle") || scope.querySelector("h3");
    const snippetNode = scope.querySelector(".compText") || scope.querySelector("p");
    const href = unwrapYahooUrl(anchor?.getAttribute("href") || "");
    const title = cleanupYahooResultTitle(
      titleNode?.text || anchor?.text || "",
      href,
      snippetNode?.text || "",
    );
    const snippet = normalizeText(snippetNode?.text || "");
    const imageUrl = normalizeSearchResultImage(
      absoluteUrl(
        url,
        scope.querySelector("img[src]")?.getAttribute("src")
          || scope.querySelector("img[data-src]")?.getAttribute("data-src")
          || scope.querySelector("img[data-srcset]")?.getAttribute("data-srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0]
          || "",
      ),
    );
    if (/^(yahoo|settings|home|mail|news|finance|sports|weather)$/i.test(title)) {
      continue;
    }
    if (href.startsWith("http") && title) {
      items.push({
        href,
        title,
        snippet,
        domain: hostOf(href),
        image_url: imageUrl,
      });
    }
  }
  if (items.length) {
    return dedupeSearchResults([
      ...items,
      ...extractEmbeddedSearchResults(html),
    ]);
  }

  const genericItems = [];
  for (const anchor of root.querySelectorAll("a[href]").slice(0, 120)) {
    const href = unwrapYahooUrl(anchor.getAttribute("href") || "");
    const title = normalizeText(anchor.text || anchor.getAttribute("title") || "");
    if (!href.startsWith("http") || title.length < 6) {
      continue;
    }
    genericItems.push({
      href,
      title,
      snippet: "",
      domain: hostOf(href),
    });
  }

  return dedupeSearchResults([
    ...genericItems,
    ...extractEmbeddedSearchResults(html),
  ]);
}

function cleanupYahooResultTitle(rawTitle, href, rawSnippet = "") {
  const source = detectSourceFromUrl(href);
  const urlTitle = titleFromMarketplaceUrl(source, href) || searchResultTitleFromUrl(href);
  let text = normalizeText(rawTitle || "");
  if (!text) {
    return urlTitle;
  }

  text = text
    .replace(/^[A-ZА-ЯЁ0-9._-]{2,24}\s*https?:\/\/\S+/u, "")
    .replace(/^https?:\/\/\S+/u, "")
    .replace(/^[^А-Яа-яЁёA-Za-z0-9]*(?:[a-z0-9.-]+\s*›\s*){1,6}/iu, "")
    .replace(/^[^А-Яа-яЁёA-Za-z0-9]*(?:product|catalog|card|offer|p)\s*›\s*/iu, "")
    .replace(/^[^А-Яа-яЁёA-Za-z0-9]+/u, "");

  const cleaned = extractFirstMatch(text, [
    /([A-ZА-ЯЁ0-9][^|]{4,240}?)(?=\s+(?:купить|цена|с доставкой|по низкой цене|покупайте|доставка|на\s+ozon|на\s+wildberries|на\s+яндекс(?:\s+маркете)?|на\s+yandex(?:\s+market)?)\b|\.{3}|$)/iu,
    /([A-ZА-ЯЁ0-9][^|]{4,240}?)(?=\s+(?:характеристики|отзывы|review|reviews)\b|$)/iu,
  ]) || text;
  const normalized = normalizeText(cleaned);
  if (!normalized) {
    return urlTitle;
  }

  const repaired = repairMixedScriptText(normalized);
  const snippet = normalizeText(rawSnippet || "");
  if (
    hasSuspiciousMixedScript(repaired)
    || /https?:\/\/|›/iu.test(repaired)
    || /^(?:ozon|wildberries|яндекс\s*маркет|yandex\s*market)\b/iu.test(repaired)
    || (urlTitle && offerTitleQuality(urlTitle) >= offerTitleQuality(repaired) + 12)
  ) {
    return normalizeText(urlTitle || repaired);
  }
  if (source && isGenericMarketplaceTitle(source, repaired) && urlTitle) {
    return normalizeText(urlTitle);
  }
  if (snippet && repaired.length < 10 && urlTitle) {
    return normalizeText(urlTitle);
  }
  return repaired;
}

function detectSourceFromUrl(url) {
  const host = hostOf(url || "");
  if (host.includes("ozon.ru")) return "ozon";
  if (host.includes("wildberries.ru")) return "wildberries";
  if (host.includes("market.yandex.ru") || host.includes("yandex.market")) return "yandex_market";
  if (host && isRunetHost(host) && !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain))) {
    return "runet";
  }
  return "";
}

async function searchBing(query, env, runtime = createRuntimeContext()) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=ru-RU&cc=ru`;
  let html = "";
  try {
    html = await fetchText(url, env, runtime, {
      cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
      timeoutMs: discoveryTimeoutMs(runtime),
    });
  } catch {
    html = "";
  }
  const rssItems = await searchBingRss(query, env, runtime).catch(() => []);
  if (!html) {
    return dedupeSearchResults(rssItems);
  }
  const root = parseHtml(html);
  const items = [];
  const selectorGroups = [
    "li.b_algo",
    "li[data-bm]",
    "ol#b_results > li",
    ".algo",
  ];

  for (const selector of selectorGroups) {
    for (const node of root.querySelectorAll(selector).slice(0, 20)) {
      const anchor = node.querySelector("h2 a") || node.querySelector("a[href]");
      const caption = node.querySelector(".b_caption p") || node.querySelector(".b_caption") || node.querySelector("p");
      const imageNode = node.querySelector("img[src], img[data-src], img[data-src-hq], img[srcset]");
      const href = anchor?.getAttribute("href") || "";
      const title = normalizeText(
        anchor?.getAttribute("aria-label")
          || anchor?.getAttribute("title")
          || anchor?.text
          || node.querySelector("h2")?.text
          || "",
      );
      const snippet = normalizeText(caption?.text || "");
      const imageUrl = normalizeSearchResultImage(
        absoluteUrl(
          url,
          pickSearchResultImageCandidate(
            imageNode?.getAttribute("data-src-hq"),
            imageNode?.getAttribute("data-src"),
            imageNode?.getAttribute("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0],
            imageNode?.getAttribute("src"),
          ),
        ),
      );
      if (href.startsWith("http") && title) {
        items.push({
          href,
          title,
          snippet,
          domain: hostOf(href),
          image_url: imageUrl,
        });
      }
    }
  }
  return dedupeSearchResults([
    ...items,
    ...rssItems,
    ...extractEmbeddedSearchResults(html),
  ]);
}

async function searchBingRss(query, env, runtime = createRuntimeContext()) {
  const rssUrl = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}&setlang=ru-RU&cc=ru`;
  const xml = await fetchText(rssUrl, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  const parsed = xmlParser.parse(xml);
  const rawItems = parsed?.rss?.channel?.item || [];
  const normalizedItems = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
  return dedupeSearchResults(normalizedItems
    .map((item) => ({
      href: String(item.link || ""),
      title: normalizeText(item.title || ""),
      snippet: normalizeText(item.description || ""),
      domain: hostOf(item.link || ""),
    }))
    .filter((item) => item.href.startsWith("http") && item.title));
}

async function searchMailRu(query, env, runtime = createRuntimeContext()) {
  const startUrl = `https://go.mail.ru/search?q=${encodeURIComponent(query)}&fm=1`;
  let html = await fetchText(startUrl, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    readerFallback: false,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  const refreshMatch = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"']+)["']/iu);
  if (refreshMatch?.[1]) {
    const redirectedUrl = absoluteUrl(startUrl, refreshMatch[1]);
    html = await fetchText(redirectedUrl, env, runtime, {
      cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
      readerFallback: false,
      timeoutMs: discoveryTimeoutMs(runtime),
    }).catch(() => html);
  }
  const root = parseHtml(html);
  const items = [];

  for (const node of root.querySelectorAll("[data-test-id='result'], .result, .organic, .js-serp-item").slice(0, 20)) {
    const anchor = node.querySelector("a[href]");
    const href = unwrapMailRuUrl(anchor?.getAttribute("href") || "");
    const imageNode = node.querySelector("img[src], img[data-src], img[srcset]");
    const title = normalizeText(
      anchor?.getAttribute("title")
      || anchor?.text
      || node.querySelector("h3")?.text
      || "",
    );
    const snippet = normalizeText(
      node.querySelector("[data-test-id='snippet']")?.text
      || node.querySelector(".snippet")?.text
      || node.querySelector("p")?.text
      || "",
    );
    const imageUrl = normalizeSearchResultImage(
      absoluteUrl(
        startUrl,
        pickSearchResultImageCandidate(
          imageNode?.getAttribute("data-src"),
          imageNode?.getAttribute("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0],
          imageNode?.getAttribute("src"),
        ),
      ),
    );
    if (href.startsWith("http") && title) {
      items.push({
        href,
        title,
        snippet,
        domain: hostOf(href),
        image_url: imageUrl,
      });
    }
  }

  return dedupeSearchResults([
    ...items,
    ...extractEmbeddedSearchResults(html),
  ]);
}

async function searchBrave(query, env, runtime = createRuntimeContext()) {
  const url = `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
  const html = await fetchText(url, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    readerFallback: false,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  const root = parseHtml(html);
  const items = [];

  for (const node of root.querySelectorAll("[data-type='web']").slice(0, 20)) {
    const anchor = node.querySelector("a[href^='http']");
    const href = anchor?.getAttribute("href") || "";
    const imageNode = node.querySelector("img[src], img[data-src]");
    const title = normalizeText(
      node.querySelector(".title")?.text
      || anchor?.getAttribute("title")
      || anchor?.text
      || "",
    );
    const snippet = normalizeText(
      node.querySelector(".snippet")?.text
      || node.querySelector(".description")?.text
      || node.text
      || "",
    );
    const imageUrl = normalizeSearchResultImage(
      absoluteUrl(
        url,
        pickSearchResultImageCandidate(
          imageNode?.getAttribute("data-src"),
          imageNode?.getAttribute("src"),
        ),
      ),
    );
    if (href.startsWith("http") && title) {
      items.push({
        href,
        title,
        snippet,
        domain: hostOf(href),
        image_url: imageUrl,
      });
    }
  }

  return dedupeSearchResults([
    ...items,
    ...extractBraveProductResults(html),
    ...extractEmbeddedSearchResults(html),
  ]);
}

function extractBraveProductResults(html) {
  const text = String(html || "");
  if (!text) {
    return [];
  }
  const items = [];
  const blocks = text.match(/product:\{type:"Product"[\s\S]{0,2600}?\}\s*,\s*product_cluster:/giu) || [];

  for (const block of blocks) {
    const title = normalizeText(extractFirstMatch(block, [
      /product:\{type:"Product",name:"([^"]{4,260})"/iu,
    ]).replace(/\\"/g, "\""));
    const href = decodeEmbeddedUrl(extractFirstMatch(block, [
      /offers:\[\{url:"(https?:\/\/[^"]+)"/iu,
      /url:"(https?:\/\/[^"]+)"/iu,
    ]));
    const priceValue = parsePrice(extractFirstMatch(block, [
      /product:\{type:"Product"[\s\S]{0,800}?price:"?([\d.]+)"?/iu,
      /offers:\[\{url:"https?:\/\/[^"]+",priceCurrency:"[A-Z]+",price:"?([\d.]+)"?/iu,
    ]));
    const imageUrl = normalizeSearchResultImage(decodeEmbeddedUrl(extractFirstMatch(block, [
      /product:\{type:"Product"[\s\S]{0,1200}?thumbnail:\{src:"(https?:\/\/[^"]+)"/iu,
      /product:\{type:"Product"[\s\S]{0,1200}?thumbnail:\{[^}]*original:"(https?:\/\/[^"]+)"/iu,
      /thumbnail:\{src:"(https?:\/\/[^"]+)"/iu,
    ])));
    if (!href.startsWith("http") || !title) {
      continue;
    }
    items.push({
      href,
      title,
      snippet: priceValue != null ? `Цена ${priceValue} ₽` : "",
      domain: hostOf(href),
      image_url: imageUrl,
    });
  }

  return dedupeSearchResults(items);
}

async function searchDuckDuckGoHtml(query, env, runtime = createRuntimeContext()) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=ru-ru`;
  const html = await fetchText(url, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  if (/anomaly-modal__title|bots use duckduckgo too|confirm this search was made by a human/iu.test(html)) {
    throw new Error("duckduckgo_challenge");
  }
  const root = parseHtml(html);
  const items = [];

  for (const node of root.querySelectorAll(".result")) {
    const anchor = node.querySelector(".result__a");
    const snippetNode = node.querySelector(".result__snippet");
    const imageNode = node.querySelector("img[src], img[data-src], img[srcset]");
    const visibleUrl = normalizeText(
      node.querySelector(".result__url")?.text
      || node.querySelector(".result__extras__url")?.text
      || "",
    );
    const href = unwrapDuckDuckGoUrl(anchor?.getAttribute("href") || "")
      || (/^[\w.-]+\.[a-z]{2,}\/.+/i.test(visibleUrl) ? `https://${visibleUrl}` : "");
    const title = normalizeText(anchor?.text || "");
    const snippet = normalizeText(snippetNode?.text || node.text || "");
    const imageUrl = normalizeSearchResultImage(
      absoluteUrl(
        url,
        pickSearchResultImageCandidate(
          imageNode?.getAttribute("data-src"),
          imageNode?.getAttribute("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0],
          imageNode?.getAttribute("src"),
        ),
      ),
    );
    if (href.startsWith("http") && title) {
      items.push({
        href,
        title,
        snippet,
        domain: hostOf(href),
        image_url: imageUrl,
      });
    }
  }

  return dedupeSearchResults(items);
}

async function searchDuckDuckGoReader(query, env, runtime = createRuntimeContext()) {
  const sourceUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=ru-ru`;
  const markdown = await fetchReaderText(sourceUrl, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  if (!markdown) {
    return [];
  }
  if (/bots use duckduckgo too|confirm this search was made by a human/iu.test(markdown)) {
    return [];
  }

  const items = [];
  const rawMarkdown = String(markdown);
  const blockPattern = /^## \[(.+?)\]\((https?:\/\/[\s\S]*?)\)\s*([\s\S]*?)(?=\n## |\n*$)/gmu;
  for (const match of rawMarkdown.matchAll(blockPattern)) {
    const title = normalizeText(String(match[1] || "").replace(/[*_`]+/g, " "));
    const href = unwrapDuckDuckGoUrl(String(match[2] || "").replace(/\s+/g, ""));
    if (!href.startsWith("http") || !title) {
      continue;
    }
    const snippet = normalizeText(
      String(match[3] || "")
        .replace(/\[!\[[\s\S]*?]\([\s\S]*?\)]\([\s\S]*?\)/g, " ")
        .replace(/\[([^\]]+)]\((https?:\/\/[\s\S]*?)\)/g, " $1 ")
        .replace(/[*_#>`-]+/g, " ")
        .replace(/\s+/g, " "),
    );
    items.push({
      href,
      title,
      snippet: snippet.slice(0, 320),
      domain: hostOf(href),
    });
  }

  if (!items.length) {
    const linePattern = /## \[(.+?)\]\((https?:\/\/[^\s)]+)\)/gmu;
    for (const match of rawMarkdown.matchAll(linePattern)) {
      const title = normalizeText(String(match[1] || "").replace(/[*_`]+/g, " "));
      const href = unwrapDuckDuckGoUrl(String(match[2] || "").replace(/\s+/g, ""));
      if (!href.startsWith("http") || !title) {
        continue;
      }
      items.push({
        href,
        title,
        snippet: "",
        domain: hostOf(href),
      });
    }
  }

  return dedupeSearchResults(items);
}

async function searchDuckDuckGoLite(query, env, runtime = createRuntimeContext()) {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}&kl=ru-ru`;
  const html = await fetchText(url, env, runtime, {
    cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
    timeoutMs: discoveryTimeoutMs(runtime),
  });
  if (/anomaly-modal__title|bots use duckduckgo too|confirm this search was made by a human/iu.test(html)) {
    throw new Error("duckduckgo_challenge");
  }
  const root = parseHtml(html);
  const items = [];

  for (const anchor of root.querySelectorAll("a")) {
    const href = unwrapDuckDuckGoUrl(anchor.getAttribute("href") || "");
    const title = normalizeText(anchor.text || "");
    if (!href.startsWith("http") || title.length < 4) {
      continue;
    }
    items.push({
      href,
      title,
      snippet: "",
      domain: hostOf(href),
    });
  }

  return dedupeSearchResults(items);
}

async function searchMarketplaceHtml({
  env,
  runtime = createRuntimeContext(),
  source,
  url,
  query = "",
  linkPatterns,
  domainFilter,
  normalized = null,
  topK = 8,
}) {
  const allowReaderFallbackInFast = source === "yandex_market" || source === "ozon" || source === "runet";
  try {
    const html = await fetchText(url, env, runtime, {
      cacheSeconds: ["ozon", "yandex_market"].includes(source) ? 0 : 600,
      readerFallback: false,
      headers: marketplaceRequestHeaders(source, url, query),
    });
    if (!html || looksBlockedHtml(html)) {
      if (getSearchProfile(runtime).id === "fast" && !allowReaderFallbackInFast) {
        return [];
      }
      const mirrored = await fetchReaderText(url, env, runtime, { cacheSeconds: 600 });
      if (!mirrored) {
        return [];
      }
      return extractOffersFromReaderTextWithGroq(env, {
        source,
        url,
        normalized,
        text: mirrored,
        topK,
      });
    }
    const root = parseHtml(html);
    const directOffers = dedupeOffers([
      ...(source === "yandex_market" ? extractYandexMarketEntityOffers(html, url, buildYandexPictureMap(html)) : []),
      ...(source === "yandex_market" ? extractYandexMarketSnippetOffers(root, url) : []),
      ...(source === "ozon" ? extractOzonDataStateOffers(root, url) : []),
      ...(source === "ozon" ? extractOzonSearchOffers(html, url) : []),
      ...(source === "ozon" ? extractOzonWidgetOffers(root, url) : []),
      ...extractSearchCards(root, url, source, linkPatterns, domainFilter),
      ...(source === "yandex_market" ? extractYandexMarketSearchOffers(html, url) : []),
    ]);
    if (directOffers.length) {
      return directOffers;
    }

    const mirrored = await fetchReaderText(url, env, runtime, { cacheSeconds: 600 });
    if (!mirrored) {
      return [];
    }
    return extractOffersFromReaderTextWithGroq(env, {
      source,
      url,
      normalized,
      text: mirrored,
      topK,
    });
  } catch {
    if (getSearchProfile(runtime).id === "fast" && !allowReaderFallbackInFast) {
      return [];
    }
    const mirrored = await fetchReaderText(url, env, runtime, { cacheSeconds: 600 });
    if (!mirrored) {
      return [];
    }
    return extractOffersFromReaderTextWithGroq(env, {
      source,
      url,
      normalized,
      text: mirrored,
      topK,
    });
  }
}

async function searchMarketplaceViaBrowserRun({
  env,
  runtime = createRuntimeContext(),
  source,
  query,
  normalized = null,
  topK = 8,
}) {
  if (!browserRunEnabled(env, source)) {
    return [];
  }

  const url = browserSearchUrlForSource(source, query);
  if (!url) {
    return [];
  }

  const artifacts = await memoizeRuntimePromise(
    runtime.browserCache,
    JSON.stringify(["browser-run", source, url, topK]),
    async () => {
      const browser = await launchBrowserRun(env.BROWSER, { keep_alive: 15_000 });
      try {
        const context = await browser.newContext(BROWSER_CONTEXT_OPTIONS);
        await context.route("**/*", (route) => {
          const type = route.request().resourceType();
          if (["media", "font"].includes(type)) {
            return route.abort();
          }
          return route.continue();
        }).catch(() => {});
        const page = await context.newPage();
        const responsePayloads = [];
        const profile = getSearchProfile(runtime);
        const responseCaptureLimit = profile.id === "deep" ? BROWSER_RESPONSE_CAPTURE_LIMIT : 16;
        const fastMarketplaceScrollSteps = source === "ozon"
          ? 8
          : source === "yandex_market"
            ? 3
            : 2;
        const fastMarketplaceSettleMs = source === "ozon"
          ? 6200
          : source === "yandex_market"
            ? 2800
            : 1800;
        const scrollSteps = profile.id === "deep" ? BROWSER_RUN_SCROLL_STEPS : fastMarketplaceScrollSteps;
        const settleMs = profile.id === "deep" ? BROWSER_RUN_SETTLE_MS : fastMarketplaceSettleMs;

        page.on("response", async (response) => {
          if (responsePayloads.length >= responseCaptureLimit) {
            return;
          }
          const responseUrl = response.url();
          const contentType = String(response.headers()["content-type"] || "");
          if (response.status() >= 400 || !browserResponseLooksUseful(source, responseUrl, contentType)) {
            return;
          }
          try {
            const text = await response.text();
            if (text) {
              responsePayloads.push({
                url: responseUrl,
                text: text.slice(0, contentType.includes("json") ? 1_200_000 : 420_000),
                contentType,
              });
            }
          } catch {
            // ignore unreadable response bodies
          }
        });

        await page.goto(url, { waitUntil: "domcontentloaded", timeout: BROWSER_RUN_TIMEOUT_MS });
        const waitSelector = source === "ozon"
          ? "a[href*='/product/'], a[href*='/context/detail/']"
          : source === "yandex_market"
            ? "a[href*='/card/'], a[href*='/product--'], a[href*='/p/'], a[href*='/offer/']"
            : source === "wildberries"
              ? "a[href*='/detail.aspx']"
              : "";
        if (waitSelector) {
          await page.waitForSelector(waitSelector, {
            timeout: Math.min(6000, Math.max(2200, settleMs + 1500)),
          }).catch(() => {});
        }
        await page.waitForTimeout(settleMs);

        for (let step = 0; step < scrollSteps; step += 1) {
          await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.85));
          await page.waitForTimeout(450);
        }

        const domCards = await page.evaluate((activeSource) => {
          const sourceSelectors = {
            ozon: "a[href*='/product/'], a[href*='/context/detail/']",
            yandex_market: "a[href*='/card/'], a[href*='/product--'], a[href*='/p/'], a[href*='/offer/']",
            wildberries: "a[href*='/detail.aspx']",
          };
          const selector = sourceSelectors[activeSource] || "a[href]";
          const nodes = Array.from(document.querySelectorAll(selector)).slice(0, 160);
          const seen = new Set();
          const cards = [];

          for (const anchor of nodes) {
            const href = anchor.href || anchor.getAttribute("href") || "";
            if (!href || seen.has(href)) continue;
            seen.add(href);
            const card = anchor.closest("article, li, [data-widget], [data-index], [class*='tile'], [class*='card'], [class*='snippet']") || anchor.parentElement || anchor;
            const image = card?.querySelector("img");
            const titleNode = card?.querySelector("h1, h2, h3, h4, strong, [aria-label], [title]");
            const priceNode = card?.querySelector("[class*='price'], [data-auto*='price'], [data-testid*='price']");
            const srcset = image?.getAttribute("srcset") || image?.getAttribute("data-srcset") || "";
            const srcsetCandidate = srcset
              .split(",")
              .map((part) => part.trim().split(/\s+/)[0])
              .find(Boolean) || "";
            cards.push({
              href,
              title: (
                anchor.getAttribute("title")
                || anchor.getAttribute("aria-label")
                || image?.getAttribute("alt")
                || titleNode?.textContent
                || anchor.textContent
                || ""
              ).trim(),
              image: pickSearchResultImageCandidate(
                image?.getAttribute("data-src-hq"),
                image?.getAttribute("data-src"),
                srcsetCandidate,
                image?.currentSrc,
                image?.src,
                image?.getAttribute("src"),
              ),
              priceText: (priceNode?.textContent || "").trim(),
              text: (card?.innerText || anchor.innerText || "").trim().slice(0, 1200),
              html: (card?.outerHTML || anchor.outerHTML || "").slice(0, 12000),
            });
          }
          return cards;
        }, source).catch(() => []);

        const title = await page.title().catch(() => "");
        const bodyText = await page.locator("body").innerText().catch(() => "");
        const html = await page.content();

        return {
          finalUrl: page.url(),
          title,
          bodyText,
          html,
          domCards,
          responsePayloads,
        };
      } finally {
        await browser.close().catch(() => {});
      }
    },
  ).catch(() => null);

  if (!artifacts) {
    return [];
  }

  const baseUrl = artifacts.finalUrl || url;
  const offers = dedupeOffers([
    ...normalizeMarketplaceBrowserDomCards(source, artifacts.domCards || [], baseUrl),
    ...extractMarketplaceBrowserHtmlOffers(source, artifacts.html, baseUrl),
    ...extractMarketplaceBrowserPayloadOffers(source, artifacts.responsePayloads || [], baseUrl),
  ]);
  const blockedSnapshot = `${artifacts.title || ""} ${artifacts.bodyText || ""} ${artifacts.html || ""}`;
  if (looksBlockedHtml(blockedSnapshot) && !offers.length) {
    return [];
  }
  const finalOffers = normalizeOffersFromBrowserArtifacts(source, offers, artifacts.bodyText || "");
  return normalized ? sanitizeOffers(source, finalOffers, normalized).slice(0, topK * 2) : finalOffers.slice(0, topK * 2);
}

async function searchRunetRetailerViaBrowserRun({
  env,
  runtime = createRuntimeContext(),
  retailer,
  query,
  normalized = null,
  topK = 8,
}) {
  if (!env?.ENABLE_BROWSER_RUN || env.ENABLE_BROWSER_RUN !== "true" || !env?.BROWSER || !retailer || !query) {
    return [];
  }

  const url = retailer.buildUrl(query);
  if (!url) {
    return [];
  }

  const artifacts = await memoizeRuntimePromise(
    runtime.browserCache,
    JSON.stringify(["runet-browser-run", retailer.host, url, topK]),
    async () => {
      const browser = await launchBrowserRun(env.BROWSER, { keep_alive: 12_000 });
      try {
        const context = await browser.newContext(BROWSER_CONTEXT_OPTIONS);
        await context.route("**/*", (route) => {
          const type = route.request().resourceType();
          if (["media", "font"].includes(type)) {
            return route.abort();
          }
          return route.continue();
        }).catch(() => {});
        const page = await context.newPage();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 18_000 });
        if (retailer.waitSelector) {
          await page.waitForSelector(retailer.waitSelector, { timeout: 6500 }).catch(() => {});
        }
        await page.waitForTimeout(1600);
        for (let step = 0; step < 3; step += 1) {
          await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.85));
          await page.waitForTimeout(380);
        }

        const cards = await page.evaluate((anchorSelector) => {
          const seen = new Set();
          const out = [];
          const anchors = Array.from(document.querySelectorAll(anchorSelector || "a[href]")).slice(0, 120);
          for (const anchor of anchors) {
            const href = anchor.href || anchor.getAttribute("href") || "";
            if (!href || seen.has(href)) continue;
            seen.add(href);
            const card = anchor.closest(
              "article, li, [data-product-id], [data-id], [class*='product'], [class*='catalog-card'], [class*='card'], [class*='tile'], [class*='snippet']",
            ) || anchor.parentElement || anchor;
            const image = card?.querySelector("img");
            const titleNode = card?.querySelector("h1, h2, h3, h4, [class*='title'], [class*='name'], [aria-label]");
            const priceNode = card?.querySelector("[class*='price'], [data-price], [itemprop='price']");
            const srcset = image?.getAttribute("srcset") || image?.getAttribute("data-srcset") || "";
            const srcsetCandidate = srcset
              .split(",")
              .map((part) => part.trim().split(/\s+/)[0])
              .find(Boolean) || "";
            const text = (card?.innerText || anchor.innerText || "").trim().slice(0, 1200);
            // Если в карточке явно "нет в наличии" — пропустим
            if (/нет в наличии|товар закончился|товар недоступен|снят с продажи|архив|только под заказ/i.test(text)) {
              continue;
            }
            out.push({
              href,
              title: (
                anchor.getAttribute("title")
                || anchor.getAttribute("aria-label")
                || image?.getAttribute("alt")
                || titleNode?.textContent
                || anchor.textContent
                || ""
              ).trim().slice(0, 220),
              image: (
                image?.getAttribute("data-src-hq")
                || image?.getAttribute("data-src")
                || srcsetCandidate
                || image?.currentSrc
                || image?.src
                || image?.getAttribute("src")
                || ""
              ),
              priceText: (priceNode?.textContent || "").trim(),
              text,
            });
          }
          return out;
        }, retailer.cardAnchor).catch(() => []);

        const title = await page.title().catch(() => "");
        const bodyText = await page.locator("body").innerText().catch(() => "");
        return {
          finalUrl: page.url(),
          title,
          bodyText,
          cards,
        };
      } finally {
        await browser.close().catch(() => {});
      }
    },
  ).catch(() => null);

  if (!artifacts || !artifacts.cards?.length) {
    return [];
  }
  const blockedSnapshot = `${artifacts.title || ""} ${artifacts.bodyText || ""}`;
  if (looksBlockedHtml(blockedSnapshot)) {
    return [];
  }

  const baseUrl = artifacts.finalUrl || url;
  const offers = [];
  const seen = new Set();
  for (const card of artifacts.cards) {
    const absolute = absoluteUrl(baseUrl, card.href || "");
    if (!absolute || !absolute.startsWith("http")) continue;
    const host = hostOf(absolute);
    if (!isRunetHost(host) || !belongsToSameCommercialSite(retailer.host, host)) continue;
    if (isBlockedRunetProductUrl(absolute)) continue;
    if (!looksLikeRunetProductPath(pathnameOf(absolute))) continue;
    const key = canonicalOfferUrl({ source: "runet", url: absolute });
    if (!key || seen.has(key)) continue;

    const rawTitle = normalizeText(card.title || titleFromMarketplaceUrl("runet", absolute));
    const title = normalizeMarketplaceResultTitle("runet", rawTitle, card.text || "");
    if (!title || title.length < 6 || isLowSignal(title)) continue;

    const price = parseRubPrice(card.priceText || "")
      ?? extractSourceSpecificPrice("runet", card.priceText || "")
      ?? parseRubPrice(card.text || "")
      ?? null;
    const imageUrl = normalizeOfferImageUrl(
      "runet",
      absolute,
      absoluteUrl(baseUrl, card.image || ""),
      { title, snippet: card.text || "" },
    );

    seen.add(key);
    offers.push({
      source: "runet",
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      // У карточек в search-выдаче розничных сетей наличие подразумевается,
      // но "нет в наличии" мы уже отфильтровали в DOM-evaluate выше.
      in_stock: true,
      availability_text: "В наличии",
      delivery_text: null,
      source_domain: host,
      snippet: chooseOfferSnippet(card.text || "", title),
    });
  }

  const final = normalizeOffersFromBrowserArtifacts("runet", dedupeOffers(offers), artifacts.bodyText || "");
  return normalized ? sanitizeOffers("runet", final, normalized).slice(0, topK * 2) : final.slice(0, topK * 2);
}

async function searchMarketplaceViaSearchEngineBrowserRun({
  env,
  runtime = createRuntimeContext(),
  source,
  query,
  engine = "brave",
  normalized = null,
  topK = 8,
}) {
  if (!browserRunEnabled(env, source)) {
    return [];
  }
  const url = engine === "brave"
    ? `https://search.brave.com/search?q=${encodeURIComponent(String(query || "").trim())}&source=web`
    : `https://www.bing.com/search?q=${encodeURIComponent(String(query || "").trim())}&setlang=ru-RU&cc=ru`;
  const domainMatcher = source === "ozon"
    ? ((href) => {
      const host = hostOf(href);
      const path = pathnameOf(href);
      return host.includes("ozon.ru") && (/\/product\/|\/context\/detail\//iu.test(path));
    })
    : source === "runet"
      ? ((href) => {
        const host = hostOf(href);
        return isRunetHost(host) && !MARKETPLACE_DOMAINS.some((domain) => host.includes(domain));
      })
      : null;
  if (!domainMatcher) {
    return [];
  }

  try {
    const browser = await launchBrowserRun(env.BROWSER, { keep_alive: 15_000 });
    try {
      const context = await browser.newContext(BROWSER_CONTEXT_OPTIONS);
      await context.route("**/*", (route) => {
        const type = route.request().resourceType();
        if (["media", "font"].includes(type)) {
          return route.abort();
        }
        return route.continue();
      }).catch(() => {});
      const page = await context.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: BROWSER_RUN_TIMEOUT_MS });
      const waitSelector = engine === "bing"
        ? "li.b_algo a[href], li[data-bm] a[href], ol#b_results a[href]"
        : "[data-type='web'] a[href], .snippet a[href], .result a[href]";
      await page.waitForSelector(waitSelector, {
        timeout: 6_000,
      }).catch(() => {});
      await page.waitForTimeout(2200);

      const domCards = await page.evaluate((activeEngine) => {
        const selectors = activeEngine === "bing"
          ? ["li.b_algo", "li[data-bm]", "ol#b_results > li"]
          : ["[data-type='web']", ".snippet", ".result", ".search-results__item", "[class*='card']"];
        const seen = new Set();
        const cards = [];
        const nodes = selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)));
        for (const node of nodes.slice(0, 120)) {
          const anchor = node.querySelector("h2 a[href], h3 a[href], a[href]");
          const href = anchor.href || anchor.getAttribute("href") || "";
          if (!href || seen.has(href)) continue;
          seen.add(href);
          const image = node?.querySelector("img");
          const titleNode = node?.querySelector("h1, h2, h3, h4, strong, [aria-label], [title], .title");
          const snippetNode = node?.querySelector(".b_caption, .snippet, .description, p, [class*='snippet'], [class*='description']");
          const srcset = image?.getAttribute("srcset") || image?.getAttribute("data-srcset") || "";
          const srcsetCandidate = srcset
            .split(",")
            .map((part) => part.trim().split(/\s+/)[0])
            .find(Boolean) || "";
          cards.push({
            href,
            title: (
              anchor.getAttribute("title")
              || anchor.getAttribute("aria-label")
              || titleNode?.textContent
              || anchor.textContent
              || ""
            ).trim(),
            image: pickSearchResultImageCandidate(
              image?.getAttribute("data-src-hq"),
              image?.getAttribute("data-src"),
              srcsetCandidate,
              image?.currentSrc,
              image?.src,
              image?.getAttribute("src"),
            ),
            snippet: (snippetNode?.textContent || node?.innerText || "").trim().slice(0, 1200),
          });
        }
        return cards;
      }, engine).catch(() => []);
      const html = await page.content().catch(() => "");
      const title = await page.title().catch(() => "");

      const searchResults = domCards
        .map((card) => ({
          href: String(card?.href || ""),
          title: normalizeText(card?.title || ""),
          snippet: normalizeText(card?.snippet || ""),
          domain: hostOf(card?.href || ""),
          image_url: normalizeSearchResultImage(card?.image || ""),
        }))
        .filter((item) => item.href.startsWith("http") && item.title)
        .filter((item) => domainMatcher(item.href));
      const embeddedSearchResults = extractEmbeddedSearchResults(html)
        .filter((item) => item.href.startsWith("http") && item.title)
        .filter((item) => domainMatcher(item.href));

      const structuredOffers = source === "ozon" && engine === "brave"
        ? extractBraveProductResults(html).filter((offer) => domainMatcher(offer?.url || ""))
        : [];

      const fallbackOffers = dedupeSearchResults([...searchResults, ...embeddedSearchResults])
        .map((item) => fallbackOfferFromSearchResult(item, source))
        .filter(Boolean);

      const offers = dedupeOffers([...structuredOffers, ...fallbackOffers]);
      if (looksBlockedHtml(`${title} ${html}`) && !offers.length) {
        return [];
      }
      return normalized ? sanitizeOffers(source, offers, normalized).slice(0, topK * 2) : offers.slice(0, topK * 2);
    } finally {
      await browser.close().catch(() => {});
    }
  } catch {
    return [];
  }
}

function browserRunEnabled(env, source) {
  return env?.ENABLE_BROWSER_RUN === "true" && Boolean(env?.BROWSER) && BROWSER_RUN_SOURCES.has(source);
}

function browserSearchUrlForSource(source, query) {
  const encodedQuery = encodeURIComponent(String(query || "").trim());
  if (!encodedQuery) {
    return "";
  }
  if (source === "ozon") {
    return `https://www.ozon.ru/search/?from_global=true&deny_category_prediction=true&__rr=1&text=${encodedQuery}`;
  }
  if (source === "yandex_market") {
    return `https://m.market.yandex.ru/search?text=${encodedQuery}`;
  }
  if (source === "wildberries") {
    return `https://www.wildberries.ru/catalog/0/search.aspx?search=${encodedQuery}`;
  }
  return "";
}

function browserResponseLooksUseful(source, url, contentType) {
  const host = hostOf(url);
  const path = pathnameOf(url);
  if (!host) {
    return false;
  }
  if (source === "wildberries") {
    return host.includes("wb")
      && (contentType.includes("json") || /search|catalog|card|detail/i.test(path));
  }
  if (source === "yandex_market") {
    return (host.includes("market.yandex.ru") || host.includes("yandex"))
      && (
        contentType.includes("json")
        || /apiary|search|product|offer|entity|api\/|widget|fragment/i.test(path)
      );
  }
  if (source === "ozon") {
    return host.includes("ozon.ru")
      && (
        contentType.includes("json")
        || /composer-api|page\/json|product|search|api|widget|state|graphql/i.test(path)
      );
  }
  return false;
}

function extractMarketplaceBrowserHtmlOffers(source, html, baseUrl) {
  const root = parseHtml(String(html || ""));
  if (source === "yandex_market") {
    return dedupeOffers([
      ...extractYandexMarketEntityOffers(html, baseUrl, buildYandexPictureMap(html)),
      ...extractYandexMarketSnippetOffers(root, baseUrl),
      ...extractYandexMarketSearchOffers(html, baseUrl),
      ...extractSearchCards(root, baseUrl, source, ["/card/", "/product--", "/p/", "/offer/"], (href) => {
        const host = hostOf(href);
        return host.includes("market.yandex.ru") || host.includes("yandex.market");
      }),
    ]);
  }
  if (source === "ozon") {
    return dedupeOffers([
      ...extractOzonDataStateOffers(root, baseUrl),
      ...extractOzonSearchOffers(html, baseUrl),
      ...extractOzonWidgetOffers(root, baseUrl),
      ...extractSearchCards(root, baseUrl, source, ["/product/", "/context/detail/"], (href) => hostOf(href).includes("ozon.ru")),
    ]);
  }
  if (source === "wildberries") {
    return dedupeOffers(
      extractSearchCards(root, baseUrl, source, ["/detail.aspx"], (href) => hostOf(href).includes("wildberries.ru")),
    );
  }
  return [];
}

function extractMarketplaceBrowserPayloadOffers(source, payloads, baseUrl) {
  const offers = [];
  for (const payload of payloads || []) {
    const text = String(payload?.text || "");
    if (!text) continue;
    if (source === "wildberries") {
      const parsed = safeJsonParse(text);
      if (parsed) {
        offers.push(...offersFromWildberriesPayload(parsed));
      }
      continue;
    }
    if (source === "yandex_market") {
      offers.push(...extractYandexMarketSearchOffers(text, baseUrl));
      offers.push(...extractMarketplaceStructuredPayloadOffers(source, text, baseUrl));
      continue;
    }
    if (source === "ozon") {
      offers.push(...extractOzonApiCatalogOffers(text, baseUrl));
      offers.push(...extractOzonSearchOffers(text, baseUrl));
      offers.push(...extractMarketplaceStructuredPayloadOffers(source, text, baseUrl));
    }
  }
  return dedupeOffers(offers);
}

function normalizeOffersFromBrowserArtifacts(source, offers, bodyText) {
  const normalizedBody = normalizeText(bodyText || "");
  return offers.map((offer) => {
    if (typeof offer.in_stock === "boolean") {
      return offer;
    }
    const inStock = extractAvailabilityFlag(
      `${offer.availability_text || ""} ${offer.delivery_text || ""} ${offer.snippet || ""}`,
    );
    return {
      ...offer,
      in_stock: inStock ?? offer.in_stock ?? null,
      availability_text: offer.availability_text || (inStock === true ? "В наличии" : (
        normalizedBody && /нет в наличии|sold out|out of stock/i.test(normalizedBody) ? "Нет в наличии" : null
      )),
    };
  });
}

function normalizeMarketplaceBrowserDomCards(source, cards, baseUrl) {
  const offers = [];
  const seen = new Set();
  for (const item of cards || []) {
    const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, item?.href || ""));
    if (!absolute || seen.has(absolute)) {
      continue;
    }
    const title = normalizeMarketplaceResultTitle(
      source,
      item?.title || titleFromMarketplaceUrl(source, absolute),
      `${item?.text || ""} ${item?.html || ""}`,
    );
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }
    const text = normalizeText(item?.text || "");
    const cardHtml = String(item?.html || "");
    const price = parseRubPrice(String(item?.priceText || ""))
      ?? extractSourceSpecificPrice(source, cardHtml)
      ?? extractSourceSpecificPrice(source, String(item?.text || ""))
      ?? null;
    const inStock = extractAvailabilityFlag(`${text} ${cardHtml}`) ?? (price != null ? true : null);
    const availabilityText = extractAvailabilityText(`${text} ${cardHtml}`) || (inStock === true ? "В наличии" : null);
    if (inStock !== true) {
      continue;
    }
    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: normalizeOfferImageUrl(
        source,
        absolute,
        item?.image || extractSourceSpecificImage(source, cardHtml, absolute) || null,
      ),
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: true,
      availability_text: availabilityText,
      delivery_text: extractDeliveryText(text),
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(text, title),
    });
  }
  return dedupeOffers(offers);
}

function extractOzonSearchOffers(html, baseUrl) {
  const source = "ozon";
  const text = String(html || "");
  if (!text) {
    return [];
  }

  const offers = [];
  const seen = new Set();
  const hrefPattern = /(?:href=|"(?:link|url|action|seoUrl|canonicalUrl)"\s*:\s*)"?((?:https?:\/\/www\.ozon\.ru)?(?:\\\/|\/)product(?:\\\/|\/)[^"?#]+(?:\\\/|\/)?)/giu;

  for (const match of text.matchAll(hrefPattern)) {
    const absolute = absoluteUrl(baseUrl, decodeHtmlLikeText(match[1] || ""));
    if (!absolute || seen.has(absolute) || !pathnameOf(absolute).includes("/product/")) {
      continue;
    }

    const sliceStart = Math.max(0, (match.index ?? 0) - 2400);
    const sliceEnd = Math.min(text.length, (match.index ?? 0) + 12000);
    const slice = text.slice(sliceStart, sliceEnd);
    const contextText = normalizeText(slice).slice(0, 420);
    const urlTitle = titleFromMarketplaceUrl(source, absolute);
    const rawTitle = extractFirstMatch(slice, [
      /alt="([^"]{6,260})"/iu,
      /"text"\s*:\s*"([^"]{6,260})"/iu,
      /"title"\s*:\s*"([^"]{6,260})"/iu,
      /"name"\s*:\s*"([^"]{6,260})"/iu,
      /"seoTitle"\s*:\s*"([^"]{6,260})"/iu,
      /aria-label="([^"]{6,260})"/iu,
    ]) || urlTitle;
    let title = normalizeMarketplaceResultTitle(source, rawTitle, contextText);
    if (
      urlTitle
      && (
        hasSuspiciousMixedScript(title)
        || /купить|доставк|ozon/iu.test(title)
        || fuzzyPhraseScore(repairMixedScriptText(title), repairMixedScriptText(urlTitle)) < 0.36
      )
    ) {
      title = normalizeMarketplaceResultTitle(source, urlTitle, contextText);
    }
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const price = extractSourceSpecificPrice(source, slice)
      ?? parseRubPrice(slice)
      ?? parsePrice(slice);
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      extractSourceSpecificImage(source, slice, absolute),
      { title, snippet: contextText },
    );
    const negativeOzon = /"inStock"\s*:\s*false|"isAvailable"\s*:\s*false|"isUnavailable"\s*:\s*true|"isOutOfStock"\s*:\s*true|"isStockless"\s*:\s*true|"shouldShowAddToCart"\s*:\s*false|"deliverySchema"\s*:\s*\{[^}]*"type"\s*:\s*"NotAvailable"|"availabilityState"\s*:\s*"NOT_AVAILABLE"|нет в наличии|товар закончился|товар недоступен|снят с продажи|архив|доставка\s+в\s+[а-яё\s-]{3,30}\s+недоступна|товар\s+не\s+достав/iu;
    const positiveOzon = /"inStock"\s*:\s*true|"isAvailable"\s*:\s*true|"availableInStore"\s*:\s*true|"shouldShowAddToCart"\s*:\s*true/iu;
    const availability = negativeOzon.test(slice)
      ? false
      : positiveOzon.test(slice)
        ? true
        : extractAvailabilityFlag(contextText);

    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: availability,
      availability_text: extractAvailabilityText(contextText)
        || (availability === true ? "В наличии" : availability === false ? "Нет в наличии" : null),
      delivery_text: extractDeliveryText(contextText),
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(title, contextText),
    });
  }

  return dedupeOffers(offers);
}

function extractOzonApiCatalogOffers(text, baseUrl) {
  const payload = parsePayloadJson(String(text || ""));
  if (!payload) {
    return [];
  }
  const catalog = payload?.catalog?.searchResultsV2;
  if (!isRecord(catalog)) {
    return [];
  }
  const offers = [];
  for (const group of Object.values(catalog)) {
    const items = Array.isArray(group?.items) ? group.items : [];
    for (const item of items) {
      const offer = offerFromOzonApiCatalogItem(item, baseUrl);
      if (offer) {
        offers.push(offer);
      }
    }
  }
  return dedupeOffers(offers);
}

function offerFromOzonApiCatalogItem(item, baseUrl) {
  if (!isRecord(item)) {
    return null;
  }
  const source = "ozon";
  const rawTitle = firstPayloadString(item, [
    "cellTrackingInfo.title",
    "title",
    "name",
    "mainTitle",
    "cellTrackingInfo.name",
  ]);
  const title = normalizeMarketplaceResultTitle(source, rawTitle, payloadContextText(item));
  if (!title || title.length < 6 || isLowSignal(title)) {
    return null;
  }
  const productId = firstPayloadString(item, [
    "cellTrackingInfo.id",
    "id",
    "productId",
  ]);
  const rawUrl = firstPayloadString(item, [
    "link",
    "url",
    "action.link",
    "action.url",
    "cellTrackingInfo.link",
  ]);
  const fallbackUrl = productId ? absoluteUrl(baseUrl, `/product/${slugifyTitle(title)}-${productId}/`) : "";
  const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, rawUrl || fallbackUrl));
  if (!absolute) {
    return null;
  }
  const contextText = payloadContextText(item);
  const rawPayloadText = (() => {
    try {
      return JSON.stringify(item);
    } catch {
      return contextText;
    }
  })();
  const price = extractPayloadPrice(item)
    ?? parseRubPrice(firstPayloadString(item, [
      "cellTrackingInfo.finalPrice",
      "cellTrackingInfo.price",
      "finalPrice",
      "price",
    ]))
    ?? extractSourceSpecificPrice(source, rawPayloadText)
    ?? extractSourceSpecificPrice(source, contextText)
    ?? null;
  const imageUrl = normalizeOfferImageUrl(
    source,
    absolute,
    extractPayloadImage(source, absolute, item)
      || extractSourceSpecificImage(source, rawPayloadText, absolute)
      || extractSourceSpecificImage(source, contextText, absolute)
      || null,
  );
  const inStock = extractPayloadAvailability(item, contextText, price);
  const availabilityText = firstPayloadString(item, [
    "availabilityText",
    "availability.text",
    "statusText",
  ]) || extractAvailabilityText(contextText);
  const deliveryText = firstPayloadString(item, [
    "deliveryText",
    "deliveryTimeText",
  ]) || extractDeliveryText(contextText);
  const rating = extractPayloadRating(item);
  const feedbacks = extractPayloadFeedbacks(item);
  const payloadSpecs = extractSpecsFromPayloadText(rawPayloadText);
  return {
    source,
    title: title.slice(0, 220),
    url: absolute,
    current_price: price,
    currency: "RUB",
    image_url: imageUrl,
    specs: compactObject({
      ...payloadSpecs,
      ...(rating != null ? { rating: String(rating) } : {}),
      ...(feedbacks != null ? { feedbacks: String(feedbacks) } : {}),
    }),
    brand: normalizeText(firstPayloadString(item, ["brand", "brand.name"]) || extractKnownBrand(title) || "") || null,
    in_stock: inStock,
    availability_text: availabilityText || (inStock === true ? "В наличии" : null),
    delivery_text: deliveryText || null,
    source_domain: hostOf(absolute),
    snippet: chooseOfferSnippet(
      firstPayloadString(item, ["subtitle", "description", "cellTrackingInfo.title"]),
      contextText,
    ),
  };
}

function extractOzonWidgetOffers(root, baseUrl) {
  const source = "ozon";
  const offers = [];
  const seen = new Set();
  const cards = root.querySelectorAll("div.widget-search-result-container [style*='grid-column-start'], [data-widget*='searchResults'] [style*='grid-column-start'], [data-widget*='searchResults'] a[href*='/product/']");

  for (const cardNode of cards.slice(0, 96)) {
    const card = cardNode.querySelector ? cardNode : null;
    const scope = card || cardNode;
    const anchor = scope.querySelector?.("a[href*='/product/'], a[href*='/context/detail/']") || (scope.rawTagName === "a" ? scope : null);
    const href = anchor?.getAttribute?.("href") || "";
    const absolute = absoluteUrl(baseUrl, href);
    if (!absolute || seen.has(absolute) || !/\/product\/|\/context\/detail\//iu.test(pathnameOf(absolute))) {
      continue;
    }

    const imageNode = scope.querySelector?.("img[src], img[data-src], img[srcset]");
    const title = normalizeMarketplaceResultTitle(
      source,
      normalizeText(
        imageNode?.getAttribute("alt")
          || anchor?.getAttribute("title")
          || anchor?.getAttribute("aria-label")
          || scope.querySelector?.("h1,h2,h3,h4,strong,b,span,p")?.text
          || anchor?.text
          || titleFromMarketplaceUrl(source, absolute)
          || "",
      ),
      normalizeText(scope.text || ""),
    );
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const scopeHtml = typeof scope.toString === "function" ? String(scope.toString()) : String(scope.text || "");
    const contextText = normalizeText(scope.text || "").slice(0, 320);
    const price = extractSourceSpecificPrice(source, scopeHtml)
      ?? parseRubPrice(contextText)
      ?? parsePrice(contextText);
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      imageNode?.getAttribute("src")
        || imageNode?.getAttribute("data-src")
        || imageNode?.getAttribute("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0]
        || extractSourceSpecificImage(source, scopeHtml, absolute)
        || null,
    );
    const widgetNegative = /"inStock"\s*:\s*false|"isAvailable"\s*:\s*false|"isUnavailable"\s*:\s*true|"shouldShowAddToCart"\s*:\s*false|нет в наличии|товар закончился|товар недоступен/iu.test(scopeHtml);
    const widgetPositive = /"inStock"\s*:\s*true|"isAvailable"\s*:\s*true|"shouldShowAddToCart"\s*:\s*true/iu.test(scopeHtml);
    const explicitAvailability = widgetNegative
      ? false
      : widgetPositive
        ? true
        : extractAvailabilityFlag(`${contextText} ${scopeHtml}`);

    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: explicitAvailability,
      availability_text: extractAvailabilityText(contextText)
        || (explicitAvailability === true ? "В наличии" : explicitAvailability === false ? "Нет в наличии" : null),
      delivery_text: extractDeliveryText(contextText),
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(title, contextText),
    });
  }

  return dedupeOffers(offers);
}

function extractOzonDataStateOffers(root, baseUrl) {
  const offers = [];
  const nodes = root.querySelectorAll(
    "[id*='state-searchResultsV2'][data-state], [id*='searchResultsV2'][data-state], [data-widget*='searchResultsV2'] [data-state]",
  );
  for (const node of nodes.slice(0, 72)) {
    const rawState = node.getAttribute("data-state") || "";
    if (!rawState) {
      continue;
    }
    offers.push(...extractMarketplaceStructuredPayloadOffers("ozon", rawState, baseUrl));
    const parsed = safeJsonParse(decodeHtmlLikeText(rawState));
    if (!parsed) {
      continue;
    }
    for (const stateNode of walkPayloadObjects(parsed, 900)) {
      const items = Array.isArray(stateNode?.items) ? stateNode.items : [];
      for (const item of items) {
        const offer = offerFromOzonStateItem(item, baseUrl);
        if (offer) {
          offers.push(offer);
        }
      }
    }
  }
  return dedupeOffers(offers);
}

function offerFromOzonStateItem(item, baseUrl) {
  if (!isRecord(item)) {
    return null;
  }
  const source = "ozon";
  const rawUrl = firstPayloadString(item, [
    "link",
    "url",
    "action.link",
    "action.url",
    "target.link",
    "target.url",
    "seoUrl",
    "canonicalUrl",
  ]);
  const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, rawUrl || ""));
  if (!absolute) {
    return null;
  }
  const title = normalizeMarketplaceResultTitle(
    source,
    firstPayloadString(item, [
      "title",
      "name",
      "cellTrackingInfo.title",
      "mainTitle",
      "accessibility.text",
      "subtitle",
    ]) || titleFromMarketplaceUrl(source, absolute),
    payloadContextText(item),
  );
  if (!title || title.length < 6 || isLowSignal(title)) {
    return null;
  }
  const contextText = payloadContextText(item);
  const rawPayloadText = (() => {
    try {
      return JSON.stringify(item);
    } catch {
      return contextText;
    }
  })();
  const price = extractPayloadPrice(item)
    ?? extractSourceSpecificPrice(source, rawPayloadText)
    ?? extractSourceSpecificPrice(source, contextText)
    ?? parseRubPrice(contextText)
    ?? null;
  const imageUrl = normalizeOfferImageUrl(
    source,
    absolute,
    extractPayloadImage(source, absolute, item)
      || extractSourceSpecificImage(source, rawPayloadText, absolute)
      || extractSourceSpecificImage(source, contextText, absolute)
      || null,
  );
  const inStock = extractPayloadAvailability(item, contextText, price);
  const availabilityText = firstPayloadString(item, [
    "availabilityText",
    "availability.text",
    "availability.label",
    "stockText",
    "statusText",
  ]) || extractAvailabilityText(contextText);
  const deliveryText = firstPayloadString(item, [
    "deliveryText",
    "deliveryTimeText",
    "shipment.text",
    "shipping.text",
  ]) || extractDeliveryText(contextText);
  const rating = extractPayloadRating(item);
  const feedbacks = extractPayloadFeedbacks(item);
  const payloadSpecsState = extractSpecsFromPayloadText(rawPayloadText);
  return {
    source,
    title: title.slice(0, 220),
    url: absolute,
    current_price: price,
    currency: "RUB",
    image_url: imageUrl,
    specs: compactObject({
      ...payloadSpecsState,
      ...(rating != null ? { rating: String(rating) } : {}),
      ...(feedbacks != null ? { feedbacks: String(feedbacks) } : {}),
    }),
    brand: normalizeText(firstPayloadString(item, ["brand", "brand.name", "sellerName"]) || extractKnownBrand(title) || "") || null,
    in_stock: inStock,
    availability_text: availabilityText || (inStock === true ? "В наличии" : null),
    delivery_text: deliveryText || null,
    source_domain: hostOf(absolute),
    snippet: chooseOfferSnippet(
      firstPayloadString(item, ["description", "subtitle", "subTitle"]),
      contextText,
    ),
  };
}

function extractYandexMarketSearchOffers(html, baseUrl) {
  const source = "yandex_market";
  const text = String(html || "");
  if (!text) {
    return [];
  }

  const pictureMap = buildYandexPictureMap(text);
  const seen = new Set();
  const offers = [];
  const root = parseHtml(text);
  const hrefPattern = /href="([^"]*(?:\/card\/|\/product--)[^"]+)"/giu;
  const jsonLdPattern = /"name":"([^"]{6,260})","offers":\{[\s\S]{0,600}?"(?:lowPrice|price)":("?)(\d[\d.]*)\2[\s\S]{0,600}?"url":"(https:\/\/market\.yandex\.ru\/(?:card|product--)[^"]+)"/giu;
  const toggleWishlistPattern = /"productId":(\d+),"skuId":"?([^",]+)"?[\s\S]{0,2600}?"title":"([^"]{6,260})"[\s\S]{0,1200}?"picture":"(https:\/\/[^"]+)"[\s\S]{0,800}?"price":\{"value":"(\d+)","currency":"RUR"/giu;
  const productEntityPattern = /"(\d+)":\{"id":\d+,"entity":"product"[\s\S]{0,2600}?"prices":\{"min":"(\d+)"[\s\S]{0,1400}?"slug":"([^"]+)"[\s\S]{0,1000}?"titles":\{"raw":"([^"]{6,260})"/giu;

  for (const offer of extractYandexMarketEntityOffers(text, baseUrl, pictureMap)) {
    if (!offer?.url || !offer?.title || seen.has(offer.url)) {
      continue;
    }
    seen.add(offer.url);
    offers.push(offer);
  }

  for (const match of text.matchAll(jsonLdPattern)) {
    const title = normalizeMarketplaceResultTitle(source, normalizeText(match[1] || ""));
    const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, match[4] || ""));
    if (!absolute || seen.has(absolute) || !title || title.length < 6 || isLowSignal(title)) {
      continue;
    }
    const sliceStart = Math.max(0, (match.index ?? 0) - 300);
    const sliceEnd = Math.min(text.length, (match.index ?? 0) + 1200);
    const slice = text.slice(sliceStart, sliceEnd);
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      extractFirstMatch(slice, [
        /"image":"(https:\/\/[^"]+)"/iu,
        /<meta itemProp="image" content="(https:\/\/[^"]+)"/iu,
        /"preview":"(https:\/\/[^"]+)"/iu,
      ]),
    );
    const price = parseRubPrice(String(match[3] || "")) ?? parsePrice(String(match[3] || ""));
    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: price != null ? true : null,
      availability_text: price != null ? "В наличии" : null,
      delivery_text: null,
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(title, normalizeText(slice).slice(0, 240)),
    });
  }

  for (const script of root.querySelectorAll("script[type='application/ld+json']").slice(0, 40)) {
    const parsed = safeJsonParse(script.text || "");
    if (!parsed) continue;
    for (const node of walkStructuredObjects(parsed)) {
      const rawUrl = String(node?.url || "");
      const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, rawUrl));
      if (!absolute || seen.has(absolute)) continue;
      const path = pathnameOf(absolute);
      if (!/\/card\/|\/product--/iu.test(path)) continue;
      const rawTitle = normalizeText(node?.name || node?.title || "");
      const title = normalizeMarketplaceResultTitle(source, rawTitle);
      if (!title || title.length < 6 || isLowSignal(title)) continue;
      const rawPrice = node?.offers?.lowPrice
        ?? node?.offers?.price
        ?? node?.offers?.highPrice
        ?? node?.price
        ?? null;
      const price = typeof rawPrice === "number"
        ? rawPrice
        : parseRubPrice(String(rawPrice || "")) ?? parsePrice(String(rawPrice || ""));
      const imageCandidate = Array.isArray(node?.image) ? node.image[0] : node?.image;
      const imageUrl = normalizeOfferImageUrl(source, absolute, imageCandidate || null);
      seen.add(absolute);
      offers.push({
        source,
        title: title.slice(0, 220),
        url: absolute,
        current_price: price,
        currency: "RUB",
        image_url: imageUrl,
        specs: {},
        brand: extractKnownBrand(title),
        in_stock: price != null ? true : null,
        availability_text: price != null ? "В наличии" : null,
        delivery_text: null,
        source_domain: hostOf(absolute),
        snippet: chooseOfferSnippet(title, normalizeText(node?.description || "").slice(0, 240)),
      });
    }
  }

  for (const match of text.matchAll(toggleWishlistPattern)) {
    const title = normalizeMarketplaceResultTitle(source, normalizeText(match[3] || ""));
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }
    const sliceStart = Math.max(0, (match.index ?? 0) - 1600);
    const sliceEnd = Math.min(text.length, (match.index ?? 0) + 2400);
    const slice = text.slice(sliceStart, sliceEnd);
    const rawHref = extractFirstMatch(slice, [
      /href="([^"]*\/card\/[^"]+)"/iu,
      /href="([^"]*\/product--[^"]+)"/iu,
    ]);
    const fallbackUrl = canonicalizeMarketplaceProductUrl(
      source,
      rawHref
        ? absoluteUrl(baseUrl, rawHref.replace(/&amp;/g, "&"))
        : absoluteUrl(baseUrl, `/product--${slugifyTitle(title)}/${match[1]}`),
    );
    if (!fallbackUrl || seen.has(fallbackUrl)) {
      continue;
    }
    // Проверяем явные негативные сигналы в окружающем JSON
    const wishlistUnavailable = /"isStockless":true|"isOutOfStock":true|"isUnavailable":true|"isArchived":true|"isAvailable":false|"inStock":false|"availableCount":0\b/iu.test(slice);
    const wishlistInStock = !wishlistUnavailable;
    seen.add(fallbackUrl);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: fallbackUrl,
      current_price: parsePrice(String(match[5] || "")),
      currency: "RUB",
      image_url: normalizeOfferImageUrl(source, fallbackUrl, match[4] || null),
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: wishlistInStock ? null : false,
      availability_text: wishlistUnavailable ? "Нет в наличии" : null,
      delivery_text: extractDeliveryText(slice),
      source_domain: hostOf(fallbackUrl),
      snippet: chooseOfferSnippet(title, normalizeText(slice).slice(0, 240)),
    });
  }

  for (const match of text.matchAll(productEntityPattern)) {
    const title = normalizeMarketplaceResultTitle(source, normalizeText(match[4] || ""));
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }
    const absolute = canonicalizeMarketplaceProductUrl(
      source,
      absoluteUrl(baseUrl, `/product--${match[3]}/${match[1]}`),
    );
    if (!absolute || seen.has(absolute)) {
      continue;
    }
    // Узкий slice: 100 + 900 chars — берём картинку/цену именно этого товара, не соседних
    const sliceStart = Math.max(0, (match.index ?? 0) - 100);
    const sliceEnd = Math.min(text.length, (match.index ?? 0) + 900);
    const slice = text.slice(sliceStart, sliceEnd);
    const pictureId = extractFirstMatch(slice, [
      /"skuAwarePictures":\["([^"]+)"/iu,
      /"pictures":\["([^"]+)"/iu,
    ]);
    const entityUnavailable = /"isStockless":true|"isOutOfStock":true|"isUnavailable":true|"isArchived":true|"isAvailable":false|"inStock":false|"availableCount":0\b/iu.test(slice);
    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: parsePrice(String(match[2] || "")),
      currency: "RUB",
      image_url: normalizeOfferImageUrl(
        source,
        absolute,
        (pictureId ? pictureMap.get(pictureId) : null)
          || extractSourceSpecificImage(source, slice, absolute)
          || null,
      ),
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: entityUnavailable ? false : null,
      availability_text: entityUnavailable ? "Нет в наличии" : null,
      delivery_text: null,
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(title, normalizeText(match[3] || "")),
    });
  }

  for (const match of text.matchAll(hrefPattern)) {
    const rawHref = String(match[1] || "").replace(/&amp;/g, "&");
    const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, rawHref));
    if (!absolute || seen.has(absolute)) {
      continue;
    }
    seen.add(absolute);

    // Уменьшаем slice до тесного контекста вокруг ссылки — иначе цепляем картинку/цену соседнего товара
    const start = Math.max(0, match.index - 280);
    const end = Math.min(text.length, match.index + 1200);
    const slice = text.slice(start, end);
    const title = normalizeMarketplaceResultTitle(
      source,
      extractFirstMatch(slice, [
        /alt="([^"]{6,220})"/iu,
        /aria-label="([^"]{6,220})"/iu,
        /"name":"([^"]{6,220})"/iu,
      ]) || titleFromMarketplaceUrl(source, absolute),
    );
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      extractFirstMatch(slice, [
        /src="(https:\/\/avatars\.mds\.yandex[^"]+)"/iu,
        /srcSet="(https:\/\/avatars\.mds\.yandex[^ ,"]+)/iu,
        /"image":"(https:\/\/[^"]+)"/iu,
        /"preview":"(https:\/\/[^"]+)"/iu,
      ]),
    );
    // Жёстко выбираем РЫНОЧНУЮ цену (не Яндекс Пэй cardPrice).
    // Игнорируем oldPrice, marketingPrice, cardPrice.
    const rawPrice = extractFirstMatch(slice, [
      /"finalPrice"\s*:\s*\{"currency":"RUR","value":(\d+)/iu,
      /"currentPrice"\s*:\s*\{"currency":"RUR","value":(\d+)/iu,
      /"lowPrice":(\d+)/iu,
      /"priceWithDiscount"\s*:\s*"(\d+)"/iu,
      /"price"\s*:\s*\{"currency":"RUR","value":(\d+)/iu,
    ]) || "";
    const price = parseRubPrice(rawPrice) ?? parsePrice(rawPrice);

    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: price != null ? true : null,
      availability_text: price != null ? "В наличии" : null,
      delivery_text: extractDeliveryText(slice),
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(title, normalizeText(slice).slice(0, 240)),
    });
  }

  return offers;
}

function buildYandexPictureMap(text) {
  const map = new Map();
  const decodedBodies = uniqueStrings([decodeHtmlLikeText(text), String(text || "")]).filter(Boolean);
  const patterns = [
    /"([A-Za-z0-9_-]{6,})":\{"id":"([A-Za-z0-9_-]{6,})","entity":"avatars_picture"[\s\S]{0,1600}?"origUrl":"(https:\/\/[^"]+)"/giu,
    /"id":"([A-Za-z0-9_-]{6,})","entity":"avatars_picture"[\s\S]{0,1600}?"origUrl":"(https:\/\/[^"]+)"/giu,
    /"([A-Za-z0-9_-]{6,})":\{"id":"([A-Za-z0-9_-]{6,})","entity":"avatars_picture"[\s\S]{0,1200}?"url":"(https:\/\/[^"]+)"/giu,
    /"id":"([A-Za-z0-9_-]{6,})","entity":"avatars_picture"[\s\S]{0,1200}?"url":"(https:\/\/[^"]+)"/giu,
  ];

  for (const body of decodedBodies) {
    for (const pattern of patterns) {
      for (const match of body.matchAll(pattern)) {
        const pictureId = String(match[3] ? match[2] : match[1] || "").trim();
        const pictureUrl = decodeHtmlLikeText(String(match[3] ? match[3] : match[2] || ""));
        if (!pictureId || !pictureUrl) continue;
        map.set(pictureId, pictureUrl);
      }
    }
  }
  return map;
}

function extractYandexMarketEntityOffers(text, baseUrl, pictureMap = new Map()) {
  const source = "yandex_market";
  const offers = [];
  const entityPattern = /"([A-Za-z0-9_-]{8,})":\{"id":"[^"]+","entity":"offer"/giu;

  for (const match of text.matchAll(entityPattern)) {
    const start = match.index ?? 0;
    const slice = text.slice(start, Math.min(text.length, start + 9000));
    const wareId = extractFirstMatch(slice, [
      /"wareId":"([^"]+)"/iu,
      /"id":"([^"]+)"/iu,
    ]) || String(match[1] || "");
    const productId = extractFirstMatch(slice, [
      /"productId":(\d+)/iu,
      /"ownModelId":(\d+)/iu,
    ]);
    const skuId = extractFirstMatch(slice, [
      /"skuId":"?([^",]+)"?/iu,
    ]);
    const title = normalizeMarketplaceResultTitle(
      source,
      decodeHtmlLikeText(extractFirstMatch(slice, [
        /"titles":\{"raw":"([^"]{6,260})"/iu,
        /"titlesWithoutVendor":\{"raw":"([^"]{6,260})"/iu,
      ])),
    );
    if (!wareId || !title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const explicitUrlRaw = extractFirstMatch(slice, [
      /"(?:url|link|offerUrl|navnodeUrl|seoUrl|targetUrl)":"([^"]+)"/iu,
    ]);
    const explicitUrl = explicitUrlRaw ? decodeHtmlLikeText(explicitUrlRaw) : "";
    const slug = extractFirstMatch(slice, [
      /"slug":"([^"]+)"/iu,
    ]);
    // Yandex принимает только /product--{slug}/{numericProductId} или /product/{numericProductId}.
    // wareId — это идентификатор оффера, для канонической ссылки на товар он не годится (404).
    // /offer/{wareId} тоже отдаёт 404. Поэтому без productId offer пропускаем.
    let preferredUrl = "";
    if (explicitUrl) {
      const candidate = absoluteUrl(baseUrl, explicitUrl);
      if (candidate) {
        try {
          if (/\/(?:product--[^/]+\/\d{4,}|product\/\d{4,}|card\/\d{4,}|p\/\d{4,})\b/iu.test(new URL(candidate).pathname)) {
            preferredUrl = candidate;
          }
        } catch {
          // невалидный URL — пропускаем
        }
      }
    }
    if (!preferredUrl && productId) {
      const path = slug
        ? `/product--${slug}/${productId}`
        : `/product/${productId}`;
      preferredUrl = absoluteUrl(baseUrl, `${path}${skuId ? `?skuId=${skuId}` : ""}`);
    }
    if (!preferredUrl) {
      continue;
    }
    const safeUrl = canonicalizeMarketplaceProductUrl(source, preferredUrl || "");
    if (!safeUrl) {
      continue;
    }
    const price = extractSourceSpecificPrice(source, slice);
    const pictureId = extractFirstMatch(slice, [
      /"skuAwarePictures":\["([^"]+)"/iu,
      /"pictures":\["([^"]+)"/iu,
    ]);
    const imageUrl = normalizeOfferImageUrl(
      source,
      safeUrl,
      pictureMap.get(pictureId)
        || extractSourceSpecificImage(source, slice, safeUrl)
        || null,
    );
    const rating = extractFirstMatch(slice, [
      /"rating":\{"average":([\d.]+)/iu,
      /"averageRating":([\d.]+)/iu,
    ]);
    const feedbacks = extractFirstMatch(slice, [
      /"rating":\{"average":[\d.]+,"count":(\d+)/iu,
      /"reviewCount":(\d+)/iu,
      /"ratingCount":(\d+)/iu,
    ]);
    const availableCount = Number(extractFirstMatch(slice, [
      /"availableCount":(\d+)/iu,
      /"stockStoreCount":(\d+)/iu,
    ]) || "");
    const deliveryText = decodeHtmlLikeText(
      extractFirstMatch(slice, [
        /"deliveryTimeText":"([^"]+)"/iu,
        /"deliveryDate":"([^"]+)"/iu,
      ]),
    );
    // Явные негативные сигналы Yandex в payload — приоритетнее positive.
    const explicitlyUnavailable = /"isStockless":true|"isOutOfStock":true|"isUnavailable":true|"isArchived":true|"isAvailable":false|"inStock":false|"availableCount":0\b|"stockStoreCount":0\b|"status":"NotAvailable"|"productState":"unavailable"|"isHidden":true/iu.test(slice);
    const explicitlyAvailable = !explicitlyUnavailable && /"inStock":true|"isAvailable":true|"availableInStore":true/iu.test(slice);
    const inStock = explicitlyUnavailable
      ? false
      : Number.isFinite(availableCount) && availableCount >= 0
        ? availableCount > 0
        : explicitlyAvailable
          ? true
          // если price есть, но никаких сигналов — оставим null, дальше нормализатор решит
          : null;
    const snippet = chooseOfferSnippet(
      `${title} ${deliveryText}`.trim(),
      normalizeText(decodeHtmlLikeText(slice)).slice(0, 240),
    );

    const yandexEntitySpecs = extractSpecsFromPayloadText(slice);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: safeUrl,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: compactObject({
        ...yandexEntitySpecs,
        ...(rating ? { rating } : {}),
        ...(feedbacks ? { feedbacks } : {}),
        ...(Number.isFinite(availableCount) && availableCount > 0 ? { available_count: String(availableCount) } : {}),
      }),
      brand: extractKnownBrand(title),
      in_stock: inStock,
      availability_text: inStock === false ? "Нет в наличии" : (inStock === true ? "В наличии" : null),
      delivery_text: deliveryText || null,
      source_domain: hostOf(safeUrl),
      snippet,
    });
  }

  return dedupeOffers(offers);
}

function extractYandexMarketSnippetOffers(root, baseUrl) {
  const source = "yandex_market";
  const offers = [];
  const seen = new Set();

  for (const card of root.querySelectorAll('[data-zone-name="productSnippet"]').slice(0, 48)) {
    // /offer/* удалён из приоритетов — Yandex отдаёт 404 на эти URL.
    const anchor = card.querySelector('a[href*="/product--"]')
      || card.querySelector('a[href*="/product/"]')
      || card.querySelector('a[href*="/card/"]')
      || card.querySelector('a[href*="/p/"]');
    const rawHref = anchor?.getAttribute("href") || "";
    const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, rawHref));
    if (!absolute || seen.has(absolute)) {
      continue;
    }

    const imageNode = card.querySelector("img[alt], img[src], img[srcset]");
    const rawTitle = normalizeText(
      imageNode?.getAttribute("alt")
      || anchor?.getAttribute("title")
      || anchor?.getAttribute("aria-label")
      || card.querySelector('[data-auto*="title"]')?.text
      || card.querySelector("h3, h2, strong")?.text
      || titleFromMarketplaceUrl(source, absolute),
    );
    const title = normalizeMarketplaceResultTitle(source, rawTitle, normalizeText(card.text || ""));
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const priceText = uniqueStrings([
      ...card.querySelectorAll('[data-auto*="price"]').map((node) => normalizeText(node.text || "")),
      ...card.querySelectorAll('[data-baobab-name*="price"]').map((node) => normalizeText(node.text || "")),
      ...card.querySelectorAll('[data-zone-name*="price"]').map((node) => normalizeText(node.text || "")),
    ]).join(" ");
    const cardHtml = card.toString();
    const price = parseRubPrice(priceText)
      ?? extractSourceSpecificPrice(source, cardHtml)
      ?? null;
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      imageNode?.getAttribute("src")
        || imageNode?.getAttribute("data-src")
        || imageNode?.getAttribute("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0]
        || null,
    );
    const contextText = normalizeText(card.text || "");
    const snippet = chooseOfferSnippet(
      extractFirstMatch(cardHtml, [
        /"description":"([^"]{20,260})"/iu,
        /"fullDescription":"([^"]{20,260})"/iu,
      ]),
      contextText,
    );

    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: price != null ? true : extractAvailabilityFlag(contextText),
      availability_text: price != null ? "В наличии" : extractAvailabilityText(contextText),
      delivery_text: extractDeliveryText(contextText),
      source_domain: hostOf(absolute),
      snippet,
    });
  }

  return offers;
}

async function searchMarketplaceViaBrave({ env, runtime = createRuntimeContext(), source, query, linkPatterns, domainFilter, normalized = null, topK = 8 }) {
  return searchMarketplaceViaProviderResults({
    env,
    runtime,
    source,
    query,
    linkPatterns,
    domainFilter,
    provider: searchBrave,
    normalized,
    topK,
  });
}

function buildMarketplaceRescueQueries(source, normalized) {
  const canonical = normalizeText(normalized?.canonical_query || "");
  const structured = normalizeText([
    normalized?.expected_attributes?.brand || "",
    normalized?.expected_attributes?.line || "",
    normalized?.expected_attributes?.model || "",
    normalized?.expected_attributes?.storage || "",
    normalized?.expected_attributes?.memory || "",
  ].filter(Boolean).join(" "));
  const raw = uniqueStrings([
    canonical,
    structured,
    normalizeText(normalized?.display_query || ""),
    normalizeText(normalized?.corrected_query || ""),
    ...deriveCategoryQueryAliases(normalized),
  ]).filter(Boolean);

  if (source === "ozon") {
    return uniqueStrings(raw.flatMap((query) => [
      `site:ozon.ru/product "${query}"`,
      `site:ozon.ru/product ${query}`,
      `site:ozon.ru/context/detail "${query}"`,
      `site:ozon.ru ${query}`,
      `site:ozon.ru/search ${query}`,
      `site:ozon.ru/category ${query}`,
      `${query} ozon купить`,
    ]));
  }

  if (source === "yandex_market") {
    return uniqueStrings(raw.flatMap((query) => [
      `site:market.yandex.ru/product-- "${query}"`,
      `site:market.yandex.ru/card "${query}"`,
      `site:market.yandex.ru/p "${query}"`,
      `site:market.yandex.ru ${query}`,
      `site:market.yandex.ru/search ${query}`,
      `Яндекс Маркет ${query}`,
    ]));
  }

  return [];
}

async function runMarketplaceRescueQueries({
  env,
  runtime = createRuntimeContext(),
  source,
  normalized,
  topK,
  bestOffers = [],
}) {
  let workingSet = [...bestOffers];
  const providers = source === "ozon"
    ? [searchDuckDuckGoReader, searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave, searchMailRu, searchYahoo]
    : [searchDuckDuckGoLite, searchDuckDuckGoHtml, searchBrave, searchMailRu, searchBing];
  const linkPatterns = source === "ozon"
    ? ["/product/", "/context/detail/"]
    : ["/card/", "/product--", "/product/", "/p/", "/offer/"];
  const domainFilter = source === "ozon"
    ? ((href) => hostOf(href).includes("ozon.ru"))
    : ((href) => {
      const host = hostOf(href);
      return host.includes("market.yandex.ru") || host.includes("yandex.market");
    });

  for (const rescueQuery of buildMarketplaceRescueQueries(source, normalized)) {
    for (const provider of providers) {
      const freshRuntime = cloneRuntimeWithoutCaches(runtime);
      const providerOffers = await searchMarketplaceViaProviderResults({
        env,
        runtime: freshRuntime,
        source,
        query: rescueQuery,
        linkPatterns,
        domainFilter,
        provider,
        normalized,
        topK,
      }).catch(() => []);
      const offers = finalizeStrategyOffers(source, providerOffers, normalized, topK);
      workingSet = pickBetterOfferSet(workingSet, offers);
      if (hasEnoughOffers(workingSet, topK)) {
        return workingSet;
      }
    }
  }

  return workingSet;
}

async function extractOffersFromReaderTextWithGroq(env, {
  source,
  url,
  normalized,
  text,
  topK = 8,
}) {
  if (!env?.GROQ_API_KEY || env.ENABLE_GROQ === "false" || !text) {
    return [];
  }

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.GROQ_MODEL || "llama-3.1-8b-instant",
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: (
              "Ты извлекаешь карточки товаров из текстовой копии страницы маркетплейса. "
              + "Отвечай только JSON."
            ),
          },
          {
            role: "user",
            content: JSON.stringify({
              source,
              url,
              query: normalized?.canonical_query || "",
              expected_attributes: normalized?.expected_attributes || {},
              rules: [
                "Выдели только реальные товарные карточки.",
                "Игнорируй навигацию, фильтры, статьи, отзывы и похожие шумовые блоки.",
                "Если URL карточки не найден, можно вернуть null.",
                "Если цена не указана явно, current_price = null.",
              ],
              max_results: Math.min(Math.max(topK, 4), 10),
              page_text: String(text).slice(0, 12000),
              return_format: {
                offers: [
                  {
                    title: "Название товара",
                    url: "https://...",
                    current_price: 0,
                    brand: "Brand",
                    in_stock: true,
                    availability_text: "В наличии",
                    delivery_text: "Доставка завтра",
                    snippet: "Короткое описание",
                  },
                ],
              },
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      return [];
    }

    const payload = await response.json();
    const parsed = safeJsonParse(payload?.choices?.[0]?.message?.content || "");
    const offers = Array.isArray(parsed?.offers) ? parsed.offers : [];
    return dedupeOffers(
      offers
        .map((item) => normalizeLlmOffer(source, url, item, { url }))
        .filter(Boolean),
    ).slice(0, topK * 2);
  } catch {
    return [];
  }
}

async function extractSearchResultOffersFromReaderTextWithGroq(env, {
  source,
  url,
  normalized,
  text,
  topK = 8,
}) {
  if (!env?.GROQ_API_KEY || env.ENABLE_GROQ === "false" || !text) {
    return [];
  }

  const sourceRules = {
    ozon: {
      url_rules: [
        "URL должен вести только на конкретную карточку Ozon.",
        "Разрешены только ссылки с путями /product/ или /context/detail/.",
        "Не возвращай главную, поиск, категорию, бренд, отзывы, вопросы и страницы акции.",
      ],
    },
    runet: {
      url_rules: [
        "URL должен вести только на конкретную товарную карточку магазина в Рунете.",
        "Нельзя возвращать ozon.ru, wildberries.ru, market.yandex.ru, статьи, обзоры, поиск, категории, бренды, корзину, сравнение.",
        "Выбирай только коммерческие товарные страницы с ценой или явной доступностью.",
      ],
    },
    yandex_market: {
      url_rules: [
        "URL должен вести только на карточку Яндекс Маркета.",
        "Разрешены только пути /card/, /product--, /product/, /p/, /offer/.",
      ],
    },
    wildberries: {
      url_rules: [
        "URL должен вести только на карточку Wildberries.",
        "Разрешены только пути /detail.aspx.",
      ],
    },
  };

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.GROQ_MODEL || "llama-3.1-8b-instant",
        temperature: 0.05,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: (
              "Ты извлекаешь товарные карточки из текстовой копии страницы поисковой выдачи. "
              + "Используй только реальные ссылки и данные из текста. "
              + "Не придумывай цены, картинки, наличие или URL. "
              + "Отвечай только JSON."
            ),
          },
          {
            role: "user",
            content: JSON.stringify({
              source,
              url,
              query: normalized?.canonical_query || "",
              expected_attributes: normalized?.expected_attributes || {},
              rules: [
                "Выдели только реальные товарные карточки.",
                "Игнорируй главные страницы, категории, фильтры, подборки, статьи, обзоры, отзывы и навигацию.",
                "Если не уверен, что ссылка ведёт на товар, не возвращай её.",
                "Если цена не указана явно, current_price = null.",
                "Если картинка товара явно не указана, image_url = null.",
                "Считай товар доступным только если в тексте есть явные коммерческие сигналы или карточка выглядит как обычный товарный результат.",
                ...(sourceRules[source]?.url_rules || []),
              ],
              max_results: Math.min(Math.max(topK, 6), 16),
              page_text: String(text).slice(0, 11000),
              return_format: {
                offers: [
                  {
                    title: "Название товара",
                    url: "https://...",
                    current_price: 0,
                    image_url: "https://...",
                    brand: "Brand",
                    in_stock: true,
                    availability_text: "В наличии",
                    delivery_text: "Доставка завтра",
                    snippet: "Короткое описание",
                  },
                ],
              },
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      return [];
    }

    const payload = await response.json();
    const parsed = safeJsonParse(payload?.choices?.[0]?.message?.content || "");
    const offers = Array.isArray(parsed?.offers) ? parsed.offers : [];
    const normalizedOffers = dedupeOffers(
      offers
        .map((item) => {
          const rawUrl = unwrapDuckDuckGoUrl(String(item?.url || ""));
          const normalizedOffer = normalizeLlmOffer(source, url, {
            ...item,
            url: rawUrl,
          }, { url: rawUrl || url });
          if (!normalizedOffer?.url) {
            return null;
          }
          return normalizedOffer;
        })
        .filter(Boolean),
    );
    return sanitizeOffers(source, normalizedOffers, normalized).slice(0, topK * 2);
  } catch {
    return [];
  }
}

async function searchMarketplaceViaDuckDuckGoReaderGroq({
  env,
  runtime = createRuntimeContext(),
  source,
  queries,
  normalized = null,
  topK = 8,
  maxQueries = 1,
}) {
  const offers = [];
  for (const query of uniqueStrings(queries).slice(0, Math.max(1, maxQueries))) {
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=ru-ru`;
    const markdown = await fetchReaderText(searchUrl, env, runtime, {
      cacheSeconds: SEARCH_PROVIDER_CACHE_SECONDS,
      timeoutMs: discoveryTimeoutMs(runtime),
    }).catch(() => "");
    if (!markdown || /bots use duckduckgo too|confirm this search was made by a human/iu.test(markdown)) {
      continue;
    }
    const extracted = await extractSearchResultOffersFromReaderTextWithGroq(env, {
      source,
      url: searchUrl,
      normalized,
      text: markdown,
      topK,
    }).catch(() => []);
    if (extracted.length) {
      offers.push(...extracted);
      if (offers.length >= Math.max(Math.min(topK, 6), 4)) {
        break;
      }
    }
  }
  return dedupeOffers(offers).slice(0, topK * 2);
}

async function searchMarketplaceViaProviderResults({
  env,
  runtime = createRuntimeContext(),
  source,
  query,
  linkPatterns,
  domainFilter,
  provider,
  normalized = null,
  topK = 8,
  }) {
  try {
    const maxProviderResults = providerSearchResultLimit(topK, runtime);
    const discoveryPatterns = sourceDiscoveryPathPatterns(source);
    const results = await memoizeRuntimePromise(
      runtime.providerCache,
      `${provider.name}:${query}`,
      () => provider(query, env, runtime),
    );
    const offers = [];
    const searchResults = [];
    for (const result of results) {
      if (searchResults.length >= maxProviderResults) {
        break;
      }
      const rawHref = String(result.href || "");
      if (!rawHref || !domainFilter(rawHref)) {
        continue;
      }
      const path = pathnameOf(rawHref);
      if (!discoveryPatterns.some((pattern) => path.includes(pattern))) {
        continue;
      }
      const canonicalHref = canonicalizeMarketplaceProductUrl(source, rawHref);
      const effectiveHref = canonicalHref || rawHref;
      const title = pickBestMarketplaceResultTitle(source, effectiveHref, result.title || "", result.snippet || "");
      const snippet = normalizeText(result.snippet || "");
      const rating = extractSearchResultRating(result.title || "", snippet);
      if (!title || title.length < 4) {
        continue;
      }
      const productLikeUrl = linkPatterns.some((pattern) => pathnameOf(effectiveHref).includes(pattern));
      const availabilityFlag = extractAvailabilityFlag(snippet);
      const extractedPrice = extractMarketplaceSearchResultPrice(source, title, snippet);
      const inferredAvailability = availabilityFlag ?? (
        productLikeUrl && (
          typeof extractedPrice === "number"
          || Boolean(result.image_url || result.image)
          || /(?:купить|цена|доставка|в наличии|можно купить|заказать)/iu.test(snippet)
        )
          ? true
          : null
      );
      searchResults.push({
        href: effectiveHref,
        title,
        snippet,
        domain: hostOf(effectiveHref),
        image_url: result.image_url || result.image || null,
      });
      if (canonicalHref) {
        const providerOffer = {
          source,
          title: title.slice(0, 220),
          url: canonicalHref,
          current_price: extractedPrice,
          currency: "RUB",
          image_url: normalizeOfferImageUrl(source, canonicalHref, result.image_url || result.image || null),
          specs: compactObject({
            ...(rating != null ? { rating: String(rating) } : {}),
          }),
          brand: extractKnownBrand(title),
          in_stock: inferredAvailability,
          availability_text: extractAvailabilityText(snippet) || (inferredAvailability === true ? "В наличии" : null),
          delivery_text: extractDeliveryText(snippet),
          source_domain: hostOf(canonicalHref),
          snippet: snippet.slice(0, 240) || null,
        };
        const fallbackOffer = fallbackOfferFromSearchResult(result, source);
        offers.push(fallbackOffer ? mergeOffer(fallbackOffer, providerOffer) : providerOffer);
      }
    }
    if (!searchResults.length) {
      return [];
    }
    const llmEnhancedOffers = offers.length && normalized && getSearchProfile(runtime).id === "deep"
      ? await maybeEnhanceSearchResultOffersWithGroq(env, {
        source,
        normalized,
        searchResults,
        offers,
      }).catch(() => offers)
      : offers;

    const shouldHydrate = shouldHydrateProviderResults(runtime, source);

    if (!normalized) {
      const providerOnly = dedupeOffers([...llmEnhancedOffers, ...offers]);
      return shouldHydrate
        ? enrichOfferImagesLimited(providerOnly, env, runtime, topK)
        : providerOnly;
    }

    if (!shouldHydrate) {
      return dedupeOffers([...llmEnhancedOffers, ...offers]);
    }

    const hydrated = await hydrateSearchResults(
      prioritizeHydrationResults(searchResults, source, sourceHydratedOfferLimit(source, topK, runtime)),
      source,
      env,
      sourceHydratedOfferLimit(source, topK, runtime),
      normalized,
      runtime,
    ).catch(() => []);
    return enrichOfferImagesLimited([...hydrated, ...llmEnhancedOffers, ...offers], env, runtime, topK);
  } catch {
    return [];
  }
}

async function safelyBuildSearchResultOffers({
  env,
  runtime = createRuntimeContext(),
  source,
  normalized,
  searchResults,
  topK,
}) {
  const filteredResults = dedupeSearchResults(searchResults || []).slice(0, searchResultBuildLimit(topK, runtime));
  if (!filteredResults.length) {
    return [];
  }
  const fallbackOffers = filteredResults
    .map((item) => fallbackOfferFromSearchResult(item, source))
    .filter(Boolean);
  const llmOffers = normalized && getSearchProfile(runtime).id === "deep"
    ? await maybeEnhanceSearchResultOffersWithGroq(env, {
      source,
      normalized,
      searchResults: filteredResults,
      offers: fallbackOffers,
    }).catch(() => fallbackOffers)
    : fallbackOffers;
  const hydrationLimit = sourceHydratedOfferLimit(source, topK, runtime);
  const hydratedOffers = await hydrateSearchResults(
    prioritizeHydrationResults(filteredResults, source, hydrationLimit),
    source,
    env,
    hydrationLimit,
    normalized,
    runtime,
  ).catch(() => []);
  return enrichOfferImagesLimited([...hydratedOffers, ...llmOffers, ...fallbackOffers], env, runtime, topK);
}

function extractSearchCards(root, baseUrl, source, linkPatterns, domainFilter) {
  const offers = [];
  const anchors = root.querySelectorAll("a");

  for (const anchor of anchors) {
    const href = anchor.getAttribute("href") || "";
    if (!href || !linkPatterns.some((pattern) => href.includes(pattern))) {
      continue;
    }

    const absolute = absoluteUrl(baseUrl, href);
    if (!domainFilter(absolute)) {
      continue;
    }

    const imageNode = anchor.querySelector("img");
    const descendantTitle = normalizeText(
      anchor.querySelector("[aria-label]")?.getAttribute("aria-label")
        || anchor.querySelector("[title]")?.getAttribute("title")
        || anchor.querySelector("h1,h2,h3,h4,h5,strong,b,span,p")?.text
        || imageNode?.getAttribute("alt")
        || "",
    );

    let title = normalizeMarketplaceResultTitle(
      source,
      anchor.getAttribute("title")
        || anchor.getAttribute("aria-label")
        || descendantTitle
        || anchor.text
        || "",
    );

    let node = anchor;
    const contextCandidates = [];
    let price = null;
    let cardHtml = "";
    for (let index = 0; index < 6 && node; index += 1) {
      const chunk = normalizeText(node.text || "");
      if (chunk && !isLowSignal(chunk)) {
        contextCandidates.push(chunk);
        if ((!title || title.length < 6) && chunk.length >= 6 && !looksLikeMostlyPrice(chunk)) {
          title = normalizeMarketplaceResultTitle(source, chunk);
        }
        if (price == null) {
          price = parseRubPrice(chunk) ?? parsePrice(chunk);
        }
      }
      if (!cardHtml && typeof node.toString === "function") {
        cardHtml = String(node.toString());
      }
      node = node.parentNode;
    }
    const context = chooseSearchCardContext(contextCandidates);
    if ((!title || title.length < 6 || isLowSignal(title)) && context) {
      title = normalizeMarketplaceResultTitle(source, context);
    }
    if (!title || title.length < 6 || isLowSignal(title)) {
      title = titleFromMarketplaceUrl(source, absolute);
    }
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }
    if (price == null) {
      price = parseRubPrice(
        anchor.getAttribute("data-price")
          || anchor.parentNode?.getAttribute?.("data-price")
          || anchor.parentNode?.text
          || context
          || "",
      ) ?? parsePrice(
        anchor.getAttribute("data-price")
          || anchor.parentNode?.getAttribute?.("data-price")
          || anchor.parentNode?.text
          || context
          || "",
      );
    }
    if (price == null && cardHtml) {
      price = extractSourceSpecificPrice(source, cardHtml)
        ?? parseRubPrice(cardHtml)
        ?? parsePrice(cardHtml);
    }
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      imageNode
        ? absoluteUrl(
          baseUrl,
          imageNode.getAttribute("src")
            || imageNode.getAttribute("data-src")
            || imageNode.getAttribute("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0]
            || "",
        )
        : null,
    );
    const enrichedImageUrl = imageUrl || (cardHtml ? extractSourceSpecificImage(source, cardHtml, absolute) : null);

    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: enrichedImageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: extractAvailabilityFlag(context) ?? (price != null ? true : null),
      availability_text: extractAvailabilityText(context) || (price != null ? "В наличии" : null),
      delivery_text: extractDeliveryText(context),
      source_domain: hostOf(absolute),
      snippet: context.slice(0, 240) || null,
    });
  }

  return offers;
}

function chooseSearchCardContext(candidates) {
  const prepared = uniqueStrings(candidates || [])
    .filter((item) => item.length >= 6 && !isLowSignal(item))
    .sort((left, right) => {
      const leftScore = looksLikeMostlyPrice(left) ? -100 : Math.min(left.length, 280);
      const rightScore = looksLikeMostlyPrice(right) ? -100 : Math.min(right.length, 280);
      return rightScore - leftScore;
    });
  return prepared[0] || "";
}

function extractFirstMatch(text, patterns) {
  const value = String(text || "");
  for (const pattern of patterns || []) {
    const match = value.match(pattern);
    if (match?.[1]) {
      return String(match[1]).replace(/&amp;/g, "&");
    }
  }
  return "";
}

function titleFromMarketplaceUrl(source, url) {
  try {
    const parsed = new URL(String(url || ""));
    const match = parsed.pathname.match(/\/(?:card|product|catalog|offer|p)\/([^/?#]+)/iu)
      || parsed.pathname.match(/\/product--([^/?#]+)/iu)
      || parsed.pathname.match(/\/catalog\/(\d+)\/detail\.aspx/iu);
    let candidate = match?.[1] || "";
    if (!candidate) {
      const parts = parsed.pathname.split("/").filter(Boolean);
      const fallback = parts.find((item) => /product--/iu.test(item)) || parts.at(-2) || parts.at(-1) || "";
      candidate = fallback;
    }
    if (!candidate) {
      return "";
    }
    const decoded = decodeURIComponent(candidate)
      .replace(/^product--/iu, "")
      .replace(/[-_]+/g, " ")
      .replace(/\bmc\d+[a-z0-9]*\b/giu, "")
      .replace(/\b\d{6,}\b/gu, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    return normalizeMarketplaceResultTitle(source, decoded);
  } catch {
    return "";
  }
}

function looksLikeMostlyPrice(value) {
  const text = normalizeText(value);
  return Boolean(text && /^(\d[\d\s.,]*\s?(₽|руб)?\s*){1,3}$/iu.test(text));
}

async function hydrateSearchResults(results, source, env, limit, normalized, runtime = createRuntimeContext()) {
  const hydrated = [];
  const useFastFallbackOnly = getSearchProfile(runtime).id === "fast";
  for (const result of results.slice(0, limit)) {
    try {
      const ozonAppHtml = source === "ozon"
        ? await fetchOzonAppPayloadText(
          (() => {
            try {
              const parsed = new URL(String(result.href || ""));
              return `${parsed.pathname}${parsed.search || ""}`;
            } catch {
              return "";
            }
          })(),
          env,
        )
        : "";
      const html = ozonAppHtml || await fetchText(result.href, env, runtime, {
        cacheSeconds: ["ozon", "yandex_market"].includes(source) ? 0 : 3600,
        acceptStatuses: [200],
        readerFallback: !["yandex_market", "wildberries"].includes(source),
        headers: marketplaceRequestHeaders(source, result.href, normalized?.canonical_query || result?.title || ""),
      });
      const pageOffers = await extractProductOffersFromPage(html, result.href, source, env, normalized, result);
      if (pageOffers.length) {
        hydrated.push(...pageOffers);
      } else {
        const runetReaderOffers = source === "runet"
          ? await fetchReaderText(result.href, env, runtime, {
            cacheSeconds: 900,
            timeoutMs: Math.max(8_000, Math.min(18_000, discoveryTimeoutMs(runtime))),
          }).then((readerText) => readerText
            ? extractOffersFromReaderTextWithGroq(env, {
              source,
              url: result.href,
              normalized,
              text: readerText,
              topK: Math.max(4, Math.min(limit, 8)),
            })
            : [])
          .catch(() => [])
          : [];
        if (runetReaderOffers.length) {
          hydrated.push(...runetReaderOffers);
          continue;
        }
        const llmOffer = useFastFallbackOnly
          ? null
          : await extractSearchResultWithGroq(env, {
            source,
            normalized,
            searchResult: result,
          });
        hydrated.push(llmOffer || fallbackOfferFromSearchResult(result, source));
      }
    } catch {
      if (source === "runet") {
        const runetReaderOffers = await fetchReaderText(result.href, env, runtime, {
          cacheSeconds: 900,
          timeoutMs: Math.max(8_000, Math.min(18_000, discoveryTimeoutMs(runtime))),
        }).then((readerText) => readerText
          ? extractOffersFromReaderTextWithGroq(env, {
            source,
            url: result.href,
            normalized,
            text: readerText,
            topK: Math.max(4, Math.min(limit, 8)),
          })
          : [])
          .catch(() => []);
        if (runetReaderOffers.length) {
          hydrated.push(...runetReaderOffers);
          continue;
        }
      }
      const llmOffer = useFastFallbackOnly
        ? null
        : await extractSearchResultWithGroq(env, {
          source,
          normalized,
          searchResult: result,
        });
      hydrated.push(llmOffer || fallbackOfferFromSearchResult(result, source));
    }
  }
  return hydrated.filter(Boolean);
}

async function rescueOfferFieldsViaSearchProviders(offer, env, runtime = createRuntimeContext()) {
  const source = String(offer?.source || "");
  const title = normalizeText(offer?.title || "");
  if (!title || !offer?.url || !["ozon", "runet"].includes(source)) {
    return null;
  }
  const sourceHost = hostOf(offer.url || "");
  const productId = extractMarketplaceOfferId(source, offer.url || "");
  const queries = source === "ozon"
    ? uniqueStrings([
      productId ? `site:ozon.ru/product ${productId}` : "",
      productId ? `"${offer.url}"` : "",
      productId ? `site:ozon.ru/product "${title}" ${productId}` : "",
      `site:ozon.ru/product "${title}"`,
      `site:ozon.ru/product ${title}`,
      `Ozon ${title}`,
    ])
    : uniqueStrings([
      `${title} site:${sourceHost}`,
      `${title} купить site:${sourceHost}`,
      `${title} цена site:${sourceHost}`,
    ]);
  const providers = source === "ozon"
    ? [searchYahoo, searchBing, searchDuckDuckGoHtml, searchDuckDuckGoLite]
    : [searchBing, searchDuckDuckGoHtml, searchDuckDuckGoLite, searchMailRu];
  const providerLimit = runtime?.singleSource ? (source === "ozon" ? 4 : 4) : 2;
  const queryLimit = runtime?.singleSource ? (source === "ozon" ? 5 : 2) : 1;
  let best = null;
  let bestScore = -Infinity;

  for (const provider of providers.slice(0, providerLimit)) {
    for (const query of queries.slice(0, queryLimit)) {
      let results = [];
      try {
        results = await provider(query, env, runtime);
      } catch {
        results = [];
      }
      for (const result of results.slice(0, 8)) {
        const href = String(result?.href || "");
        if (!href.startsWith("http")) {
          continue;
        }
        if (source === "ozon") {
          if (!hostOf(href).includes("ozon.ru") || !/\/product\/|\/context\/detail\//iu.test(pathnameOf(href))) {
            continue;
          }
        } else {
          const host = hostOf(href);
          if (!isRunetHost(host) || MARKETPLACE_DOMAINS.some((domain) => host.includes(domain)) || isBlockedRunetProductUrl(href)) {
            continue;
          }
          if (!belongsToSameCommercialSite(sourceHost, host)) {
            continue;
          }
        }
        const rescueOffer = fallbackOfferFromSearchResult(result, source);
        if (!rescueOffer || !isSameMarketplaceOffer(source, offer, rescueOffer)) {
          continue;
        }
        const merged = mergeOffer(offer, rescueOffer);
        const score = offerCandidateQuality(merged)
          + (merged?.image_url ? 26 : 0)
          + (typeof merged?.current_price === "number" ? 20 : 0)
          + (merged?.in_stock === true ? 12 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = merged;
        }
      }
    }
  }

  return best;
}

async function enrichOfferImagesFromPages(offers, env, runtime = createRuntimeContext()) {
  const enriched = [];
  const rescueBudget = {
    ozon: runtime?.singleSource ? 4 : 2,
    runet: runtime?.singleSource ? 3 : 2,
  };
  for (const offer of offers || []) {
    const eligibleSource = ["yandex_market", "ozon", "runet"].includes(offer?.source);
    const needsEnrichment = eligibleSource && (
      !offer?.image_url
      || typeof offer?.current_price !== "number"
      || !cleanOfferText(offer?.snippet || "", { allowEmpty: true })
      || offer?.in_stock == null
    );
    if (
      !needsEnrichment
      || !offer?.url
    ) {
      enriched.push(offer);
      continue;
    }

    try {
      const ozonAppHtml = offer?.source === "ozon"
        ? await fetchOzonAppPayloadText(
          (() => {
            try {
              const parsed = new URL(String(offer.url || ""));
              return `${parsed.pathname}${parsed.search || ""}`;
            } catch {
              return "";
            }
          })(),
          env,
        )
        : "";
      let html = ozonAppHtml;
      let payloadOffers = html ? extractMarketplaceStructuredPayloadOffers(offer.source, html, offer.url) : [];
      let payloadMatch = payloadOffers.find((candidate) => canonicalOfferUrl(candidate) === canonicalOfferUrl(offer))
        || payloadOffers.find((candidate) => (
          hostOf(candidate?.url || "") === hostOf(offer.url || "")
          && fuzzyPhraseScore(candidate?.title || "", offer.title || "") >= 0.62
        ))
        || payloadOffers[0]
        || null;
      if (
        !html
        || offer?.source !== "ozon"
        || !payloadMatch?.image_url
        || payloadMatch?.current_price == null
        || payloadMatch?.in_stock == null
      ) {
        const fallbackHtml = await fetchText(offer.url, env, runtime, {
          cacheSeconds: ["ozon", "yandex_market"].includes(offer?.source) ? 0 : 1800,
          acceptStatuses: [200],
          readerFallback: true,
          headers: marketplaceRequestHeaders(offer?.source || "", offer.url, offer.title || ""),
        });
        html = fallbackHtml || html;
        if (fallbackHtml && offer?.source === "ozon") {
          const htmlPayloadOffers = extractMarketplaceStructuredPayloadOffers(offer.source, fallbackHtml, offer.url);
          if (htmlPayloadOffers.length) {
            payloadOffers = htmlPayloadOffers;
            payloadMatch = payloadOffers.find((candidate) => canonicalOfferUrl(candidate) === canonicalOfferUrl(offer))
              || payloadOffers.find((candidate) => (
                hostOf(candidate?.url || "") === hostOf(offer.url || "")
                && fuzzyPhraseScore(candidate?.title || "", offer.title || "") >= 0.62
              ))
              || payloadOffers[0]
              || payloadMatch;
          }
        }
      }
      if (!html) {
        enriched.push(offer);
        continue;
      }
      const root = parseHtml(html);
      const pageSignals = buildPageSignalOffer(root, html, offer.url, offer.source, offer);
      const imageUrl = payloadMatch?.image_url
        || extractSourceSpecificImage(offer.source, html, offer.url)
        || extractCommonImage(root, offer.url);
      let preparedOffer = {
        ...offer,
        current_price: payloadMatch?.current_price ?? pageSignals.current_price ?? offer.current_price ?? null,
        image_url: imageUrl || offer.image_url || null,
        brand: payloadMatch?.brand || pageSignals.brand || offer.brand || null,
        in_stock: payloadMatch?.in_stock ?? pageSignals.in_stock ?? offer.in_stock ?? null,
        availability_text: payloadMatch?.availability_text || pageSignals.availability_text || offer.availability_text || null,
        delivery_text: payloadMatch?.delivery_text || pageSignals.delivery_text || offer.delivery_text || null,
        specs: compactObject({
          ...(offer.specs || {}),
          ...(payloadMatch?.specs || {}),
          ...(pageSignals.specs || {}),
        }),
      };
      if (
        ["ozon", "runet"].includes(preparedOffer?.source)
        && rescueBudget[preparedOffer.source] > 0
        && (
          !preparedOffer?.image_url
          || typeof preparedOffer?.current_price !== "number"
          || preparedOffer?.in_stock !== true
        )
      ) {
        const rescuedOffer = await rescueOfferFieldsViaSearchProviders(preparedOffer, env, runtime).catch(() => null);
        rescueBudget[preparedOffer.source] -= 1;
        if (rescuedOffer) {
          preparedOffer = rescuedOffer;
        }
      }
      enriched.push(preparedOffer);
    } catch {
      enriched.push(offer);
    }
  }
  return enriched;
}

async function enrichOfferImagesLimited(offers, env, runtime = createRuntimeContext(), topK = 8) {
  const list = dedupeOffers(offers || []);
  if (!list.length) {
    return [];
  }
  const limit = imageEnrichmentLimit(topK, runtime);
  const head = await enrichOfferImagesFromPages(list.slice(0, limit), env, runtime);
  return [...head, ...list.slice(limit)];
}

async function extractProductOffersFromPage(html, baseUrl, source, env, normalized, searchResult = null) {
  if (!html) {
    return [];
  }

  const searchFallback = searchResult ? fallbackOfferFromSearchResult(searchResult, source) : null;
  const payloadOffers = extractMarketplaceStructuredPayloadOffers(source, html, baseUrl);
  if (payloadOffers.length) {
    return dedupeOffers(
      searchFallback
        ? payloadOffers.map((offer, index) => (index === 0 ? mergeOffer(searchFallback, offer) : offer))
        : payloadOffers,
    );
  }

  const blockedPage = looksBlockedHtml(html);
  const root = parseHtml(html);
  const pageSignals = buildPageSignalOffer(root, html, baseUrl, source, searchFallback, searchResult);
  if (blockedPage && searchFallback) {
    return [searchFallback];
  }
  const offers = [
    ...extractJsonLdOffers(root, baseUrl, source),
    ...extractMicrodataOffers(root, baseUrl, source),
  ];

  if (offers.length) {
    const seededOffers = offers.map((offer) => mergeOffer(pageSignals, offer));
    const enhancedOffers = await maybeEnhanceOffersWithLlm(seededOffers, {
      env,
      source,
      baseUrl,
      normalized,
      html,
      searchResult,
    });
    return dedupeOffers(
      searchFallback
        ? enhancedOffers.map((offer, index) => (index === 0 ? mergeOffer(searchFallback, offer) : offer))
        : enhancedOffers,
    );
  }

  const listingOffers = extractMarketplaceListingOffers(root, baseUrl, source);
  if (listingOffers.length) {
    const seededListingOffers = listingOffers.map((offer) => mergeOffer(pageSignals, offer));
    const enhancedListingOffers = await maybeEnhanceOffersWithLlm(seededListingOffers, {
      env,
      source,
      baseUrl,
      normalized,
      html,
      searchResult,
    });
    return dedupeOffers(
      searchFallback
        ? enhancedListingOffers.map((offer, index) => (index === 0 ? mergeOffer(searchFallback, offer) : offer))
        : enhancedListingOffers,
    );
  }

  if (
    source === "runet"
    && (
      isBlockedRunetProductUrl(baseUrl)
      || !looksLikeRunetProductPath(pathnameOf(baseUrl))
    )
  ) {
    return [];
  }

  const textSnapshot = normalizeText(stripHtml(html)).slice(0, 10_000);
  const title = pageSignals.title || extractCommonTitle(root) || normalizeText(searchFallback?.title || searchResult?.title || "");
  if (!title || title.length < 4) {
    return [];
  }

  const fallback = [
    {
      source,
      title,
      url: baseUrl,
      current_price: pageSignals.current_price ?? searchFallback?.current_price ?? null,
      currency: "RUB",
      image_url: pageSignals.image_url || null,
      specs: pageSignals.specs || {},
      brand: pageSignals.brand || extractKnownBrand(title),
      in_stock: pageSignals.in_stock ?? extractAvailabilityFlag(textSnapshot),
      availability_text: pageSignals.availability_text || extractAvailabilityText(textSnapshot),
      delivery_text: pageSignals.delivery_text || extractDeliveryText(textSnapshot),
      source_domain: hostOf(baseUrl),
      snippet: chooseOfferSnippet(
        normalizeText(root.querySelector("meta[name='description']")?.getAttribute("content") || "").slice(0, 240),
        pageSignals.snippet,
        searchFallback?.snippet,
        textSnapshot.slice(0, 240),
      ),
    },
  ];

  const enhancedFallback = await maybeEnhanceOffersWithLlm(fallback, {
    env,
    source,
    baseUrl,
    normalized,
    html,
    searchResult,
  });
  return searchFallback
    ? enhancedFallback.map((offer) => mergeOffer(searchFallback, offer))
    : enhancedFallback;
}

function buildPageSignalOffer(root, html, baseUrl, source, searchFallback = null, searchResult = null) {
  const textSnapshot = normalizeText(stripHtml(html)).slice(0, 10_000);
  const title = extractCommonTitle(root)
    || normalizeText(searchFallback?.title || searchResult?.title || "");
  const specs = compactObject({
    ...extractSimpleSpecs(root),
    ...extractCommonSpecs(root),
  });
  return {
    source,
    title,
    url: baseUrl,
    current_price: extractSourceSpecificPrice(source, html) ?? extractCommonPrice(root) ?? parseRubPrice(textSnapshot) ?? null,
    currency: "RUB",
    image_url: extractSourceSpecificImage(source, html, baseUrl) || extractCommonImage(root, baseUrl) || searchFallback?.image_url || null,
    specs,
    brand: specs.brand || extractKnownBrand(title) || searchFallback?.brand || null,
    in_stock: extractAvailabilityFlag(textSnapshot),
    availability_text: extractAvailabilityText(textSnapshot),
    delivery_text: extractDeliveryText(textSnapshot),
    source_domain: hostOf(baseUrl),
    snippet: chooseOfferSnippet(
      normalizeText(root.querySelector("meta[name='description']")?.getAttribute("content") || "").slice(0, 240),
      textSnapshot.slice(0, 240),
      searchFallback?.snippet,
    ),
  };
}

function extractMarketplaceListingOffers(root, baseUrl, source) {
  if (source === "yandex_market") {
    return extractSearchCards(
      root,
      baseUrl,
      source,
      ["/card/", "/product--", "/product/", "/p/", "/offer/"],
      (href) => {
        const host = hostOf(href);
        return host.includes("market.yandex.ru") || host.includes("yandex.market");
      },
    );
  }
  if (source === "ozon") {
    return dedupeOffers([
      ...extractOzonDataStateOffers(root, baseUrl),
      ...extractSearchCards(
        root,
        baseUrl,
        source,
        ["/product/", "/context/detail/"],
        (href) => hostOf(href).includes("ozon.ru"),
      ),
    ]);
  }
  if (source === "wildberries") {
    return extractSearchCards(
      root,
      baseUrl,
      source,
      ["/detail.aspx"],
      (href) => hostOf(href).includes("wildberries.ru"),
    );
  }
  if (source === "runet") {
    return dedupeOffers([
      ...extractRunetHtmlProductOffers(typeof root.toString === "function" ? String(root.toString()) : "", baseUrl),
      ...extractRunetListingOffers(root, baseUrl),
    ]);
  }
  return [];
}

function extractRunetHtmlProductOffers(html, baseUrl) {
  const source = "runet";
  const text = String(html || "");
  if (!text) {
    return [];
  }

  const offers = [];
  const seen = new Set();
  const baseHost = hostOf(baseUrl);
  // Расширенный набор паттернов товарных путей для разных российских ретейлеров.
  const hrefPattern = /href=["']((?:https?:\/\/[^"'<>]+)?\/(?:product\/|products\/|goods\/|item\/|items\/|tovar\/|tovary\/|product-list-page\?[^"'<>]*\bproductid=|catalog\/\d{4,}|catalog\/product\/|catalog-product\/|p\/[a-z0-9_-]{4,}|product-page\/|sku\/|model\/|[a-z0-9-]+-\d{4,}\/?(?:\?[^"'<>]*)?)[^"'<>]*)["']/giu;

  let matchesProcessed = 0;
  const matchesLimit = 120; // CPU guard

  for (const match of text.matchAll(hrefPattern)) {
    matchesProcessed += 1;
    if (matchesProcessed > matchesLimit) break;
    const absolute = absoluteUrl(baseUrl, decodeHtmlLikeText(match[1] || ""));
    if (!absolute || !absolute.startsWith("http")) {
      continue;
    }
    const host = hostOf(absolute);
    if (!isRunetHost(host) || !belongsToSameCommercialSite(baseHost, host) || isBlockedRunetProductUrl(absolute)) {
      continue;
    }
    const key = canonicalOfferUrl({ source, url: absolute });
    if (!key || seen.has(key)) {
      continue;
    }

    // CPU guard: уменьшаем context window обратно
    const start = Math.max(0, (match.index ?? 0) - 1600);
    const end = Math.min(text.length, (match.index ?? 0) + 4200);
    const slice = text.slice(start, end);
    const contextText = normalizeText(slice).slice(0, 420);
    const rawTitle = extractFirstMatch(slice, [
      /title=["']([^"']{6,260})["']/iu,
      /aria-label=["']([^"']{6,260})["']/iu,
      /alt=["']([^"']{6,260})["']/iu,
      /"name"\s*:\s*"([^"]{6,260})"/iu,
      /"title"\s*:\s*"([^"]{6,260})"/iu,
    ]) || searchResultTitleFromUrl(absolute);
    const title = normalizeMarketplaceResultTitle(source, rawTitle, contextText);
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const price = extractSourceSpecificPrice(source, slice)
      ?? parseRubPrice(contextText)
      ?? parsePrice(contextText);
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      extractSourceSpecificImage(source, slice, absolute)
        || extractFirstMatch(slice, [
          /<img[^>]+(?:data-src|data-original|src)=["']([^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/iu,
          /"image"\s*:\s*"(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp|avif)[^"]*)"/iu,
        ])
        || null,
      { title, snippet: contextText },
    );
    const commerceSignals = /купить|в корзину|заказать|доставк|самовывоз|оплат|₽|руб(?:\.|\b)/iu.test(slice);
    if (!imageUrl && price == null && !commerceSignals) {
      continue;
    }
    const availability = extractAvailabilityFlag(slice)
      ?? (price != null || imageUrl ? true : commerceSignals ? true : null);
    if (availability === false) {
      continue;
    }
    const resolvedInStock = availability === true;

    seen.add(key);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: resolvedInStock ? true : null,
      availability_text: extractAvailabilityText(slice)
        || (resolvedInStock ? "В наличии" : null),
      delivery_text: extractDeliveryText(slice),
      source_domain: host,
      snippet: chooseOfferSnippet(contextText, title),
    });
  }

  return dedupeOffers(offers);
}

function extractSimaLandSearchOffers(html, baseUrl) {
  const source = "runet";
  const text = String(html || "");
  const offers = [];
  const seen = new Set();

  for (const match of text.matchAll(/href="(\/\d{6,}\/[^"]+\/?)"/giu)) {
    const rawHref = String(match[1] || "").trim();
    const absolute = absoluteUrl(baseUrl, rawHref);
    if (!absolute || isBlockedRunetProductUrl(absolute)) {
      continue;
    }
    const key = canonicalOfferUrl({ source, url: absolute });
    if (!key || seen.has(key)) {
      continue;
    }
    const start = Math.max(0, (match.index ?? 0) - 600);
    const end = Math.min(text.length, (match.index ?? 0) + 9000);
    const slice = text.slice(start, end);
    const contextText = normalizeText(slice).slice(0, 640);
    const urlTitle = titleFromMarketplaceUrl(source, absolute);
    const rawTitle = extractFirstMatch(slice, [
      /alt="([^"]{6,260})"/iu,
      /title="([^"]{6,260})"/iu,
      /"name":"([^"]{6,260})"/iu,
      />([^<]{6,220})<\/a>/iu,
      /aria-label="([^"]{6,260})"/iu,
    ]) || urlTitle;
    let title = normalizeMarketplaceResultTitle(source, rawTitle, contextText);
    if (
      urlTitle
      && (
        /^(?:добавить в избранное|быстрый просмотр|в корзину|сравнить)$/iu.test(title)
        || hasSuspiciousMixedScript(title)
        || fuzzyPhraseScore(repairMixedScriptText(title), repairMixedScriptText(urlTitle)) < 0.42
      )
    ) {
      title = normalizeMarketplaceResultTitle(source, urlTitle, contextText);
    }
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }
    const priceCandidates = [
      ...slice.matchAll(/"price":(\d{2,8})/giu),
      ...slice.matchAll(/"price":"([\d\s.,]+)"/giu),
      ...slice.matchAll(/"price_amount":(\d{2,8})/giu),
      ...slice.matchAll(/(\d[\d\s\u00A0\u202F.,]{1,14})\s*₽/giu),
    ]
      .map((candidate) => parseRubPrice(candidate[1]) ?? parsePrice(candidate[1]) ?? Number(candidate[1]))
      .filter((value) => Number.isFinite(value) && value >= 10 && value <= 10_000_000);
    const price = priceCandidates.length
      ? Math.min(...priceCandidates)
      : (parseRubPrice(slice) ?? parsePrice(slice));
    if (price == null) {
      continue;
    }
    const availability = extractAvailabilityFlag(`${slice} ${contextText}`);
    if (availability === false) {
      continue;
    }
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      extractSourceSpecificImage(source, slice, absolute)
        || extractFirstMatch(slice, [
          /(https:\/\/goods-photos\.static1-sima-land\.com\/[^"'\\s]+\.(?:jpg|jpeg|png|webp|avif)[^"'\\s]*)/iu,
          /<img[^>]+(?:data-src|src)=["']([^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/iu,
          /"image"\s*:\s*"(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp|avif)[^"]*)"/iu,
        ])
        || null,
      { title, snippet: contextText },
    );
    const inferredInStock = availability ?? (price != null ? true : null);
    if (inferredInStock !== true) {
      continue;
    }
    seen.add(key);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: true,
      availability_text: "В наличии",
      delivery_text: extractDeliveryText(slice),
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(contextText, title),
    });
  }

  return dedupeOffers(offers);
}

function extractLamodaSearchOffers(html, baseUrl) {
  const text = String(html || "");
  if (!text) {
    return [];
  }
  const source = "runet";
  const offers = [];
  const seen = new Set();

  for (const match of text.matchAll(/"sku":"([A-Z0-9]{8,})"/g)) {
    const sku = String(match[1] || "").trim();
    if (!sku) {
      continue;
    }
    const start = Math.max(0, (match.index ?? 0) - 1400);
    const end = Math.min(text.length, (match.index ?? 0) + 3600);
    const slice = text.slice(start, end);
    if (!/"is_sellable":true/i.test(slice)) {
      continue;
    }

    const rawName = extractFirstMatch(slice, [
      /"name":"([^"]{4,220})"/iu,
      /"product_name":"([^"]{4,220})"/iu,
    ]);
    const brand = normalizeText(extractFirstMatch(slice, [
      /"brand":\{[^{}]{0,220}?"name":"([^"]{2,80})"/iu,
      /"brand_name":"([^"]{2,80})"/iu,
    ]));
    const title = normalizeMarketplaceResultTitle(
      source,
      [brand, rawName].filter(Boolean).join(" "),
      normalizeText(slice).slice(0, 260),
    );
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const price = parseRubPrice(extractFirstMatch(slice, [
      /"price_amount":(\d{2,8})/iu,
      /"prices":\[\{"price":"([\d\s.,]+)"/iu,
    ])) ?? parsePrice(extractFirstMatch(slice, [
      /"price_amount":(\d{2,8})/iu,
      /"prices":\[\{"price":"([\d\s.,]+)"/iu,
    ]));
    const thumbnail = extractFirstMatch(slice, [
      /"thumbnail":"([^"]+\.(?:jpg|jpeg|png|webp|avif)[^"]*)"/iu,
      /"gallery":\["([^"]+\.(?:jpg|jpeg|png|webp|avif)[^"]*)"/iu,
    ]);
    const imageUrl = normalizeOfferImageUrl(
      source,
      baseUrl,
      thumbnail ? absoluteUrl("https://a.lmcdn.ru/img236x341/", thumbnail) : null,
      { title },
    );
    const url = `https://www.lamoda.ru/p/${sku.toLowerCase()}/`;
    const key = canonicalOfferUrl({ source, url });
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);

    offers.push({
      source,
      title: title.slice(0, 220),
      url,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: brand || extractKnownBrand(title),
      in_stock: true,
      availability_text: "В наличии",
      delivery_text: null,
      source_domain: "www.lamoda.ru",
      snippet: chooseOfferSnippet(brand, rawName),
    });
  }

  return dedupeOffers(offers);
}

function extractRunetListingOffers(root, baseUrl) {
  const source = "runet";
  const offers = [];
  const seen = new Set();
  const baseHost = hostOf(baseUrl);
  const baseCanonical = canonicalOfferUrl({ source, url: baseUrl });
  // CPU guard: на retailer search-страницах бывает 500+ anchors, parent-walk × 7 = всплеск.
  const anchors = root.querySelectorAll("a[href]").slice(0, 220);

  for (const anchor of anchors) {
    const href = anchor.getAttribute("href") || "";
    const absolute = absoluteUrl(baseUrl, href);
    if (!absolute || !absolute.startsWith("http")) {
      continue;
    }
    const host = hostOf(absolute);
    if (!isRunetHost(host) || !belongsToSameCommercialSite(baseHost, host)) {
      continue;
    }
    if (canonicalOfferUrl({ source, url: absolute }) === baseCanonical) {
      continue;
    }
    if (isBlockedRunetProductUrl(absolute)) {
      continue;
    }

    const scope = chooseRunetProductCardNode(anchor) || anchor;
    const scopeNodes = [];
    let node = scope;
    let scopeHtml = typeof scope.toString === "function" ? String(scope.toString()) : "";
    let bestImageUrl = extractImageFromNode(scope, baseUrl, source);
    let price = extractSourceSpecificPrice(source, scopeHtml)
      ?? extractCommonPrice(parseHtml(scopeHtml))
      ?? null;
    let explicitAvailability = extractAvailabilityFlag(scopeHtml);
    for (let depth = 0; depth < 3 && node; depth += 1) {
      const text = normalizeText(node.text || "");
      if (text && !isLowSignal(text)) {
        scopeNodes.push(text);
      }
      if (typeof node.toString === "function" && scopeHtml.length < 9600) {
        scopeHtml = `${scopeHtml} ${String(node.toString())}`.trim();
      }
      if (!bestImageUrl) {
        bestImageUrl = extractImageFromNode(node, baseUrl, source);
      }
      if (price == null) {
        price = parseRubPrice(
          node.getAttribute?.("data-price")
          || node.getAttribute?.("content")
          || text
          || "",
        ) ?? parsePrice(
          node.getAttribute?.("data-price")
          || node.getAttribute?.("content")
          || text
          || "",
        );
      }
      if (explicitAvailability == null) {
        explicitAvailability = extractAvailabilityFlag(`${text} ${scopeHtml}`);
      }
      node = node.parentNode;
    }

    const context = chooseSearchCardContext(scopeNodes);
    const snippetCandidate = extractRunetSnippetText(scope, titleFromMarketplaceUrl(source, absolute), context);
    const urlTitle = titleFromMarketplaceUrl(source, absolute);
    let title = normalizeMarketplaceResultTitle(
      source,
      anchor.getAttribute("title")
        || anchor.querySelector("img")?.getAttribute("alt")
        || anchor.querySelector("h1,h2,h3,h4,h5,strong,b,[itemprop='name']")?.text
        || context
        || anchor.text
        || urlTitle
        || anchor.getAttribute("aria-label")
        || "",
      context,
    );
    if (/^(?:добавить в избранное|быстрый просмотр|в корзину|сравнить)$/iu.test(title) && urlTitle) {
      title = normalizeMarketplaceResultTitle(source, urlTitle, context);
    }
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    if (price == null && scopeHtml) {
      price = extractSourceSpecificPrice(source, scopeHtml)
        ?? extractCommonPrice(parseHtml(scopeHtml))
        ?? parseRubPrice(scopeHtml)
        ?? parsePrice(scopeHtml);
    }

    const productLikePath = looksLikeRunetProductPath(pathnameOf(absolute));
    const trustedRetailerHost = TRUSTED_RUNET_RETAILERS.some((domain) => host.includes(domain));
    const commerceSignals = /купить|в корзину|заказать|доставка|самовывоз|оплата|наличие|в наличии|₽|руб/iu.test(`${context} ${scopeHtml}`);
    if (!productLikePath && !trustedRetailerHost && !commerceSignals) {
      continue;
    }
    const availability = explicitAvailability ?? (
      (
        price != null
        && (
          /купить|в корзину|заказать|доставка|самовывоз|оплат/i.test(`${context} ${scopeHtml}`)
          || (trustedRetailerHost && productLikePath)
        )
      )
        ? true
        : (trustedRetailerHost && productLikePath ? true : null)
    );
    if (availability === false) {
      continue;
    }
    const resolvedInStock = availability === true;

    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      bestImageUrl
        || extractSourceSpecificImage(source, scopeHtml, absolute)
        || null,
      { title, snippet: snippetCandidate || context },
    );
    if (!imageUrl && price == null && !commerceSignals) {
      continue;
    }

    const key = canonicalOfferUrl({ source, url: absolute });
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);

    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: {},
      brand: extractKnownBrand(title),
      in_stock: resolvedInStock ? true : null,
      availability_text: extractAvailabilityText(`${context} ${scopeHtml}`)
        || (resolvedInStock ? "В наличии" : null),
      delivery_text: extractDeliveryText(`${context} ${scopeHtml}`),
      source_domain: host,
      snippet: chooseOfferSnippet(snippetCandidate, context, title),
    });
  }

  return dedupeOffers(offers);
}

function chooseRunetProductCardNode(anchor) {
  let node = anchor;
  let bestNode = anchor;
  let bestScore = -1;
  // depth уменьшен с 7 до 4 — CPU guard
  for (let depth = 0; depth < 4 && node; depth += 1) {
    const attrs = [
      node.getAttribute?.("class"),
      node.getAttribute?.("id"),
      node.getAttribute?.("data-testid"),
      node.getAttribute?.("data-test"),
      node.getAttribute?.("data-qa"),
      node.getAttribute?.("data-widget"),
      node.getAttribute?.("data-zone-name"),
      node.getAttribute?.("itemtype"),
      node.getAttribute?.("itemprop"),
    ].filter(Boolean).join(" ");
    const text = normalizeText(node.text || "");
    const html = typeof node.toString === "function" ? String(node.toString()) : "";
    const anchorCount = node.querySelectorAll?.("a[href]")?.length || 0;
    let score = 0;
    if (/(?:product|offer|goods|catalog-item|catalogitem|product-card|item-card|goods-card|result-item|product-item|sku|tile)/iu.test(attrs)) score += 10;
    if (/schema\.org\/product|itemlist/i.test(attrs)) score += 12;
    if (node.querySelector?.("img[src], img[data-src], img[srcset]")) score += 5;
    if (node.querySelector?.("[itemprop='price'], meta[itemprop='price'], [data-price], [class*='price'], [id*='price']")) score += 6;
    if (/\b(?:₽|руб\.?|в наличии|купить|в корзину|заказать|доставка)\b/iu.test(`${text} ${html}`)) score += 5;
    if (anchorCount >= 2 && anchorCount <= 6) score += 2;
    if (anchorCount > 10) score -= 5;
    if (text.length > 28 && text.length < 1800) score += 2;
    if (score > bestScore) {
      bestScore = score;
      bestNode = node;
    }
    node = node.parentNode;
  }
  return bestScore >= 4 ? bestNode : anchor;
}

function extractRunetSnippetText(scope, title = "", fallbackContext = "") {
  const candidates = [];
  const pushCandidate = (value) => {
    const cleaned = cleanOfferText(value, { allowEmpty: true });
    if (!cleaned || cleaned.length < 18 || cleaned.length > 260) {
      return;
    }
    if (looksLikeMostlyPrice(cleaned)) {
      return;
    }
    if (/^(?:купить|в корзину|сравнить|быстрый просмотр|подробнее|описание|характеристики)$/iu.test(cleaned)) {
      return;
    }
    if (
      title
      && fuzzyPhraseScore(cleaned, title) >= 0.94
      && cleaned.length <= Math.max(title.length + 16, 52)
    ) {
      return;
    }
    candidates.push(cleaned);
  };

  const selectors = [
    "[itemprop='description']",
    "[class*='description']",
    "[class*='subtitle']",
    "[class*='caption']",
    "[class*='text']",
    "[class*='content']",
    "p",
    "span",
    "div",
  ];
  for (const selector of selectors) {
    const nodes = scope?.querySelectorAll?.(selector) || [];
    for (const node of nodes.slice(0, 10)) {
      pushCandidate(node?.text || "");
    }
    if (candidates.length >= 4) {
      break;
    }
  }
  pushCandidate(fallbackContext);
  return chooseOfferSnippet(...candidates, fallbackContext, title) || "";
}

function extractJsonLdOffers(root, baseUrl, source) {
  const offers = [];
  for (const node of root.querySelectorAll("script[type='application/ld+json']")) {
    const raw = node.text || "";
    if (!raw.trim()) {
      continue;
    }
    const parsed = safeJsonParse(raw);
    if (!parsed) {
      continue;
    }
    for (const item of walkStructuredObjects(parsed)) {
      const offer = offerFromStructuredObject(item, baseUrl, source);
      if (offer) {
        offers.push(offer);
      }
    }
  }
  return offers;
}

function extractMicrodataOffers(root, baseUrl, source) {
  const offers = [];
  for (const node of root.querySelectorAll("[itemtype*='Product']")) {
    const title = normalizeText(itempropText(node, "name"));
    if (title.length < 4) {
      continue;
    }
    const priceText = itempropText(node, "price");
    const url = absoluteUrl(baseUrl, itempropAttr(node, "url", "href") || baseUrl);
    const image = absoluteUrl(baseUrl, itempropAttr(node, "image", "src") || "");
    offers.push({
      source,
      title,
      url,
      current_price: parsePrice(priceText),
      currency: "RUB",
      image_url: image || null,
      specs: extractSimpleSpecs(node),
      source_domain: hostOf(url),
      snippet: null,
    });
  }
  return offers;
}

function offerFromStructuredObject(item, baseUrl, source) {
  if (!item || typeof item !== "object") {
    return null;
  }

  const type = String(item["@type"] || "").toLowerCase();
  if (!type.includes("product") && !type.includes("offer")) {
    return null;
  }

  const offerBlock = isRecord(item.offers) ? item.offers : {};
  const image = Array.isArray(item.image) ? item.image[0] : item.image;
  const url = absoluteUrl(baseUrl, String(item.url || offerBlock.url || baseUrl));
  const title = normalizeText(item.name || item.description || "");
  if (!title) {
    return null;
  }

  const specs = {};
  for (const key of ["brand", "sku", "mpn", "description", "model"]) {
    const value = item[key];
    if (!value) {
      continue;
    }
    if (typeof value === "object" && value !== null) {
      specs[key] = normalizeText(value.name || JSON.stringify(value));
    } else {
      specs[key] = normalizeText(String(value));
    }
  }

  return {
    source,
    title: title.slice(0, 220),
    url,
    current_price: parsePrice(String(offerBlock.price || item.price || "")),
    currency: "RUB",
    image_url: image ? absoluteUrl(baseUrl, String(image)) : null,
    specs,
    brand: normalizeText(
      typeof item.brand === "object" && item.brand !== null
        ? item.brand.name || ""
        : item.brand || specs.brand || extractKnownBrand(title),
    ) || null,
    in_stock: extractAvailabilityFlag(String(offerBlock.availability || item.availability || "")),
    availability_text: extractAvailabilityText(String(offerBlock.availability || item.availability || "")),
    delivery_text: normalizeText(
      offerBlock.shippingDetails?.deliveryTime?.name
      || offerBlock.shippingDetails?.deliveryTime?.description
      || "",
    ) || null,
    source_domain: hostOf(url),
    snippet: null,
  };
}

function offersFromWildberriesPayload(payload) {
  const products = payload?.products || payload?.data?.products || [];
  const offers = [];

  for (const product of products) {
    const productId = product?.id;
    if (!productId) {
      continue;
    }
    const sizes = product?.sizes || [];
    const priceBlock = sizes[0]?.price || {};
    const rawPrice = priceBlock.product || priceBlock.basic;
    const price = typeof rawPrice === "number" ? rawPrice / 100 : null;
    const image = buildWildberriesImageUrl(productId, "c246x328");
    const totalQuantity = typeof product?.totalQuantity === "number" ? product.totalQuantity : null;
    const inStock = totalQuantity == null ? true : totalQuantity > 0;

    // Извлекаем характеристики из payload WB
    const colors = Array.isArray(product?.colors)
      ? product.colors.map((c) => normalizeText(c?.name || "")).filter(Boolean).slice(0, 3).join(", ")
      : "";
    const sizesText = Array.isArray(sizes)
      ? sizes.map((s) => normalizeText(s?.name || s?.origName || "")).filter(Boolean).slice(0, 6).join(", ")
      : "";
    const kindText = normalizeText(product?.kindId || product?.subjectName || product?.entity || "");

    offers.push({
      source: "wildberries",
      title: normalizeText(product?.name || `Wildberries #${productId}`),
      url: `https://www.wildberries.ru/catalog/${productId}/detail.aspx`,
      current_price: price,
      currency: "RUB",
      image_url: image,
      specs: compactObject({
        brand: product?.brand || null,
        supplier: product?.supplier || null,
        rating: product?.reviewRating != null ? String(product.reviewRating) : null,
        feedbacks: product?.feedbacks != null ? String(product.feedbacks) : null,
        total_quantity: totalQuantity != null ? String(totalQuantity) : null,
        color: colors || null,
        size: sizesText || null,
        category: kindText || null,
      }),
      brand: normalizeText(product?.brand || "") || null,
      in_stock: inStock,
      availability_text: inStock ? "В наличии" : "Нет в наличии",
      delivery_text: null,
      source_domain: "www.wildberries.ru",
      snippet: normalizeText(product?.entity || ""),
    });
  }

  return offers;
}

function buildWildberriesImageUrl(productId, size = "c246x328") {
  const nmId = Number(productId);
  if (!Number.isFinite(nmId) || nmId <= 0) {
    return null;
  }
  const vol = Math.floor(nmId / 100000);
  const part = Math.floor(nmId / 1000);
  const basket = wildberriesBasketHost(vol);
  if (!basket) {
    return null;
  }
  return `https://basket-${basket}.wbbasket.ru/vol${vol}/part${part}/${nmId}/images/${size}/1.webp`;
}

function wildberriesBasketHost(vol) {
  if (vol >= 0 && vol <= 143) return "01";
  if (vol <= 287) return "02";
  if (vol <= 431) return "03";
  if (vol <= 719) return "04";
  if (vol <= 1007) return "05";
  if (vol <= 1061) return "06";
  if (vol <= 1115) return "07";
  if (vol <= 1169) return "08";
  if (vol <= 1313) return "09";
  if (vol <= 1601) return "10";
  if (vol <= 1655) return "11";
  if (vol <= 1919) return "12";
  if (vol <= 2045) return "13";
  if (vol <= 2189) return "14";
  if (vol <= 2405) return "15";
  if (vol <= 2621) return "16";
  if (vol <= 2837) return "17";
  return "18";
}

async function rankOffers(normalized, offers, topK, env, runtime = createRuntimeContext()) {
  const preparedOffers = crossFillOfferImages(offers, normalized);
  const prices = preparedOffers.map((offer) => offer.current_price).filter((value) => typeof value === "number");
  const medianPrice = prices.length ? median(prices) : null;

  let ranked = dedupeOffers(preparedOffers)
    .map((offer) => scoreOffer(normalized, offer, medianPrice))
    .sort(compareRankedOffers);

  if (getSearchProfile(runtime).id === "deep") {
    ranked = await maybeRerankWithGroq(env, normalized, ranked);
  }

  const topOffers = selectDiversifiedTopOffers(ranked, topK);
  const summaryOffers = ranked.slice(0, Math.min(ranked.length, Math.max(topK * 2, topK)));
  return {
    offers: topOffers,
    summaries: buildSummaries(summaryOffers),
  };
}

function selectDiversifiedTopOffers(ranked, topK) {
  const groups = new Map();
  for (const source of SOURCE_ORDER) {
    groups.set(source, []);
  }
  for (const offer of ranked) {
    if (!groups.has(offer.source)) {
      groups.set(offer.source, []);
    }
    groups.get(offer.source).push(offer);
  }

  const activeSources = SOURCE_ORDER.filter((source) => (groups.get(source) || []).length);
  if (activeSources.length <= 1) {
    return ranked.slice(0, topK);
  }

  const perSourceTarget = Math.max(1, Math.floor(topK / activeSources.length));
  const selected = [];
  const seen = new Set();

  for (let index = 0; index < perSourceTarget; index += 1) {
    for (const source of activeSources) {
      const offer = groups.get(source)?.[index];
      if (!offer) continue;
      const key = `${offer.source}|${offer.url}|${offer.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push(offer);
      if (selected.length >= topK) {
        return selected;
      }
    }
  }

  for (const offer of ranked) {
    const key = `${offer.source}|${offer.url}|${offer.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(offer);
    if (selected.length >= topK) {
      break;
    }
  }

  return selected;
}

function scoreOffer(normalized, offer, medianPrice) {
  const titleTokens = tokenize(String(offer.title).toLowerCase());
  const titleLemmas = titleTokens.map(approxLemma);
  const offerTokenIndex = buildOfferTokenIndex(offer);
  const queryTokens = buildRelevantQueryTokens(normalized);
  const criticalTokens = buildCriticalQueryTokens(normalized);
  const textScore = tokenOverlap(informativeTokens(normalized.tokens), titleTokens);
  const lemmaScore = tokenOverlap(informativeTokens(normalized.lemmas), titleLemmas);
  const softHits = countSoftTokenHits(queryTokens, offerTokenIndex);
  const criticalHits = countSoftTokenHits(criticalTokens, offerTokenIndex);
  const exactPhrase = normalized.canonical_query
    && String(offer.title).toLowerCase().includes(String(normalized.canonical_query).toLowerCase());

  const reasons = [];
  let expectedHits = 0;
  let expectedTotal = 0;
  for (const [key, value] of Object.entries(normalized.expected_attributes || {})) {
    if (!value || key === "numeric") {
      continue;
    }
    expectedTotal += 1;
    const candidates = Array.isArray(value) ? value : [value];
    const haystack = `${String(offer.title).toLowerCase()} ${JSON.stringify(offer.specs || {}).toLowerCase()}`;
    if (candidates.some((candidate) => haystack.includes(String(candidate).toLowerCase()))) {
      expectedHits += 1;
      reasons.push(`attribute:${key}`);
    }
  }

  let synonymBonus = 0;
  for (const synonym of normalized.synonyms || []) {
    if (String(offer.title).toLowerCase().includes(String(synonym).toLowerCase())) {
      synonymBonus = 0.04;
      reasons.push(`synonym:${synonym}`);
      break;
    }
  }

  const negativeTerms = (normalized.negative_terms || []).filter(Boolean);
  const haystack = `${String(offer.title).toLowerCase()} ${JSON.stringify(offer.specs || {}).toLowerCase()} ${String(offer.snippet || "").toLowerCase()}`;
  const negativePenalty = negativeTerms.some((term) => haystack.includes(String(term).toLowerCase())) ? 0.18 : 0;
  const fuzzyBonus = fuzzyPhraseScore(normalized.canonical_query, String(offer.title || ""));

  let pricePenalty = 0;
  let priceDeviation = null;
  if (medianPrice && typeof offer.current_price === "number" && medianPrice > 0) {
    priceDeviation = Math.abs(offer.current_price - medianPrice) / medianPrice;
    if (priceDeviation > 0.8) {
      pricePenalty = 0.12;
      reasons.push("price_outlier");
    } else if (priceDeviation < 0.15) {
      reasons.push("price_cluster");
    }
  }

  let completeness = 0;
  if (offer.current_price != null) completeness += 0.04;
  if (offer.image_url) completeness += 0.04;
  if (offer.specs && Object.keys(offer.specs).length) completeness += 0.05;

  const sourceWeight = SOURCE_WEIGHTS[offer.source] || 0.75;
  const score = clamp(
    0.34 * textScore
      + 0.24 * lemmaScore
      + 0.14 * fuzzyBonus
      + 0.08 * Number(Boolean(exactPhrase))
      + 0.06 * Math.min(expectedHits, 3)
      + synonymBonus
      + completeness
      + 0.12 * sourceWeight
      - pricePenalty
      - negativePenalty,
    0,
    1.5,
  );

  if (textScore > 0.85) {
    reasons.push("title_match");
  }
  if (lemmaScore > 0.8) {
    reasons.push("lemma_match");
  }
  if (exactPhrase) {
    reasons.push("exact_phrase");
  }
  if (negativePenalty) {
    reasons.push("negative_term");
  }

  const attributeCoverage = expectedTotal > 0 ? expectedHits / expectedTotal : 0;
  const tokenCoverage = queryTokens.length ? softHits / queryTokens.length : 0;
  const criticalCoverage = criticalTokens.length ? criticalHits / criticalTokens.length : 0;
  const matchPercent = clamp(
    Math.round(
      8
      + tokenCoverage * 44
      + criticalCoverage * 22
      + attributeCoverage * 18
      + textScore * 8
      + lemmaScore * 6
      + fuzzyBonus * 10
      + (exactPhrase ? 10 : 0)
      - (negativePenalty ? 18 : 0),
    ),
    6,
    99,
  );

  return {
    ...offer,
    relevance_score: Number(score.toFixed(4)),
    match_percent: matchPercent,
    match_reasons: [...new Set(reasons)],
    price_deviation: priceDeviation,
    market_hint: deriveMarketHint(offer.current_price, medianPrice),
  };
}

function buildSummaries(offers) {
  const bySource = new Map();
  for (const offer of offers) {
    if (!bySource.has(offer.source)) {
      bySource.set(offer.source, []);
    }
    bySource.get(offer.source).push(offer);
  }

  return SOURCE_ORDER
    .filter((source) => bySource.has(source))
    .map((source) => {
      const sourceOffers = bySource.get(source);
      const prices = collectReasonableOfferPrices(sourceOffers);
      return {
        source,
        offers_found: sourceOffers.length,
        min_price: prices.length ? Math.min(...prices) : null,
        max_price: prices.length ? Math.max(...prices) : null,
        median_price: prices.length ? median(prices) : null,
        avg_price: prices.length ? Number((prices.reduce((sum, value) => sum + value, 0) / prices.length).toFixed(2)) : null,
        errors: [],
        top_titles: sourceOffers.slice(0, 3).map((offer) => offer.title),
      };
    });
}

function buildMarketOverview(offers) {
  const prices = collectReasonableOfferPrices(offers);
  if (!prices.length) {
    return {
      offers_priced: 0,
      min_price: null,
      max_price: null,
      avg_price: null,
    };
  }
  return {
    offers_priced: prices.length,
    min_price: Math.min(...prices),
    max_price: Math.max(...prices),
    median_price: median(prices),
    avg_price: Number((prices.reduce((sum, value) => sum + value, 0) / prices.length).toFixed(2)),
  };
}

function collectReasonableOfferPrices(offers) {
  const prices = (offers || [])
    .map((offer) => offer?.current_price)
    .filter((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
  if (prices.length < 4) {
    return prices;
  }
  const mid = median(prices);
  if (!mid || !Number.isFinite(mid)) {
    return prices;
  }
  const filtered = prices.filter((value) => value >= mid * 0.4 && value <= mid * 2.5);
  return filtered.length >= Math.max(3, Math.floor(prices.length * 0.55)) ? filtered : prices;
}

function deriveMarketHint(price, medianPrice) {
  if (typeof price !== "number" || typeof medianPrice !== "number" || medianPrice <= 0) {
    return null;
  }
  if (price <= medianPrice * 0.88) {
    return "Ниже рынка";
  }
  if (price >= medianPrice * 1.12) {
    return "Выше рынка";
  }
  return "В рынке";
}

function mergeSourceErrors(sourceNames, summaries, sourceErrors) {
  const summaryBySource = new Map(summaries.map((summary) => [summary.source, summary]));
  return sourceNames.map((source) => {
    const summary = summaryBySource.get(source) || {
      source,
      offers_found: 0,
      min_price: null,
      max_price: null,
      avg_price: null,
      errors: [],
      top_titles: [],
    };
    return {
      ...summary,
      errors: sourceErrors.get(source) || summary.errors || [],
    };
  });
}

function decideStatus(errors, offers) {
  if (!offers.length && errors.length) {
    return "failed";
  }
  return offers.length ? "completed" : "failed";
}

function humanizeConnectorError(source, error) {
  const message = String(error?.message || error || "");
  if (message.includes("HTTP 403") || message.includes("HTTP 451") || message.includes("HTTP 498")) {
    return `${source}: источник временно закрыл доступ для автоматического запроса`;
  }
  if (message.includes("HTTP 429")) {
    return `${source}: источник ограничил частоту запросов`;
  }
  if (message.toLowerCase().includes("timeout")) {
    return `${source}: источник отвечает слишком долго`;
  }
  if (message.toLowerCase().includes("network")) {
    return `${source}: временная сетевая ошибка`;
  }
  return `${source}: ${message || "ошибка источника"}`;
}

async function fetchText(url, env, runtime = createRuntimeContext(), options = {}) {
  return memoizeRuntimePromise(
    runtime.textCache,
    JSON.stringify(["text", url, options.acceptStatuses || [200], options.cacheSeconds || 0, options.readerFallback !== false]),
    async () => {
      try {
        return await fetchTextDirect(url, env, options);
      } catch (error) {
        if (!options.readerFallback || !shouldUseReaderFallback(url, error)) {
          throw error;
        }
        const mirrored = await fetchReaderText(url, env, runtime, options);
        if (mirrored) {
          return mirrored;
        }
        throw error;
      }
    },
  );
}

async function fetchTextDirect(url, env, options = {}) {
  const controller = new AbortController();
  const timeoutMs = Number(options.timeoutMs || env.REQUEST_TIMEOUT_MS || 12000);
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);

  try {
    const response = await Promise.race([
      fetch(url, {
        method: "GET",
        headers: {
          ...SEARCH_HEADERS,
          ...(options.headers || {}),
        },
        redirect: "follow",
        signal: controller.signal,
        cf: {
          cacheTtl: options.cacheSeconds ?? 0,
          cacheEverything: false,
        },
      }),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);

    const allowed = options.acceptStatuses || [200];
    if (!allowed.includes(response.status)) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.text();
  } catch (error) {
    if (String(error).includes("AbortError") || String(error).includes("timeout")) {
      throw new Error("timeout");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function buildOzonAppApiUrls(pathname) {
  const normalizedPath = String(pathname || "").trim();
  if (!normalizedPath) {
    return [];
  }
  const path = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;
  const variants = new Set([path]);
  if (path.startsWith("/search/") && !/layout_container=/i.test(path)) {
    const separator = path.includes("?") ? "&" : "?";
    variants.add(`${path}${separator}layout_container=searchResultsV2&layout_page_index=1&page=1`);
    variants.add(`${path}${separator}layout_container=searchResultsV2`);
    variants.add(`${path}${separator}layout_container=categorySearchMegapagination&layout_page_index=1&page=1`);
    if (!/[?&]__rr=/i.test(path)) {
      variants.add(`${path}${separator}__rr=1`);
      variants.add(`${path}${separator}__rr=1&layout_container=searchResultsV2&layout_page_index=1&page=1`);
      variants.add(`${path}${separator}__rr=1&layout_container=searchResultsV2`);
      variants.add(`${path}${separator}__rr=1&layout_container=categorySearchMegapagination&layout_page_index=1&page=1`);
    }
  }
  const urls = [];
  for (const variant of variants) {
    for (const encodedPath of encodeOzonComposerPathVariants(variant)) {
      urls.push(
        `https://api.ozon.ru/composer-api.bx/page/json/v2?url=${encodedPath}`,
        `https://api.ozon.ru/composer-api.bx/page/json/v1?url=${encodedPath}`,
        `https://www.ozon.ru/composer-api.bx/page/json/v2?url=${encodedPath}`,
        `https://www.ozon.ru/api/composer-api.bx/page/json/v2?url=${encodedPath}`,
        `https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url=${encodedPath}`,
        `https://www.ozon.ru/api/composer-api.bx/page/json/v2?url=${encodedPath}&__rr=1`,
        `https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url=${encodedPath}&__rr=1`,
      );
    }
  }
  return [...new Set(urls)];
}

function encodeOzonComposerPathVariants(pathname) {
  const raw = String(pathname || "").trim();
  if (!raw) {
    return [];
  }
  const prepared = uniqueStrings([
    raw,
    decodeHtmlLikeText(raw),
    safeDecodeURIComponent(raw),
    safeDecodeURIComponent(decodeHtmlLikeText(raw)),
  ])
    .filter(Boolean)
    .map((value) => value.startsWith("/") ? value : `/${value}`);
  return uniqueStrings(prepared.map((value) => encodeURIComponent(value)));
}

async function fetchOzonAppPayloadText(pathname, env) {
  const headerVariants = [
    OZON_APP_HEADERS,
    {
      Accept: "application/json,text/plain,*/*",
      "User-Agent": "Mozilla/5.0",
      Referer: "https://www.ozon.ru/",
      Origin: "https://www.ozon.ru",
      "X-Requested-With": "ru.ozon.app.android",
    },
    {
      Accept: "application/json,text/plain,*/*",
      Referer: "https://www.ozon.ru/",
    },
    {},
  ];
  for (const url of buildOzonAppApiUrls(pathname)) {
    for (const headers of headerVariants) {
      try {
        const text = await fetchTextDirect(url, env, {
          cacheSeconds: 0,
          timeoutMs: Math.max(10_000, Number(env.REQUEST_TIMEOUT_MS || 12000)),
          headers,
        });
        if (
          text
          && text.length > 40
          && !looksBlockedHtml(text)
          && !/"challengeURL"\s*:|"incidentId"\s*:|"ozon:\/\/home"/iu.test(text)
        ) {
          return text;
        }
      } catch {
        // try the next header variant
      }
    }
  }
  return "";
}

function wildberriesRequestHeaders(query) {
  const normalizedQuery = encodeURIComponent(String(query || "").trim());
  return {
    Accept: "*/*",
    Origin: "https://www.wildberries.ru",
    Referer: `https://www.wildberries.ru/catalog/0/search.aspx?search=${normalizedQuery}`,
    "x-queryid": `qid${Date.now()}`,
    "x-userid": "0",
  };
}

function marketplaceRequestHeaders(source, targetUrl = "", query = "") {
  const trimmedQuery = String(query || "").trim();
  if (source === "wildberries") {
    return {
      ...wildberriesRequestHeaders(trimmedQuery || new URL(String(targetUrl || "https://www.wildberries.ru/")).searchParams.get("search") || ""),
      Referer: targetUrl && /wildberries\.ru/iu.test(targetUrl)
        ? targetUrl
        : `https://www.wildberries.ru/catalog/0/search.aspx?search=${encodeURIComponent(trimmedQuery)}`,
    };
  }

  if (source === "ozon") {
    const fallbackUrl = trimmedQuery
      ? `https://www.ozon.ru/search/?from_global=true&text=${encodeURIComponent(trimmedQuery)}`
      : "https://www.ozon.ru/";
    return {
      ...OZON_APP_HEADERS,
      Origin: "https://www.ozon.ru",
      Referer: targetUrl && /ozon\.ru/iu.test(targetUrl) ? targetUrl : fallbackUrl,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "Upgrade-Insecure-Requests": "1",
      "Sec-CH-UA": "\"Chromium\";v=\"124\", \"Google Chrome\";v=\"124\", \"Not-A.Brand\";v=\"99\"",
      "Sec-CH-UA-Mobile": "?0",
      "Sec-CH-UA-Platform": "\"macOS\"",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-site",
      "Sec-Fetch-User": "?1",
    };
  }

  if (source === "yandex_market") {
    const fallbackUrl = trimmedQuery
      ? `https://m.market.yandex.ru/search?text=${encodeURIComponent(trimmedQuery)}`
      : "https://m.market.yandex.ru/";
    return {
      Accept: SEARCH_HEADERS.accept,
      Origin: "https://m.market.yandex.ru",
      Referer: targetUrl && /(market\.yandex\.ru|yandex\.market)/iu.test(targetUrl) ? targetUrl : fallbackUrl,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "User-Agent": YANDEX_MOBILE_USER_AGENT,
      "Upgrade-Insecure-Requests": "1",
      "Sec-CH-UA": "\"Mobile Safari\";v=\"17\", \"Not-A.Brand\";v=\"99\"",
      "Sec-CH-UA-Mobile": "?1",
      "Sec-CH-UA-Platform": "\"iOS\"",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-site",
      "Sec-Fetch-User": "?1",
    };
  }

  return {};
}

async function fetchJson(url, env, runtime = createRuntimeContext(), options = {}) {
  return memoizeRuntimePromise(
    runtime.jsonCache,
    JSON.stringify(["json", url, options.acceptStatuses || [200], options.cacheSeconds || 0]),
    async () => {
      const raw = await fetchText(url, env, runtime, options);
      return JSON.parse(raw);
    },
  );
}

async function fetchReaderText(url, env, runtime = createRuntimeContext(), options = {}) {
  return memoizeRuntimePromise(
    runtime.readerCache,
    JSON.stringify(["reader", url, options.cacheSeconds || 0]),
    async () => {
      const readerUrl = buildReaderUrl(url);
      const controller = new AbortController();
      const timeoutMs = Number(options.timeoutMs || env.REQUEST_TIMEOUT_MS || 12000);
      const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);

      try {
        const response = await Promise.race([
          fetch(readerUrl, {
            method: "GET",
            headers: {
              "accept-language": SEARCH_HEADERS["accept-language"],
              accept: "text/plain,text/markdown;q=0.9,*/*;q=0.5",
              "user-agent": SEARCH_HEADERS["user-agent"],
            },
            signal: controller.signal,
            cf: {
              cacheTtl: options.cacheSeconds ?? 0,
              cacheEverything: false,
            },
          }),
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error("timeout")), timeoutMs);
          }),
        ]);
        if (!response.ok) {
          return "";
        }
        return response.text();
      } catch {
        return "";
      } finally {
        clearTimeout(timer);
      }
    },
  );
}

function dedupeOffers(offers) {
  const unique = new Map();
  for (const offer of offers) {
    const key = `${offer.source}|${canonicalOfferUrl(offer)}|${String(offer.title).toLowerCase()}`;
    if (!unique.has(key)) {
      unique.set(key, offer);
    }
  }
  return [...unique.values()];
}

function sanitizeOffers(source, offers, normalized) {
  return consolidateOffersByUrl(offers)
    .map((offer) => normalizeOfferAvailability(source, offer))
    .filter((offer) => isOfferAllowedForSource(source, offer))
    .filter((offer) => isOfferInStockForDisplay(source, offer))
    .filter((offer) => matchesPrimaryDeviceIntent(normalized, offer))
    .filter((offer) => matchesRequestedCategory(normalized, offer))
    .filter((offer) => isOfferRelevantForQuery(normalized, offer));
}

function matchesPrimaryDeviceIntent(normalized, offer) {
  if (!queryImpliesPrimaryDevice(normalized) || queryLooksLikeAccessory(normalized)) {
    return true;
  }
  const haystack = [
    offer?.title || "",
    offer?.snippet || "",
    JSON.stringify(offer?.specs || {}),
    offer?.url || "",
  ].join(" ").toLowerCase();
  return !looksLikeAccessory(haystack);
}

function matchesRequestedCategory(normalized, offer) {
  const requestedCategory = detectRequestedCategory(normalized);
  if (!requestedCategory) {
    return true;
  }
  const categoryHaystack = [
    offer?.title || "",
    JSON.stringify(offer?.specs || {}),
    offer?.url || "",
  ].join(" ").toLowerCase();
  return offerMatchesRequestedCategory(requestedCategory, categoryHaystack)
    && passesCategorySpecificGuards(requestedCategory, categoryHaystack);
}

function consolidateOffersByUrl(offers) {
  const merged = new Map();
  for (const offer of offers) {
    if (!offer?.url) continue;
    const preparedOffer = sanitizeOfferRecord(offer);
    const key = `${preparedOffer.source}|${canonicalOfferUrl(preparedOffer)}`;
    const existing = merged.get(key);
    const normalizedOffer = {
      ...preparedOffer,
      url: canonicalOfferUrl(preparedOffer),
    };
    if (!existing) {
      merged.set(key, normalizedOffer);
      continue;
    }
    merged.set(key, {
      ...existing,
      url: canonicalOfferUrl(normalizedOffer),
      title: chooseBetterOfferTitle(existing.title, normalizedOffer.title),
      current_price: chooseBetterOfferPrice(existing.current_price, normalizedOffer.current_price),
      image_url: chooseBetterOfferImage(existing.image_url, normalizedOffer.image_url),
      specs: compactObject({
        ...(existing.specs || {}),
        ...(normalizedOffer.specs || {}),
      }),
      snippet: chooseBetterOfferSnippet(existing.snippet, normalizedOffer.snippet),
      brand: existing.brand || normalizedOffer.brand || null,
      in_stock: normalizedOffer.in_stock ?? existing.in_stock ?? null,
      availability_text: existing.availability_text || normalizedOffer.availability_text || null,
      delivery_text: existing.delivery_text || normalizedOffer.delivery_text || null,
      source_domain: existing.source_domain || normalizedOffer.source_domain,
    });
  }
  return dedupeOffers([...merged.values()]);
}

function sanitizeOfferRecord(offer) {
  const snippet = cleanOfferText(offer.snippet, { allowEmpty: true });
  const canonicalUrl = canonicalizeMarketplaceProductUrl(offer.source, offer.url);
  let title = normalizeMarketplaceResultTitle(
    offer.source || "",
    cleanOfferText(offer.title),
    snippet,
  ) || cleanOfferText(offer.title);
  const urlTitle = titleFromMarketplaceUrl(offer.source, canonicalUrl || offer.url || "");
  if (
    urlTitle
    && (
      /\b(?:отзыв|отзывы|характеристик|questions?|review|reviews|features)\b/iu.test(title)
      || /^(?:добавить в избранное|быстрый просмотр|в корзину|сравнить|купить|подробнее)$/iu.test(title)
      || /^([a-zа-яё0-9-]{3,})\s+\1$/iu.test(title)
      || hasSuspiciousMixedScript(title)
      || offerTitleQuality(urlTitle) >= offerTitleQuality(title) + 6
    )
  ) {
    title = urlTitle;
  }
  // Извлекаем характеристики из конца title и переносим их в specs.
  const { cleanedTitle, extractedSpecs } = splitTitleAndSpecs(title || "");
  if (cleanedTitle && cleanedTitle.length >= 8) {
    title = cleanedTitle;
  }
  const imageUrl = normalizeOfferImageUrl(
    offer.source,
    canonicalUrl || offer.url,
    offer.image_url,
    { title, snippet },
  );
  return {
    ...offer,
    url: canonicalUrl || offer.url,
    title: title || normalizeText(offer.title || "").slice(0, 220),
    current_price: typeof offer.current_price === "number" && offer.current_price > 0
      ? offer.current_price
      : null,
    snippet: snippet || null,
    image_url: imageUrl,
    specs: cleanOfferSpecs({ ...(offer.specs || {}), ...extractedSpecs }),
    brand: normalizeText(offer.brand || extractKnownBrand(offer.title || "") || "").slice(0, 48) || null,
    availability_text: cleanOfferText(offer.availability_text, { allowEmpty: true }) || null,
    delivery_text: cleanOfferText(offer.delivery_text, { allowEmpty: true }) || null,
  };
}

// Вытаскивает характеристики из конца названия и возвращает чистый title + специфичные поля.
// Пример: "Смартфон Apple iPhone 15 128 GB dual nano SIM eSIM чёрный"
//   → { cleanedTitle: "Смартфон Apple iPhone 15", extractedSpecs: { storage: "128 GB", sim: "Dual nano SIM + eSIM", color: "чёрный" } }
function splitTitleAndSpecs(title) {
  const original = normalizeText(title || "");
  if (!original || original.length < 12) {
    return { cleanedTitle: original, extractedSpecs: {} };
  }
  const specs = {};
  let working = original;

  // Цвета — вытаскиваем из конца строки
  const colorPattern = /\s+(чёрн(?:ый|ая|ое|ые)|чёрн|черн(?:ый|ая|ое|ые)?|бел(?:ый|ая|ое|ые)|син(?:ий|яя|ее|ие)|голуб(?:ой|ая|ое|ые)|красн(?:ый|ая|ое|ые)|зелён(?:ый|ая|ое|ые)|жёлт(?:ый|ая|ое|ые)|серебрист(?:ый|ая|ое|ые)|сер(?:ый|ая|ое|ые)|розов(?:ый|ая|ое|ые)|золот(?:ой|ая|ое|ые)|фиолетов(?:ый|ая|ое|ые)|оранжев(?:ый|ая|ое|ые)|корич(?:невый|невая|невое|невые)|тёмная\s+ночь|темная\s+ночь|graphite|midnight|starlight|black|white|blue|red|green|yellow|silver|gray|grey|pink|gold|purple|orange|brown)(?:\s+\1)*\s*$/iu;
  const colorMatch = working.match(colorPattern);
  if (colorMatch) {
    specs.color = normalizeText(colorMatch[1]).replace(/^./, (c) => c.toLowerCase());
    working = working.slice(0, working.length - colorMatch[0].length).trim();
  }

  // Память/хранилище: "128 GB", "256 ГБ", "1 TB", "512 ГБ"
  const storageMatch = working.match(/\b(\d{1,4})\s*(GB|ГБ|TB|ТБ|MB|МБ)\b/iu);
  if (storageMatch) {
    specs.storage = `${storageMatch[1]} ${storageMatch[2].toUpperCase().replace(/Г/g, "Г").replace(/Б/g, "Б")}`;
    // Не удаляем из title (storage часто важна для идентификации варианта телефона)
  }

  // SIM-конфигурация: "dual nano SIM eSIM", "nano SIM + eSIM", "2 SIM"
  const simMatch = working.match(/\s+(dual\s+nano\s+SIM(?:\s+eSIM)?|nano\s+SIM\s*\+\s*eSIM|nano\s+SIM\s+(?:nano\s+SIM|eSIM)|2\s+SIM|esim\s+поддерживается)/iu);
  if (simMatch) {
    specs.sim = normalizeText(simMatch[1]);
    working = working.replace(simMatch[0], "").trim();
  }

  // Очищаем мусорные хвосты
  working = working
    .replace(/\s*\.\.\.\s*$/u, "")
    .replace(/\s+[-–—•·,]\s*$/u, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // Если после очистки title слишком короткий или пустой — возвращаем оригинал
  if (working.length < 8) {
    return { cleanedTitle: original, extractedSpecs: specs };
  }

  return { cleanedTitle: working.slice(0, 220), extractedSpecs: specs };
}

function normalizeOfferAvailability(source, offer) {
  const sourceName = source || offer.source || "";
  let inStock = typeof offer.in_stock === "boolean" ? offer.in_stock : null;
  let availabilityText = cleanOfferText(offer.availability_text, { allowEmpty: true }) || null;
  const offerPath = pathnameOf(offer.url || "");
  const looksLikeProductPath = (SOURCE_RULES[sourceName]?.paths || []).some((pattern) => offerPath.includes(pattern));
  const looksLikeRunetProduct = sourceName === "runet" && looksLikeRunetProductPath(offerPath);
  const signalText = [
    availabilityText,
    offer.delivery_text,
    offer.snippet,
    offer.title,
    JSON.stringify(offer.specs || {}),
  ].filter(Boolean).join(" ");
  const extractedAvailability = extractAvailabilityFlag(signalText);

  const negativePattern = /такой страницы не существует|страница не найдена|товар закончился|товар недоступен|нет в продаже|нет в наличии|нет в магазин|временно (?:отсутству|нет)|снят(?:о|а|ы)?\s+с\s+продажи|снят[ао]?\s+с\s+производства|под\s+заказ|только под заказ|ожидается поступление|скоро в продаже|архив(?:ный)?\s+товар|по\s+предзаказу|предзаказ|sold\s*out|out\s+of\s+stock|not\s+available|unavailable|распродан|раскуплен/iu;
  if (negativePattern.test(signalText)) {
    inStock = false;
    availabilityText ||= "Нет в наличии";
  } else if (typeof extractedAvailability === "boolean") {
    inStock = extractedAvailability;
    availabilityText ||= extractAvailabilityText(signalText);
  }

  if (inStock == null && MARKETPLACE_ONLY_SOURCES.has(sourceName)) {
    // Жёсткий positive-сигнал в любом тексте оффера
    const strongPositive = /(в корзину|добавить в корзину|купить сейчас|можно купить|есть в наличии|остал(?:ся|ось|ись)\s+\d|забрать сегодня|самовывоз сегодня|готов к отправке|на складе)/i.test(signalText);
    // Слабые сигналы — нужны минимум два или price+path
    const weakBuyable = /(купить|доставка|самовывоз|забрать|получите|доступен|в наличии)/i.test(signalText);
    const hasPriceAndPath = typeof offer.current_price === "number" && looksLikeProductPath;
    const hasDeliveryHint = Boolean(offer.delivery_text) && /\b(?:завтра|сегодня|послезавтра|через\s+\d|\d+\s+(?:час|день|дня|дней)|быстр)/iu.test(String(offer.delivery_text));

    if (strongPositive || (weakBuyable && hasPriceAndPath) || (hasPriceAndPath && hasDeliveryHint)) {
      inStock = true;
      availabilityText ||= "В наличии";
    }
  }

  if (
    inStock == null
    && sourceName === "runet"
    && looksLikeRunetProduct
    && (typeof offer.current_price === "number" || Boolean(offer.image_url))
    && Boolean(offer.title)
    && !negativePattern.test(signalText)
  ) {
    inStock = true;
    availabilityText ||= "В наличии";
  }

  return {
    ...offer,
    in_stock: inStock,
    availability_text: availabilityText,
  };
}

function isOfferInStockForDisplay(source, offer) {
  if (offer.in_stock === false) {
    return false;
  }
  if (!MARKETPLACE_ONLY_SOURCES.has(source)) {
    return true;
  }
  return offer.in_stock === true;
}

function chooseBetterOfferTitle(left, right) {
  return offerTitleQuality(right) > offerTitleQuality(left) ? right : left;
}

function chooseBetterOfferSnippet(left, right) {
  return offerTitleQuality(right) > offerTitleQuality(left) ? right : left;
}

function chooseBetterOfferPrice(left, right) {
  const leftOk = typeof left === "number" && Number.isFinite(left) && left > 0;
  const rightOk = typeof right === "number" && Number.isFinite(right) && right > 0;
  if (leftOk && rightOk) {
    return Math.min(left, right);
  }
  return leftOk ? left : rightOk ? right : null;
}

function chooseBetterOfferImage(left, right) {
  const leftValue = normalizeText(left || "");
  const rightValue = normalizeText(right || "");
  if (!leftValue) return right || null;
  if (!rightValue) return left || null;
  const leftScore = offerImageQuality(leftValue);
  const rightScore = offerImageQuality(rightValue);
  return rightScore > leftScore ? right : left;
}

function offerImageQuality(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return -10;
  let score = 10;
  if (/avatars\.mds\.yandex|img\.wbstatic|ozone\.ru|cdn\d*\.ozone\.ru/i.test(text)) score += 12;
  if (/imgs\.search\.brave\.com|th\.bing\.com|external-content\.duckduckgo\.com/i.test(text)) score += 8;
  if (/\.(?:jpg|jpeg|png|webp|avif)(?:$|\?)/i.test(text)) score += 8;
  if (/warn\.png|placeholder|favicon|icon|promo|banner|collection|landing|showcase|logo|favicons?\.search\.brave\.com/i.test(text)) score -= 18;
  return score;
}

function crossFillOfferImages(offers, normalized) {
  const list = dedupeOffers(offers || []);
  const donors = list.filter((offer) => Boolean(offer?.image_url));
  if (!donors.length) {
    return list;
  }
  const queryTokens = buildRelevantQueryTokens(normalized);
  const criticalTokens = buildCriticalQueryTokens(normalized);
  return list.map((offer) => {
    if (offer?.image_url) {
      return offer;
    }
    const offerTitle = normalizeText(offer?.title || "");
    const offerBrand = normalizeText(offer?.brand || extractKnownBrand(offerTitle) || "").toLowerCase();
    let bestImage = null;
    let bestScore = -1;
    for (const donor of donors) {
      if (!donor?.image_url || donor?.url === offer?.url) {
        continue;
      }
      const donorTitle = normalizeText(donor.title || "");
      const donorBrand = normalizeText(donor.brand || extractKnownBrand(donorTitle) || "").toLowerCase();
      if (offerBrand && donorBrand && offerBrand !== donorBrand) {
        continue;
      }
      const titleSimilarity = fuzzyPhraseScore(offerTitle, donorTitle);
      const donorTokens = buildOfferTokenIndex(donor);
      const queryHitScore = countSoftTokenHits(queryTokens, donorTokens);
      const criticalHitScore = countSoftTokenHits(criticalTokens, donorTokens);
      const score = titleSimilarity * 100
        + criticalHitScore * 14
        + queryHitScore * 6
        + (donor.source === offer.source ? 14 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestImage = donor.image_url;
      }
    }
    if (!bestImage || bestScore < (offerBrand ? 66 : 72)) {
      return offer;
    }
    return {
      ...offer,
      image_url: bestImage,
    };
  });
}

function offerTitleQuality(value) {
  const text = normalizeText(value);
  if (!text) return -100;
  let score = Math.min(text.length, 120);
  if (!looksLikeMostlyPrice(text)) score += 22;
  if (/[а-яёa-z]/i.test(text)) score += 12;
  if (text.split(/\s+/).length >= 3) score += 8;
  if (/цена с картой|вместо|пэй|рассроч|кредит/i.test(text)) score -= 90;
  if (/^(цена|стоимость|пэй)\b/i.test(text)) score -= 60;
  if (/^(?:›\s*)?\d{6,}/u.test(text)) score -= 70;
  if (/^интернет[-\s]?магазин\s+wildberries|^товары\s+и\s+услуги\s+на\s+яндекс/i.test(text)) score -= 120;
  if (/коллекции\s+женской,\s*мужской\s+и\s+детской\s+одежды|товары\s+для\s+дома\s+и\s+спорта/i.test(text)) score -= 140;
  if (/(купить\s+в\s+интернет[-\s]?магазине|по\s+выгодной\s+цене\s+на\s+яндекс)/i.test(text)) score -= 36;
  if (/\b(?:отзыв|отзывы|характеристик|questions?|review|reviews|features)\b/iu.test(text)) score -= 120;
  return score;
}

function canonicalizeMarketplaceProductUrl(source, offerUrl) {
  try {
    const parsed = new URL(String(offerUrl || ""));
    parsed.hash = "";

    if (source === "ozon") {
      // Принимаем только /product/{slug}-{numericId} или /context/detail/id/{numericId}.
      // Без цифрового ID URL часто ведёт на 404 / категорию / cross-region недоступность.
      const validOzonPath = /\/product\/[a-z0-9а-яё-]+-(\d{6,})\/?(?:[?#]|$)|\/context\/detail\/id\/(\d{6,})\b/iu;
      if (!validOzonPath.test(parsed.pathname)) {
        return "";
      }
      parsed.pathname = parsed.pathname
        .replace(/\/(?:reviews?|features|questions?|question|review|seller)\/?$/iu, "/")
        .replace(/\/{2,}/g, "/");
      // Сохраняем asb/sh — это иногда нужно для региональной коммерческой ссылки.
      // Но убираем utm и tracking
      const allowedOzonParams = new URLSearchParams();
      for (const key of ["asb", "asb2", "sh", "advert", "miniapp"]) {
        const value = parsed.searchParams.get(key);
        if (value) allowedOzonParams.set(key, value);
      }
      parsed.search = allowedOzonParams.toString() ? `?${allowedOzonParams.toString()}` : "";
      return parsed.toString();
    }

    if (source === "yandex_market") {
      // Принимаем только пути с цифровым productId. /offer/* удалён — отдаёт 404.
      const validProductPath = /\/(?:card\/\d{4,}|product--[^/]+\/\d{4,}|product\/\d{4,}|p\/\d{4,})\b/iu;
      if (!validProductPath.test(parsed.pathname)) {
        return "";
      }
      parsed.pathname = parsed.pathname.replace(/\/(?:reviews?|features|questions?|spec)\/?$/iu, "/");
      const allowedParams = new URLSearchParams();
      for (const key of ["skuId", "offerid", "offerId"]) {
        const value = parsed.searchParams.get(key);
        if (value) {
          allowedParams.set(key, value);
        }
      }
      parsed.search = allowedParams.toString() ? `?${allowedParams.toString()}` : "";
      return parsed.toString();
    }

    if (source === "wildberries") {
      if (!parsed.pathname.includes("/detail.aspx")) {
        return "";
      }
      parsed.search = "";
      return parsed.toString();
    }

    return parsed.toString();
  } catch {
    return String(offerUrl || "");
  }
}

function canonicalOfferUrl(offer) {
  try {
    const preparedUrl = canonicalizeMarketplaceProductUrl(offer?.source, offer?.url || "");
    const parsed = new URL(String(preparedUrl || offer?.url || ""));
    parsed.hash = "";
    if (offer?.source === "runet") {
      parsed.search = "";
    }
    return parsed.toString();
  } catch {
    return String(offer?.url || "");
  }
}

function finalizeStrategyOffers(source, offers, normalized, topK) {
  const sliceLimit = topK >= 14
    ? Math.min(Math.max(topK * 4, topK + 18), 72)
    : Math.min(Math.max(topK * 3, topK + 8), 30);
  return sanitizeOffers(source, offers, normalized).slice(0, sliceLimit);
}

function offerSetQuality(offers) {
  if (!offers?.length) {
    return 0;
  }
  const priceCount = offers.filter((offer) => typeof offer.current_price === "number").length;
  const imageCount = offers.filter((offer) => offer.image_url).length;
  const specCount = offers.filter((offer) => Object.keys(offer.specs || {}).length).length;
  return offers.length * 100 + priceCount * 12 + imageCount * 10 + specCount * 4;
}

function pickBetterOfferSet(current, candidate) {
  const merged = consolidateOffersByUrl([...(current || []), ...(candidate || [])]);
  return merged
    .sort(compareOfferCandidates)
    .slice(0, 120);
}

function offerCandidateQuality(offer) {
  if (!offer) return -10_000;
  let score = offerTitleQuality(offer.title || "");
  if (typeof offer.current_price === "number") score += 50;
  if (offer.image_url) score += 24;
  if (offer.in_stock === true) score += 18;
  if (offer.brand) score += 8;
  if (offer.snippet) score += Math.min(String(offer.snippet).length / 18, 12);
  score += Object.keys(offer.specs || {}).length * 3;
  return score;
}

function hasEnoughOffers(offers, topK) {
  const target = topK >= 18
    ? Math.min(Math.max(Math.ceil(topK * 0.8), 16), 28)
    : Math.min(Math.max(Math.ceil(topK * 0.82), 8), 12);
  return offers.length >= target;
}

function hasRichMarketplaceOffers(offers, target = 4) {
  const richCount = (offers || []).filter((offer) => (
    offer?.in_stock === true
    && typeof offer?.current_price === "number"
    && Boolean(offer?.image_url || offer?.snippet || offer?.brand)
  )).length;
  return richCount >= target;
}

function minimumRichOfferTarget(source, runtime = null, topK = 0) {
  const profile = getSearchProfile(runtime);
  if (source === "runet") {
    return profile.id === "deep" ? 3 : 2;
  }
  const baseline = profile.id === "deep" ? 8 : 5;
  if (!topK) {
    return baseline;
  }
  return Math.max(
    baseline,
    Math.min(profile.id === "deep" ? 12 : 8, Math.ceil(topK * (profile.id === "deep" ? 0.34 : 0.3))),
  );
}

function hasSufficientOfferSet(source, offers, runtime = null, topK = 0) {
  if (!hasEnoughOffers(offers || [], topK)) {
    return false;
  }
  const profile = getSearchProfile(runtime);
  const imageMinimum = source === "ozon"
    ? (profile.id === "deep" ? 5 : 3)
    : source === "yandex_market"
      ? (profile.id === "deep" ? 4 : 2)
      : 0;
  if (imageMinimum && !hasImageCoverage(offers || [], imageMinimum)) {
    return false;
  }
  return hasRichMarketplaceOffers(offers || [], minimumRichOfferTarget(source, runtime, topK));
}

function hasUsableOfferSet(source, offers, runtime = null, topK = 0) {
  if (hasSufficientOfferSet(source, offers, runtime, topK)) {
    return true;
  }
  if (source === "runet") {
    return hasEnoughOffers(offers || [], topK)
      && (offers || []).filter((offer) => typeof offer?.current_price === "number").length >= 1;
  }
  const profile = getSearchProfile(runtime);
  const count = offers?.length || 0;
  const minimumCount = profile.id === "deep"
    ? Math.max(14, Math.min(topK || 0, 20))
    : Math.max(10, Math.min(topK || 0, 12));
  const richTarget = profile.id === "deep" ? 4 : 3;
  const imageMinimum = source === "ozon"
    ? (profile.id === "deep" ? 4 : 2)
    : source === "yandex_market"
      ? (profile.id === "deep" ? 3 : 2)
      : 0;
  return count >= minimumCount
    && hasRichMarketplaceOffers(offers || [], richTarget)
    && (!imageMinimum || hasImageCoverage(offers || [], imageMinimum));
}

function hasFastMarketplaceSet(source, offers, runtime = null, topK = 0) {
  if (hasUsableOfferSet(source, offers, runtime, topK)) {
    return true;
  }
  if (getSearchProfile(runtime).id !== "fast") {
    return false;
  }
  const list = offers || [];
  const count = list.length;
  const richCount = list.filter((offer) => (
    offer?.in_stock === true
    && Boolean(
      typeof offer?.current_price === "number"
      || offer?.image_url
      || offer?.brand
      || offer?.snippet
    )
  )).length;
  const minimumCount = source === "runet" ? 3 : Math.max(8, Math.min(topK || 0, 12));
  const minimumRich = source === "runet" ? 2 : 4;
  return count >= minimumCount && richCount >= minimumRich;
}

function hasImageCoverage(offers, minImages = 2) {
  return (offers || []).filter((offer) => Boolean(offer?.image_url)).length >= minImages;
}

function countDistinctOfferHosts(offers) {
  return new Set(
    (offers || [])
      .map((offer) => hostOf(offer?.url || ""))
      .filter(Boolean),
  ).size;
}

function hasLeanFastOzonSet(offers, topK) {
  const list = offers || [];
  return list.length >= Math.max(8, Math.min(topK, 12))
    && list.filter((offer) => typeof offer?.current_price === "number").length >= 2;
}

function limitOffersPerHost(offers, maxPerHost = 4) {
  const counters = new Map();
  const limited = [];
  for (const offer of dedupeOffers(offers || [])) {
    const host = hostOf(offer?.url || "") || "__unknown__";
    const current = counters.get(host) || 0;
    if (current >= maxPerHost) {
      continue;
    }
    counters.set(host, current + 1);
    limited.push(offer);
  }
  return limited;
}

async function finalizeMarketplaceResultForReturn(source, offers, normalized, env, runtime = createRuntimeContext(), topK = 8) {
  let prepared = dedupeOffers(offers || []);
  if (!prepared.length) {
    return [];
  }
  const profile = getSearchProfile(runtime);
  const missingSourceDetails = prepared.some((offer) => (
    !offer?.image_url
    || typeof offer?.current_price !== "number"
    || !cleanOfferText(offer?.snippet || "", { allowEmpty: true })
    || offer?.in_stock == null
  ));
  const shouldEnrichCards = (
    source === "yandex_market"
    && missingSourceDetails
    && (profile.id === "deep" || topK <= 36)
  ) || (
    source === "ozon"
    && missingSourceDetails
    && (profile.id === "deep" || topK <= 36)
  ) || (
    source === "runet"
    && missingSourceDetails
    && (profile.id === "deep" || topK <= 36)
  );
  if (shouldEnrichCards) {
    prepared = await enrichOfferImagesLimited(
      prepared,
      env,
      runtime,
      runtime?.singleSource && profile.id === "fast"
        ? (
          source === "ozon"
            ? Math.min(Math.max(Math.ceil(topK * 0.8), 6), 12)
            : Math.min(Math.max(Math.ceil(topK * 0.5), 4), 6)
        )
        : Math.min(Math.max(topK * (source === "runet" ? 2.5 : source === "ozon" ? 2 : 1.5), 12), 30),
    ).catch(() => prepared);
  }
  prepared = crossFillOfferImages(prepared, normalized);
  const fullyRichOffers = prepared.filter((offer) => (
    offer?.in_stock === true
    && Boolean(offer?.image_url)
    && typeof offer?.current_price === "number"
  ));
  if (fullyRichOffers.length >= Math.max(6, Math.min(topK, source === "runet" ? 10 : 12))) {
    prepared = dedupeOffers([...fullyRichOffers, ...prepared]);
  }
  return finalizeStrategyOffers(source, prepared, normalized, topK).slice(0, topK * 2);
}

function shouldHydrateProviderResults(runtime = null, source = "") {
  return true;
}

function normalizeSearchResultImage(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return null;
  }
  if (/\.ico(?:$|\?)/i.test(raw)) {
    return null;
  }
  if (/favicons?\.search\.brave\.com|favicon|logo|sprite|icon/i.test(raw)) {
    return null;
  }
  if (/imgs\.search\.brave\.com/i.test(raw) && /\/rs:fit:(?:32|48|64):(?:32|48|64):/i.test(raw)) {
    return null;
  }
  if (/imgs\.search\.brave\.com|th\.bing\.com|external-content\.duckduckgo\.com/i.test(raw)) {
    return raw;
  }
  if (!/\.(?:jpg|jpeg|png|webp|avif)(?:$|\?)/i.test(raw) && !/img|image|photo|thumb/i.test(raw)) {
    return null;
  }
  return raw;
}

function extractEmbeddedSearchResults(html) {
  const text = String(html || "");
  if (!text) {
    return [];
  }

  const items = [];
  const seen = new Set();
  const urlPattern = /https?:\\\/\\\/[^"'<>\\\s]+|https?:\/\/[^"'<>\\\s]+/g;

  for (const match of text.matchAll(urlPattern)) {
    const href = decodeEmbeddedUrl(match[0] || "");
    if (!href.startsWith("http") || seen.has(href) || !looksLikeMarketplaceCandidateUrl(href)) {
      continue;
    }
    seen.add(href);

    const start = Math.max(0, (match.index ?? 0) - 360);
    const end = Math.min(text.length, (match.index ?? 0) + 1200);
    const slice = text.slice(start, end);
    const title = searchResultTitleFromUrl(href)
      || normalizeText(
        extractFirstMatch(slice, [
          /aria-label="([^"]{6,220})"/iu,
          /title="([^"]{6,220})"/iu,
          />\s*([^<>]{6,220})\s*</iu,
        ]),
      );
    if (!title || title.length < 4) {
      continue;
    }
    const snippet = normalizeText(
      slice
        .replaceAll("\\/", "/")
        .replace(/<[^>]+>/g, " ")
        .replace(/&quot;/g, "\"")
        .replace(/&amp;/g, "&"),
    ).slice(0, 260);
    const imageUrl = normalizeSearchResultImage(
      decodeEmbeddedUrl(
        extractFirstMatch(slice, [
          /(https?:\\\/\\\/[^"'<>\\\s]+\.(?:jpg|jpeg|png|webp|avif)[^"'<>\\\s]*)/iu,
          /(https?:\/\/[^"'<>\\\s]+\.(?:jpg|jpeg|png|webp|avif)[^"'<>\\\s]*)/iu,
        ]) || "",
      ),
    );

    items.push({
      href,
      title,
      snippet,
      domain: hostOf(href),
      image_url: imageUrl,
    });
  }

  return dedupeSearchResults(items);
}

function decodeEmbeddedUrl(value) {
  return String(value || "")
    .replaceAll("\\/", "/")
    .replace(/&amp;/g, "&");
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(String(value || ""));
  } catch {
    return String(value || "");
  }
}

function looksLikeMarketplaceCandidateUrl(url) {
  const host = hostOf(url);
  const path = pathnameOf(url);
  if (!host || /search\.brave\.com|imgs\.search\.brave\.com|duckduckgo\.com|bing\.com|search\.yahoo\.com|go\.mail\.ru/i.test(host)) {
    return false;
  }
  return /(?:\/card\/|\/product--|\/offer\/|\/p\/|\/product\/|\/context\/detail\/|\/catalog\/\d+\/detail\.aspx)/iu.test(path);
}

function searchResultTitleFromUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    const segments = parsed.pathname
      .split("/")
      .map((item) => item.trim())
      .filter(Boolean)
      .filter((item) => !/^(product|catalog|card|offer|p|context|detail\.aspx|reviews?|features?|questions?)$/iu.test(item));
    const raw = decodeURIComponent(segments.at(-1) || "")
      .replace(/\.(html?)$/iu, "")
      .replace(/[-_]+/g, " ")
      .replace(/\b\d{6,}\b/gu, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    return normalizeText(raw);
  } catch {
    return "";
  }
}

function shouldUseReaderFallback(url, error) {
  const host = hostOf(url);
  const message = String(error?.message || error || "").toLowerCase();
  const isMarketplace = MARKETPLACE_DOMAINS.some((domain) => host.includes(domain));
  if (!isMarketplace && !isRunetHost(host)) {
    return false;
  }
  return message.includes("403")
    || message.includes("451")
    || message.includes("498")
    || message.includes("429")
    || message.includes("timeout")
    || message.includes("network");
}

function buildReaderUrl(url) {
  return `https://r.jina.ai/http://${String(url || "").replace(/^https?:\/\//i, "")}`;
}

function normalizeMarketplaceResultTitle(source, title, snippet = "") {
  let cleaned = normalizeText(title || "");
  const snippetText = normalizeText(snippet || "");

  cleaned = cleaned
    .replace(/^(?:ozon|wildberries|яндекс\s+маркет)\s*https?:\/\/\S+\s*(?:›\s*[^\s]+){0,8}/iu, "")
    .replace(/^https?:\/\/\S+\s*(?:›\s*[^\s]+){0,8}/iu, "")
    .replace(/^[a-z0-9-]{6,}(?=[а-яё])/iu, "")
    .replace(/^(?:›\s*)+/u, "")
    .replace(/^(?:арт(?:икул)?|sku|id)\s*[:#]?\s*\d{5,}\s*/iu, "")
    .replace(/^[-–—•\s>]*\d{6,}\s*/u, "")
    .replace(/^[-–—•\s>]+/u, "")
    .replace(/^(?:ozon|wildberries|яндекс\s+маркет)\s*/iu, "")
    .replace(/[\\\/]+$/u, "")
    .trim();

  if (source === "ozon") {
    cleaned = cleaned
      .replace(/^\d+\s+отзыв(?:а|ов)?\s+на\s+/iu, "")
      .replace(/^характеристики\s+/iu, "")
      .replace(/\s+подробное\s+описание\s+товара.*$/iu, "")
      .replace(/\s+от\s+покупателей\s+ozon\s*$/iu, "")
      .replace(/\s*[-–—]\s*ozon\s*$/iu, "")
      .replace(/\s+купить\s+[cс]\s+доставкой.*$/iu, "")
      .replace(/,\s*купить\s+по\s+низкой\s+цене.*$/iu, "")
      .replace(/\s+купить\s+по\s+низкой\s+цене.*$/iu, "")
      .replace(/\s+купить(?:\s+[cс]\s+доставкой)?\s+на\s+ozon(?:\s+по\s+низкой\s+цене)?/iu, "")
      .replace(/:\s*отзывы,\s*фото,\s*характеристики.*$/iu, "")
      .replace(/\s*\(\d{6,}\)\s*$/u, "")
      .trim();
  } else if (source === "wildberries") {
    cleaned = cleaned
      .replace(/\s+\d{6,}\s+купить.*wildberries.*$/iu, "")
      .replace(/\s+\d{6,}\s+купить\s+в\s+интернет[‑-]?\s*магазине\s+wildberries\.?ru?\s*$/iu, "")
      .replace(/\s+купить(?:\s+за\s+[\d\s.,]+(?:₽|руб\.?)?)?\s+в\s+интернет[‑-]?\s*магазине\s+wildberries\.?ru?\s*$/iu, "")
      .replace(/\s+купить\s+в\s+.*$/iu, "")
      .replace(/\s*[-–—]\s*wildberries\s*$/iu, "")
      .replace(/\s*[-–—]\s*wildberries\.?ru?\s*$/iu, "")
      .replace(/\s*\.\.\.\s*$/u, "")
      .replace(/\s+\d{6,}\s*$/u, "")
      .trim();
  } else if (source === "yandex_market") {
    cleaned = cleaned
      .replace(/\s*[—-]\s*купить.*$/iu, "")
      .replace(/\s*[—-]\s*купить\s+в\s+интернет-?магазине.*$/iu, "")
      .replace(/\s+по\s+выгодной\s+цене\s+на\s+яндекс\.?маркете?/iu, "")
      .replace(/\s*[—-]\s*яндекс\s+маркет\s*$/iu, "")
      .trim();
  } else if (source === "runet") {
    cleaned = cleaned
      .replace(/^[a-zа-я0-9.-]+\.(?:ru|рф)\s*https?:\/\/\S+/iu, "")
      .replace(/^https?:\/\/\S+/iu, "")
      .replace(/^[a-zа-я0-9.-]+\.(?:ru|рф)\s*/iu, "")
      .replace(/\s*[-–—]\s*(?:купить|цена|интернет-магазин|интернет магазин)\b.*$/iu, "")
      .replace(/\s+(?:купить|интернет-магазин|интернет магазин)\b.*$/iu, "")
      .replace(/\s+по\s+выгодной\s+цене.*$/iu, "")
      .replace(/\s+подобрать\s+.*$/iu, "")
      .trim();
  }

  if ((isLowSignal(cleaned) || cleaned.length < 8 || isGenericMarketplaceTitle(source, cleaned)) && snippetText) {
    const snippetTitle = extractSnippetTitleCandidate(source, snippetText);
    if (snippetTitle) {
      return normalizeCatalogLexicon(repairMixedScriptText(snippetTitle));
    }
  }

  return normalizeCatalogLexicon(repairMixedScriptText(cleaned));
}

function isOfferAllowedForSource(source, offer) {
  if (!offer?.url || !offer?.title) {
    return false;
  }
  const rule = SOURCE_RULES[source];
  if (!rule) {
    return false;
  }

  const host = hostOf(offer.url);
  const path = pathnameOf(offer.url);
  if (rule.hosts.length && !rule.hosts.some((item) => host.includes(item))) {
    return false;
  }
  if (source === "runet" && !isRunetHost(host)) {
    return false;
  }
  if (source === "runet") {
    const segments = path.split("/").filter(Boolean);
    const singleSegmentSlug = segments.length === 1
      && /^[a-zа-я0-9][a-zа-я0-9_-]{10,}$/iu.test(segments[0] || "")
      && /[-_]/u.test(segments[0] || "");
    const shallowPath = segments.length === 0
      || (
        segments.length === 1
        && !singleSegmentSlug
        && !/\.(?:html?|php)$/iu.test(path)
        && !/\d{4,}/u.test(path)
        && !/(?:product|products|goods|item|tovar|shop|catalog)/iu.test(path)
      );
    if (shallowPath) {
      return false;
    }
  }
  if (rule.paths.length && !rule.paths.some((item) => path.includes(item))) {
    return false;
  }
  if (source === "yandex_market" && (path.startsWith("/search") || /\btext=/i.test(String(offer.url || "")))) {
    return false;
  }
  if (source === "ozon" && (path.startsWith("/search") || path.includes("/category/") || /\btext=/i.test(String(offer.url || "")))) {
    return false;
  }
  if (source === "ozon" && ["/reviews/", "/review/", "/questions/", "/question/", "/features/", "/seller/"].some((item) => path.includes(item))) {
    return false;
  }
  if (source === "yandex_market" && ["/reviews", "/question", "/questions"].some((item) => path.includes(item))) {
    return false;
  }
  if (source === "wildberries" && ["/tags/", "/brands/", "/catalog/0/search.aspx"].some((item) => path.includes(item))) {
    return false;
  }
  const title = normalizeText(offer.title).toLowerCase();
  if (title.length < 5 || /^(каталог|скидки|акции|доставка|главная)/i.test(title)) {
    return false;
  }
  if (/are you not a robot|it looks like you'?re using a vpn|доступ ограничен|похоже, нет соединения/i.test(title)) {
    return false;
  }
  if (/^(интернет[-\s]?магазин\s+wildberries|wildberrieshttps|ozonhttps|yandex market market)/i.test(title)) {
    return false;
  }
  if (source === "runet" && /(https?:\/\/|www\.|\.ru\b.*\.ru\b)/iu.test(title)) {
    return false;
  }
  if (source === "runet" && /favicons?\.search\.brave\.com|\/category\//iu.test(`${offer.image_url || ""} ${offer.url || ""}`)) {
    return false;
  }
  if (/\b(?:вопросы?\s+и\s+ответы|questions?\s+and\s+answers|отзывы|reviews?|характеристики|specifications?)\b/iu.test(title)) {
    return false;
  }
  if (/(поиск|результаты поиска|интернет-магазин|интернет магазин)$/i.test(title)) {
    return false;
  }
  if (isGenericMarketplaceTitle(source, title)) {
    return false;
  }
  if (source === "runet") {
    const hasPrice = typeof offer.current_price === "number";
    if (!hasPrice || offer.in_stock !== true) {
      return false;
    }
  }
  if (MARKETPLACE_ONLY_SOURCES.has(source) && rule.requirePrice && typeof offer.current_price !== "number") {
    const looksLikeProductPath = rule.paths.some((item) => path.includes(item));
    const hasUsefulAvailability = offer.in_stock === true || /в наличии|доступен|можно купить/i.test(String(offer.availability_text || ""));
    const hasUsefulMedia = Boolean(offer.image_url || offer.snippet || offer.brand);
    if (!looksLikeProductPath || (!hasUsefulAvailability && !hasUsefulMedia) || offerTitleQuality(title) < 34) {
      return false;
    }
  }
  return true;
}

function isOfferRelevantForQuery(normalized, offer) {
  const rule = SOURCE_RULES[offer.source] || SOURCE_RULES.runet;
  const isMarketplace = MARKETPLACE_ONLY_SOURCES.has(offer.source);
  const offerPath = pathnameOf(offer.url || "");
  const looksLikeProductPath = (rule.paths || []).some((item) => offerPath.includes(item));
  if (hasStructuredAttributeConflict(normalized, offer)) {
    return false;
  }
  const haystack = repairMixedScriptText(`${String(offer.title || "").toLowerCase()} ${String(offer.snippet || "").toLowerCase()} ${JSON.stringify(offer.specs || {}).toLowerCase()}`);
  const explicitPhrases = [
    normalized?.expected_attributes?.brand,
    normalized?.expected_attributes?.line,
    normalized?.expected_attributes?.model,
  ]
    .map((value) => normalizeText(value || "").toLowerCase())
    .filter((value) => value.length >= 2);
  const explicitPhraseHits = explicitPhrases.filter((value) => haystack.includes(value)).length;
  const queryTokens = buildRelevantQueryTokens(normalized);
  const criticalTokens = buildCriticalQueryTokens(normalized);
  const descriptiveTokens = buildDescriptiveQueryTokens(normalized);
  const offerTokens = buildOfferTokenIndex(offer);
  const titleTokens = buildRelevantTextTokens(`${offer.title || ""} ${offer.brand || ""}`);
  const urlTitleTokens = buildRelevantTextTokens(titleFromMarketplaceUrl(offer.source, offer.url || "") || searchResultTitleFromUrl(offer.url || ""));
  const tokenHits = queryTokens.filter((token) => haystack.includes(String(token).toLowerCase())).length;
  const softHits = countSoftTokenHits(queryTokens, offerTokens);
  const softTitleHits = countSoftTokenHits(queryTokens, titleTokens);
  const criticalHits = countSoftTokenHits(criticalTokens, offerTokens);
  const criticalTitleHits = countSoftTokenHits(criticalTokens, titleTokens);
  const urlCriticalHits = countSoftTokenHits(criticalTokens, urlTitleTokens);
  const urlQueryHits = countSoftTokenHits(queryTokens, urlTitleTokens);
  const descriptiveHits = countSoftTokenHits(descriptiveTokens, offerTokens);
  const descriptiveTitleHits = countSoftTokenHits(descriptiveTokens, titleTokens);
  const fuzzy = fuzzyPhraseScore(normalized.canonical_query, String(offer.title || ""));
  const exact = haystack.includes(String(normalized.canonical_query || "").toLowerCase());
  const requiredHits = queryTokens.length <= 1 ? 1 : queryTokens.length >= 4 ? 3 : 2;
  const relaxedMarketplaceThreshold = queryTokens.length >= 4 ? 0.46 : 0.38;

  if (exact) {
    return true;
  }
  if (
    offer.source === "runet"
    && matchesRequestedCategory(normalized, offer)
    && hasCommercialSignals(offer)
    && (Boolean(offer.image_url) || typeof offer.current_price === "number")
  ) {
    return true;
  }
  if (
    isMarketplace
    && typeof offer.current_price === "number"
    && explicitPhrases.length
    && explicitPhraseHits >= Math.min(explicitPhrases.length, explicitPhrases.length >= 2 ? 2 : 1)
  ) {
    return true;
  }
  if (
    isMarketplace
    && typeof offer.current_price === "number"
    && Math.max(softTitleHits, softHits) >= Math.max(1, requiredHits - 1)
    && fuzzy >= Math.max(0.34, (rule.minFuzzy || 0.3) - 0.04)
  ) {
    return true;
  }
  if (
    isMarketplace
    && urlCriticalHits >= Math.max(1, Math.min(criticalTokens.length || 1, 2))
    && urlQueryHits >= Math.max(1, requiredHits - 1)
  ) {
    return true;
  }
  if (
    isMarketplace
    && looksLikeProductPath
    && Math.max(urlCriticalHits, criticalTitleHits) >= Math.max(1, Math.min(criticalTokens.length || 1, 2))
    && Math.max(urlQueryHits, softTitleHits, softHits) >= Math.max(1, requiredHits - 1)
  ) {
    return true;
  }
  if (
    isMarketplace
    && looksLikeProductPath
    && Math.max(urlQueryHits, softTitleHits, softHits) >= Math.max(1, requiredHits - 1)
    && (Boolean(offer.image_url) || Boolean(offer.snippet) || Boolean(offer.brand) || typeof offer.current_price === "number")
    && fuzzy >= Math.max(0.28, (rule.minFuzzy || 0.3) - 0.08)
  ) {
    return true;
  }
  if (criticalTokens.length && criticalHits === 0 && criticalTitleHits === 0 && fuzzy < 0.92) {
    return false;
  }
  if (
    criticalTokens.length
    && descriptiveTokens.length
    && descriptiveHits === 0
    && descriptiveTitleHits === 0
    && fuzzy < 0.95
  ) {
    return false;
  }
  if (softTitleHits >= requiredHits) {
    return offer.source === "runet" ? hasCommercialSignals(offer) : true;
  }
  if (
    isMarketplace
    && Math.max(softTitleHits, descriptiveTitleHits) >= Math.max(1, requiredHits - 1)
    && fuzzy >= relaxedMarketplaceThreshold
    && (!criticalTokens.length || criticalHits > 0 || criticalTitleHits > 0)
  ) {
    return true;
  }
  if (tokenHits >= requiredHits || softHits >= requiredHits) {
    if (offer.source !== "runet") {
      return true;
    }
    return hasCommercialSignals(offer);
  }
  if (
    criticalTokens.length
    && Math.max(criticalHits, criticalTitleHits) >= Math.min(criticalTokens.length, 2)
    && Math.max(softHits, softTitleHits) >= Math.max(1, requiredHits - 1)
  ) {
    return offer.source === "runet" ? hasCommercialSignals(offer) : true;
  }
  if (fuzzy >= Math.max(rule.minFuzzy || 0.3, criticalTokens.length ? 0.55 : 0.3)) {
    return offer.source === "runet" ? hasCommercialSignals(offer) : true;
  }
  return false;
}

function hasCommercialSignals(offer) {
  const text = `${String(offer.title || "")} ${String(offer.snippet || "")} ${JSON.stringify(offer.specs || {})}`.toLowerCase();
  if (/(рейтинг|обзор|топ-?\d+|лучших|сравнен|как выбрать|подборк|лайфхакер)/i.test(text)) {
    return false;
  }
  if (typeof offer.current_price === "number") {
    return true;
  }
  return /(купить|цена|в корзину|заказать|доставка|руб|₽|наличие)/i.test(text);
}

function fallbackOfferFromSearchResult(result, source) {
  const href = canonicalizeMarketplaceProductUrl(source, result.href || "");
  const title = pickBestMarketplaceResultTitle(source, href || "", result.title || "", result.snippet || "");
  if (
    !title
    || !String(href || "").startsWith("http")
    || (source === "runet" && isBlockedRunetProductUrl(href))
  ) {
    return null;
  }
  if (source === "runet" && !looksLikeRunetProductPath(pathnameOf(href))) {
    return null;
  }
  const offerPath = pathnameOf(href || "");
  const productLikeUrl = source === "runet"
    ? looksLikeRunetProductPath(offerPath)
    : (SOURCE_RULES[source]?.paths || []).some((pattern) => offerPath.includes(pattern));
  const extractedPrice = extractMarketplaceSearchResultPrice(source, result.title || "", result.snippet || "");
  const availabilityFlag = extractAvailabilityFlag(result.snippet || "");
  const inferredAvailability = availabilityFlag ?? (
    productLikeUrl && (
      typeof extractedPrice === "number"
      || Boolean(result.image_url || result.image)
      || /(?:купить|цена|доставка|в наличии|можно купить|заказать)/iu.test(String(result.snippet || ""))
    )
      ? true
      : null
  );
  const rating = extractSearchResultRating(result.title || "", result.snippet || "");
  return {
    source,
    title: title.slice(0, 220),
    url: href,
    current_price: extractedPrice,
    currency: "RUB",
    image_url: normalizeOfferImageUrl(source, href, result.image_url || result.image || null),
    specs: compactObject({
      ...(rating != null ? { rating: String(rating) } : {}),
    }),
    brand: extractKnownBrand(title),
    in_stock: inferredAvailability,
    availability_text: extractAvailabilityText(result.snippet || "") || (inferredAvailability === true ? "В наличии" : null),
    delivery_text: extractDeliveryText(result.snippet || ""),
    source_domain: hostOf(href),
    snippet: normalizeText(result.snippet || "").slice(0, 240) || null,
  };
}

function pickBestMarketplaceResultTitle(source, href, rawTitle, rawSnippet = "") {
  const normalizedTitle = normalizeMarketplaceResultTitle(source, rawTitle || "", rawSnippet || "");
  const urlTitle = titleFromMarketplaceUrl(source, href || "") || searchResultTitleFromUrl(href || "");
  if (!normalizedTitle) {
    return urlTitle;
  }
  if (!urlTitle) {
    return normalizedTitle;
  }
  if (/https?:\/\/|market\.yandex\.ru|ozon\.ru|›/iu.test(normalizedTitle)) {
    return urlTitle;
  }
  if (/\b(?:отзыв|отзывы|характеристик|вопросы|review|reviews|features)\b/iu.test(normalizedTitle)) {
    return urlTitle;
  }
  if (hasSuspiciousMixedScript(normalizedTitle) && urlTitle) {
    return normalizeCatalogLexicon(repairMixedScriptText(urlTitle));
  }
  if (isGenericMarketplaceTitle(source, normalizedTitle)) {
    return urlTitle;
  }
  return offerTitleQuality(urlTitle) >= offerTitleQuality(normalizedTitle) + 10
    ? urlTitle
    : normalizedTitle;
}

function extractMarketplaceSearchResultPrice(source, title, snippet = "") {
  const snippetPrice = parseSnippetPrice(snippet || "");
  if (snippetPrice != null) {
    return snippetPrice;
  }
  const combinedPrice = parseSnippetPrice(`${title || ""} ${snippet || ""}`);
  if (combinedPrice != null) {
    return combinedPrice;
  }
  const titlePrice = /(?:₽|руб)/iu.test(title || "") ? (parseRubPrice(title || "") ?? parsePrice(title || "")) : null;
  if (titlePrice != null) {
    return titlePrice;
  }
  if (source === "runet") {
    return parseSnippetPrice(`${title || ""} ${snippet || ""}`);
  }
  return null;
}

function extractSearchResultRating(title, snippet = "") {
  const haystack = `${String(title || "")} ${String(snippet || "")}`;
  const match = haystack.match(/(?:^|\s)\((\d(?:[.,]\d)?)\)(?=\s|$)/u)
    || haystack.match(/(?:рейтинг|rating)[^0-9]{0,12}(\d(?:[.,]\d)?)/iu);
  if (!match?.[1]) {
    return null;
  }
  const value = Number(String(match[1]).replace(",", "."));
  return Number.isFinite(value) && value >= 0 && value <= 5 ? value : null;
}

function extractMarketplaceOfferId(source, url) {
  try {
    const parsed = new URL(String(url || ""));
    const path = parsed.pathname;
    if (source === "ozon") {
      return path.match(/\/product\/[^/?#]*-(\d{6,})\/?/iu)?.[1]
        || path.match(/\/product\/(\d{6,})\/?/iu)?.[1]
        || parsed.searchParams.get("product_id")
        || "";
    }
    if (source === "yandex_market") {
      return path.match(/\/product--[^/]+\/(\d{5,})/iu)?.[1]
        || path.match(/\/card\/(\d{5,})/iu)?.[1]
        || parsed.searchParams.get("skuId")
        || "";
    }
    if (source === "wildberries") {
      return path.match(/\/catalog\/(\d+)/iu)?.[1] || "";
    }
    return path.match(/\b(\d{5,})\b/u)?.[1] || "";
  } catch {
    return "";
  }
}

function isSameMarketplaceOffer(source, leftOffer, rightOffer) {
  const leftCanonical = canonicalOfferUrl({
    source,
    url: leftOffer?.url || leftOffer?.href || "",
  });
  const rightCanonical = canonicalOfferUrl({
    source,
    url: rightOffer?.url || rightOffer?.href || "",
  });
  if (leftCanonical && rightCanonical && leftCanonical === rightCanonical) {
    return true;
  }
  const leftId = extractMarketplaceOfferId(source, leftOffer?.url || leftOffer?.href || "");
  const rightId = extractMarketplaceOfferId(source, rightOffer?.url || rightOffer?.href || "");
  if (leftId && rightId && leftId === rightId) {
    return true;
  }
  const leftTitle = normalizeText(leftOffer?.title || "");
  const rightTitle = normalizeText(rightOffer?.title || "");
  if (!leftTitle || !rightTitle) {
    return false;
  }
  const titleSimilarity = fuzzyPhraseScore(leftTitle, rightTitle);
  if (source === "runet") {
    return titleSimilarity >= 0.9
      && belongsToSameCommercialSite(
        hostOf(leftOffer?.url || leftOffer?.href || ""),
        hostOf(rightOffer?.url || rightOffer?.href || ""),
      );
  }
  return titleSimilarity >= 0.86;
}

function extractCommonTitle(root) {
  for (const selector of COMMON_TITLE_SELECTORS) {
    const node = root.querySelector(selector);
    if (!node) continue;
    const value = normalizeText(node.getAttribute?.("content") || node.text || "");
    if (value.length >= 4) {
      return value;
    }
  }
  return "";
}

function extractCommonImage(root, baseUrl) {
  for (const selector of COMMON_IMAGE_SELECTORS) {
    const node = root.querySelector(selector);
    if (!node) continue;
    const value = extractImageFromNode(node, baseUrl, "runet");
    if (value) {
      return value;
    }
  }
  return null;
}

function extractImageFromNode(node, baseUrl, source = "runet") {
  if (!node) {
    return null;
  }
  const directCandidates = [
    node.getAttribute?.("content"),
    node.getAttribute?.("src"),
    node.getAttribute?.("data-src"),
    node.getAttribute?.("data-original"),
    node.getAttribute?.("data-image"),
    node.getAttribute?.("srcset")?.split(",")?.[0]?.trim()?.split(" ")?.[0],
  ];
  for (const candidate of directCandidates) {
    const normalized = normalizeOfferImageUrl(source, baseUrl, absoluteUrl(baseUrl, candidate || ""));
    if (normalized) {
      return normalized;
    }
  }

  const descendant = node.querySelector?.("img[src], img[data-src], img[data-original], img[srcset], source[srcset], [data-image]");
  if (descendant) {
    const normalized = extractImageFromNode(descendant, baseUrl, source);
    if (normalized) {
      return normalized;
    }
  }

  const style = String(node.getAttribute?.("style") || "");
  const styleMatch = style.match(/background-image\s*:\s*url\((['"]?)([^)'"]+)\1\)/iu);
  if (styleMatch?.[2]) {
    const normalized = normalizeOfferImageUrl(source, baseUrl, absoluteUrl(baseUrl, styleMatch[2]));
    if (normalized) {
      return normalized;
    }
  }
  return null;
}

function decodeHtmlLikeText(value) {
  const decoded = decodeHtmlEntity(String(value || ""))
    .replace(/\\u002F/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => {
      try {
        return String.fromCharCode(Number.parseInt(code, 16));
      } catch {
        return _;
      }
    })
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, code) => {
      try {
        return String.fromCharCode(Number.parseInt(code, 16));
      } catch {
        return _;
      }
    })
    .replace(/\\"/g, "\"")
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, "\\");
  return decoded;
}

function extractSourceSpecificImage(source, html, baseUrl) {
  const text = String(html || "");
  if (!text) {
    return null;
  }
  const decodedText = decodeHtmlLikeText(text);

  const commonPatterns = [
    /!\[[^\]]*\]\((https?:\/\/[^)\s]+\.(?:jpg|jpeg|png|webp|avif)(?:\?[^)]*)?)\)/iu,
    /"imageUrl"\s*:\s*"(https?:\/\/[^"]+)"/iu,
    /"images"\s*:\s*\[\s*"(https?:\/\/[^"]+)"/iu,
    /"image"\s*:\s*"(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp|avif)[^"]*)"/iu,
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/iu,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/iu,
    /<img[^>]+(?:data-src|data-original|src)=["']([^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/iu,
  ];

  const patternsBySource = {
    yandex_market: [
      /"url":"(https?:\/\/[^"]*avatars\.mds\.yandex[^"]+)"/iu,
      /"origUrl":"(https?:\/\/[^"]*avatars\.mds\.yandex[^"]+)"/iu,
      /"preview":"(https?:\/\/[^"]*avatars\.mds\.yandex[^"]+)"/iu,
      /"image":"(https?:\/\/[^"]+)"/iu,
      /"image":"(\/\/[^"]+)"/iu,
      /"preview":"(https?:\/\/[^"]+)"/iu,
    ],
    ozon: [
      /"tileImage"\s*:\s*"(https?:\/\/[^"]+)"/iu,
      /"tileImage"\s*:\s*\{"src":"(https?:\/\/[^"]+)"/iu,
      /"tileImage"\s*:\s*\{"url":"(https?:\/\/[^"]+)"/iu,
      /"webGallery"\s*:\s*\[\s*"(https?:\/\/[^"]+)"/iu,
      /"webGallery"\s*:\s*\[\s*\{"(?:src|url|link)":"(https?:\/\/[^"]+)"/iu,
      /"mainState"\s*:\s*"(https?:\/\/[^"]*ir\.ozone\.ru[^"]+)"/iu,
      /"preview"\s*:\s*"(https?:\/\/[^"]*ir\.ozone\.ru[^"]+)"/iu,
      /"imageLink"\s*:\s*"(https?:\/\/[^"]+)"/iu,
      /"coverImageMobile"\s*:\s*"(https?:\/\/[^"]+)"/iu,
      /"coverImageMobile"\s*:\s*\{"(?:src|url|link)":"(https?:\/\/[^"]+)"/iu,
      /"coverImage"\s*:\s*"(https?:\/\/[^"]+)"/iu,
      /"coverImage"\s*:\s*\{"(?:src|url|link)":"(https?:\/\/[^"]+)"/iu,
      /"image"\s*:\s*"(https?:\/\/[^"]*ir\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"image"\s*:\s*"(https?:\/\/[^"]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"]+)"/iu,
      /"image"\s*:\s*\{"(?:src|url|link)":"(https?:\/\/[^"]*ir\.ozone\.ru[^"]+)"/iu,
      /"src":"(https?:\/\/[^"]*ir\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"src":"(https?:\/\/[^"]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"]+)"/iu,
      /"src":"(https?:\/\/[^"]*cdn\d*\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"image":"(https?:\/\/[^"]*cdn\d*\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"imageUrl"\s*:\s*"(https?:\/\/[^"]*ozone?\.ru[^"]+)"/iu,
      /"image":"(https?:\/\/[^"]*ozon[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"src":"(https?:\/\/[^"]*ozon[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"link":"(\/\/[^"]*ir\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"link":"(\/\/[^"]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"]+)"/iu,
      /"url":"(\/\/[^"]*ir\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"url":"(\/\/[^"]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"]+)"/iu,
      /"image":"(\/\/[^"]*ir\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"image":"(\/\/[^"]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"]+)"/iu,
      /"src":"(\/\/[^"]*ir\.ozone\.ru[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"src":"(\/\/[^"]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"]+)"/iu,
      /"image":"(\/\/[^"]*ozon[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /"src":"(\/\/[^"]*ozon[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/iu,
      /((?:https?:)?\/\/[^"'\\s]*(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru)[^"'\\s]+\.(?:jpg|jpeg|png|webp|avif)[^"'\\s]*)/iu,
    ],
  };

  for (const body of uniqueStrings([decodedText, text])) {
    for (const pattern of [...(patternsBySource[source] || []), ...commonPatterns]) {
      const match = body.match(pattern);
      if (!match?.[1]) continue;
      const raw = decodeHtmlLikeText(String(match[1] || ""));
      const absolute = absoluteUrl(baseUrl, raw.startsWith("//") ? `https:${raw}` : raw);
      const normalized = normalizeOfferImageUrl(source, baseUrl, absolute);
      if (normalized) {
        return normalized;
      }
    }
  }
  return null;
}

function extractCommonPrice(root) {
  for (const selector of COMMON_PRICE_SELECTORS) {
    const node = root.querySelector(selector);
    if (!node) continue;
    const raw = node.getAttribute?.("content")
      || node.getAttribute?.("data-price")
      || node.getAttribute?.("data-product-price")
      || node.text
      || "";
    const value = parseRubPrice(raw) ?? parsePrice(raw);
    if (value != null) {
      return value;
    }
  }

  for (const script of root.querySelectorAll("script")) {
    const text = script.text || "";
    if (!text || text.length > 120_000) continue;
    const value = parseRubPrice(text.slice(0, 12_000));
    if (value != null) {
      return value;
    }
  }

  return parseRubPrice(root.text.slice(0, 5000));
}

function extractSourceSpecificPrice(source, html) {
  const text = String(html || "");
  if (!text) return null;
  const decodedText = decodeHtmlLikeText(text);
  const bodies = uniqueStrings([decodedText, text]).filter(Boolean);

  if (source === "yandex_market") {
    const priorityGroups = [
      [
        /"currentPrice"\s*:\s*\{"currency":"RUR","value":(\d+)/giu,
        /"prices"\s*:\s*\{"value":"(\d+)"/giu,
        /"rawValue"\s*:\s*"(\d+)"/giu,
      ],
      [
        /"price"\s*:\s*\{"currency":"RUR","value":(\d+)/giu,
        /"price"\s*:\s*\{"value":(\d+)/giu,
        /"price":"(\d+)"/giu,
        /"price":(\d+)/giu,
      ],
      [
        /"priceWithDiscount"\s*:\s*"(\d+)"/giu,
      ],
    ];
    for (const body of bodies) {
      for (const group of priorityGroups) {
        const values = group.flatMap((pattern) => [...body.matchAll(pattern)])
          .map((match) => parseRubPrice(match[1]) ?? parsePrice(match[1]) ?? Number(match[1]))
          .filter((value) => Number.isFinite(value) && value >= 10 && value <= 10_000_000);
        if (values.length) {
          return values[0];
        }
      }
    }
  }

  if (source === "ozon") {
    const priorityGroups = [
      [
        /"finalPrice"\s*:\s*"(\d+)"/giu,
        /"currentPrice"\s*:\s*"(\d+)"/giu,
        /"cardPrice"\s*:\s*"(\d+)"/giu,
        /"salePrice"\s*:\s*"(\d+)"/giu,
        /"offerPrice"\s*:\s*"(\d+)"/giu,
        /"priceValue"\s*:\s*"(\d+)"/giu,
        /"priceWithVat"\s*:\s*"(\d+)"/giu,
        /"price"\s*:\s*\{"current":"(\d+)"/giu,
        /"price"\s*:\s*\{"final":"(\d+)"/giu,
        /"price"\s*:\s*\{"amount":"(\d+)"/giu,
        /"price"\s*:\s*\{"value"\s*:\s*"(\d+)"/giu,
        /"price"\s*:\s*\{"price"\s*:\s*"(\d+)"/giu,
        /"prices"\s*:\s*\{"currentPrice"\s*:\s*"(\d+)"/giu,
        /"prices"\s*:\s*\{"finalPrice"\s*:\s*"(\d+)"/giu,
      ],
      [
        /"formattedFinalPrice"\s*:\s*"([\d\\s.,]+(?:₽|руб\.?)?)"/giu,
        /"formattedPrice"\s*:\s*"([\d\\s.,]+(?:₽|руб\.?)?)"/giu,
        /"formattedValue"\s*:\s*"([\d\\s.,]+(?:₽|руб\.?)?)"/giu,
        /"priceText"\s*:\s*"([\d\\s.,]+(?:₽|руб\.?)?)"/giu,
        /"priceString"\s*:\s*"([\d\\s.,]+(?:₽|руб\.?)?)"/giu,
      ],
      [
        /"price"\s*:\s*"(\d+)"/giu,
      ],
      [
        /"marketingPrice"\s*:\s*"(\d+)"/giu,
        /"originalPrice"\s*:\s*"(\d+)"/giu,
      ],
    ];
    for (const body of bodies) {
      for (const group of priorityGroups) {
        const values = group.flatMap((pattern) => [...body.matchAll(pattern)])
          .map((match) => parseReasonablePriceCandidate(match[1]))
          .filter((value) => value != null);
        if (values.length) {
          return values[0];
        }
      }
      const loosePrice = extractFirstMatch(body, [
        /"finalPrice"\s*:\s*"([\d\s.,]+)"/iu,
        /"currentPrice"\s*:\s*"([\d\s.,]+)"/iu,
        /"cardPrice"\s*:\s*"([\d\s.,]+)"/iu,
        /"salePrice"\s*:\s*"([\d\s.,]+)"/iu,
        /"price"\s*:\s*"([\d\s.,]+)"/iu,
        /"formattedPrice"\s*:\s*"([\d\s.,]+(?:₽|руб\.?)?)"/iu,
        /"formattedFinalPrice"\s*:\s*"([\d\s.,]+(?:₽|руб\.?)?)"/iu,
        /"formattedValue"\s*:\s*"([\d\s.,]+(?:₽|руб\.?)?)"/iu,
        /"priceText"\s*:\s*"([\d\s.,]+(?:₽|руб\.?)?)"/iu,
        /"priceString"\s*:\s*"([\d\s.,]+(?:₽|руб\.?)?)"/iu,
      ]);
      const parsedLoosePrice = parseReasonablePriceCandidate(loosePrice);
      if (parsedLoosePrice != null) {
        return parsedLoosePrice;
      }
    }
  }

  if (source === "runet") {
    const priorityMatches = [
      extractFirstMatch(decodedText, [
        /<meta[^>]+itemprop=["']price["'][^>]+content=["']([\d\s.,]+)["']/iu,
        /<meta[^>]+property=["']product:price:amount["'][^>]+content=["']([\d\s.,]+)["']/iu,
        /itemprop=["']price["'][^>]+content=["']([\d\s.,]+)["']/iu,
        /"offers"\s*:\s*\{[\s\S]{0,260}?"price"\s*:\s*"([\d\s.,]+)"/iu,
        /"offers"\s*:\s*\{[\s\S]{0,260}?"price"\s*:\s*(\d{2,8}(?:[.,]\d{1,2})?)/iu,
        /"price"\s*:\s*"([\d\s.,]+)"/iu,
        /"price"\s*:\s*(\d{2,8}(?:[.,]\d{1,2})?)/iu,
        /"salePrice"\s*:\s*"([\d\s.,]+)"/iu,
        /"finalPrice"\s*:\s*"([\d\s.,]+)"/iu,
        /"lowPrice"\s*:\s*"([\d\s.,]+)"/iu,
        /data-price=["']([\d\s.,]+)["']/iu,
      ]),
      extractFirstMatch(text, [
        /<meta[^>]+itemprop=["']price["'][^>]+content=["']([\d\s.,]+)["']/iu,
        /<meta[^>]+property=["']product:price:amount["'][^>]+content=["']([\d\s.,]+)["']/iu,
        /data-price=["']([\d\s.,]+)["']/iu,
      ]),
    ].filter(Boolean);
    for (const candidate of priorityMatches) {
      const parsed = parseRubPrice(candidate) ?? parsePrice(candidate);
      if (parsed != null && parsed >= 10 && parsed <= 10_000_000) {
        return parsed;
      }
    }
  }

  return null;
}

function extractMarketplaceStructuredPayloadOffers(source, text, baseUrl) {
  const payload = parsePayloadJson(String(text || ""));
  if (!payload) {
    return [];
  }

  const offers = [];
  const seen = new Set();
  for (const node of walkPayloadObjects(payload, 2200)) {
    const rawUrl = firstPayloadString(node, [
      "url",
      "href",
      "link",
      "linkUrl",
      "actionUrl",
      "deeplink",
      "seoUrl",
      "canonicalUrl",
      "productUrl",
      "shareUrl",
      "action.url",
      "action.link",
      "target.url",
      "target.link",
      "navigation.url",
      "webUrl",
    ]);
    const absolute = canonicalizeMarketplaceProductUrl(source, absoluteUrl(baseUrl, rawUrl || ""));
    if (!absolute || seen.has(absolute)) {
      continue;
    }

    const rawTitle = firstPayloadString(node, [
      "title",
      "name",
      "text",
      "seoTitle",
      "label",
      "caption",
      "mainTitle",
      "content.title",
      "cellTrackingInfo.title",
      "accessibility.text",
      "header.title",
      "metaTitle.title.raw",
      "titles.raw",
      "qualifiedTitles.raw",
    ]) || titleFromMarketplaceUrl(source, absolute);
    const contextText = payloadContextText(node);
    const title = normalizeMarketplaceResultTitle(source, rawTitle, contextText);
    if (!title || title.length < 6 || isLowSignal(title)) {
      continue;
    }

    const price = extractPayloadPrice(node)
      ?? extractSourceSpecificPrice(source, contextText)
      ?? parseRubPrice(contextText)
      ?? null;
    const imageUrl = normalizeOfferImageUrl(
      source,
      absolute,
      extractPayloadImage(source, absolute, node)
        || extractSourceSpecificImage(source, contextText, absolute)
        || null,
    );
    const inStock = extractPayloadAvailability(node, contextText, price);
    const availabilityText = firstPayloadString(node, [
      "availabilityText",
      "availability.text",
      "availability.label",
      "stockText",
      "stock.text",
      "statusText",
      "delivery.availabilityText",
    ]) || extractAvailabilityText(contextText);
    const deliveryText = firstPayloadString(node, [
      "deliveryTimeText",
      "deliveryText",
      "delivery.date.value",
      "deliveryInfo.options.0.date.value",
      "deliveryInfo.options.0.deliveryDate",
      "shipment.text",
      "shipping.text",
    ]) || extractDeliveryText(contextText);
    const brand = normalizeText(
      firstPayloadString(node, [
        "brand.name",
        "brand",
        "vendor.name",
        "vendor",
        "manufacturer",
        "sellerName",
      ]) || extractKnownBrand(title) || "",
    ) || null;
    const rating = extractPayloadRating(node);
    const feedbacks = extractPayloadFeedbacks(node);

    seen.add(absolute);
    offers.push({
      source,
      title: title.slice(0, 220),
      url: absolute,
      current_price: price,
      currency: "RUB",
      image_url: imageUrl,
      specs: compactObject({
        ...(rating != null ? { rating: String(rating) } : {}),
        ...(feedbacks != null ? { feedbacks: String(feedbacks) } : {}),
      }),
      brand,
      in_stock: inStock,
      availability_text: availabilityText || (inStock === true ? "В наличии" : null),
      delivery_text: deliveryText || null,
      source_domain: hostOf(absolute),
      snippet: chooseOfferSnippet(
        firstPayloadString(node, ["description", "subtitle", "subTitle"]),
        contextText,
      ),
    });
  }
  return dedupeOffers(offers);
}

function parsePayloadJson(text) {
  const raw = String(text || "").trim();
  if (!raw) {
    return null;
  }
  const preparedRaw = decodeHtmlLikeText(raw);
  const direct = safeJsonParse(preparedRaw);
  if (direct) {
    return direct;
  }
  const candidates = [
    preparedRaw.match(/(?:window\.[\w$]+|self\.[\w$]+|globalThis\.[\w$]+|__INITIAL_STATE__|__NEXT_DATA__)\s*=\s*(\{[\s\S]+?\}|\[[\s\S]+?\])\s*;?/u)?.[1],
    preparedRaw.match(/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]+?)<\/script>/iu)?.[1],
    preparedRaw.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]+?)<\/script>/iu)?.[1],
    preparedRaw.match(/(\{[\s\S]+\}|\[[\s\S]+\])$/u)?.[1],
  ].filter(Boolean);
  for (const candidate of candidates) {
    const parsed = safeJsonParse(String(candidate || "").trim());
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

function walkPayloadObjects(value, limit = 2000) {
  const queue = [value];
  const objects = [];
  while (queue.length && objects.length < limit) {
    const current = queue.shift();
    if (Array.isArray(current)) {
      for (const item of current) {
        queue.push(item);
      }
      continue;
    }
    if (!isRecord(current)) {
      continue;
    }
    objects.push(current);
    for (const item of Object.values(current)) {
      queue.push(item);
    }
  }
  return objects;
}

function firstPayloadString(record, paths) {
  for (const path of paths || []) {
    const value = payloadPathValue(record, path);
    if (typeof value === "string" && normalizeText(value)) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return "";
}

function payloadPathValue(record, path) {
  if (!path) return undefined;
  const steps = String(path).split(".");
  let current = record;
  for (const step of steps) {
    if (Array.isArray(current) && /^\d+$/u.test(step)) {
      current = current[Number(step)];
      continue;
    }
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[step];
  }
  return current;
}

function payloadContextText(record) {
  try {
    return cleanOfferText(JSON.stringify(record), { allowEmpty: true }).slice(0, 600);
  } catch {
    return "";
  }
}

function extractPayloadPrice(record) {
  const priorityGroups = [
    [
      "cellTrackingInfo.finalPrice",
      "cellTrackingInfo.currentPrice",
      "discount.currentPrice.value",
      "currentPrice.value",
      "price.currentPrice",
      "price.current",
      "price.final",
      "price.discounted",
      "price.amount",
      "price.value",
      "price.price",
      "priceValue",
      "current_price",
      "final_price",
      "sale_price",
      "min_price",
      "finalPrice",
      "cardPrice",
      "salePrice",
      "offerPrice",
      "priceWithVat",
    ],
    [
      "cellTrackingInfo.price",
      "prices.currentPrice",
      "prices.finalPrice",
      "prices.salePrice",
      "prices.cardPrice",
      "prices.value",
      "prices.min",
      "prices.avg",
      "price",
      "marketing_price",
      "old_price",
    ],
    [
      "marketingPrice",
      "originalPrice",
      "cellTrackingInfo.originalPrice",
    ],
  ];
  for (const group of priorityGroups) {
    for (const path of group) {
      const parsed = parseReasonablePriceCandidate(payloadPathValue(record, path));
      if (parsed != null) {
        return parsed;
      }
    }
  }
  let bestCandidate = null;
  let bestScore = -Infinity;
  for (const [key, value] of walkPayloadEntries(record, 320)) {
    if (!/(?:price|amount|cost|sale|discount|value)$/i.test(key) || /rating|review|feedback|vote|count/i.test(key)) {
      continue;
    }
    const parsed = parseReasonablePriceCandidate(value);
    if (parsed == null) {
      continue;
    }
    const score = payloadPriceKeyScore(key);
    if (
      score > bestScore
      || (score === bestScore && bestCandidate != null && parsed < bestCandidate)
    ) {
      bestScore = score;
      bestCandidate = parsed;
    }
  }
  return bestCandidate;
}

function extractPayloadImage(source, baseUrl, record) {
  const directCandidates = [
    payloadPathValue(record, "cellTrackingInfo.tileImage"),
    payloadPathValue(record, "cellTrackingInfo.image"),
    payloadPathValue(record, "cellTrackingInfo.coverImage"),
    payloadPathValue(record, "cellTrackingInfo.imageLink"),
    payloadPathValue(record, "cellTrackingInfo.imageUrl"),
    payloadPathValue(record, "cellTrackingInfo.mainState"),
    payloadPathValue(record, "tileImage"),
    payloadPathValue(record, "tileImage.src"),
    payloadPathValue(record, "tileImage.url"),
    payloadPathValue(record, "image"),
    payloadPathValue(record, "imageUrl"),
    payloadPathValue(record, "imageLink"),
    payloadPathValue(record, "preview"),
    payloadPathValue(record, "coverImage"),
    payloadPathValue(record, "coverImage.src"),
    payloadPathValue(record, "coverImage.url"),
    payloadPathValue(record, "coverImageMobile"),
    payloadPathValue(record, "coverImageMobile.src"),
    payloadPathValue(record, "coverImageMobile.url"),
    payloadPathValue(record, "coverColorImage"),
    payloadPathValue(record, "coverColorImage.src"),
    payloadPathValue(record, "coverColorImage.url"),
    payloadPathValue(record, "mainImage"),
    payloadPathValue(record, "mainImageLink"),
    payloadPathValue(record, "imageWeb"),
    payloadPathValue(record, "imagesWeb.0"),
    payloadPathValue(record, "primaryImage"),
    payloadPathValue(record, "primary_image"),
    payloadPathValue(record, "color_image"),
    payloadPathValue(record, "gallery.0"),
    payloadPathValue(record, "gallery.0.link"),
    payloadPathValue(record, "gallery.0.url"),
    payloadPathValue(record, "gallery.0.src"),
    payloadPathValue(record, "photos.0"),
    payloadPathValue(record, "photos.0.link"),
    payloadPathValue(record, "photos.0.url"),
    payloadPathValue(record, "photos.0.src"),
    payloadPathValue(record, "photosWeb.0"),
    payloadPathValue(record, "photosWeb.0.link"),
    payloadPathValue(record, "photosWeb.0.url"),
    payloadPathValue(record, "photosWeb.0.src"),
    payloadPathValue(record, "thumbnail.src"),
    payloadPathValue(record, "thumbnail.url"),
    payloadPathValue(record, "image.src"),
    payloadPathValue(record, "image.url"),
    payloadPathValue(record, "picture.url"),
    payloadPathValue(record, "mainState"),
    payloadPathValue(record, "skuPicture"),
    payloadPathValue(record, "skuPicture.url"),
    payloadPathValue(record, "skuPicture.src"),
    payloadPathValue(record, "colorImage"),
    payloadPathValue(record, "colorImage.url"),
    payloadPathValue(record, "src"),
    payloadPathValue(record, "media.url"),
    payloadPathValue(record, "picture"),
    Array.isArray(payloadPathValue(record, "webGallery")) ? payloadPathValue(record, "webGallery")[0] : null,
    payloadPathValue(record, "webGallery.0.link"),
    payloadPathValue(record, "webGallery.0.url"),
    payloadPathValue(record, "webGallery.0.src"),
    Array.isArray(payloadPathValue(record, "images")) ? payloadPathValue(record, "images")[0] : null,
    payloadPathValue(record, "images.0.image"),
    payloadPathValue(record, "images.0.image_url"),
    payloadPathValue(record, "images.0.preview"),
    payloadPathValue(record, "images.0.preview_image"),
    payloadPathValue(record, "images.0.primary_image"),
    payloadPathValue(record, "images.0.color_image"),
    payloadPathValue(record, "images.0.link"),
    payloadPathValue(record, "images.0.url"),
    payloadPathValue(record, "images.0.src"),
    payloadPathValue(record, "imagesByColor.0.images.0"),
    payloadPathValue(record, "imagesByColor.0.images.0.url"),
    payloadPathValue(record, "imagesByColor.0.images.0.src"),
  ];
  for (const candidate of directCandidates) {
    const normalized = normalizeOfferImageUrl(source, baseUrl, extractImageCandidate(candidate));
    if (normalized) {
      return normalized;
    }
  }
  for (const [key, value] of walkPayloadEntries(record, 320)) {
    if (!/(?:image|gallery|photo|picture|thumb|cover|preview|avatar|media|poster)/i.test(key)) {
      continue;
    }
    const normalized = normalizeOfferImageUrl(source, baseUrl, extractImageCandidate(value));
    if (normalized) {
      return normalized;
    }
  }
  return null;
}

function extractPayloadAvailability(record, contextText, price) {
  // Явно негативные булевы поля (приоритетнее положительных — если "isUnavailable":true, товар недоступен).
  const negativeBooleans = [
    payloadPathValue(record, "isUnavailable"),
    payloadPathValue(record, "isStockless"),
    payloadPathValue(record, "isOutOfStock"),
    payloadPathValue(record, "isSoldOut"),
    payloadPathValue(record, "outOfStock"),
    payloadPathValue(record, "notAvailable"),
    payloadPathValue(record, "unavailable"),
    payloadPathValue(record, "soldOut"),
  ];
  for (const candidate of negativeBooleans) {
    if (candidate === true) {
      return false;
    }
  }

  const positiveBooleans = [
    payloadPathValue(record, "inStock"),
    payloadPathValue(record, "available"),
    payloadPathValue(record, "isAvailable"),
    payloadPathValue(record, "delivery.inStock"),
    payloadPathValue(record, "canBeBought"),
  ];
  for (const candidate of positiveBooleans) {
    if (typeof candidate === "boolean") {
      return candidate;
    }
  }

  // "shouldShowAddToCart":false → корзина недоступна → не в наличии
  const addToCart = payloadPathValue(record, "shouldShowAddToCart");
  if (addToCart === false) {
    return false;
  }

  // Строковые статусы вида "NotAvailable", "Unavailable", "OutOfStock"
  const stringStatusPaths = [
    "status",
    "productState",
    "deliverySchema.type",
    "delivery.type",
    "stockStatus",
    "outletInfo.status",
    "availability.status",
  ];
  for (const path of stringStatusPaths) {
    const value = String(payloadPathValue(record, path) || "").toLowerCase();
    if (!value) continue;
    if (/notavailable|unavailable|outofstock|soldout|archived|discontinued|preorder/.test(value)) {
      return false;
    }
    if (/instock|available(?!.*not)|inshop|inwarehouse|preorder/.test(value) && !/notavailable/.test(value)) {
      // 'preorder' не считаем "в наличии"
      if (!/preorder/.test(value)) {
        return true;
      }
      return false;
    }
  }

  for (const path of ["availableCount", "stockStoreCount", "totalQuantity"]) {
    const value = Number(payloadPathValue(record, path));
    if (Number.isFinite(value) && value >= 0) {
      return value > 0;
    }
  }

  for (const [key, value] of walkPayloadEntries(record, 220)) {
    // Только явные stock-keys, без 'count' / 'remain' (ловит лишнее: discount.count, и т.д.)
    if (!/(?:^|\.)(?:stock|inStock|available|isAvailable|stockStatus|outOfStock|isUnavailable)/i.test(key)) {
      continue;
    }
    if (typeof value === "boolean") {
      return value;
    }
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return numeric > 0;
    }
    const text = String(value || "").toLowerCase();
    if (/notavailable|outofstock|soldout/.test(text)) {
      return false;
    }
    if (/instock|available/.test(text) && !/notavailable/.test(text)) {
      return true;
    }
  }

  const textFlag = extractAvailabilityFlag(contextText);
  if (typeof textFlag === "boolean") {
    return textFlag;
  }
  // Не делаем оптимистичный fallback на true только по цене — это даёт false positives.
  // Возвращаем null, дальше normalizeOfferAvailability примет решение по совокупности сигналов.
  return null;
}

function extractPayloadRating(record) {
  const candidates = [
    payloadPathValue(record, "rating.average"),
    payloadPathValue(record, "averageRating"),
    payloadPathValue(record, "rating"),
  ];
  for (const value of candidates) {
    const parsed = Number(String(value || "").replace(",", "."));
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 5) {
      return parsed;
    }
  }
  return null;
}

function extractPayloadFeedbacks(record) {
  const candidates = [
    payloadPathValue(record, "rating.count"),
    payloadPathValue(record, "ratingCount"),
    payloadPathValue(record, "reviewCount"),
    payloadPathValue(record, "feedbacks"),
  ];
  for (const value of candidates) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

function walkPayloadEntries(value, limit = 240) {
  const queue = [[[], value]];
  const entries = [];
  while (queue.length && entries.length < limit) {
    const [path, current] = queue.shift();
    if (Array.isArray(current)) {
      current.forEach((item, index) => {
        queue.push([[...path, String(index)], item]);
      });
      continue;
    }
    if (!isRecord(current)) {
      if (path.length) {
        entries.push([path.join("."), current]);
      }
      continue;
    }
    for (const [key, item] of Object.entries(current)) {
      const nextPath = [...path, key];
      if (item == null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        entries.push([nextPath.join("."), item]);
      } else {
        queue.push([nextPath, item]);
      }
      if (entries.length >= limit) {
        break;
      }
    }
  }
  return entries;
}

function extractImageCandidate(value) {
  if (!value) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const extracted = extractImageCandidate(item);
      if (extracted) {
        return extracted;
      }
    }
    return "";
  }
  if (!isRecord(value)) {
    return "";
  }
  for (const key of ["url", "src", "link", "default", "mobile", "desktop", "origUrl", "preview", "mainState", "imageUrl"]) {
    const extracted = extractImageCandidate(value[key]);
    if (extracted) {
      return extracted;
    }
  }
  for (const [key, candidate] of Object.entries(value)) {
    if (!/(?:image|gallery|photo|picture|thumb|cover|preview|avatar|media|poster|url|src|link)/i.test(key)) {
      continue;
    }
    const extracted = extractImageCandidate(candidate);
    if (extracted) {
      return extracted;
    }
  }
  return "";
}

function pickSearchResultImageCandidate(...candidates) {
  for (const candidate of candidates.flat()) {
    const value = String(candidate || "").trim();
    if (!value || /^data:image\//iu.test(value)) {
      continue;
    }
    return value;
  }
  return "";
}

function extractCommonSpecs(root) {
  const specs = {};
  for (const row of root.querySelectorAll("dl > div, ul li, .spec, .specs tr, .properties tr").slice(0, 8)) {
    const text = normalizeText(row.text || "");
    if (!text || text.length < 4 || text.length > 140) continue;
    const parts = text.split(/[:\-–]/).map((item) => normalizeText(item)).filter(Boolean);
    if (parts.length >= 2) {
      specs[parts[0].slice(0, 36)] = parts.slice(1).join(" ").slice(0, 100);
    }
  }
  return compactObject(specs);
}

function extractSimpleSpecs(node) {
  const specs = {};
  for (const row of node.querySelectorAll("tr").slice(0, 4)) {
    const cells = row.querySelectorAll("td,th");
    if (cells.length >= 2) {
      const key = normalizeText(cells[0].text || "");
      const value = normalizeText(cells[1].text || "");
      if (key && value) {
        specs[key.slice(0, 40)] = value.slice(0, 120);
      }
    }
  }
  return specs;
}

// Извлекает {name, value} / {key, value} пары из JSON payload (поиск по тексту).
// Используется для Yandex (specifications[]) и Ozon (characteristics[]).
// Жёсткие лимиты на длину текста и количество специфик — защита от CPU exhaustion на Cloudflare Workers.
function extractSpecsFromPayloadText(text) {
  const specs = {};
  if (!text) return specs;
  // CPU guard: не работаем с большими строками
  if (text.length > 30_000) {
    text = text.slice(0, 30_000);
  }
  const patterns = [
    // {"name":"Цвет","value":"черный"}, {"name":"Память","values":["256 ГБ"]}
    /"name"\s*:\s*"([^"]{2,40})"\s*,\s*"value"\s*:\s*"([^"]{1,80})"/giu,
    /"name"\s*:\s*"([^"]{2,40})"\s*,\s*"values"\s*:\s*\["([^"]{1,80})"/giu,
    // {"key":"weight","value":"1.2"}
    /"key"\s*:\s*"([^"]{2,40})"\s*,\s*"value"\s*:\s*"([^"]{1,80})"/giu,
  ];
  for (const pattern of patterns) {
    let matchCount = 0;
    for (const match of text.matchAll(pattern)) {
      matchCount += 1;
      if (matchCount > 30) break; // защита от runaway matches
      const key = normalizeText(decodeHtmlLikeText(match[1] || ""));
      const value = normalizeText(decodeHtmlLikeText(match[2] || ""));
      if (!key || !value) continue;
      if (key.length > 36 || value.length > 100) continue;
      if (/url|http|src|link|id$|uuid|guid/i.test(key)) continue;
      if (/^(?:0|null|undefined|nan|true|false)$/i.test(value)) continue;
      if (!(key in specs)) {
        specs[key] = value;
      }
      if (Object.keys(specs).length >= 8) {
        return specs;
      }
    }
  }
  return specs;
}

function walkStructuredObjects(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => walkStructuredObjects(item));
  }
  if (!isRecord(value)) {
    return [];
  }
  const nested = [];
  for (const key of ["@graph", "itemListElement", "offers"]) {
    if (value[key]) {
      nested.push(...walkStructuredObjects(value[key]));
    }
  }
  return [value, ...nested];
}

function itempropText(node, itemprop) {
  const child = node.querySelector(`[itemprop='${itemprop}']`);
  if (!child) return "";
  return normalizeText(child.getAttribute("content") || child.text || "");
}

function itempropAttr(node, itemprop, attr) {
  const child = node.querySelector(`[itemprop='${itemprop}']`);
  if (!child) return "";
  return normalizeText(child.getAttribute(attr) || "");
}

function tokenOverlap(left, right) {
  const leftSet = new Set((left || []).filter(Boolean));
  const rightSet = new Set((right || []).filter(Boolean));
  if (!leftSet.size || !rightSet.size) {
    return 0;
  }
  let hits = 0;
  for (const token of leftSet) {
    if (rightSet.has(token)) {
      hits += 1;
    }
  }
  const containsPhrase = [...leftSet].join(" ").length > 3 && [...rightSet].join(" ").includes([...leftSet].join(" "));
  return clamp(hits / Math.max(leftSet.size, rightSet.size) + (containsPhrase ? 0.2 : 0), 0, 1);
}

function informativeTokens(tokens) {
  return [...new Set((tokens || []).filter((token) => (
    token
    && token.length > 2
    && !SEARCH_STOPWORDS.has(String(token).toLowerCase())
  )))];
}

function buildRelevantTextTokens(text) {
  const rawTokens = tokenize(String(text || "").toLowerCase());
  return informativeTokens(rawTokens.flatMap((token) => [token, approxLemma(token)]));
}

function buildRelevantQueryTokens(normalized) {
  const attributeKeywords = Array.isArray(normalized?.expected_attributes?.keywords)
    ? normalized.expected_attributes.keywords
    : [];
  const attributeValues = [
    normalized?.expected_attributes?.brand,
    normalized?.expected_attributes?.line,
    normalized?.expected_attributes?.model,
    normalized?.expected_attributes?.color,
    normalized?.expected_attributes?.memory,
    normalized?.expected_attributes?.storage,
    normalized?.expected_attributes?.alternative_to,
    ...attributeKeywords,
  ]
    .filter(Boolean)
    .flatMap((value) => tokenize(String(value).toLowerCase()));

  return informativeTokens([
    ...(normalized?.tokens || []),
    ...(normalized?.lemmas || []),
    ...((normalized?.synonyms || []).flatMap((value) => tokenize(String(value).toLowerCase()))),
    ...attributeValues,
  ].flatMap((token) => [token, approxLemma(token)]));
}

function buildCriticalQueryTokens(normalized) {
  const explicit = [
    normalized?.expected_attributes?.brand,
    normalized?.expected_attributes?.line,
    normalized?.expected_attributes?.model,
  ]
    .filter(Boolean)
    .flatMap((value) => tokenize(String(value).toLowerCase()));
  const signalTokens = (normalized?.tokens || []).filter((token) => (
    KNOWN_LATIN_BRANDS.has(String(token).toLowerCase())
    || /^[a-z][a-z0-9-]{2,}$/i.test(String(token))
    || /^[a-zа-яё0-9-]*\d+[a-zа-яё0-9-]*$/iu.test(String(token))
  ));
  return informativeTokens(
    [...explicit, ...signalTokens].flatMap((token) => [token, approxLemma(token)]),
  );
}

function hasStructuredAttributeConflict(normalized, offer) {
  const attributes = normalized?.expected_attributes || {};
  const text = [
    offer?.title || "",
    offer?.snippet || "",
    JSON.stringify(offer?.specs || {}),
    offer?.brand || "",
    offer?.url || "",
  ].join(" ").toLowerCase();

  const requestedCategory = detectRequestedCategory(normalized);
  const expectedLine = String(attributes.line || "").toLowerCase();
  const brandTokens = tokenize(String(attributes.brand || "").toLowerCase()).filter((token) => token.length >= 3);
  if (brandTokens.length && ["tshirt", "hoodie", "sweatshirt"].includes(requestedCategory || "")) {
    const brandHaystackTokens = buildRelevantTextTokens([
      offer?.title || "",
      offer?.brand || "",
      offer?.url || "",
    ].join(" "));
    if (countSoftTokenHits(brandTokens, brandHaystackTokens) === 0) {
      return true;
    }
  }
  if (expectedLine.includes("macbook") && !/\bmacbook\b/i.test(text)) {
    return true;
  }
  if (expectedLine.includes("macbook air") && !/\bair\b|аир|эйр/i.test(text)) {
    return true;
  }
  if (expectedLine.includes("macbook pro") && !/\bpro\b|про/i.test(text)) {
    return true;
  }
  if (expectedLine.includes("macbook air") && /\bmacbook\s+pro\b/i.test(text) && !/\bmacbook\s+air\b/i.test(text)) {
    return true;
  }
  if (expectedLine.includes("macbook pro") && /\bmacbook\s+air\b/i.test(text) && !/\bmacbook\s+pro\b/i.test(text)) {
    return true;
  }
  if (expectedLine.includes("macbook") && /\bmac\s*mini\b/i.test(text)) {
    return true;
  }

  const expectedChip = extractAppleChipToken(`${attributes.model || ""} ${normalized?.canonical_query || ""}`);
  const offeredChip = extractAppleChipToken(text);
  if (expectedChip && offeredChip && expectedChip !== offeredChip) {
    return true;
  }

  const expectedIphoneSeries = extractIphoneSeriesToken(`${attributes.model || ""} ${normalized?.canonical_query || ""}`);
  const offeredIphoneSeries = extractIphoneSeriesToken(text);
  if (expectedIphoneSeries && offeredIphoneSeries && expectedIphoneSeries !== offeredIphoneSeries) {
    return true;
  }

  const expectedIphoneVariant = extractIphoneVariantToken(`${attributes.model || ""} ${normalized?.canonical_query || ""}`);
  const offeredIphoneVariant = extractIphoneVariantToken(text);
  if (expectedIphoneSeries && offeredIphoneVariant && expectedIphoneVariant !== offeredIphoneVariant) {
    return true;
  }

  const expectedStorage = extractStorageToken(`${attributes.storage || ""}`);
  const offeredStorage = extractStorageToken(text);
  if (expectedStorage && offeredStorage && expectedStorage !== offeredStorage) {
    return true;
  }

  if (queryImpliesPrimaryDevice(normalized) && !queryLooksLikeAccessory(normalized) && looksLikeAccessory(text)) {
    return true;
  }

  const categoryHaystack = [
    offer?.title || "",
    JSON.stringify(offer?.specs || {}),
    offer?.url || "",
  ].join(" ").toLowerCase();
  if (requestedCategory && !offerMatchesRequestedCategory(requestedCategory, categoryHaystack)) {
    return true;
  }

  return false;
}

function detectRequestedCategory(normalized) {
  const haystack = [
    normalized?.original_query || "",
    normalized?.canonical_query || "",
    normalized?.display_query || "",
    ...(normalized?.tokens || []),
    ...(normalized?.lemmas || []),
  ].join(" ").toLowerCase();

  if (/(?:футболк\w*|\bt-?shirt\b|\btee\b)/iu.test(haystack)) return "tshirt";
  if (/(?:худи|hoodie)/iu.test(haystack)) return "hoodie";
  if (/(?:толстовк\w*|sweatshirt)/iu.test(haystack)) return "sweatshirt";
  if (/(?:кубик\s+рубик|рубика|rubik|3\s*[xх*]\s*3|3\s+на\s+3)/iu.test(haystack)) return "rubiks_cube";
  if (/(?:зонт(?:ик)?\w*|umbrella|parasol)/iu.test(haystack)) return "umbrella";
  if (/(?:нож(?:и|ей|а|у|ом)?|knife|knives)/iu.test(haystack)) return "knife";
  if (/(?:ноутбук|laptop|notebook|macbook)/iu.test(haystack)) return "laptop";
  if (/(?:смартфон|телефон|iphone|айфон|android)/iu.test(haystack)) return "phone";
  if (/(?:принтер|мфу|printer|laserjet)/iu.test(haystack)) return "printer";
  if (/(?:наушник|headphone|earbud)/iu.test(haystack)) return "headphones";
  return null;
}

function offerMatchesRequestedCategory(category, text) {
  const haystack = repairMixedScriptText(String(text || "").toLowerCase());
  const patterns = {
    tshirt: /(?:футболк\w*|\bt-?shirt\b|\btee\b)/iu,
    hoodie: /(?:худи|hoodie)/iu,
    sweatshirt: /(?:толстовк\w*|sweatshirt)/iu,
    rubiks_cube: /(?:кубик\s+рубик|рубика|rubik|головоломка-?кубик|кубик[, -]|3\s*[xх*]\s*3|3\s+на\s+3)/iu,
    umbrella: /(?:зонт(?:ик)?\w*|umbrella|parasol)/iu,
    knife: /(?:нож(?:и|ей|а|у|ом)?|knife|knives)/iu,
    laptop: /(?:ноутбук|laptop|notebook|macbook)/iu,
    phone: /(?:смартфон|телефон|iphone|айфон|android|galaxy|redmi)/iu,
    printer: /(?:принтер|мфу|printer|laserjet|laser jet)/iu,
    headphones: /(?:наушник|headphone|earbud|гарнитур)/iu,
  };
  return patterns[category] ? patterns[category].test(haystack) : true;
}

function passesCategorySpecificGuards(category, text) {
  const haystack = repairMixedScriptText(String(text || "").toLowerCase());
  if (category === "umbrella") {
    if (/(?:значок|znachok|шар(?:ы)?|кальмар|squid|labubu|лабубу|игрушк|конструктор|брелок|стикер|наклейк|фигурк|палатк|парашют|шляпа|вентилятор|рыбалк|солнечн|от\s+солнца|ot\s+solntsa|solntsa|анкер|дюбел|крепеж|потолочн|болт|гайк|\byel\b|ель|ёлк|гриб|грибн|масло|пестрый|пёстрый|настойк|экстракт|фильм|сериал|книга|тетрад)/iu.test(haystack)) {
      return false;
    }
  }
  if (category === "rubiks_cube") {
    if (/(?:книг|тетрад|пособи|раскраск|журнал|блокнот|плакат|наклейк|инструкц|спиннер|тетрис|пятнашк|змейк)/iu.test(haystack)) {
      return false;
    }
    if (/(?:2\s*[xх*]\s*2|2\s+на\s+2|4\s*[xх*]\s*4|4\s+на\s+4|5\s*[xх*]\s*5|5\s+на\s+5)/iu.test(haystack)) {
      return false;
    }
  }
  if (category === "knife") {
    if (/(?:точилк|точило|подставк|держател|магнитн(?:ая|ый)\s+планк|ножниц|овощечистк|бритв|лезвие\s+сменн|чехол\s+для\s+нож)/iu.test(haystack)) {
      return false;
    }
  }
  return true;
}

function extractAppleChipToken(value) {
  const match = String(value || "").toLowerCase().match(/\b(?:m|м)\s*([1-9])(?:\s*(pro|max|ultra))?\b/u);
  return match ? `m${match[1]}${match[2] ? ` ${match[2]}` : ""}` : null;
}

function extractIphoneSeriesToken(value) {
  const text = String(value || "").toLowerCase();
  if (!/iphone|айфон/u.test(text)) {
    return null;
  }
  const match = text.match(/\b(1[1-9]|20)\b/u);
  return match ? match[1] : null;
}

function extractIphoneVariantToken(value) {
  const text = String(value || "").toLowerCase();
  if (!/iphone|айфон/u.test(text)) {
    return null;
  }
  if (/\bpro\s+max\b|про\s+макс/u.test(text)) return "pro max";
  if (/\bpro\b|про\b/u.test(text)) return "pro";
  if (/\bplus\b|плюс/u.test(text)) return "plus";
  return "base";
}

function extractStorageToken(value) {
  const match = String(value || "").toLowerCase().match(/\b(64|128|256|512|1024)\s*(?:gb|гб|tb|тб)?\b/u);
  return match ? match[1] : null;
}

function queryImpliesPrimaryDevice(normalized) {
  const line = String(normalized?.expected_attributes?.line || "").toLowerCase();
  const brand = String(normalized?.expected_attributes?.brand || "").toLowerCase();
  const query = `${normalized?.canonical_query || ""} ${normalized?.display_query || ""}`.toLowerCase();
  return /macbook|iphone|ipad/u.test(line)
    || (brand === "apple" && /macbook|iphone|ipad/u.test(query))
    || /(ноутбук|смартфон|телефон|планшет|принтер|мфу)/u.test(query);
}

function queryLooksLikeAccessory(normalized) {
  const haystack = [
    normalized?.original_query || "",
    normalized?.canonical_query || "",
    normalized?.display_query || "",
    ...(normalized?.tokens || []),
  ].join(" ").toLowerCase();
  return looksLikeAccessory(haystack);
}

function looksLikeAccessory(text) {
  const haystack = String(text || "").toLowerCase();
  const hasPrimaryDeviceContext = PRIMARY_DEVICE_CONTEXT_MARKERS.some((marker) => haystack.includes(marker));
  if (/(переходник|адаптер|комплектующ|шлейф|конвертер|корпус|ремешок|чехол|накладка|сумка|док-станц|dock station)/iu.test(haystack)) {
    return true;
  }
  if (WEAK_COMPONENT_MARKERS.some((marker) => haystack.includes(marker)) && !hasPrimaryDeviceContext) {
    return true;
  }
  if (/\bair\s*pro\b/i.test(haystack) || /air\/pro/i.test(haystack)) {
    return true;
  }
  return ACCESSORY_MARKERS.some((marker) => haystack.includes(marker));
}

function buildDescriptiveQueryTokens(normalized) {
  const critical = new Set(buildCriticalQueryTokens(normalized));
  return informativeTokens(
    [...(normalized?.tokens || []), ...(normalized?.lemmas || [])]
      .filter((token) => token && !critical.has(token) && !/^\d+$/u.test(String(token)))
      .flatMap((token) => [token, approxLemma(token)]),
  );
}

function buildOfferTokenIndex(offer) {
  return buildRelevantTextTokens([
    offer?.title || "",
    offer?.brand || "",
    offer?.snippet || "",
    ...Object.entries(offer?.specs || {}).flatMap(([key, value]) => [key, value]),
  ].join(" "));
}

function normalizedStem(token) {
  return approxLemma(String(token || "").toLowerCase())
    .replace(/(?:иями|ями|ами|ого|ему|ыми|ими|ыми|ими|ыми|ые|ие|ий|ый|ой|ая|яя|ое|ее|ую|юю|ых|их|ов|ев|ей|ам|ям|ах|ях|ом|ем|а|я|ы|и|е|о|у|ю)$/u, "")
    .replace(/(?:енн|онн|нн)$/u, "н")
    .slice(0, 10);
}

function sharedPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

function tokenSoftMatch(left, right) {
  const leftToken = String(left || "").toLowerCase();
  const rightToken = String(right || "").toLowerCase();
  if (!leftToken || !rightToken) {
    return false;
  }
  if (leftToken === rightToken) {
    return true;
  }
  if (/^\d+$/u.test(leftToken) || /^\d+$/u.test(rightToken)) {
    return leftToken === rightToken;
  }

  const leftStem = normalizedStem(leftToken);
  const rightStem = normalizedStem(rightToken);
  if (
    leftStem
    && rightStem
    && Math.min(leftStem.length, rightStem.length) >= 3
    && (
      leftStem === rightStem
      || leftStem.includes(rightStem)
      || rightStem.includes(leftStem)
    )
  ) {
    return true;
  }

  if (
    Math.min(leftToken.length, rightToken.length) >= 4
    && (leftToken.includes(rightToken) || rightToken.includes(leftToken))
  ) {
    return true;
  }

  if (sharedPrefixLength(leftToken, rightToken) >= 3 && Math.min(leftToken.length, rightToken.length) >= 4) {
    return true;
  }

  return Math.max(leftToken.length, rightToken.length) <= 7 && levenshtein(leftToken, rightToken) <= 1;
}

function countSoftTokenHits(queryTokens, offerTokens) {
  const usedOfferIndexes = new Set();
  let hits = 0;
  for (const queryToken of queryTokens) {
    for (let index = 0; index < offerTokens.length; index += 1) {
      if (usedOfferIndexes.has(index)) {
        continue;
      }
      if (tokenSoftMatch(queryToken, offerTokens[index])) {
        usedOfferIndexes.add(index);
        hits += 1;
        break;
      }
    }
  }
  return hits;
}

function fuzzyPhraseScore(query, title) {
  const left = tokenize(String(query || "").toLowerCase());
  const right = tokenize(String(title || "").toLowerCase());
  if (!left.length || !right.length) {
    return 0;
  }
  if (right.join(" ").includes(left.join(" "))) {
    return 1;
  }

  let hits = 0;
  for (const token of left) {
    if (right.some((candidate) => levenshtein(token, candidate) <= 1)) {
      hits += 1;
    }
  }
  return clamp(hits / Math.max(left.length, right.length), 0, 1);
}

function levenshtein(left, right) {
  if (left === right) return 0;
  if (!left) return right.length;
  if (!right) return left.length;
  const matrix = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0));
  for (let row = 0; row <= left.length; row += 1) matrix[row][0] = row;
  for (let col = 0; col <= right.length; col += 1) matrix[0][col] = col;
  for (let row = 1; row <= left.length; row += 1) {
    for (let col = 1; col <= right.length; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1;
      matrix[row][col] = Math.min(
        matrix[row - 1][col] + 1,
        matrix[row][col - 1] + 1,
        matrix[row - 1][col - 1] + cost,
      );
    }
  }
  return matrix[left.length][right.length];
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

function parsePrice(value) {
  if (!value) return null;
  const candidates = extractPriceCandidates(String(value).replaceAll("\xa0", " "));
  if (!candidates.length) return null;
  candidates.sort((left, right) => right.score - left.score || left.value - right.value);
  return candidates[0].value;
}

function parseRubPrice(value) {
  if (!value) return null;
  const candidates = extractPriceCandidates(String(value).replaceAll("\xa0", " "))
    .filter((candidate) => candidate.hasRubMarker);
  if (!candidates.length) return null;
  candidates.sort((left, right) => right.score - left.score || left.value - right.value);
  return candidates[0].value;
}

function extractPriceCandidates(text) {
  const candidates = [];
  for (const match of text.matchAll(/(?:цена|price|от|за|₽|руб(?:\.|ля|лей)?|rub|rur)?\s*(\d[\d\s.,]{0,14})\s*(₽|руб(?:\.|ля|лей)?|rub|rur)?/giu)) {
    const raw = String(match[1] || "").trim();
    if (!raw) {
      continue;
    }
    const fullMatch = String(match[0] || "");
    const relativeStart = fullMatch.indexOf(raw);
    const start = (match.index ?? 0) + Math.max(relativeStart, 0);
    const end = start + raw.length;
    const beforeChar = text[start - 1] || "";
    const afterChar = text[end] || "";
    if (/[a-zа-яё]/iu.test(beforeChar) || /[a-zа-яё]/iu.test(afterChar)) {
      continue;
    }
    const parsed = parseNumericPrice(raw);
    if (!Number.isFinite(parsed) || parsed < 10 || parsed > 10_000_000) {
      continue;
    }
    const fragment = fullMatch;
    const hasRubMarker = /₽|руб|rub|rur/i.test(fragment);
    const hasExplicitPriceContext = /цена|price|от|за/i.test(fragment);
    if (!hasRubMarker && !hasExplicitPriceContext && /[.,]\d{4}\b/u.test(raw)) {
      continue;
    }
    if (!hasRubMarker && !hasExplicitPriceContext && String(parsed).length <= 4) {
      continue;
    }
    let score = hasRubMarker ? 4 : 1;
    if (hasExplicitPriceContext) score += 2;
    if (Number.isInteger(parsed)) score += 0.5;
    if (/(мм|см|м\/с|dpi|mah|вт|hz|гц|gb|tb|шт)/i.test(fragment)) score -= 2.5;
    if (/\b(xp|xp-?|sku|модель|model|арт|артикул)\b/i.test(text.slice(Math.max(0, start - 12), Math.min(text.length, end + 12)))) {
      score -= 4;
    }
    candidates.push({
      value: parsed,
      score,
      hasRubMarker,
    });
  }
  return candidates;
}

function parseSnippetPrice(value) {
  if (!value) return null;
  return parseRubPrice(value) ?? null;
}

function parseNumericPrice(raw) {
  const value = String(raw || "").replace(/\s+/g, "");
  if (!value) {
    return Number.NaN;
  }

  const commaCount = (value.match(/,/g) || []).length;
  const dotCount = (value.match(/\./g) || []).length;
  if (commaCount && dotCount) {
    if (value.lastIndexOf(",") < value.lastIndexOf(".")) {
      return Number(value.replaceAll(",", ""));
    }
    return Number(value.replaceAll(".", "").replace(",", "."));
  }
  if (commaCount) {
    const tail = value.split(",").at(-1) || "";
    return Number(tail.length === 3 ? value.replaceAll(",", "") : value.replace(",", "."));
  }
  if (dotCount === 1) {
    const tail = value.split(".").at(-1) || "";
    if (tail.length === 3) {
      return Number(value.replace(".", ""));
    }
    if (tail.length === 4 && (value.split(".")[0] || "").length <= 2) {
      return Number.NaN;
    }
    return Number(value);
  }
  if (dotCount > 1) {
    const tail = value.split(".").at(-1) || "";
    return Number(tail.length === 3 ? value.replaceAll(".", "") : value);
  }
  return Number(value);
}

async function maybeEnhanceOffersWithLlm(offers, context) {
  const normalizedOffers = dedupeOffers(
    offers.map((offer) => ({
      ...offer,
      title: normalizeText(offer.title).slice(0, 220),
      current_price: typeof offer.current_price === "number" ? offer.current_price : parsePrice(offer.snippet || ""),
      specs: compactObject(offer.specs || {}),
      snippet: normalizeText(offer.snippet || "").slice(0, 240) || null,
    })),
  );

  const weakOffers = normalizedOffers.filter((offer) => !offer.current_price || !offer.title || isLowSignal(offer.title));
  const shouldUseGroq = Boolean(
    context.env?.GROQ_API_KEY
    && context.env.ENABLE_GROQ !== "false"
    && (
      weakOffers.length
      || GROQ_PRIORITY_SOURCES.has(context.source)
      || normalizedOffers.length <= 2
      || looksBlockedHtml(context.html)
    )
  );
  if (!shouldUseGroq) {
    return normalizedOffers;
  }

  try {
    const llmOffer = await extractOfferWithGroq(context.env, {
      source: context.source,
      baseUrl: context.baseUrl,
      normalized: context.normalized,
      searchResult: context.searchResult,
      html: context.html,
    });
    if (!llmOffer) {
      return normalizedOffers;
    }

    const merged = normalizedOffers.length
      ? normalizedOffers.map((offer, index) => (index === 0 ? mergeOffer(offer, llmOffer) : offer))
      : [llmOffer];
    return dedupeOffers(merged);
  } catch {
    return normalizedOffers;
  }
}

async function maybeEnhanceSearchResultOffersWithGroq(env, {
  source,
  normalized,
  searchResults,
  offers,
}) {
  if (!env?.GROQ_API_KEY || env.ENABLE_GROQ === "false" || !searchResults.length || !offers.length) {
    return dedupeOffers(offers);
  }

  const promptResults = searchResults.slice(0, 8).map((item) => ({
    url: item.href,
    title: item.title,
    snippet: item.snippet,
  }));

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.GROQ_MODEL || "llama-3.1-8b-instant",
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: (
              "Ты извлекаешь структурированные карточки товаров из поисковой выдачи маркетплейсов и магазинов. "
              + "Отвечай только JSON."
            ),
          },
          {
            role: "user",
            content: JSON.stringify({
              task: "parse_search_results",
              source,
              query: normalized?.canonical_query || "",
              expected_attributes: normalized?.expected_attributes || {},
              rules: [
                "Верни только релевантные товары.",
                "Не возвращай обзоры, рейтинги, статьи, подборки.",
                "Если цена не видна, current_price = null.",
                "Сохраняй brand, availability_text, delivery_text, snippet, если они распознаются.",
              ],
              search_results: promptResults,
              return_format: {
                results: [
                  {
                    url: "https://...",
                    title: "Название",
                    current_price: 0,
                    brand: "Brand",
                    in_stock: true,
                    availability_text: "В наличии",
                    delivery_text: "Доставка завтра",
                    snippet: "Короткий сниппет",
                  },
                ],
              },
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      return dedupeOffers(offers);
    }

    const payload = await response.json();
    const parsed = safeJsonParse(payload?.choices?.[0]?.message?.content || "");
    const results = Array.isArray(parsed?.results) ? parsed.results : [];
    if (!results.length) {
      return dedupeOffers(offers);
    }

    const llmOffers = results
      .map((item) => normalizeLlmOffer(source, item?.url || "", item, item))
      .filter(Boolean);
    if (!llmOffers.length) {
      return dedupeOffers(offers);
    }

    return dedupeOffers(offers.map((offer) => {
      const directMatch = llmOffers.find((candidate) => (
        canonicalOfferUrl(candidate) === canonicalOfferUrl(offer)
        || normalizeText(candidate.title).toLowerCase() === normalizeText(offer.title).toLowerCase()
      ));
      if (!directMatch) {
        return offer;
      }
      return mergeOffer(offer, {
        ...directMatch,
        url: offer.url,
      });
    }));
  } catch {
    return dedupeOffers(offers);
  }
}

function normalizeLlmOffer(source, baseUrl, parsed, fallback = {}) {
  const title = cleanOfferText(parsed?.title || fallback?.title || "");
  if (!title) {
    return null;
  }

  const rawUrl = parsed?.url || fallback?.url || baseUrl;
  const url = absoluteUrl(baseUrl || rawUrl, rawUrl) || rawUrl || baseUrl;
  return {
    source,
    title: title.slice(0, 220),
    url,
    current_price: typeof parsed?.current_price === "number"
      ? parsed.current_price
      : parsePrice(String(parsed?.current_price || parsed?.price || fallback?.current_price || "")),
    currency: "RUB",
    image_url: absoluteUrl(baseUrl || url, String(parsed?.image_url || fallback?.image_url || "")) || fallback?.image_url || null,
    brand: cleanOfferText(parsed?.brand || fallback?.brand || "", { allowEmpty: true }) || extractKnownBrand(title) || null,
    in_stock: typeof parsed?.in_stock === "boolean"
      ? parsed.in_stock
      : extractAvailabilityFlag(String(parsed?.availability_text || fallback?.availability_text || "")),
    availability_text: cleanOfferText(parsed?.availability_text || fallback?.availability_text || "", { allowEmpty: true }) || null,
    delivery_text: cleanOfferText(parsed?.delivery_text || fallback?.delivery_text || "", { allowEmpty: true }) || null,
    specs: cleanOfferSpecs(isRecord(parsed?.specs) ? parsed.specs : (fallback?.specs || {})),
    source_domain: hostOf(url),
    snippet: cleanOfferText(parsed?.snippet || fallback?.snippet || "", { allowEmpty: true }).slice(0, 240) || null,
  };
}

async function extractOfferWithGroq(env, { source, baseUrl, normalized, searchResult, html }) {
  const prompt = [
    "Извлеки товарное предложение из HTML страницы.",
    "Верни только JSON без markdown.",
    "Поля: title, current_price, image_url, brand, in_stock, availability_text, delivery_text, specs, snippet.",
    "Если цена не найдена, верни null.",
    `Источник: ${source}`,
    `URL: ${baseUrl}`,
    `Поисковый запрос: ${normalized?.canonical_query || ""}`,
    `Заголовок из поиска: ${searchResult?.title || ""}`,
    `Сниппет из поиска: ${searchResult?.snippet || ""}`,
    `Фрагмент HTML/текста: ${normalizeText(stripHtml(html)).slice(0, LLM_TEXT_LIMIT)}`,
  ].join("\n");

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GROQ_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.GROQ_MODEL || "llama-3.1-8b-instant",
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "Ты извлекаешь карточку товара из HTML интернет-магазина. Отвечай только JSON.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!response.ok) {
    return null;
  }
  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  const parsed = safeJsonParse(content);
  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  return normalizeLlmOffer(source, baseUrl, parsed, searchResult);
}

async function extractSearchResultWithGroq(env, { source, normalized, searchResult }) {
  if (!env?.GROQ_API_KEY || env.ENABLE_GROQ === "false" || !searchResult?.title) {
    return null;
  }

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.GROQ_MODEL || "llama-3.1-8b-instant",
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: (
              "Ты извлекаешь карточку товара из поискового результата. "
              + "Отвечай только JSON и только если результат похож на карточку товара."
            ),
          },
          {
            role: "user",
            content: JSON.stringify({
              source,
              query: normalized?.canonical_query || "",
              expected_attributes: normalized?.expected_attributes || {},
              result: {
                url: searchResult.href,
                title: searchResult.title,
                snippet: searchResult.snippet,
              },
              return_format: {
                title: "Название товара",
                current_price: 0,
                brand: "Brand",
                in_stock: true,
                availability_text: "В наличии",
                delivery_text: "Доставка завтра",
                snippet: "Короткое описание",
              },
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      return null;
    }
    const payload = await response.json();
    const parsed = safeJsonParse(payload?.choices?.[0]?.message?.content || "");
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return normalizeLlmOffer(source, searchResult.href, parsed, searchResult);
  } catch {
    return null;
  }
}

async function maybeRerankWithGroq(env, normalized, offers) {
  if (
    !env?.GROQ_API_KEY
    || env.ENABLE_GROQ === "false"
    || env.ENABLE_GROQ_RERANK !== "true"
    || !offers.length
  ) {
    return offers;
  }

  try {
    const shortlist = offers.slice(0, 12).map((offer, index) => ({
      rank: index + 1,
      url: offer.url,
      title: offer.title,
      price: offer.current_price,
      source: offer.source,
      specs: offer.specs || {},
    }));

    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.GROQ_MODEL || "llama-3.1-8b-instant",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Ты переупорядочиваешь предложения товаров по релевантности запросу. Отвечай только JSON.",
          },
          {
            role: "user",
            content: JSON.stringify({
              query: normalized.canonical_query,
              synonyms: normalized.synonyms,
              expected_attributes: normalized.expected_attributes,
              offers: shortlist,
              return_format: { ordered_urls: ["url1", "url2"] },
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      return offers;
    }

    const payload = await response.json();
    const parsed = safeJsonParse(payload?.choices?.[0]?.message?.content || "");
    const orderedUrls = Array.isArray(parsed?.ordered_urls) ? parsed.ordered_urls : [];
    if (!orderedUrls.length) {
      return offers;
    }

    const rankMap = new Map(orderedUrls.map((url, index) => [String(url), index]));
    return offers
      .map((offer) => {
        const llmRank = rankMap.get(String(offer.url));
        if (llmRank == null) {
          return offer;
        }
        const bonus = Math.max(0, 0.08 - llmRank * 0.01);
        return {
          ...offer,
          relevance_score: Number((offer.relevance_score + bonus).toFixed(4)),
          match_reasons: [...new Set([...(offer.match_reasons || []), "llm_rerank"])],
        };
      })
      .sort(compareRankedOffers);
  } catch {
    return offers;
  }
}

function compareOfferCandidates(left, right) {
  const scoreDelta = offerCandidateQuality(right) - offerCandidateQuality(left);
  if (scoreDelta !== 0) {
    return scoreDelta;
  }
  return stableOfferTieBreak(left, right);
}

function compareRankedOffers(left, right) {
  const relevanceDelta = Number(right.relevance_score || 0) - Number(left.relevance_score || 0);
  if (Math.abs(relevanceDelta) > 0.000001) {
    return relevanceDelta;
  }
  return stableOfferTieBreak(left, right);
}

function stableOfferTieBreak(left, right) {
  const rightPrice = typeof right?.current_price === "number" ? right.current_price : Number.POSITIVE_INFINITY;
  const leftPrice = typeof left?.current_price === "number" ? left.current_price : Number.POSITIVE_INFINITY;
  if (leftPrice !== rightPrice) {
    return leftPrice - rightPrice;
  }
  const sourceDelta = String(left?.source || "").localeCompare(String(right?.source || ""), "ru");
  if (sourceDelta !== 0) {
    return sourceDelta;
  }
  const titleDelta = String(left?.title || "").localeCompare(String(right?.title || ""), "ru");
  if (titleDelta !== 0) {
    return titleDelta;
  }
  return String(left?.url || "").localeCompare(String(right?.url || ""), "ru");
}

async function suggestAlternativeSuggestions(env, normalized, offers, marketOverview) {
  const fallback = deriveAlternativeSuggestions(normalized, offers, marketOverview);
  if (!env?.GROQ_API_KEY || env.ENABLE_GROQ === "false" || !offers.length) {
    return fallback;
  }

  try {
    const shortlist = offers
      .filter((offer) => typeof offer.current_price === "number")
      .slice(0, 8)
      .map((offer) => ({
        title: offer.title,
        price: offer.current_price,
        source: offer.source,
        brand: offer.brand || null,
      }));

    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.GROQ_MODEL || "llama-3.1-8b-instant",
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Ты предлагаешь 3-4 более доступных и релевантных альтернатив товарам. Отвечай только JSON.",
          },
          {
            role: "user",
            content: JSON.stringify({
              query: normalized.canonical_query,
              expected_attributes: normalized.expected_attributes,
              offers: shortlist,
              average_price: marketOverview?.avg_price ?? null,
              return_format: {
                alternatives: [
                  { query: "iPhone 15", label: "Похожий вариант дешевле", why: "..." },
                ],
              },
            }),
          },
        ],
      }),
    });

    if (!response.ok) {
      return fallback;
    }
    const payload = await response.json();
    const parsed = safeJsonParse(payload?.choices?.[0]?.message?.content || "");
    const alternatives = Array.isArray(parsed?.alternatives) ? parsed.alternatives : [];
    const normalizedItems = alternatives
      .map((item) => ({
        query: normalizeText(item?.query || ""),
        label: normalizeText(item?.label || ""),
        why: normalizeText(item?.why || ""),
      }))
      .filter((item) => item.query);
    return normalizedItems.length ? normalizedItems.slice(0, 4) : fallback;
  } catch {
    return fallback;
  }
}

function deriveAlternativeSuggestions(normalized, offers, marketOverview) {
  const avgPrice = marketOverview?.median_price ?? marketOverview?.avg_price ?? null;
  const primaryBrand = String(normalized?.expected_attributes?.brand || "").trim().toLowerCase();
  const seen = new Set();
  return offers
    .filter((offer) => typeof offer.current_price === "number")
    .filter((offer) => avgPrice == null || offer.current_price < avgPrice)
    .filter((offer) => fuzzyPhraseScore(normalized.canonical_query, offer.title) >= 0.3)
    .sort((left, right) => {
      const leftBrand = String(left.brand || left.specs?.brand || "").trim().toLowerCase();
      const rightBrand = String(right.brand || right.specs?.brand || "").trim().toLowerCase();
      const leftPenalty = primaryBrand && leftBrand === primaryBrand ? 1 : 0;
      const rightPenalty = primaryBrand && rightBrand === primaryBrand ? 1 : 0;
      if (leftPenalty !== rightPenalty) return leftPenalty - rightPenalty;
      return left.current_price - right.current_price;
    })
    .map((offer) => ({
      query: offer.title,
      url: offer.url,
      source: offer.source,
      image_url: offer.image_url || null,
      brand: offer.brand || offer.specs?.brand || null,
      label: primaryBrand && String(offer.brand || offer.specs?.brand || "").trim().toLowerCase() !== primaryBrand
        ? "Другой бренд дешевле"
        : offer.market_hint === "Ниже рынка" ? "Похожий товар дешевле" : "Альтернативный вариант",
      why: `${SOURCE_LABELS[offer.source] || offer.source} • ${formatCompactPrice(offer.current_price)}`,
    }))
    .filter((item) => {
      const key = item.query.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, 4);
}

function mergeOffer(baseOffer, patchOffer) {
  return {
    ...baseOffer,
    title: chooseBetterOfferTitle(baseOffer.title, patchOffer.title),
    current_price: patchOffer.current_price ?? baseOffer.current_price,
    image_url: patchOffer.image_url || baseOffer.image_url,
    brand: patchOffer.brand || baseOffer.brand || null,
    in_stock: patchOffer.in_stock ?? baseOffer.in_stock ?? null,
    availability_text: patchOffer.availability_text || baseOffer.availability_text || null,
    delivery_text: patchOffer.delivery_text || baseOffer.delivery_text || null,
    specs: compactObject({
      ...(baseOffer.specs || {}),
      ...(patchOffer.specs || {}),
    }),
    snippet: chooseBetterOfferSnippet(baseOffer.snippet, patchOffer.snippet) || patchOffer.snippet || baseOffer.snippet || null,
  };
}

function cleanOfferSpecs(specs) {
  const entries = Object.entries(specs || {})
    .map(([key, value]) => [normalizeText(key).slice(0, 48), cleanOfferText(value, { allowEmpty: true }).slice(0, 120)])
    .filter(([key, value]) => {
      if (!key || !value) return false;
      if (NOISY_SPEC_KEYS.has(key.toLowerCase())) return false;
      if (/anisales/i.test(value)) return false;
      if (value.length < 2 || value.length > 120) return false;
      return true;
    });
  return compactObject(Object.fromEntries(entries.slice(0, 6)));
}

function cleanOfferText(value, options = {}) {
  const allowEmpty = options.allowEmpty ?? false;
  let text = String(value || "");
  if (!text) {
    return allowEmpty ? "" : "";
  }
  for (const pattern of NOISY_TEXT_PATTERNS) {
    text = text.replace(pattern, " ");
  }
  text = text
    .replace(/\b(?:keywords?|synonyms?|supplier(?:id)?|merchant|seller|source|brand|description|category)\b\s*:/giu, " ")
    .replace(/^(?:›\s*)?\d{6,}\s*/u, "")
    .replace(/\s*[|;]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/@marketfront|linkspeculation|перейти к содержанию|widgets":|collections":/i.test(text)) {
    text = "";
  }
  if (/[{}[\]]/.test(text) && (text.match(/[{}[\]]/g) || []).length >= 6) {
    text = "";
  }
  if (
    /(?:^|\s)(?:div|span|svg|path|img|button|section|article|class|style|itemprop|itemscope|data-testid|viewbox)\s*=/iu.test(text)
    || /(?:<|&lt;)\/?(?:div|span|svg|path|img|button|section|article|a)\b/iu.test(text)
    || /(div class=|span class=|data-testid=|style=|itemprop=|viewbox=)/iu.test(text)
  ) {
    text = "";
  }
  if (/^brand\s+\S+$/iu.test(text) || /^supplier\s+\S+$/iu.test(text)) {
    text = "";
  }
  return allowEmpty ? text : text.slice(0, 240);
}

function isGenericMarketplaceTitle(source, value) {
  const text = normalizeText(value).toLowerCase();
  if (!text) {
    return true;
  }
  if (source === "wildberries") {
    return /интернет[-\s]?магазин\s+wildberries|широкий ассортимент товаров|скидки каждый день|коллекции\s+женской,\s*мужской\s+и\s+детской\s+одежды|товары\s+для\s+дома\s+и\s+спорта/.test(text);
  }
  if (source === "ozon") {
    return /^ozon\b/.test(text)
      || /купить c доставкой на ozon по низкой цене$/.test(text)
      || /маркетплейс\s+[–-]\s+миллионы\s+товаров/.test(text);
  }
  if (source === "yandex_market") {
    return /товары и услуги на яндекс маркете|купить в интернет[-\s]?магазине яндекс|скидки и акции|подборки товаров|лучшие предложения|распродажа/i.test(text);
  }
  return false;
}

function extractSnippetTitleCandidate(source, snippet) {
  const text = normalizeText(snippet || "");
  if (!text) {
    return "";
  }
  const compact = text
    .replace(/^\**/u, "")
    .replace(/купить\s+в\s+интернет[-\s]?магазине.*$/iu, "")
    .replace(/по\s+выгодной\s+цене\s+на\s+яндекс.*$/iu, "")
    .replace(/покупайте\s+на\s+ozon.*$/iu, "")
    .replace(/\s+/g, " ")
    .trim();
  const firstSentence = normalizeText(compact.split(/[.!?]/)[0] || "");
  const titleCandidate = normalizeMarketplaceResultTitle(source, firstSentence, "");
  if (!titleCandidate || titleCandidate.length < 8 || isGenericMarketplaceTitle(source, titleCandidate)) {
    return "";
  }
  return titleCandidate.slice(0, 220);
}

function normalizeOfferImageUrl(source, offerUrl, imageUrl, context = {}) {
  const normalized = absoluteUrl(offerUrl || imageUrl || "", imageUrl || "") || String(imageUrl || "").trim();
  if (!normalized) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  if (/\.ico(?:$|\?)/i.test(normalized)) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  if (/abt-challenge|warn\.png|placeholder|favicons?\.search\.brave\.com|favicon/i.test(normalized)) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  if (/imgs\.search\.brave\.com/i.test(normalized) && /\/rs:fit:(?:32|48|64):(?:32|48|64):/i.test(normalized)) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  if (source === "yandex_market" && /yastatic\.net\/s3\/home-static|anomaly-modal|captcha|promo|banner|collection|landing|cms|logo|offer-collections?|showcase|marketcms|header|sale|discount|cashback|special|action/i.test(normalized)) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  if (source === "ozon") {
    const ozonHost = hostOf(normalized);
    const ozonHostIsCdn = /(?:^|\.)(?:ir\.ozone\.ru|cdn\d*\.ozone\.ru|ozonusercontent\.com)$/i.test(ozonHost);
    const ozonRejectPattern = ozonHostIsCdn
      ? /\/(?:placeholder|stub|banner|promo|logo|sprite|favicon)\b/i
      : /placeholder|stub|banner|promo|logo|sprite|favicon/i;
    if (ozonRejectPattern.test(normalized)) {
      return deriveMarketplaceImageUrl(source, offerUrl);
    }
  }
  if (source === "wildberries" && /wb-og-win\.jpg/i.test(normalized)) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  const titleText = normalizeText(context?.title || "");
  const snippetText = normalizeText(context?.snippet || "");
  if (
    source === "yandex_market"
    && /(?:акции|скидки|распродажа|подборка|коллекция|спецпредложение|кешбэк|выгода\s+дня|товар\s+дня)/i.test(`${titleText} ${snippetText}`)
  ) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  const host = hostOf(normalized);
  const path = pathnameOf(normalized);
  const looksLikePage = MARKETPLACE_DOMAINS.some((domain) => host.includes(domain))
    && !/\.(?:jpg|jpeg|png|webp|gif|avif|svg)(?:$|\?)/i.test(path)
    && !/(?:image|img|pic|photo|thumb|avatar)/i.test(path);
  if (looksLikePage) {
    return deriveMarketplaceImageUrl(source, offerUrl);
  }
  return normalized;
}

function repairMixedScriptText(value) {
  const text = normalizeText(value || "");
  if (!text) {
    return "";
  }
  const cyrillicCount = (text.match(/[А-Яа-яЁё]/g) || []).length;
  const latinCount = (text.match(/[A-Za-z]/g) || []).length;
  if (!cyrillicCount || latinCount < 2 || latinCount > cyrillicCount) {
    return text;
  }
  const lookalikes = {
    A: "А",
    a: "а",
    B: "В",
    C: "С",
    c: "с",
    E: "Е",
    e: "е",
    H: "Н",
    K: "К",
    k: "к",
    M: "М",
    O: "О",
    o: "о",
    P: "Р",
    p: "р",
    T: "Т",
    X: "Х",
    x: "х",
    Y: "У",
    y: "у",
  };
  return text
    .split(/(\s+)/u)
    .map((chunk) => {
      if (!/[А-Яа-яЁё]/u.test(chunk) || !/[A-Za-z]/u.test(chunk)) {
        return chunk;
      }
      if (/[A-Za-z]{3,}/u.test(chunk)) {
        return chunk;
      }
      return chunk.replace(/[ABCEHKMOPTXYabcekmopxy]/g, (char) => lookalikes[char] || char);
    })
    .join("");
}

function normalizeCatalogLexicon(value) {
  let text = normalizeText(value || "");
  if (!text) {
    return "";
  }
  text = text.replace(/(^|\s)s(?=\s)/giu, "$1с");
  const replacements = [
    [/\bsmartfon\b/giu, "Смартфон"],
    [/\bnoutbuk\b/giu, "Ноутбук"],
    [/\bplanshet\b/giu, "Планшет"],
    [/\bnaushniki\b/giu, "Наушники"],
    [/\btelefon\b/giu, "Телефон"],
    [/\bchekhol\b/giu, "Чехол"],
    [/\bdetskiy\b/giu, "детский"],
    [/\bdetskaya\b/giu, "детская"],
    [/\bdetskie\b/giu, "детские"],
    [/\braduzhnyy\b/giu, "радужный"],
    [/\bzontik\b/giu, "зонтик"],
    [/\bzont\b/giu, "зонт"],
    [/\btsvetok\b/giu, "цветок"],
    [/\bdevushka\b/giu, "девушка"],
    [/\bdevushke\b/giu, "девушке"],
    [/\bdvoikh\b/giu, "двоих"],
    [/\bdevochki\b/giu, "девочки"],
    [/\bdevushki\b/giu, "девушки"],
    [/\bzhenskiy\b/giu, "женский"],
    [/\bzhenskaya\b/giu, "женская"],
    [/\bzhenskie\b/giu, "женские"],
    [/\bmuzhskoy\b/giu, "мужской"],
    [/\bmuzhskaya\b/giu, "мужская"],
    [/\bmuzhskie\b/giu, "мужские"],
    [/\bchernyy\b/giu, "черный"],
    [/\bseryy\b/giu, "серый"],
    [/\bprozrachnyy\b/giu, "прозрачный"],
    [/\bpoluavtomat\b/giu, "полуавтомат"],
    [/\bavtomat\b/giu, "автомат"],
    [/\bpolnyy\b/giu, "полный"],
    [/\bantiveter\b/giu, "антиветер"],
    [/\bparashyutom\b/giu, "парашютом"],
    [/\bslozheniya\b/giu, "сложения"],
    [/\bslozheniye\b/giu, "сложение"],
    [/\bobratnoye\b/giu, "обратное"],
    [/\bkupol\b/giu, "купол"],
    [/\bbolshoy\b/giu, "большой"],
    [/\bbolshim\b/giu, "большим"],
    [/\bklassicheskiy\b/giu, "классический"],
    [/\bklassicheskaya\b/giu, "классическая"],
    [/\bspits\b/giu, "спиц"],
    [/\busilennyy\b/giu, "усиленный"],
    [/\blegkiy\b/giu, "легкий"],
    [/\bmalenkiy\b/giu, "маленький"],
    [/\bsamyy\b/giu, "самый"],
    [/\bshlyapa\b/giu, "шляпа"],
    [/\bsolnechnaya\b/giu, "солнечная"],
    [/\bzashchita\b/giu, "защита"],
    [/\bdlya\b/giu, "для"],
    [/\bi\b/giu, "и"],
    [/\brybalki\b/giu, "рыбалки"],
    [/\bigrushka\b/giu, "игрушка"],
    [/\bigra\b/giu, "игра"],
    [/\bparashyut\b/giu, "парашют"],
    [/\bkubik\b/giu, "кубик"],
    [/\brubika\b/giu, "рубика"],
    [/\brubik\b/giu, "Рубик"],
    [/\bgolovolomka\b/giu, "головоломка"],
    [/\bapple\b/giu, "Apple"],
    [/\biphone\b/giu, "iPhone"],
    [/\bmacbook\b/giu, "MacBook"],
    [/\bairpods\b/giu, "AirPods"],
    [/\bsamsung\b/giu, "Samsung"],
    [/\bgb\b/giu, "GB"],
    [/\btb\b/giu, "TB"],
    [/\bsim\b/giu, "SIM"],
    [/\besim\b/giu, "eSIM"],
    [/\bchernyy\b/giu, "чёрный"],
    [/\bbelyy\b/giu, "белый"],
    [/\bgoluboy\b/giu, "голубой"],
    [/\bzelenyy\b/giu, "зелёный"],
    [/\bsiniy\b/giu, "синий"],
    [/\bkrasnyy\b/giu, "красный"],
    [/\bgreen\b/giu, "зелёный"],
    [/\bblue\b/giu, "синий"],
    [/\bblack\b/giu, "чёрный"],
    [/\bwhite\b/giu, "белый"],
    // ====== Оргтехника ======
    [/\btermoprinter\b/giu, "термопринтер"],
    [/\btermoetiketok\b/giu, "термоэтикеток"],
    [/\betiketok\b/giu, "этикеток"],
    [/\betiketki\b/giu, "этикетки"],
    [/\betiketka\b/giu, "этикетка"],
    [/\bprinter\b/giu, "принтер"],
    [/\bskaner\b/giu, "сканер"],
    [/\bkartridzh\b/giu, "картридж"],
    [/\btoner\b/giu, "тонер"],
    [/\bkopir\b/giu, "копир"],
    [/\bstepler\b/giu, "степлер"],
    [/\bskrepki\b/giu, "скрепки"],
    [/\bdyuymovyy\b/giu, "дюймовый"],
    [/\bdisplay\b/giu, "дисплей"],
    [/\bdisplei\b/giu, "дисплей"],
    [/\bdisplei?\b/giu, "дисплей"],
    [/\busb\b/giu, "USB"],
    [/\blan\b/giu, "LAN"],
    [/\bxprinter\b/giu, "Xprinter"],
    // ====== Шины ======
    [/\bshina\b/giu, "шина"],
    [/\bshiny\b/giu, "шины"],
    [/\bpokryshka\b/giu, "покрышка"],
    [/\bpokryshki\b/giu, "покрышки"],
    [/\bletnyaya\b/giu, "летняя"],
    [/\bletniye\b/giu, "летние"],
    [/\bzimnyaya\b/giu, "зимняя"],
    [/\bzimniye\b/giu, "зимние"],
    [/\bshipovannaya\b/giu, "шипованная"],
    [/\bneshipovannaya\b/giu, "нешипованная"],
    [/\blipuchka\b/giu, "липучка"],
    [/\bnordman\b/giu, "Nordman"],
    [/\bikon\b/giu, "Ikon"],
    [/\btyres\b/giu, "Tyres"],
    [/\bformula\b/giu, "Formula"],
    [/\bdisk\b/giu, "диск"],
    [/\bdiski\b/giu, "диски"],
    [/\bkoleso\b/giu, "колесо"],
    [/\bkolesa\b/giu, "колёса"],
    // ====== Одежда ======
    [/\bfutbolka\b/giu, "футболка"],
    [/\bmayka\b/giu, "майка"],
    [/\bkurtka\b/giu, "куртка"],
    [/\bdzhinsy\b/giu, "джинсы"],
    [/\bkrossovki\b/giu, "кроссовки"],
    [/\bbotinki\b/giu, "ботинки"],
    [/\btufli\b/giu, "туфли"],
    [/\bplate\b/giu, "платье"],
    [/\bplatye\b/giu, "платье"],
    [/\byubka\b/giu, "юбка"],
    [/\brubashka\b/giu, "рубашка"],
    [/\bsviter\b/giu, "свитер"],
    [/\bkhudi\b/giu, "худи"],
    [/\btolstovka\b/giu, "толстовка"],
    [/\bpukhovik\b/giu, "пуховик"],
    [/\bsportivnyy\b/giu, "спортивный"],
    [/\bsportivnaya\b/giu, "спортивная"],
    [/\brazmer\b/giu, "размер"],
    // ====== Цвета (часто встречаются в Ozon/Yandex транслите) ======
    [/\btemnaya\b/giu, "тёмная"],
    [/\btemnyy\b/giu, "тёмный"],
    [/\bnoch\b/giu, "ночь"],
    [/\brozovyy\b/giu, "розовый"],
    [/\brozovaya\b/giu, "розовая"],
    [/\bzheltyy\b/giu, "жёлтый"],
    [/\bzheltaya\b/giu, "жёлтая"],
    [/\bzelyonyy\b/giu, "зелёный"],
    [/\bzelyenyy\b/giu, "зелёный"],
    [/\bchyornyy\b/giu, "чёрный"],
    [/\bchyornaya\b/giu, "чёрная"],
    [/\bfioletovyy\b/giu, "фиолетовый"],
    [/\boranzhevyy\b/giu, "оранжевый"],
    // ====== Общие технические ======
    [/\bbionic\b/giu, "Bionic"],
    [/\bnovyy\b/giu, "новый"],
    [/\bnaklayek\b/giu, "наклеек"],
    [/\bnakleyek\b/giu, "наклеек"],
    [/\bne aktivirovan\b/giu, "не активирован"],
    [/\bpodderzhivaetsya\b/giu, "поддерживается"],
    [/\bfacetime rabotaet\b/giu, "FaceTime работает"],
    [/\bvosstanovlennyy\b/giu, "восстановленный"],
    [/\bvosstanovlennaya\b/giu, "восстановленная"],
    [/\bvitrinnyy obrazets\b/giu, "витринный образец"],
    [/\bamerikanskaya versiya\b/giu, "американская версия"],
    [/\bevropeyskaya versiya\b/giu, "европейская версия"],
    [/\bdoroga\b/giu, "дорога"],
    [/\bzaryadnoye ustroystvo\b/giu, "зарядное устройство"],
    [/\bzaryadka\b/giu, "зарядка"],
    [/\bdlya\b/giu, "для"],
    [/\beu\b/giu, "EU"],
    [/\bcn\b/giu, "CN"],
    [/\bhk\b/giu, "HK"],
    [/\bru\b/giu, "RU"],
  ];
  for (const [pattern, replacement] of replacements) {
    text = text.replace(pattern, replacement);
  }
  if (/^[a-zа-яё]/iu.test(text)) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
  }
  return text;
}

function hasSuspiciousMixedScript(value) {
  const text = normalizeText(value || "");
  if (!/[А-Яа-яЁё]/u.test(text) || !/[A-Za-z]/u.test(text)) {
    return false;
  }
  const tokens = tokenize(text.toLowerCase());
  return tokens.some((token) => {
    if (!/[a-z]/u.test(token)) {
      return false;
    }
    if (KNOWN_LATIN_BRANDS.has(token)) {
      return false;
    }
    if (/^(?:gb|tb|usb|sim|esim|oled|led|m\d|3g|4g|5g|wifi|nfc)$/iu.test(token)) {
      return false;
    }
    return token.length >= 2;
  });
}

function deriveMarketplaceImageUrl(source, offerUrl) {
  if (source === "wildberries") {
    const match = String(offerUrl || "").match(/\/catalog\/(\d+)/i);
    if (!match?.[1]) {
      return null;
    }
    return `https://img.wbstatic.net/img/?size=big&product_id=${match[1]}`;
  }
  const raw = String(offerUrl || "");
  if (!raw.startsWith("http")) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return null;
    }
    if (source === "ozon") {
      // Только продуктовые URL с цифровым ID — иначе og:image приведёт на 404/категорию.
      if (!/\/product\/[a-z0-9а-яё-]+-\d{6,}\/|\/context\/detail\/id\/\d{6,}/iu.test(parsed.pathname)) {
        return null;
      }
    } else if (source === "yandex_market") {
      // /product--{slug}/{productId} или /card/{slug}/{id}
      if (!/\/(?:product--[^/]+\/\d{4,}|product\/\d{4,}|card\/[^/]+\/\d{4,}|p\/\d{4,})\b/iu.test(parsed.pathname)) {
        return null;
      }
    } else if (source === "runet") {
      if (!looksLikeRunetProductPath(parsed.pathname)) {
        return null;
      }
      if (isBlockedRunetProductUrl(parsed.toString())) {
        return null;
      }
    } else {
      return null;
    }
    return `/api/v1/image?mode=og&url=${encodeURIComponent(parsed.toString())}`;
  } catch {
    return null;
  }
}

function chooseOfferSnippet(...candidates) {
  for (const candidate of candidates) {
    const cleaned = cleanOfferText(candidate, { allowEmpty: true });
    if (cleaned) {
      return cleaned.slice(0, 240);
    }
  }
  return null;
}

function extractKnownBrand(value) {
  const tokens = tokenize(String(value || "").toLowerCase());
  for (const token of tokens) {
    if (KNOWN_LATIN_BRANDS.has(token)) {
      return token.toUpperCase() === "HP" ? "HP" : token.charAt(0).toUpperCase() + token.slice(1);
    }
  }
  return null;
}

function extractAvailabilityFlag(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return null;
  if (/(нет в наличии|out of stock|outofstock|sold out|soldout|товар закончился|закончился|нет в продаже|товар недоступен|недоступен для заказа|временно (?:отсутствует|нет)|снят[ао]?\s+с\s+(?:продажи|производства)|архив|архивный товар|распродан[оы]?|раскуплен|только под\s+заказ|по\s+предзаказу|предзаказ|preorder|pre-order|ожидается поступление|скоро в продаже|нет в магазинах|нет на складе|доставка от \d+\s+(?:дней|недел|месяц)|доставка\s+в\s+[а-яё\s-]{3,30}\s+недоступна|в\s+ваш\s+регион\s+не\s+достав|товар\s+не\s+достав|товар\s+недоступен\s+в\s+ваш|deliverynotavailable|"deliveryschema"\s*:\s*\{"type"\s*:\s*"notavailable")/i.test(text)) {
    return false;
  }
  if (/(в наличии|in stock|instock|availableinstore|limitedavailability|есть в наличии|доступен(?:\s+к\s+заказу)?|можно купить|покупайте|закажите сейчас|добавить в корзину|в корзин[уе]|остал(?:ся|ось|ись)|забрать сегодня|сегодня в магазине|готов к отправке|на складе|самовывоз сегодня|завтра в магазине)/i.test(text)) {
    return true;
  }
  return null;
}

function parseReasonablePriceCandidate(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 10 && value <= 10_000_000) {
    return value;
  }
  const parsed = parseRubPrice(String(value || "")) ?? parsePrice(String(value || ""));
  return parsed != null && parsed >= 10 && parsed <= 10_000_000 ? parsed : null;
}

function payloadPriceKeyScore(key) {
  const normalized = String(key || "").toLowerCase();
  let score = 0;
  if (/finalprice|final_price|currentprice|current_price|discount\.currentprice|price\.current|price\.final|price\.discounted|price\.amount|pricevalue|offerprice|offer_price|saleprice|sale_price|cardprice|card_price|pricewithvat|price_with_vat/.test(normalized)) {
    score += 120;
  }
  if (/celltrackinginfo\.(?:finalprice|currentprice|cardprice)/.test(normalized)) {
    score += 30;
  }
  if (/^price$|price\.value$|price\.price$|prices\.(?:value|currentprice|finalprice|saleprice|cardprice|min|avg)$/.test(normalized)) {
    score += 60;
  }
  if (/marketingprice|marketing_price|originalprice|original_price|oldprice|old_price|crossedprice|previousprice|baseprice/.test(normalized)) {
    score -= 80;
  }
  if (/min|avg|max/.test(normalized)) {
    score -= 12;
  }
  if (/price|amount|cost|sale|discount|value/.test(normalized)) {
    score += 14;
  }
  return score;
}

function extractAvailabilityText(value) {
  const text = normalizeText(value || "");
  if (!text) return null;
  if (/\b(?:instock|availableinstore|limitedavailability)\b/i.test(text)) {
    return "В наличии";
  }
  const match = text.match(/(в наличии|нет в наличии|товар закончился|есть в наличии|доступен[^,.!?]{0,40}|остал(?:ся|ось|ись)[^,.!?]{0,30}|страница не найдена|такой страницы не существует|предзаказ|ожидается поступление)/i);
  return match ? normalizeText(match[1]) : null;
}

function extractDeliveryText(value) {
  const text = normalizeText(value || "");
  if (!text) return null;
  const match = text.match(/(доставк[^,.!?]{0,60}|получите[^,.!?]{0,60}|привез[её]м[^,.!?]{0,40}|самовывоз[^,.!?]{0,40})/i);
  return match ? normalizeText(match[1]) : null;
}

function formatCompactPrice(value) {
  if (typeof value !== "number") {
    return "цена не найдена";
  }
  return `${value.toLocaleString("ru-RU")} ₽`;
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/giu, " ")
    .replace(/<style[\s\S]*?<\/style>/giu, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeText(value) {
  return decodeHtmlLikeText(String(value || "")).replace(/\s+/g, " ").trim();
}

function slugifyTitle(value) {
  return normalizeText(value || "")
    .toLowerCase()
    .replace(/["'`]+/g, "")
    .replace(/[^a-zа-яё0-9]+/giu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 120);
}

function absoluteUrl(baseUrl, href) {
  if (!href) return "";
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return "";
  }
}

function unwrapDuckDuckGoUrl(href) {
  if (!href) return "";
  if (href.startsWith("/")) {
    href = `https://duckduckgo.com${href}`;
  }
  if (href.startsWith("//")) {
    href = `https:${href}`;
  }
  try {
    const url = new URL(href);
    if (!url.hostname.includes("duckduckgo.com")) {
      return href;
    }
    return decodeURIComponent(url.searchParams.get("uddg") || href);
  } catch {
    return href;
  }
}

function isRunetHost(host) {
  const lowered = String(host || "").toLowerCase();
  if (!lowered) return false;
  const blocked = [
    "aliexpress.ru",
    "aliexpress.com",
    "avito.ru",
    "youtube.com",
    "vk.com",
    "dzen.ru",
    "habr.com",
    "habr.ru",
    "pikabu.ru",
    "rutube.ru",
    "yandex.ru/q/",
    "wikipedia.org",
  ];
  if (blocked.some((domain) => lowered.includes(domain))) {
    return false;
  }
  if (lowered.endsWith(".ru") || lowered.endsWith(".рф") || lowered.endsWith(".su")) {
    return true;
  }
  return [
    "nix.ru",
    "citilink.ru",
    "dns-shop.ru",
    "printermo.ru",
    "komus.ru",
    "onlinetrade.ru",
    "re-store.ru",
    "xcom-shop.ru",
  ].some((domain) => lowered.includes(domain));
}

function normalizeCommercialHost(host) {
  return String(host || "").toLowerCase().replace(/^www\./iu, "");
}

function commercialHostFamily(host) {
  const normalized = normalizeCommercialHost(host);
  const parts = normalized.split(".").filter(Boolean);
  if (parts.length <= 2) {
    return normalized;
  }
  return parts.slice(-2).join(".");
}

function belongsToSameCommercialSite(baseHost, candidateHost) {
  const left = commercialHostFamily(baseHost);
  const right = commercialHostFamily(candidateHost);
  return Boolean(left && right && left === right);
}

function isBlockedRunetProductUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    const path = parsed.pathname.toLowerCase();
    const search = parsed.search.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    if (
      MARKETPLACE_DOMAINS.some((domain) => host.includes(domain))
      || /(?:search|catalogsearch|searchresults?|query|find|lookup)/iu.test(path)
      || /\/category\//iu.test(path)
      || /\b(?:q|query|text|search|s|find|term|keyword|catalogsearch|catalogsearchresult|srch)=/iu.test(search)
    ) {
      return true;
    }
    if (!path || path === "/" || path === "/index.html" || path === "/index.php") {
      return true;
    }
    const productHint = looksLikeRunetProductPath(path);
    if (productHint) {
      return false;
    }
    const shallowSegments = path.split("/").filter(Boolean);
    const singleSegmentSlug = shallowSegments.length === 1
      && /^[a-zа-я0-9][a-zа-я0-9_-]{10,}$/iu.test(shallowSegments[0] || "")
      && /[-_]/u.test(shallowSegments[0] || "");
    if (singleSegmentSlug) {
      return false;
    }
    if (shallowSegments.length <= 1) {
      return true;
    }
    return /\/(?:search|catalogsearch|catalog\/recipe|catalog\/?$|brands?\/?$|brand\/?$|category\/?$|categories\/?$|compare\/?$|cart\/?$|basket\/?$|help\/?$|support\/?$|blog\/?$|news\/?$|article\/?$|reviews?\/?$|questions?\/?$|collection\/?$|sale\/?$|discount\/?$|promo\/?$|actions?\/?$|tags?\/?$|filter\/?$|results?\/?$|listing\/?$)/iu.test(path)
      || /\/(?:catalog|catalogue|products?|goods)\/(?:search|category|catalog|collections?|brands?|filter|results?)\b/iu.test(path)
      || /\b(?:page|sort|q|query|text|search|filter|find|term|keyword)=/iu.test(search);
  } catch {
    return true;
  }
}

function looksLikeRunetProductPath(path) {
  const value = String(path || "").toLowerCase();
  if (/\/(?:product|products|goods|item|items|offer|tovar|tovary|shop|sku|catalog\/\d{3,}|catalog\/product|catalog-product|p\/[a-z0-9_-]{3,}|model|product-page|product-list-page|product-card)\b|\.html?$/iu.test(value)) {
    return true;
  }
  if (/[a-zа-я0-9]+-\d{4,}\/?(?:$|\?)/iu.test(value)) {
    return true;
  }
  // /dlnk/ или подобные wrap-пути на конкретные товары
  if (/\b\d{5,}\b/u.test(value) && /\/[a-zа-я0-9-]+\//iu.test(value)) {
    return true;
  }
  return false;
}

function unwrapYahooUrl(href) {
  if (!href) return "";
  if (href.startsWith("//")) {
    return `https:${href}`;
  }
  try {
    const url = new URL(href);
    if (!url.hostname.includes("search.yahoo.com") && !url.hostname.includes("r.search.yahoo.com")) {
      return href;
    }
    const match = url.pathname.match(/\/RU=([^/]+)(?:\/RK=|$)/);
    return match ? decodeURIComponent(match[1]) : href;
  } catch {
    return href;
  }
}

function unwrapMailRuUrl(href) {
  if (!href) return "";
  if (href.startsWith("//")) {
    return `https:${href}`;
  }
  try {
    const url = new URL(href);
    if (!url.hostname.includes("go.mail.ru")) {
      return href;
    }
    return decodeURIComponent(url.searchParams.get("q") || url.searchParams.get("url") || href);
  } catch {
    return href;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function pathnameOf(url) {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return "";
  }
}

function isLowSignal(text) {
  const lowered = String(text || "").toLowerCase();
  return LOW_SIGNAL_MARKERS.some((marker) => lowered.includes(marker));
}

function looksBlockedHtml(text) {
  const lowered = String(text || "").toLowerCase();
  if (!lowered) {
    return false;
  }
  const strongMarkers = BLOCKED_PAGE_MARKERS.filter((marker) => !["captcha", "showcaptcha"].includes(marker));
  if (strongMarkers.some((marker) => lowered.includes(marker))) {
    return true;
  }
  return /(?:captcha|showcaptcha)[\s\S]{0,160}(?:robot|verify|blocked|traffic|доступ ограничен|подтвердите)/iu.test(lowered)
    || /(?:robot verification|anomaly-modal__title|confirm this search was made by a human)/iu.test(lowered);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function secondsSince(startedAt) {
  return Number(((Date.now() - startedAt) / 1000).toFixed(3));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniqueStrings(values) {
  return [...new Set(values.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))];
}

function queryVariants(normalized) {
  const brand = normalized?.expected_attributes?.brand || "";
  const line = normalized?.expected_attributes?.line || "";
  const model = normalized?.expected_attributes?.model || "";
  const memory = normalized?.expected_attributes?.memory || "";
  const storage = normalized?.expected_attributes?.storage || "";
  const color = normalized?.expected_attributes?.color || "";
  const structuredVariants = [
    [brand, line, model, memory, storage, color].filter(Boolean).join(" "),
    [brand, line, model, storage, color].filter(Boolean).join(" "),
    [brand, line, model, storage].filter(Boolean).join(" "),
    [brand, model, storage].filter(Boolean).join(" "),
    [line, model, storage].filter(Boolean).join(" "),
    [brand, line, model].filter(Boolean).join(" "),
    [line, model].filter(Boolean).join(" "),
    [model, storage].filter(Boolean).join(" "),
  ];

  return uniqueStrings([
    normalized.canonical_query,
    normalized.display_query,
    normalized.corrected_query,
    ...structuredVariants,
    ...deriveIntentQueryVariants(normalized),
    ...deriveCategoryQueryAliases(normalized),
    ...(normalized.query_variants || []),
    ...((normalized.synonyms || []).slice(0, 8)),
  ]);
}

function deriveIntentQueryVariants(normalized) {
  const brand = normalizeText(normalized?.expected_attributes?.brand || "");
  const line = normalizeText(normalized?.expected_attributes?.line || "");
  const model = normalizeText(normalized?.expected_attributes?.model || "");
  const memory = normalizeText(normalized?.expected_attributes?.memory || "");
  const storage = normalizeText(normalized?.expected_attributes?.storage || "");
  const base = [brand, line, model, memory, storage].filter(Boolean).join(" ");
  const canonical = normalizeText(normalized?.canonical_query || "");
  const haystack = `${base} ${canonical}`.toLowerCase();
  const variants = [];

  if (/macbook|ноутбук/u.test(haystack)) {
    variants.push(
      ["ноутбук", brand, line, model, memory, storage].filter(Boolean).join(" "),
      [brand, line, model, "ноутбук"].filter(Boolean).join(" "),
    );
  }
  if (/iphone|айфон|samsung|xiaomi|смартфон|телефон/u.test(haystack)) {
    variants.push(
      ["смартфон", brand, line, model, memory, storage].filter(Boolean).join(" "),
      [brand, line, model, "смартфон"].filter(Boolean).join(" "),
    );
  }
  if (/наушник|headphone/u.test(haystack)) {
    variants.push(
      ["наушники", brand, line, model].filter(Boolean).join(" "),
    );
  }

  return uniqueStrings(variants);
}

function looksBroadCatalogQuery(normalized) {
  const structuredSignals = [
    normalized?.expected_attributes?.brand,
    normalized?.expected_attributes?.line,
    normalized?.expected_attributes?.model,
    normalized?.expected_attributes?.memory,
    normalized?.expected_attributes?.storage,
  ].filter(Boolean).length;
  if (structuredSignals >= 2) {
    return false;
  }
  const tokens = buildRelevantTextTokens([
    normalized?.canonical_query || "",
    normalized?.display_query || "",
    normalized?.corrected_query || "",
  ].join(" "));
  return tokens.length > 0 && tokens.length <= 4;
}

function deriveCategoryQueryAliases(normalized) {
  const haystack = [
    normalized?.canonical_query || "",
    normalized?.display_query || "",
    normalized?.corrected_query || "",
  ].join(" ").toLowerCase();
  const aliases = [];

  if (/(?:зонт(?:ик)?\w*|umbrella|parasol)/iu.test(haystack)) {
    aliases.push("зонт", "зонтик", "складной зонт");
  }
  if (/(?:нож(?:и|ей|а|у|ом)?|knife|knives)/iu.test(haystack)) {
    aliases.push("кухонные ножи", "нож кухонный", "набор ножей");
  }
  if (/(?:футболк\w*|\bt-?shirt\b|\btee\b)/iu.test(haystack)) {
    aliases.push("футболка", "t-shirt");
  }
  if (/(?:смартфон|телефон|iphone|айфон|android)/iu.test(haystack) && !/(?:apple|iphone|samsung|xiaomi|redmi)/iu.test(haystack)) {
    aliases.push("смартфон");
  }
  if (/(?:ноутбук|laptop|notebook|macbook)/iu.test(haystack) && !/(?:apple|macbook|asus|lenovo|acer|hp|dell)/iu.test(haystack)) {
    aliases.push("ноутбук");
  }

  return uniqueStrings(aliases);
}

function buildMarketplaceDiscoveryQueries(source, query, normalized) {
  const trimmedQuery = normalizeText(query || "");
  if (!trimmedQuery) {
    return [];
  }

  const commercialPrefixes = deriveCommercialPrefixes(normalized);
  const structuredQuery = normalizeText([
    normalized?.expected_attributes?.brand || "",
    normalized?.expected_attributes?.line || "",
    normalized?.expected_attributes?.model || "",
    normalized?.expected_attributes?.storage || "",
    normalized?.expected_attributes?.memory || "",
  ].filter(Boolean).join(" "));
  const variants = [];
  const quoted = `"${trimmedQuery}"`;
  const structuredQuoted = structuredQuery ? `"${structuredQuery}"` : "";
  const commercialTail = ["цена", "купить", "в наличии"];

  if (source === "ozon") {
    variants.push(
      `site:ozon.ru/product ${quoted}`,
      `site:ozon.ru/product ${trimmedQuery}`,
      `site:ozon.ru/context/detail ${quoted}`,
      `site:ozon.ru/context/detail ${trimmedQuery}`,
      `site:ozon.ru/product "${normalized?.canonical_query || trimmedQuery}"`,
      `site:ozon.ru/product ${normalized?.canonical_query || trimmedQuery}`,
      `site:ozon.ru "${trimmedQuery}"`,
      `site:ozon.ru ${trimmedQuery}`,
      `site:ozon.ru/product ${trimmedQuery} цена`,
      `site:ozon.ru/product ${trimmedQuery} купить`,
      `site:ozon.ru/product ${trimmedQuery} в наличии`,
      `${trimmedQuery} ozon`,
      `${trimmedQuery} купить ozon`,
      `${trimmedQuery} ozon цена`,
      `site:ozon.ru/search ${trimmedQuery}`,
      `site:ozon.ru/category ${trimmedQuery}`,
      `site:ozon.ru/product ${trimmedQuery} ozon`,
    );
    if (structuredQuoted) {
      variants.push(
        `site:ozon.ru/product ${structuredQuoted}`,
        `site:ozon.ru/context/detail ${structuredQuoted}`,
        `${structuredQuery} ozon`,
        `${structuredQuery} купить ozon`,
      );
    }
  } else if (source === "yandex_market") {
    variants.push(
      `site:m.market.yandex.ru/product-- ${quoted}`,
      `site:market.yandex.ru/product-- ${quoted}`,
      `site:market.yandex.ru/card ${quoted}`,
      `site:market.yandex.ru/p ${quoted}`,
      `site:m.market.yandex.ru/product-- ${trimmedQuery}`,
      `site:market.yandex.ru/product-- ${trimmedQuery}`,
      `site:market.yandex.ru/card ${trimmedQuery}`,
      `site:market.yandex.ru/p ${trimmedQuery}`,
      `site:market.yandex.ru/card "${normalized?.canonical_query || trimmedQuery}"`,
      `site:market.yandex.ru/product-- "${normalized?.canonical_query || trimmedQuery}"`,
      `site:market.yandex.ru ${trimmedQuery}`,
      `site:market.yandex.ru/card ${trimmedQuery} цена`,
      `site:market.yandex.ru/card ${trimmedQuery} купить`,
      `site:market.yandex.ru/search ${trimmedQuery}`,
      `site:yandex.market/card ${quoted}`,
      `site:yandex.market ${quoted}`,
    );
    if (structuredQuoted) {
      variants.push(
        `site:market.yandex.ru/card ${structuredQuoted}`,
        `site:market.yandex.ru/product-- ${structuredQuoted}`,
      );
    }
  }

  for (const prefix of commercialPrefixes) {
    if (source === "ozon") {
      variants.push(`${prefix} ${trimmedQuery} ozon`);
      variants.push(`${prefix} ${trimmedQuery} купить ozon`);
      variants.push(`site:ozon.ru/product ${prefix} ${trimmedQuery}`);
      variants.push(`site:ozon.ru/product "${prefix} ${trimmedQuery}"`);
    } else if (source === "yandex_market") {
      variants.push(`site:market.yandex.ru/card ${prefix} ${trimmedQuery}`);
      variants.push(`site:market.yandex.ru/card "${prefix} ${trimmedQuery}"`);
    }
  }

  for (const suffix of commercialTail) {
    if (source === "ozon") {
      variants.push(`site:ozon.ru/product ${trimmedQuery} ${suffix}`);
    } else if (source === "yandex_market") {
      variants.push(`site:market.yandex.ru/card ${trimmedQuery} ${suffix}`);
    }
  }

  return uniqueStrings(variants);
}

function deriveCommercialPrefixes(normalized) {
  const haystack = [
    normalized?.expected_attributes?.line || "",
    normalized?.expected_attributes?.brand || "",
    normalized?.canonical_query || "",
  ].join(" ").toLowerCase();

  if (/macbook|ноутбук/u.test(haystack)) {
    return ["ноутбук"];
  }
  if (/iphone|айфон|samsung|xiaomi|смартфон|телефон/u.test(haystack)) {
    return ["смартфон", "телефон"];
  }
  if (/планшет|ipad/u.test(haystack)) {
    return ["планшет"];
  }
  if (/(?:зонт(?:ик)?|umbrella|parasol)/iu.test(haystack)) {
    return ["зонт", "зонтик"];
  }
  if (/(?:нож(?:и|ей|а|у|ом)?|knife|knives)/iu.test(haystack)) {
    return ["нож", "кухонные ножи"];
  }
  if (/(?:футболк\w*|\bt-?shirt\b|\btee\b)/iu.test(haystack)) {
    return ["футболка"];
  }
  if (/монитор/u.test(haystack)) {
    return ["монитор"];
  }
  if (/клавиатур/u.test(haystack)) {
    return ["клавиатура"];
  }
  return [];
}

function dedupeSearchResults(results) {
  const unique = new Map();
  for (const result of results) {
    if (!result?.href) continue;
    const key = `${result.href}|${String(result.title || "").toLowerCase()}`;
    if (!unique.has(key)) {
      unique.set(key, result);
    }
  }
  return [...unique.values()];
}

function compactObject(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item != null && item !== ""));
}

function safeJsonParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSources(sources) {
  if (typeof sources === "string" && sources.trim()) {
    return SOURCE_ORDER.filter((source) => source === sources.trim());
  }
  if (!Array.isArray(sources) || !sources.length) {
    return DEFAULT_SOURCE_ORDER;
  }
  return SOURCE_ORDER.filter((source) => sources.includes(source));
}

function isRelevantRunetResult(result, normalized) {
  const host = hostOf(result.href);
  const blocked = [
    "answers.microsoft.com",
    "support.microsoft.com",
    "microsoft.com",
    "youtube.com",
    "rutube.ru",
    "vk.com",
    "dzen.ru",
  ];
  if (blocked.some((domain) => host.includes(domain))) {
    return false;
  }
  if (isBlockedRunetProductUrl(result.href || "")) {
    return false;
  }

  const haystack = `${result.title || ""} ${result.snippet || ""}`.toLowerCase();
  if (
    /(рейтинг|обзор|топ-?\d+|лучших|сравнен|как выбрать|подборк|лайфхакер|результаты поиска|поиск по сайту|каталог товаров|товары по запросу|страница поиска|по выгодной цене|подобрать)/i.test(haystack)
    || /(ozon|wildberries|яндекс\s+маркет|market\.yandex|ozon\.ru|wildberries\.ru)/i.test(haystack)
  ) {
    return false;
  }
  const tokens = buildRelevantQueryTokens(normalized);
  const offerTokens = buildRelevantTextTokens(`${result.title || ""} ${result.snippet || ""}`);
  const hits = tokens.filter((token) => haystack.includes(String(token).toLowerCase())).length;
  const softHits = countSoftTokenHits(tokens, offerTokens);
  const fuzzy = fuzzyPhraseScore(normalized.canonical_query, haystack);
  const requiredHits = tokens.length <= 1 ? 1 : 2;
  const commercial = /(купить|цена|в корзину|заказать|руб|₽|доставка|налич)/i.test(haystack);
  const productLikeUrl = /\.(?:html?|php)(?:$|[?#])/iu.test(result.href || "")
    || looksLikeRunetProductPath(pathnameOf(result.href || ""));
  const trustedRetailer = TRUSTED_RUNET_RETAILERS.some((domain) => host.includes(domain));
  if (trustedRetailer && productLikeUrl && (hits >= 1 || softHits >= 1 || fuzzy >= 0.38)) {
    return true;
  }
  return hits >= requiredHits
    || softHits >= requiredHits
    || (productLikeUrl && fuzzy >= 0.5)
    || (commercial && productLikeUrl && (hits >= 1 || softHits >= 1 || fuzzy >= 0.42));
}
