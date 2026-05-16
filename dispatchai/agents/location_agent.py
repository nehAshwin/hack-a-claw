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
import os
import re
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

LOCATION_CONFIRM_THRESHOLD = 0.70
LOCATION_UPDATE_THRESHOLD = 0.55
LOCATION_TIMEOUT_SECONDS   = 45
LOCATION_MIN_INTERVAL_SECONDS = float(os.getenv("LOCATION_MIN_INTERVAL_SECONDS", "1.2"))

def _parse_model_json(result: str | dict) -> dict | None:
    if isinstance(result, dict):
        return result
    if not isinstance(result, str):
        return None
    raw = result.strip()
    if not raw:
        return None
    if raw.startswith("```"):
        raw = raw.strip("`")
        if raw.lower().startswith("json"):
            raw = raw[4:].strip()
    try:
        return json.loads(raw)
    except Exception:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end != -1 and end > start:
        try:
            return json.loads(raw[start : end + 1])
        except Exception:
            return None
    return None


def _heuristic_location(full_transcript: str) -> dict:
    text = full_transcript.lower()

    for street in STREET_DB:
        street_name = street["name"]
        if street_name.lower() in text:
            num_match = re.search(rf"(\d{{1,5}})\s+{re.escape(street_name.lower())}", text)
            street_number = num_match.group(1) if num_match else None
            raw_mention = f"{street_number or ''} {street_name}".strip()
            return {
                "raw_mention": raw_mention,
                "street_number": street_number,
                "street_name": street_name,
                "landmark": None,
                "city": "Santa Cruz",
                # Keep this high enough so exact street matches can still be confirmed.
                "confidence": 0.9 if street_number else 0.82,
                "_fallback": True,
            }

    return {"raw_mention": None, "confidence": 0.0, "_fallback": True}


# Regex fallback when LLM misses an address embedded in noisy ASR text.
_ADDRESS_RE = re.compile(
    r"\b(\d{1,5})\s+((?:[A-Za-z0-9]+\s+)*?"
    r"(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Boulevard|Blvd|Lane|Ln))\b",
    re.IGNORECASE,
)
_STREET_ONLY_RE = re.compile(
    r"\b((?:[A-Za-z0-9]+\s+)*?"
    r"(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Boulevard|Blvd|Lane|Ln))\b",
    re.IGNORECASE,
)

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
    {"name": "Beach Street",        "lat": 36.9642, "lng": -122.0174},  # Boardwalk / structure_fire demo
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

# Landmark phrases → canonical street (structure_fire: boardwalk near Beach St)
LANDMARK_HINTS: list[tuple[str, str]] = [
    ("boardwalk", "Beach Street"),
    ("beach street", "Beach Street"),
    ("santa cruz beach", "Beach Street"),
    ("roller coaster", "Beach Street"),
    ("rollercoaster", "Beach Street"),
]


def _regex_extract(transcript: str) -> dict | None:
    """Pull house number + street from transcript without LLM."""
    m = _ADDRESS_RE.search(transcript)
    if m:
        return {
            "raw_mention":  m.group(0),
            "street_number": m.group(1),
            "street_name":  m.group(2).strip(),
            "landmark":     None,
            "confidence":   0.88,
        }
    m = _STREET_ONLY_RE.search(transcript)
    if m:
        return {
            "raw_mention":  m.group(0),
            "street_number": None,
            "street_name":  m.group(1).strip(),
            "landmark":     None,
            "confidence":   0.75,
        }
    lower = transcript.lower()
    for phrase, street in LANDMARK_HINTS:
        if phrase in lower:
            return {
                "raw_mention":  phrase,
                "street_number": None,
                "street_name":  street,
                "landmark":     phrase,
                "confidence":   0.72,
            }
    return None


def _merge_extraction(llm: dict, regex: dict | None) -> dict:
    """Prefer regex when it has a street number; otherwise fill gaps from regex."""
    if not regex:
        return llm
    if not llm:
        return dict(regex)
    merged = dict(llm)
    if regex.get("street_number"):
        merged.update({k: v for k, v in regex.items() if v is not None})
    else:
        for key in ("street_name", "landmark", "raw_mention"):
            if not merged.get(key) and regex.get(key):
                merged[key] = regex[key]
        if merged.get("confidence", 0) < regex.get("confidence", 0):
            merged["confidence"] = regex["confidence"]
    return merged


def _normalize_street_number(street_number: str | None) -> str | None:
    """Fix common ASR mistakes, e.g. '412' transcribed as '04:12'."""
    if not street_number:
        return None
    s = street_number.strip()
    m = re.match(r"^0?(\d{1,2}):(\d{2})$", s)
    if m:
        left, right = int(m.group(1)), int(m.group(2))
        # Time-shaped token in an address context is usually a misheard house number.
        if left < 24 and right < 60:
            return str(left * 100 + right) if left else str(right)
    return s.replace(":", "") or None


