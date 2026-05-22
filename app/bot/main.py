from __future__ import annotations

import html
import logging
from urllib.parse import urlencode, urlparse
from uuid import UUID

from aiogram import Bot, Dispatcher, F
from aiogram.filters import Command, CommandObject
from aiogram.types import (
    BotCommand,
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    MenuButtonCommands,
    MenuButtonWebApp,
    Message,
    ReplyKeyboardMarkup,
    WebAppInfo,
)
from aiogram.utils.chat_action import ChatActionSender

from app.bootstrap import AppContainer
from app.schemas import SearchRequest, SearchResult

logger = logging.getLogger(__name__)

BTN_SEARCH = "Найти товар"
BTN_HISTORY = "История"
BTN_SOURCES = "Источники"
BTN_HELP = "Помощь"

SOURCE_LABELS = {
    "yandex_market": "Яндекс Маркет",
    "ozon": "Ozon",
    "wildberries": "Wildberries",
    "runet": "Рунет",
}

STATUS_LABELS = {
    "completed": "Готово",
    "partial": "Частично готово",
    "failed": "Нужна повторная попытка",
    "running": "В обработке",
}


def create_dispatcher(container: AppContainer) -> Dispatcher:
    dp = Dispatcher()

    @dp.message(Command("start"))
    async def start_handler(message: Message) -> None:
        await message.answer(
            _welcome_text(),
            parse_mode="HTML",
            reply_markup=_main_keyboard(container.settings.miniapp_url),
        )

    @dp.message(Command("find"))
    async def find_handler(message: Message, command: CommandObject) -> None:
        query = (command.args or "").strip()
        if not query:
            await message.answer(
                _search_hint_text(),
                parse_mode="HTML",
                reply_markup=_main_keyboard(container.settings.miniapp_url),
            )
            return
        await execute_search(message, container, query)

    @dp.message(Command("history"))
    async def history_handler(message: Message) -> None:
        await _send_history(message, container)

    @dp.message(Command("sources"))
    async def sources_handler(message: Message) -> None:
        await message.answer(
            _sources_text(),
            parse_mode="HTML",
            reply_markup=_main_keyboard(container.settings.miniapp_url),
        )

    @dp.callback_query(F.data.startswith("repeat:"))
    async def repeat_handler(callback: CallbackQuery) -> None:
        _, search_id_raw = callback.data.split(":", 1)
        result = await container.search_service.get_result(UUID(search_id_raw))
        if result is None:
            await callback.answer("Запрос не найден", show_alert=True)
            return
        if callback.message is not None:
            await execute_search(callback.message, container, result.original_query)
        await callback.answer()

    @dp.message(F.text & ~F.text.startswith("/"))
    async def text_handler(message: Message) -> None:
        text = (message.text or "").strip()
        if not text:
            return
        if text == BTN_SEARCH:
            await message.answer(
                _search_hint_text(),
                parse_mode="HTML",
                reply_markup=_main_keyboard(container.settings.miniapp_url),
            )
            return
        if text == BTN_HISTORY:
            await _send_history(message, container)
            return
        if text == BTN_SOURCES:
            await message.answer(
                _sources_text(),
                parse_mode="HTML",
                reply_markup=_main_keyboard(container.settings.miniapp_url),
            )
            return
        if text == BTN_HELP:
            await message.answer(
                _help_text(),
                parse_mode="HTML",
                reply_markup=_main_keyboard(container.settings.miniapp_url),
            )
            return
        await execute_search(message, container, text)

    return dp


async def execute_search(message: Message, container: AppContainer, query: str) -> None:
    async with ChatActionSender.typing(bot=message.bot, chat_id=message.chat.id):
        result = await container.search_service.run_search(
            SearchRequest(
                query=query,
                telegram_user_id=message.from_user.id if message.from_user else None,
            )
        )

    await message.answer(
        _format_summary(result, container.settings.miniapp_url),
        parse_mode="HTML",
        disable_web_page_preview=True,
        reply_markup=_result_keyboard(container, result),
    )


