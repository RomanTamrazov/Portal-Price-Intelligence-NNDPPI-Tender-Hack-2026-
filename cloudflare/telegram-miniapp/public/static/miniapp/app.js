const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();
tg?.setHeaderColor?.("#ffffff");
tg?.setBackgroundColor?.("#f5f5f2");

const STORAGE_KEY = "portal-price-miniapp-history-v3";
const THEME_STORAGE_KEY = "portal-price-theme-v1";
const FAVORITES_STORAGE_KEY = "portal-price-miniapp-favorites-v1";
const COMPARE_STORAGE_KEY = "portal-price-miniapp-compare-v1";
const RESULT_CACHE_KEY = "portal-price-miniapp-result-cache-v1";
const VISITOR_SCOPE_STORAGE_KEY = "portal-price-miniapp-visitor-scope-v1";
const AGGREGATE_SOURCE_DELAY_MS = {
  yandex_market: 4200,
  ozon: 5200,
  wildberries: 3400,
  runet: 2600,
};
const SEARCH_MODES = {
  fast: {
    id: "fast",
    label: "Быстро",
    description: "Собираю короткую, но уже полезную выдачу по трём площадкам.",
    topKMarketplace: 36,
    topKRunet: 12,
    aggregateTopK: 48,
    sourceTimeoutMs: {
      yandex_market: 16000,
      ozon: 18000,
      wildberries: 14000,
      runet: 12000,
    },
    delays: {
      yandex_market: 700,
      ozon: 900,
      wildberries: 650,
      runet: 500,
    },
  },
  deep: {
    id: "deep",
    label: "Дольше",
    description: "Проверяю заметно больше карточек, делаю повторные проходы и добираю слабые источники.",
    topKMarketplace: 72,
    topKRunet: 28,
    aggregateTopK: 90,
    sourceTimeoutMs: {
      yandex_market: 56000,
      ozon: 62000,
      wildberries: 42000,
      runet: 36000,
    },
    delays: AGGREGATE_SOURCE_DELAY_MS,
  },
};

const SOURCE_LABELS = {
  yandex_market: "Яндекс Маркет",
  ozon: "Ozon",
  wildberries: "Wildberries",
  runet: "Рунет",
};

const STATUS_LABELS = {
  completed: "Готово",
  partial: "Готово",
  failed: "Не найдено",
  running: "Ищем",
};

const SORT_OPTIONS = [
  { id: "relevance", label: "Лучшее совпадение" },
  { id: "price_asc", label: "Дешевле" },
  { id: "price_desc", label: "Дороже" },
];

const SOURCE_ORDER = ["yandex_market", "ozon", "wildberries", "runet"];
const AGGREGATE_FETCH_ORDER = ["wildberries", "ozon", "yandex_market", "runet"];
const DEFAULT_SOURCES = ["yandex_market", "ozon", "wildberries"];
const RUNET_SOURCE = "runet";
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
  "rating",
  "feedbacks",
  "reviews",
  "review_count",
  "feedback_count",
  "average_rating",
  "avg_rating",
]);

const forcedShell = document.body.dataset.appShell || "";

const state = {
  mode: forcedShell || (isInsideTelegram() ? "telegram" : "web"),
  selectedSource: null,
  selectedBrand: null,
  selectedCategory: null,
  selectedSpec: null, // { key, value }
  priceMin: null,
  priceMax: null,
  stockOnly: false,
  currentResult: null,
  drawerOpen: false,
  telegramDrawerOpen: false,
  historyOpen: false,
  history: [],
  favorites: [],
  compare: [],
  appConfig: null,
  sortBy: "relevance",
  searchMode: "fast",
  loading: false,
  includeRunet: false,
  region: readRegionPreference(),
  watchlist: [],
  resultCache: new Map(),
  offerDisplayLimit: 24,
  historyDropdownOpen: false,
  theme: readThemePreference(),
  activeWebTab: "offers-panel",
};

const webElements = {
  shell: byId("web-shell"),
  form: byId("search-form"),
  query: byId("query"),
  submit: byId("search-submit"),
  status: byId("status"),
  history: byId("history-list"),
  historyPanel: byId("history-panel"),
  summary: byId("summary-list"),
  offers: byId("offers-list"),
  filters: byId("source-filters"),
  badge: byId("query-badge"),
  queryOriginal: byId("query-original"),
  queryRewrite: byId("query-rewrite"),
  queryAttributes: byId("query-attributes"),
  resultStatus: byId("result-status"),
  resultMeta: byId("result-meta"),
  menuToggle: byId("menu-toggle"),
  openSearch: byId("open-search"),
  closeDrawer: byId("close-drawer"),
  drawer: byId("search-drawer"),
  backdrop: byId("drawer-backdrop"),
  clearHistory: byId("clear-history"),
  telegramCta: byId("telegram-cta"),
  themeToggle: byId("theme-toggle"),
  heroTelegramLink: byId("hero-telegram-link"),
  modeBadge: byId("mode-badge"),
  modeNote: byId("mode-note"),
  heroTitle: byId("hero-title"),
  historyNote: byId("history-note"),
  progress: byId("search-progress"),
  progressLabel: byId("search-progress-label"),
  progressValue: byId("search-progress-value"),
  progressFill: byId("search-progress-fill"),
  sortSelect: byId("sort-select"),
  includeRunet: byId("include-runet"),
  sectionRail: document.querySelector("#web-shell .section-rail"),
  marketStats: document.querySelector("#web-shell [data-role='market-stats']"),
  alternativesList: document.querySelector("#web-shell [data-role='alternatives-list']"),
  brandFilters: document.querySelector("#web-shell [data-role='brand-filters']"),
  favoritesList: document.querySelector("#web-shell [data-role='favorites-list']"),
  refreshFavorites: document.querySelector("#web-shell [data-role='refresh-favorites']"),
  compareTable: document.querySelector("#web-shell [data-role='compare-table']"),
  watchCurrent: document.querySelector("#web-shell [data-role='watch-current']"),
  marketPanel: document.querySelector("#web-shell [data-role='market-panel']"),
  alternativesCard: document.querySelector("#web-shell [data-role='alternatives-card']"),
  favoritesCard: document.querySelector("#web-shell [data-role='favorites-card']"),
  searchModes: Array.from(document.querySelectorAll("#web-shell [data-search-mode]")),
};

const telegramElements = {
  shell: byId("telegram-shell"),
  form: byId("tg-search-form"),
  query: byId("tg-query"),
  submit: byId("tg-search-submit"),
  status: byId("tg-status"),
  history: byId("tg-history-list"),
  historyPanel: byId("tg-history-panel"),
  summary: byId("tg-summary-list"),
  offers: byId("tg-offers-list"),
  filters: byId("tg-source-filters"),
  badge: byId("tg-query-badge"),
  queryOriginal: byId("tg-query-original"),
  queryRewrite: byId("tg-query-rewrite"),
  queryAttributes: byId("tg-query-attributes"),
  resultStatus: byId("tg-result-status"),
  resultMeta: byId("tg-result-meta"),
  historyToggle: byId("tg-history-toggle"),
  heroHistory: byId("tg-hero-history"),
  heroOpenSearch: byId("tg-open-search"),
  themeToggle: byId("tg-theme-toggle"),
  drawerToggle: byId("tg-drawer-toggle"),
  closeDrawer: byId("tg-close-drawer"),
  drawer: byId("tg-drawer"),
  backdrop: byId("tg-drawer-backdrop"),
  clearHistory: byId("tg-clear-history"),
  historyNote: byId("tg-history-note"),
  progress: byId("tg-search-progress"),
  progressLabel: byId("tg-search-progress-label"),
  progressValue: byId("tg-search-progress-value"),
  progressFill: byId("tg-search-progress-fill"),
  historyBlock: byId("tg-history-panel"),
  examples: Array.from(document.querySelectorAll("[data-example]")),
  sortFilters: byId("tg-sort-filters"),
  includeRunet: byId("tg-include-runet"),
  summaryPanel: byId("tg-summary-panel"),
  offersPanel: byId("tg-offers-panel"),
  toolbar: byId("tg-toolbar"),
  navSearch: byId("tg-nav-search"),
  navHistory: byId("tg-nav-history"),
  navSummary: byId("tg-nav-summary"),
  navOffers: byId("tg-nav-offers"),
  navFavorites: byId("tg-nav-favorites"),
  navBar: byId("tg-bottom-nav"),
  navIndicator: byId("tg-nav-indicator"),
  marketStats: document.querySelector("#telegram-shell [data-role='market-stats']"),
  alternativesList: document.querySelector("#telegram-shell [data-role='alternatives-list']"),
  brandFilters: document.querySelector("#telegram-shell [data-role='brand-filters']"),
  favoritesList: document.querySelector("#telegram-shell [data-role='favorites-list']"),
  refreshFavorites: document.querySelector("#telegram-shell [data-role='refresh-favorites']"),
  compareTable: document.querySelector("#telegram-shell [data-role='compare-table']"),
  watchCurrent: document.querySelector("#telegram-shell [data-role='watch-current']"),
  marketPanel: document.querySelector("#telegram-shell [data-role='market-panel']"),
  alternativesCard: document.querySelector("#telegram-shell [data-role='alternatives-card']"),
  favoritesCard: document.querySelector("#telegram-shell [data-role='favorites-card']"),
  searchModes: Array.from(document.querySelectorAll("#telegram-shell [data-search-mode]")),
};

const WEB_SECTION_IDS = [
  "offers-panel",
  "summary-panel",
  "market-panel",
  "favorites-panel",
  "compare-panel",
];

let elements = state.mode === "telegram" ? telegramElements : webElements;

function byId(id) {
  return document.getElementById(id);
}

function isInsideTelegram() {
  return Boolean(window.Telegram?.WebApp?.initData);
}

function getTelegramUserId() {
  return tg?.initDataUnsafe?.user?.id || null;
}

function getTelegramChatId() {
  return tg?.initDataUnsafe?.chat?.id || getTelegramUserId() || null;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sourceLabel(source) {
  return SOURCE_LABELS[source] || source;
}

function marketHintTone(value) {
  if (value === "Ниже рынка") return "good";
  if (value === "Выше рынка") return "warn";
  return "neutral";
}

function reviewMetrics(offer) {
  const specs = offer?.specs || {};
  const rating = numericSpecValue(
    offer?.rating
    ?? specs.rating
    ?? specs.average_rating
    ?? specs.avg_rating
    ?? specs.stars,
  );
  const feedbacks = numericSpecValue(
    offer?.feedbacks
    ?? specs.feedbacks
    ?? specs.reviews
    ?? specs.review_count
    ?? specs.feedback_count,
  );
  return { rating, feedbacks };
}

function normalizedQueryText() {
  return String(
    state.currentResult?.normalized_query?.display_query
    || state.currentResult?.normalized_query?.canonical_query
    || state.currentResult?.original_query
    || "",
  ).trim();
}

function simpleTokens(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-zа-я0-9]+/giu, " ")
    .split(/\s+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2);
}

function offerTokenMatchScore(offer) {
  const queryTokens = simpleTokens(normalizedQueryText()).filter((token, index, array) => array.indexOf(token) === index);
  if (!queryTokens.length) return null;
  const haystack = simpleTokens([
    offer?.title || "",
    offer?.brand || "",
    Object.values(offer?.specs || {}).join(" "),
    offer?.snippet || "",
  ].join(" ")).join(" ");
  if (!haystack) return null;
  let hits = 0;
  for (const token of queryTokens) {
    if (haystack.includes(token)) {
      hits += 1;
    }
  }
  return Math.round((hits / queryTokens.length) * 100);
}

function displayMatchPercent(offer) {
  const explicit = Number(offer?.match_percent);
  const relevance = Math.max(0, Math.min(100, Math.round(Number(offer?.relevance_score || 0) * 100)));
  const tokenScore = offerTokenMatchScore(offer);
  const { rating, feedbacks } = reviewMetrics(offer);
  const completeness =
    (hasNumericPrice(offer?.current_price) ? 6 : 0)
    + (offer?.image_url ? 5 : 0)
    + (offer?.in_stock === true ? 4 : 0)
    + (rating != null ? Math.min(3, Math.round(rating)) : 0)
    + (feedbacks != null ? Math.min(3, Math.round(Math.log10(Math.max(1, feedbacks + 1)) * 1.8)) : 0);
  const weighted = Number.isFinite(explicit) && explicit > 0
    ? Math.round(explicit * 0.42 + (tokenScore ?? explicit) * 0.34 + relevance * 0.16 + completeness)
    : tokenScore != null
      ? Math.round(tokenScore * 0.62 + relevance * 0.24 + completeness)
      : Math.round(relevance * 0.84 + completeness);
  return Math.max(18, Math.min(99, weighted));
}

function humanizeSpecKey(key) {
  const normalized = String(key || "").trim().toLowerCase();
  const mapping = {
    color: "Цвет",
    size: "Размер",
    memory: "Память",
    storage: "Накопитель",
    model: "Модель",
    line: "Линейка",
    os: "Система",
    ram: "ОЗУ",
    ssd: "SSD",
  };
  return mapping[normalized] || String(key || "");
}

function filterDisplaySpecs(specs) {
  return Object.entries(specs || {})
    .filter(([key, value]) => {
      const normalizedKey = String(key || "").trim().toLowerCase();
      const normalizedValue = String(value || "").trim();
      if (!normalizedKey || !normalizedValue) return false;
      if (NOISY_SPEC_KEYS.has(normalizedKey)) return false;
      if (normalizedValue.length < 2) return false;
      if (normalizedValue.length > 80) return false;
      if (/anisales/i.test(normalizedValue)) return false;
      return true;
    });
}

