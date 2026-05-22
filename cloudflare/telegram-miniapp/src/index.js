import { DEFAULT_SOURCE_ORDER, SOURCE_ORDER } from "./lib/constants.js";
import {
  createSearchJob,
  clearHistory,
  cleanupOldSearches,
  deleteHistoryItem,
  deleteFavorite,
  disableWatchSubscription,
  getSearchResult,
  listHistory,
  listFavorites,
  listWatchSubscriptions,
  updateWatchAfterRun,
  upsertFavorite,
  upsertWatchSubscription,
} from "./lib/storage.js";
import { debugMarketplaceSource, debugRunetSource, debugSourceProbe, runSearch } from "./lib/search.js";
import {
  answerCallback,
  formatSearchSummary,
  historyKeyboard,
  historyText,
  mainKeyboard,
  resultKeyboard,
  searchHintText,
  sendText,
  sendTyping,
  setupTelegram,
  startKeyboard,
  sourcesText,
  subscriptionsText,
  watchlistKeyboard,
  welcomeText,
} from "./lib/telegram.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const publicBaseUrl = String(env.PUBLIC_BASE_URL || url.origin).replace(/\/$/, "");
    const miniAppUrl = `${publicBaseUrl}/miniapp`;
    const siteAppUrl = `${publicBaseUrl}/app`;

    if ((url.pathname === "/miniapp" || url.pathname === "/miniapp/") && request.method === "GET") {
      return env.ASSETS.fetch(new Request(new URL("/miniapp.html", url.origin), request));
    }

    if ((url.pathname === "/app" || url.pathname === "/app/") && request.method === "GET") {
      return env.ASSETS.fetch(new Request(new URL("/app.html", url.origin), request));
    }

    if (url.pathname === "/api/v1/health") {
      return jsonResponse({
        status: "ok",
        time: new Date().toISOString(),
        mode: "cloudflare-worker",
      });
    }

    if (url.pathname === "/api/v1/app-config") {
      return jsonResponse({
        public_site_url: publicBaseUrl,
        site_app_url: siteAppUrl,
        miniapp_url: miniAppUrl,
        bot_username: env.TELEGRAM_BOT_USERNAME || "NNDPPI_bot",
        telegram_bot_url: `https://t.me/${env.TELEGRAM_BOT_USERNAME || "NNDPPI_bot"}`,
      });
    }

    if (url.pathname === "/api/v1/image" && request.method === "GET") {
      return handleImageProxy(url, env);
    }

    if (url.pathname === "/api/v1/source-probe" && request.method === "GET") {
      return handleSourceProbe(url, env);
    }

    if (url.pathname === "/api/v1/source-debug" && request.method === "GET") {
      return handleSourceDebug(url, env);
    }

    if (url.pathname === "/api/v1/runet-debug" && request.method === "GET") {
      return handleRunetDebug(url, env);
    }

    if (url.pathname === "/api/v1/search" && request.method === "POST") {
      return handleSearchCreate(request, env, ctx);
    }

    if (url.pathname.startsWith("/api/v1/search/") && request.method === "GET") {
      return handleSearchGet(url, env);
    }

    if (url.pathname === "/api/v1/history" && request.method === "GET") {
      return handleHistoryGet(url, env);
    }

    if (url.pathname === "/api/v1/history" && request.method === "DELETE") {
      return handleHistoryDelete(request, url, env);
    }

    if (url.pathname === "/api/v1/watchlist" && request.method === "GET") {
      return handleWatchlistGet(url, env);
    }

    if (url.pathname === "/api/v1/watchlist" && request.method === "POST") {
      return handleWatchlistUpsert(request, env);
    }

    if (url.pathname === "/api/v1/favorites" && request.method === "GET") {
      return handleFavoritesGet(url, env);
    }

    if (url.pathname === "/api/v1/favorites" && request.method === "POST") {
      return handleFavoritesUpsert(request, env);
    }

    if (url.pathname === "/api/v1/favorites" && request.method === "DELETE") {
      return handleFavoritesDelete(request, url, env);
    }

    if (url.pathname === "/api/v1/admin/setup-telegram" && request.method === "POST") {
      return handleTelegramSetup(request, env, publicBaseUrl);
    }

    if (url.pathname === "/api/v1/telegram/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx, publicBaseUrl);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledTasks(controller, env));
  },
};

