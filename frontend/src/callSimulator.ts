/**
 * Call playback: NVIDIA Riva TTS (when configured) → feed agents.
 * Falls back to browser speechSynthesis if /tts/speak is unavailable.
 */
import { feedTranscript, synthesizeSpeech } from './api';
import { SCENARIOS, type ScenarioLine, type Speaker } from './scenarios';

export interface PlaybackHooks {
  onLine: (speaker: Speaker, text: string) => void;
  onDone: () => void;
  onError: (msg: string) => void;
}

let aborted = false;
let audioCtx: AudioContext | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getAudioContext(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext();
  return audioCtx;
}

function pickBrowserVoice(speaker: Speaker): SpeechSynthesisVoice | undefined {
  const en = speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en'));
  if (!en.length) return undefined;
  const female = en.find((v) =>
    /female|samantha|victoria|karen|zira|fiona|moira/i.test(v.name),
  );
  const male = en.find((v) =>
    /male|daniel|alex|fred|david|james|aaron|nathan/i.test(v.name),
  );
  if (speaker === 'caller') return female || en[0];
  return male || en.find((v) => v !== female) || en[0];
}

async function waitForVoices(): Promise<void> {
  return new Promise((resolve) => {
    if (speechSynthesis.getVoices().length > 0) {
      resolve();
      return;
    }
    speechSynthesis.onvoiceschanged = () => resolve();
    setTimeout(resolve, 400);
  });
}

async function playPcmBase64(audioB64: string, sampleRate: number): Promise<void> {
  const raw = atob(audioB64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') await ctx.resume();
  const buffer = ctx.createBuffer(1, samples.length, sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) {
    channel[i] = samples[i] / 32768;
  }
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  await new Promise<void>((resolve) => {
    source.onended = () => resolve();
    source.start(0);
  });
}

async function speakBrowser(text: string, speaker: Speaker): Promise<void> {
  await waitForVoices();
  return new Promise((resolve) => {
    const utter = new SpeechSynthesisUtterance(text);
    const voice = pickBrowserVoice(speaker);
    if (voice) utter.voice = voice;
    utter.rate = speaker === 'dispatch' ? 0.92 : 1.0;
    utter.pitch = speaker === 'dispatch' ? 0.85 : 1.05;
    utter.onend = () => resolve();
    utter.onerror = () => resolve();
    speechSynthesis.speak(utter);
  });
}

async function speakLine(text: string, speaker: Speaker): Promise<void> {
  if (aborted) return;
  const tts = await synthesizeSpeech(text, speaker);
  if (tts?.audio_b64 && tts.format === 'pcm_s16le') {
    try {
      await playPcmBase64(tts.audio_b64, tts.sample_rate);
      return;
    } catch {
      /* fall through to browser */
    }
  }
  speechSynthesis.cancel();
  await speakBrowser(text, speaker);
}

export function stopCallPlayback(): void {
  aborted = true;
  speechSynthesis.cancel();
}

export async function runCallScenario(
  incidentId: string,
  scenarioKey: string,
  hooks: PlaybackHooks,
): Promise<void> {
  const lines: ScenarioLine[] = SCENARIOS[scenarioKey];
  if (!lines?.length) {
    hooks.onError(`Unknown scenario: ${scenarioKey}`);
    return;
  }

  aborted = false;

  for (const line of lines) {
    if (aborted) break;
    if (line.delaySec > 0) await sleep(line.delaySec * 1000);
    if (aborted) break;

    try {
      await speakLine(line.text, line.speaker);
      hooks.onLine(line.speaker, line.text);
      await feedTranscript(incidentId, line.text);
    } catch (e) {
      hooks.onError(String(e));
      break;
    }
  }

  if (!aborted) hooks.onDone();
}

export function isTtsSupported(): boolean {
  return typeof speechSynthesis !== 'undefined' || typeof AudioContext !== 'undefined';
}