function offerDomain(value) {
  try {
    return new URL(String(value || "")).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function hasNumericPrice(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isOfferDisplayable(offer) {
  if (!offer?.url || !offer?.title) return false;
  if (DEFAULT_SOURCES.includes(offer.source)) {
    if (offer.in_stock !== true) return false;
    return Boolean(offer.image_url);
  }
  if (offer.source === RUNET_SOURCE) {
    return offer.in_stock === true && Boolean(offer.image_url) && hasNumericPrice(offer.current_price);
  }
  return hasNumericPrice(offer.current_price) ? offer.in_stock !== false : offer.in_stock === true;
}

function medianLabel(overview) {
  return formatPrice(overview?.median_price ?? overview?.avg_price ?? null);
}

function dominantBrand(offers) {
  const counts = new Map();
  for (const offer of offers || []) {
    const brand = String(offer?.brand || offer?.specs?.brand || "").trim();
    if (!brand) continue;
    counts.set(brand, (counts.get(brand) || 0) + 1);
  }
  let bestBrand = null;
  let bestCount = 0;
  for (const [brand, count] of counts.entries()) {
    if (count > bestCount) {
      bestBrand = brand;
      bestCount = count;
    }
  }
  return bestBrand;
}

function formatPrice(value) {
  if (value === null || value === undefined) return "Цена не найдена";
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(value)} ₽`;
}

function formatDate(value) {
  if (!value) return "сейчас";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "сейчас";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatAttributeValue(value) {
  if (value == null || value === "") return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter(Boolean).join(", ");
  return String(value);
}

function numericSpecValue(value) {
  if (value == null) return null;
  const normalized = String(value).replace(",", ".").match(/\d+(?:\.\d+)?/);
  if (!normalized) return null;
  const parsed = Number(normalized[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

function reviewBadge(offer) {
  const { rating, feedbacks } = reviewMetrics(offer);
  if (rating == null && feedbacks == null) return "";
  const parts = [];
  if (rating != null) parts.push(`★ ${rating.toFixed(1)}`);
  if (feedbacks != null) parts.push(`${feedbacks} ${pluralize(feedbacks, "отзыв", "отзыва", "отзывов")}`);
  return parts.join(" · ");
}

function reviewOverlayLabel(offer) {
  const { rating } = reviewMetrics(offer);
  if (rating == null) return "";
  return `★ ${rating.toFixed(1)}`;
}

function renderQueryIntel(result) {
  if (!elements.queryOriginal || !elements.queryRewrite || !elements.queryAttributes) return;
  const normalized = result?.normalized_query || {};
  const attrs = normalized.expected_attributes || {};
  const displayRewrite = normalized.display_query || normalized.canonical_query || result?.original_query || "Нет данных";
  const original = result?.original_query || "Нет данных";

  elements.queryOriginal.textContent = original;
  elements.queryRewrite.textContent = displayRewrite;

  const pills = [
    attrs.brand && `Бренд: ${formatAttributeValue(attrs.brand)}`,
    attrs.line && `Линейка: ${formatAttributeValue(attrs.line)}`,
    attrs.model && `Модель: ${formatAttributeValue(attrs.model)}`,
    attrs.memory && `Память: ${formatAttributeValue(attrs.memory)}`,
    attrs.storage && `Накопитель: ${formatAttributeValue(attrs.storage)}`,
    attrs.color && `Цвет: ${formatAttributeValue(attrs.color)}`,
  ].filter(Boolean);

  elements.queryAttributes.innerHTML = pills.length
    ? pills.map((item) => `<span class="query-attribute-pill">${escapeHtml(item)}</span>`).join("")
    : `<span class="query-attribute-pill">Характеристики распознаются автоматически</span>`;
}

function readStoredList(key) {
  try {
    const raw = window.localStorage.getItem(scopedStorageKey(key));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readStoredObject(key) {
  try {
    const raw = window.localStorage.getItem(scopedStorageKey(key));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredList(key, items) {
  window.localStorage.setItem(scopedStorageKey(key), JSON.stringify(items));
}

function writeStoredObject(key, value) {
  window.localStorage.setItem(scopedStorageKey(key), JSON.stringify(value));
}

function getVisitorScopeId() {
  try {
    const existing = window.localStorage.getItem(VISITOR_SCOPE_STORAGE_KEY);
    if (existing) {
      return existing;
    }
    const created = typeof crypto?.randomUUID === "function"
      ? crypto.randomUUID()
      : `web-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    window.localStorage.setItem(VISITOR_SCOPE_STORAGE_KEY, created);
    return created;
  } catch {
    return "web-anonymous";
  }
}

function storageScopeId() {
  const telegramUserId = getTelegramUserId();
  if (telegramUserId) {
    return `tg-${telegramUserId}`;
  }
  return `web-${getVisitorScopeId()}`;
}

function scopedStorageKey(key) {
  return `${key}:${storageScopeId()}`;
}

function pluralize(value, one, few, many) {
  const abs = Math.abs(Number(value) || 0);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function humanizeReason(reason) {
  const mapping = {
    title_match: "совпадение названия",
    lemma_match: "совпадение по леммам",
    exact_phrase: "точное попадание",
    price_cluster: "цена близка к рынку",
    price_outlier: "ценовой выброс",
    negative_term: "исключены лишние слова",
    llm_rerank: "LLM-переоценка",
    "attribute:brand": "совпадение бренда",
    "attribute:model": "совпадение модели",
    "attribute:size": "совпадение характеристик",
  };
  return mapping[reason] || reason.replace("attribute:", "");
}

function proxyImageUrl(url) {
  if (!url) return "";
  return shouldProxyImageUrl(url)
    ? `/api/v1/image?url=${encodeURIComponent(url)}`
    : url;
}

function shouldProxyImageUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return false;
    }
    if (parsed.origin === window.location.origin) {
      return false;
    }
    if (/(?:avatars\.mds\.yandex|ir\.ozone\.ru|cdn\d*\.ozone\.ru|cdn1\.ozone\.ru|img\.wbstatic|images\.wbstatic|basket-\d+\.wb\.ru)/i.test(parsed.hostname)) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

function setStatus(message, tone = "neutral") {
  if (!elements.status) return;
  elements.status.textContent = message;
  elements.status.dataset.tone = tone;
}

function showSearchProgress({ label = "Подготовка", value = 0 } = {}) {
  if (!elements.progress || !elements.progressLabel || !elements.progressValue || !elements.progressFill) {
    return;
  }
  const clamped = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  elements.progress.hidden = false;
  elements.progressLabel.textContent = label;
  elements.progressValue.textContent = `${clamped}%`;
  elements.progressFill.style.width = `${clamped}%`;
}

function hideSearchProgress() {
  if (!elements.progress || !elements.progressFill) return;
  elements.progress.hidden = true;
  elements.progressFill.style.width = "0%";
}

function updateAggregateProgress(index, total, label) {
  const safeTotal = Math.max(1, Number(total) || 1);
  const safeIndex = Math.max(0, Number(index) || 0);
  const percent = Math.min(98, Math.round((safeIndex / safeTotal) * 100));
  showSearchProgress({ label, value: percent });
}

function resetOfferDisplayLimit() {
  state.offerDisplayLimit = state.mode === "telegram" ? 12 : 18;
}

function readThemePreference() {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "dark" || stored === "light") {
      return stored;
    }
  } catch {}
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const REGION_STORAGE_KEY = "portal-price-region-v1";
const REGION_OPTIONS = [
  { id: "spb", label: "Санкт-Петербург", marketId: 2 },
  { id: "msk", label: "Москва", marketId: 213 },
  { id: "ekb", label: "Екатеринбург", marketId: 54 },
  { id: "nsk", label: "Новосибирск", marketId: 65 },
  { id: "kzn", label: "Казань", marketId: 43 },
  { id: "ru", label: "Вся Россия", marketId: 225 },
];
function readRegionPreference() {
  try {
    const stored = localStorage.getItem(REGION_STORAGE_KEY);
    if (stored && REGION_OPTIONS.some((opt) => opt.id === stored)) {
      return stored;
    }
  } catch {}
  return "spb";
}
function regionInfo(id = state.region) {
  return REGION_OPTIONS.find((opt) => opt.id === id) || REGION_OPTIONS[0];
}

function syncThemeButtons() {
  const label = state.theme === "dark" ? "Светлая тема" : "Тёмная тема";
  if (webElements.themeToggle) {
    webElements.themeToggle.textContent = label;
  }
  if (telegramElements.themeToggle) {
    telegramElements.themeToggle.textContent = label;
  }
}

function syncTelegramTheme() {
  if (!tg) return;
  const dark = state.theme === "dark";
  tg.setHeaderColor?.(dark ? "#12171d" : "#ffffff");
  tg.setBackgroundColor?.(dark ? "#12171d" : "#f5f5f2");
}

function applyTheme(theme = "light") {
  state.theme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.style.colorScheme = state.theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, state.theme);
  } catch {}
  syncThemeButtons();
  syncTelegramTheme();
}

function toggleTheme() {
  applyTheme(state.theme === "dark" ? "light" : "dark");
}

function setButtonBusy(button, busy, idleText, busyText) {
  if (!button) return;
  button.disabled = busy;
  button.classList.toggle("is-loading", busy);
  if (busyText) {
    button.textContent = busy ? busyText : idleText;
  }
}

function setDrawer(open) {
  if (state.mode !== "web" || !webElements.drawer) return;
  state.drawerOpen = open;
  webElements.drawer.classList.toggle("is-open", open);
  if (webElements.backdrop) {
    webElements.backdrop.hidden = !open;
  }
  if (webElements.menuToggle) {
    webElements.menuToggle.setAttribute("aria-expanded", String(open));
    webElements.menuToggle.classList.toggle("is-active", open);
  }
  webElements.drawer.setAttribute("aria-hidden", String(!open));
}

function setTelegramDrawer(open) {
  if (state.mode !== "telegram" || !telegramElements.drawer) return;
  state.telegramDrawerOpen = open;
  telegramElements.drawer.classList.toggle("is-open", open);
  telegramElements.drawer.setAttribute("aria-hidden", String(!open));
  if (telegramElements.backdrop) {
    telegramElements.backdrop.hidden = !open;
  }
  if (telegramElements.drawerToggle) {
    telegramElements.drawerToggle.setAttribute("aria-expanded", String(open));
    telegramElements.drawerToggle.classList.toggle("is-active", open);
  }
  if (!open) {
    setHistoryPanel(false);
  }
}

function setHistoryPanel(open) {
  state.historyOpen = open;
  if (state.mode === "telegram" && telegramElements.historyToggle) {
    telegramElements.historyToggle.setAttribute("aria-expanded", String(open));
    telegramElements.historyToggle.classList.toggle("is-active", open);
  }
  if (state.mode === "telegram" && telegramElements.heroHistory) {
    telegramElements.heroHistory.classList.toggle("is-active", open);
  }
  if (state.mode === "telegram" && telegramElements.historyBlock) {
    telegramElements.historyBlock.classList.toggle("is-highlighted", open);
  }
  if (open) {
    setHistoryDropdown(true);
  }
}

function setHistoryDropdown(open) {
  state.historyDropdownOpen = Boolean(open);
  const panel = elements.historyPanel;
  const hasItems = Array.isArray(state.history) && state.history.length > 0;
  if (!panel) return;
  const visible = state.historyDropdownOpen && hasItems;
  panel.hidden = !visible;
  panel.classList.toggle("is-open", visible);
}

function readHistory() {
  return readStoredList(STORAGE_KEY);
}

function writeHistory(items) {
  state.history = items;
  writeStoredList(STORAGE_KEY, items);
}

function readCompare() {
  return readStoredList(COMPARE_STORAGE_KEY);
}

function writeCompare(items) {
  state.compare = items.slice(0, 2);
  writeStoredList(COMPARE_STORAGE_KEY, state.compare);
}

function syncDeferredSections() {
  const hasResult = Boolean(state.currentResult);
  const hasSettledResult = hasResult && state.currentResult?.status !== "running";
  const hasOfferResults = currentViewOffers().length > 0;
  const hasHistory = Array.isArray(state.history) && state.history.length > 0;
  const hasCompare = Array.isArray(state.compare) && state.compare.length > 0;
  const hasMarket = Boolean(currentViewMarketOverview()?.offers_priced)
    || currentViewAlternativeSuggestions().length > 0
    || state.favorites.length > 0;

  document.querySelectorAll("[data-deferred='result']").forEach((node) => {
    const visible = hasResult;
    node.hidden = !visible;
    node.classList.toggle("is-hidden", !visible);
  });

  document.querySelectorAll("[data-deferred='settled']").forEach((node) => {
    const visible = node.id === "offers-panel"
      || node.id === "tg-offers-panel"
      || node.classList.contains("section-rail")
      ? (hasOfferResults || hasSettledResult)
      : hasSettledResult;
    node.hidden = !visible;
    node.classList.toggle("is-hidden", !visible);
  });

  document.querySelectorAll("[data-deferred='history']").forEach((node) => {
    const visible = state.mode === "telegram" ? hasHistory : (hasResult && hasHistory);
    node.hidden = !visible;
    node.classList.toggle("is-hidden", !visible);
  });

  document.querySelectorAll("[data-deferred='compare']").forEach((node) => {
    const visible = hasSettledResult && hasCompare;
    node.hidden = !visible;
    node.classList.toggle("is-hidden", !visible);
  });

  document.querySelectorAll("[data-deferred='market']").forEach((node) => {
    const visible = hasSettledResult && hasMarket;
    node.hidden = !visible;
    node.classList.toggle("is-hidden", !visible);
  });

  updateJumpButtonsAvailability();
  syncWebSectionTabs();
}

function readLocalFavorites() {
  return readStoredList(FAVORITES_STORAGE_KEY);
}

function writeLocalFavorites(items) {
  writeStoredList(FAVORITES_STORAGE_KEY, items);
}

function hydrateResultCache() {
  state.resultCache = new Map(Object.entries(readStoredObject(RESULT_CACHE_KEY)));
}

function persistResultCache() {
  const entries = [...state.resultCache.entries()].slice(-18);
  state.resultCache = new Map(entries);
  writeStoredObject(RESULT_CACHE_KEY, Object.fromEntries(entries));
}

function cacheResult(result) {
  if (!result?.search_id) return;
  state.resultCache.set(result.search_id, result);
  persistResultCache();
}

function getCachedResult(searchId) {
  if (!searchId) return null;
  return state.resultCache.get(searchId) || null;
}

function pushHistory(result) {
  if (!result?.search_id) return;
  const item = {
    search_id: result.search_id,
    query: result.original_query,
    canonical_query: result.normalized_query?.canonical_query || result.original_query,
    status: result.status,
    created_at: result.created_at || new Date().toISOString(),
    offers_count: Array.isArray(result.offers) ? result.offers.length : 0,
  };
  const nextItems = [item, ...state.history.filter((entry) => entry.search_id !== item.search_id)].slice(0, 18);
  writeHistory(nextItems);
  renderHistory();
}

async function clearHistory() {
  const telegramUserId = getTelegramUserId();
  if (telegramUserId) {
    try {
      await api(`/api/v1/history?telegram_user_id=${telegramUserId}`, {
        method: "DELETE",
      });
    } catch {
      // keep local clear
    }
  }
  writeHistory([]);
  renderHistory();
  syncDeferredSections();
}

async function deleteHistoryEntry(searchId) {
  if (!searchId) return;
  const telegramUserId = getTelegramUserId();
  if (telegramUserId) {
    try {
      await api(`/api/v1/history?telegram_user_id=${telegramUserId}&search_id=${encodeURIComponent(searchId)}`, {
        method: "DELETE",
      });
    } catch {
      // keep local delete
    }
  }
  writeHistory(state.history.filter((item) => item.search_id !== searchId));
  renderHistory();
  syncDeferredSections();
}

async function syncHistoryFromServer() {
  const telegramUserId = getTelegramUserId();
  if (!telegramUserId) return;
  try {
    const items = await api(`/api/v1/history?telegram_user_id=${telegramUserId}&limit=10`);
    if (Array.isArray(items)) {
      writeHistory(mergeHistoryItems(readHistory(), items));
    }
  } catch {
    // fall back to local history
  }
}

function mergeHistoryItems(localItems, serverItems) {
  const merged = new Map();
  [...(localItems || []), ...(serverItems || [])].forEach((item) => {
    if (!item?.search_id) return;
    const existing = merged.get(item.search_id);
    if (!existing) {
      merged.set(item.search_id, item);
      return;
    }
    merged.set(item.search_id, {
      ...existing,
      ...item,
      offers_count: Math.max(Number(existing.offers_count || 0), Number(item.offers_count || 0)),
      created_at: existing.created_at || item.created_at,
    });
  });

  return [...merged.values()]
    .sort((left, right) => new Date(right.created_at || 0).getTime() - new Date(left.created_at || 0).getTime())
    .slice(0, 18);
}

async function syncFavoritesFromServer() {
  const telegramUserId = getTelegramUserId();
  if (!telegramUserId) {
    state.favorites = readLocalFavorites();
    return;
  }
  try {
    const items = await api(`/api/v1/favorites?telegram_user_id=${telegramUserId}&limit=20`);
    state.favorites = Array.isArray(items) ? items : [];
  } catch {
    state.favorites = readLocalFavorites();
  }
}

async function syncWatchlistFromServer() {
  const telegramUserId = getTelegramUserId();
  if (!telegramUserId) {
    state.watchlist = [];
    return;
  }
  try {
    const items = await api(`/api/v1/watchlist?telegram_user_id=${telegramUserId}&limit=30`, {
      timeoutMs: 10000,
    });
    state.watchlist = Array.isArray(items) ? items : [];
  } catch {
    state.watchlist = [];
  }
  renderWatchButtonState();
}

async function loadAppConfig() {
  try {
    state.appConfig = await api("/api/v1/app-config");
  } catch {
    state.appConfig = null;
  }
}

function applyShellMode() {
  document.body.classList.toggle("mode-web", state.mode === "web");
  document.body.classList.toggle("mode-telegram", state.mode === "telegram");
}

function applyAppMode() {
  const telegramUrl = state.appConfig?.telegram_bot_url || "https://t.me/NNDPPI_bot";
  if (state.mode === "web") {
    if (webElements.telegramCta) webElements.telegramCta.href = telegramUrl;
    if (webElements.heroTelegramLink) webElements.heroTelegramLink.href = telegramUrl;
    if (webElements.historyNote) {
      webElements.historyNote.textContent = "На сайте история хранится только в этом браузере. В Telegram она привязывается к вашему аккаунту.";
    }
  } else if (telegramElements.historyNote) {
    telegramElements.historyNote.textContent = "История привязана к вашему Telegram-аккаунту.";
  }
  if (elements.includeRunet) {
    elements.includeRunet.checked = state.includeRunet;
  }
  initRegionSelects();
  renderWatchButtonState();
}

function initRegionSelects() {
  const fill = (select) => {
    if (!select || select.dataset.regionInitialized) return;
    select.innerHTML = REGION_OPTIONS.map((opt) =>
      `<option value="${opt.id}"${opt.id === state.region ? " selected" : ""}>${escapeHtml(opt.label)}</option>`
    ).join("");
    select.value = state.region;
    select.addEventListener("change", (event) => {
      const next = String(event.target.value || "spb");
      state.region = REGION_OPTIONS.some((opt) => opt.id === next) ? next : "spb";
      try { localStorage.setItem(REGION_STORAGE_KEY, state.region); } catch {}
      // Синхронизируем оба селекта (web + telegram), если оба на странице
      document.querySelectorAll("#region-select, #tg-region-select").forEach((sel) => {
        if (sel !== event.target) sel.value = state.region;
      });
    });
    select.dataset.regionInitialized = "true";
  };
  fill(document.getElementById("region-select"));
  fill(document.getElementById("tg-region-select"));
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (!headers.has("Content-Type") && options.body) {
    headers.set("Content-Type", "application/json");
  }

  const controller = new AbortController();
  const timeoutMs = Number(options.timeoutMs || 0);
  const timeoutId = timeoutMs > 0
    ? window.setTimeout(() => controller.abort(new Error("timeout")), timeoutMs)
    : null;

  const { timeoutMs: _timeoutMs, signal: providedSignal, ...fetchOptions } = options;
  if (providedSignal) {
    providedSignal.addEventListener("abort", () => controller.abort(providedSignal.reason), { once: true });
  }

  try {
    const response = await fetch(path, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(text || `HTTP ${response.status}`);
    }
    if (response.status === 204) {
      return null;
    }

    const contentType = response.headers.get("content-type") || "";
    return contentType.includes("application/json") ? response.json() : response.text();
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("Истёк таймаут ожидания ответа");
    }
    throw error;
  } finally {
    if (timeoutId) {
      window.clearTimeout(timeoutId);
    }
  }
}

