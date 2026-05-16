from __future__ import annotations

import json
import os
import time
from typing import Any, Optional

import httpx

# Local model runtime defaults (Spark/Ollama/OpenClaw stack on :11434).
# Override with env vars when needed.
STUB_MODE = os.getenv("NIM_STUB_MODE", "false").lower() == "true"

NIM_ENDPOINTS: dict[str, str] = {
    "nano": os.getenv("NIM_NANO_URL", "http://localhost:11434/v1"),
    "super": os.getenv("NIM_SUPER_URL", "http://localhost:11434/v1"),
}

# Optional mapping from shorthand key -> model ID hosted by the endpoint.
# Override from callers if your deployment uses different IDs.
MODEL_IDS: dict[str, str] = {
    "nano": os.getenv("NIM_NANO_MODEL", "nemotron3:33b"),
    "super": os.getenv("NIM_SUPER_MODEL", "nemotron3:33b"),
}


class NIMClientError(RuntimeError):
    """Raised when a NIM request fails or returns an invalid payload."""


def _last_message_text(messages: list[dict[str, Any]]) -> str:
    if not messages:
        return ""
    content = messages[-1].get("content", "")
    if isinstance(content, str):
        return content.lower()
    return str(content).lower()


def _stub_json_for_prompt(prompt_text: str) -> dict[str, Any]:
    now = time.time()

    if "triage" in prompt_text or "emergency_type" in prompt_text:
        return {
            "emergency_type": "MEDICAL",
            "sub_type": "CARDIAC_ARREST",
            "severity": "CRITICAL",
            "persons_involved": 1,
            "immediate_danger": True,
            "confidence": 0.92,
        }

    if "location" in prompt_text or "address" in prompt_text:
        return {
            "address": "412 Laurel Street, Santa Cruz, CA",
            "lat": 36.9741,
            "lng": -122.0308,
            "confidence": 0.87,
        }

    if "dispatch" in prompt_text or "units_dispatched" in prompt_text:
        return {
            "decision": "DISPATCHED",
            "units_dispatched": [
                {"unit_id": "EMS-101", "unit_type": "EMS", "eta_seconds": 180, "dispatched_at": now},
                {"unit_id": "EMS-102", "unit_type": "EMS", "eta_seconds": 240, "dispatched_at": now},
            ],
            "confidence": 0.89,
        }

    if "report" in prompt_text or "scribe" in prompt_text:
        return {
            "incident_summary": "Caller reports husband collapsed and not breathing.",
            "status": "ACTIVE",
            "recommendation": "Continue CPR guidance while units en route.",
            "last_updated": now,
        }

    if "transcrib" in prompt_text:
        return {
            "chunk_id": 1,
            "timestamp": now,
            "text": "My husband collapsed and he is not breathing.",
            "confidence": 0.93,
        }

    return {"status": "ok", "timestamp": now}


def _stub_tool_calls() -> list[dict[str, Any]]:
    return [
        {
            "id": "call_dispatch_unit_1",
            "type": "function",
            "function": {
                "name": "dispatch_unit",
                "arguments": json.dumps(
                    {
                        "incident_id": "INC-001",
                        "unit_id": "EMS-101",
                        "priority": "CRITICAL",
                    }
                ),
            },
        }
    ]


async def nim_complete(
    model: str,
    messages: list[dict[str, Any]],
    tools: Optional[list[dict[str, Any]]] = None,
    response_format: Optional[dict[str, Any]] = None,
    max_tokens: int = 1024,
    timeout_seconds: float = 30.0,
) -> Any:
    """
    Shared async NIM completion helper.

    Returns either:
    - text content (`str`)
    - tool calls (`list[dict]`) when the model chooses function calling
    """
    if model not in NIM_ENDPOINTS:
        raise NIMClientError(f"Unknown model key '{model}'. Expected one of {list(NIM_ENDPOINTS)}")

    if STUB_MODE:
        prompt_text = _last_message_text(messages)
        if tools:
            return _stub_tool_calls()
        if response_format and response_format.get("type") == "json_object":
            return json.dumps(_stub_json_for_prompt(prompt_text))
        return json.dumps(_stub_json_for_prompt(prompt_text))

    payload: dict[str, Any] = {
        "model": MODEL_IDS.get(model, model),
        "messages": messages,
        "max_tokens": max_tokens,
    }
    if tools:
        payload["tools"] = tools
    if response_format:
        payload["response_format"] = response_format

    endpoint = f"{NIM_ENDPOINTS[model]}/chat/completions"

    try:
        async with httpx.AsyncClient(timeout=timeout_seconds) as client:
            response = await client.post(endpoint, json=payload)
            response.raise_for_status()
            data = response.json()
    except httpx.HTTPError as exc:
        raise NIMClientError(f"NIM request failed for model '{model}' at {endpoint}: {exc}") from exc

    try:
        choice = data["choices"][0]["message"]
    except (KeyError, IndexError, TypeError) as exc:
        raise NIMClientError(f"Unexpected NIM response shape: {data}") from exc

    if choice.get("tool_calls"):
        return choice["tool_calls"]
    return choice.get("content", "")


async def nim_healthcheck(model: str) -> bool:
    """Quick readiness probe for a model endpoint."""
    if model not in NIM_ENDPOINTS:
        return False
    if STUB_MODE:
        return True
    test_messages = [{"role": "user", "content": "healthcheck"}]
    try:
        await nim_complete(model=model, messages=test_messages, max_tokens=8)
        return True
    except NIMClientError:
        return False

