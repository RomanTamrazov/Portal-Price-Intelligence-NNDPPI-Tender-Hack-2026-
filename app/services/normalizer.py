from __future__ import annotations

import re
from collections import defaultdict

from pymorphy3 import MorphAnalyzer
from symspellpy import SymSpell, Verbosity

from app.schemas import ExpectedAttributes, NormalizedQuery

TOKEN_RE = re.compile(r"[a-zA-Zа-яА-ЯёЁ0-9\-+./]+")
BRAND_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9\-]{1,}$")

SYNONYM_GROUPS: dict[str, list[str]] = {
    "смартфон": ["телефон", "мобильный", "мобильник"],
    "ноутбук": ["лэптоп", "ноут"],
    "наушники": ["гарнитура", "earbuds"],
    "спиннер": ["спинер", "fidget spinner"],
    "флешка": ["usb-флешка", "usb накопитель", "накопитель"],
    "жесткий диск": ["hdd", "внешний диск"],
    "шуруповерт": ["дрель-шуруповерт", "дрель шуруповерт"],
    "принтер": ["мфу", "печатающее устройство"],
    "картридж": ["тонер", "расходник"],
}

TYPO_OVERRIDES = {
    "спинер": "спиннер",
}

DOMAIN_LEXICON = {
    "gb",
    "tb",
    "mb",
    "mah",
    "вт",
    "мм",
    "см",
    "м",
    "л",
    "шт",
    "inch",
    "дюйм",
    "ssd",
    "hdd",
    "usb",
    "type-c",
    "bluetooth",
}

EN_TO_RU_LAYOUT = str.maketrans(
    "qwertyuiop[]asdfghjkl;'zxcvbnm,.",
    "йцукенгшщзхъфывапролджэячсмитьбю",
)


class QueryNormalizer:
    def __init__(self) -> None:
        self.morph = MorphAnalyzer()
        self.symspell = SymSpell(max_dictionary_edit_distance=2, prefix_length=7)
        self._build_dictionary()
        self.synonym_index = self._build_synonym_index()

    def _build_dictionary(self) -> None:
        base_terms = set(DOMAIN_LEXICON)
        for canonical, aliases in SYNONYM_GROUPS.items():
            base_terms.update(TOKEN_RE.findall(canonical.lower()))
            for alias in aliases:
                base_terms.update(TOKEN_RE.findall(alias.lower()))

        for term in base_terms:
            self.symspell.create_dictionary_entry(term, 10)
        for seed in (
            "apple samsung xiaomi lenovo hp asus canon epson logitech bosch makita dewalt"
        ).split():
            self.symspell.create_dictionary_entry(seed, 20)

    def _build_synonym_index(self) -> dict[str, list[str]]:
        index: dict[str, list[str]] = defaultdict(list)
        for canonical, aliases in SYNONYM_GROUPS.items():
            family = [canonical, *aliases]
            tokens = set()
            for item in family:
                tokens.update(TOKEN_RE.findall(item.lower()))
            for token in tokens:
                index[token] = [value for value in family if value != token]
        return dict(index)

    def normalize(self, query: str) -> NormalizedQuery:
        cleaned = self._cleanup(query)
        layout_fixed = self._maybe_fix_layout(cleaned)
        tokens = TOKEN_RE.findall(layout_fixed.lower())
        corrected_tokens = [self._correct_token(token) for token in tokens]
        lemmas = [self._lemma(token) for token in corrected_tokens]
        synonyms = self._expand_synonyms(corrected_tokens + lemmas)
        canonical_query = " ".join(dict.fromkeys(corrected_tokens))

        return NormalizedQuery(
            original_query=query,
            corrected_query=" ".join(corrected_tokens),
            canonical_query=canonical_query,
            tokens=corrected_tokens,
            lemmas=lemmas,
            synonyms=synonyms,
            negative_terms=[],
            expected_attributes=self._extract_attributes(layout_fixed, corrected_tokens),
        )

    def _cleanup(self, query: str) -> str:
        query = query.replace("\u00a0", " ")
        query = re.sub(r"[^\w\s\-+./]", " ", query, flags=re.UNICODE)
        return re.sub(r"\s+", " ", query).strip()

    def _maybe_fix_layout(self, query: str) -> str:
        latin_tokens = TOKEN_RE.findall(query.lower())
        if latin_tokens and all(re.fullmatch(r"[a-z0-9\-+./]+", token) for token in latin_tokens):
            converted = query.lower().translate(EN_TO_RU_LAYOUT)
            if re.search(r"[а-яё]", converted):
                return converted
        return query

    def _correct_token(self, token: str) -> str:
        if any(char.isdigit() for char in token) or len(token) <= 2:
            return token
        if token in TYPO_OVERRIDES:
            return TYPO_OVERRIDES[token]
        if token in DOMAIN_LEXICON or token in self.synonym_index:
            return token

        suggestions = self.symspell.lookup(
            token,
            verbosity=Verbosity.TOP,
            max_edit_distance=1,
            include_unknown=True,
        )
        if not suggestions:
            return token
        suggestion = suggestions[0].term
        return suggestion if suggestion else token

    def _lemma(self, token: str) -> str:
        if BRAND_RE.match(token):
            return token.lower()
        parsed = self.morph.parse(token)
        return parsed[0].normal_form if parsed else token

    def _expand_synonyms(self, tokens: list[str]) -> list[str]:
        synonyms: list[str] = []
        for token in tokens:
            synonyms.extend(self.synonym_index.get(token, []))
        return list(dict.fromkeys(synonyms))

    def _extract_attributes(self, source_text: str, tokens: list[str]) -> ExpectedAttributes:
        text = source_text.lower()
        numeric = {}

        patterns = {
            "capacity": r"(\d+)\s?(gb|гб|tb|тб)",
            "power": r"(\d+)\s?(w|вт)",
            "screen": r"(\d+(?:[.,]\d+)?)\s?(?:\"|дюйм|inch)",
            "length": r"(\d+)\s?(мм|см|м)",
            "quantity": r"(\d+)\s?(шт|pcs|piece)",
        }
        for name, pattern in patterns.items():
            match = re.search(pattern, text)
            if match:
                numeric[name] = " ".join(part for part in match.groups() if part)

        brand = None
        for token in tokens:
            if BRAND_RE.match(token) and token not in DOMAIN_LEXICON and not token.isdigit():
                brand = token
                break

        return ExpectedAttributes(
            brand=brand,
            quantity=numeric.get("quantity"),
            size=numeric.get("screen") or numeric.get("length"),
            keywords=[token for token in tokens if len(token) > 2][:6],
            numeric=numeric,
        )
