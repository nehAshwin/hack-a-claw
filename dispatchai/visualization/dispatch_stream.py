"""
visualization/dispatch_stream.py
──────────────────────────────────
Transforms dispatch.confirmed bus events into WebSocket payloads
optimized for the deck.gl frontend map.

Computes animated route waypoints from unit origin → incident lat/lng.
Keeps payloads small so the frontend can update at 30-60 FPS.

Called by the orchestrator's event bus — not a standalone service.
"""

from __future__ import annotations

import math
import time
from typing import Any


def _interpolate_route(
    from_lat: float, from_lng: float,
    to_lat:   float, to_lng:   float,
    steps:    int = 20,
) -> list[list[float]]:
    """
    Generate a simple straight-line route as a list of [lng, lat] waypoints.
    In production: replace with OSRM or Valhalla for real road routing.
    deck.gl PathLayer expects [lng, lat] order.
    """
    waypoints = []
    for i in range(steps + 1):
        t = i / steps
        lat = from_lat + (to_lat - from_lat) * t
        lng = from_lng + (to_lng - from_lng) * t
        waypoints.append([round(lng, 6), round(lat, 6)])
    return waypoints


def _bearing(from_lat: float, from_lng: float, to_lat: float, to_lng: float) -> float:
    """Compute compass bearing from origin to destination (degrees, 0=North)."""
    dlng = math.radians(to_lng - from_lng)
    lat1 = math.radians(from_lat)
    lat2 = math.radians(to_lat)
    x = math.sin(dlng) * math.cos(lat2)
    y = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlng)
    bearing = math.degrees(math.atan2(x, y))
    return (bearing + 360) % 360


def build_dispatch_stream_payload(event: dict) -> dict:
    """
    Convert a dispatch.confirmed event into a frontend-ready map update payload.

    Input:  raw dispatch.confirmed event from the bus
    Output: WebSocket payload with route waypoints + unit positions for deck.gl
    """
    incident = event.get("incident", {})
    inc_lat  = incident.get("lat", 0.0)
    inc_lng  = incident.get("lng", 0.0)

    units_payload = []
    for unit in event.get("units", []):
        from_lat = unit.get("from_lat", inc_lat)
        from_lng = unit.get("from_lng", inc_lng)
        bearing  = _bearing(from_lat, from_lng, inc_lat, inc_lng)
        waypoints = _interpolate_route(from_lat, from_lng, inc_lat, inc_lng, steps=30)
        units_payload.append({
            "unit_id":     unit.get("unit_id"),
            "callsign":    unit.get("callsign", unit.get("unit_id")),
            "unit_type":   unit.get("unit_type"),
            "lat":         from_lat,
            "lng":         from_lng,
            "bearing":     round(bearing, 1),
            "status":      "EN_ROUTE",
            "eta_seconds": unit.get("eta_seconds", 0),
            "route":       waypoints,       # full path for PathLayer animation
        })

    return {
        "topic":       "dispatch.confirmed",
        "incident_id": event.get("incident_id"),
        "incident": {
            "lat":      inc_lat,
            "lng":      inc_lng,
            "address":  incident.get("address", ""),
            "type":     incident.get("type", ""),
            "sub_type": incident.get("sub_type", ""),
            "severity": incident.get("severity", ""),
        },
        "units": units_payload,
        "ts":    event.get("timestamp", time.time()),
    }


def build_unit_position_update(unit_id: str, lat: float, lng: float, bearing: float, status: str) -> dict:
    """
    Incremental unit position update for map animation.
    Sent every ~500ms while a unit is EN_ROUTE.
    """
    return {
        "topic":   "unit.position",
        "unit_id": unit_id,
        "lat":     lat,
        "lng":     lng,
        "bearing": bearing,
        "status":  status,
        "ts":      time.time(),
    }


def build_incident_marker(incident_id: str, lat: float, lng: float, severity: str) -> dict:
    """
    Incident marker payload for the ScatterplotLayer pulse effect.
    """
    color_map = {
        "CRITICAL": [255, 30, 30, 220],
        "HIGH":     [255, 140, 0, 200],
        "MEDIUM":   [255, 200, 0, 180],
        "LOW":      [0, 180, 100, 160],
    }
    return {
        "topic":       "incident.marker",
        "incident_id": incident_id,
        "lat":         lat,
        "lng":         lng,
        "severity":    severity,
        "color":       color_map.get(severity, [255, 30, 30, 200]),
        "ts":          time.time(),
    }
