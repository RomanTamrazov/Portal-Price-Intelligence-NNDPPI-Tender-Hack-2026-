const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();
tg?.setHeaderColor?.("#edf4ef");
tg?.setBackgroundColor?.("#edf4ef");

const STORAGE_KEY = "portal-price-miniapp-history-v2";

const SOURCE_LABELS = {
  yandex_market: "Яндекс Маркет",
  ozon: "Ozon",
  wildberries: "Wildberries",
  runet: "Рунет",
};

const STATUS_LABELS = {
  completed: "Готово",
  partial: "Частично готово",
  failed: "Нужна повторная попытка",
  running: "В обработке",
};

const state = {
  selectedSource: null,
  currentResult: null,
  drawerOpen: false,
  history: [],
};

const elements = {
  form: document.getElementById("search-form"),
  query: document.getElementById("query"),
  status: document.getElementById("status"),
  history: document.getElementById("history-list"),
  summary: document.getElementById("summary-list"),
  offers: document.getElementById("offers-list"),
  filters: document.getElementById("source-filters"),
  badge: document.getElementById("query-badge"),
  resultStatus: document.getElementById("result-status"),
  menuToggle: document.getElementById("menu-toggle"),
  openSearch: document.getElementById("open-search"),
  closeDrawer: document.getElementById("close-drawer"),
  drawer: document.getElementById("search-drawer"),
  backdrop: document.getElementById("drawer-backdrop"),
  clearHistory: document.getElementById("clear-history"),
};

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

function humanizeReason(reason) {
  const mapping = {
    title_match: "совпадение названия",
    lemma_match: "совпадение по леммам",
    price_cluster: "цена близка к рынку",
    price_outlier: "ценовой выброс",
    "attribute:brand": "совпадение бренда",
    "attribute:model": "совпадение модели",
    "attribute:size": "совпадение характеристик",
  };
  return mapping[reason] || reason.replace("attribute:", "");
}

function setStatus(message, tone = "neutral") {
  elements.status.textContent = message;
  elements.status.dataset.tone = tone;
}

function setDrawer(open) {
  state.drawerOpen = open;
  elements.drawer.classList.toggle("is-open", open);
  elements.backdrop.hidden = !open;
  elements.menuToggle.setAttribute("aria-expanded", String(open));
  elements.drawer.setAttribute("aria-hidden", String(!open));
}

function readHistory() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeHistory(items) {
  state.history = items;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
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

function clearHistory() {
  writeHistory([]);
  renderHistory();
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (!headers.has("Content-Type") && options.body) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, {
    ...options,
    headers,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || `HTTP ${response.status}`);
  }

  if (response.status === 204) {
    return null;
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  return response.text();
}

function renderFilters() {
  const sources = state.currentResult?.source_summaries ?? [];
  elements.filters.innerHTML = "";

  const createButton = (label, source = null) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `filter-pill${(state.selectedSource === source || (!state.selectedSource && source === null)) ? " active" : ""}`;
    button.textContent = label;
    button.addEventListener("click", () => {
      state.selectedSource = source;
      renderFilters();
      renderOffers();
    });
    elements.filters.appendChild(button);
  };

  createButton("Все");
  sources.forEach((summary) => createButton(sourceLabel(summary.source), summary.source));
}

function renderSummary() {
  const summaries = state.currentResult?.source_summaries ?? [];
  if (!summaries.length) {
    elements.summary.innerHTML = `
      <article class="empty-state">
        <strong>Сводка появится после поиска.</strong>
        <p>Откройте меню слева, введите товар и сервис соберёт предложения по источникам.</p>
      </article>
    `;
    return;
  }

  elements.summary.innerHTML = summaries
    .map((summary) => {
      const errorHtml = summary.errors?.length
        ? `<div class="summary-warning">${escapeHtml(summary.errors[0])}</div>`
        : "";

      return `
        <article class="summary-card">
          <div class="summary-head">
            <span class="chip">${escapeHtml(sourceLabel(summary.source))}</span>
            <strong>${summary.offers_found}</strong>
          </div>
          <h3>${escapeHtml(sourceLabel(summary.source))}</h3>
          <div class="summary-grid">
            <div>
              <span>От</span>
              <strong>${formatPrice(summary.min_price)}</strong>
            </div>
            <div>
              <span>До</span>
              <strong>${formatPrice(summary.max_price)}</strong>
            </div>
            <div>
              <span>Средняя</span>
              <strong>${formatPrice(summary.avg_price)}</strong>
            </div>
            <div>
              <span>Лучшая</span>
              <strong>${formatPrice(summary.best_price)}</strong>
            </div>
          </div>
          ${errorHtml}
        </article>
      `;
    })
    .join("");
}

