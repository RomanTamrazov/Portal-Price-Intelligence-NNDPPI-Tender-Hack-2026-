export async function createSearchJob(env, payload) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `
      INSERT INTO search_jobs (
        id, telegram_user_id, chat_id, query, canonical_query, status,
        normalized_json, source_summaries_json, offers_json, errors_json,
        timings_json, extra_json, offers_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  )
    .bind(
      payload.search_id,
      payload.telegram_user_id ?? null,
      payload.chat_id ?? null,
      payload.query,
      payload.canonical_query ?? null,
      payload.status ?? "running",
      stringify(payload.normalized_query ?? null),
      stringify(payload.source_summaries ?? []),
      stringify(payload.offers ?? []),
      stringify(payload.errors ?? []),
      stringify(payload.timings ?? {}),
      stringify(payload.extra ?? {}),
      payload.offers_count ?? 0,
      now,
      now,
    )
    .run();
}

export async function saveSearchResult(env, result, meta = {}) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `
      UPDATE search_jobs
      SET telegram_user_id = COALESCE(?, telegram_user_id),
          chat_id = COALESCE(?, chat_id),
          canonical_query = ?,
          status = ?,
          normalized_json = ?,
          source_summaries_json = ?,
          offers_json = ?,
          errors_json = ?,
          timings_json = ?,
          extra_json = ?,
          offers_count = ?,
          updated_at = ?
      WHERE id = ?
    `,
  )
    .bind(
      meta.telegram_user_id ?? null,
      meta.chat_id ?? null,
      result.normalized_query?.canonical_query ?? null,
      result.status,
      stringify(result.normalized_query),
      stringify(result.source_summaries || []),
      stringify(result.offers || []),
      stringify(result.errors || []),
      stringify(result.timings || {}),
      stringify({
        market_overview: result.market_overview || null,
        alternative_suggestions: result.alternative_suggestions || [],
      }),
      Array.isArray(result.offers) ? result.offers.length : 0,
      now,
      result.search_id,
    )
    .run();
}

export async function markSearchFailed(env, searchId, query, errorText, meta = {}) {
  const result = {
    search_id: searchId,
    status: "failed",
    original_query: query,
    normalized_query: {
      original_query: query,
      corrected_query: query,
      canonical_query: query,
      tokens: [],
      lemmas: [],
      synonyms: [],
      negative_terms: [],
      expected_attributes: {
        brand: null,
        model: null,
        color: null,
        material: null,
        size: null,
        quantity: null,
        keywords: [],
        numeric: {},
      },
    },
    source_summaries: [],
    offers: [],
    errors: [errorText],
    timings: meta.timings || {},
    created_at: meta.created_at || new Date().toISOString(),
  };

  await saveSearchResult(env, result, meta);
}

export async function getSearchResult(env, searchId) {
  const row = await env.DB.prepare(
    `
      SELECT
        id,
        query,
        canonical_query,
        status,
        normalized_json,
        source_summaries_json,
        offers_json,
        errors_json,
        timings_json,
        extra_json,
        created_at
      FROM search_jobs
      WHERE id = ?
      LIMIT 1
    `,
  )
    .bind(searchId)
    .first();

  if (!row) {
    return null;
  }

  const normalized = parseJson(row.normalized_json, {});
  const extra = parseJson(row.extra_json, {});
  return {
    search_id: row.id,
    status: row.status,
    original_query: row.query,
    normalized_query: {
      original_query: normalized.original_query || row.query,
      corrected_query: normalized.corrected_query || row.query,
      canonical_query: normalized.canonical_query || row.canonical_query || row.query,
      tokens: normalized.tokens || [],
      lemmas: normalized.lemmas || [],
      synonyms: normalized.synonyms || [],
      negative_terms: normalized.negative_terms || [],
      expected_attributes: normalized.expected_attributes || {
        brand: null,
        model: null,
        color: null,
        material: null,
        size: null,
        quantity: null,
        keywords: [],
        numeric: {},
      },
    },
    source_summaries: parseJson(row.source_summaries_json, []),
    offers: parseJson(row.offers_json, []),
    errors: parseJson(row.errors_json, []),
    timings: parseJson(row.timings_json, {}),
    market_overview: extra.market_overview || null,
    alternative_suggestions: extra.alternative_suggestions || [],
    created_at: row.created_at,
  };
}

export async function getSearchMeta(env, searchId) {
  return env.DB.prepare(
    `
      SELECT id, telegram_user_id, chat_id, query, canonical_query, status, offers_count, created_at
      FROM search_jobs
      WHERE id = ?
      LIMIT 1
    `,
  )
    .bind(searchId)
    .first();
}

export async function listHistory(env, { limit = 10, telegramUserId = null } = {}) {
  if (telegramUserId == null) {
    return [];
  }

  const result = await env.DB.prepare(
    `
      SELECT
        id AS search_id,
        query,
        canonical_query,
        status,
        created_at,
        offers_count
      FROM search_jobs
      WHERE telegram_user_id = ?
      ORDER BY datetime(created_at) DESC
      LIMIT ?
    `,
  )
    .bind(telegramUserId, limit)
    .all();

  return result.results || [];
}

export async function clearHistory(env, telegramUserId) {
  await env.DB.prepare("DELETE FROM search_jobs WHERE telegram_user_id = ?")
    .bind(telegramUserId)
    .run();
}

export async function deleteHistoryItem(env, telegramUserId, searchId) {
  await env.DB.prepare(
    "DELETE FROM search_jobs WHERE telegram_user_id = ? AND id = ?",
  )
    .bind(telegramUserId, searchId)
    .run();
}

export async function upsertWatchSubscription(env, payload) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `
      INSERT INTO watch_subscriptions (
        telegram_user_id,
        chat_id,
        query,
        canonical_query,
        enabled,
        last_search_id,
        last_best_price,
        last_status,
        last_checked_at,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(telegram_user_id, query)
      DO UPDATE SET
        chat_id = excluded.chat_id,
        canonical_query = excluded.canonical_query,
        enabled = 1,
        last_search_id = excluded.last_search_id,
        last_best_price = excluded.last_best_price,
        last_status = excluded.last_status,
        last_checked_at = excluded.last_checked_at,
        updated_at = excluded.updated_at
    `,
  )
    .bind(
      payload.telegram_user_id,
      payload.chat_id,
      payload.query,
      payload.canonical_query ?? null,
      payload.last_search_id ?? null,
      payload.last_best_price ?? null,
      payload.last_status ?? null,
      payload.last_checked_at ?? null,
      now,
      now,
    )
    .run();
}

export async function listWatchSubscriptions(env, { telegramUserId = null, limit = 20, enabledOnly = true } = {}) {
  let statement;
  if (telegramUserId == null) {
    statement = env.DB.prepare(
      `
        SELECT *
        FROM watch_subscriptions
        WHERE (? = 0 OR enabled = 1)
        ORDER BY datetime(updated_at) ASC
        LIMIT ?
      `,
    ).bind(enabledOnly ? 1 : 0, limit);
  } else {
    statement = env.DB.prepare(
      `
        SELECT *
        FROM watch_subscriptions
        WHERE telegram_user_id = ?
          AND (? = 0 OR enabled = 1)
        ORDER BY datetime(updated_at) DESC
        LIMIT ?
      `,
    ).bind(telegramUserId, enabledOnly ? 1 : 0, limit);
  }

  const result = await statement.all();
  return result.results || [];
}

export async function disableWatchSubscription(env, subscriptionId, telegramUserId = null) {
  if (telegramUserId == null) {
    await env.DB.prepare(
      "UPDATE watch_subscriptions SET enabled = 0, updated_at = ? WHERE id = ?",
    )
      .bind(new Date().toISOString(), subscriptionId)
      .run();
    return;
  }

  await env.DB.prepare(
    `
      UPDATE watch_subscriptions
      SET enabled = 0, updated_at = ?
      WHERE id = ? AND telegram_user_id = ?
    `,
  )
    .bind(new Date().toISOString(), subscriptionId, telegramUserId)
    .run();
}

export async function getWatchSubscription(env, subscriptionId) {
  return env.DB.prepare("SELECT * FROM watch_subscriptions WHERE id = ? LIMIT 1")
    .bind(subscriptionId)
    .first();
}

export async function getWatchByQuery(env, telegramUserId, query) {
  return env.DB.prepare(
    `
      SELECT *
      FROM watch_subscriptions
      WHERE telegram_user_id = ? AND query = ?
      LIMIT 1
    `,
  )
    .bind(telegramUserId, query)
    .first();
}

export async function updateWatchAfterRun(env, subscriptionId, payload) {
  await env.DB.prepare(
    `
      UPDATE watch_subscriptions
      SET last_search_id = ?,
          last_best_price = ?,
          last_status = ?,
          last_checked_at = ?,
          updated_at = ?
      WHERE id = ?
    `,
  )
    .bind(
      payload.last_search_id ?? null,
      payload.last_best_price ?? null,
      payload.last_status ?? null,
      payload.last_checked_at ?? null,
      new Date().toISOString(),
      subscriptionId,
    )
    .run();
}

export async function cleanupOldSearches(env, days = 14) {
  await env.DB.prepare(
    `
      DELETE FROM search_jobs
      WHERE datetime(created_at) < datetime('now', ?)
    `,
  )
    .bind(`-${days} day`)
    .run();
}

export async function getCachedSourceOffers(env, {
  canonicalQuery,
  source,
  limit = 24,
  maxAgeHours = 72,
} = {}) {
  if (!canonicalQuery || !source) {
    return [];
  }

  const result = await env.DB.prepare(
    `
      SELECT offers_json
      FROM search_jobs
      WHERE canonical_query = ?
        AND offers_count > 0
        AND datetime(updated_at) >= datetime('now', ?)
      ORDER BY datetime(updated_at) DESC
      LIMIT 12
    `,
  )
    .bind(canonicalQuery, `-${Number(maxAgeHours || 72)} hour`)
    .all();

  const collected = [];
  for (const row of result.results || []) {
    const offers = parseJson(row.offers_json, []);
    if (!Array.isArray(offers) || !offers.length) {
      continue;
    }
    for (const offer of offers) {
      if (offer?.source === source) {
        collected.push(offer);
      }
    }
    if (collected.length >= limit) {
      break;
    }
  }

  return collected.slice(0, limit);
}

export async function listFavorites(env, { telegramUserId, limit = 40 } = {}) {
  if (telegramUserId == null) {
    return [];
  }

  const result = await env.DB.prepare(
    `
      SELECT
        id,
        telegram_user_id,
        chat_id,
        canonical_query,
        source,
        offer_url,
        title,
        image_url,
        price,
        currency,
        metadata_json,
        created_at,
        updated_at
      FROM favorite_items
      WHERE telegram_user_id = ?
      ORDER BY datetime(updated_at) DESC
      LIMIT ?
    `,
  )
    .bind(telegramUserId, limit)
    .all();

  return (result.results || []).map((item) => ({
    ...item,
    metadata: parseJson(item.metadata_json, {}),
  }));
}

export async function upsertFavorite(env, payload) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `
      INSERT INTO favorite_items (
        telegram_user_id,
        chat_id,
        canonical_query,
        source,
        offer_url,
        title,
        image_url,
        price,
        currency,
        metadata_json,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(telegram_user_id, offer_url)
      DO UPDATE SET
        chat_id = excluded.chat_id,
        canonical_query = excluded.canonical_query,
        source = excluded.source,
        title = excluded.title,
        image_url = excluded.image_url,
        price = excluded.price,
        currency = excluded.currency,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `,
  )
    .bind(
      payload.telegram_user_id,
      payload.chat_id ?? null,
      payload.canonical_query ?? null,
      payload.source,
      payload.offer_url,
      payload.title,
      payload.image_url ?? null,
      payload.price ?? null,
      payload.currency ?? "RUB",
      stringify(payload.metadata ?? {}),
      now,
      now,
    )
    .run();
}

export async function deleteFavorite(env, { telegramUserId, offerUrl }) {
  if (telegramUserId == null || !offerUrl) {
    return;
  }
  await env.DB.prepare(
    `
      DELETE FROM favorite_items
      WHERE telegram_user_id = ? AND offer_url = ?
    `,
  )
    .bind(telegramUserId, offerUrl)
    .run();
}

function stringify(value) {
  return JSON.stringify(value ?? null);
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value) ?? fallback;
  } catch {
    return fallback;
  }
}