async function handleSearchCreate(request, env, ctx) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!payload?.query || String(payload.query).trim().length < 2) {
    return jsonResponse({ error: "Query is too short" }, 400);
  }

  const searchId = crypto.randomUUID();
  await createSearchJob(env, {
    search_id: searchId,
    telegram_user_id: payload.telegram_user_id ?? null,
    chat_id: payload.telegram_chat_id ?? null,
    query: String(payload.query || "").trim(),
    canonical_query: String(payload.query || "").trim(),
    status: "running",
    offers_count: 0,
  });

  const requestedSourceValues = Array.isArray(payload.sources)
    ? payload.sources
    : (payload.source ? [payload.source] : []);
  const requestedSources = SOURCE_ORDER.filter((source) => requestedSourceValues.includes(source));
  const requestedTopK = Math.max(1, Number(payload.top_k || 0) || 0);
  const requestedMode = String(payload.search_mode || "").toLowerCase();
  const shouldForceAsync =
    payload.await_response === true
    && (
      requestedMode === "deep"
      || requestedSources.length !== 1
      || requestedTopK > 24
      // Runet всегда форсим в async — CPU-budget request worker'а нестабилен
      // для retailer-обходов и HTML-парсинга длинных поисковых страниц.
      || requestedSources[0] === "runet"
    );

  if (payload.await_response === true && !shouldForceAsync) {
    try {
      const result = await runSearch(env, payload, {
        search_id: searchId,
        precreated: true,
      });
      return jsonResponse(result);
    } catch {
      const failed = await getSearchResult(env, searchId);
      if (failed) {
        return jsonResponse(failed);
      }
      return jsonResponse({
        search_id: searchId,
        status: "failed",
        original_query: String(payload.query || "").trim(),
        normalized_query: {
          original_query: String(payload.query || "").trim(),
          corrected_query: String(payload.query || "").trim(),
          canonical_query: String(payload.query || "").trim(),
          tokens: [],
          lemmas: [],
          synonyms: [],
          negative_terms: [],
          expected_attributes: {},
        },
        source_summaries: [],
        offers: [],
        errors: ["Поиск завершился с ошибкой"],
        timings: {},
        created_at: new Date().toISOString(),
      });
    }
  }

  ctx.waitUntil(
    runSearch(env, payload, {
      search_id: searchId,
      precreated: true,
    }).catch(() => null),
  );

  return jsonResponse({
    search_id: searchId,
    status: "running",
  });
}

async function handleSourceProbe(url, env) {
  const query = String(url.searchParams.get("query") || "").trim();
  if (query.length < 2) {
    return jsonResponse({ error: "Query is too short" }, 400);
  }
  const result = await debugSourceProbe(env, query);
  return jsonResponse(result);
}

async function handleSourceDebug(url, env) {
  const query = String(url.searchParams.get("query") || "").trim();
  const source = String(url.searchParams.get("source") || "").trim();
  const productUrl = String(url.searchParams.get("product_url") || "").trim();
  if (query.length < 2) {
    return jsonResponse({ error: "Query is too short" }, 400);
  }
  if (!["ozon", "yandex_market"].includes(source)) {
    return jsonResponse({ error: "Unsupported source" }, 400);
  }
  const result = await debugMarketplaceSource(env, source, query, productUrl);
  return jsonResponse(result);
}

async function handleRunetDebug(url, env) {
  const query = String(url.searchParams.get("query") || "").trim();
  if (query.length < 2) {
    return jsonResponse({ error: "Query is too short" }, 400);
  }
  const result = await debugRunetSource(env, query);
  return jsonResponse(result);
}

async function handleSearchGet(url, env) {
  const searchId = url.pathname.split("/").pop();
  const result = await getSearchResult(env, searchId);
  if (!result) {
    return jsonResponse({ error: "Search not found" }, 404);
  }
  return jsonResponse(result);
}