function renderOffers() {
  const offers = (state.currentResult?.offers ?? []).filter(
    (offer) => !state.selectedSource || offer.source === state.selectedSource,
  );

  if (!offers.length) {
    elements.offers.innerHTML = `
      <article class="empty-state">
        <strong>Пока нет предложений.</strong>
        <p>Попробуйте уточнить запрос или открыть другой источник через новый поиск.</p>
      </article>
    `;
    return;
  }

  elements.offers.innerHTML = offers
    .map((offer) => {
      const imageHtml = offer.image_url
        ? `
          <div class="offer-media">
            <img src="${escapeHtml(offer.image_url)}" alt="${escapeHtml(offer.title)}" loading="lazy">
          </div>
        `
        : "";

      const specs = Object.entries(offer.specs || {}).slice(0, 3);
      const specsHtml = specs.length
        ? `
          <div class="spec-list">
            ${specs
              .map(
                ([key, value]) => `
                  <span class="spec-pill">
                    ${escapeHtml(key)}: ${escapeHtml(value)}
                  </span>
                `,
              )
              .join("")}
          </div>
        `
        : "";

      const reasons = (offer.match_reasons || []).slice(0, 2).map(humanizeReason).join(", ");
      const reasonsHtml = reasons
        ? `<p class="offer-reasons">${escapeHtml(reasons)}</p>`
        : `<p class="offer-reasons">эвристический матчинг</p>`;

      return `
        <article class="offer-card">
          ${imageHtml}
          <div class="offer-body">
            <div class="offer-top">
              <span class="chip">${escapeHtml(sourceLabel(offer.source))}</span>
              <strong class="offer-price">${formatPrice(offer.current_price)}</strong>
            </div>
            <h3>${escapeHtml(offer.title)}</h3>
            <p class="offer-score">Релевантность ${(offer.relevance_score * 100).toFixed(0)}%</p>
            ${reasonsHtml}
            ${specsHtml}
            <div class="offer-actions">
              <a href="${escapeHtml(offer.url)}" target="_blank" rel="noreferrer">Открыть источник</a>
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderHistory() {
  if (!state.history.length) {
    elements.history.innerHTML = `
      <article class="empty-state small">
        <strong>История пуста.</strong>
        <p>После первого запроса здесь появятся быстрые переходы к результатам.</p>
      </article>
    `;
    return;
  }

  elements.history.innerHTML = state.history
    .map(
      (item) => `
        <button
          type="button"
          class="history-card"
          data-search-id="${escapeHtml(item.search_id)}"
        >
          <span class="history-time">${formatDate(item.created_at)}</span>
          <strong>${escapeHtml(item.query)}</strong>
          <span class="history-meta">
            ${escapeHtml(STATUS_LABELS[item.status] || item.status)} · ${item.offers_count || 0} предлож.
          </span>
        </button>
      `,
    )
    .join("");

  elements.history.querySelectorAll("[data-search-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      try {
        await loadResult(button.dataset.searchId, { closeDrawer: true });
      } catch (error) {
        setStatus(`Ошибка загрузки: ${error.message}`, "danger");
      }
    });
  });
}

function applyResult(result) {
  state.currentResult = result;
  state.selectedSource = null;
  elements.badge.textContent = result.normalized_query?.canonical_query || result.original_query;
  elements.resultStatus.textContent = STATUS_LABELS[result.status] || result.status;
  renderSummary();
  renderFilters();
  renderOffers();
  pushHistory(result);
}

async function loadResult(searchId, { closeDrawer = false } = {}) {
  setStatus("Загружаю результат...", "neutral");
  const result = await api(`/api/v1/search/${searchId}`);
  applyResult(result);
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("search_id", result.search_id);
  nextUrl.searchParams.delete("query");
  window.history.replaceState({}, "", nextUrl);
  setStatus(`Результат загружен: ${result.original_query}`, "success");
  if (closeDrawer) {
    setDrawer(false);
  }
}

async function createSearch(query) {
  const payload = {
    query,
    top_k: 12,
    use_llm: true,
  };

  if (tg?.initDataUnsafe?.user?.id) {
    payload.telegram_user_id = tg.initDataUnsafe.user.id;
  }

  setStatus("Ищу предложения по источникам...", "neutral");
  const job = await api("/api/v1/search", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  await loadResult(job.search_id, { closeDrawer: true });
}

elements.menuToggle.addEventListener("click", () => {
  setDrawer(!state.drawerOpen);
});

elements.openSearch.addEventListener("click", () => {
  setDrawer(true);
  elements.query.focus();
});

elements.closeDrawer.addEventListener("click", () => {
  setDrawer(false);
});

elements.backdrop.addEventListener("click", () => {
  setDrawer(false);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.drawerOpen) {
    setDrawer(false);
  }
});

elements.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = elements.query.value.trim();
  if (!query) return;

  try {
    await createSearch(query);
  } catch (error) {
    setStatus(`Ошибка поиска: ${error.message}`, "danger");
  }
});

elements.clearHistory.addEventListener("click", () => {
  const confirmed = window.confirm("Очистить историю запросов на этом устройстве?");
  if (!confirmed) return;
  clearHistory();
  setStatus("История очищена.", "success");
});

(async () => {
  state.history = readHistory();
  renderHistory();
  renderSummary();
  renderOffers();
  renderFilters();

  const params = new URLSearchParams(window.location.search);
  const query = params.get("query");
  const searchId = params.get("search_id");

  try {
    if (query) {
      elements.query.value = query;
      await createSearch(query);
    } else if (searchId) {
      await loadResult(searchId);
    } else {
      setStatus("Откройте меню слева и начните поиск.", "neutral");
    }
  } catch (error) {
    setStatus(`Ошибка инициализации: ${error.message}`, "danger");
  }
})();
