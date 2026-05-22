import {
  DOMAIN_LEXICON,
  KNOWN_LATIN_BRANDS,
  SYNONYM_GROUPS,
  TYPO_OVERRIDES,
} from "./constants.js";

const EN_TO_RU_LAYOUT = new Map([
  ["q", "й"], ["w", "ц"], ["e", "у"], ["r", "к"], ["t", "е"], ["y", "н"],
  ["u", "г"], ["i", "ш"], ["o", "щ"], ["p", "з"], ["[", "х"], ["]", "ъ"],
  ["a", "ф"], ["s", "ы"], ["d", "в"], ["f", "а"], ["g", "п"], ["h", "р"],
  ["j", "о"], ["k", "л"], ["l", "д"], [";", "ж"], ["'", "э"], ["z", "я"],
  ["x", "ч"], ["c", "с"], ["v", "м"], ["b", "и"], ["n", "т"], ["m", "ь"],
  [",", "б"], [".", "ю"],
]);

const LATIN_TO_CYRILLIC_PAIRS = [
  ["shch", "щ"],
  ["sch", "щ"],
  ["yo", "ё"],
  ["zh", "ж"],
  ["kh", "х"],
  ["ts", "ц"],
  ["ch", "ч"],
  ["sh", "ш"],
  ["yu", "ю"],
  ["ju", "ю"],
  ["ya", "я"],
  ["ja", "я"],
  ["ye", "е"],
  ["yi", "и"],
  ["iy", "ий"],
  ["oy", "ой"],
  ["ei", "ей"],
  ["ph", "ф"],
];

const LATIN_WORD_OVERRIDES = new Map([
  ["air", "air"],
  ["mac", "mac"],
  ["macbook", "macbook"],
  ["macbookair", "macbook air"],
  ["macbookpro", "macbook pro"],
  ["dlya", "для"],
  ["dlia", "для"],
  ["dla", "для"],
  ["na", "на"],
  ["po", "по"],
  ["ot", "от"],
  ["do", "до"],
  ["iz", "из"],
  ["bez", "без"],
  ["pod", "под"],
  ["nad", "над"],
  ["pri", "при"],
  ["v", "в"],
  ["vo", "во"],
  ["s", "с"],
  ["so", "с"],
  ["k", "к"],
  ["u", "у"],
  ["i", "и"],
  ["ili", "или"],
  ["nozhi", "ножи"],
  ["nabor", "набор"],
  ["kuhni", "кухни"],
  ["kuhnya", "кухня"],
  ["kukhni", "кухни"],
  ["kuxni", "кухни"],
  ["termoprinter", "термопринтер"],
  ["printer", "принтер"],
  ["etiketok", "этикеток"],
  ["detskiy", "детский"],
  ["zhenskiy", "женский"],
  ["muzhskoy", "мужской"],
  ["chernyy", "черный"],
  ["belyy", "белый"],
  ["futbolka", "футболка"],
  ["footballka", "футболка"],
  ["mayka", "майка"],
]);

const SINGLE_LATIN_TO_CYRILLIC = new Map([
  ["a", "а"],
  ["b", "б"],
  ["c", "к"],
  ["d", "д"],
  ["e", "е"],
  ["f", "ф"],
  ["g", "г"],
  ["h", "х"],
  ["i", "и"],
  ["j", "й"],
  ["k", "к"],
  ["l", "л"],
  ["m", "м"],
  ["n", "н"],
  ["o", "о"],
  ["p", "п"],
  ["q", "к"],
  ["r", "р"],
  ["s", "с"],
  ["t", "т"],
  ["u", "у"],
  ["v", "в"],
  ["w", "в"],
  ["x", "кс"],
  ["y", "ы"],
  ["z", "з"],
]);

const synonymIndex = buildSynonymIndex();

export function tokenize(value) {
  return String(value || "").match(/[a-zA-Zа-яА-ЯёЁ0-9\-+./]+/g) || [];
}

