"""
sim/scenarios.py
────────────────
Shared 911 demo scripts for call_simulator.py and GET /sim/scenarios/* API.

Each line: (delay_from_previous_seconds, speaker, text)
speaker is "caller" or "dispatch".
"""

from __future__ import annotations

SCENARIOS: dict[str, list[tuple[float, str, str]]] = {
    "cardiac_arrest": [
        (0.0, "dispatch", "911, what is your emergency?"),
        (1.8, "caller", "Yes — hello — my husband just collapsed! He's not breathing!"),
        (2.5, "dispatch", "Okay, I'm sending help. Where are you located?"),
        (1.5, "caller", "We're at 412 Laurel Street in Santa Cruz, our house—"),
        (1.0, "dispatch", "412 Laurel Street, Santa Cruz — got it. Is he conscious?"),
        (1.2, "caller", "No! He fell off the couch, he's just lying there, he won't respond!"),
        (1.5, "dispatch", "How old is your husband?"),
        (0.8, "caller", "He's 67. Oh god please hurry—"),
        (1.0, "dispatch", "Units are on the way. Is he breathing at all? Any movement?"),
        (1.3, "caller", "No he's not breathing, I can't feel a pulse. Should I do CPR?"),
        (1.0, "dispatch", "Yes — start chest compressions now. Push hard and fast in the center of his chest."),
        (2.0, "caller", "Okay — I'm doing it — how far away are they?"),
        (1.0, "dispatch", "Medics are about 4 minutes away. Keep doing compressions, you're doing great."),
        (3.0, "caller", "He just gasped — I think he gasped!"),
        (1.0, "dispatch", "Stay with him. Keep the line open. Units are arriving now."),
    ],
    "structure_fire": [
        (0.0, "dispatch", "911, what is your emergency?"),
        (2.0, "caller", "There's a fire! A huge fire — the whole building is on fire!"),
        (1.5, "dispatch", "Where are you? What's the address?"),
        (1.8, "caller", "I don't — I'm near the beach, I don't know the address — it's a restaurant, it's fully engulfed!"),
        (1.5, "dispatch", "Which beach? Which direction from downtown?"),
        (2.0, "caller", "Um — the boardwalk side? There's a parking lot — I can see the rollercoaster—"),
        (1.2, "dispatch", "Near the Boardwalk on Beach Street?"),
        (1.0, "caller", "Yes! Yes that area! Smoke is everywhere, I can see people running out—"),
        (1.5, "dispatch", "How many people came out of the building?"),
        (1.8, "caller", "Maybe ten? Fifteen? Some of them are coughing badly, one person fell—"),
        (1.2, "dispatch", "Fire units are en route. Do you know what's on fire — a restaurant, hotel?"),
        (1.5, "caller", "It looks like a restaurant. The sign is burned, I can't read it—"),
        (2.0, "caller", "Wait — I can see an address on the next building — it says 400 Beach Street!"),
        (1.0, "dispatch", "400 Beach Street — confirmed. Stay back from the building."),
        (3.0, "caller", "The fire trucks just pulled up — they're here!"),
    ],
}

MULTI_CALL_A: list[tuple[float, str, str]] = [
    (0.0, "dispatch", "911, what is your emergency?"),
    (1.5, "caller", "Armed robbery at the Chevron gas station on Ocean Street — two guys with guns!"),
    (2.0, "dispatch", "Which address on Ocean Street?"),
    (1.2, "caller", "920 Ocean Street — they're still inside, there are people on the ground!"),
    (2.5, "dispatch", "Units are responding now. Stay on the line."),
    (4.0, "caller", "One of them is running out heading east!"),
    (1.5, "dispatch", "Description of the suspect?"),
    (1.2, "caller", "Dark hoodie, tall, running toward the park—"),
]

MULTI_CALL_B: list[tuple[float, str, str]] = [
    (0.0, "dispatch", "911, go ahead."),
    (1.5, "caller", "Three-car accident on Highway 1 near the 41st Avenue exit — people are trapped!"),
    (1.5, "dispatch", "Is anyone unconscious?"),
    (1.0, "caller", "Yes — at least two, and there's a child in the back seat not moving—"),
    (1.2, "dispatch", "EMS and fire are on their way. Do not move the victims."),
    (2.5, "caller", "The front car is smoking — I think it's going to catch fire—"),
    (1.5, "dispatch", "Move all bystanders back 100 feet. Units are 3 minutes away."),
]


def list_scenario_ids() -> list[str]:
    return sorted(SCENARIOS.keys())


def script_to_json(script: list[tuple[float, str, str]]) -> list[dict]:
    return [
        {"delay_s": delay, "speaker": speaker, "text": text}
        for delay, speaker, text in script
    ]