async function handleHistoryGet(url, env) {
  const telegramUserId = parseNullableInt(url.searchParams.get("telegram_user_id"));
  const limit = clamp(Number(url.searchParams.get("limit") || 10), 1, 30);
  const items = await listHistory(env, { telegramUserId, limit });
  return jsonResponse(items);
}

async function handleHistoryDelete(request, url, env) {
  const telegramUserId = parseNullableInt(
    url.searchParams.get("telegram_user_id") || request.headers.get("x-telegram-user-id"),
  );
  if (telegramUserId == null) {
    return jsonResponse({ error: "telegram_user_id is required" }, 400);
  }
  const searchId = String(url.searchParams.get("search_id") || "").trim();
  if (searchId) {
    await deleteHistoryItem(env, telegramUserId, searchId);
    return jsonResponse({ ok: true, deleted: searchId });
  }
  await clearHistory(env, telegramUserId);
  return jsonResponse({ ok: true });
}

async function handleWatchlistGet(url, env) {
  const telegramUserId = parseNullableInt(url.searchParams.get("telegram_user_id"));
  const limit = clamp(Number(url.searchParams.get("limit") || 20), 1, 50);
  if (telegramUserId == null) {
    return jsonResponse([]);
  }
  const items = await listWatchSubscriptions(env, { telegramUserId, limit });
  return jsonResponse(items);
}

async function handleWatchlistUpsert(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const telegramUserId = parseNullableInt(payload.telegram_user_id);
  const query = String(payload.query || "").trim();
  if (telegramUserId == null || !query) {
    return jsonResponse({ error: "telegram_user_id and query are required" }, 400);
  }

  await upsertWatchSubscription(env, {
    telegram_user_id: telegramUserId,
    chat_id: parseNullableInt(payload.chat_id) ?? telegramUserId,
    query,
    canonical_query: payload.canonical_query ?? query,
    last_search_id: payload.last_search_id ?? null,
    last_best_price: payload.last_best_price ?? null,
    last_status: payload.last_status ?? "completed",
    last_checked_at: new Date().toISOString(),
  });

  return jsonResponse({ ok: true });
}

async function handleFavoritesGet(url, env) {
  const telegramUserId = parseNullableInt(url.searchParams.get("telegram_user_id"));
  const limit = clamp(Number(url.searchParams.get("limit") || 40), 1, 80);
  const items = await listFavorites(env, { telegramUserId, limit });
  return jsonResponse(items);
}

async function handleFavoritesUpsert(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const telegramUserId = parseNullableInt(payload.telegram_user_id);
  const offerUrl = String(payload.offer_url || "").trim();
  const title = String(payload.title || "").trim();
  const source = String(payload.source || "").trim();
  if (telegramUserId == null || !offerUrl || !title || !source) {
    return jsonResponse({ error: "telegram_user_id, offer_url, title, source are required" }, 400);
  }

  await upsertFavorite(env, {
    telegram_user_id: telegramUserId,
    chat_id: parseNullableInt(payload.chat_id),
    canonical_query: payload.canonical_query ?? null,
    source,
    offer_url: offerUrl,
    title,
    image_url: payload.image_url ?? null,
    price: payload.price ?? null,
    currency: payload.currency ?? "RUB",
    metadata: payload.metadata ?? {},
  });
  return jsonResponse({ ok: true });
}

async function handleFavoritesDelete(request, url, env) {
  let body = {};
  try {
    if (request.headers.get("content-length") !== "0") {
      body = await request.json();
    }
  } catch {
    body = {};
  }
  const telegramUserId = parseNullableInt(
    body.telegram_user_id ?? url.searchParams.get("telegram_user_id"),
  );
  const offerUrl = String(body.offer_url || url.searchParams.get("offer_url") || "").trim();
  if (telegramUserId == null || !offerUrl) {
    return jsonResponse({ error: "telegram_user_id and offer_url are required" }, 400);
  }
  await deleteFavorite(env, { telegramUserId, offerUrl });
  return jsonResponse({ ok: true });
}