def _result_keyboard(container: AppContainer, result: SearchResult) -> InlineKeyboardMarkup:
    rows: list[list[InlineKeyboardButton]] = []
    miniapp_url = _miniapp_result_url(container.settings.miniapp_url, result.search_id)

    if _is_https_url(miniapp_url):
        rows.append(
            [
                InlineKeyboardButton(
                    text="Open Mini App",
                    web_app=WebAppInfo(url=miniapp_url),
                )
            ]
        )

    for index, offer in enumerate(result.offers[:3], start=1):
        offer_url = str(offer.url)
        if not offer_url.startswith(("http://", "https://")):
            continue
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"{index}. {_source_label(offer.source)} • {_format_price(offer.current_price)}",
                    url=offer_url,
                )
            ]
        )

    rows.append(
        [
            InlineKeyboardButton(
                text="Повторить поиск",
                callback_data=f"repeat:{result.search_id}",
            )
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _format_summary(result: SearchResult, miniapp_url: str) -> str:
    source_lines: list[str] = []
    for summary in result.source_summaries:
        line = (
            f"• <b>{html.escape(_source_label(summary.source))}</b>: "
            f"{summary.offers_found} предлож."
        )
        if summary.min_price is not None:
            line += f" • {_format_price(summary.min_price, prefix='от ')}"
        if summary.errors:
            line += f"\n  <i>{html.escape(summary.errors[0])}</i>"
        source_lines.append(line)

    offer_lines: list[str] = []
    for index, offer in enumerate(result.offers[:3], start=1):
        reasons = ", ".join(_humanize_reason(item) for item in offer.match_reasons[:2])
        reason_part = f" • {html.escape(reasons)}" if reasons else ""
        offer_lines.append(
            "\n".join(
                [
                    f"{index}. <b>{html.escape(offer.title[:100])}</b>",
                    f"   {_source_label(offer.source)} • <b>{_format_price(offer.current_price)}</b>",
                    f"   Релевантность: {offer.relevance_score:.0%}{reason_part}",
                ]
            )
        )

    lines = [
        "<b>Результат поиска</b>",
        f"<b>Запрос:</b> {html.escape(result.original_query)}",
        (
            "<b>Нормализация:</b> "
            f"<code>{html.escape(result.normalized_query.canonical_query)}</code>"
        ),
        f"<b>Статус:</b> {html.escape(STATUS_LABELS.get(result.status, result.status))}",
        "",
        "<b>Сводка по источникам</b>",
        *source_lines,
    ]

    if offer_lines:
        lines.extend(["", "<b>Лучшие предложения</b>", *offer_lines])
    else:
        lines.extend(
            [
                "",
                "<b>Предложения пока не получены.</b>",
                "Попробуйте уточнить запрос или повторить поиск позже.",
            ]
        )

    if not _is_https_url(miniapp_url):
        lines.extend(
            [
                "",
                "<i>Web App сейчас скрыт: Telegram принимает только HTTPS URL. "
                "После публикации через Cloudflare укажите HTTPS адрес в MINIAPP_URL.</i>",
            ]
        )

    return "\n".join(lines)


async def _send_history(message: Message, container: AppContainer) -> None:
    history = await container.search_service.get_history(
        limit=5,
        telegram_user_id=message.from_user.id if message.from_user else None,
    )
    if not history:
        await message.answer(
            "<b>История пока пустая.</b>\nСделайте первый запрос, и он появится здесь.",
            parse_mode="HTML",
            reply_markup=_main_keyboard(container.settings.miniapp_url),
        )
        return

    buttons = [
        [
            InlineKeyboardButton(
                text=f"Повторить: {item.query[:24]}",
                callback_data=f"repeat:{item.search_id}",
            )
        ]
        for item in history
    ]
    lines = ["<b>Последние запросы</b>"]
    for index, item in enumerate(history, start=1):
        lines.append(
            f"{index}. {html.escape(item.query)}\n"
            f"   {html.escape(STATUS_LABELS.get(item.status, item.status))} • "
            f"{item.offers_count} предлож."
        )
    await message.answer(
        "\n".join(lines),
        parse_mode="HTML",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=buttons),
    )


def _main_keyboard(miniapp_url: str | None = None) -> ReplyKeyboardMarkup:
    keyboard = [
        [KeyboardButton(text=BTN_SEARCH), KeyboardButton(text=BTN_HISTORY)],
        [KeyboardButton(text=BTN_SOURCES), KeyboardButton(text=BTN_HELP)],
    ]
    if miniapp_url and _is_https_url(miniapp_url):
        keyboard.insert(
            1,
            [KeyboardButton(text="Open", web_app=WebAppInfo(url=miniapp_url))],
        )

    return ReplyKeyboardMarkup(
        keyboard=keyboard,
        resize_keyboard=True,
        is_persistent=True,
        input_field_placeholder="Введите товар или используйте кнопки ниже",
    )


def _welcome_text() -> str:
    return (
        "<b>Сервис поиска цен готов к работе.</b>\n"
        "Ищу предложения по <b>Яндекс Маркету</b>, <b>Ozon</b>, <b>Wildberries</b> "
        "и дополнительным источникам Рунета.\n\n"
        "Отправьте название товара обычным сообщением или используйте команду "
        "<code>/find ноутбук lenovo 16gb</code>."
    )


def _search_hint_text() -> str:
    return (
        "<b>Как искать</b>\n"
        "Просто отправьте название товара одним сообщением.\n\n"
        "<b>Примеры:</b>\n"
        "• <code>ножи для кухни</code>\n"
        "• <code>ноутбук lenovo 16gb ssd</code>\n"
        "• <code>термопринтер этикеток xprinter</code>"
    )


def _sources_text() -> str:
    return (
        "<b>Источники MVP</b>\n"
        "1. Яндекс Маркет\n"
        "2. Ozon\n"
        "3. Wildberries\n"
        "4. Динамический поиск по другим ресурсам Рунета"
    )


def _help_text() -> str:
    return (
        "<b>Подсказка</b>\n"
        "• Введите товар обычным сообщением.\n"
        "• Нажмите <b>История</b>, чтобы повторить прошлый запрос.\n"
        "• Если один из источников временно ограничил доступ, сервис всё равно "
        "покажет частичный результат по остальным."
    )


def _format_price(value: float | None, prefix: str = "") -> str:
    if value is None:
        return "цена не найдена"
    return f"{prefix}{value:,.0f} ₽".replace(",", " ")


def _source_label(source: str) -> str:
    return SOURCE_LABELS.get(source, source)


def _humanize_reason(reason: str) -> str:
    mapping = {
        "title_match": "совпадение названия",
        "lemma_match": "совпадение по леммам",
        "price_cluster": "цена близка к рынку",
        "price_outlier": "ценовой выброс",
        "attribute:brand": "совпадение бренда",
        "attribute:model": "совпадение модели",
        "attribute:size": "совпадение характеристик",
    }
    return mapping.get(reason, reason.replace("attribute:", "совпадение: "))


def _is_https_url(url: str) -> bool:
    parsed = urlparse(url)
    return parsed.scheme == "https" and bool(parsed.netloc)


def _miniapp_result_url(base_url: str, search_id: UUID) -> str:
    params = urlencode({"search_id": str(search_id)})
    return f"{base_url}?{params}"


async def _configure_bot_ui(bot: Bot, miniapp_url: str) -> None:
    await bot.set_my_commands(
        [
            BotCommand(command="start", description="Запуск и меню"),
            BotCommand(command="find", description="Поиск товара"),
            BotCommand(command="history", description="История запросов"),
            BotCommand(command="sources", description="Источники"),
        ]
    )

    if _is_https_url(miniapp_url):
        await bot.set_chat_menu_button(
            menu_button=MenuButtonWebApp(
                text="Open",
                web_app=WebAppInfo(url=miniapp_url),
            )
        )
        return

    await bot.set_chat_menu_button(menu_button=MenuButtonCommands())


async def run_bot(container: AppContainer) -> None:
    token = container.settings.telegram_bot_token
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is not configured")

    await container.startup()
    bot = Bot(token=token)
    await _configure_bot_ui(bot, container.settings.miniapp_url)
    dp = create_dispatcher(container)
    try:
        await dp.start_polling(bot)
    finally:
        await bot.session.close()
