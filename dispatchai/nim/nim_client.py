"""
nim/nim_client.py
─────────────────
Shared async NIM inference client for all DispatchAI agents.

STUB_MODE=True  → returns hardcoded JSON matching each agent's output shape.
                  Use this before NIM containers are running.
STUB_MODE=False → calls real Nemotron NIM endpoints (cloud or local GX10).

Cloud API (set NVIDIA_API_KEY):
  NIM_NANO_URL  = https://integrate.api.nvidia.com/v1  (default when key is set)
  NIM_SUPER_URL = https://integrate.api.nvidia.com/v1  (default when key is set)

Local NIM containers (no API key needed):
  NIM_NANO_URL  = http://localhost:8081/v1
  NIM_SUPER_URL = http://localhost:8082/v1
"""

from __future__ import annotations

import json
import os
import time
import asyncio
import logging

import httpx

log = logging.getLogger(__name__)

# ── Toggle this to False once NIM containers or API key are available ─────────
STUB_MODE: bool = os.getenv("NIM_STUB_MODE", "true").lower() != "false"

# If NVIDIA_API_KEY is set, default to NVIDIA's cloud inference endpoint.
# Otherwise fall back to local NIM container ports.
_NVIDIA_API_KEY: str = os.getenv("NVIDIA_API_KEY", "")
_CLOUD_BASE = "https://integrate.api.nvidia.com/v1"
_DEFAULT_NANO_URL  = _CLOUD_BASE if _NVIDIA_API_KEY else "http://localhost:8081/v1"
_DEFAULT_SUPER_URL = _CLOUD_BASE if _NVIDIA_API_KEY else "http://localhost:8082/v1"

NIM_ENDPOINTS: dict[str, str] = {
    "nano":  os.getenv("NIM_NANO_URL",  _DEFAULT_NANO_URL),
    "super": os.getenv("NIM_SUPER_URL", _DEFAULT_SUPER_URL),
}

# Model name strings sent in the API payload.
# The cloud API uses the "nvidia/" namespace prefix.
NIM_MODELS: dict[str, str] = {
    "nano":  "nvidia/nemotron-3-nano-30b-a3b",
    "super": "nvidia/nemotron-3-super-120b-a12b",
}

# ── Stub responses keyed by (model_tier, agent_hint) ─────────────────────────
# agent_hint is passed by each agent so stubs can return realistic shapes.
_STUBS: dict[str, object] = {
    "transcription": {
        "chunk_id": 1,
        "timestamp": time.time(),
        "text": "My husband collapsed, he's not breathing. We're at 412 Laurel Street in Santa Cruz.",
        "confidence": 0.97,
    },
    "triage": {
        "emergency_type": "MEDICAL",
        "sub_type": "CARDIAC_ARREST",
        "severity": "CRITICAL",
        "persons_involved": 1,
        "immediate_danger": True,
        "confidence": 0.94,
    },
    "location": {
        "raw_mention": "412 Laurel Street in Santa Cruz",
        "street_number": "412",
        "street_name": "Laurel Street",
        "city": "Santa Cruz",
        "confidence": 0.95,
    },
    # Dispatch stub — turn 0: Super queries available units
    "dispatch_tool_call": [
        {
            "id": "call_stub_001",
            "type": "function",
            "function": {
                "name": "get_available_units",
                "arguments": json.dumps({
                    "unit_type": "EMS",
                    "incident_lat": 36.9741,
                    "incident_lng": -122.0308,
                    "max_results": 3,
                }),
            },
        }
    ],
    # Dispatch stub — turn 1: Super dispatches closest unit after seeing results
    "dispatch_unit_call": [
        {
            "id": "call_stub_002",
            "type": "function",
            "function": {
                "name": "dispatch_unit",
                "arguments": json.dumps({
                    "unit_id": "E-1",
                    "incident_id": "INC-STUB",
                    "incident_lat": 36.9741,
                    "incident_lng": -122.0308,
                }),
            },
        }
    ],
    # Dispatch stub — turn 2: Super confirms and returns final reasoning
    "dispatch_final": "Unit E-1 (MEDIC-1) dispatched to incident location. EMS response confirmed.",
    "scribe": {
        "incident_id": "INC-STUB",
        "call_start": "",
        "caller_description": "Caller reports husband unconscious, not breathing at 412 Laurel Street.",
        "emergency_type": "MEDICAL",
        "sub_type": "CARDIAC_ARREST",
        "severity": "CRITICAL",
        "location": "412 Laurel Street, Santa Cruz, CA",
        "persons_involved": 1,
        "units_dispatched": [],
        "timeline": [],
        "status": "ACTIVE",
    },
    "supervisor": {
        "alert_id": "ALT-STUB",
        "severity": "INFO",
        "message": "All agents operating nominally. Pipeline healthy.",
        "requires_human_decision": False,
        "context": {},
    },
}


