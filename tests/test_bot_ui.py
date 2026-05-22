from types import SimpleNamespace

from app.bot.main import _result_keyboard
from app.core.config import Settings


def test_result_keyboard_omits_web_app_for_http_url(sample_result) -> None:
    container = SimpleNamespace(
        settings=Settings(MINIAPP_URL="http://127.0.0.1:8000/miniapp")
    )

    keyboard = _result_keyboard(container, sample_result)

    assert keyboard.inline_keyboard[0][0].web_app is None
    assert keyboard.inline_keyboard[0][0].url == "https://market.yandex.ru/product/123"


def test_result_keyboard_uses_web_app_for_https_url(sample_result) -> None:
    container = SimpleNamespace(
        settings=Settings(MINIAPP_URL="https://miniapp.example.com")
    )

    keyboard = _result_keyboard(container, sample_result)

    assert keyboard.inline_keyboard[0][0].web_app is not None
    assert keyboard.inline_keyboard[0][0].text == "Open Mini App"
