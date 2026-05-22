import { SOURCE_LABELS, STATUS_LABELS } from "./constants.js";

export function mainKeyboard(miniAppUrl) {
  const keyboard = [
    [{ text: "Найти товар" }, { text: "История" }],
    [{ text: "Источники" }, { text: "Подписки" }],
  ];

  if (miniAppUrl) {
    keyboard.splice(1, 0, [{ text: "Open", web_app: { url: miniAppUrl } }]);
  }

  return {
    keyboard,
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: "Введите товар или используйте кнопки ниже",
  };
}

export function startKeyboard(miniAppUrl, siteAppUrl = "") {
  const row = [];
  if (miniAppUrl) {
    row.push({ text: "Открыть Mini App", web_app: { url: miniAppUrl } });
  }
  if (siteAppUrl) {
    row.push({ text: "Открыть сайт", url: siteAppUrl });
  }
  return {
    inline_keyboard: [
      row.length ? row : [{ text: "Mini App скоро будет доступен", callback_data: "noop" }],
    ],
  };
}

export function resultKeyboard(result, miniAppUrl) {
  const rows = [];
  if (miniAppUrl) {
    rows.push([{ text: "Open Mini App", web_app: { url: `${miniAppUrl}?search_id=${result.search_id}` } }]);
  }

  rows.push([{ text: "Следить за ценой", callback_data: `watch:${result.search_id}` }]);

  for (const [index, offer] of result.offers.slice(0, 2).entries()) {
    if (!String(offer.url || "").startsWith("http")) {
      continue;
    }
    rows.push([
      {
        text: `${index + 1}. ${SOURCE_LABELS[offer.source] || offer.source} • ${formatPrice(offer.current_price)}`,
        url: String(offer.url),
      },
    ]);
  }

  rows.push([{ text: "Повторить поиск", callback_data: `repeat:${result.search_id}` }]);
  return { inline_keyboard: rows };
}

export function historyKeyboard(items) {
  return {
    inline_keyboard: items.map((item) => [
      {
        text: `Повторить: ${String(item.query).slice(0, 24)}`,
        callback_data: `repeat:${item.search_id}`,
      },
    ]),
  };
}

export function watchlistKeyboard(items) {
  return {
    inline_keyboard: items.map((item) => [
      {
        text: `Остановить: ${String(item.query).slice(0, 20)}`,
        callback_data: `unwatch:${item.id}`,
      },
    ]),
  };
}

export async function telegramApi(env, method, payload, extra = {}) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      ...extra,
    },
  );

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Telegram ${method} failed: ${response.status} ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { ok: true, result: text };
  }
}

export async function setupTelegram(env, workerBaseUrl) {
  const miniAppUrl = `${workerBaseUrl.replace(/\/$/, "")}/miniapp`;
  const webhookUrl = `${workerBaseUrl}/api/v1/telegram/webhook`;

  await telegramApi(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Запуск и меню" },
      { command: "find", description: "Поиск товара" },
      { command: "history", description: "История запросов" },
      { command: "sources", description: "Источники" },
      { command: "watchlist", description: "Подписки на цены" },
    ],
  });

  await telegramApi(env, "setChatMenuButton", {
    menu_button: {
      type: "web_app",
      text: env.TELEGRAM_MENU_TEXT || "Open",
      web_app: { url: miniAppUrl },
    },
  });

  await telegramApi(env, "setWebhook", {
    url: webhookUrl,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET || "",
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
  });

  return { miniAppUrl, webhookUrl };
}

export async function sendText(env, chatId, text, options = {}) {
  return telegramApi(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...options,
  });
}

export async function answerCallback(env, callbackQueryId, text, showAlert = false) {
  return telegramApi(env, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text,
    show_alert: showAlert,
  });
}

export async function sendTyping(env, chatId) {
  return telegramApi(env, "sendChatAction", {
    chat_id: chatId,
    action: "typing",
  });
}

