"""
data/seed_units.py
──────────────────
Seeds units.db with 20 realistic units spread around Santa Cruz, CA.
Also creates the incidents table.

Run standalone:  python -m data.seed_units
Called by:       nemoclaw_orchestrator.py on startup
"""

from __future__ import annotations

import asyncio
import math
import os
import time

import aiosqlite

DB_PATH = os.path.join(os.path.dirname(__file__), "units.db")

# Santa Cruz area bounding box (approximate)
# 20 units: 9 POLICE, 6 FIRE, 5 EMS
UNITS: list[dict] = [
    # ── POLICE ────────────────────────────────────────────────────────────────
    {"unit_id": "P-1", "unit_type": "POLICE", "callsign": "ALPHA-1",   "lat": 36.9741, "lng": -122.0308},
    {"unit_id": "P-2", "unit_type": "POLICE", "callsign": "ALPHA-2",   "lat": 36.9716, "lng": -122.0491},
    {"unit_id": "P-3", "unit_type": "POLICE", "callsign": "BRAVO-1",   "lat": 36.9739, "lng": -122.0108},
    {"unit_id": "P-4", "unit_type": "POLICE", "callsign": "BRAVO-2",   "lat": 36.9619, "lng": -122.0045},
    {"unit_id": "P-5", "unit_type": "POLICE", "callsign": "CHARLIE-1", "lat": 36.9800, "lng": -122.0350},
    {"unit_id": "P-6", "unit_type": "POLICE", "callsign": "CHARLIE-2", "lat": 36.9672, "lng": -122.0225},
    {"unit_id": "P-7", "unit_type": "POLICE", "callsign": "DELTA-1",   "lat": 36.9777, "lng": -121.9536},
    {"unit_id": "P-8", "unit_type": "POLICE", "callsign": "DELTA-2",   "lat": 36.9650, "lng": -122.0560},
    {"unit_id": "P-9", "unit_type": "POLICE", "callsign": "ECHO-1",    "lat": 36.9820, "lng": -122.0180},
    # ── FIRE ──────────────────────────────────────────────────────────────────
    {"unit_id": "F-1", "unit_type": "FIRE",   "callsign": "ENGINE-1",  "lat": 36.9748, "lng": -122.0298},
    {"unit_id": "F-2", "unit_type": "FIRE",   "callsign": "ENGINE-2",  "lat": 36.9695, "lng": -122.0420},
    {"unit_id": "F-3", "unit_type": "FIRE",   "callsign": "ENGINE-3",  "lat": 36.9610, "lng": -122.0060},
    {"unit_id": "F-4", "unit_type": "FIRE",   "callsign": "LADDER-1",  "lat": 36.9760, "lng": -122.0520},
    {"unit_id": "F-5", "unit_type": "FIRE",   "callsign": "LADDER-2",  "lat": 36.9680, "lng": -121.9600},
    {"unit_id": "F-6", "unit_type": "FIRE",   "callsign": "RESCUE-1",  "lat": 36.9810, "lng": -122.0400},
    # ── EMS ───────────────────────────────────────────────────────────────────
    {"unit_id": "E-1", "unit_type": "EMS",    "callsign": "MEDIC-1",   "lat": 36.9738, "lng": -122.0312},
    {"unit_id": "E-2", "unit_type": "EMS",    "callsign": "MEDIC-2",   "lat": 36.9720, "lng": -122.0455},
    {"unit_id": "E-3", "unit_type": "EMS",    "callsign": "MEDIC-3",   "lat": 36.9640, "lng": -122.0070},
    {"unit_id": "E-4", "unit_type": "EMS",    "callsign": "MEDIC-4",   "lat": 36.9790, "lng": -122.0270},
    {"unit_id": "E-5", "unit_type": "EMS",    "callsign": "MEDIC-5",   "lat": 36.9660, "lng": -121.9550},
]


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Great-circle distance in km."""
    R = 6371.0
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlng / 2) ** 2
    return R * 2 * math.asin(math.sqrt(a))


async def init_db() -> None:
    """Create tables and seed units. Idempotent — safe to call multiple times."""
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS units (
                unit_id     TEXT PRIMARY KEY,
                unit_type   TEXT NOT NULL,
                callsign    TEXT,
                lat         REAL NOT NULL,
                lng         REAL NOT NULL,
                bearing     REAL DEFAULT 0,
                status      TEXT DEFAULT 'AVAILABLE',
                incident_id TEXT DEFAULT NULL,
                updated_at  REAL
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS incidents (
                incident_id    TEXT PRIMARY KEY,
                call_start     TEXT,
                emergency_type TEXT,
                sub_type       TEXT,
                severity       TEXT,
                address        TEXT,
                lat            REAL,
                lng            REAL,
                report_json    TEXT,
                status         TEXT DEFAULT 'ACTIVE',
                created_at     REAL,
                closed_at      REAL
            )
        """)
        await db.commit()

        # Insert units — skip if already present
        now = time.time()
        for u in UNITS:
            await db.execute("""
                INSERT OR IGNORE INTO units
                  (unit_id, unit_type, callsign, lat, lng, bearing, status, updated_at)
                VALUES (?, ?, ?, ?, ?, 0, 'AVAILABLE', ?)
            """, (u["unit_id"], u["unit_type"], u["callsign"], u["lat"], u["lng"], now))
        await db.commit()

    print(f"✓ units.db initialised at {DB_PATH} with {len(UNITS)} units")


