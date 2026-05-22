from fastapi.testclient import TestClient

from app.main import create_app


class StubSearchService:
    def __init__(self, sample_result, sample_history) -> None:
        self.sample_result = sample_result
        self.sample_history = sample_history

    async def run_search(self, request):
        return self.sample_result

    async def get_result(self, search_id):
        return self.sample_result

    async def get_history(self, limit=20, telegram_user_id=None):
        return self.sample_history


def test_api_endpoints(sample_result, sample_history) -> None:
    app = create_app()
    app.state.container.search_service = StubSearchService(sample_result, sample_history)

    with TestClient(app) as client:
        create_response = client.post("/api/v1/search", json={"query": "ноутбук lenovo 16gb"})
        assert create_response.status_code == 200
        assert create_response.json()["search_id"] == str(sample_result.search_id)

        get_response = client.get(f"/api/v1/search/{sample_result.search_id}")
        assert get_response.status_code == 200
        assert get_response.json()["original_query"] == "ноутбук lenovo 16gb"

        history_response = client.get("/api/v1/history")
        assert history_response.status_code == 200
        assert history_response.json()[0]["query"] == "ноутбук lenovo 16gb"
