"""
agents/location_agent.py
─────────────────────────
Location Agent — Nemotron-3-nano-30b-a3b

Subscribes to transcript.chunk (runs CONCURRENTLY with triage agent).
Extracts address/location mentions, fuzzy-matches against streets.db.
Publishes to:
  - location.confirmed  (first high-confidence match, lat/lng resolved)
  - location.updated    (if caller corrects address later)
  - supervisor.alert    (if no location after 45 seconds)
"""

from __future__ import annotations

import asyncio
import json
import logging
import time

from rapidfuzz import fuzz, process as fuzz_process

from nim.nim_client import nim_complete

log = logging.getLogger(__name__)

LOCATION_SYSTEM = """
You are a 911 address extraction system for Santa Cruz County.
Given a 911 call transcript, extract any mentioned address or location.

Output ONLY valid JSON:
{
  "raw_mention": "<exact phrase caller said, or null>",
  "street_number": "<number as string, or null>",
  "street_name": "<street name, or null>",
  "landmark": "<business/landmark name if mentioned, or null>",
  "city": "<city name, or null>",
  "confidence": <float 0.0-1.0>
}

If no address or location is mentioned: {"raw_mention": null, "confidence": 0.0}
No preamble, no explanation, no markdown.
"""

LOCATION_CONFIRM_THRESHOLD = 0.80
LOCATION_TIMEOUT_SECONDS   = 45

# Santa Cruz street database (in production: loaded from streets.db via OSM)
# These are real Santa Cruz streets with approximate centroids used for demo
STREET_DB: list[dict] = [
    {"name": "Laurel Street",       "lat": 36.9741, "lng": -122.0308},
    {"name": "Pacific Avenue",      "lat": 36.9730, "lng": -122.0290},
    {"name": "Mission Street",      "lat": 36.9775, "lng": -122.0370},
    {"name": "Ocean Street",        "lat": 36.9710, "lng": -122.0240},
    {"name": "Water Street",        "lat": 36.9722, "lng": -122.0250},
    {"name": "Soquel Avenue",       "lat": 36.9745, "lng": -122.0195},
    {"name": "Broadway",            "lat": 36.9755, "lng": -122.0220},
    {"name": "Front Street",        "lat": 36.9735, "lng": -122.0305},
    {"name": "Cedar Street",        "lat": 36.9748, "lng": -122.0315},
    {"name": "Chestnut Street",     "lat": 36.9720, "lng": -122.0330},
    {"name": "Cayuga Street",       "lat": 36.9730, "lng": -122.0350},
    {"name": "Walnut Avenue",       "lat": 36.9760, "lng": -122.0280},
    {"name": "Bay Street",          "lat": 36.9700, "lng": -122.0460},
    {"name": "High Street",         "lat": 36.9690, "lng": -122.0490},
    {"name": "Western Drive",       "lat": 36.9670, "lng": -122.0510},
    {"name": "East Cliff Drive",    "lat": 36.9630, "lng": -122.0150},
    {"name": "Murray Street",       "lat": 36.9750, "lng": -122.0340},
    {"name": "Branciforte Drive",   "lat": 36.9760, "lng": -122.0100},
    {"name": "17th Avenue",         "lat": 36.9640, "lng": -122.0070},
    {"name": "Capitola Road",       "lat": 36.9680, "lng": -121.9600},
    {"name": "41st Avenue",         "lat": 36.9700, "lng": -121.9530},
    {"name": "Portola Drive",       "lat": 36.9690, "lng": -122.0400},
    {"name": "Felt Street",         "lat": 36.9740, "lng": -122.0265},
    {"name": "Swift Street",        "lat": 36.9800, "lng": -122.0460},
    {"name": "Natural Bridges Drive","lat": 36.9810, "lng": -122.0560},
]


def _fuzzy_match_street(street_name: str) -> dict | None:
    """Fuzzy-match a street name against the local street database."""
    if not street_name:
        return None
    names = [s["name"] for s in STREET_DB]
    match, score, idx = fuzz_process.extractOne(
        street_name, names, scorer=fuzz.token_set_ratio
    )
    if score >= 70:
        return {**STREET_DB[idx], "match_score": score / 100}
    return None


