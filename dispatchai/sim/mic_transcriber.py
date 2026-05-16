"""
sim/mic_transcriber.py
───────────────────────
Live microphone → NVIDIA Parakeet ASR → DispatchAI agent pipeline.

Captures audio from the system microphone in rolling chunks, transcribes
each chunk using NVIDIA's Parakeet TDT model via Riva gRPC (same NVIDIA_API_KEY
used by the rest of the system), and streams the resulting text to the running
FastAPI server via /sim/feed.

Prerequisites on the GX Spark (one-time setup):
  sudo apt-get install portaudio19-dev
  pip install sounddevice nvidia-riva-client

Usage (with the API server already running):
  python -m sim.mic_transcriber
  python -m sim.mic_transcriber --chunk-seconds 3
  python -m sim.mic_transcriber --incident-id INC-DEMO-01

Press Ctrl+C to end the call and close the incident cleanly.

Flow:
  Mic → sounddevice (raw float32 PCM)
      → convert to int16 bytes (Riva expects 16-bit PCM)
      → nim_transcribe() → NVIDIA Parakeet TDT (grpc.nvcf.nvidia.com)
      → POST /sim/feed {text}
          → TranscriptionAgent (Nemotron Nano normalization)
              → TriageAgent / LocationAgent / DispatchAgent / ScribeAgent
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import queue
import signal
import socket
import sys
import time
from pathlib import Path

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


# ── Helpers ───────────────────────────────────────────────────────────────────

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


def feed_text(incident_id: str, text: str) -> None:
    try:
        httpx.post(
            f"{API_BASE}/sim/feed",
            json={"incident_id": incident_id, "text": text},
            timeout=5.0,
        )
    except Exception as e:
        log.warning("feed_text error: %s", e)


def end_call(incident_id: str) -> None:
    try:
        httpx.post(f"{API_BASE}/call/end", json={"incident_id": incident_id})
        log.info("✓ Incident %s closed", incident_id)
    except Exception as e:
        log.warning("end_call error: %s", e)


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

async def run_mic_loop(incident_id: str, chunk_seconds: float, input_device: int | None = None) -> None:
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
        while True:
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
            feed_text(incident_id, text)


# ── CLI ───────────────────────────────────────────────────────────────────────

async def _main(incident_id: str | None, chunk_seconds: float, input_device: int | None = None) -> None:
    if not os.getenv("NVIDIA_API_KEY"):
        log.error("NVIDIA_API_KEY not set. Export it or add it to .env")
        sys.exit(1)

    log.info("DispatchAI Live Mic Transcriber — NVIDIA Parakeet TDT")
    log.info("API: %s | Chunk: %.1fs", API_BASE, chunk_seconds)

    if not health_check():
        log.error("Start the API server first: uvicorn api.main:app --port 8000")
        sys.exit(1)

    iid = start_call(incident_id)

    def _handle_sigint(sig, frame):
        log.info("\nStopping… ending incident %s", iid)
        end_call(iid)
        sys.exit(0)

    signal.signal(signal.SIGINT, _handle_sigint)

    try:
        await run_mic_loop(iid, chunk_seconds, input_device=input_device)
    except Exception as e:
        log.error("Fatal error: %s", e)
    finally:
        end_call(iid)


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
    asyncio.run(_main(args.incident_id, args.chunk_seconds, input_device=args.input_device))


if __name__ == "__main__":
    main()