export function normalizeQuery(query) {
  const cleaned = cleanup(query);
  const transliterated = maybeTransliterateQuery(cleaned);
  const layoutFixed = maybeFixLayout(cleaned);
  const baseQuery = choosePrimaryQuery(cleaned, layoutFixed, transliterated);
  const tokens = tokenize(baseQuery.toLowerCase());
  const correctedTokens = tokens.map(correctToken);
  const lemmas = correctedTokens.map(approxLemma);
  const baseAttributes = extractAttributes(baseQuery, correctedTokens);
  const rewritten = rewriteStructuredQuery(correctedTokens, baseAttributes, cleaned);
  const synonyms = expandSynonyms([...correctedTokens, ...lemmas, ...tokenize(rewritten.canonicalQuery.toLowerCase())]);
  const canonicalQuery = rewritten.canonicalQuery;
  const queryVariants = uniqueStrings([
    canonicalQuery,
    correctedTokens.join(" "),
    rewritten.displayQuery,
    transliterated,
    layoutFixed,
    cleaned,
  ]).filter((item) => item.length >= 2);

  return {
    original_query: query,
    cleaned_query: cleaned,
    layout_fixed_query: layoutFixed,
    transliterated_query: transliterated,
    corrected_query: correctedTokens.join(" "),
    canonical_query: canonicalQuery,
    display_query: rewritten.displayQuery,
    query_variants: queryVariants,
    tokens: correctedTokens,
    lemmas,
    synonyms,
    negative_terms: [],
    expected_attributes: {
      ...mergeStructuredAttributes(baseAttributes, rewritten.attributes),
    },
  };
}

export async function enrichWithGroq(env, normalized) {
  if (!env.GROQ_API_KEY || env.ENABLE_GROQ === "false") {
    return normalized;
  }

  const prompt = [
    "Нормализуй товарный поисковый запрос для маркетплейсов.",
    "Верни только JSON без markdown.",
    "Понимай естественные запросы пользователя, даже если они разговорные, длинные или смешаны с пожеланиями.",
    "Если запрос написан латиницей, но это русские слова, аккуратно переведи их в кириллицу.",
    "Исправляй типичный транслит вроде dlya -> для, nozhi -> ножи, kuhni -> кухни.",
    "Не переводи на кириллицу бренды, модели и серии, если пользователь уже написал их корректно на английском.",
    "Сохраняй бренды, модели и артикулы в удобной для поиска форме.",
    "Если пользователь ищет по бренду, серии, аналогу, более дешевому похожему товару или формулирует это естественным языком, отрази это в expected_attributes и keywords.",
    "Поля: canonical_query, display_query, query_variants, synonyms, negative_terms, expected_attributes.",
    "expected_attributes должен содержать brand, line, model, color, material, size, quantity, memory, storage, keywords, numeric, intent, cheaper_than, alternative_to.",
    `Запрос: ${normalized.original_query}`,
    `Предварительная нормализация: ${JSON.stringify(normalized)}`,
  ].join("\n");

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
              "Ты нормализуешь запросы на русском языке для поиска товаров. "
              + "Отвечай только JSON."
            ),
          },
          { role: "user", content: prompt },
        ],
      }),
    });

    if (!response.ok) {
      return normalized;
    }

    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (!content) {
      return normalized;
    }

    const parsed = safeJsonParse(content);
    if (!parsed || typeof parsed !== "object") {
      return normalized;
    }

    const canonicalQuery = chooseBetterQuery(
      normalized.canonical_query,
      String(parsed.canonical_query || "").trim(),
    );

    const mergedAttributes = mergeStructuredAttributes(
      normalized.expected_attributes,
      isRecord(parsed.expected_attributes) ? parsed.expected_attributes : {},
    );
    const rewritten = rewriteStructuredQuery(
      normalized.tokens || [],
      mergedAttributes,
      normalized.original_query,
    );

    return {
      ...normalized,
      canonical_query: chooseBetterQuery(rewritten.canonicalQuery, canonicalQuery),
      display_query: chooseBetterQuery(
        rewritten.displayQuery || normalized.display_query || normalized.canonical_query,
        String(parsed.display_query || parsed.canonical_query || "").trim(),
      ),
      query_variants: uniqueStrings([
        ...(normalized.query_variants || []),
        rewritten.canonicalQuery,
        canonicalQuery,
        ...(Array.isArray(parsed.query_variants) ? parsed.query_variants : []),
      ]),
      synonyms: uniqueStrings([
        ...normalized.synonyms,
        ...(Array.isArray(parsed.synonyms) ? parsed.synonyms : []),
      ]),
      negative_terms: uniqueStrings(Array.isArray(parsed.negative_terms) ? parsed.negative_terms : []),
      expected_attributes: {
        ...mergedAttributes,
        ...rewritten.attributes,
      },
    };
  } catch {
    return normalized;
  }
}