async def get_available_units(
    unit_type: str,
    incident_lat: float,
    incident_lng: float,
    max_results: int = 5,
) -> list[dict]:
    """
    Query function called by the Dispatch Agent's tool executor.
    Returns available units sorted by distance to incident.
    """
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        if unit_type == "ALL":
            cursor = await db.execute(
                "SELECT * FROM units WHERE status = 'AVAILABLE'"
            )
        else:
            cursor = await db.execute(
                "SELECT * FROM units WHERE status = 'AVAILABLE' AND unit_type = ?",
                (unit_type,),
            )
        rows = await cursor.fetchall()

    units = []
    for row in rows:
        dist_km = _haversine_km(incident_lat, incident_lng, row["lat"], row["lng"])
        eta_seconds = int(dist_km / 50 * 3600)  # assume 50 km/h average speed
        units.append({
            "unit_id":   row["unit_id"],
            "callsign":  row["callsign"],
            "unit_type": row["unit_type"],
            "lat":       row["lat"],
            "lng":       row["lng"],
            "bearing":   row["bearing"],
            "status":    row["status"],
            "distance_km":  round(dist_km, 2),
            "eta_seconds":  eta_seconds,
        })

    units.sort(key=lambda u: u["distance_km"])
    return units[:max_results]


async def propose_dispatch_unit(
    unit_id: str,
    incident_id: str,
    incident_lat: float,
    incident_lng: float,
) -> dict:
    """Validate unit availability and return proposal metadata without dispatching."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute(
            "SELECT * FROM units WHERE unit_id = ? AND status = 'AVAILABLE'",
            (unit_id,),
        )
        row = await cursor.fetchone()

    if row is None:
        return {"error": f"Unit {unit_id} not found or already dispatched"}

    dist_km = _haversine_km(incident_lat, incident_lng, row["lat"], row["lng"])
    return {
        "unit_id":       unit_id,
        "callsign":      row["callsign"],
        "unit_type":     row["unit_type"],
        "from_lat":      row["lat"],
        "from_lng":      row["lng"],
        "incident_id":   incident_id,
        "eta_seconds":   int(dist_km / 50 * 3600),
        "distance_km":   round(dist_km, 2),
        "proposed":      True,
    }


async def dispatch_unit(
    unit_id: str,
    incident_id: str,
    incident_lat: float,
    incident_lng: float,
) -> dict:
    """Mark a unit as EN_ROUTE and link it to the incident."""
    now = time.time()
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("""
            UPDATE units
            SET status = 'EN_ROUTE', incident_id = ?, updated_at = ?
            WHERE unit_id = ? AND status = 'AVAILABLE'
        """, (incident_id, now, unit_id))
        await db.commit()

        db.row_factory = aiosqlite.Row
        cursor = await db.execute("SELECT * FROM units WHERE unit_id = ?", (unit_id,))
        row = await cursor.fetchone()

    if row is None:
        return {"error": f"Unit {unit_id} not found or already dispatched"}

    dist_km = _haversine_km(incident_lat, incident_lng, row["lat"], row["lng"])
    return {
        "unit_id":     unit_id,
        "callsign":    row["callsign"],
        "unit_type":   row["unit_type"],
        "from_lat":    row["lat"],
        "from_lng":    row["lng"],
        "incident_id": incident_id,
        "eta_seconds": int(dist_km / 50 * 3600),
        "dispatched_at": now,
    }


async def mark_unit_available(unit_id: str) -> None:
    """Called when a unit clears an incident."""
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("""
            UPDATE units SET status = 'AVAILABLE', incident_id = NULL, updated_at = ?
            WHERE unit_id = ?
        """, (time.time(), unit_id))
        await db.commit()


async def get_all_units() -> list[dict]:
    """Return all units (for the /units REST endpoint)."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute("SELECT * FROM units ORDER BY unit_id")
        rows = await cursor.fetchall()
    return [dict(r) for r in rows]


if __name__ == "__main__":
    asyncio.run(init_db())
