from app.services.normalizer import QueryNormalizer


def test_normalizer_corrects_typo_and_extracts_attributes() -> None:
    normalizer = QueryNormalizer()

    result = normalizer.normalize("ноутубк lenovo 16gb")

    assert result.corrected_query.startswith("ноутбук")
    assert result.expected_attributes.brand == "lenovo"
    assert result.expected_attributes.numeric["capacity"] == "16 gb"


def test_normalizer_expands_synonyms() -> None:
    normalizer = QueryNormalizer()

    result = normalizer.normalize("гарнитура bluetooth")

    assert any("наушники" in item for item in result.synonyms)


def test_normalizer_corrects_spinner_typo() -> None:
    normalizer = QueryNormalizer()

    result = normalizer.normalize("спинер")

    assert result.corrected_query == "спиннер"
    assert result.canonical_query == "спиннер"
