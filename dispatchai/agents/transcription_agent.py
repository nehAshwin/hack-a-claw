"""
agents/transcription_agent.py
──────────────────────────────
Transcription Agent — Nemotron-3-nano-30b-a3b

Receives raw text chunks from the call simulator (or a future ASR pre-step),
normalizes language via Nano, and publishes structured transcript chunks to
the event bus on topic: transcript.chunk

In production: wire an ASR library (e.g. whisper.cpp) to feed raw text here.
For the hackathon demo: call_simulator.py feeds pre-written scenario lines.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time

from nim.nim_client import nim_complete

log = logging.getLogger(__name__)
TRANSCRIPTION_PASSTHROUGH = os.getenv("TRANSCRIPTION_PASSTHROUGH", "false").lower() == "true"

TRANSCRIPTION_SYSTEM = """
You are a 911 call transcription system.
Your job is to normalize raw spoken text from a 911 call into clean, structured output.
Fix filler words, clean up stutters, preserve all factual content exactly.
Output ONLY valid JSON with this exact shape:
{
  "chunk_id": <integer>,
  "timestamp": <unix float>,
  "text": "<normalized transcript text>",
  "confidence": <float 0.0-1.0>
}
No preamble, no explanation, no markdown fences.
"""


class TranscriptionAgent:
    """
    Subscribes to raw audio text from the simulator.
    Publishes normalized transcript chunks to bus topic: transcript.chunk
    """

    def __init__(self, bus: "EventBus", incident_id: str) -> None:
        self.bus = bus
        self.incident_id = incident_id
        self._chunk_counter = 0
        self._last_chunk_time = time.time()
        self._running = False

    async def run(self) -> None:
        """Main loop: drain the raw_audio.text queue and process each chunk."""
        self._running = True
        raw_q = self.bus.subscribe("raw_audio.text")
        log.info("[transcription] agent started for incident %s", self.incident_id)

        while self._running:
            try:
<<<<<<< Updated upstream
                raw_msg = await asyncio.wait_for(raw_q.get(), timeout=1.0)
=======
                raw_event = await asyncio.wait_for(raw_q.get(), timeout=1.0)
>>>>>>> Stashed changes
            except asyncio.TimeoutError:
                # Check for silence (> 10s without input → supervisor alert)
                if time.time() - self._last_chunk_time > 10:
                    await self.bus.publish("supervisor.alert", {
                        "incident_id": self.incident_id,
                        "trigger": "silent_call",
                        "silence_seconds": round(time.time() - self._last_chunk_time, 1),
                    })
                continue

<<<<<<< Updated upstream
            if isinstance(raw_msg, dict):
                if raw_msg.get("incident_id") not in (None, "", self.incident_id):
                    continue
                raw_text = raw_msg.get("text", "")
            else:
                raw_text = str(raw_msg)

            if not raw_text.strip():
                continue
=======
            if isinstance(raw_event, dict):
                if raw_event.get("incident_id") != self.incident_id:
                    continue
                raw_text = raw_event.get("text", "")
            else:
                raw_text = raw_event

            if not isinstance(raw_text, str):
                try:
                    raw_text = json.dumps(raw_text)
                except Exception:
                    raw_text = str(raw_text)
>>>>>>> Stashed changes

            self._last_chunk_time = time.time()
            self._chunk_counter += 1
            chunk = await self._process(raw_text)
            if chunk:
                await self.bus.publish("transcript.chunk", chunk)

    async def _process(self, raw_text: str) -> dict | None:
        if TRANSCRIPTION_PASSTHROUGH:
            # Fastest path for live demos: simulator text is already transcript text.
            return {
                "chunk_id": self._chunk_counter,
                "timestamp": time.time(),
                "text": raw_text,
                "confidence": 0.92,
                "incident_id": self.incident_id,
                "_passthrough": True,
            }

        messages = [
            {"role": "system", "content": TRANSCRIPTION_SYSTEM},
            {"role": "user",   "content": f"Normalize this 911 call audio chunk:\n{raw_text}"},
        ]
        try:
            result = await nim_complete(
                model_tier="nano",
                messages=messages,
                response_format={"type": "json_object"},
                agent_hint="transcription",
            )
            chunk = json.loads(result) if isinstance(result, str) else result
            chunk["chunk_id"] = self._chunk_counter
            chunk["timestamp"] = time.time()
            chunk["incident_id"] = self.incident_id
            log.info("[transcription] chunk %d: %.60s…", self._chunk_counter, chunk.get("text", ""))
            return chunk
        except Exception as e:
            log.error("[transcription] error processing chunk: %s", e)
            # Pass raw text through on failure so downstream agents aren't blocked
            text = raw_text if isinstance(raw_text, str) else str(raw_text)
            return {
                "chunk_id":   self._chunk_counter,
                "timestamp":  time.time(),
                "text":       text,
                "confidence": 0.5,
                "incident_id": self.incident_id,
                "_fallback":  True,
            }

    def stop(self) -> None:
        self._running = False