async function pollSearchResult(searchId, timeoutMs = 20000, options = {}) {
  const startedAt = Date.now();
  let lastResult = null;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const result = await api(`/api/v1/search/${searchId}`, {
        timeoutMs: Math.max(5000, Math.min(12000, timeoutMs)),
      });
      lastResult = result;
      if (onProgress && result?.status === "running") {
        onProgress(result);
      }
      if (result?.status && result.status !== "running") {
        return result;
      }
    } catch (error) {
      const message = String(error?.message || error || "");
      if (!/1101|1102|HTTP 5|error code: 110|cloudflare|Истёк таймаут/iu.test(message)) {
        throw error;
      }
    }
    await sleep(900);
  }
  if (lastResult?.status === "running") {
    return {
      ...lastResult,
      status: lastResult.offers?.length ? "partial" : "failed",
      offers: Array.isArray(lastResult.offers) ? lastResult.offers : [],
      errors: [
        ...(Array.isArray(lastResult.errors) ? lastResult.errors : []),
        "Источник отвечает слишком долго. Показываю уже собранные данные.",
      ],
    };
  }
  return lastResult || {
    search_id: searchId,
    status: "failed",
    offers: [],
    errors: ["Поиск занял слишком много времени. Попробуйте повторить запрос."],
  };
}

function activeSearchModeConfig() {
  return SEARCH_MODES[state.searchMode] || SEARCH_MODES.fast;
}