async function handleTelegramSetup(request, env, origin) {
  if (!isAuthorizedAdmin(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const result = await setupTelegram(env, origin);
  return jsonResponse({
    ok: true,
    ...result,
  });
}

async function handleTelegramWebhook(request, env, ctx, origin) {
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET || "";
  const actualSecret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (expectedSecret && actualSecret !== expectedSecret) {
    return jsonResponse({ error: "Forbidden" }, 403);
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid Telegram payload" }, 400);
  }

  ctx.waitUntil(processTelegramUpdate(update, env, origin));
  return jsonResponse({ ok: true });
}

async function processTelegramUpdate(update, env, origin) {
  const miniAppUrl = `${origin.replace(/\/$/, "")}/miniapp`;
  const siteAppUrl = `${origin.replace(/\/$/, "")}/app`;
  const miniAppSearchUrl = (query = "") => {
    if (!query) return miniAppUrl;
    return `${miniAppUrl}?query=${encodeURIComponent(query)}`;
  };
  const siteSearchUrl = (query = "") => {
    if (!query) return siteAppUrl;
    return `${siteAppUrl}?query=${encodeURIComponent(query)}`;
  };

  if (update.message?.text) {
    const message = update.message;
    const chatId = message.chat?.id;
    const telegramUserId = message.from?.id ?? null;
    const text = String(message.text || "").trim();
    const lower = text.toLowerCase();

    if (lower === "/start" || lower.startsWith("/start ")) {
      await sendText(env, chatId, welcomeText(), {
        reply_markup: startKeyboard(miniAppUrl, siteAppUrl),
      });
      return;
    }

    if (lower.startsWith("/find")) {
      const query = text.slice(5).trim();
      if (!query) {
        await sendText(env, chatId, searchHintText(), {
          reply_markup: mainKeyboard(miniAppUrl),
        });
        return;
      }
      await sendText(env, chatId, `Откройте Mini App, я уже подготовил запрос: <b>${escapeHtml(query)}</b>`, {
        reply_markup: startKeyboard(miniAppSearchUrl(query), siteSearchUrl(query)),
      });
      return;
    }

    if (lower === "/history" || text === "История") {
      const items = await listHistory(env, { telegramUserId, limit: 5 });
      await sendText(env, chatId, historyText(items), {
        reply_markup: items.length ? historyKeyboard(items) : mainKeyboard(miniAppUrl),
      });
      return;
    }

    if (lower === "/sources" || text === "Источники") {
      await sendText(env, chatId, sourcesText(), {
        reply_markup: mainKeyboard(miniAppUrl),
      });
      return;
    }

    if (lower === "/watchlist" || text === "Подписки") {
      const items = await listWatchSubscriptions(env, { telegramUserId, limit: 10 });
      await sendText(env, chatId, subscriptionsText(items), {
        reply_markup: items.length ? watchlistKeyboard(items) : mainKeyboard(miniAppUrl),
      });
      return;
    }

    if (text === "Найти товар") {
      await sendText(env, chatId, searchHintText(), {
        reply_markup: mainKeyboard(miniAppUrl),
      });
      return;
    }

    if (text === "Open") {
      await sendText(env, chatId, "Откройте Mini App кнопкой ниже или через menu button рядом со строкой ввода.", {
        reply_markup: startKeyboard(miniAppUrl, siteAppUrl),
      });
      return;
    }

    await sendText(env, chatId, `Откройте Mini App, чтобы посмотреть карточки по запросу <b>${escapeHtml(text)}</b>.`, {
      reply_markup: startKeyboard(miniAppSearchUrl(text), siteSearchUrl(text)),
    });
    return;
  }

  if (update.callback_query) {
    const callback = update.callback_query;
    const data = String(callback.data || "");
    const chatId = callback.message?.chat?.id;
    const telegramUserId = callback.from?.id ?? null;

    if (data.startsWith("repeat:")) {
      const searchId = data.split(":")[1];
      const result = await getSearchResult(env, searchId);
      if (!result) {
        await answerCallback(env, callback.id, "Запрос не найден", true);
        return;
      }
      await answerCallback(env, callback.id, "Повторяю поиск");
      await executeTelegramSearch(env, {
        chatId,
        telegramUserId,
        query: result.original_query,
        miniAppUrl,
      });
      return;
    }

    if (data.startsWith("watch:")) {
      const searchId = data.split(":")[1];
      const result = await getSearchResult(env, searchId);
      if (!result || telegramUserId == null || chatId == null) {
        await answerCallback(env, callback.id, "Не удалось добавить подписку", true);
        return;
      }

      const bestOffer = result.offers.find((offer) => offer.current_price != null) || null;
      await upsertWatchSubscription(env, {
        telegram_user_id: telegramUserId,
        chat_id: chatId,
        query: result.original_query,
        canonical_query: result.normalized_query?.canonical_query || result.original_query,
        last_search_id: result.search_id,
        last_best_price: bestOffer?.current_price ?? null,
        last_status: result.status,
        last_checked_at: new Date().toISOString(),
      });

      await answerCallback(env, callback.id, "Подписка включена");
      await sendText(
        env,
        chatId,
        "Подписка на цену включена. Worker будет перепроверять этот запрос каждые 30 минут по расписанию Cloudflare.",
        { reply_markup: mainKeyboard(miniAppUrl) },
      );
      return;
    }

    if (data.startsWith("unwatch:")) {
      const subscriptionId = Number(data.split(":")[1]);
      await disableWatchSubscription(env, subscriptionId, telegramUserId);
      await answerCallback(env, callback.id, "Подписка отключена");
      if (chatId != null) {
        const items = await listWatchSubscriptions(env, { telegramUserId, limit: 10 });
        await sendText(env, chatId, subscriptionsText(items), {
          reply_markup: items.length ? watchlistKeyboard(items) : mainKeyboard(miniAppUrl),
        });
      }
    }
  }
}

async function executeTelegramSearch(env, { chatId, telegramUserId, query, miniAppUrl }) {
  await sendTyping(env, chatId);
  const result = await runSearch(
    env,
    {
      query,
      top_k: 24,
      telegram_user_id: telegramUserId,
      use_llm: true,
      sources: DEFAULT_SOURCE_ORDER,
    },
    {
      chat_id: chatId,
    },
  );

  await sendText(env, chatId, formatSearchSummary(result, miniAppUrl), {
    reply_markup: resultKeyboard(result, miniAppUrl),
  });
}

async function runScheduledTasks(_controller, env) {
  if (!isMoscowExecutionWindow(new Date(), env)) {
    return;
  }

  await cleanupOldSearches(env, Number(env.SEARCH_RETENTION_DAYS || 14));

  const limit = clamp(Number(env.CRON_MAX_SUBSCRIPTIONS || 6), 1, 20);
  const items = await listWatchSubscriptions(env, { limit, enabledOnly: true });
  for (const item of items) {
    if (!item.chat_id) {
      continue;
    }

    try {
      const result = await runSearch(
        env,
        {
          query: item.query,
          top_k: 8,
          telegram_user_id: item.telegram_user_id,
          use_llm: true,
          sources: DEFAULT_SOURCE_ORDER,
        },
        {
          chat_id: item.chat_id,
        },
      );

      const bestOffer = result.offers.find((offer) => offer.current_price != null) || null;
      const currentBestPrice = bestOffer?.current_price ?? null;
      const shouldNotify = (
        item.last_best_price == null
          || item.last_status !== result.status
          || currentBestPrice == null
          || currentBestPrice !== item.last_best_price
      );

      await updateWatchAfterRun(env, item.id, {
        last_search_id: result.search_id,
        last_best_price: currentBestPrice,
        last_status: result.status,
        last_checked_at: new Date().toISOString(),
      });

      if (shouldNotify) {
        const bestLine = bestOffer
          ? `Лучшая цена сейчас: <b>${bestOffer.current_price.toLocaleString("ru-RU")} ₽</b> • ${escapeHtml(bestOffer.title)}`
          : "Лучшая цена пока не найдена.";
        await sendText(
          env,
          item.chat_id,
          [
            "<b>Автообновление цены</b>",
            `<b>Запрос:</b> ${escapeHtml(item.query)}`,
            bestLine,
            `Статус: ${escapeHtml(result.status)}`,
          ].join("\n"),
          {
            reply_markup: resultKeyboard(result, `${String(env.PUBLIC_BASE_URL || "").replace(/\/$/, "")}/miniapp`),
          },
        );
      }
    } catch (error) {
      await updateWatchAfterRun(env, item.id, {
        last_search_id: item.last_search_id,
        last_best_price: item.last_best_price,
        last_status: "failed",
        last_checked_at: new Date().toISOString(),
      });
      await sendText(
        env,
        item.chat_id,
        `<b>Автопроверка цены не удалась</b>\n${escapeHtml(item.query)}\n<i>${escapeHtml(String(error.message || error))}</i>`,
      );
    }
  }
}

async function handleImageProxy(url, env) {
  const target = url.searchParams.get("url");
  if (!target) {
    return new Response("Missing url", { status: 400 });
  }

  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    return new Response("Invalid url", { status: 400 });
  }

  if (!["http:", "https:"].includes(targetUrl.protocol)) {
    return new Response("Unsupported protocol", { status: 400 });
  }

  const mode = String(url.searchParams.get("mode") || "").toLowerCase();
  const refererForImage = env.PUBLIC_BASE_URL || url.origin;

  if (mode === "og") {
    const resolved = await resolveOgImage(targetUrl, env);
    if (!resolved) {
      return new Response("Image unavailable", { status: 502 });
    }
    targetUrl = resolved;
  }

  const response = await fetch(targetUrl.toString(), {
    headers: {
      "user-agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
      ),
      accept: "image/avif,image/webp,image/*,*/*;q=0.8",
      referer: `${targetUrl.protocol}//${targetUrl.host}/`,
    },
    cf: {
      cacheTtl: 60 * 60 * 24,
      cacheEverything: true,
    },
  });

  if (!response.ok) {
    return new Response("Image unavailable", { status: 502 });
  }

  const contentType = response.headers.get("content-type") || "image/jpeg";
  if (!contentType.toLowerCase().startsWith("image/")) {
    return new Response("Image unavailable", { status: 502 });
  }
  return new Response(response.body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": "public, max-age=86400",
    },
  });
}

