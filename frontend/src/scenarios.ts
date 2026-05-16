/** Scripted 911 scenarios — mirrors dispatchai/sim/call_simulator.py */
export type Speaker = 'caller' | 'dispatch';

export interface ScenarioLine {
  delaySec: number;
  speaker: Speaker;
  text: string;
}

export const SCENARIO_LABELS: Record<string, string> = {
  cardiac_arrest: 'Cardiac arrest',
  structure_fire: 'Structure fire',
};

export const SCENARIOS: Record<string, ScenarioLine[]> = {
  cardiac_arrest: [
    { delaySec: 0.0, speaker: 'dispatch', text: '911, what is your emergency?' },
    { delaySec: 1.8, speaker: 'caller', text: "Yes — hello — my husband just collapsed! He's not breathing!" },
    { delaySec: 2.5, speaker: 'dispatch', text: "Okay, I'm sending help. Where are you located?" },
    { delaySec: 1.5, speaker: 'caller', text: "We're at 412 Laurel Street in Santa Cruz, our house—" },
    { delaySec: 1.0, speaker: 'dispatch', text: '412 Laurel Street, Santa Cruz — got it. Is he conscious?' },
    { delaySec: 1.2, speaker: 'caller', text: "No! He fell off the couch, he's just lying there, he won't respond!" },
    { delaySec: 1.5, speaker: 'dispatch', text: 'How old is your husband?' },
    { delaySec: 0.8, speaker: 'caller', text: "He's 67. Oh god please hurry—" },
    { delaySec: 1.0, speaker: 'dispatch', text: 'Units are on the way. Is he breathing at all? Any movement?' },
    { delaySec: 1.3, speaker: 'caller', text: "No he's not breathing, I can't feel a pulse. Should I do CPR?" },
    { delaySec: 1.0, speaker: 'dispatch', text: 'Yes — start chest compressions now. Push hard and fast in the center of his chest.' },
    { delaySec: 2.0, speaker: 'caller', text: "Okay — I'm doing it — how far away are they?" },
    { delaySec: 1.0, speaker: 'dispatch', text: "Medics are about 4 minutes away. Keep doing compressions, you're doing great." },
    { delaySec: 3.0, speaker: 'caller', text: 'He just gasped — I think he gasped!' },
    { delaySec: 1.0, speaker: 'dispatch', text: 'Stay with him. Keep the line open. Units are arriving now.' },
  ],
  structure_fire: [
    { delaySec: 0.0, speaker: 'dispatch', text: '911, what is your emergency?' },
    { delaySec: 2.0, speaker: 'caller', text: "There's a fire! A huge fire — the whole building is on fire!" },
    { delaySec: 1.5, speaker: 'dispatch', text: "Where are you? What's the address?" },
    { delaySec: 1.8, speaker: 'caller', text: "I don't — I'm near the beach, I don't know the address — it's a restaurant, it's fully engulfed!" },
    { delaySec: 1.5, speaker: 'dispatch', text: 'Which beach? Which direction from downtown?' },
    { delaySec: 2.0, speaker: 'caller', text: "Um — the boardwalk side? There's a parking lot — I can see the rollercoaster—" },
    { delaySec: 1.2, speaker: 'dispatch', text: 'Near the Boardwalk on Beach Street?' },
    { delaySec: 1.0, speaker: 'caller', text: 'Yes! Yes that area! Smoke is everywhere, I can see people running out—' },
    { delaySec: 1.5, speaker: 'dispatch', text: 'How many people came out of the building?' },
    { delaySec: 1.8, speaker: 'caller', text: 'Maybe ten? Fifteen? Some of them are coughing badly, one person fell—' },
    { delaySec: 1.2, speaker: 'dispatch', text: "Fire units are en route. Do you know what's on fire — a restaurant, hotel?" },
    { delaySec: 1.5, speaker: 'caller', text: "It looks like a restaurant. The sign is burned, I can't read it—" },
    { delaySec: 2.0, speaker: 'caller', text: 'Wait — I can see an address on the next building — it says 400 Beach Street!' },
    { delaySec: 1.0, speaker: 'dispatch', text: '400 Beach Street — confirmed. Stay back from the building.' },
    { delaySec: 3.0, speaker: 'caller', text: "The fire trucks just pulled up — they're here!" },
  ],
};
