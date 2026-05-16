import { feedTranscript, fetchScenario, type ScenarioLine } from './api';

export type ScenarioSpeaker = 'caller' | 'dispatch';

export interface SimulatorCallbacks {
  onLineAudioStart?: (speaker: ScenarioSpeaker, text: string) => void;
  onLineDisplayed?: (speaker: ScenarioSpeaker, text: string) => void;
  onError?: (message: string) => void;
  onComplete?: () => void;
}

let playbackToken = 0;
let playing = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isScenarioPlaying(): boolean {
  return playing;
}

export function stopScenarioPlayback(): void {
  playbackToken += 1;
  playing = false;
}

/**
 * Play a call_simulator script: TTS audio first, then UI line, then feed agents.
 * `playAudio` must resolve when speech finishes (neural or browser TTS).
 */
export async function playScenario(
  incidentId: string,
  scenarioId: string,
  playAudio: (speaker: ScenarioSpeaker, text: string) => Promise<void>,
  callbacks: SimulatorCallbacks = {},
): Promise<void> {
  const token = ++playbackToken;
  playing = true;

  let script: ScenarioLine[];
  try {
    script = await fetchScenario(scenarioId);
  } catch (err) {
    playing = false;
    callbacks.onError?.(String(err));
    throw err;
  }

  for (let i = 0; i < script.length; i++) {
    if (token !== playbackToken) return;

    const line = script[i];
    const speaker: ScenarioSpeaker = line.speaker === 'dispatch' ? 'dispatch' : 'caller';
    const text = String(line.text || '').trim();
    if (!text) continue;

    if (i > 0 && line.delay_s > 0) {
      await sleep(line.delay_s * 1000);
      if (token !== playbackToken) return;
    }

    callbacks.onLineAudioStart?.(speaker, text);
    try {
      await playAudio(speaker, text);
    } catch (err) {
      callbacks.onError?.(`TTS failed: ${String(err)}`);
    }
    if (token !== playbackToken) return;

    callbacks.onLineDisplayed?.(speaker, text);

    try {
      await feedTranscript(incidentId, text, speaker);
    } catch (err) {
      callbacks.onError?.(`Feed failed: ${String(err)}`);
      playing = false;
      return;
    }
  }

  if (token === playbackToken) {
    playing = false;
    callbacks.onComplete?.();
  }
}