export function formatSearchSummary(result, miniAppUrl) {
  const sourceLines = result.source_summaries.map((summary) => {
    let line = `• <b>${escapeHtml(SOURCE_LABELS[summary.source] || summary.source)}</b>: ${summary.offers_found} предлож.`;
    if (summary.min_price != null) {
      line += ` • ${formatPrice(summary.min_price, "от ")}`;
    }
    if (summary.errors?.length) {
      line += `\n  <i>${escapeHtml(summary.errors[0])}</i>`;
    }
    return line;
  });

  const offerLines = result.offers.slice(0, 3).map((offer, index) => {
    const reasons = (offer.match_reasons || []).slice(0, 2).join(", ");
    const reasonPart = reasons ? ` • ${escapeHtml(reasons)}` : "";
    const matchPercent = Number.isFinite(Number(offer.match_percent))
      ? Math.max(12, Math.min(99, Math.round(Number(offer.match_percent))))
      : Math.max(18, Math.min(98, Math.round(Number(offer.relevance_score || 0) * 100)));
    return [
      `${index + 1}. <b>${escapeHtml(String(offer.title).slice(0, 100))}</b>`,
      `   ${SOURCE_LABELS[offer.source] || offer.source} • <b>${formatPrice(offer.current_price)}</b>`,
      `   Совпадение: ${matchPercent}%${reasonPart}`,
    ].join("\n");
  });

  const lines = [
    "<b>Результат поиска</b>",
    `<b>Запрос:</b> ${escapeHtml(result.original_query)}`,
    `<b>Нормализация:</b> <code>${escapeHtml(result.normalized_query?.canonical_query || result.original_query)}</code>`,
    `<b>Статус:</b> ${escapeHtml(STATUS_LABELS[result.status] || result.status)}`,
  ];

  if (result.market_overview?.offers_priced > 0) {
    lines.push(
      `<b>Рынок:</b> ${formatPrice(result.market_overview.min_price, "от ")}`
      + ` до ${formatPrice(result.market_overview.max_price)}`
      + ` • средняя ${formatPrice(result.market_overview.avg_price)}`,
    );
  }

  lines.push("", "<b>Сводка по источникам</b>", ...sourceLines);

  if (offerLines.length) {
    lines.push("", "<b>Лучшие предложения</b>", ...offerLines);
  } else {
    lines.push("", "<b>Предложения пока не получены.</b>", "Попробуйте уточнить запрос или повторить его позже.");
  }

  if (!miniAppUrl) {
    lines.push("", "<i>Mini App не настроен. Проверьте Cloudflare Worker URL и Telegram menu button.</i>");
  }

  return lines.join("\n");
}

export function welcomeText() {
  return (
    "<b>NNDPPI готов к работе.</b>\n"
    + "Ниже есть два сценария входа:\n"
    + "• <b>Mini App</b> — быстрый мобильный поиск, история и карточки внутри Telegram\n"
    + "• <b>Сайт</b> — полноценная рабочая страница для широкого просмотра на большом экране\n\n"
    + "По умолчанию поиск идёт только по <b>Яндекс Маркету</b>, <b>Ozon</b> и <b>Wildberries</b>."
  );
}

export function searchHintText() {
  return (
    "<b>Как искать</b>\n"
    + "Просто отправьте название товара одним сообщением.\n\n"
    + "<b>Примеры:</b>\n"
    + "• <code>ножи для кухни</code>\n"
    + "• <code>ноутбук lenovo 16gb ssd</code>\n"
    + "• <code>термопринтер этикеток xprinter</code>"
  );
}

export function sourcesText() {
  return (
    "<b>Источники в строгом режиме</b>\n"
    + "1. Яндекс Маркет\n"
    + "2. Ozon\n"
    + "3. Wildberries\n\n"
    + "<i>Дополнительные ресурсы Рунета сейчас отключены по умолчанию, чтобы не попадали лишние карточки.</i>"
  );
}

export function subscriptionsText(items) {
  if (!items.length) {
    return (
      "<b>Подписок пока нет.</b>\n"
      + "Сделайте поиск и нажмите <b>Следить за ценой</b>, чтобы Worker проверял цену каждые 30 минут."
    );
  }

  const lines = ["<b>Активные подписки</b>"];
  for (const [index, item] of items.entries()) {
    const price = item.last_best_price != null ? formatPrice(item.last_best_price) : "цена ещё не собрана";
    lines.push(
      `${index + 1}. ${escapeHtml(item.query)}\n   ${price} • ${item.enabled ? "активна" : "остановлена"}`,
    );
  }
  return lines.join("\n");
}

export function historyText(items) {
  if (!items.length) {
    return "<b>История пока пустая.</b>\nСделайте первый запрос, и он появится здесь.";
  }

  const lines = ["<b>Последние запросы</b>"];
  for (const [index, item] of items.entries()) {
    lines.push(
      `${index + 1}. ${escapeHtml(item.query)}\n   ${escapeHtml(STATUS_LABELS[item.status] || item.status)} • ${item.offers_count || 0} предлож.`,
    );
  }
  return lines.join("\n");
}

export function formatPrice(value, prefix = "") {
  if (value == null || Number.isNaN(Number(value))) {
    return "цена не найдена";
  }
  return `${prefix}${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Number(value))} ₽`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