def _normalize_street_query(street_name: str) -> str:
    """Strip city/state tails so 'Laurel Street in Santa Cruz' matches DB entries."""
    s = street_name.strip()
    s = re.split(r"\s+in\s+|\s*,\s*", s, maxsplit=1)[0].strip()
    return s


def _fuzzy_match_street(street_name: str) -> dict | None:
    """Fuzzy-match a street name against the local street database."""
    if not street_name:
        return None
    query = _normalize_street_query(street_name)
    names = [s["name"] for s in STREET_DB]
    match, score, idx = fuzz_process.extractOne(
        query, names, scorer=fuzz.token_set_ratio
    )
    if score >= 70:
        return {**STREET_DB[idx], "match_score": score / 100}
    # Substring fallback: "laurel" → Laurel Street
    q = query.lower()
    for street in STREET_DB:
        base = street["name"].lower().replace(" street", "").replace(" avenue", "").replace(" drive", "")
        if base in q or q in street["name"].lower():
            return {**street, "match_score": 0.85}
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
        self._last_inference_at = 0.0
        self._location_timeout_fired = False
        self._running = False

    async def run(self) -> None:
        self._running = True
        q = self.bus.subscribe("transcript.chunk")
        log.info("[location] agent started for incident %s", self.incident_id)

        asyncio.create_task(self._timeout_watchdog())

        while self._running:
            try:
                chunk: dict = await asyncio.wait_for(q.get(), timeout=2.0)
            except asyncio.TimeoutError:
                continue

            if chunk.get("incident_id") != self.incident_id:
                continue

            chunk_text = chunk.get("text", "")
            if not isinstance(chunk_text, str):
                try:
                    chunk_text = json.dumps(chunk_text)
                except Exception:
                    chunk_text = str(chunk_text)
            self._transcript_history.append(chunk_text)
            full_transcript = "\n".join(self._transcript_history)

            # Fast path: regex/heuristic on every chunk (no LLM wait).
            regex_hit = _regex_extract(full_transcript)
            if regex_hit:
                await self._try_resolve_and_publish(regex_hit)

            now = time.time()
            if (now - self._last_inference_at) < LOCATION_MIN_INTERVAL_SECONDS:
                continue
            self._last_inference_at = now
            await self._extract()

    async def _try_resolve_and_publish(self, extracted: dict) -> None:
        if self._confirmed_location and extracted.get("confidence", 0) < LOCATION_UPDATE_THRESHOLD:
            return
        if not extracted.get("raw_mention") and not extracted.get("street_name"):
            return
        if extracted.get("confidence", 0) < 0.3:
            return

        street_query = extracted.get("street_name") or extracted.get("raw_mention", "")
        street_match = _fuzzy_match_street(street_query)
        if not street_match:
            log.debug("[location] no street match for %r", street_query)
            return

        street_number = _normalize_street_number(extracted.get("street_number"))
        lat, lng = _offset_coords(
            street_match["lat"],
            street_match["lng"],
            street_number,
        )
        resolved_confidence = min(
            extracted.get("confidence", 0.8) * street_match["match_score"],
            0.99,
        )
        if extracted.get("_fallback") or extracted.get("street_number"):
            floor = 0.88 if street_number else 0.80
            resolved_confidence = max(resolved_confidence, floor)

        number_part = f"{street_number} " if street_number else ""
        location_event = {
            "incident_id":       self.incident_id,
            "raw_mention":       extracted.get("raw_mention"),
            "resolved_address":  f"{number_part}{street_match['name']}, Santa Cruz, CA".strip(),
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
        elif resolved_confidence >= LOCATION_UPDATE_THRESHOLD:
            await self.bus.publish("location.updated", location_event)
            log.info(
                "[location] location.updated candidate: %s (conf=%.2f)",
                location_event["resolved_address"],
                resolved_confidence,
            )

    async def _extract(self) -> None:
        if self._confirmed_location:
            return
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
            extracted = _parse_model_json(result)
            if not extracted:
                log.warning("[location] model returned non-JSON payload, using heuristic fallback")
                extracted = _heuristic_location(full_transcript)
        except Exception as e:
            log.error("[location] extraction error: %s", e)
            extracted = _heuristic_location(full_transcript)

        regex_hit = _regex_extract(full_transcript)
        extracted = _merge_extraction(extracted, regex_hit)
        await self._try_resolve_and_publish(extracted)

    async def _timeout_watchdog(self) -> None:
        """Alert supervisor once if no location is confirmed within 45 seconds."""
        await asyncio.sleep(LOCATION_TIMEOUT_SECONDS)
        if (
            self._confirmed_location is None
            and self._running
            and not self._location_timeout_fired
        ):
            self._location_timeout_fired = True
            log.warning("[location] timeout — no location confirmed after %ds", LOCATION_TIMEOUT_SECONDS)
            await self.bus.publish("supervisor.alert", {
                "incident_id": self.incident_id,
                "trigger":     "location_unresolved",
                "elapsed_seconds": round(time.time() - self._call_start, 1),
            })

    def stop(self) -> None:
        self._running = False
