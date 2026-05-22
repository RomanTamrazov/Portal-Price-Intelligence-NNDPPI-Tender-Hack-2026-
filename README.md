# Portal Price Intelligence — NNDPPI
# Команда Nam Ne DANO

Интеллектуальный сервис поиска цен в открытых источниках для
**Портала поставщиков** (https://zakupki.mos.ru/).
Проект на хакатон **Tender Hack — Санкт-Петербург 2026**.

> **Live:** https://portal-price-miniapp.roman-portal-price-intel.workers.dev
> **Telegram:** https://t.me/NNDPPI_bot

---

## Что делает сервис

По одному запросу собирает агрегированную витрину товаров из **четырёх источников**:

- **Яндекс Маркет** — региональные цены/наличие через `hid`/`lr`
- **Ozon** — мобильный App API + HTML-fallback
- **Wildberries** — публичный JSON API
- **Рунет** — переменный четвёртый источник: 12+ ретейлеров
  (sima-land, lamoda, komus, kolesa-darom, re-store, pleer, onlinetrade, etc.)
  + HTML-scraping публичных страниц поисковиков (Bing, DuckDuckGo, Brave, Yahoo, MailRu).

По каждой найденной позиции пользователь видит **изображение, наименование,
характеристики, цену в ₽ и ссылку на источник**.

## Ключевые фичи

- Нормализация запроса: опечатки (80+ правил) + синонимы (50+ групп) под
  категории жюри (одежда / шины / оргтехника).
- Региональный фильтр (СПб / Мск / Екб / Нск / Казань / РФ).
- Фасет-фильтры: категория, бренд, цвет, размер, память, цена, наличие.
- Категорийная классификация товаров (10 категорий) — клиентская, без LLM.
- Жёсткий отсев товаров «не в наличии» / «нет доставки в регион» / 404-ссылок.
- Image-proxy с поддержкой `og:image` для гарантии картинки в карточке.
- Async-job pattern для тяжёлых поисков, чтобы не упираться в CPU-budget.
- Telegram Mini App с историей, избранным и подписками на изменение цены.
- Cron-trigger каждые 30 минут — авто-перепроверка подписок и нотификация в Telegram.

## Соответствие правилам хакатона

- **Никаких внешних LLM API** — нормализация только на встроенных словарях.
- **Никаких поисковых API** — используется HTML-scraping публичных страниц
  (не Bing Search API, а парсинг HTML bing.com/search).
- **Четвёртый источник переменный** — список retailers категориально
  приоритизируется по запросу; в выдаче доминирует тот, кто реально ответил.
- **Веб-интерфейс + Linux-совместимый стек** — Cloudflare Workers
  (V8 isolates) + резервный Python+FastAPI прототип в `/app/` для Linux VPS.

## Архитектура (кратко)

```
[ Web / Telegram ]
       │
       ▼
[ Cloudflare Worker ]──► [ D1 SQLite ]    история, подписки, избранное
       │
       ├──► Яндекс Маркет  (HTML/payload, hid/lr регион)
       ├──► Ozon           (App API → HTML fallback)
       ├──► Wildberries    (JSON API)
       └──► Рунет          (parallel 4-6 retailers + 2 search engines)
              │
              ├ sima-land, onlinetrade, pleer
              ├ lamoda / komus / kolesa-darom (по категории)
              └ Bing + DuckDuckGo HTML scrape
```

Полная документация — в [`docs/PROJECT_DOCUMENTATION.txt`](docs/PROJECT_DOCUMENTATION.txt).
BPMN-схемы — в [`docs/bpmn/`](docs/bpmn/).

## Быстрый запуск

### Production (Cloudflare)

```bash
cd cloudflare/telegram-miniapp
npm install
cp .dev.vars.example .dev.vars   # заполнить локальные значения
npm run db:migrate:local         # миграции D1 локально
npm run dev                      # wrangler dev на localhost:8787
```

Деплой в облако:
```bash
npm run deploy
npx wrangler d1 migrations apply portal-price-intelligence-db --remote
```

Production-секреты хранятся как Cloudflare Worker secrets:
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put ADMIN_TOKEN
```

После первого деплоя одноразово настроить Telegram-webhook:
```bash
curl -X POST \
  https://<your-worker>.workers.dev/api/v1/admin/setup-telegram \
  -H 'x-admin-token: <ADMIN_TOKEN>'
```

### Локальный Python-прототип (запасной стенд)

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
playwright install chromium
cp .env.example .env             # отредактировать переменные
portal-price api                 # FastAPI на 127.0.0.1:8000
portal-price bot                 # Telegram-бот
portal-price all                 # оба сразу
```

## Структура проекта

```
.
├── cloudflare/telegram-miniapp/   ← Production Cloudflare Worker
│   ├── wrangler.toml              — конфиг
│   ├── migrations/                — D1 SQL
│   ├── public/                    — статика (HTML/CSS/JS)
│   └── src/
│       ├── index.js               — Worker entry
│       └── lib/                   — search, normalizer, storage, telegram
│
├── app/                           ← Локальный Python-прототип (FastAPI)
│   ├── api/  bot/  miniapp/
│   ├── connectors/                — парсеры по источникам
│   └── services/  ranking/  storage/
│
├── docs/
│   ├── PROJECT_DOCUMENTATION.txt  — полная документация
│   ├── architecture.md            — короткая архитектура
│   ├── cloudflare-deploy.md       — деплой Cloudflare
│   ├── bpmn/                      — BPMN-схемы
│   └── demo-script.md             — сценарий демо
│
├── tests/                         — pytest для Python-прототипа
├── scripts/                       — утилиты
└── .env.example, .gitignore, pyproject.toml, alembic.ini
```

## Полезные URL

- Production: https://portal-price-miniapp.roman-portal-price-intel.workers.dev
- API health: `/api/v1/health`
- Веб-поиск: `/app`
- Mini App: `/miniapp`
- Telegram: https://t.me/NNDPPI_bot

## Команда

**Nam Ne DANO**, NNDPPI — Tender Hack СПб 2026.

## Лицензия

Образовательно-соревновательный проект. Парсятся только публичные HTML-страницы;
приватные API не используются. Внешние LLM и поисковые API не вызываются —
соответствие правилам хакатона.
