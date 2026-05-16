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
from pathlib import Path

import httpx
from dotenv import load_dotenv

log = logging.getLogger(__name__)

# Load env vars from dispatchai/.env for standalone scripts.
_ENV_PATH = Path(__file__).resolve().parents[1] / ".env"
load_dotenv(dotenv_path=_ENV_PATH, override=False)
load_dotenv(override=False)
NIM_MAX_TOKENS = int(os.getenv("NIM_MAX_TOKENS", "192"))
NIM_TIMEOUT_SECONDS = float(os.getenv("NIM_TIMEOUT_SECONDS", "15"))
NIM_REQUEST_RETRIES = int(os.getenv("NIM_REQUEST_RETRIES", "2"))
# ── Toggle this to False once NIM containers or API key are available ─────────
STUB_MODE: bool = os.getenv("NIM_STUB_MODE", "true").lower() != "false"

# Default to local model runtime on Spark/OpenClaw/Ollama.
# You can still explicitly point to cloud by setting NIM_*_URL.
_NVIDIA_API_KEY: str = os.getenv("NVIDIA_API_KEY", "")
_DEFAULT_NANO_URL  = "http://localhost:11434/v1"
_DEFAULT_SUPER_URL = "http://localhost:11434/v1"

NIM_ENDPOINTS: dict[str, str] = {
    "nano":  os.getenv("NIM_NANO_URL",  _DEFAULT_NANO_URL),
    "super": os.getenv("NIM_SUPER_URL", _DEFAULT_SUPER_URL),
}

