/**
 * Browser ASR is intentionally disabled.
 * We always use NVIDIA Parakeet via dispatchai/sim/mic_transcriber.py.
 */

export function isBrowserMicSupported(): boolean {
  return false;
}

export function startBrowserMic(
  incidentId: string,
  onError?: (msg: string) => void,
): boolean {
  void incidentId;
  onError?.('Browser speech recognition is disabled. Use NVIDIA Parakeet mic_transcriber.');
  return false;
}

export function stopBrowserMic(): void {
  // No-op: browser ASR path is disabled.
}
