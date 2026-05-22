from __future__ import annotations

import json
import logging
import re
from typing import Any

import httpx

from app.core.config import Settings
from app.schemas import ExpectedAttributes, NormalizedQuery

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = """
You normalize Russian procurement and marketplace product queries.
Return JSON only with fields:
canonical_query (string),
synonyms (array of strings),
negative_terms (array of strings),
expected_attributes (object with brand, model, color, material, size, quantity, keywords, numeric).
Keep it concise and avoid inventing facts.
""".strip()


class QueryEnricher:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.client = httpx.AsyncClient(timeout=settings.request_timeout_seconds)

    async def enrich(self, normalized: NormalizedQuery, use_llm: bool = True) -> NormalizedQuery:
        if not use_llm:
            return normalized

        payload = await self._call_groq(normalized)
        if payload is None:
            payload = await self._call_ollama(normalized)
        if payload is None:
            return normalized

        merged_synonyms = list(dict.fromkeys([*normalized.synonyms, *payload.get("synonyms", [])]))
        merged_negative = list(dict.fromkeys([*normalized.negative_terms, *payload.get("negative_terms", [])]))
        expected = self._merge_attributes(normalized.expected_attributes, payload.get("expected_attributes", {}))

        return NormalizedQuery(
            original_query=normalized.original_query,
            corrected_query=normalized.corrected_query,
            canonical_query=payload.get("canonical_query") or normalized.canonical_query,
            tokens=normalized.tokens,
            lemmas=normalized.lemmas,
            synonyms=merged_synonyms,
            negative_terms=merged_negative,
            expected_attributes=expected,
        )

    async def _call_groq(self, normalized: NormalizedQuery) -> dict[str, Any] | None:
        if not self.settings.groq_api_key:
            return None
        body = {
            "model": self.settings.groq_model,
            "temperature": 0.1,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": json.dumps(
                        {
                            "query": normalized.original_query,
                            "corrected_query": normalized.corrected_query,
                            "tokens": normalized.tokens,
                            "lemmas": normalized.lemmas,
                            "synonyms": normalized.synonyms,
                        },
                        ensure_ascii=False,
                    ),
                },
            ],
        }
        try:
            response = await self.client.post(
                f"{self.settings.groq_base_url}/chat/completions",
                headers={"Authorization": f"Bearer {self.settings.groq_api_key}"},
                json=body,
            )
            response.raise_for_status()
            content = response.json()["choices"][0]["message"]["content"]
            return self._parse_json(content)
        except Exception:
            logger.exception("Groq enrichment failed")
            return None

    async def _call_ollama(self, normalized: NormalizedQuery) -> dict[str, Any] | None:
        prompt = (
            f"{SYSTEM_PROMPT}\n\n"
            f"Input JSON: {json.dumps(normalized.model_dump(), ensure_ascii=False)}"
        )
        try:
            response = await self.client.post(
                f"{self.settings.ollama_base_url}/api/generate",
                json={
                    "model": self.settings.ollama_model,
                    "prompt": prompt,
                    "stream": False,
                    "format": "json",
                    "options": {"temperature": 0.1},
                },
            )
            response.raise_for_status()
            return self._parse_json(response.json().get("response", ""))
        except Exception:
            logger.exception("Ollama enrichment failed")
            return None

    def _parse_json(self, text: str) -> dict[str, Any] | None:
        if not text:
            return None
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            match = re.search(r"\{.*\}", text, flags=re.DOTALL)
            if not match:
                return None
            try:
                return json.loads(match.group(0))
            except json.JSONDecodeError:
                return None

    def _merge_attributes(
        self,
        current: ExpectedAttributes,
        updates: dict[str, Any],
    ) -> ExpectedAttributes:
        merged = current.model_dump()
        for key, value in updates.items():
            if value not in (None, "", [], {}):
                if key == "keywords":
                    merged[key] = list(dict.fromkeys([*merged.get(key, []), *value]))
                elif key == "numeric":
                    merged[key] = {**merged.get(key, {}), **value}
                else:
                    merged[key] = value
        return ExpectedAttributes(**merged)

    async def close(self) -> None:
        await self.client.aclose()