# Model name strings sent in the API payload.
# The cloud API uses the "nvidia/" namespace prefix.
NIM_MODELS: dict[str, str] = {
    "nano":  os.getenv("NIM_NANO_MODEL", "nemotron3:33b"),
    "super": os.getenv("NIM_SUPER_MODEL", "nemotron3:33b"),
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
        "max_tokens": NIM_MAX_TOKENS,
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

    last_request_error: Exception | None = None
    for attempt in range(1, NIM_REQUEST_RETRIES + 2):
        try:
            async with httpx.AsyncClient(timeout=NIM_TIMEOUT_SECONDS) as client:
                resp = await client.post(f"{endpoint}/chat/completions", json=payload, headers=headers)
                resp.raise_for_status()
                data = resp.json()

            choice = data["choices"][0]["message"]
            if choice.get("tool_calls"):
                return choice["tool_calls"]
            content = (choice.get("content") or "").strip()
            if not content and response_format and response_format.get("type") == "json_object":
                log.warning(
                    "NIM returned empty content for %s — local models may ignore json_object mode",
                    agent_hint or model_tier,
                )
                return "{}"
            return content
        except httpx.HTTPStatusError as e:
            # HTTP errors are usually deterministic; don't retry blindly.
            log.error("NIM HTTP error %s: %s", e.response.status_code, e.response.text)
            raise
        except httpx.RequestError as e:
            last_request_error = e
            if attempt <= NIM_REQUEST_RETRIES:
                log.warning(
                    "NIM request error (%s) attempt %d/%d: %s",
                    model_tier,
                    attempt,
                    NIM_REQUEST_RETRIES + 1,
                    e,
                )
                await asyncio.sleep(0.35 * attempt)
                continue
            log.error("NIM connection error (%s): %s. Is the NIM container running?", model_tier, e)
            raise

    # Defensive fallback (should never be reached because we raise above).
    if last_request_error:
        raise last_request_error
    return ""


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


async def nim_transcribe(audio_bytes: bytes, sample_rate: int = 16_000) -> str:
    """
    Transcribe raw PCM audio bytes using NVIDIA Parakeet TDT via Riva gRPC.

    Requires NVIDIA_API_KEY to be set. Falls back to empty string on error.

    Args:
        audio_bytes:  Raw 16-bit signed PCM mono audio (LINEAR_PCM).
        sample_rate:  Sample rate in Hz (default 16000).

    Returns:
        Transcript string, or "" if transcription failed.
    """
    if not _NVIDIA_API_KEY:
        log.warning("[transcribe] NVIDIA_API_KEY not set — cannot transcribe audio")
        return ""

    if STUB_MODE:
        await asyncio.sleep(0.05)
        return "My husband collapsed, he's not breathing. We're at 412 Laurel Street in Santa Cruz."

    # NVIDIA hosted Parakeet ASR uses Riva gRPC on grpc.nvcf.nvidia.com.
    # Defaulting to Parakeet CTC function-id from NVIDIA build docs.
    nvcf_server = os.getenv("NIM_ASR_GRPC_SERVER", "grpc.nvcf.nvidia.com:443")
    function_id = os.getenv("NIM_ASR_FUNCTION_ID", "1598d209-5e27-4d3c-8079-4751568b1081")

    try:
        import riva.client as riva
    except ImportError:
        log.error("[transcribe] nvidia-riva-client not installed. Run: pip install nvidia-riva-client")
        return ""

    try:
        metadata_args = [
            ["function-id", function_id],
            ["authorization", f"Bearer {_NVIDIA_API_KEY}"],
        ]
        # nvidia-riva-client constructor signatures vary by version.
        # Try modern signature first, then fall back.
        try:
            auth = riva.Auth(
                uri=nvcf_server,
                use_ssl=True,
                metadata_args=metadata_args,
            )
        except TypeError:
            auth = riva.Auth(
                nvcf_server,
                use_ssl=True,
                metadata_args=metadata_args,
            )
        asr = riva.ASRService(auth)
        recognition_config = riva.RecognitionConfig(
            encoding=riva.AudioEncoding.LINEAR_PCM,
            language_code="en-US",
            max_alternatives=1,
            enable_automatic_punctuation=True,
            verbatim_transcripts=False,
            sample_rate_hertz=sample_rate,
            audio_channel_count=1,
        )
        # NVCF-hosted Parakeet rejects offline mode for short chunks; use streaming.
        streaming_config = riva.StreamingRecognitionConfig(
            config=recognition_config,
            interim_results=False,
        )

        def _stream_transcribe() -> str:
            chunk_bytes = int(sample_rate * 2 * 0.1)  # 100ms of int16 mono PCM
            parts: list[str] = []

            def _audio_chunks():
                for i in range(0, len(audio_bytes), chunk_bytes):
                    yield audio_bytes[i : i + chunk_bytes]

            responses = asr.streaming_response_generator(
                audio_chunks=_audio_chunks(),
                streaming_config=streaming_config,
            )
            for response in responses:
                if not response.results:
                    continue
                for result in response.results:
                    if result.alternatives:
                        parts.append(result.alternatives[0].transcript)
            return " ".join(parts).strip()

        loop = asyncio.get_event_loop()
        transcript = await loop.run_in_executor(None, _stream_transcribe)
        log.debug("[transcribe] gRPC streaming ASR: %s", transcript[:80])
        return transcript

    except Exception as e:
        log.error("[transcribe] gRPC ASR error: %s", e)
        return ""


async def nim_synthesize(text: str, speaker: str = "caller") -> bytes | None:
    """
    Neural TTS via NVIDIA Riva (FastPitch + HiFi-GAN on NVCF or local Riva server).

    Returns 16-bit LINEAR_PCM mono audio bytes, or None to fall back to browser speechSynthesis.

    Env:
      NIM_TTS_GRPC_SERVER   (default grpc.nvcf.nvidia.com:443)
      NIM_TTS_FUNCTION_ID   (Riva TTS function on build.nvidia.com)
      NIM_TTS_VOICE_CALLER  (e.g. English-US.Female-1)
      NIM_TTS_VOICE_DISPATCH (e.g. English-US.Male-1)
    """
    if not text.strip():
        return None
    if STUB_MODE or not _NVIDIA_API_KEY:
        return None

    nvcf_server = os.getenv("NIM_TTS_GRPC_SERVER", "grpc.nvcf.nvidia.com:443")
    function_id = os.getenv("NIM_TTS_FUNCTION_ID", "")
    if not function_id:
        log.debug("[tts] NIM_TTS_FUNCTION_ID not set — use browser voices or deploy Riva TTS")
        return None

    voice = os.getenv(
        "NIM_TTS_VOICE_DISPATCH" if speaker == "dispatch" else "NIM_TTS_VOICE_CALLER",
        "English-US.Male-1" if speaker == "dispatch" else "English-US.Female-1",
    )
    sample_rate = int(os.getenv("NIM_TTS_SAMPLE_RATE", "22050"))

    try:
        import riva.client as riva
    except ImportError:
        return None

    try:
        metadata_args = [
            ["function-id", function_id],
            ["authorization", f"Bearer {_NVIDIA_API_KEY}"],
        ]
        try:
            auth = riva.Auth(uri=nvcf_server, use_ssl=True, metadata_args=metadata_args)
        except TypeError:
            auth = riva.Auth(nvcf_server, use_ssl=True, metadata_args=metadata_args)

        tts = riva.SpeechSynthesisService(auth)

        def _synth() -> bytes:
            resp = tts.synthesize(
                text,
                voice_name=voice,
                language_code="en-US",
                sample_rate_hz=sample_rate,
                encoding=riva.AudioEncoding.LINEAR_PCM,
            )
            return bytes(resp.audio) if resp and resp.audio else b""

        loop = asyncio.get_event_loop()
        audio = await loop.run_in_executor(None, _synth)
        return audio if audio else None
    except Exception as e:
        log.warning("[tts] Riva synthesis failed (%s): %s", speaker, e)
        return None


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