function scrollToResultsList() {
  const target = state.mode === "telegram"
    ? (telegramElements.offersPanel || elements.offers)
    : (elements.offers?.closest(".offers-panel") || elements.offers);
  if (!target) return;
  window.requestAnimationFrame(() => {
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

function watchQueryKey(value) {
  return String(value || "").trim().toLowerCase();
}

function currentWatchKey() {
  return watchQueryKey(
    state.currentResult?.normalized_query?.canonical_query
    || state.currentResult?.original_query
    || "",
  );
}

function isCurrentSearchWatched() {
  const key = currentWatchKey();
  if (!key) return false;
  return state.watchlist.some((item) => watchQueryKey(item.canonical_query || item.query) === key);
}

function renderWatchButtonState() {
  if (!elements.watchCurrent) return;
  const inTelegram = Boolean(getTelegramUserId());
  const hasResult = Boolean(state.currentResult);
  const watched = isCurrentSearchWatched();
  elements.watchCurrent.disabled = !inTelegram || !hasResult;
  elements.watchCurrent.classList.toggle("is-active", watched);
  elements.watchCurrent.setAttribute("aria-pressed", String(watched));
  elements.watchCurrent.title = !inTelegram
    ? "Подписки доступны внутри Telegram"
    : watched
      ? "Уведомления о цене уже включены"
      : "Подписаться на автообновление цены";
  elements.watchCurrent.textContent = watched
    ? "Следим"
    : state.mode === "telegram"
      ? "Следить"
      : "Следить за ценой";
}

function setSearchMode(mode, { announce = true } = {}) {
  if (!SEARCH_MODES[mode]) return;
  state.searchMode = mode;
  renderSearchModeControls();
  if (announce) {
    setStatus(
      mode === "fast"
        ? "Включён быстрый поиск: сначала показываю лучшие карточки."
        : "Включён режим «Дольше»: источники проверяются подробнее.",
      "neutral",
    );
  }
}

function renderSearchModeControls() {
  elements.searchModes?.forEach((button) => {
    const mode = button.dataset.searchMode || "fast";
    const active = state.searchMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function buildSourceFailureResult(query, source, message) {
  return {
    search_id: `source-fail-${source}-${Date.now()}`,
    status: "failed",
    original_query: query,
    normalized_query: {
      canonical_query: query,
      tokens: [],
      lemmas: [],
      synonyms: [],
      expected_attributes: {},
    },
    source_summaries: [{
      source,
      offers_found: 0,
      min_price: null,
      max_price: null,
      avg_price: null,
      errors: [`${source}: ${message}`],
      top_titles: [],
    }],
    offers: [],
    errors: [`${source}: ${message}`],
    timings: { total: 0 },
    created_at: new Date().toISOString(),
  };
}

function renderSourceFilters() {
  if (!elements.filters) return;
  const summaries = state.currentResult?.source_summaries ?? [];
  elements.filters.innerHTML = "";

  const addButton = (label, source = null) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `filter-pill${(state.selectedSource === source || (!state.selectedSource && source === null)) ? " active" : ""}`;
    button.textContent = label;
    button.setAttribute("aria-pressed", String(state.selectedSource === source || (!state.selectedSource && source === null)));
    button.addEventListener("click", () => {
      state.selectedSource = source;
      renderSourceFilters();
      renderBrandFilters();
      renderOffers();
      updateResultMeta(state.currentResult);
      renderMarketOverview();
      setStatus(`Фильтр: ${label}`, "neutral");
      scrollToResultsList();
    });
    elements.filters.appendChild(button);
  };

  addButton("Все");
  summaries.forEach((summary) => addButton(sourceLabel(summary.source), summary.source));
}

function availableBrands() {
  const offers = (state.currentResult?.offers ?? []).filter((offer) => {
    if (!isOfferDisplayable(offer)) return false;
    if (state.selectedSource && offer.source !== state.selectedSource) return false;
    return true;
  });
  return [...new Set(
    offers
      .map((offer) => offer.brand || offer.specs?.brand || null)
      .filter(Boolean)
      .map((brand) => String(brand).trim())
      .filter((brand) => brand.length >= 2),
  )].sort((left, right) => left.localeCompare(right, "ru"));
}

function renderBrandFilters() {
  if (!elements.brandFilters) return;
  const brands = availableBrands();
  if (!brands.length) {
    elements.brandFilters.innerHTML = "";
    return;
  }

  const buildButton = (label, brand = null) => `
    <button
      type="button"
      class="${state.mode === "telegram" ? "tg-sort-pill" : "filter-pill"}${(state.selectedBrand === brand || (!state.selectedBrand && brand === null)) ? " active" : ""}"
      data-brand="${escapeHtml(brand || "")}"
      aria-pressed="${String(state.selectedBrand === brand || (!state.selectedBrand && brand === null))}"
    >
      ${escapeHtml(label)}
    </button>
  `;

  elements.brandFilters.innerHTML = [
    buildButton("Все бренды"),
    ...brands.map((brand) => buildButton(brand, brand)),
  ].join("");

  elements.brandFilters.querySelectorAll("[data-brand]").forEach((button) => {
    button.addEventListener("click", () => {
      state.selectedBrand = button.dataset.brand || null;
      renderBrandFilters();
      renderOffers();
      updateResultMeta(state.currentResult);
      renderMarketOverview();
      scrollToResultsList();
    });
  });
}

function selectedSources() {
  return state.includeRunet ? [...DEFAULT_SOURCES, RUNET_SOURCE] : DEFAULT_SOURCES;
}

function visibleOffers() {
  const offers = state.currentResult?.offers ?? [];
  return offers.filter((offer) => {
    if (!isOfferDisplayable(offer)) return false;
    if (state.selectedSource && offer.source !== state.selectedSource) return false;
    if (state.selectedBrand) {
      const brand = String(offer.brand || offer.specs?.brand || "").trim();
      if (brand !== state.selectedBrand) return false;
    }
    if (state.selectedCategory) {
      if (classifyOfferCategory(offer) !== state.selectedCategory) return false;
    }
    if (state.stockOnly && offer.in_stock !== true) {
      return false;
    }
    if (typeof state.priceMin === "number" && (typeof offer.current_price !== "number" || offer.current_price < state.priceMin)) {
      return false;
    }
    if (typeof state.priceMax === "number" && (typeof offer.current_price !== "number" || offer.current_price > state.priceMax)) {
      return false;
    }
    if (state.selectedSpec && state.selectedSpec.key && state.selectedSpec.value) {
      const specValue = String(offer.specs?.[state.selectedSpec.key] || "").trim();
      if (specValue !== state.selectedSpec.value) return false;
    }
    return true;
  });
}

// Источник в обход активных фильтров (для подсчёта фасет).
function rawDisplayableOffers() {
  const offers = state.currentResult?.offers ?? [];
  return offers.filter((offer) => isOfferDisplayable(offer));
}

// Контентные категории по типу товара. Каждая правила — массив regex, проверяемых
// на title + snippet. Категория присваивается клиентом — фильтр кликабелен.
const CONTENT_CATEGORIES = [
  { id: "clothes", label: "Одежда и обувь", pattern: /\b(футбол|майк|джинс|куртк|пуховик|кроссовк|кросовк|ботинк|туфл|плать|юбк|рубаш|свитер|худи|толстов|пиджак|костюм|штан|шорт|брюк|свитшот|водолазк|сандалии|пальто|жакет|кардиган|джемпер|олимпийк|треник|кепк|шапк|перчатк|носки|трусы|купальник|плавки|жилет|комбинезон|спортивн)\b/iu },
  { id: "tires", label: "Шины и диски", pattern: /\b(шин[аы]?|покрышк|резин[аы]|колес[ао]|диск[иа]?|nokian|continental|michelin|bridgestone|pirelli|hankook|goodyear|yokohama|летн|зимн|шипован|липучк|шиповк|r1[0-9]|r2[0-9])\b/iu },
  { id: "office", label: "Оргтехника", pattern: /\b(принтер|термопринтер|мфу|сканер|копир|тонер|картридж|катридж|ламинат|степлер|скрепк|бумаг|папк|калькулят|термолент|этикетк|термотрансфер|телефакс|шреддер|уничтожитель документов)\b/iu },
  { id: "electronics", label: "Электроника", pattern: /\b(смартфон|телефон|iphone|айфон|samsung|xiaomi|ноутбук|лэптоп|macbook|макбук|планшет|ipad|айпад|монитор|телевизор|tv|наушник|колонк|кабел|зарядк|powerbank|роутер|клавиатур|мышк|ssd|hdd|флешк|usb)\b/iu },
  { id: "appliances", label: "Бытовая техника", pattern: /\b(холодильник|стиральн|посудомоечн|пылесос|утюг|чайник|кофеварк|кофемашин|микроволнов|тостер|блендер|миксер|мультиварк|варочн|плит[аы]|духов|вытяж|водонагрев|кондиционер|конвектор|обогрев)\b/iu },
  { id: "kids", label: "Детские товары", pattern: /\b(детск|коляск|памперс|подгузник|игрушк|кукл|конструктор|lego|велосипед|самокат|роликов|пеленк|соск|бутылочк|питание|кашк|карандаш|пластилин)\b/iu },
  { id: "home", label: "Для дома", pattern: /\b(подушк|одеяло|постельн|штор|карниз|ков[ёе]р|зеркал|светильник|люстр|лампа|вазон|горшок|кашпо|органайзер|корзин|вешалк|хранилк|шкаф)\b/iu },
  { id: "kitchen", label: "Кухня", pattern: /\b(сковород|кастрюл|нож|разделочн|тарелк|кружк|стакан|чашк|столов|вилк|ложк|штопор|открыват|терк|ступк|мельниц|ёмкост|контейнер)\b/iu },
  { id: "tools", label: "Инструмент", pattern: /\b(дрель|шуруповёрт|шуруповерт|перфоратор|болгарк|пил[аы]|лобзик|молоток|отв[её]ртк|ключ|клещ|плоскогубц|тиск[иа]|стремянк|рулетк|уровень|насос|компрессор)\b/iu },
  { id: "auto", label: "Авто и мото", pattern: /\b(автомобил|машин[ыа]|мото|велосипед|самокат|накачк|компрессор|омыватель|незамерзайк|моторное масло|тормоз|свеч[аи]|сальник|подшипник|радиатор|глушитель)\b/iu },
];

function classifyOfferCategory(offer) {
  const text = `${String(offer?.title || "")} ${String(offer?.snippet || "")} ${JSON.stringify(offer?.specs || {})}`.toLowerCase();
  for (const cat of CONTENT_CATEGORIES) {
    if (cat.pattern.test(text)) return cat.id;
  }
  return null;
}

function buildFacets() {
  const offers = rawDisplayableOffers();
  const brands = new Map();
  const categories = new Map();
  const specGroups = new Map();
  let priceMin = Infinity;
  let priceMax = -Infinity;

  for (const offer of offers) {
    const brand = String(offer.brand || offer.specs?.brand || "").trim();
    if (brand) brands.set(brand, (brands.get(brand) || 0) + 1);
    const catId = classifyOfferCategory(offer);
    if (catId) categories.set(catId, (categories.get(catId) || 0) + 1);
    for (const [key, value] of filterDisplaySpecs(offer.specs || {})) {
      const normKey = String(key || "").trim().toLowerCase();
      const normVal = String(value || "").trim();
      if (!normKey || !normVal) continue;
      if (!FACETABLE_SPEC_KEYS.has(normKey)) continue;
      if (!specGroups.has(normKey)) specGroups.set(normKey, new Map());
      const valuesMap = specGroups.get(normKey);
      valuesMap.set(normVal, (valuesMap.get(normVal) || 0) + 1);
    }
    if (typeof offer.current_price === "number") {
      if (offer.current_price < priceMin) priceMin = offer.current_price;
      if (offer.current_price > priceMax) priceMax = offer.current_price;
    }
  }

  return {
    categories: [...categories.entries()]
      .map(([id, count]) => {
        const cat = CONTENT_CATEGORIES.find((c) => c.id === id);
        return cat ? { id, label: cat.label, count } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
    brands: [...brands.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    specs: [...specGroups.entries()]
      .map(([key, values]) => [key, [...values.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)])
      .filter(([, values]) => values.length >= 1)
      .slice(0, 5),
    priceMin: Number.isFinite(priceMin) ? priceMin : null,
    priceMax: Number.isFinite(priceMax) ? priceMax : null,
    total: offers.length,
  };
}

const FACETABLE_SPEC_KEYS = new Set([
  "color", "цвет",
  "material", "материал",
  "size", "размер",
  "weight", "вес",
  "memory", "память", "storage",
  "ram",
  "processor", "процессор",
  "diagonal", "диагональ",
  "resolution", "разрешение",
  "category", "категория", "type", "тип",
  "season", "сезон",
  "country", "страна",
]);
const FACET_LABELS = {
  color: "Цвет", "цвет": "Цвет",
  material: "Материал", "материал": "Материал",
  size: "Размер", "размер": "Размер",
  weight: "Вес", "вес": "Вес",
  memory: "Память", "память": "Память", storage: "Память",
  ram: "ОЗУ",
  processor: "Процессор", "процессор": "Процессор",
  diagonal: "Диагональ", "диагональ": "Диагональ",
  resolution: "Разрешение", "разрешение": "Разрешение",
  category: "Категория", "категория": "Категория", type: "Тип", "тип": "Тип",
  season: "Сезон", "сезон": "Сезон",
  country: "Страна", "страна": "Страна",
};
function facetLabel(key) {
  return FACET_LABELS[key] || (key.charAt(0).toUpperCase() + key.slice(1));
}

function dedupeClientOffers(offers) {
  const unique = new Map();
  for (const offer of offers || []) {
    if (!offer?.url || !offer?.source) continue;
    const key = `${offer.source}|${String(offer.url).replace(/[#?].*$/u, "")}`;
    const existing = unique.get(key);
    unique.set(key, existing ? mergeClientOffer(existing, offer) : offer);
  }
  return [...unique.values()];
}

function mergeClientOffer(baseOffer, patchOffer) {
  const baseSpecs = baseOffer?.specs || {};
  const patchSpecs = patchOffer?.specs || {};
  const basePrice = typeof baseOffer?.current_price === "number" ? baseOffer.current_price : null;
  const patchPrice = typeof patchOffer?.current_price === "number" ? patchOffer.current_price : null;
  const baseMatch = Number(baseOffer?.match_percent || 0);
  const patchMatch = Number(patchOffer?.match_percent || 0);
  const baseRelevance = Number(baseOffer?.relevance_score || 0);
  const patchRelevance = Number(patchOffer?.relevance_score || 0);
  return {
    ...baseOffer,
    ...patchOffer,
    title: chooseClientTitle(baseOffer?.title, patchOffer?.title),
    current_price: chooseClientPrice(basePrice, patchPrice),
    image_url: chooseClientImage(baseOffer?.image_url, patchOffer?.image_url),
    brand: patchOffer?.brand || baseOffer?.brand || patchSpecs.brand || baseSpecs.brand || null,
    in_stock: chooseClientAvailability(baseOffer?.in_stock, patchOffer?.in_stock),
    availability_text: patchOffer?.availability_text || baseOffer?.availability_text || null,
    delivery_text: patchOffer?.delivery_text || baseOffer?.delivery_text || null,
    specs: {
      ...baseSpecs,
      ...patchSpecs,
    },
    snippet: chooseClientSnippet(baseOffer?.snippet, patchOffer?.snippet),
    relevance_score: Math.max(baseRelevance, patchRelevance),
    match_percent: Math.max(baseMatch, patchMatch) || null,
    market_hint: patchOffer?.market_hint || baseOffer?.market_hint || null,
  };
}

function chooseClientTitle(left, right) {
  const leftText = String(left || "").trim();
  const rightText = String(right || "").trim();
  if (!leftText) return rightText;
  if (!rightText) return leftText;
  return rightText.length > leftText.length ? rightText : leftText;
}

function chooseClientPrice(left, right) {
  if (typeof left === "number" && typeof right === "number") {
    return Math.min(left, right);
  }
  return typeof right === "number" ? right : left;
}

function chooseClientImage(left, right) {
  if (!left) return right || null;
  if (!right) return left || null;
  const leftScore = clientImageQuality(left);
  const rightScore = clientImageQuality(right);
  return rightScore > leftScore ? right : left;
}

function chooseClientSnippet(left, right) {
  const leftText = String(left || "").trim();
  const rightText = String(right || "").trim();
  if (!leftText) return rightText || null;
  if (!rightText) return leftText || null;
  return rightText.length > leftText.length ? rightText : leftText;
}

function chooseClientAvailability(left, right) {
  if (right === true || left === true) return true;
  if (right === false && left == null) return false;
  if (left === false && right == null) return false;
  return right ?? left ?? null;
}

function clientImageQuality(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return -10;
  let score = 10;
  if (/avatars\.mds\.yandex|img\.wbstatic|images\.wbstatic|basket-\d+\.wb\.ru|ir\.ozone\.ru|cdn\d*\.ozone\.ru/i.test(text)) score += 12;
  if (/\.(?:jpg|jpeg|png|webp|avif)(?:$|\?)/i.test(text)) score += 8;
  if (/placeholder|favicon|icon/i.test(text)) score -= 20;
  return score;
}

function compareClientOffers(left, right) {
  const relevanceDelta = Number(right?.relevance_score || 0) - Number(left?.relevance_score || 0);
  if (Math.abs(relevanceDelta) > 0.000001) return relevanceDelta;
  const leftMatch = Number(left?.match_percent || 0);
  const rightMatch = Number(right?.match_percent || 0);
  if (leftMatch !== rightMatch) return rightMatch - leftMatch;
  const leftPrice = typeof left?.current_price === "number" ? left.current_price : Number.POSITIVE_INFINITY;
  const rightPrice = typeof right?.current_price === "number" ? right.current_price : Number.POSITIVE_INFINITY;
  if (leftPrice !== rightPrice) return leftPrice - rightPrice;
  const sourceDelta = String(left?.source || "").localeCompare(String(right?.source || ""), "ru");
  if (sourceDelta !== 0) return sourceDelta;
  const titleDelta = String(left?.title || "").localeCompare(String(right?.title || ""), "ru");
  if (titleDelta !== 0) return titleDelta;
  return String(left?.url || "").localeCompare(String(right?.url || ""), "ru");
}

function uniqueStrings(values) {
  const seen = new Set();
  const output = [];
  for (const item of values || []) {
    const normalized = String(item || "").replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(normalized);
  }
  return output;
}

function localOfferQuality(offer) {
  if (!offer) return -10000;
  let score = Number(offer.relevance_score || 0) * 100;
  if (typeof offer.current_price === "number") score += 18;
  if (offer.image_url) score += 14;
  if (offer.in_stock === true) score += 12;
  if (offer.brand) score += 6;
  score += Math.min(String(offer.title || "").length / 8, 16);
  score += Math.min(Object.keys(offer.specs || {}).length * 2, 10);
  return score;
}

function rankSourceOffersLocal(offers) {
  return [...dedupeClientOffers(offers)]
    .sort((left, right) => {
      const qualityDiff = localOfferQuality(right) - localOfferQuality(left);
      if (qualityDiff !== 0) return qualityDiff;
      return compareClientOffers(left, right);
    });
}

function mergeSourceSearchResults(source, originalQuery, results) {
  const normalized = results.find((item) => item?.normalized_query)?.normalized_query || {
    canonical_query: originalQuery,
    tokens: [],
    lemmas: [],
    synonyms: [],
    expected_attributes: {},
  };
  const mergedOffers = rankSourceOffersLocal(
    results.flatMap((item) => Array.isArray(item?.offers) ? item.offers : [])
      .filter((offer) => offer?.source === source),
  ).filter((offer) => isOfferDisplayable(offer));
  const prices = mergedOffers
    .map((offer) => offer.current_price)
    .filter((value) => typeof value === "number");
  const errors = uniqueStrings(
    results.flatMap((item) => {
      if (Array.isArray(item?.errors) && item.errors.length) {
        return item.errors;
      }
      const summary = item?.source_summaries?.find((entry) => entry.source === source);
      return Array.isArray(summary?.errors) ? summary.errors : [];
    }),
  );

  return {
    search_id: results.find((item) => item?.search_id)?.search_id || `client-${source}-${Date.now()}`,
    status: mergedOffers.length ? (errors.length ? "partial" : "completed") : "failed",
    original_query: originalQuery,
    normalized_query: normalized,
    source_summaries: [{
      source,
      offers_found: mergedOffers.length,
      min_price: prices.length ? Math.min(...prices) : null,
      max_price: prices.length ? Math.max(...prices) : null,
      median_price: prices.length ? computeMedian(prices) : null,
      avg_price: prices.length ? Number((prices.reduce((sum, value) => sum + value, 0) / prices.length).toFixed(2)) : null,
      errors,
      top_titles: mergedOffers.slice(0, 3).map((offer) => offer.title),
    }],
    offers: mergedOffers,
    errors,
    timings: {
      total: Number(
        results.reduce((sum, item) => sum + Number(item?.timings?.total || 0), 0).toFixed(3),
      ),
    },
    created_at: new Date().toISOString(),
  };
}

function buildRefinementQueries(source, query, priorResults) {
  const limit = state.searchMode === "deep" ? 5 : 3;
  const candidates = [];
  for (const result of priorResults || []) {
    for (const offer of result?.offers || []) {
      if (!offer?.title || offer.source === source) continue;
      if (typeof offer.current_price !== "number" && !offer.image_url) continue;
      const title = String(offer.title || "")
        .replace(/\s+/g, " ")
        .replace(/\b(?:купить|цена|доставка)\b.*$/iu, "")
        .trim();
      if (title.length < 10 || title.length > 160) continue;
      candidates.push(title);
    }
  }

  return uniqueStrings([
    ...candidates,
    query,
  ])
    .filter((item) => item.toLowerCase() !== String(query || "").trim().toLowerCase())
    .slice(0, limit);
}

function computeMedian(values) {
  const sorted = [...values].sort((left, right) => left - right);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function computeMarketHint(value, medianPrice) {
  if (typeof value !== "number" || typeof medianPrice !== "number" || medianPrice <= 0) {
    return null;
  }
  if (value <= medianPrice * 0.88) return "Ниже рынка";
  if (value >= medianPrice * 1.12) return "Выше рынка";
  return "В рынке";
}

function collectStablePriceSeries(offers) {
  const prices = (offers || [])
    .map((offer) => offer?.current_price)
    .filter((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
  if (prices.length < 4) {
    return prices;
  }
  const mid = computeMedian(prices);
  if (!mid || !Number.isFinite(mid)) {
    return prices;
  }
  const filtered = prices.filter((value) => value >= mid * 0.4 && value <= mid * 2.5);
  return filtered.length >= Math.max(3, Math.floor(prices.length * 0.55)) ? filtered : prices;
}

function buildClientMarketOverview(offers) {
  const displayableOffers = (offers || []).filter((offer) => isOfferDisplayable(offer));
  const prices = collectStablePriceSeries(displayableOffers);
  if (!prices.length) {
    return {
      offers_priced: 0,
      min_price: null,
      max_price: null,
      median_price: null,
      avg_price: null,
    };
  }
  return {
    offers_priced: prices.length,
    min_price: Math.min(...prices),
    max_price: Math.max(...prices),
    median_price: computeMedian(prices),
    avg_price: Number((prices.reduce((sum, value) => sum + value, 0) / prices.length).toFixed(2)),
  };
}

function currentSummaryModels() {
  const rawSummaries = Array.isArray(state.currentResult?.source_summaries)
    ? state.currentResult.source_summaries
    : [];
  const sourceSet = new Set([
    ...rawSummaries.map((summary) => summary.source),
    ...(state.currentResult?.offers || []).map((offer) => offer.source),
  ].filter(Boolean));

  return [...sourceSet].map((source) => {
    const raw = rawSummaries.find((summary) => summary.source === source) || {};
    const sourceOffers = (state.currentResult?.offers || []).filter((offer) => (
      offer.source === source && isOfferDisplayable(offer)
    ));
    const prices = collectStablePriceSeries(sourceOffers);
    return {
      source,
      offers_found: sourceOffers.length,
      min_price: prices.length ? Math.min(...prices) : null,
      max_price: prices.length ? Math.max(...prices) : null,
      median_price: prices.length ? computeMedian(prices) : null,
      avg_price: prices.length ? Number((prices.reduce((sum, value) => sum + value, 0) / prices.length).toFixed(2)) : null,
      errors: Array.isArray(raw.errors) ? raw.errors : [],
      top_titles: sourceOffers.slice(0, 3).map((offer) => offer.title),
    };
  });
}

function currentViewOffers() {
  return visibleOffers();
}

function currentDisplayedOffers() {
  const limit = Math.max(6, state.offerDisplayLimit || 10);
  return sortOffers(currentViewOffers()).slice(0, limit);
}

function currentViewMarketOverview() {
  return buildClientMarketOverview(currentDisplayedOffers());
}

function currentViewAlternativeSuggestions() {
  if (!state.currentResult) return [];
  const viewOffers = currentDisplayedOffers();
  const overview = buildClientMarketOverview(viewOffers);
  const clientSuggestions = buildClientAlternativeSuggestions(
    state.currentResult.normalized_query,
    viewOffers,
    overview,
  ).filter((item) => item.url);

  if (clientSuggestions.length) {
    return clientSuggestions.slice(0, 4);
  }

  return (state.currentResult.alternative_suggestions || [])
    .filter((item) => item?.query)
    .slice(0, 4);
}

function diversifyClientOffers(rankedOffers, sources, topK = 30) {
  const buckets = new Map(sources.map((source) => [source, []]));
  for (const offer of rankedOffers) {
    if (!buckets.has(offer.source)) {
      buckets.set(offer.source, []);
    }
    buckets.get(offer.source).push(offer);
  }

  const activeSources = sources.filter((source) => (buckets.get(source) || []).length);
  if (activeSources.length <= 1) {
    return rankedOffers.slice(0, topK);
  }

  const selected = [];
  const seen = new Set();
  const perSourceTarget = Math.max(1, Math.floor(topK / activeSources.length));

  for (let index = 0; index < perSourceTarget; index += 1) {
    for (const source of activeSources) {
      const offer = buckets.get(source)?.[index];
      if (!offer) continue;
      const key = `${offer.source}|${offer.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push(offer);
      if (selected.length >= topK) {
        return selected;
      }
    }
  }

  for (const offer of rankedOffers) {
    const key = `${offer.source}|${offer.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(offer);
    if (selected.length >= topK) break;
  }

  return selected;
}

function buildClientAlternativeSuggestions(normalized, offers, marketOverview) {
  const baseQuery = String(normalized?.canonical_query || "").trim().toLowerCase();
  const medianPrice = marketOverview?.median_price ?? marketOverview?.avg_price ?? null;
  const primaryBrand = String(normalized?.expected_attributes?.brand || dominantBrand(offers) || "").trim().toLowerCase();
  const queryTokens = String(baseQuery).split(/\s+/).filter((token) => token.length >= 2);
  const requiredHits = queryTokens.length >= 4 ? 3 : queryTokens.length >= 2 ? 2 : 1;
  const sortedOffers = [...(offers || [])]
    .filter((offer) => isOfferDisplayable(offer))
    .filter((offer) => offer?.url && typeof offer.current_price === "number")
    .filter((offer) => {
      const haystack = `${offer.title || ""} ${offer.brand || ""} ${JSON.stringify(offer.specs || {})}`.toLowerCase();
      const hits = queryTokens.filter((token) => haystack.includes(token)).length;
      return hits >= requiredHits;
    })
    .filter((offer) => medianPrice == null || offer.current_price <= medianPrice * 1.04)
    .sort((left, right) => {
      const leftBrand = String(left.brand || left.specs?.brand || "").trim().toLowerCase();
      const rightBrand = String(right.brand || right.specs?.brand || "").trim().toLowerCase();
      const leftBonus = primaryBrand && leftBrand && leftBrand !== primaryBrand ? 1 : 0;
      const rightBonus = primaryBrand && rightBrand && rightBrand !== primaryBrand ? 1 : 0;
      if (leftBonus !== rightBonus) return rightBonus - leftBonus;
      if (left.market_hint === "Ниже рынка" && right.market_hint !== "Ниже рынка") return -1;
      if (right.market_hint === "Ниже рынка" && left.market_hint !== "Ниже рынка") return 1;
      if (left.current_price !== right.current_price) return left.current_price - right.current_price;
      return Number(right.relevance_score || 0) - Number(left.relevance_score || 0);
    });

  const seen = new Set();
  return sortedOffers
    .map((offer) => {
      const brand = String(offer.brand || offer.specs?.brand || "").trim();
      const differentBrand = primaryBrand && brand && brand.toLowerCase() !== primaryBrand;
      return {
        query: offer.title,
        url: offer.url,
        source: offer.source,
        image_url: offer.image_url || null,
        brand: brand || null,
        label: differentBrand ? "Другой бренд дешевле" : offer.market_hint === "Ниже рынка" ? "Похожий товар дешевле" : "Альтернатива",
        why: `${sourceLabel(offer.source)} • ${formatPrice(offer.current_price)}`,
      };
    })
    .filter((item) => {
      const key = `${String(item.query || "").toLowerCase()}|${String(item.url || "").toLowerCase()}`;
      if (!item.query || seen.has(key) || String(item.query || "").trim().toLowerCase() === baseQuery) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, 4);
}

function buildClientSourceSummaries(sources, offers, childResults) {
  const childBySource = new Map();
  (childResults || []).forEach((result) => {
    const source = result?.source_summaries?.[0]?.source || result?.offers?.[0]?.source || null;
    if (source) {
      childBySource.set(source, result);
    }
  });

  return sources.map((source) => {
    const sourceOffers = (offers || []).filter((offer) => offer.source === source && isOfferDisplayable(offer));
    const prices = collectStablePriceSeries(sourceOffers);
    const child = childBySource.get(source);
    const childSummary = child?.source_summaries?.find((item) => item.source === source) || null;
    const errors = childSummary?.errors?.length
      ? childSummary.errors
      : Array.isArray(child?.errors)
        ? child.errors.filter((item) => String(item || "").startsWith(`${source}:`))
        : [];

    return {
      source,
      offers_found: sourceOffers.length,
      min_price: prices.length ? Math.min(...prices) : null,
      max_price: prices.length ? Math.max(...prices) : null,
      median_price: prices.length ? computeMedian(prices) : null,
      avg_price: prices.length ? Number((prices.reduce((sum, value) => sum + value, 0) / prices.length).toFixed(2)) : null,
      errors,
      top_titles: sourceOffers.slice(0, 3).map((offer) => offer.title),
    };
  });
}

function buildClientAggregateResult(query, sources, childResults, topK = 30) {
  const normalized = childResults.find((item) => item?.normalized_query)?.normalized_query || {
    canonical_query: query,
    tokens: [],
    lemmas: [],
    synonyms: [],
    expected_attributes: {},
  };
  const mergedOffers = dedupeClientOffers(
    childResults.flatMap((item) => Array.isArray(item?.offers) ? item.offers : []),
  ).filter((offer) => isOfferDisplayable(offer));
  const prices = collectStablePriceSeries(mergedOffers);
  const medianPrice = computeMedian(prices);
  const decoratedOffers = mergedOffers.map((offer) => ({
    ...offer,
    market_hint: computeMarketHint(offer.current_price, medianPrice),
  }));
  const rankedOffers = [...decoratedOffers].sort((left, right) => {
    return compareClientOffers(left, right);
  });
  const finalOffers = diversifyClientOffers(rankedOffers, sources, topK);
  const marketOverview = buildClientMarketOverview(finalOffers);
  const summaries = buildClientSourceSummaries(sources, finalOffers, childResults);
  const errors = childResults.flatMap((item) => Array.isArray(item?.errors) ? item.errors : []);

  return {
    search_id: `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    status: finalOffers.length ? "completed" : "failed",
    original_query: query,
    normalized_query: normalized,
    source_summaries: summaries,
    offers: finalOffers,
    market_overview: marketOverview,
    alternative_suggestions: buildClientAlternativeSuggestions(normalized, finalOffers, marketOverview),
    errors,
    timings: {
      mode: "client-aggregate",
      total: childResults.reduce((sum, item) => sum + Number(item?.timings?.total || 0), 0),
    },
    created_at: new Date().toISOString(),
  };
}

function buildAggregateSourceSlices(result, sources) {
  const rawSummaries = Array.isArray(result?.source_summaries) ? result.source_summaries : [];
  const rawOffers = Array.isArray(result?.offers) ? result.offers : [];
  const baseNormalized = result?.normalized_query || {
    canonical_query: result?.original_query || "",
    tokens: [],
    lemmas: [],
    synonyms: [],
    expected_attributes: {},
  };
  return (sources || []).map((source) => {
    const sourceOffers = rawOffers.filter((offer) => offer?.source === source);
    const rawSummary = rawSummaries.find((entry) => entry?.source === source) || {};
    const sourceErrors = Array.isArray(rawSummary.errors) ? rawSummary.errors : [];
    return {
      search_id: `${result?.search_id || "aggregate"}:${source}`,
      status: sourceOffers.length ? (sourceErrors.length ? "partial" : "completed") : (sourceErrors.length ? "failed" : "running"),
      original_query: result?.original_query || "",
      normalized_query: baseNormalized,
      source_summaries: [{
        source,
        offers_found: sourceOffers.length,
        min_price: rawSummary.min_price ?? null,
        max_price: rawSummary.max_price ?? null,
        median_price: rawSummary.median_price ?? null,
        avg_price: rawSummary.avg_price ?? null,
        errors: sourceErrors,
        top_titles: Array.isArray(rawSummary.top_titles) ? rawSummary.top_titles : sourceOffers.slice(0, 3).map((offer) => offer.title),
      }],
      offers: sourceOffers,
      errors: sourceErrors,
      timings: { total: Number(result?.timings?.total || 0) },
      created_at: result?.created_at || new Date().toISOString(),
    };
  });
}

function aggregateSourceNeedsRepair(result, source, mode) {
  if (!result) return true;
  const displayable = (Array.isArray(result.offers) ? result.offers : []).filter((offer) => isOfferDisplayable(offer));
  const richCount = displayable.filter((offer) => hasNumericPrice(offer.current_price) || Boolean(offer.image_url)).length;
  const minimumOffers = minimumUsefulSourceOffers(source, mode);
  const minimumRich = source === RUNET_SOURCE
    ? (mode === "deep" ? 3 : 2)
    : (mode === "deep" ? 8 : 5);
  return displayable.length < minimumOffers || richCount < minimumRich;
}

function replaceAggregateSourceSlice(sourceResults, source, nextResult) {
  const items = Array.isArray(sourceResults) ? [...sourceResults] : [];
  const index = items.findIndex((item) => item?.source_summaries?.[0]?.source === source);
  if (index >= 0) {
    items[index] = nextResult;
  } else {
    items.push(nextResult);
  }
  return items;
}

async function sleep(ms) {
  await new Promise((resolve) => window.setTimeout(resolve, ms));
}

function minimumUsefulSourceOffers(source, mode) {
  if (source === RUNET_SOURCE) {
    return mode === "deep" ? 6 : 3;
  }
  return mode === "deep" ? 20 : 5;
}

function usefulRichOfferCount(result) {
  return (Array.isArray(result?.offers) ? result.offers : [])
    .filter((offer) => isOfferDisplayable(offer))
    .filter((offer) => typeof offer.current_price === "number" || Boolean(offer.image_url))
    .length;
}

function shouldRetrySourceResult(result, source, mode) {
  const offersCount = Array.isArray(result?.offers) ? result.offers.length : 0;
  const richCount = usefulRichOfferCount(result);
  const minimumRich = source === RUNET_SOURCE
    ? (mode === "deep" ? 3 : 2)
    : (mode === "deep" ? 10 : 4);
  return offersCount < minimumUsefulSourceOffers(source, mode) || richCount < minimumRich;
}

async function createSingleSourceSearch(query, source, context = {}) {
  const config = activeSearchModeConfig();
  const aggregateMode = context.aggregateMode === true;
  const sourceQuery = String(context.queryText || query || "").trim() || query;
  const sourceUseLlm = context.useLlm !== false;
  const emitProgress = context.emitProgress !== false;
  const inlineFriendlySources = new Set(["wildberries", "ozon", "yandex_market"]);
  const preferInline = context.inline !== false
    && state.searchMode !== "deep"
    && inlineFriendlySources.has(source);
  const inlineTimeoutCap = aggregateMode
    ? (state.searchMode === "deep" ? 42_000 : 18_000)
    : (state.searchMode === "deep" ? 42_000 : 26_000);
  const inlineTimeoutFloor = aggregateMode ? 8_500 : 12_000;
  const jobTimeoutCap = aggregateMode
    ? (state.searchMode === "deep" ? 52_000 : 16_000)
    : (state.searchMode === "deep" ? 46_000 : 30_000);
  const regionInfoSnapshot = regionInfo();
  const requestInline = async ({ mode, topK, timeoutMs, queryText = sourceQuery, useLlm = sourceUseLlm }) => {
    const result = await api("/api/v1/search", {
      method: "POST",
      timeoutMs: Math.max(inlineTimeoutFloor, Math.min(timeoutMs, inlineTimeoutCap)),
      body: JSON.stringify({
        query: queryText,
        top_k: topK,
        use_llm: useLlm,
        sources: [source],
        search_mode: mode,
        region: regionInfoSnapshot.id,
        region_label: regionInfoSnapshot.label,
        market_region_id: regionInfoSnapshot.marketId,
        await_response: true,
      }),
    });
    if (result?.search_id && result?.status === "running") {
      return pollSearchResult(
        result.search_id,
        Math.max(inlineTimeoutFloor, Math.min(timeoutMs + 3000, jobTimeoutCap)),
      );
    }
    return result;
  };
  const requestJob = async ({ mode, topK, timeoutMs, queryText = sourceQuery, useLlm = sourceUseLlm }) => {
    const job = await api("/api/v1/search", {
      method: "POST",
      timeoutMs: Math.min(timeoutMs, 12000),
      body: JSON.stringify({
        query: queryText,
        top_k: topK,
        use_llm: useLlm,
        sources: [source],
        search_mode: mode,
        region: regionInfoSnapshot.id,
        region_label: regionInfoSnapshot.label,
        market_region_id: regionInfoSnapshot.marketId,
      }),
    });
    return pollSearchResult(job.search_id, Math.max(12_000, Math.min(timeoutMs + 10_000, jobTimeoutCap)));
  };
  const requestOnce = async (params) => {
    if (preferInline) {
      try {
        return await requestInline(params);
      } catch (error) {
        if (!aggregateMode && emitProgress) {
          setStatus(`${sourceLabel(source)} ответил не сразу, пробую резервный режим.`, "neutral");
        }
      }
    }
    return requestJob(params);
  };

  const primaryTopK = Number(
    context.topKOverride
    || (source === RUNET_SOURCE ? config.topKRunet : config.topKMarketplace),
  );
  const primaryTimeout = aggregateMode
    ? Math.max(8500, Math.min((config.sourceTimeoutMs[source] || 18000) - 2500, state.searchMode === "deep" ? 22000 : 15000))
    : (config.sourceTimeoutMs[source] || 18000);
  if (emitProgress) {
    showSearchProgress({ label: `Проверяю ${sourceLabel(source)}`, value: 18 });
  }
  let result = await requestOnce({
    mode: state.searchMode,
    topK: primaryTopK,
    timeoutMs: primaryTimeout,
  });
  const stagedResults = [result];

  if (shouldRetrySourceResult(result, source, state.searchMode)) {
    if (emitProgress) {
      showSearchProgress({ label: `Уточняю ${sourceLabel(source)}`, value: 52 });
    }
    const retryMode = state.searchMode === "deep" ? "deep" : "fast";
    const retryTopK = source === RUNET_SOURCE
      ? Math.max(config.topKRunet, 12)
      : (state.searchMode === "deep"
        ? Math.max(primaryTopK + 14, 32)
        : Math.max(primaryTopK + 4, 14));
    const retryTimeout = aggregateMode
      ? Math.max(primaryTimeout + 2500, state.searchMode === "deep" ? 15000 : 12000)
      : (state.searchMode === "deep"
        ? Math.max((config.sourceTimeoutMs[source] || 18000) + 12000, 28000)
        : Math.max((config.sourceTimeoutMs[source] || 18000) + 2000, 14000));
    try {
      const retried = await requestOnce({
        mode: retryMode,
        topK: retryTopK,
        timeoutMs: retryTimeout,
        useLlm: sourceUseLlm,
      });
      stagedResults.push(retried);
      const currentCount = Array.isArray(result?.offers) ? result.offers.length : 0;
      const retryCount = Array.isArray(retried?.offers) ? retried.offers.length : 0;
      if (retryCount > currentCount) {
        result = retried;
      }
    } catch {
      // keep primary result
    }
  }

  if (aggregateMode) {
    result = mergeSourceSearchResults(source, query, stagedResults);
    if (emitProgress) {
      showSearchProgress({ label: `${sourceLabel(source)} готов`, value: 100 });
    }
    cacheResult(result);
    return result;
  }

  if (shouldRetrySourceResult(result, source, state.searchMode) && Array.isArray(context.priorResults) && context.priorResults.length) {
    if (emitProgress) {
      showSearchProgress({ label: `Добираю карточки из ${sourceLabel(source)}`, value: 74 });
    }
    const refinementQueries = uniqueStrings([
      result?.normalized_query?.display_query || "",
      result?.normalized_query?.canonical_query || "",
      ...buildRefinementQueries(source, query, context.priorResults),
    ]).filter((item) => item.toLowerCase() !== String(query || "").trim().toLowerCase());
    for (const refinedQuery of refinementQueries) {
      try {
        const refined = await requestOnce({
          queryText: refinedQuery,
          mode: state.searchMode === "deep" ? "deep" : "fast",
          topK: source === RUNET_SOURCE
            ? Math.max(Math.min(config.topKRunet, 12), 8)
            : (state.searchMode === "deep"
              ? Math.max(Math.min(primaryTopK + 10, 36), 18)
              : Math.max(Math.min(primaryTopK + 4, 18), 10)),
          timeoutMs: Math.max((config.sourceTimeoutMs[source] || 18000) - 2000, 12000),
          useLlm: sourceUseLlm,
        });
        stagedResults.push(refined);
        result = mergeSourceSearchResults(source, query, stagedResults);
        if (!shouldRetrySourceResult(result, source, state.searchMode)) {
          break;
        }
      } catch {
        // keep current best result
      }
    }
  }

  result = mergeSourceSearchResults(source, query, stagedResults);
  if (emitProgress) {
    showSearchProgress({ label: `${sourceLabel(source)} готов`, value: 100 });
  }

  cacheResult(result);
  return result;
}

async function repairAggregateSources(query, targetSources, sourceResults, allSources, config, baseResult) {
  let completed = 0;
  let workingResults = Array.isArray(sourceResults) ? [...sourceResults] : [];
  const total = Math.max(1, targetSources.length);
  const doneLabels = [];

  for (const source of targetSources) {
    let nextResult = null;
    try {
      nextResult = await createSingleSourceSearch(query, source, {
        priorResults: workingResults,
        useLlm: true,
        emitProgress: false,
      });
    } catch (error) {
      nextResult = buildSourceFailureResult(query, source, error?.message || "Источник не ответил");
    }

    workingResults = replaceAggregateSourceSlice(workingResults, source, nextResult);
    completed += 1;
    doneLabels.push(sourceLabel(source));

    const interimAggregate = buildClientAggregateResult(
      query,
      allSources,
      workingResults,
      config.aggregateTopK || 30,
    );
    applyResult({
      ...interimAggregate,
      search_id: baseResult?.search_id || interimAggregate.search_id,
      status: "running",
      created_at: baseResult?.created_at || interimAggregate.created_at,
    }, { interim: true });
    updateAggregateProgress(
      completed,
      total,
      completed < total
        ? `Готово: ${doneLabels.slice(-2).join(", ")}`
        : "Собираю итоговую витрину",
    );
    showSearchProgress({
      label: completed < total
        ? `Уточняю ${sourceLabel(source)}`
        : "Собираю итоговую витрину",
      value: Math.min(98, 18 + Math.round((completed / total) * 76)),
    });
  }

  return {
    aggregate: buildClientAggregateResult(query, allSources, workingResults, config.aggregateTopK || 30),
    sourceResults: workingResults,
  };
}

async function createAggregateSearch(query, sources) {
  const config = activeSearchModeConfig();
  const orderedSources = AGGREGATE_FETCH_ORDER.filter((source) => sources.includes(source));
  if (!orderedSources.length) {
    return buildClientAggregateResult(query, [], [], config.aggregateTopK || 30);
  }

  const aggregateSearchId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = new Date().toISOString();
  const totalSources = orderedSources.length;
  const completedSources = [];
  const sourceResults = new Map();
  let canonicalQuery = String(query || "").trim();
  let firstOffersShown = false;

  const renderAggregateState = (statusLabel = "Собираю витрину") => {
    const aggregate = buildClientAggregateResult(
      query,
      orderedSources,
      [...sourceResults.values()],
      config.aggregateTopK || 30,
    );
    const activeSources = currentSummaryModels()
      .filter((summary) => Number(summary?.offers_found || 0) > 0)
      .map((summary) => sourceLabel(summary.source))
      .slice(0, 3);
    applyResult({
      ...aggregate,
      search_id: aggregateSearchId,
      status: "running",
      created_at: createdAt,
    }, { interim: true });
    if (!firstOffersShown && aggregate.offers?.length) {
      firstOffersShown = true;
      scrollToResultsList();
    }
    updateAggregateProgress(
      completedSources.length,
      totalSources,
      activeSources.length
        ? `Готово: ${activeSources.join(", ")}`
        : statusLabel,
    );
    showSearchProgress({
      label: statusLabel,
      value: Math.min(96, 14 + Math.round((completedSources.length / totalSources) * 78)),
    });
    setStatus(
      activeSources.length
        ? `Уже нашёл предложения: ${activeSources.join(", ")}`
        : "Собираю предложения по маркетплейсам...",
      "neutral",
    );
  };

  const runAggregateSource = async (source, options = {}) => {
    const {
      delayMs = 0,
      queryText = canonicalQuery,
      useLlm = false,
      topKOverride = null,
    } = options;
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    try {
      return await createSingleSourceSearch(query, source, {
        queryText,
        useLlm,
        emitProgress: false,
        aggregateMode: true,
        inline: true,
        topKOverride,
      });
    } catch (error) {
      return buildSourceFailureResult(query, source, error?.message || "Источник не ответил");
    }
  };

  updateAggregateProgress(0, totalSources, "Запускаю поиск по маркетплейсам");
  setStatus("Запускаю поиск по маркетплейсам...", "neutral");
  showSearchProgress({ label: "Подключаю маркетплейсы", value: 8 });

  const firstSource = orderedSources[0];
  const firstResult = await runAggregateSource(firstSource, {
    queryText: query,
    useLlm: true,
    topKOverride: state.searchMode === "deep" ? 30 : 18,
  });
  sourceResults.set(firstSource, firstResult);
  completedSources.push(firstSource);
  canonicalQuery = String(
    firstResult?.normalized_query?.display_query
    || firstResult?.normalized_query?.canonical_query
    || query,
  ).trim() || query;
  renderAggregateState(`Уточняю ${sourceLabel(firstSource)}`);

  const remainingSources = orderedSources.slice(1);
  if (remainingSources.length) {
    const tasks = remainingSources.map((source, index) => {
      const sourceTopK = state.searchMode === "deep"
        ? (source === "wildberries" ? 32 : source === "runet" ? 18 : 28)
        : (source === "wildberries" ? 18 : 14);
      return runAggregateSource(source, {
        delayMs: config.delays?.[source] ?? (index + 1) * 450,
        queryText: canonicalQuery,
        useLlm: false,
        topKOverride: sourceTopK,
      }).then((result) => ({ source, result }));
    });

    const pending = new Set(tasks);
    while (pending.size) {
      const settled = await Promise.race(
        [...pending].map((promise) => promise.then((payload) => ({ promise, payload }))),
      );
      pending.delete(settled.promise);
      const { source, result } = settled.payload;
      sourceResults.set(source, result);
      completedSources.push(source);
      renderAggregateState(
        pending.size
          ? `Добираю ${sourceLabel(source)}`
          : "Собираю итоговую витрину",
      );
    }
  }

  if (state.searchMode === "deep") {
    const weakSources = orderedSources.filter((source) => shouldRetrySourceResult(sourceResults.get(source), source, "deep"));
    if (weakSources.length) {
      showSearchProgress({
        label: weakSources.length === 1
          ? `Добираю ${sourceLabel(weakSources[0])}`
          : "Добираю недостающие карточки",
        value: 88,
      });
      updateAggregateProgress(totalSources, totalSources + weakSources.length, "Проверяю ещё больше карточек");
      const repaired = await repairAggregateSources(
        query,
        weakSources,
        [...sourceResults.values()],
        orderedSources,
        config,
        {
          search_id: aggregateSearchId,
          created_at: createdAt,
        },
      );
      sourceResults.clear();
      for (const sourceResult of repaired.sourceResults || []) {
        const source = sourceResult?.source_summaries?.[0]?.source;
        if (source) {
          sourceResults.set(source, sourceResult);
        }
      }
    }
  }

  const finalResult = {
    ...buildClientAggregateResult(
      query,
      orderedSources,
      [...sourceResults.values()],
      config.aggregateTopK || 30,
    ),
    search_id: aggregateSearchId,
    status: [...sourceResults.values()].some((result) => Array.isArray(result?.offers) && result.offers.length)
      ? "completed"
      : "failed",
    created_at: createdAt,
  };
  showSearchProgress({ label: "Витрина готова", value: 100 });
  updateAggregateProgress(totalSources, totalSources, "Поиск завершён");
  cacheResult(finalResult);
  return finalResult;
}

function renderSortControls() {
  if (state.mode === "web" && webElements.sortSelect) {
    webElements.sortSelect.value = state.sortBy;
  }

  if (state.mode === "telegram" && telegramElements.sortFilters) {
    telegramElements.sortFilters.innerHTML = SORT_OPTIONS.map((option) => `
      <button
        type="button"
        class="tg-sort-pill${state.sortBy === option.id ? " active" : ""}"
        data-sort="${option.id}"
        aria-pressed="${String(state.sortBy === option.id)}"
      >
        ${escapeHtml(option.label)}
      </button>
    `).join("");

    telegramElements.sortFilters.querySelectorAll("[data-sort]").forEach((button) => {
      button.addEventListener("click", () => {
        state.sortBy = button.dataset.sort || "relevance";
        renderSortControls();
        renderOffers();
        renderMarketOverview();
        updateResultMeta(state.currentResult);
        const selected = SORT_OPTIONS.find((option) => option.id === state.sortBy);
        setStatus(`Сортировка: ${selected?.label || "обновлена"}`, "neutral");
        scrollToResultsList();
      });
    });
  }
}

function renderSummary() {
  if (!elements.summary) return;
  const summaries = currentSummaryModels();
  if (!summaries.length) {
    elements.summary.innerHTML = `
      <article class="empty-state${state.mode === "telegram" ? " tg-empty" : ""}">
        <strong>Сводка появится после первого запроса.</strong>
        <p>${state.mode === "telegram"
          ? "Откройте боковую панель, введите товар и получите компактную выдачу."
          : "Введите товар в форму выше и запустите поиск по нужному товару."}</p>
      </article>
    `;
    return;
  }

  elements.summary.innerHTML = summaries.map((summary) => {
    const errorHtml = summary.errors?.length
      ? `<div class="summary-warning">${escapeHtml(summary.errors[0])}</div>`
      : "";
    const hasPriceRange = summary.min_price != null || summary.max_price != null || summary.avg_price != null || summary.median_price != null;
    const bodyHtml = summary.offers_found > 0 && hasPriceRange
      ? `
        <div class="summary-grid">
          <div><span>От</span><strong>${formatPrice(summary.min_price)}</strong></div>
          <div><span>До</span><strong>${formatPrice(summary.max_price)}</strong></div>
          <div><span>Средняя</span><strong>${formatPrice(summary.avg_price ?? summary.median_price)}</strong></div>
        </div>
      `
      : summary.offers_found > 0
        ? `<div class="summary-warning">Товар найден, цена уточняется</div>`
      : `<div class="summary-warning">Не найдено</div>`;
    return `
      <article class="summary-card">
        <div class="summary-head">
          <h3>${escapeHtml(sourceLabel(summary.source))}</h3>
          <strong class="summary-count">${summary.offers_found}</strong>
        </div>
        ${bodyHtml}
        ${errorHtml}
      </article>
    `;
  }).join("");
}

function sortOffers(offers) {
  const items = [...offers];
  const bestMatch = items.reduce((max, offer) => Math.max(max, displayMatchPercent(offer)), 0);
  const priceRelevantThreshold = Math.max(34, bestMatch - 28);
  const preferred = items.filter((offer) => displayMatchPercent(offer) >= priceRelevantThreshold);
  const deferred = items.filter((offer) => displayMatchPercent(offer) < priceRelevantThreshold);

  if (state.sortBy === "price_asc") {
    const sorted = preferred.sort((left, right) => {
      const priceDiff = (left.current_price ?? Number.MAX_SAFE_INTEGER) - (right.current_price ?? Number.MAX_SAFE_INTEGER);
      return priceDiff !== 0 ? priceDiff : compareClientOffers(left, right);
    });
    return [...sorted, ...deferred.sort(compareClientOffers)];
  }
  if (state.sortBy === "price_desc") {
    const sorted = preferred.sort((left, right) => {
      const priceDiff = (right.current_price ?? -1) - (left.current_price ?? -1);
      return priceDiff !== 0 ? priceDiff : compareClientOffers(left, right);
    });
    return [...sorted, ...deferred.sort(compareClientOffers)];
  }
  return items.sort(compareClientOffers);
}

function serializeOffer(offer) {
  return {
    source: offer.source,
    title: offer.title,
    url: offer.url,
    current_price: offer.current_price ?? null,
    currency: offer.currency || "RUB",
    image_url: offer.image_url || null,
    brand: offer.brand || offer.specs?.brand || null,
    in_stock: offer.in_stock ?? null,
    availability_text: offer.availability_text || null,
    delivery_text: offer.delivery_text || null,
    specs: offer.specs || {},
    snippet: offer.snippet || null,
    relevance_score: offer.relevance_score || 0,
    match_percent: offer.match_percent || null,
    market_hint: offer.market_hint || null,
  };
}

function compareKey(item) {
  return String(item?.url || "");
}

function favoriteKey(item) {
  return String(item?.offer_url || item?.url || "");
}

function isFavoriteOffer(offer) {
  const key = favoriteKey(offer);
  return state.favorites.some((item) => favoriteKey(item) === key);
}

function isComparedOffer(offer) {
  const key = compareKey(offer);
  return state.compare.some((item) => compareKey(item) === key);
}

function renderFacets() {
  // Один общий контейнер на обе оболочки.
  const container = document.querySelector("[data-role='facet-panel']");
  if (!container) return;
  const result = state.currentResult;
  const ready = result && (result.status === "completed" || result.status === "partial" || (result.offers || []).length);
  if (!ready) {
    container.hidden = true;
    container.innerHTML = "";
    return;
  }
  const facets = buildFacets();
  if (!facets.total) {
    container.hidden = true;
    container.innerHTML = "";
    return;
  }
  container.hidden = false;

  const activeFiltersCount = (
    (state.selectedSource ? 1 : 0)
    + (state.selectedBrand ? 1 : 0)
    + (state.selectedCategory ? 1 : 0)
    + (state.selectedSpec ? 1 : 0)
    + (state.stockOnly ? 1 : 0)
    + (typeof state.priceMin === "number" || typeof state.priceMax === "number" ? 1 : 0)
  );

  const chip = (label, count, active, attrs = {}) => {
    const attrsStr = Object.entries(attrs).map(([k, v]) => ` data-${k}="${escapeHtml(String(v))}"`).join("");
    return `<button type="button" class="facet-chip${active ? " is-active" : ""}"${attrsStr}>${escapeHtml(label)}${count != null ? ` <span class="facet-count">${count}</span>` : ""}</button>`;
  };

  const categoriesHtml = facets.categories.length
    ? `<div class="facet-group"><div class="facet-title">Категория</div><div class="facet-row">${
      facets.categories.map((cat) => chip(cat.label, cat.count, state.selectedCategory === cat.id, { facet: "category", value: cat.id })).join("")
    }</div></div>`
    : "";

  const brandsHtml = facets.brands.length
    ? `<div class="facet-group"><div class="facet-title">Бренд</div><div class="facet-row">${
      facets.brands.map(([brand, count]) => chip(brand, count, state.selectedBrand === brand, { facet: "brand", value: brand })).join("")
    }</div></div>`
    : "";

  const specsHtml = facets.specs.map(([key, values]) => `
    <div class="facet-group">
      <div class="facet-title">${escapeHtml(facetLabel(key))}</div>
      <div class="facet-row">${
        values.map(([value, count]) => chip(value, count, state.selectedSpec?.key === key && state.selectedSpec?.value === value, { facet: "spec", "spec-key": key, value })).join("")
      }</div>
    </div>
  `).join("");

  // Слайдер ценового диапазона (простой two-input).
  const priceRangeHtml = facets.priceMin != null && facets.priceMax != null && facets.priceMin !== facets.priceMax
    ? `
      <div class="facet-group facet-group--price">
        <div class="facet-title">Цена, ₽</div>
        <div class="facet-price">
          <input type="number" class="facet-price-input" data-facet="price-min" min="${facets.priceMin}" max="${facets.priceMax}" value="${state.priceMin ?? ""}" placeholder="${facets.priceMin}">
          <span>—</span>
          <input type="number" class="facet-price-input" data-facet="price-max" min="${facets.priceMin}" max="${facets.priceMax}" value="${state.priceMax ?? ""}" placeholder="${facets.priceMax}">
        </div>
      </div>
    `
    : "";

  const stockHtml = `
    <div class="facet-group facet-group--stock">
      <label class="facet-checkbox">
        <input type="checkbox" data-facet="stock-only" ${state.stockOnly ? "checked" : ""}>
        <span>Только в наличии</span>
      </label>
    </div>
  `;

  container.innerHTML = `
    <div class="facet-header">
      <strong>Уточнить</strong>
      ${activeFiltersCount ? `<button type="button" class="facet-reset" data-facet="reset">Сбросить (${activeFiltersCount})</button>` : ""}
    </div>
    ${stockHtml}
    ${priceRangeHtml}
    ${categoriesHtml}
    ${brandsHtml}
    ${specsHtml}
  `;

  // Обработчики
  container.querySelectorAll("button.facet-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const facet = btn.dataset.facet;
      const value = btn.dataset.value || "";
      if (facet === "category") {
        state.selectedCategory = state.selectedCategory === value ? null : value;
      } else if (facet === "brand") {
        state.selectedBrand = state.selectedBrand === value ? null : value;
      } else if (facet === "spec") {
        const key = btn.dataset.specKey || "";
        if (state.selectedSpec?.key === key && state.selectedSpec?.value === value) {
          state.selectedSpec = null;
        } else {
          state.selectedSpec = { key, value };
        }
      }
      renderFacets();
      renderOffers();
    });
  });
  container.querySelectorAll("input[data-facet='price-min'], input[data-facet='price-max']").forEach((input) => {
    input.addEventListener("change", () => {
      const minRaw = container.querySelector("input[data-facet='price-min']")?.value;
      const maxRaw = container.querySelector("input[data-facet='price-max']")?.value;
      state.priceMin = minRaw !== "" && !Number.isNaN(Number(minRaw)) ? Number(minRaw) : null;
      state.priceMax = maxRaw !== "" && !Number.isNaN(Number(maxRaw)) ? Number(maxRaw) : null;
      renderFacets();
      renderOffers();
    });
  });
  container.querySelector("input[data-facet='stock-only']")?.addEventListener("change", (event) => {
    state.stockOnly = Boolean(event.target.checked);
    renderFacets();
    renderOffers();
  });
  container.querySelector("[data-facet='reset']")?.addEventListener("click", () => {
    state.selectedSource = null;
    state.selectedBrand = null;
    state.selectedCategory = null;
    state.selectedSpec = null;
    state.stockOnly = false;
    state.priceMin = null;
    state.priceMax = null;
    renderSourceFilters();
    renderBrandFilters();
    renderFacets();
    renderOffers();
  });
}

function renderOffers() {
  renderFacets();
  if (!elements.offers) return;
  const allOffers = sortOffers(visibleOffers());
  if (state.currentResult?.status === "running" && !allOffers.length) {
    elements.offers.innerHTML = `
      <article class="empty-state${state.mode === "telegram" ? " tg-empty" : ""}">
        <strong>Подбираю предложения.</strong>
        <p>Уже собираю предложения по источникам. Карточки появятся сразу, как только хотя бы один маркетплейс вернёт результат.</p>
      </article>
    `;
    return;
  }

  if (!allOffers.length) {
    elements.offers.innerHTML = `
      <article class="empty-state${state.mode === "telegram" ? " tg-empty" : ""}">
        <strong>Пока нет предложений.</strong>
        <p>Уточните запрос или попробуйте другой вариант написания.</p>
      </article>
    `;
    return;
  }

  const visibleLimit = Math.max(6, state.offerDisplayLimit || 10);
  const offers = allOffers.slice(0, visibleLimit);
  const runningBanner = state.currentResult?.status === "running"
    ? `
      <article class="summary-warning offers-running-note">
        Собираю остальные предложения. Витрина уже обновляется по мере ответа маркетплейсов.
      </article>
    `
    : "";

  const cardsHtml = offers.map((offer) => {
    const ratingBadge = reviewOverlayLabel(offer);
    const imageHtml = offer.image_url
      ? `
        <div class="offer-media">
          ${ratingBadge ? `<span class="offer-rating-corner">${escapeHtml(ratingBadge)}</span>` : ""}
          <img
            src="${escapeHtml(proxyImageUrl(offer.image_url))}"
            alt="${escapeHtml(offer.title)}"
            loading="lazy"
            data-offer-image="true"
            data-fallback-label="${escapeHtml(sourceLabel(offer.source))}"
            data-original-src="${escapeHtml(offer.image_url)}"
          >
        </div>
      `
      : `
        <div class="offer-media placeholder">
          <span>Фото товара</span>
        </div>
      `;

    const domain = offerDomain(offer.url);
    const specs = filterDisplaySpecs(offer.specs).slice(0, state.mode === "telegram" ? 2 : 3);
    const specsHtml = specs.length
      ? `
        <div class="spec-list">
          ${specs.map(([key, value]) => `
            <span class="spec-pill">${escapeHtml(humanizeSpecKey(key))}: ${escapeHtml(value)}</span>
          `).join("")}
        </div>
      `
      : "";
    const { feedbacks } = reviewMetrics(offer);
    const reviewsHtml = feedbacks != null
      ? `<span class="info-pill neutral rating-pill">${escapeHtml(`${feedbacks} ${pluralize(feedbacks, "отзыв", "отзыва", "отзывов")}`)}</span>`
      : "";
    const deliveryHtml = offer.delivery_text
      ? `<span class="info-pill">${escapeHtml(offer.delivery_text)}</span>`
      : "";
    const availabilityHtml = offer.availability_text
      ? `<span class="info-pill ${offer.in_stock === false ? "danger" : "good"}">${escapeHtml(offer.availability_text)}</span>`
      : "";
    const brandHtml = offer.brand
      ? `<span class="info-pill neutral">${escapeHtml(offer.brand)}</span>`
      : "";
    const marketHtml = offer.market_hint
      ? `<span class="offer-market-badge" data-tone="${marketHintTone(offer.market_hint)}">${escapeHtml(offer.market_hint)}</span>`
      : "";
    const snippetHtml = offer.snippet
      ? `<p class="offer-snippet">${escapeHtml(String(offer.snippet).slice(0, state.mode === "telegram" ? 170 : 220))}</p>`
      : specs.length
        ? `<p class="offer-snippet">Краткие характеристики собраны автоматически из карточки источника.</p>`
      : "";
    return `
      <article class="offer-card${isFavoriteOffer(offer) ? " is-favorite" : ""}">
        ${imageHtml}
        <div class="offer-body">
          <div class="offer-top">
            <div class="offer-chip-row">
              <span class="chip">${escapeHtml(sourceLabel(offer.source))}</span>
              ${marketHtml}
            </div>
            <strong class="offer-price">${formatPrice(offer.current_price)}</strong>
          </div>
          <div class="offer-meta-row">
            ${domain ? `<span class="offer-domain">${escapeHtml(domain)}</span>` : ""}
            <span class="offer-domain subtle">Релевантность ${displayMatchPercent(offer)}%</span>
          </div>
          <h3>${escapeHtml(offer.title)}</h3>
          <div class="offer-info-row">
            ${brandHtml}
            ${reviewsHtml}
            ${availabilityHtml}
            ${deliveryHtml}
          </div>
          ${snippetHtml}
          ${specsHtml}
          <div class="offer-actions">
            <a href="${escapeHtml(offer.url)}" target="_blank" rel="noreferrer" data-source-link="${escapeHtml(offer.url)}">
              Открыть источник
            </a>
            <button
              type="button"
              class="offer-action-button offer-action-button--favorite${isFavoriteOffer(offer) ? " active" : ""}"
              data-favorite-url="${escapeHtml(offer.url)}"
            >
              ${isFavoriteOffer(offer) ? "В избранном" : "В избранное"}
            </button>
            <button
              type="button"
              class="offer-action-button${isComparedOffer(offer) ? " active" : ""}"
              data-compare-url="${escapeHtml(offer.url)}"
            >
              ${isComparedOffer(offer) ? "В сравнении" : "Сравнить"}
            </button>
          </div>
        </div>
      </article>
    `;
  }).join("");

  const moreHtml = allOffers.length > offers.length
    ? `
      <div class="offers-more">
        <button type="button" class="primary show-more-offers" data-show-more-offers="true">
          Показать ещё
        </button>
      </div>
    `
    : "";

  elements.offers.innerHTML = runningBanner + cardsHtml + moreHtml;
  wireOfferImageFallbacks();

  elements.offers.querySelectorAll("[data-source-link]").forEach((link) => {
    link.addEventListener("click", (event) => {
      const href = link.dataset.sourceLink;
      if (!href) return;
      if (state.mode === "telegram" && tg?.openLink) {
        event.preventDefault();
        tg.openLink(href, { try_instant_view: false });
      }
    });
  });

  elements.offers.querySelectorAll("[data-favorite-url]").forEach((button) => {
    button.addEventListener("click", async () => {
      const offer = allOffers.find((item) => item.url === button.dataset.favoriteUrl);
      if (!offer) return;
      button.classList.add("is-loading");
      try {
        await toggleFavorite(offer);
      } catch (error) {
        setStatus(`Не удалось обновить избранное: ${error.message}`, "danger");
      } finally {
        button.classList.remove("is-loading");
      }
    });
  });

  elements.offers.querySelectorAll("[data-compare-url]").forEach((button) => {
    button.addEventListener("click", () => {
      const offer = allOffers.find((item) => item.url === button.dataset.compareUrl);
      if (!offer) return;
      toggleCompare(offer);
    });
  });

  const showMoreButton = elements.offers.querySelector("[data-show-more-offers='true']");
  if (showMoreButton) {
    showMoreButton.addEventListener("click", () => {
      state.offerDisplayLimit += state.mode === "telegram" ? 8 : 10;
      if (state.mode !== "telegram") {
        state.offerDisplayLimit += 2;
      }
      renderOffers();
      renderMarketOverview();
      updateResultMeta(state.currentResult);
      markActiveJumpTarget("offers-panel");
    });
  }
}

function renderMarketOverview() {
  if (!elements.marketStats) return;
  const overview = currentViewMarketOverview();
  const alternatives = currentViewAlternativeSuggestions();
  const hasAlternatives = alternatives.length > 0;
  const hasFavorites = state.favorites.length > 0;
  const hasStats = Boolean(overview?.offers_priced);

  if (elements.alternativesCard) {
    elements.alternativesCard.hidden = !hasAlternatives;
    elements.alternativesCard.classList.toggle("is-hidden", !hasAlternatives);
  }

  if (elements.favoritesCard) {
    elements.favoritesCard.hidden = !hasFavorites;
    elements.favoritesCard.classList.toggle("is-hidden", !hasFavorites);
  }

  if (elements.marketPanel) {
    const panelVisible = hasStats || hasAlternatives;
    elements.marketPanel.hidden = !panelVisible;
    elements.marketPanel.classList.toggle("is-hidden", !panelVisible);
  }

  if (!hasStats) {
    elements.marketStats.innerHTML = `
      <article class="empty-state small">
        <strong>Цены ещё не собраны.</strong>
        <p>Когда в карточках появятся цены, здесь покажем диапазон и среднюю цену по текущей витрине.</p>
      </article>
    `;
  } else {
    elements.marketStats.innerHTML = `
      <article class="market-stat-card">
        <span>Диапазон</span>
        <strong>${formatPrice(overview.min_price)} - ${formatPrice(overview.max_price)}</strong>
      </article>
      <article class="market-stat-card">
        <span>Средняя</span>
        <strong>${formatPrice(overview.avg_price ?? overview.median_price)}</strong>
      </article>
      <article class="market-stat-card">
        <span>С ценой</span>
        <strong>${overview.offers_priced}</strong>
      </article>
    `;
  }

  if (elements.alternativesList) {
    if (!hasAlternatives) {
      elements.alternativesList.innerHTML = `
        <article class="empty-state small">
          <strong>Пока нет альтернатив.</strong>
          <p>Когда в текущей выдаче появятся подходящие более дешёвые варианты, они появятся здесь.</p>
        </article>
      `;
    } else {
      elements.alternativesList.innerHTML = alternatives.map((item) => `
        <button
          type="button"
          class="alternative-card"
          data-alt-query="${escapeHtml(item.query)}"
          data-alt-url="${escapeHtml(item.url || "")}"
        >
          ${item.image_url ? `<img class="alternative-image" src="${escapeHtml(proxyImageUrl(item.image_url))}" alt="${escapeHtml(item.query)}" loading="lazy">` : ""}
          <span class="alternative-label">${escapeHtml(item.label || "Альтернатива")}</span>
          <strong>${escapeHtml(item.query)}</strong>
          <span class="alternative-why">${escapeHtml(item.why || "Быстрый повторный поиск")}</span>
          ${item.brand ? `<span class="alternative-why">Бренд: ${escapeHtml(item.brand)}</span>` : ""}
        </button>
      `).join("");

      elements.alternativesList.querySelectorAll("[data-alt-query]").forEach((button) => {
        button.addEventListener("click", async () => {
          const query = button.dataset.altQuery || "";
          const href = button.dataset.altUrl || "";
          if (href) {
            if (state.mode === "telegram" && tg?.openLink) {
              tg.openLink(href, { try_instant_view: false });
            } else {
              window.open(href, "_blank", "noopener,noreferrer");
            }
            return;
          }
          if (!query) return;
          button.classList.add("is-loading");
          try {
            if (elements.query) {
              elements.query.value = query;
            }
            await createSearch(query);
          } catch (error) {
            setStatus(`Не удалось запустить поиск: ${error.message}`, "danger");
          } finally {
            button.classList.remove("is-loading");
          }
        });
      });
    }
  }

  syncDeferredSections();
}

function renderFavorites() {
  if (!elements.favoritesList) return;
  if (!state.favorites.length) {
    elements.favoritesList.innerHTML = `
      <article class="empty-state small">
        <strong>Избранное пусто.</strong>
        <p>Добавляйте понравившиеся карточки, чтобы вернуться к ним позже.</p>
      </article>
    `;
    return;
  }

  elements.favoritesList.innerHTML = state.favorites.slice(0, 8).map((item) => {
    const url = item.offer_url || item.url || "";
    const price = item.price ?? item.current_price ?? null;
    const image = item.image_url || item.metadata?.image_url || "";
    const marketHint = item.metadata?.market_hint || item.market_hint || "";
    return `
      <article class="favorite-card">
        ${image ? `<img src="${escapeHtml(proxyImageUrl(image))}" alt="${escapeHtml(item.title)}" loading="lazy">` : ""}
        <div class="favorite-body">
          <span class="chip">${escapeHtml(sourceLabel(item.source))}</span>
          ${marketHint ? `<span class="offer-market-badge" data-tone="${marketHintTone(marketHint)}">${escapeHtml(marketHint)}</span>` : ""}
          <strong>${escapeHtml(item.title)}</strong>
          <span class="history-meta">${formatPrice(price)}</span>
          <div class="favorite-actions">
            ${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer" data-source-link="${escapeHtml(url)}">Открыть</a>` : ""}
            <button type="button" class="offer-action-button" data-remove-favorite="${escapeHtml(url)}">Убрать</button>
          </div>
        </div>
      </article>
    `;
  }).join("");

  elements.favoritesList.querySelectorAll("[data-source-link]").forEach((link) => {
    link.addEventListener("click", (event) => {
      const href = link.dataset.sourceLink;
      if (!href) return;
      if (state.mode === "telegram" && tg?.openLink) {
        event.preventDefault();
        tg.openLink(href, { try_instant_view: false });
      }
    });
  });

  elements.favoritesList.querySelectorAll("[data-remove-favorite]").forEach((button) => {
    button.addEventListener("click", async () => {
      const item = state.favorites.find((entry) => favoriteKey(entry) === button.dataset.removeFavorite);
      if (!item) return;
      await removeFavorite(item);
    });
  });

  syncDeferredSections();
}

function renderCompare() {
  if (!elements.compareTable) return;
  if (!state.compare.length) {
    elements.compareTable.innerHTML = `
      <article class="empty-state small">
        <strong>Сравнение пусто.</strong>
        <p>Нажмите «Сравнить» на карточках, чтобы собрать до двух товаров в таблицу.</p>
      </article>
    `;
    return;
  }

  if (state.compare.length === 1) {
    const only = state.compare[0];
    elements.compareTable.innerHTML = `
      <article class="compare-single-card">
        ${only.image_url ? `<img class="compare-product-image" src="${escapeHtml(proxyImageUrl(only.image_url))}" alt="${escapeHtml(only.title)}" loading="lazy">` : ""}
        <span class="chip">${escapeHtml(sourceLabel(only.source))}</span>
        <strong>${escapeHtml(only.title)}</strong>
        <p>Добавьте ещё одну карточку для полноценного сравнения.</p>
        <button type="button" class="offer-action-button" data-remove-compare="${escapeHtml(only.url)}">Убрать из сравнения</button>
      </article>
    `;
  } else {
    const [left, right] = state.compare;
    const specKeys = [...new Set([
      ...Object.keys(left.specs || {}),
      ...Object.keys(right.specs || {}),
    ])].slice(0, 6);
    const rows = [
      ["Источник", sourceLabel(left.source), sourceLabel(right.source)],
      ["Цена", formatPrice(left.current_price), formatPrice(right.current_price)],
      ["Бренд", left.brand || "-", right.brand || "-"],
      ["Наличие", left.availability_text || "-", right.availability_text || "-"],
      ["Доставка", left.delivery_text || "-", right.delivery_text || "-"],
      ...specKeys.map((key) => [humanizeSpecKey(key), left.specs?.[key] || "-", right.specs?.[key] || "-"]),
    ];

    elements.compareTable.innerHTML = `
      <div class="compare-head-row">
        <article class="compare-product-card">
          ${left.image_url ? `<img class="compare-product-image" src="${escapeHtml(proxyImageUrl(left.image_url))}" alt="${escapeHtml(left.title)}" loading="lazy">` : ""}
          <span class="chip">${escapeHtml(sourceLabel(left.source))}</span>
          <strong>${escapeHtml(left.title)}</strong>
          <span class="history-meta">${formatPrice(left.current_price)} · ${escapeHtml(left.availability_text || "Статус не указан")}</span>
          <button type="button" class="offer-action-button" data-remove-compare="${escapeHtml(left.url)}">Убрать</button>
        </article>
        <article class="compare-product-card">
          ${right.image_url ? `<img class="compare-product-image" src="${escapeHtml(proxyImageUrl(right.image_url))}" alt="${escapeHtml(right.title)}" loading="lazy">` : ""}
          <span class="chip">${escapeHtml(sourceLabel(right.source))}</span>
          <strong>${escapeHtml(right.title)}</strong>
          <span class="history-meta">${formatPrice(right.current_price)} · ${escapeHtml(right.availability_text || "Статус не указан")}</span>
          <button type="button" class="offer-action-button" data-remove-compare="${escapeHtml(right.url)}">Убрать</button>
        </article>
      </div>
      <div class="compare-grid">
        ${rows.map(([label, leftValue, rightValue]) => `
          <div class="compare-row">
            <span class="compare-label">${escapeHtml(label)}</span>
            <div class="compare-value">
              <strong>${escapeHtml(leftValue)}</strong>
            </div>
            <div class="compare-value">
              <strong>${escapeHtml(rightValue)}</strong>
            </div>
          </div>
        `).join("")}
      </div>
    `;
  }

  elements.compareTable.querySelectorAll("[data-remove-compare]").forEach((button) => {
    button.addEventListener("click", () => {
      state.compare = state.compare.filter((item) => compareKey(item) !== button.dataset.removeCompare);
      writeCompare(state.compare);
      renderCompare();
      renderOffers();
    });
  });

  syncDeferredSections();
}

async function toggleFavorite(offer) {
  const key = favoriteKey(offer);
  const existing = state.favorites.find((item) => favoriteKey(item) === key);
  if (existing) {
    await removeFavorite(existing);
    return;
  }

  const record = {
    telegram_user_id: getTelegramUserId(),
    chat_id: getTelegramChatId(),
    canonical_query: state.currentResult?.normalized_query?.canonical_query || offer.title,
    source: offer.source,
    offer_url: offer.url,
    title: offer.title,
    image_url: offer.image_url || null,
    price: offer.current_price ?? null,
    currency: offer.currency || "RUB",
    metadata: {
      brand: offer.brand || null,
      market_hint: offer.market_hint || null,
      delivery_text: offer.delivery_text || null,
      availability_text: offer.availability_text || null,
    },
  };

  if (getTelegramUserId()) {
    await api("/api/v1/favorites", {
      method: "POST",
      body: JSON.stringify(record),
    });
    await syncFavoritesFromServer();
  } else {
    const nextItems = [record, ...readLocalFavorites().filter((item) => favoriteKey(item) !== key)].slice(0, 30);
    writeLocalFavorites(nextItems);
    state.favorites = nextItems;
  }

  renderFavorites();
  renderMarketOverview();
  renderOffers();
  syncDeferredSections();
  setStatus("Товар добавлен в избранное.", "success");
}

async function removeFavorite(item) {
  const key = favoriteKey(item);
  if (getTelegramUserId()) {
    await api(`/api/v1/favorites?telegram_user_id=${getTelegramUserId()}&offer_url=${encodeURIComponent(key)}`, {
      method: "DELETE",
    });
    await syncFavoritesFromServer();
  } else {
    const nextItems = readLocalFavorites().filter((entry) => favoriteKey(entry) !== key);
    writeLocalFavorites(nextItems);
    state.favorites = nextItems;
  }

  renderFavorites();
  renderMarketOverview();
  renderOffers();
  syncDeferredSections();
  setStatus("Товар убран из избранного.", "success");
}

function toggleCompare(offer) {
  const key = compareKey(offer);
  if (state.compare.some((item) => compareKey(item) === key)) {
    writeCompare(state.compare.filter((item) => compareKey(item) !== key));
  } else {
    const next = [...state.compare, serializeOffer(offer)].slice(-2);
    writeCompare(next);
  }
  renderCompare();
  renderOffers();
  syncDeferredSections();
}

async function subscribeCurrentSearch() {
  if (!state.currentResult || !getTelegramUserId()) {
    setStatus("Подписка на изменение цены доступна внутри Telegram.", "danger");
    return;
  }
  const pricedOffer = (state.currentResult.offers || []).find((offer) => offer.current_price != null) || null;
  await api("/api/v1/watchlist", {
    method: "POST",
    body: JSON.stringify({
      telegram_user_id: getTelegramUserId(),
      chat_id: getTelegramChatId(),
      query: state.currentResult.original_query,
      canonical_query: state.currentResult.normalized_query?.canonical_query || state.currentResult.original_query,
      last_search_id: state.currentResult.search_id,
      last_best_price: pricedOffer?.current_price ?? null,
      last_status: state.currentResult.status,
    }),
  });
  await syncWatchlistFromServer();
  renderWatchButtonState();
  setStatus("Подписка на цену включена. Уведомления придут в Telegram.", "success");
}

function renderHistory() {
  if (!elements.history) return;
  if (!state.history.length) {
    elements.history.innerHTML = "";
    updateHistoryToggle();
    setHistoryDropdown(false);
    return;
  }

  elements.history.innerHTML = `
    <div class="history-stack">
      ${state.history.map((item) => state.mode === "telegram"
    ? `
      <article class="history-card history-card-entry">
        <button
          type="button"
          class="history-card history-card-button"
          data-search-id="${escapeHtml(item.search_id)}"
        >
          <span class="history-time">${formatDate(item.created_at)}</span>
          <strong>${escapeHtml(item.query)}</strong>
          <span class="history-meta">
            ${escapeHtml(STATUS_LABELS[item.status] || item.status)} · ${item.offers_count || 0} предлож.
          </span>
        </button>
        <button
          type="button"
          class="history-delete-button"
          data-delete-search-id="${escapeHtml(item.search_id)}"
          aria-label="Удалить запрос"
          title="Удалить"
        >
          ×
        </button>
      </article>
    `
    : `
      <article class="history-card history-card-static history-card-entry">
        <span class="history-time">${formatDate(item.created_at)}</span>
        <strong>${escapeHtml(item.query)}</strong>
        <span class="history-meta">
          ${escapeHtml(STATUS_LABELS[item.status] || item.status)} · ${item.offers_count || 0} предлож.
        </span>
        <div class="history-actions">
          <button
            type="button"
            class="ghost subtle history-open-button"
            data-search-id="${escapeHtml(item.search_id)}"
          >
            Открыть результат
          </button>
          <button
            type="button"
            class="ghost subtle history-delete-button"
            data-delete-search-id="${escapeHtml(item.search_id)}"
            aria-label="Удалить запрос"
            title="Удалить"
          >
            ×
          </button>
        </div>
      </article>
    `
  ).join("")}
    </div>
    <div class="history-footer">
      <button type="button" class="ghost subtle history-clear-inline" data-history-clear>
        Очистить всё
      </button>
    </div>
  `;

  elements.history.querySelectorAll("[data-search-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      button.classList.add("is-loading");
      try {
        await loadResult(button.dataset.searchId, { closePanel: true });
      } catch (error) {
        setStatus(`Ошибка загрузки: ${error.message}`, "danger");
      } finally {
        button.classList.remove("is-loading");
      }
    });
  });

  elements.history.querySelectorAll("[data-delete-search-id]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const searchId = button.dataset.deleteSearchId || "";
      if (!searchId) return;
      button.disabled = true;
      try {
        await deleteHistoryEntry(searchId);
        setStatus("Запрос удалён из истории.", "neutral");
      } catch (error) {
        setStatus(`Не удалось удалить запрос: ${error.message}`, "danger");
        button.disabled = false;
      }
    });
  });

  elements.history.querySelectorAll("[data-history-clear]").forEach((button) => {
    button.addEventListener("click", async () => {
      const confirmed = window.confirm("Очистить всю историю запросов?");
      if (!confirmed) return;
      setButtonBusy(button, true, "Очистить всё", "Очищаю...");
      try {
        await clearHistory();
        setStatus("История очищена.", "success");
      } finally {
        setButtonBusy(button, false, "Очистить всё", "Очищаю...");
      }
    });
  });

  updateHistoryToggle();
  setHistoryDropdown(state.historyDropdownOpen);
}

function updateHistoryToggle() {
  if (state.mode !== "telegram" || !telegramElements.historyToggle) return;
  telegramElements.historyToggle.textContent = state.history.length
    ? `История · ${state.history.length > 9 ? "9+" : state.history.length}`
    : "История";
}

function updateResultMeta(result) {
  const allOffers = currentViewOffers();
  const visibleOffersList = currentDisplayedOffers();
  const count = visibleOffersList.length;
  const sourceCount = Array.isArray(result?.source_summaries)
    ? new Set(visibleOffersList.map((offer) => offer.source)).size
    : 0;
  const overview = currentViewMarketOverview();
  const range = overview?.min_price != null && overview?.max_price != null
    ? ` · ${formatPrice(overview.min_price)} - ${formatPrice(overview.max_price)}`
    : "";
  const visibleLabel = allOffers.length > count
    ? `${count} из ${allOffers.length} карточек`
    : `${count} ${pluralize(count, "карточка", "карточки", "карточек")}`;
  const label = sourceCount
    ? `${visibleLabel} · ${sourceCount} ${pluralize(sourceCount, "источник", "источника", "источников")}${range}`
    : `${visibleLabel}${range}`;
  if (elements.resultMeta) {
    elements.resultMeta.textContent = result?.status === "running"
      ? "Собираю предложения по маркетплейсам"
      : label;
  }
}

function applyResult(result, options = {}) {
  const interim = options.interim === true;
  state.currentResult = result;
  if (!interim) {
    resetOfferDisplayLimit();
  }
  cacheResult(result);
  if (!interim) {
    state.selectedSource = null;
    state.selectedBrand = null;
  }
  if (elements.badge) {
    elements.badge.textContent = result.normalized_query?.display_query || result.normalized_query?.canonical_query || result.original_query;
  }
  if (elements.resultStatus) {
    elements.resultStatus.textContent = STATUS_LABELS[result.status] || result.status;
  }
  if (elements.query) {
    elements.query.value = result.original_query;
  }
  renderQueryIntel(result);
  updateResultMeta(result);
  renderSummary();
  renderSourceFilters();
  renderOffers();
  renderBrandFilters();
  if (!interim) {
    renderMarketOverview();
    renderFavorites();
    renderCompare();
    renderWatchButtonState();
  } else if (Array.isArray(result?.offers) && result.offers.length) {
    renderWatchButtonState();
  }
  if (!interim && result.status !== "running") {
    pushHistory(result);
  }
  syncDeferredSections();
  if (!interim && state.mode === "web") {
    setActiveWebSection("offers-panel");
  }
  if (!interim && state.mode === "telegram") {
    setActiveTelegramTab("offers");
  }
}

function setActiveTelegramTab(tab) {
  if (state.mode !== "telegram") return;
  const mapping = {
    search: telegramElements.navSearch,
    history: telegramElements.navHistory,
    summary: telegramElements.navSummary,
    offers: telegramElements.navOffers,
    favorites: telegramElements.navFavorites,
  };
  Object.entries(mapping).forEach(([key, button]) => {
    if (!button) return;
    const active = key === tab;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  updateTelegramNavIndicator();
}

function updateJumpButtonsAvailability() {
  if (!webElements.sectionRail) return;
  webElements.sectionRail.querySelectorAll("[data-jump-target]").forEach((button) => {
    const targetId = button.dataset.jumpTarget || "";
    const section = targetId ? document.getElementById(targetId) : null;
    const enabled = Boolean(section && !section.hidden && !section.classList.contains("is-hidden"));
    button.disabled = !enabled;
    button.setAttribute("aria-disabled", String(!enabled));
    if (!enabled) {
      button.classList.remove("is-active");
      button.setAttribute("aria-pressed", "false");
    }
  });
}

function syncWebSectionTabs() {
  if (state.mode !== "web") return;
  const visiblePanels = WEB_SECTION_IDS
    .map((id) => document.getElementById(id))
    .filter((node) => node && !node.hidden && !node.classList.contains("is-hidden"));

  if (!visiblePanels.length) {
    markActiveJumpTarget("");
    return;
  }

  const nextActive = visiblePanels.some((node) => node.id === state.activeWebTab)
    ? state.activeWebTab
    : visiblePanels[0].id;

  state.activeWebTab = nextActive;

  visiblePanels.forEach((node) => {
    node.classList.toggle("web-tab-hidden", node.id !== nextActive);
  });

  WEB_SECTION_IDS
    .map((id) => document.getElementById(id))
    .filter(Boolean)
    .forEach((node) => {
      if (node.hidden || node.classList.contains("is-hidden")) {
        node.classList.remove("web-tab-hidden");
      }
    });

  markActiveJumpTarget(nextActive);
}

function markActiveJumpTarget(targetId) {
  if (!webElements.sectionRail) return;
  webElements.sectionRail.querySelectorAll("[data-jump-target]").forEach((button) => {
    const active = button.dataset.jumpTarget === targetId && !button.disabled;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function setActiveWebSection(targetId, { scroll = true } = {}) {
  if (state.mode !== "web" || !targetId) return;
  const section = document.getElementById(targetId);
  if (!section || section.hidden || section.classList.contains("is-hidden")) return;
  state.activeWebTab = targetId;
  syncWebSectionTabs();
  if (scroll) {
    (webElements.sectionRail || section).scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function updateTelegramNavIndicator() {
  if (state.mode !== "telegram") return;
  const container = telegramElements.navBar;
  const indicator = telegramElements.navIndicator;
  if (!container || !indicator) return;
  const activeButton = container.querySelector(".tg-bottom-item.is-active");
  if (!activeButton) return;
  const containerRect = container.getBoundingClientRect();
  const activeRect = activeButton.getBoundingClientRect();
  indicator.style.width = `${activeRect.width}px`;
  indicator.style.transform = `translateX(${activeRect.left - containerRect.left}px)`;
}

function wireOfferImageFallbacks() {
  if (!elements.offers) return;
  for (const image of elements.offers.querySelectorAll("img[data-offer-image='true']")) {
    image.onerror = () => {
      const originalSrc = image.dataset.originalSrc || "";
      if (originalSrc && image.src !== originalSrc && !image.dataset.triedOriginal) {
        image.dataset.triedOriginal = "true";
        image.src = originalSrc;
        return;
      }
      const media = image.closest(".offer-media");
      if (!media) return;
      media.classList.add("placeholder");
      media.innerHTML = `<span>${escapeHtml(image.dataset.fallbackLabel || "Изображение недоступно")}</span>`;
    };
  }
}

function scrollTelegramTo(node) {
  if (!node) return;
  node.scrollIntoView({ behavior: "smooth", block: "start" });
}

function openTelegramSearch() {
  setActiveTelegramTab("search");
  setTelegramDrawer(true);
  setHistoryPanel(false);
  telegramElements.query?.focus();
  setHistoryDropdown(true);
}

function openTelegramHistory() {
  setActiveTelegramTab("history");
  setTelegramDrawer(true);
  setHistoryPanel(true);
  telegramElements.query?.focus();
  scrollTelegramTo(telegramElements.historyBlock || telegramElements.history);
}

function showTelegramSummary() {
  setActiveTelegramTab("summary");
  setTelegramDrawer(false);
  setHistoryPanel(false);
  scrollTelegramTo(telegramElements.marketPanel || telegramElements.toolbar || telegramElements.summaryPanel);
}

function showTelegramOffers() {
  setActiveTelegramTab("offers");
  setTelegramDrawer(false);
  setHistoryPanel(false);
  scrollTelegramTo(telegramElements.offersPanel || elements.offers);
}

function showTelegramFavorites() {
  setActiveTelegramTab("favorites");
  setTelegramDrawer(false);
  setHistoryPanel(false);
  if (!state.favorites.length) {
    setStatus("В избранном пока пусто. Сначала добавьте товар из карточки.", "neutral");
  }
  scrollTelegramTo(telegramElements.favoritesCard);
}

async function loadResult(searchId, { closePanel = false } = {}) {
  setStatus("Загружаю результат...", "neutral");
  showSearchProgress({ label: "Загрузка результата", value: 40 });
  const cached = getCachedResult(searchId);
  const result = cached || await api(`/api/v1/search/${searchId}`);
  if (!cached) {
    cacheResult(result);
  }
  applyResult(result);
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("search_id", result.search_id);
  nextUrl.searchParams.delete("query");
  window.history.replaceState({}, "", nextUrl);
  setStatus(`Результат загружен: ${result.original_query}`, "success");
  if (state.mode === "web" && closePanel) {
    setDrawer(false);
  }
  if (state.mode === "telegram" && closePanel) {
    setTelegramDrawer(false);
    setHistoryPanel(false);
  }
  if (state.mode === "telegram") {
    setActiveTelegramTab("offers");
  }
  hideSearchProgress();
}

async function createSearch(query) {
  const sources = selectedSources();
  state.loading = true;
  resetOfferDisplayLimit();
  setButtonBusy(elements.submit, true, state.mode === "telegram" ? "Найти" : "Показать предложения", "Ищу...");
  setStatus(
    state.searchMode === "fast"
      ? "Быстрый поиск: сначала собираю лучшие предложения."
      : "Режим «Дольше»: проверяю источники подробнее.",
    "neutral",
  );
  showSearchProgress({ label: "Подготовка запроса", value: 8 });
  try {
    const result = sources.length > 1
      ? await createAggregateSearch(query, sources)
      : await createSingleSourceSearch(query, sources[0]);
    applyResult(result);
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set("search_id", result.search_id);
    nextUrl.searchParams.delete("query");
    window.history.replaceState({}, "", nextUrl);
    setStatus(
      sources.length > 1
        ? `Собрал предложения по ${sources.length} источникам.`
        : `Результат загружен: ${result.original_query}`,
      result.status === "failed" ? "danger" : "success",
    );
    if (state.mode === "web") {
      setDrawer(false);
    }
    if (state.mode === "telegram") {
      setTelegramDrawer(false);
      setHistoryPanel(false);
    }
    scrollToResultsList();
  } finally {
    state.loading = false;
    hideSearchProgress();
    setButtonBusy(elements.submit, false, state.mode === "telegram" ? "Найти" : "Показать предложения", "Ищу...");
  }
}

function attachSharedEvents() {
  if (elements.form && elements.query) {
    elements.form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const query = elements.query.value.trim();
      if (!query) return;
      setHistoryDropdown(false);
      try {
        await createSearch(query);
      } catch (error) {
        setStatus(`Ошибка поиска: ${error.message}`, "danger");
      }
    });

    elements.query.addEventListener("focus", () => {
      setHistoryDropdown(true);
    });

    elements.query.addEventListener("click", () => {
      setHistoryDropdown(true);
    });

    elements.query.addEventListener("input", () => {
      setHistoryDropdown(Boolean(elements.query.value.trim()) || state.history.length > 0);
    });
  }

  if (elements.clearHistory) {
    elements.clearHistory.addEventListener("click", async () => {
      const confirmed = window.confirm("Очистить историю запросов?");
      if (!confirmed) return;
      setButtonBusy(elements.clearHistory, true, "Очистить", "Очищаю...");
      try {
        await clearHistory();
        setStatus("История очищена.", "success");
      } finally {
        setButtonBusy(elements.clearHistory, false, "Очистить", "Очищаю...");
      }
    });
  }

  if (elements.includeRunet) {
    elements.includeRunet.addEventListener("change", () => {
      state.includeRunet = Boolean(elements.includeRunet.checked);
      if (state.includeRunet) {
        setStatus("Рунет-режим включён: поиск выйдет за пределы маркетплейсов, но может работать дольше.", "neutral");
      }
    });
  }

  elements.searchModes?.forEach((button) => {
    button.addEventListener("click", () => {
      setSearchMode(button.dataset.searchMode || "fast");
    });
  });

  if (webElements.themeToggle) {
    webElements.themeToggle.addEventListener("click", () => toggleTheme());
  }
  if (telegramElements.themeToggle) {
    telegramElements.themeToggle.addEventListener("click", () => toggleTheme());
  }

  document.querySelectorAll("[data-jump-target]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.disabled) return;
      const targetId = button.getAttribute("data-jump-target");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target || target.hidden) return;
      if (state.mode === "web") {
        setActiveWebSection(targetId);
        return;
      }
      markActiveJumpTarget(targetId);
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  if (elements.refreshFavorites) {
    elements.refreshFavorites.addEventListener("click", async () => {
      setButtonBusy(elements.refreshFavorites, true, "Обновить", "Обновляю...");
      try {
        await syncFavoritesFromServer();
        renderFavorites();
        setStatus("Избранное обновлено.", "success");
      } finally {
        setButtonBusy(elements.refreshFavorites, false, "Обновить", "Обновляю...");
      }
    });
  }

  if (elements.watchCurrent) {
    elements.watchCurrent.addEventListener("click", async () => {
      const idleText = elements.watchCurrent.textContent || (state.mode === "telegram" ? "Следить" : "Следить за ценой");
      setButtonBusy(elements.watchCurrent, true, idleText, "Сохраняю...");
      try {
        await subscribeCurrentSearch();
      } catch (error) {
        setStatus(`Не удалось включить подписку: ${error.message}`, "danger");
      } finally {
        elements.watchCurrent.classList.remove("is-loading");
        renderWatchButtonState();
      }
    });
  }

  document.addEventListener("click", (event) => {
    const target = event.target;
    const panel = elements.historyPanel;
    if (!panel || !elements.query) return;
    const insidePanel = panel.contains(target);
    const insideInput = elements.query.contains(target) || elements.query === target;
    if (!insidePanel && !insideInput) {
      setHistoryDropdown(false);
    }
  });
}

function attachWebEvents() {
  if (webElements.menuToggle) {
    webElements.menuToggle.addEventListener("click", () => {
      setDrawer(!state.drawerOpen);
    });
  }
  if (webElements.openSearch) {
    webElements.openSearch.addEventListener("click", () => {
      setDrawer(true);
      webElements.query?.focus();
    });
  }
  if (webElements.closeDrawer) {
    webElements.closeDrawer.addEventListener("click", () => setDrawer(false));
  }
  if (webElements.backdrop) {
    webElements.backdrop.addEventListener("click", () => setDrawer(false));
  }
  if (webElements.sortSelect) {
    webElements.sortSelect.addEventListener("change", () => {
      state.sortBy = webElements.sortSelect.value || "relevance";
      renderOffers();
      renderMarketOverview();
      updateResultMeta(state.currentResult);
      const selected = SORT_OPTIONS.find((option) => option.id === state.sortBy);
      setStatus(`Сортировка: ${selected?.label || "обновлена"}`, "neutral");
      scrollToResultsList();
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.drawerOpen) {
      setDrawer(false);
    }
  });
}

function attachTelegramEvents() {
  window.addEventListener("resize", () => updateTelegramNavIndicator());
  if (telegramElements.drawerToggle) {
    telegramElements.drawerToggle.addEventListener("click", () => {
      setTelegramDrawer(!state.telegramDrawerOpen);
    });
  }
  if (telegramElements.backdrop) {
    telegramElements.backdrop.addEventListener("click", () => setTelegramDrawer(false));
  }
  if (telegramElements.closeDrawer) {
    telegramElements.closeDrawer.addEventListener("click", () => setTelegramDrawer(false));
  }
  if (telegramElements.historyToggle) {
    telegramElements.historyToggle.addEventListener("click", () => {
      if (state.historyOpen && state.telegramDrawerOpen) {
        setHistoryPanel(false);
        setActiveTelegramTab("search");
        return;
      }
      openTelegramHistory();
    });
  }
  if (telegramElements.heroHistory) {
    telegramElements.heroHistory.addEventListener("click", () => openTelegramHistory());
  }
  if (telegramElements.heroOpenSearch) {
    telegramElements.heroOpenSearch.addEventListener("click", () => openTelegramSearch());
  }
  if (telegramElements.navSearch) {
    telegramElements.navSearch.addEventListener("click", () => openTelegramSearch());
  }
  if (telegramElements.navHistory) {
    telegramElements.navHistory.addEventListener("click", () => openTelegramHistory());
  }
  if (telegramElements.navSummary) {
    telegramElements.navSummary.addEventListener("click", () => showTelegramSummary());
  }
  if (telegramElements.navOffers) {
    telegramElements.navOffers.addEventListener("click", () => showTelegramOffers());
  }
  if (telegramElements.navFavorites) {
    telegramElements.navFavorites.addEventListener("click", () => showTelegramFavorites());
  }
  telegramElements.examples.forEach((button) => {
    button.addEventListener("click", async () => {
      const query = button.dataset.example || "";
      if (!query || !telegramElements.query) return;
      telegramElements.query.value = query;
      button.classList.add("is-active");
      try {
        await createSearch(query);
      } catch (error) {
        setStatus(`Ошибка поиска: ${error.message}`, "danger");
      } finally {
        window.setTimeout(() => button.classList.remove("is-active"), 180);
      }
    });
  });
}

function installPressFeedback() {
  const clearPressed = () => {
    document.querySelectorAll(".is-pressed").forEach((node) => node.classList.remove("is-pressed"));
  };

  document.addEventListener("pointerdown", (event) => {
    const target = event.target.closest("button, a, .history-card");
    if (target) {
      target.classList.add("is-pressed");
    }
  }, true);

  ["pointerup", "pointercancel", "dragstart", "scroll"].forEach((eventName) => {
    document.addEventListener(eventName, clearPressed, true);
  });
}

(async () => {
  applyTheme(state.theme);
  applyShellMode();
  installPressFeedback();
  hydrateResultCache();
  state.history = readHistory();
  state.compare = readCompare();
  await loadAppConfig();
  await syncHistoryFromServer();
  await syncFavoritesFromServer();
  await syncWatchlistFromServer();
  applyAppMode();
  attachSharedEvents();

  if (state.mode === "web") {
    attachWebEvents();
  } else {
    attachTelegramEvents();
  }

  renderSortControls();
  renderSearchModeControls();
  renderHistory();
  renderQueryIntel(state.currentResult);
  renderMarketOverview();
  renderBrandFilters();
  renderFavorites();
  renderCompare();
  renderSummary();
  renderOffers();
  renderSourceFilters();
  syncDeferredSections();
  if (state.mode === "telegram") {
    setActiveTelegramTab("search");
    window.requestAnimationFrame(() => updateTelegramNavIndicator());
  }

  const params = new URLSearchParams(window.location.search);
  const query = params.get("query");
  const searchId = params.get("search_id");

  try {
    if (query && elements.query) {
      elements.query.value = query;
      await createSearch(query);
    } else if (searchId) {
      await loadResult(searchId);
    } else {
      setStatus(
        state.mode === "telegram"
          ? "Нажмите «Открыть поиск» или кнопку с тремя полосками, чтобы начать поиск."
          : "Введите запрос в форму выше и запустите поиск по нужному товару.",
        "neutral",
      );
    }
  } catch (error) {
    setStatus(`Ошибка инициализации: ${error.message}`, "danger");
  }
})();