export function approxLemma(token) {
  if (!token) return "";
  const raw = token.toLowerCase();
  if (raw.length <= 4 || /[0-9]/.test(raw) || DOMAIN_LEXICON.has(raw)) {
    return raw;
  }

  const suffixes = [
    "иями", "ями", "ами", "иях", "ах", "ов", "ев", "ие", "ые", "ое", "ая",
    "яя", "ый", "ий", "ой", "ую", "юю", "ом", "ем", "ам", "ям", "ах", "ях",
    "ия", "ья", "иям", "ями", "овка", "очка", "ник", "ей", "ы", "и", "а",
    "я", "е", "о", "у",
  ];

  for (const suffix of suffixes) {
    if (raw.endsWith(suffix) && raw.length - suffix.length >= 4) {
      return raw.slice(0, -suffix.length);
    }
  }
  return raw;
}

function cleanup(query) {
  return String(query || "")
    .replaceAll("\u00a0", " ")
    .replace(/[^0-9A-Za-zА-Яа-яЁё\s\-+./]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function maybeFixLayout(query) {
  const lower = query.toLowerCase();
  const tokens = tokenize(lower);
  if (!tokens.length) {
    return query;
  }

  if (tokens.some((token) => (
    KNOWN_LATIN_BRANDS.has(token)
    || ["macbook", "ipad", "airpods"].includes(token)
    || /^(?:m\d|iphone\d+|xprinter)$/i.test(token)
  ))) {
    return query;
  }

  const latinOnly = tokens.every((token) => /^[a-z0-9\-+./]+$/i.test(token));
  if (!latinOnly) {
    return query;
  }

  let converted = "";
  for (const char of lower) {
    converted += EN_TO_RU_LAYOUT.get(char) || char;
  }
  return /[а-яё]/i.test(converted) ? converted : query;
}

function maybeTransliterateQuery(query) {
  const parts = String(query || "").split(/(\s+)/);
  let changed = false;

  const converted = parts.map((part) => {
    if (!/[a-z]/i.test(part) || /[а-яё]/i.test(part)) {
      return part;
    }
    const next = transliterateTokenIfNeeded(part);
    if (next !== part) {
      changed = true;
    }
    return next;
  }).join("");

  return changed ? converted : query;
}

function correctToken(token) {
  if (!token) return token;
  if (TYPO_OVERRIDES[token]) {
    return TYPO_OVERRIDES[token];
  }
  if (LATIN_WORD_OVERRIDES.has(token)) {
    return LATIN_WORD_OVERRIDES.get(token);
  }
  if (/^(?:m|м)[1-9]$/iu.test(token)) {
    return `m${String(token).match(/\d/u)?.[0] || ""}`;
  }
  if (token.length <= 2 || /\d/.test(token)) {
    return token;
  }
  if (/[а-яё]/i.test(token)) {
    return token;
  }
  if (DOMAIN_LEXICON.has(token) || synonymIndex.has(token)) {
    return token;
  }

  let best = token;
  let bestDistance = 99;
  for (const candidate of [...DOMAIN_LEXICON, ...synonymIndex.keys(), ...Object.keys(TYPO_OVERRIDES)]) {
    const distance = simpleDistance(token, candidate);
    if (distance < bestDistance && distance <= 1) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function buildSynonymIndex() {
  const index = new Map();
  for (const [canonical, aliases] of Object.entries(SYNONYM_GROUPS)) {
    const family = [canonical, ...aliases];
    const tokens = new Set();
    for (const item of family) {
      for (const token of tokenize(item.toLowerCase())) {
        tokens.add(token);
      }
    }
    for (const token of tokens) {
      index.set(token, family.filter((value) => value !== token));
    }
  }
  return index;
}

function expandSynonyms(tokens) {
  const values = [];
  for (const token of tokens) {
    const found = synonymIndex.get(token);
    if (found) {
      values.push(...found);
    }
  }
  return uniqueStrings(values);
}

function extractAttributes(sourceText, tokens) {
  const text = String(sourceText || "").toLowerCase();
  const isDeviceLikeQuery = /(iphone|айфон|macbook|макбук|ноутбук|лэптоп|смартфон|телефон|ipad|айпад)/i.test(text);
  const numeric = {};
  const patterns = {
    capacity: /(\d+)\s?(gb|гб|tb|тб)/i,
    power: /(\d+)\s?(w|вт)/i,
    screen: /(\d+(?:[.,]\d+)?)\s?(?:"|дюйм|inch)/i,
    length: /(\d+)\s?(мм|см|м)/i,
    quantity: /(\d+)\s?(шт|pcs|piece)/i,
  };

  for (const [name, pattern] of Object.entries(patterns)) {
    const match = text.match(pattern);
    if (match) {
      numeric[name] = match.slice(1).filter(Boolean).join(" ");
    }
  }

  const memoryValues = [...text.matchAll(/(\d{2,4})\s?(gb|гб|tb|тб)/giu)]
    .map((match) => Number(match[1]))
    .filter(Number.isFinite);
  const sortedMemoryValues = [...new Set(memoryValues)].sort((left, right) => left - right);
  const looseCapacityValues = tokens
    .map((token) => String(token || "").toLowerCase())
    .filter((token) => (
      isDeviceLikeQuery
        ? /^(8|16|32|64|128|256|512|1024)$/u.test(token)
        : /^(64|128|256|512|1024)$/u.test(token)
    ))
    .map((token) => Number(token))
    .filter(Number.isFinite);
  const explicitMemoryValues = [...new Set([
    ...sortedMemoryValues,
    ...looseCapacityValues,
  ])].sort((left, right) => left - right);
  const memory = explicitMemoryValues.length >= 2
    ? `${explicitMemoryValues[0]}GB`
    : sortedMemoryValues.length === 1 && sortedMemoryValues[0] <= 32
      ? `${sortedMemoryValues[0]}GB`
      : null;
  const storageCandidate = explicitMemoryValues.findLast((value) => value >= 64)
    ?? (numeric.capacity ? Number(String(numeric.capacity).match(/\d+/)?.[0] || 0) : null);
  const storage = storageCandidate ? `${storageCandidate}GB` : numeric.capacity ? normalizeCapacityValue(numeric.capacity) : null;

  let brand = null;
  let model = null;
  let line = null;
  for (const token of tokens) {
    if (token === "iphone") {
      brand = "Apple";
      line = "iPhone";
      continue;
    }
    if (/^[a-z][a-z0-9-]{1,}$/i.test(token) && !DOMAIN_LEXICON.has(token) && !/\d/.test(token)) {
      brand = token;
      continue;
    }
    if (/^(?:[a-z]{1,6}-?\d{1,5}[a-z\d-]*|\d{2,5}[a-z-]{1,8})$/i.test(token)) {
      model = token;
    }
  }

  const color = detectColor(text);
  const iphoneData = extractIphoneFamily(tokens, text, { memory, storage, color });
  const macbookData = extractMacbookFamily(tokens, text, {
    memory,
    storage,
    color,
    size: numeric.screen || null,
  });
  if (iphoneData) {
    brand = iphoneData.brand;
    line = iphoneData.line;
    model = iphoneData.model;
  } else if (macbookData) {
    brand = macbookData.brand;
    line = macbookData.line;
    model = macbookData.model;
  }

  const cheaperMatch = text.match(/(?:дешевле|до|не дороже|не выше)\s+(\d[\d\s.,]{1,12})/i);
  const cheaperThan = cheaperMatch ? cheaperMatch[1].replace(/\s+/g, " ") : null;
  const alternativeTo = (
    text.match(/(?:аналог|вместо|замена|похож(?:ий|ие))\s+([a-zа-яё0-9\-+./ ]{2,80})/i)?.[1]
    || null
  );
  const hasCheaperIntent = /(дешевле|подешевле|бюджетн|эконом|недорог)/i.test(text);
  const hasAlternativeIntent = /(аналог|вместо|замена|похож(?:ий|ие)|альтернатив)/i.test(text);
  const hasImageIntent = /(по фото|по картинке|по изображени|изображени|фото)/i.test(text);
  const hasDeliveryIntent = /(доставк|срок доставк|быстрая доставк)/i.test(text);
  const hasStockIntent = /(в наличии|наличи|есть ли)/i.test(text);

  return {
    brand,
    line,
    model,
    color: iphoneData?.color || macbookData?.color || color,
    material: null,
    size: macbookData?.size || numeric.screen || numeric.length || null,
    quantity: numeric.quantity || null,
    memory: iphoneData?.memory || macbookData?.memory || memory,
    storage: iphoneData?.storage || macbookData?.storage || storage,
    keywords: tokens.filter((item) => item.length > 2).slice(0, 8),
    numeric,
    intent: {
      cheaper: hasCheaperIntent,
      alternative: hasAlternativeIntent,
      image_search: hasImageIntent,
      delivery_focus: hasDeliveryIntent,
      stock_focus: hasStockIntent,
    },
    cheaper_than: cheaperThan,
    alternative_to: alternativeTo,
  };
}

function normalizeCapacityValue(value) {
  const match = String(value || "").match(/(\d+)\s*(gb|гб|tb|тб)/i);
  if (!match) return null;
  const unit = /tb|тб/i.test(match[2]) ? "TB" : "GB";
  return `${match[1]}${unit}`;
}

function detectColor(text) {
  const colors = [
    ["синий", "Blue"],
    ["голубой", "Blue"],
    ["черный", "Black"],
    ["чёрный", "Black"],
    ["белый", "White"],
    ["серый", "Gray"],
    ["графит", "Graphite"],
    ["зеленый", "Green"],
    ["зелёный", "Green"],
    ["золотой", "Gold"],
    ["розовый", "Pink"],
    ["фиолетовый", "Purple"],
    ["red", "Red"],
    ["blue", "Blue"],
    ["black", "Black"],
    ["white", "White"],
    ["green", "Green"],
    ["pink", "Pink"],
    ["purple", "Purple"],
    ["silver", "Silver"],
    ["gold", "Gold"],
  ];
  for (const [needle, value] of colors) {
    if (text.includes(needle)) {
      return value;
    }
  }
  return null;
}

function extractIphoneFamily(tokens, text, hints = {}) {
  const hasIphone = tokens.includes("iphone") || /\biphone\b|\bайфон\b/i.test(text);
  if (!hasIphone) return null;

  const modelNumber = tokens.find((token) => /^(1[1-9]|20)$/u.test(String(token)));
  const hasProMax = /\bpro\s*max\b|про\s*макс/i.test(text);
  const hasPro = /\bpro\b|\bпро\b/i.test(text);
  const hasPlus = /\bplus\b|плюс/i.test(text);
  const edition = hasProMax ? "Pro Max" : hasPro ? "Pro" : hasPlus ? "Plus" : "";
  const model = [modelNumber, edition].filter(Boolean).join(" ").trim() || null;
  return {
    brand: "Apple",
    line: "iPhone",
    model,
    color: hints.color || null,
    memory: hints.memory || null,
    storage: hints.storage || null,
  };
}

function extractMacbookFamily(tokens, text, hints = {}) {
  const hasMacbook = tokens.includes("macbook") || /\bmacbook\b|макбук/i.test(text);
  if (!hasMacbook) return null;

  const hasAir = tokens.includes("air") || /\bair\b|аир|эйр/i.test(text);
  const hasPro = (tokens.includes("pro") || /\bpro\b|про/i.test(text)) && !hasAir;
  const chipToken = tokens.find((token) => /^(?:m|м)[1-9]$/iu.test(String(token)));
  const chipMatch = chipToken ? String(chipToken).match(/([1-9])/u) : text.match(/\b(?:m|м)\s*([1-9])\b/iu);
  const chip = chipMatch ? `M${chipMatch[1]}` : null;
  const screenSize = (
    text.match(/\b(13(?:[.,]3|[.,]6)?|14(?:[.,]2)?|15(?:[.,]3)?|16(?:[.,]2)?)\s*(?:"|дюйм|inch)\b/iu)?.[1]
    || null
  );
  const line = hasAir ? "MacBook Air" : hasPro ? "MacBook Pro" : "MacBook";
  return {
    brand: "Apple",
    line,
    model: chip || null,
    color: hints.color || null,
    memory: hints.memory || null,
    storage: hints.storage || null,
    size: screenSize ? `${screenSize.replace(",", ".")} inch` : hints.size || null,
  };
}

function rewriteStructuredQuery(tokens, attributes, originalQuery) {
  const hasIphone = tokens.includes("iphone") || /айфон|iphone/i.test(originalQuery);
  if (hasIphone) {
    const formattedModel = formatModelLabel(attributes.model);
    const parts = [
      "Apple",
      "iPhone",
      formattedModel || null,
      attributes.memory || null,
      attributes.storage && attributes.storage !== attributes.memory ? attributes.storage : null,
      attributes.color || null,
    ].filter(Boolean);
    const canonicalQuery = uniqueStrings([parts.join(" ").replace(/\s+/g, " ").trim(), tokens.join(" ").trim()])[0];
    return {
      canonicalQuery,
      displayQuery: canonicalQuery,
      attributes: {
        ...attributes,
        brand: "Apple",
        line: "iPhone",
        model: formattedModel || attributes.model || null,
      },
    };
  }

  const hasMacbook = tokens.includes("macbook") || /макбук|macbook/i.test(originalQuery)
    || /macbook/i.test(String(attributes.line || ""));
  if (hasMacbook) {
    const formattedLine = formatLineLabel(attributes.line || "MacBook");
    const formattedModel = formatModelLabel(attributes.model);
    const parts = [
      "Apple",
      formattedLine || "MacBook",
      formattedModel && formattedModel !== formattedLine ? formattedModel : null,
      attributes.memory || null,
      attributes.storage && attributes.storage !== attributes.memory ? attributes.storage : null,
      attributes.color || null,
    ].filter(Boolean);
    const canonicalQuery = uniqueStrings([parts.join(" ").replace(/\s+/g, " ").trim(), tokens.join(" ").trim()])[0];
    return {
      canonicalQuery,
      displayQuery: canonicalQuery,
      attributes: {
        ...attributes,
        brand: "Apple",
        line: formattedLine || attributes.line || "MacBook",
        model: formattedModel || attributes.model || null,
      },
    };
  }

  return {
    canonicalQuery: tokens.join(" ").replace(/\s+/g, " ").trim(),
    displayQuery: tokens.join(" ").replace(/\s+/g, " ").trim(),
    attributes,
  };
}

function formatModelLabel(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  return text
    .replace(/\bmacbook\s+air\b/giu, "MacBook Air")
    .replace(/\bmacbook\s+pro\b/giu, "MacBook Pro")
    .replace(/\bmacbook\b/giu, "MacBook")
    .replace(/\b(?:m|м)\s*([1-9])\b/giu, (_, digit) => `M${digit}`)
    .replace(/\bpro\s*max\b/giu, "Pro Max")
    .replace(/\bpro\b/giu, "Pro")
    .replace(/\bplus\b/giu, "Plus")
    .replace(/\bmini\b/giu, "Mini")
    .replace(/\bair\b/giu, "Air");
}

function formatLineLabel(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  return text
    .replace(/\bmacbook\s+air\b/giu, "MacBook Air")
    .replace(/\bmacbook\s+pro\b/giu, "MacBook Pro")
    .replace(/\bmacbook\b/giu, "MacBook")
    .replace(/\bair\b/giu, "Air")
    .replace(/\bpro\b/giu, "Pro");
}

function choosePrimaryQuery(cleaned, layoutFixed, transliterated) {
  const cleanedTokens = tokenize(String(cleaned || "").toLowerCase());
  const hasStableLatinBrand = cleanedTokens.some((token) => (
    KNOWN_LATIN_BRANDS.has(token)
    || /^[a-z]+\d+[a-z0-9-]*$/i.test(token)
  ));
  if (hasStableLatinBrand) {
    return cleaned;
  }
  if (hasCyrillic(transliterated) && countRussianHints(transliterated) >= countRussianHints(layoutFixed) && !hasCyrillic(cleaned)) {
    return transliterated;
  }
  if (hasCyrillic(layoutFixed) && !hasCyrillic(cleaned)) {
    return layoutFixed;
  }
  return hasMoreRussianSignal(transliterated, cleaned) ? transliterated : layoutFixed;
}

function transliterateTokenIfNeeded(token) {
  const normalized = token.toLowerCase();
  if (!/^[a-z-]+$/i.test(normalized)) {
    return token;
  }
  if (["pro", "max", "plus", "mini"].includes(normalized)) {
    return token;
  }
  if (LATIN_WORD_OVERRIDES.has(normalized)) {
    return LATIN_WORD_OVERRIDES.get(normalized);
  }
  if (KNOWN_LATIN_BRANDS.has(normalized) || DOMAIN_LEXICON.has(normalized)) {
    return token;
  }
  if (TYPO_OVERRIDES[normalized]) {
    return TYPO_OVERRIDES[normalized];
  }
  if (token.length <= 2 && !["ya", "yo", "yu"].includes(normalized)) {
    return token;
  }
  if (/[0-9]/.test(token) || /^[a-z]+\d+[a-z0-9-]*$/i.test(token)) {
    return token;
  }

  let working = normalized;
  for (const [left, right] of LATIN_TO_CYRILLIC_PAIRS) {
    working = working.replaceAll(left, right);
  }

  let output = "";
  for (const char of working) {
    output += SINGLE_LATIN_TO_CYRILLIC.get(char) || char;
  }

  const cleaned = output
    .replace(/йа/g, "я")
    .replace(/йу/g, "ю")
    .replace(/ьы/g, "и")
    .replace(/ыи/g, "ий")
    .replace(/кс(?=printer|iaomi)/g, "x");

  return hasCyrillic(cleaned) ? cleaned : token;
}

function chooseBetterQuery(primary, candidate) {
  if (!candidate) return primary;
  if (!primary) return candidate;

  const protectedTokens = extractProtectedTokens(primary);
  if (protectedTokens.length) {
    const candidateTokens = new Set(tokenize(candidate.toLowerCase()));
    const missingProtected = protectedTokens.some((token) => !candidateTokens.has(token));
    if (missingProtected) {
      return primary;
    }
  }

  const primaryScore = queryQualityScore(primary);
  const candidateScore = queryQualityScore(candidate);
  return candidateScore >= primaryScore ? candidate : primary;
}

function queryQualityScore(value) {
  const text = cleanup(String(value || "").toLowerCase());
  if (!text) return -1;

  let score = 0;
  if (hasCyrillic(text)) score += 2;
  score += countRussianHints(text);
  score += tokenize(text).length * 0.15;
  if (/^[a-z0-9\s./+-]+$/i.test(text) && !hasCyrillic(text)) {
    score -= 1.5;
  }
  return score;
}

function extractProtectedTokens(value) {
  return tokenize(String(value || "").toLowerCase()).filter((token) => (
    KNOWN_LATIN_BRANDS.has(token)
    || ["pro", "max", "plus", "mini", "air", "macbook", "mac", "про", "макс", "плюс", "аир", "эйр"].includes(token)
    || /^(?:m|м)[1-9]$/iu.test(token)
    || /^[a-z]+[\d-][a-z\d-]*$/i.test(token)
    || /^[a-zа-яё\d-]*[\d][a-zа-яё\d-]*$/iu.test(token)
  ));
}

function hasCyrillic(value) {
  return /[а-яё]/i.test(String(value || ""));
}

function hasMoreRussianSignal(left, right) {
  const leftScore = countRussianHints(left);
  const rightScore = countRussianHints(right);
  return leftScore > rightScore;
}

function countRussianHints(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return 0;
  const tokens = tokenize(text);
  let score = hasCyrillic(text) ? 2 : 0;
  for (const token of tokens) {
    if (TYPO_OVERRIDES[token]) score += 3;
    if (synonymIndex.has(token)) score += 2;
    if (/^(для|без|под|ножи|кухни|ноутбук|принтер|этикеток|термопринтер)$/i.test(token)) score += 2;
  }
  return score;
}

function simpleDistance(left, right) {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > 1) return 99;

  let mismatches = 0;
  const longest = Math.max(left.length, right.length);
  for (let index = 0; index < longest; index += 1) {
    if (left[index] !== right[index]) {
      mismatches += 1;
      if (mismatches > 1) {
        return mismatches;
      }
    }
  }
  return mismatches;
}

function uniqueStrings(values) {
  return [...new Set(values.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))];
}

function safeJsonParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function mergeStructuredAttributes(base, extra) {
  const result = { ...(isRecord(base) ? base : {}) };
  if (!isRecord(extra)) {
    return result;
  }
  for (const [key, rawValue] of Object.entries(extra)) {
    if (rawValue == null || rawValue === "") {
      continue;
    }
    if (Array.isArray(rawValue)) {
      result[key] = uniqueStrings([
        ...(Array.isArray(result[key]) ? result[key] : []),
        ...rawValue.map((item) => String(item || "")).filter(Boolean),
      ]);
      continue;
    }
    if (isRecord(rawValue) && isRecord(result[key])) {
      result[key] = mergeStructuredAttributes(result[key], rawValue);
      continue;
    }
    result[key] = rawValue;
  }
  return result;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