async def nim_complete(
    model_tier: str,
    messages: list[dict],
    tools: list[dict] | None = None,
    response_format: dict | None = None,
    agent_hint: str = "",
    _stub_turn: int = 0,
) -> str | list:
    """
    Send a chat completion request to the appropriate NIM endpoint.

    Args:
        model_tier:      "nano" or "super"
        messages:        OpenAI-style message list
        tools:           Tool definitions for function-calling (Super only)
        response_format: e.g. {"type": "json_object"} for JSON mode
        agent_hint:      Agent name string for stub routing ("triage", "location", …)
        _stub_turn:      Internal: 0 = first call, 1 = tool-result follow-up

    Returns:
        str  if the model returned a text response
        list if the model returned tool_calls (list of tool call dicts)
    """
    if STUB_MODE:
        await asyncio.sleep(0.05)  # simulate minimal latency in stub mode
        return _stub_response(agent_hint, _stub_turn)

    endpoint = NIM_ENDPOINTS[model_tier]
    model_name = NIM_MODELS[model_tier]

    payload: dict = {
        "model": model_name,
        "messages": messages,
        "max_tokens": 2048,
        "temperature": 0.1,
    }
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    if response_format:
        payload["response_format"] = response_format

    headers: dict[str, str] = {}
    if _NVIDIA_API_KEY:
        headers["Authorization"] = f"Bearer {_NVIDIA_API_KEY}"

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.post(f"{endpoint}/chat/completions", json=payload, headers=headers)
            resp.raise_for_status()
            data = resp.json()

        choice = data["choices"][0]["message"]
        if choice.get("tool_calls"):
            return choice["tool_calls"]
        return choice.get("content", "")

    except httpx.HTTPStatusError as e:
        log.error("NIM HTTP error %s: %s", e.response.status_code, e.response.text)
        raise
    except httpx.RequestError as e:
        log.error("NIM connection error (%s): %s. Is the NIM container running?", model_tier, e)
        raise


def _stub_response(agent_hint: str, turn: int) -> str | list:
    """Return a realistic stub response for the given agent."""
    if agent_hint == "dispatch":
        if turn == 0:
            return _STUBS["dispatch_tool_call"]
        if turn == 1:
            return _STUBS["dispatch_unit_call"]
        return _STUBS["dispatch_final"]
    stub = _STUBS.get(agent_hint)
    if stub is None:
        return json.dumps({"status": "ok", "agent": agent_hint})
    if isinstance(stub, (dict, list)):
        return json.dumps(stub)
    return str(stub)


async def health_check(model_tier: str) -> bool:
    """Ping the NIM endpoint. Returns True if reachable."""
    if STUB_MODE:
        return True
    hdr = {"Authorization": f"Bearer {_NVIDIA_API_KEY}"} if _NVIDIA_API_KEY else {}
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(f"{NIM_ENDPOINTS[model_tier]}/models", headers=hdr)
            return resp.status_code == 200
    except Exception:
        return False
