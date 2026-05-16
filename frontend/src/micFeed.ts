import { feedAsrChunk } from './api';

let activeIncidentId: string | null = null;
let mediaStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let sourceNode: MediaStreamAudioSourceNode | null = null;
let processorNode: ScriptProcessorNode | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;
let stopped = false;

const CHUNK_MS = 2500;
const MIN_CHUNK_MS = 1200;
const SILENCE_RMS = 0.008;
const PROCESSOR_BUFFER_SIZE = 4096;

let floatChunks: Float32Array[] = [];
let bufferedSamples = 0;
let uploadInFlight = false;

function mergeChunks(chunks: Float32Array[], totalLength: number): Float32Array {
  const out = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function rms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function flushChunk(onError?: (msg: string) => void): Promise<void> {
  if (
    stopped ||
    !activeIncidentId ||
    !audioContext ||
    uploadInFlight ||
    bufferedSamples < Math.floor((audioContext.sampleRate * MIN_CHUNK_MS) / 1000)
  ) {
    return;
  }

  const samples = mergeChunks(floatChunks, bufferedSamples);
  floatChunks = [];
  bufferedSamples = 0;

  if (rms(samples) < SILENCE_RMS) return;

  const pcm = floatToPcm16(samples);
  const bytes = new Uint8Array(pcm.buffer);
  const audioB64 = bytesToBase64(bytes);

  uploadInFlight = true;
  try {
    await feedAsrChunk(activeIncidentId, audioB64, audioContext.sampleRate);
  } catch (err) {
    onError?.(String(err));
  } finally {
    uploadInFlight = false;
  }
}

export function isBrowserMicSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    !!window.AudioContext
  );
}

export function startBrowserMic(
  incidentId: string,
  onError?: (msg: string) => void,
): boolean {
  if (!isBrowserMicSupported()) {
    onError?.('Browser microphone capture is unavailable in this browser.');
    return false;
  }

  if (activeIncidentId) stopBrowserMic();

  activeIncidentId = incidentId;
  stopped = false;
  floatChunks = [];
  bufferedSamples = 0;
  uploadInFlight = false;

  navigator.mediaDevices
    .getUserMedia({
      audio: {
        channelCount: 1,
        noiseSuppression: true,
        echoCancellation: true,
        autoGainControl: true,
      },
      video: false,
    })
    .then((stream) => {
      if (stopped || activeIncidentId !== incidentId) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      mediaStream = stream;
      audioContext = new AudioContext();
      sourceNode = audioContext.createMediaStreamSource(stream);
      processorNode = audioContext.createScriptProcessor(PROCESSOR_BUFFER_SIZE, 1, 1);

      processorNode.onaudioprocess = (evt) => {
        if (stopped) return;
        const input = evt.inputBuffer.getChannelData(0);
        const chunk = new Float32Array(input.length);
        chunk.set(input);
        floatChunks.push(chunk);
        bufferedSamples += chunk.length;
      };

      sourceNode.connect(processorNode);
      processorNode.connect(audioContext.destination);

      flushTimer = setInterval(() => {
        void flushChunk(onError);
      }, CHUNK_MS);
    })
    .catch((err: unknown) => {
      onError?.(`Microphone permission failed: ${String(err)}`);
      stopBrowserMic();
    });

  return true;
}

export function stopBrowserMic(): void {
  stopped = true;
  activeIncidentId = null;
  floatChunks = [];
  bufferedSamples = 0;
  uploadInFlight = false;

  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (processorNode) {
    processorNode.disconnect();
    processorNode.onaudioprocess = null;
    processorNode = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (audioContext) {
    void audioContext.close();
    audioContext = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
}
