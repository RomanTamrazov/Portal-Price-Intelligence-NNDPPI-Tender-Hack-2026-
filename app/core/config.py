from __future__ import annotations

from functools import cached_property
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

PROJECT_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    app_name: str = Field(default="Portal Price Intelligence", alias="APP_NAME")
    environment: str = Field(default="dev", alias="ENVIRONMENT")
    host: str = Field(default="0.0.0.0", alias="HOST")
    port: int = Field(default=8000, alias="PORT")
    sql_echo: bool = Field(default=False, alias="SQL_ECHO")
    database_url: str | None = Field(default=None, alias="DATABASE_URL")

    groq_api_key: str | None = Field(default=None, alias="GROQ_API_KEY")
    groq_model: str = Field(default="llama-3.1-8b-instant", alias="GROQ_MODEL")
    groq_base_url: str = Field(default="https://api.groq.com/openai/v1", alias="GROQ_BASE_URL")

    ollama_base_url: str = Field(default="http://127.0.0.1:11434", alias="OLLAMA_BASE_URL")
    ollama_model: str = Field(default="llama3.2:1b", alias="OLLAMA_MODEL")

    telegram_bot_token: str | None = Field(default=None, alias="TELEGRAM_BOT_TOKEN")
    telegram_bot_username: str | None = Field(default=None, alias="TELEGRAM_BOT_USERNAME")
    miniapp_url: str = Field(default="http://127.0.0.1:8000/miniapp", alias="MINIAPP_URL")

    request_timeout_seconds: float = Field(default=15.0, alias="REQUEST_TIMEOUT_SECONDS")
    playwright_timeout_ms: int = Field(default=15_000, alias="PLAYWRIGHT_TIMEOUT_MS")
    rate_limit_per_source: int = Field(default=3, alias="RATE_LIMIT_PER_SOURCE")
    runet_search_results: int = Field(default=8, alias="RUNET_SEARCH_RESULTS")

    model_config = SettingsConfigDict(
        env_file=PROJECT_ROOT / ".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    @cached_property
    def data_dir(self) -> Path:
        path = PROJECT_ROOT / "data"
        path.mkdir(parents=True, exist_ok=True)
        return path

    @cached_property
    def resolved_database_url(self) -> str:
        if self.database_url:
            return self.database_url
        return f"sqlite+aiosqlite:///{(self.data_dir / 'portal_price.db').as_posix()}"

    @property
    def source_weights(self) -> dict[str, float]:
        return {
            "yandex_market": 1.0,
            "ozon": 0.95,
            "wildberries": 0.93,
            "runet": 0.85,
        }

    @property
    def marketplace_domains(self) -> tuple[str, ...]:
        return ("market.yandex.ru", "ozon.ru", "wildberries.ru")
