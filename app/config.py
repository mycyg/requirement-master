from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    database_url: str = "sqlite:////srv/yqgl/data/yqgl.db"
    data_dir: Path = Path("/srv/yqgl/data")
    app_env: str = "development"
    cookie_secret: str = "dev-change-me"
    cookie_secure: bool = False
    # Admin accounts can't be claimed by merely typing the nickname (the LAN
    # nickname-identity model otherwise lets anyone become admin). A fresh
    # device claiming an admin nickname must present this secret; an already-
    # onboarded admin device passes via its durable client token. Empty ⇒ admin
    # claims from new devices are refused outright (the operator must set this
    # to onboard an admin on a new device).
    admin_claim_secret: str = ""

    llm_base_url: str = "https://api.deepseek.com/anthropic"
    llm_model: str = "deepseek-v4-pro"
    llm_api_key: str = ""

    asr_base_url: str = "http://127.0.0.1:8001"
    asr_model: str = "Qwen/Qwen3-ASR-1.7B"

    tts_base_url: str = "http://127.0.0.1:8002"

    internal_base_url: str = "http://127.0.0.1:8080"

    voice_max_bytes: int = 25 * 1024 * 1024
    meeting_max_bytes: int = 250 * 1024 * 1024

    macos_client_download_url: str = (
        "https://github.com/mycyg/requirement-master/releases/download/"
        "client-macos-v0.3.4/"
        "yqgl-client-macos-universal-unsigned.dmg"
    )
    macos_client_size_bytes: int = 13916452

    cors_allow_origins: list[str] = ["*"]


settings = Settings()
