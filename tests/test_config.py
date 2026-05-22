from pathlib import Path

from app.core.config import PROJECT_ROOT, Settings


def test_settings_env_file_is_project_absolute_path() -> None:
    env_file = Settings.model_config.get("env_file")

    assert isinstance(env_file, Path)
    assert env_file.is_absolute()
    assert env_file == PROJECT_ROOT / ".env"