def _offset_coords(lat: float, lng: float, street_number: str | None) -> tuple[float, float]:
    """Apply a small offset based on street number to simulate block-level accuracy."""
    if not street_number:
        return lat, lng
    try:
        num = int(street_number)
        # Rough: 100 address numbers ≈ 0.001 degrees latitude
        offset = (num % 1000) * 0.000001
        return round(lat + offset, 6), round(lng + offset * 0.5, 6)
    except ValueError:
        return lat, lng


class LocationAgent:
    """
    Extracts and resolves incident location from transcript chunks.
    Runs concurrently with TriageAgent.
    """

    def __init__(self, bus: "EventBus", incident_id: str) -> None:
        self.bus = bus
        self.incident_id = incident_id
        self._transcript_history: list[str] = []
        self._confirmed_location: dict | None = None
        self._call_start = time.time()
        self._running = False

    async def run(self) -> None:
        self._running = True
        q = self.bus.subscribe("transcript.chunk")
        log.info("[location] agent started for incident %s", self.incident_id)

        # Timeout watchdog
        asyncio.create_task(self._timeout_watchdog())

        while self._running:
            try:
                chunk: dict = await asyncio.wait_for(q.get(), timeout=2.0)
            except asyncio.TimeoutError:
                continue

            if chunk.get("incident_id") != self.incident_id:
                continue

            self._transcript_history.append(chunk.get("text", ""))
            await self._extract()

    async def _extract(self) -> None:
        full_transcript = "\n".join(self._transcript_history)
        messages = [
            {"role": "system", "content": LOCATION_SYSTEM},
            {"role": "user",   "content": f"911 call transcript:\n{full_transcript}"},
        ]
        try:
            result = await nim_complete(
                model_tier="nano",
                messages=messages,
                response_format={"type": "json_object"},
                agent_hint="location",
            )
            extracted = json.loads(result) if isinstance(result, str) else result
        except Exception as e:
            log.error("[location] extraction error: %s", e)
            return

        if not extracted.get("raw_mention") or extracted.get("confidence", 0) < 0.3:
            return

        # Fuzzy-match street name
        street_match = _fuzzy_match_street(extracted.get("street_name") or extracted.get("raw_mention", ""))
        if not street_match:
            return

        lat, lng = _offset_coords(
            street_match["lat"],
            street_match["lng"],
            extracted.get("street_number"),
        )
        resolved_confidence = min(
            extracted["confidence"] * street_match["match_score"],
            0.99,
        )

        location_event = {
            "incident_id":       self.incident_id,
            "raw_mention":       extracted.get("raw_mention"),
            "resolved_address":  f"{extracted.get('street_number', '')} {street_match['name']}, Santa Cruz, CA".strip(),
            "landmark":          extracted.get("landmark"),
            "lat":               lat,
            "lng":               lng,
            "confidence":        round(resolved_confidence, 3),
            "timestamp":         time.time(),
        }

        if resolved_confidence >= LOCATION_CONFIRM_THRESHOLD:
            is_update = self._confirmed_location is not None
            self._confirmed_location = location_event
            topic = "location.updated" if is_update else "location.confirmed"
            await self.bus.publish(topic, location_event)
            log.info("[location] %s: %s (conf=%.2f)", topic, location_event["resolved_address"], resolved_confidence)

    async def _timeout_watchdog(self) -> None:
        """Alert supervisor if no location is confirmed within 45 seconds."""
        await asyncio.sleep(LOCATION_TIMEOUT_SECONDS)
        if self._confirmed_location is None and self._running:
            log.warning("[location] timeout — no location confirmed after %ds", LOCATION_TIMEOUT_SECONDS)
            await self.bus.publish("supervisor.alert", {
                "incident_id": self.incident_id,
                "trigger":     "location_unresolved",
                "elapsed_seconds": round(time.time() - self._call_start, 1),
            })

    def stop(self) -> None:
        self._running = False
