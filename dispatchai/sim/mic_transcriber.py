"""
sim/mic_transcriber.py
───────────────────────
Live microphone → NVIDIA Parakeet ASR → full DispatchAI agent pipeline.

Run the API server on the GX Spark, then run this script on your Mac (mic + ASR).

  # Spark
  cd dispatchai && uvicorn api.main:app --host 0.0.0.0 --port 8000

  # Mac — set dispatchai/.env: DISPATCH_API_URL, NVIDIA_API_KEY, NIM_STUB_MODE=false
  cd dispatchai
  python -m sim.mic_transcriber --list-input-devices
  python -m sim.mic_transcriber --input-device 3 --chunk-seconds 3 --watch

Flow:
  Mic → Parakeet ASR (nim_transcribe) → POST /sim/feed
      → TranscriptionAgent → Triage / Location / Dispatch / Scribe / Supervisor

Use --watch to print agent bus events (triage, dispatch, report) on this terminal.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import queue
import signal
import socket
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx
import numpy as np
from dotenv import load_dotenv

from nim.nim_client import nim_transcribe

log = logging.getLogger(__name__)
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [mic] %(message)s",
    datefmt="%H:%M:%S",
)

# Load env vars from dispatchai/.env for standalone execution.
_ENV_PATH = Path(__file__).resolve().parents[1] / ".env"
load_dotenv(dotenv_path=_ENV_PATH, override=False)
load_dotenv(override=False)

API_BASE    = os.getenv("DISPATCH_API_URL", "http://localhost:8000")
SAMPLE_RATE = 16_000   # Parakeet expects 16 kHz mono
CHANNELS    = 1
DTYPE       = "float32"
SILENCE_RMS = 0.001    # chunks quieter than this are skipped (lowered for sensitivity)

# Bus topics shown when --watch is enabled (full orchestration visibility)
WATCH_TOPICS = frozenset({
    "transcript.chunk",
    "triage.update",
    "location.confirmed",
    "location.updated",
    "location.partial",
    "location.ambiguous",
    "dispatch.confirmed",
    "report.update",
    "supervisor.alert",
    "supervisor.escalation",
})


# ── Helpers ───────────────────────────────────────────────────────────────────

def _ws_url(http_base: str) -> str:
    parsed = urlparse(http_base)
    scheme = "wss" if parsed.scheme == "https" else "ws"
    netloc = parsed.netloc or parsed.path
    return f"{scheme}://{netloc}/ws/dispatch"

def _rms(audio: np.ndarray) -> float:
    return float(np.sqrt(np.mean(audio ** 2)))


def _float32_to_int16_bytes(audio: np.ndarray) -> bytes:
    """Convert float32 [-1, 1] PCM array to int16 bytes for Riva."""
    clipped = np.clip(audio, -1.0, 1.0)
    int16 = (clipped * 32767).astype(np.int16)
    return int16.tobytes()


# ── HTTP helpers ──────────────────────────────────────────────────────────────

def start_call(incident_id: str | None) -> str:
    resp = httpx.post(f"{API_BASE}/call/start", json={"incident_id": incident_id})
    resp.raise_for_status()
    iid = resp.json()["incident_id"]
    log.info("✓ Incident started: %s", iid)
    return iid


async def feed_text(client: httpx.AsyncClient, incident_id: str, text: str) -> bool:
    try:
        resp = await client.post(
            f"{API_BASE}/sim/feed",
            json={"incident_id": incident_id, "text": text},
            timeout=30.0,
        )
        resp.raise_for_status()
        return True
    except httpx.HTTPStatusError as e:
        log.error("feed rejected (%s): %s", e.response.status_code, e.response.text[:200])
    except Exception as e:
        log.warning("feed_text error: %s", e)
    return False


async def end_call(client: httpx.AsyncClient, incident_id: str) -> None:
    try:
        resp = await client.post(
            f"{API_BASE}/call/end",
            json={"incident_id": incident_id},
            timeout=10.0,
        )
        if resp.status_code == 404:
            log.info("Incident %s already closed", incident_id)
            return
        resp.raise_for_status()
        log.info("✓ Incident %s closed", incident_id)
    except Exception as e:
        log.warning("end_call error: %s", e)


def _format_pipeline_event(envelope: dict) -> str | None:
    topic = envelope.get("topic", "")
    if topic not in WATCH_TOPICS:
        return None
    data = envelope.get("data") or {}
    if topic == "transcript.chunk":
        return f"[transcription] {data.get('text', '')[:100]}"
    if topic == "triage.update":
        return (
            f"[triage] {data.get('emergency_type')} / {data.get('sub_type')} "
            f"severity={data.get('severity')} conf={data.get('confidence', 0):.2f}"
        )
    if topic.startswith("location."):
        addr = (
            data.get("resolved_address")
            or data.get("raw_mention")
            or data.get("address")
            or data.get("raw_location")
        )
        conf = data.get("confidence")
        extra = f" conf={conf:.2f}" if conf is not None else ""
        lat, lng = data.get("lat"), data.get("lng")
        coords = f" ({lat:.4f}, {lng:.4f})" if lat is not None and lng is not None else ""
        return f"[location] {topic.split('.', 1)[-1]}: {addr or '(no address)'}{coords}{extra}"
    if topic == "dispatch.confirmed":
        units = data.get("units") or data.get("units_dispatched") or data.get("unit_ids") or []
        addr = (data.get("incident") or {}).get("address", "")
        return f"[dispatch] {len(units)} unit(s) → {addr or '?'}"
    if topic == "report.update":
        rpt = data.get("report") or data
        etype = rpt.get("emergency_type") or rpt.get("triage", {}).get("emergency_type", "?")
        return f"[scribe] report updated — type={etype}"
    if topic == "supervisor.alert":
        return f"[supervisor] alert: {data.get('trigger')}"
    if topic == "supervisor.escalation":
        return f"[supervisor] ESCALATION: {data.get('reason', data)}"
    return f"[{topic}] {str(data)[:120]}"


async def watch_pipeline(incident_id: str, stop: asyncio.Event) -> None:
    """Subscribe to server WebSocket and log agent pipeline events for this incident."""
    try:
        import websockets
    except ImportError:
        log.error("--watch requires websockets. Run: pip install websockets")
        return

    ws_url = _ws_url(API_BASE)
    log.info("Watching agent pipeline on %s (incident %s)", ws_url, incident_id)
    try:
        async with websockets.connect(ws_url, ping_interval=20, ping_timeout=20) as ws:
            while not stop.is_set():
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=1.0)
                except asyncio.TimeoutError:
                    continue
                envelope = json.loads(raw)
                if envelope.get("incident_id") not in ("", incident_id):
                    data = envelope.get("data") or {}
                    if data.get("incident_id") not in ("", incident_id):
                        continue
                line = _format_pipeline_event(envelope)
                if line:
                    log.info("→ %s", line)
    except asyncio.CancelledError:
        pass
    except Exception as e:
        log.warning("pipeline watch ended: %s", e)


def health_check() -> bool:
    try:
        resp = httpx.get(f"{API_BASE}/health", timeout=5.0)
        data = resp.json()
        log.info("Server: %s | STUB_MODE=%s", data["status"], data.get("stub_mode"))
        return True
    except Exception as e:
        log.error("Cannot reach API server at %s: %s", API_BASE, e)
        return False


# ── Main mic loop ─────────────────────────────────────────────────────────────

async def run_mic_loop(
    client: httpx.AsyncClient,
    incident_id: str,
    chunk_seconds: float,
    input_device: int | None = None,
    stop: asyncio.Event | None = None,
) -> None:
    """Capture mic audio in chunks, transcribe via Parakeet, feed to API."""
    try:
        import sounddevice as sd
    except ImportError:
        log.error("sounddevice not installed. Run: pip install sounddevice")
        sys.exit(1)

    audio_q: queue.Queue[np.ndarray] = queue.Queue()
    chunk_samples = int(SAMPLE_RATE * chunk_seconds)

    default_input_idx = sd.default.device[0] if isinstance(sd.default.device, (list, tuple)) else sd.default.device
    try:
        default_input_idx = int(default_input_idx)
    except Exception:
        default_input_idx = None
    selected_input_idx = input_device if input_device is not None else default_input_idx
    selected_input_name = "unknown"
    if selected_input_idx is not None and selected_input_idx >= 0:
        try:
            selected_input_name = sd.query_devices(selected_input_idx)["name"]
        except Exception:
            pass

    def _audio_callback(indata: np.ndarray, frames: int, time_info, status) -> None:
        if status:
            log.warning("sounddevice status: %s", status)
        audio_q.put(indata.copy().flatten())

    log.info("🎙  Recording with NVIDIA Parakeet ASR… speak now. Ctrl+C to end.")
    log.info("Machine: %s | Input device: #%s %s", socket.gethostname(), selected_input_idx, selected_input_name)
    log.info("Chunk: %.1fs | Silence threshold RMS: %.3f", chunk_seconds, SILENCE_RMS)

    with sd.InputStream(
        samplerate=SAMPLE_RATE,
        channels=CHANNELS,
        dtype=DTYPE,
        blocksize=chunk_samples,
        device=selected_input_idx,
        callback=_audio_callback,
    ):
        chunk_num = 0
        while not (stop and stop.is_set()):
            try:
                audio_chunk = audio_q.get(timeout=chunk_seconds + 1.0)
            except queue.Empty:
                continue

            rms = _rms(audio_chunk)
            log.info("chunk RMS=%.4f (threshold=%.4f) %s",
                     rms, SILENCE_RMS, "← SENDING" if rms >= SILENCE_RMS else "← silent, skipping")
            if rms < SILENCE_RMS:
                continue

            chunk_num += 1
            t0 = time.time()

            # Convert float32 → int16 bytes for Riva
            audio_bytes = _float32_to_int16_bytes(audio_chunk)

            # Send to NVIDIA Parakeet TDT
            text = await nim_transcribe(audio_bytes, sample_rate=SAMPLE_RATE)
            elapsed = time.time() - t0

            if not text:
                log.debug("chunk %d: no speech detected", chunk_num)
                continue

            log.info("chunk %d [%.1fs]: %s", chunk_num, elapsed, text[:80])
            ok = await feed_text(client, incident_id, text)
            if ok:
                log.info("  ↳ fed to pipeline — agents processing…")


# ── CLI ───────────────────────────────────────────────────────────────────────

async def _main(
    incident_id: str | None,
    chunk_seconds: float,
    input_device: int | None = None,
    watch: bool = False,
    no_start: bool = False,
) -> None:
    if not os.getenv("NVIDIA_API_KEY") and os.getenv("NIM_STUB_MODE", "true").lower() != "false":
        log.error("NVIDIA_API_KEY not set. Export it or add it to .env")
        sys.exit(1)

    log.info("DispatchAI Live Mic — full agent pipeline test")
    log.info("API: %s | Chunk: %.1fs | Watch: %s", API_BASE, chunk_seconds, watch)

    if not health_check():
        log.error("Start the API server first: uvicorn api.main:app --host 0.0.0.0 --port 8000")
        sys.exit(1)

    if no_start:
        if not incident_id:
            log.error("--no-start requires --incident-id (start the call from the dashboard first)")
            sys.exit(1)
        iid = incident_id
        log.info("Feed-only mode — using existing incident %s (start/stop via dashboard)", iid)
    else:
        iid = start_call(incident_id)
    stop = asyncio.Event()
    watch_task: asyncio.Task | None = None

    if watch:
        watch_task = asyncio.create_task(watch_pipeline(iid, stop))

    def _handle_sigint(sig, frame) -> None:
        if stop.is_set():
            return
        if no_start:
            log.info("\nStopping mic…")
        else:
            log.info("\nStopping… ending incident %s", iid)
        stop.set()

    signal.signal(signal.SIGINT, _handle_sigint)

    async with httpx.AsyncClient() as client:
        try:
            await run_mic_loop(
                client, iid, chunk_seconds, input_device=input_device, stop=stop,
            )
        except Exception as e:
            log.error("Fatal error: %s", e)
        finally:
            stop.set()
            if watch_task:
                watch_task.cancel()
                await asyncio.gather(watch_task, return_exceptions=True)
            if not no_start:
                await end_call(client, iid)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Live mic → NVIDIA Parakeet ASR → DispatchAI pipeline"
    )
    parser.add_argument(
        "--chunk-seconds",
        type=float,
        default=3.0,
        help="Audio chunk duration in seconds (default: 3.0)",
    )
    parser.add_argument(
        "--incident-id",
        default=None,
        help="Optional custom incident ID (auto-generated if omitted)",
    )
    parser.add_argument(
        "--list-input-devices",
        action="store_true",
        help="List available audio input devices and exit",
    )
    parser.add_argument(
        "--input-device",
        type=int,
        default=None,
        help="Input device index to use (see --list-input-devices)",
    )
    parser.add_argument(
        "--watch",
        action="store_true",
        help="Print live agent events (triage, dispatch, scribe) from server WebSocket",
    )
    parser.add_argument(
        "--no-start",
        action="store_true",
        help="Do not start/end the call — use an incident already started from the dashboard",
    )
    args = parser.parse_args()
    if args.list_input_devices:
        try:
            import sounddevice as sd
        except ImportError:
            log.error("sounddevice not installed. Run: pip install sounddevice")
            sys.exit(1)
        log.info("Available input devices on this machine:")
        for i, dev in enumerate(sd.query_devices()):
            if int(dev.get("max_input_channels", 0)) > 0:
                log.info("  [%d] %s (inputs=%s, default_samplerate=%s)",
                         i, dev.get("name"), dev.get("max_input_channels"), dev.get("default_samplerate"))
        sys.exit(0)
    asyncio.run(_main(
        args.incident_id,
        args.chunk_seconds,
        input_device=args.input_device,
        watch=args.watch,
        no_start=args.no_start,
    ))


if __name__ == "__main__":
    main()