async function resolveOgImage(pageUrl, env) {
  try {
    const response = await fetch(pageUrl.toString(), {
      headers: {
        "user-agent": (
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
          + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "accept-language": "ru-RU,ru;q=0.9,en;q=0.8",
        referer: env.PUBLIC_BASE_URL || `${pageUrl.protocol}//${pageUrl.host}/`,
      },
      cf: {
        cacheTtl: 60 * 60 * 12,
        cacheEverything: true,
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) {
      return null;
    }
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
      return null;
    }
    const buffer = await response.arrayBuffer();
    const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer.slice(0, 256 * 1024));
    const patterns = [
      /<meta[^>]+property=["']og:image:secure_url["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+name=["']image["'][^>]+content=["']([^"']+)["']/i,
      /<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i,
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match?.[1]) {
        try {
          return new URL(match[1], pageUrl);
        } catch {
          continue;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function isMoscowExecutionWindow(date, env) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value || 0);
  const minute = Number(parts.find((part) => part.type === "minute")?.value || 0);

  if (![0, 30].includes(minute)) {
    return false;
  }

  const hoursSetting = String(env.CRON_MOSCOW_HOURS || "*").trim();
  if (hoursSetting === "*" || !hoursSetting) {
    return true;
  }

  const allowedHours = new Set(
    hoursSetting
      .split(",")
      .map((item) => Number(item.trim()))
      .filter((value) => Number.isInteger(value) && value >= 0 && value <= 23),
  );
  return allowedHours.has(hour);
}

function isAuthorizedAdmin(request, env) {
  const token = env.ADMIN_TOKEN || "";
  if (!token) {
    return false;
  }
  return request.headers.get("x-admin-token") === token;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function parseNullableInt(value) {
  if (value == null || value === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
