// @ts-nocheck — ported from frontend.js; live mode wired via WebSocket
import {
  approveDispatch,
  denyDispatch,
  endCall,
  listScenarios,
  startCall,
  synthesizeSpeech,
} from './api';
import { isScenarioPlaying, playScenario, stopScenarioPlayback } from './callSimulator';
import { stopBrowserMic } from './micFeed';
import {
  setDemoDecision,
  setDemoDestination,
  setDemoIncident,
  setDemoNarration,
  setDemoPolicyState,
  setDemoPhase,
  setDemoUnits,
  initDispatchViz,
  resetDispatchViz,
  setDispatchDestination,
  setDispatchTracking,
  setDispatchUnits,
} from './dispatchViz';
// ─────────────────────────────────────────────────────────────────────────────
// DispatchAI Frontend — Single Call View
// ─────────────────────────────────────────────────────────────────────────────

interface ActionCardEl extends HTMLDivElement {
  _onApprove?: () => void;
  _onDeny?: () => void;
}

// ═════════════════════════════════════════════════════════════════════════════
// UTILITIES
// ═════════════════════════════════════════════════════════════════════════════

function pad2(n) {
  return String(n).padStart(2, '0');
}

function nowTs() {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function esc(s) {
  if (!s) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const SPEECH_SYNTH_ENABLED = true;
let callerVoice: SpeechSynthesisVoice | null = null;
let dispatchVoice: SpeechSynthesisVoice | null = null;
let speechWarned = false;
let speechQueue: Promise<void> = Promise.resolve();
let speechGeneration = 0;
let ttsAudioContext: AudioContext | null = null;
let activeTtsSource: AudioBufferSourceNode | null = null;

function cleanSpeechText(text: string): string {
  return text
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/\b9[\s-]?1[\s-]?1\b/gi, 'nine one one')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickVoice(kind: 'caller' | 'dispatch'): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;

  const findByHint = (hints: string[]): SpeechSynthesisVoice | null => {
    for (const v of voices) {
      const tag = `${v.name} ${v.lang}`.toLowerCase();
      if (hints.some((h) => tag.includes(h))) return v;
    }
    return null;
  };

  if (kind === 'caller') {
    return (
      findByHint(['samantha', 'victoria', 'allison', 'female']) ||
      voices.find((v) => /^en/i.test(v.lang)) ||
      voices[0] ||
      null
    );
  }

  return (
    findByHint(['alex', 'daniel', 'fred', 'male']) ||
    voices.find((v) => /^en/i.test(v.lang)) ||
    voices[0] ||
    null
  );
}

function refreshSpeechVoices(): void {
  callerVoice = pickVoice('caller');
  dispatchVoice = pickVoice('dispatch');
}

async function playPcmBase64(audioB64: string, sampleRate: number, gen: number): Promise<void> {
  if (typeof window === 'undefined' || typeof window.AudioContext === 'undefined') return;
  if (gen !== speechGeneration) return;
  if (!ttsAudioContext) ttsAudioContext = new AudioContext();
  if (ttsAudioContext.state === 'suspended') await ttsAudioContext.resume();
  const raw = atob(audioB64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const buffer = ttsAudioContext.createBuffer(1, samples.length, sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
  const source = ttsAudioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(ttsAudioContext.destination);
  activeTtsSource = source;
  await new Promise<void>((resolve) => {
    source.onended = () => {
      if (activeTtsSource === source) activeTtsSource = null;
      resolve();
    };
    source.start(0);
  });
  if (gen !== speechGeneration) {
    try {
      source.stop();
    } catch {
      /* already ended */
    }
  }
}

async function speakBrowserLine(speaker: 'caller' | 'dispatch', cleaned: string): Promise<void> {
  if (typeof window === 'undefined' || !window.speechSynthesis || typeof window.SpeechSynthesisUtterance === 'undefined') return;
  if (!cleaned) return;

  if (!callerVoice && !dispatchVoice) refreshSpeechVoices();

  await new Promise<void>((resolve) => {
    const utterance = new SpeechSynthesisUtterance(cleaned);
    utterance.lang = 'en-US';
    utterance.rate = speaker === 'caller' ? 1.02 : 0.94;
    utterance.pitch = speaker === 'caller' ? 1.18 : 0.86;
    utterance.volume = 1.0;
    utterance.voice = speaker === 'caller' ? callerVoice : dispatchVoice;
    utterance.onend = () => resolve();
    utterance.onerror = (ev) => {
      if (!speechWarned) {
        speechWarned = true;
        addEvent('system', `<span class="warn">Speech</span> — browser TTS failed (${esc(String((ev as Event).type || 'unknown'))})`);
      }
      resolve();
    };
    window.speechSynthesis.resume();
    window.speechSynthesis.speak(utterance);
  });
}

async function playLineAudio(speaker: 'caller' | 'dispatch', text: string): Promise<void> {
  if (!SPEECH_SYNTH_ENABLED || !activeIncidentId) return;
  const cleaned = cleanSpeechText(text);
  if (!cleaned) return;
  const gen = speechGeneration;
  const done = speechQueue
    .catch(() => {
      /* keep queue alive */
    })
    .then(async () => {
      if (gen !== speechGeneration || !activeIncidentId) return;
      const tts = await synthesizeSpeech(cleaned, speaker);
      if (gen !== speechGeneration || !activeIncidentId) return;
      if (tts?.audio_b64 && tts.format === 'pcm_s16le') {
        try {
          await playPcmBase64(tts.audio_b64, tts.sample_rate, gen);
          return;
        } catch {
          /* fallback to browser voices */
        }
      }
      if (gen !== speechGeneration || !activeIncidentId) return;
      await speakBrowserLine(speaker, cleaned);
    });
  speechQueue = done.catch(() => {});
  await done;
}

function warmupSpeechSynthesis(): void {
  if (typeof window === 'undefined' || !window.speechSynthesis || typeof window.SpeechSynthesisUtterance === 'undefined') return;
  const u = new SpeechSynthesisUtterance('');
  u.volume = 0;
  window.speechSynthesis.speak(u);
}

// ═════════════════════════════════════════════════════════════════════════════
// STATE MANAGEMENT
// ═════════════════════════════════════════════════════════════════════════════

let callActive = false;
let callStartTime = null;
let durationInterval = null;
let actionTimers: ReturnType<typeof setTimeout>[] = [];
let actionIdCounter = 0;
let pendingActions = 0;
let unitCount = 0;

let backendAvailable = false;
let activeIncidentId: string | null = null;
let scenarioPlaybackActive = false;
const seenEscalations = new Set<string>();
const seenDispatchProposals = new Set<string>();
let lastDispatchFingerprint = '';
let silentAlertAcknowledged = false;
let silentAlertShownThisCall = false;

// Narrative typing
let narrativeTarget = '';
let narrativeDisplay = '';
let narrativeTyping = false;

// Keyword highlighting keywords
const KW_DANGER = [
  'armed',
  'gun',
  'guns',
  'weapon',
  'weapons',
  'robbery',
  'robbing',
  'shooting',
  'shot',
  'shots',
  'knife',
  'hostage',
];
const KW_WARN = [
  'running',
  'fleeing',
  'fled',
  'north',
  'south',
  'east',
  'west',
  'leaving',
  'coming out',
  'escape',
];
const KW_LOC = [
  'oak street',
  'pharmacy',
  '1425',
  'main street',
  'intersection',
];
const KW_INFO = [
  'two',
  'three',
  'four',
  'male',
  'female',
  'red hoodie',
  'black jacket',
  'description',
];

// ═════════════════════════════════════════════════════════════════════════════
// TEXT HIGHLIGHTING & FORMATTING
// ═════════════════════════════════════════════════════════════════════════════

function highlightText(text) {
  let out = esc(text);
  // Order matters: longer phrases first
  const rules = [
    ...KW_LOC.map((k) => ({ re: new RegExp(`(${k})`, 'gi'), cls: 'kw-loc' })),
    ...KW_DANGER.map((k) => ({
      re: new RegExp(`\\b(${k}\\w*)\\b`, 'gi'),
      cls: 'kw-danger',
    })),
    ...KW_WARN.map((k) => ({ re: new RegExp(`(${k})`, 'gi'), cls: 'kw-warn' })),
    ...KW_INFO.map((k) => ({ re: new RegExp(`(${k})`, 'gi'), cls: 'kw-info' })),
  ];
  rules.forEach(({ re, cls }) => {
    out = out.replace(re, `<span class="${cls}">$1</span>`);
  });
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// PIPELINE PHASE MANAGEMENT
// ═════════════════════════════════════════════════════════════════════════════

function setPhase(phase) {
  const el = document.getElementById('s-phase');
  if (!el) return;
  el.textContent = phase.toUpperCase();
  el.className = `stat-value phase-${phase}`;
  setDemoPhase(String(phase).toUpperCase());
}

// ═════════════════════════════════════════════════════════════════════════════
// EVENT FEED
// ═════════════════════════════════════════════════════════════════════════════

function addEvent(phase, html) {
  const feed = document.getElementById('event-feed');
  const empty = document.getElementById('event-empty');
  if (empty) empty.remove();

  // If the most recent event is identical (same phase + same html),
  // update its timestamp instead of inserting a duplicate.
  const first = feed.firstElementChild;
  if (first) {
    const firstPhase = first.querySelector('.event-phase')?.textContent?.trim();
    const firstDesc = first.querySelector('.event-desc')?.innerHTML?.trim();
    if (firstPhase === phase && firstDesc === html.trim()) {
      const ts = first.querySelector('.event-ts');
      if (ts) ts.textContent = nowTs();
      return;
    }
  }

  const row = document.createElement('div');
  row.className = 'event-row';
  row.innerHTML = `
    <span class="event-ts">${nowTs()}</span>
    <span class="event-phase phase-${phase}">${phase}</span>
    <span class="event-desc">${html}</span>`;
  row.style.background = '#0d1f30';
  feed.insertBefore(row, feed.firstChild);
  setTimeout(() => {
    row.style.transition = 'background 1.4s';
    row.style.background = '';
  }, 60);
}

// ═════════════════════════════════════════════════════════════════════════════
// TRANSCRIPTION DISPLAY
// ═════════════════════════════════════════════════════════════════════════════

function callOffset() {
  if (!callStartTime) return '0:00';
  const s = Math.floor((Date.now() - callStartTime) / 1000);
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

function displayTranscriptLine(speaker, text) {
  const feed = document.getElementById('transcript-feed');
  const empty = document.getElementById('transcript-empty');
  if (empty) empty.remove();

  const role = speaker === 'dispatch' ? 'dispatch' : 'caller';
  const line = document.createElement('div');
  line.className = `tx-line tx-${role}`;
  line.innerHTML = `
    <span class="tx-offset">${callOffset()}</span>
    <div class="tx-bubble ${role}">
      <div class="tx-speaker">${role === 'caller' ? '📞 Caller' : '🎙 Dispatcher'}</div>
      <div class="tx-text">${highlightText(text)}</div>
    </div>`;
  feed.appendChild(line);
  feed.scrollTop = feed.scrollHeight;
}

function addTranscript(speaker, text) {
  const normalizedSpeaker = speaker === 'dispatch' ? 'dispatch' : 'caller';
  displayTranscriptLine(normalizedSpeaker, String(text || ''));
}

function getSelectedScenarioId(): string {
  const sel = document.getElementById('scenario-select') as HTMLSelectElement | null;
  return sel?.value || 'cardiac_arrest';
}

function startCallSimulator(incidentId: string): void {
  stopScenarioPlayback();
  scenarioPlaybackActive = true;
  const scenarioId = getSelectedScenarioId();
  setRecLabel('live', 'SIM LIVE');
  addEvent(
    'system',
    `<span class="info">Call simulator</span> — scenario <span class="purple">${esc(scenarioId)}</span> (TTS → transcript → agents)`,
  );

  void playScenario(incidentId, scenarioId, playLineAudio, {
    onLineDisplayed: (speaker, text) => displayTranscriptLine(speaker, text),
    onError: (msg) => addEvent('system', `<span class="warn">Simulator</span> — ${esc(msg)}`),
    onComplete: () => {
      scenarioPlaybackActive = false;
      addEvent('system', '<span class="ok">Scenario script complete</span> — agents still processing');
    },
  });
}

function addAiNote(text) {
  const feed = document.getElementById('transcript-feed');
  const note = document.createElement('div');
  note.className = 'tx-ai-note';
  note.innerHTML = `AI: ${esc(text)}`;
  feed.appendChild(note);
  feed.scrollTop = feed.scrollHeight;
}

// ═════════════════════════════════════════════════════════════════════════════
// INCIDENT REPORT GENERATION
// ═════════════════════════════════════════════════════════════════════════════

const report = {
  incidentNum: '',
  timeReceived: '',
  type: '',
  location: '',
  priority: '',
  priorityClass: '',
  caller: '',
  units: [],
  suspects: [],
  narrative: '',
};

function renderReport() {
  const body = document.getElementById('report-body');
  const emptyEl = body.querySelector('.rpt-empty');
  if (emptyEl) emptyEl.remove();
  if (!report.incidentNum) return;

  // Don't clobber a field the user is actively typing in
  if (body.contains(document.activeElement) && document.activeElement !== body) return;

  const unitsHtml = report.units.length
    ? report.units
        .map(
          (u) =>
            `  <div class="rpt-field" style="padding-left:130px;"><span class="rpt-val ${u.cls}">▶ ${esc(u.name)}</span><span class="rpt-val" style="margin-left:12px;color:var(--muted);">${esc(u.status)}</span></div>`,
        )
        .join('')
    : '<div class="rpt-field"><span class="rpt-key"></span><span class="rpt-val" style="color:var(--muted);">Assigning…</span></div>';

  const suspectsHtml = report.suspects.length
    ? report.suspects
        .map((s, i) => `  <div class="rpt-field" style="padding-left:130px;"><span class="rpt-val" contenteditable="true" spellcheck="false" data-field="suspect-${i}">#${i + 1}  ${esc(s)}</span></div>`)
        .join('')
    : '';

  // Narrative: editable only when not mid-typing-animation
  const narrativeEditable = !narrativeTyping;
  const cursorHtml = narrativeTyping ? '<span class="rpt-cursor"></span>' : '';

  body.innerHTML = `
<div class="rpt-divider">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>
<div class="rpt-field" style="margin:2px 0;"><span class="rpt-key">  INCIDENT REPORT</span><span class="rpt-val purple">${esc(report.incidentNum)}</span></div>
<div class="rpt-divider">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>
${report.timeReceived ? `<div class="rpt-field"><span class="rpt-key">  TIME RECEIVED</span><span class="rpt-val" contenteditable="true" spellcheck="false" data-field="timeReceived">${esc(report.timeReceived)}</span></div>` : ''}
${report.type       ? `<div class="rpt-field"><span class="rpt-key">  INCIDENT TYPE</span><span class="rpt-val" contenteditable="true" spellcheck="false" data-field="type">${esc(report.type)}</span></div>` : ''}
${report.location   ? `<div class="rpt-field"><span class="rpt-key">  LOCATION</span><span class="rpt-val blue" contenteditable="true" spellcheck="false" data-field="location">${esc(report.location)}</span></div>` : ''}
${report.priority   ? `<div class="rpt-field"><span class="rpt-key">  PRIORITY</span><span class="rpt-val ${report.priorityClass}" contenteditable="true" spellcheck="false" data-field="priority">${esc(report.priority)}</span></div>` : ''}
${report.caller     ? `<div class="rpt-field"><span class="rpt-key">  CALLER</span><span class="rpt-val" contenteditable="true" spellcheck="false" data-field="caller">${esc(report.caller)}</span></div>` : ''}
${
  report.units.length
    ? `
<div class="rpt-divider" style="margin-top:4px;">─────────────────────────────────────────────</div>
<div class="rpt-section">  UNITS RESPONDING</div>
${unitsHtml}`
    : ''
}
${
  report.suspects.length
    ? `
<div class="rpt-divider" style="margin-top:4px;">─────────────────────────────────────────────</div>
<div class="rpt-section">  SUSPECT DESCRIPTIONS</div>
${suspectsHtml}`
    : ''
}
${
  report.narrative
    ? `
<div class="rpt-divider" style="margin-top:4px;">─────────────────────────────────────────────</div>
<div class="rpt-section">  NARRATIVE</div>
<div class="rpt-narrative-edit" ${narrativeEditable ? 'contenteditable="true" spellcheck="false" data-field="narrative"' : ''} style="padding:4px 2px 0 2px; color:var(--text); line-height:1.7; white-space:pre-wrap;">${esc(report.narrative)}${cursorHtml}</div>`
    : ''
}
<div class="rpt-divider" style="margin-top:6px;">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>`;
}

function setReportField(field, value, cls) {
  report[field] = value;
  if (cls) report[field + 'Class'] = cls;
  renderReport();
}

function addUnit(name, status, cls) {
  report.units.push({ name, status, cls: cls || 'green' });
  renderReport();
}

function updateUnit(name, status, cls) {
  const u = report.units.find((u) => u.name === name);
  if (u) {
    u.status = status;
    if (cls) u.cls = cls;
    renderReport();
  }
}

function addSuspect(desc) {
  report.suspects.push(desc);
  renderReport();
}

// Typing animation for narrative
function typeNarrative(fullText, onDone) {
  narrativeTarget = fullText;
  narrativeDisplay = '';
  narrativeTyping = true;
  report.narrative = '';
  renderReport();

  let i = 0;
  const speed = 28; // ms per char
  function step() {
    if (i >= fullText.length) {
      narrativeTyping = false;
      report.narrative = fullText;
      renderReport();
      if (onDone) onDone();
      return;
    }
    const chunk = Math.min(3, fullText.length - i); // type a few chars at a time
    report.narrative += fullText.slice(i, i + chunk);
    i += chunk;
    renderReport();
    const body = document.getElementById('report-body');
    body.scrollTop = body.scrollHeight;
    setTimeout(step, speed);
  }
  step();
}

// ═════════════════════════════════════════════════════════════════════════════
// REPORT INLINE EDIT — sync contenteditable changes back to report state
// ═════════════════════════════════════════════════════════════════════════════

// Wire up once after DOM is ready (called from DOMContentLoaded)
function initReportInlineEdit() {
  const body = document.getElementById('report-body');
  body.addEventListener('blur', (e) => {
    const el = e.target;
    const field = el.dataset?.field;
    if (!field) return;
    const val = el.textContent.trim();
    if (field.startsWith('suspect-')) {
      const idx = parseInt(field.split('-')[1], 10);
      // Strip leading "#N  " prefix that was added for display
      const cleaned = val.replace(/^#\d+\s+/, '');
      if (!isNaN(idx) && report.suspects[idx] !== undefined) {
        report.suspects[idx] = cleaned;
      }
    } else {
      report[field] = val;
    }
  }, true); // capture phase so blur fires on non-focusable elements
}

// ═════════════════════════════════════════════════════════════════════════════
// ACTION APPROVAL QUEUE
// ═════════════════════════════════════════════════════════════════════════════

function proposeAction({
  id: _id,
  type,
  label,
  details,
  reason,
  autoDelay,
  onApprove,
  onDeny,
}) {
  actionIdCounter++;
  const aid = `act-${actionIdCounter}`;
  pendingActions++;
  updatePendingCount();

  const empty = document.getElementById('action-queue-empty');
  if (empty) empty.remove();

  const card = document.createElement('div');
  card.className = 'action-card pending';
  card.id = aid;
  card.setAttribute('data-action-type', String(type || ''));
  card.setAttribute('data-action-label', String(label || ''));
  card.setAttribute('data-action-reason', String(reason || ''));

  const detailRows = Object.entries(details)
    .map(
      ([k, v]) =>
        `<div class="ad-row"><span class="ad-key">${esc(k)}</span><span class="ad-val ${v.cls || ''}">${esc(v.val)}</span></div>`,
    )
    .join('');

  card.innerHTML = `
    <div class="action-card-header">
      <span class="action-type-label">${esc(type)}</span>
      <span class="action-status-badge pending" id="${aid}-badge">PENDING</span>
    </div>
    <div class="action-countdown-bar">
      <div class="action-countdown-fill" id="${aid}-fill" style="animation-duration:${autoDelay / 1000}s;"></div>
    </div>
    <div class="action-details">${detailRows}</div>
    <div class="action-reason">${esc(reason)}</div>
    <div class="action-btns" id="${aid}-btns">
      <button type="button" class="btn-approve" data-action="approve" data-aid="${aid}">✓ Approve</button>
      <button type="button" class="btn-deny" data-action="deny" data-aid="${aid}">✗ Deny</button>
    </div>`;

  document.getElementById('action-queue').prepend(card);

  // Auto-approve after delay
  const timer = setTimeout(() => {
    if (document.getElementById(aid)?.classList.contains('pending')) {
      resolveAction(aid, true, true);
    }
  }, autoDelay);
  actionTimers.push(timer);

  // Store callbacks on card element
  card._onApprove = onApprove;
  card._onDeny = onDeny;

  showToast('warn', `⏸ Action Pending — ${type}`, label);
}

function resolveAction(aid, approved, auto = false) {
  const card = document.getElementById(aid);
  if (!card || !card.classList.contains('pending')) return;

  card.classList.remove('pending');
  card.classList.add(approved ? 'approved' : 'denied');

  const badge = document.getElementById(aid + '-badge');
  if (badge) {
    badge.className = `action-status-badge ${approved ? 'approved' : 'denied'}`;
    badge.textContent = approved ? (auto ? 'AUTO-APPROVED' : 'APPROVED') : 'DENIED';
  }

  const btns = document.getElementById(aid + '-btns');
  if (btns) btns.remove();

  const fill = document.getElementById(aid + '-fill');
  if (fill) fill.style.animationPlayState = 'paused';

  pendingActions = Math.max(0, pendingActions - 1);
  updatePendingCount();

  const typeLbl = card.querySelector('.action-type-label')?.textContent || '';
  const actionType = String(card.getAttribute('data-action-type') || typeLbl);
  const actionLabel = String(card.getAttribute('data-action-label') || '');
  const actionReason = String(card.getAttribute('data-action-reason') || '');
  const lowerLabel = actionLabel.toLowerCase();
  const lowerReason = actionReason.toLowerCase();

  // Start map tracking immediately on human dispatch approval, before backend confirmation.
  if (approved) {
    const combined = `${actionType} ${actionLabel} ${actionReason}`.toLowerCase();
    const isDispatchApproval =
      actionType.toUpperCase().includes('DISPATCH') ||
      combined.includes('dispatch');
    if (isDispatchApproval) {
      const statsLocation = String(document.getElementById('s-location')?.textContent || '').trim();
      const dest = String(report.location || '').trim() || (statsLocation !== '—' ? statsLocation : '');
      const statsUnits = Number.parseInt(
        String(document.getElementById('s-units')?.textContent || '0'),
        10,
      );
      const unitEstimate = Number.isFinite(statsUnits) && statsUnits > 0
        ? statsUnits
        : report.units.length > 0
          ? report.units.length
          : 2;
      setDispatchUnits(unitEstimate);
      if (dest) {
        void setDispatchDestination(dest);
        setDispatchTracking(true);
        addEvent(
          'dispatch',
          `<span class="ok">Dispatch approved</span> — live tracking started toward ${esc(dest)}`,
        );
      } else {
        setDispatchTracking(false);
        addEvent(
          'dispatch',
          '<span class="warn">Dispatch approved</span> — waiting for confirmed destination',
        );
      }
    }
  }

  if (actionType.toUpperCase() === 'SUPERVISOR') {
    const isSilentEscalation =
      lowerLabel.includes('silent_call') ||
      lowerLabel.includes('silent') ||
      lowerReason.includes('call went silent') ||
      lowerReason.includes('attempt callback');
    if (isSilentEscalation) {
      silentAlertAcknowledged = true;
      addEvent('system', '<span class="ok">Silent-call alert addressed</span> — notifications paused for this call');
    }
  }

  if (approved && card._onApprove) card._onApprove();
  if (!approved && card._onDeny) card._onDeny();

  showToast(
    approved ? 'success' : 'err',
    approved ? `✓ ${typeLbl} Approved` : `✗ ${typeLbl} Denied`,
    auto ? 'Auto-approved after timeout' : 'Dispatcher decision recorded',
  );
}

function updatePendingCount() {
  const el = document.getElementById('pending-count');
  el.textContent = pendingActions > 0 ? `${pendingActions} pending` : '';
}

// ═════════════════════════════════════════════════════════════════════════════
// STATS BAR
// ═════════════════════════════════════════════════════════════════════════════

function setStats({
  incident,
  priority,
  priorityClass,
  type,
  location,
  units,
  unitsLabel,
}) {
  if (incident !== undefined) {
    document.getElementById('s-incident').textContent = incident;
  }
  if (priority !== undefined) {
    const el = document.getElementById('s-priority');
    el.textContent = priority;
    el.className = 'stat-value ' + (priorityClass || 'red');
    document.getElementById('s-priority-sub').textContent = {
      P1: 'immediate response',
      P2: 'urgent',
      P3: 'standard',
      P4: 'low priority',
    }[priority] || 'awaiting triage';
  }
  if (type !== undefined) {
    document.getElementById('s-type').textContent = type;
  }
  if (location !== undefined) {
    document.getElementById('s-location').textContent = location;
  }
  if (units !== undefined) {
    document.getElementById('s-units').textContent = units;
    document.getElementById('s-units-sub').textContent = unitsLabel || 'responding';
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// CALL TIMER
// ═════════════════════════════════════════════════════════════════════════════

function startTimer() {
  callStartTime = Date.now();
  callActive = true;
  const dot2 = document.getElementById('rec-dot2');
  const label = document.getElementById('rec-label');
  const dur = document.getElementById('call-duration');
  setRecLabel('live', 'LIVE');
  dur.classList.remove('inactive');
  durationInterval = setInterval(() => {
    const s = Math.floor((Date.now() - callStartTime) / 1000);
    dur.textContent = `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
  }, 1000);
}

function stopTimer() {
  clearInterval(durationInterval);
  setRecLabel('off', 'ENDED');
}

function setRecLabel(mode: 'live' | 'mic' | 'off' | 'standby', text: string) {
  const label = document.getElementById('rec-label');
  if (!label) return;
  const off = mode === 'off' || mode === 'standby';
  label.className = off ? 'rec-live off' : 'rec-live';
  const dotClass = off ? 'rec-dot off' : 'rec-dot';
  label.innerHTML = `<span class="${dotClass}" id="rec-dot2"></span> ${esc(text)}`;
}

// ═════════════════════════════════════════════════════════════════════════════
// NOTIFICATIONS
// ═════════════════════════════════════════════════════════════════════════════

function showToast(type, title, body) {
  // Toast notifications disabled to reduce UI noise.
}

// ═════════════════════════════════════════════════════════════════════════════
// UI RESET
// ═════════════════════════════════════════════════════════════════════════════

function resetUI() {
  // Clear timers
  actionTimers.forEach((t) => clearTimeout(t));
  actionTimers = [];
  clearInterval(durationInterval);

  // Reset state
  (callActive = false),
    (callStartTime = null),
    (pendingActions = 0),
    (unitCount = 0),
    (actionIdCounter = 0),
    (narrativeTyping = false),
    (narrativeTarget = ''),
    (narrativeDisplay = ''),
    (narrativeTyping = false);
  activeIncidentId = null;
  seenEscalations.clear();
  seenDispatchProposals.clear();
  lastDispatchFingerprint = '';
  silentAlertAcknowledged = false;
  silentAlertShownThisCall = false;
  Object.assign(report, {
    incidentNum: '',
    timeReceived: '',
    type: '',
    location: '',
    priority: '',
    priorityClass: '',
    caller: '',
    units: [],
    suspects: [],
    narrative: '',
  });

  // Reset header
  document.getElementById('call-duration').textContent = '00:00';
  document.getElementById('call-duration').className = 'call-duration inactive';
  const callIdBadgeReset = document.getElementById('call-id-badge');
  if (callIdBadgeReset) callIdBadgeReset.textContent = 'STANDBY';
  const prioBadgeReset = document.getElementById('priority-badge');
  if (prioBadgeReset) prioBadgeReset.className = 'priority-badge';
  const recLabel = document.getElementById('rec-label');
  setRecLabel('standby', 'STANDBY');
  updateCallControlState();

  // Reset stats
  document.getElementById('s-incident').textContent = '—';
  document.getElementById('s-priority').textContent = '—';
  document.getElementById('s-priority').className = 'stat-value';
  document.getElementById('s-priority-sub').textContent = 'awaiting triage';
  document.getElementById('s-type').textContent = '—';
  document.getElementById('s-location').textContent = '—';
  document.getElementById('s-units').textContent = '0';
  document.getElementById('s-units-sub').textContent = 'responding';
  document.getElementById('s-phase').textContent = '—';
  document.getElementById('s-phase').className = 'stat-value';

  // Reset panels
  document.getElementById('action-queue').innerHTML =
    '<div id="action-queue-empty">Awaiting incoming call…<br><br>Proposed AI actions will appear here for dispatcher approval.</div>';
  document.getElementById('transcript-feed').innerHTML =
    '<div id="transcript-empty">Call transcription will appear here once a call is active.</div>';
  document.getElementById('report-body').innerHTML =
    '<div class="rpt-empty">Report will populate as the call progresses…</div>';
  document.getElementById('event-feed').innerHTML =
    '<div id="event-empty">Waiting for call…</div>';
  document.getElementById('rpt-status').textContent = 'WAITING';
  updatePendingCount();
  resetDispatchViz();
}

// ═════════════════════════════════════════════════════════════════════════════
// LIVE BACKEND — WebSocket event bus → dashboard UI
// ═════════════════════════════════════════════════════════════════════════════

function severityToPriority(severity: string) {
  const map = {
    CRITICAL: { priority: 'P1', priorityClass: 'red', label: 'P1 — IMMEDIATE' },
    HIGH: { priority: 'P2', priorityClass: 'warn', label: 'P2 — URGENT' },
    MEDIUM: { priority: 'P3', priorityClass: 'warn', label: 'P3 — STANDARD' },
    LOW: { priority: 'P4', priorityClass: 'muted', label: 'P4 — LOW' },
  };
  return map[severity] || { priority: severity, priorityClass: 'warn', label: severity };
}

function envelopeIncidentId(envelope: Record<string, unknown>): string {
  const data = (envelope.data as Record<string, unknown>) || {};
  return String(envelope.incident_id || data.incident_id || '');
}

function matchesActiveIncident(envelope: Record<string, unknown>): boolean {
  const topic = String(envelope.topic || '');
  if (topic.startsWith('system.')) return true;
  if (!activeIncidentId) return false;
  const id = envelopeIncidentId(envelope);
  return !id || id === activeIncidentId;
}

function applyReportFromBackend(rpt: Record<string, unknown>) {
  if (rpt.incident_id) report.incidentNum = String(rpt.incident_id);
  if (rpt.emergency_type || rpt.sub_type) {
    const type = [rpt.emergency_type, rpt.sub_type].filter(Boolean).join(' — ');
    if (type) setReportField('type', type);
  }
  if (rpt.severity) {
    const { label, priorityClass } = severityToPriority(String(rpt.severity));
    setReportField('priority', label, priorityClass);
    setStats({ priority: label.slice(0, 2), priorityClass });
  }
  if (rpt.location) {
    setReportField('location', String(rpt.location));
    setStats({ location: String(rpt.location) });
  }
  if (rpt.caller_description) {
    narrativeTyping = false;
    report.narrative = String(rpt.caller_description);
    renderReport();
  }
  if (Array.isArray(rpt.units_dispatched) && rpt.units_dispatched.length) {
    report.units = rpt.units_dispatched.map((u: Record<string, unknown>) => ({
      name: String(u.callsign || u.unit_id || '?'),
      status: u.eta_seconds ? `ETA ${Math.ceil(Number(u.eta_seconds) / 60)}m` : 'Dispatched',
      cls: 'green',
    }));
    renderReport();
    setStats({ units: report.units.length, unitsLabel: 'responding' });
  }
  if (rpt.status === 'RESOLVED') {
    document.getElementById('rpt-status').textContent = 'FILED';
  } else if (report.incidentNum) {
    document.getElementById('rpt-status').textContent = 'IN PROGRESS';
  }
}

function stopSimulationAndSpeech(): void {
  speechGeneration += 1;
  stopScenarioPlayback();
  scenarioPlaybackActive = false;
  speechQueue = Promise.resolve();
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
  if (activeTtsSource) {
    try {
      activeTtsSource.stop();
    } catch {
      /* ignore */
    }
    activeTtsSource = null;
  }
  if (ttsAudioContext) {
    void ttsAudioContext.close();
    ttsAudioContext = null;
  }
}

function updateCallControlState(): void {
  const startBtn = document.getElementById('start-call-btn');
  const stopBtn = document.getElementById('stop-call-btn');
  const demoStartBtn = document.getElementById('demo-start-call-btn');
  const demoStopBtn = document.getElementById('demo-stop-call-btn');
  const scenarioSel = document.getElementById('scenario-select') as HTMLSelectElement | null;
  const inCall = !!activeIncidentId;

  const syncToggleButton = (
    btn: HTMLElement | null,
    startLabel: string,
    stopLabel: string,
    offlineLabel: string,
    useStopStyle: boolean,
  ) => {
    if (!btn) return;
    const el = btn as HTMLButtonElement;
    el.disabled = !backendAvailable;
    el.hidden = false;
    el.classList.toggle('start', !inCall);
    el.classList.toggle('stop', inCall && useStopStyle);
    if (!backendAvailable) {
      el.textContent = offlineLabel;
      return;
    }
    el.textContent = inCall ? stopLabel : startLabel;
  };

  syncToggleButton(startBtn, '▶ Start Call', '■ Stop Call', '▶ Backend Offline', true);
  syncToggleButton(demoStartBtn, '▶ Start Mission', '■ End Mission', '▶ Backend Offline', true);

  if (stopBtn) stopBtn.hidden = true;
  if (demoStopBtn) demoStopBtn.hidden = true;

  if (scenarioSel) scenarioSel.disabled = inCall;
}

export function setBackendAvailable(available: boolean): void {
  backendAvailable = available;
  updateCallControlState();
}

export function setConnectionStatus(status: 'connected' | 'disconnected' | 'error'): void {
  const el = document.getElementById('conn-status');
  if (!el) return;
  const labels = {
    connected: '● LIVE',
    disconnected: '● OFFLINE',
    error: '● ERROR',
  };
  el.textContent = labels[status];
  el.className = `conn-status ${status}`;
}

export function beginLiveCall(incidentId: string, runSimulator = false): void {
  activeIncidentId = incidentId;
  seenEscalations.clear();
  silentAlertAcknowledged = false;
  silentAlertShownThisCall = false;
  setDispatchTracking(false);
  setDispatchUnits(0);
  setDemoIncident(incidentId);
  setDemoUnits('0');
  setDemoDestination('Awaiting location');
  setDemoDecision(`Incident ${incidentId}`);
  setDemoNarration('Incoming emergency call received. Agents are analyzing transcript and location signals.');
  setDemoPolicyState('pass', 'NemoClaw: monitoring');

  report.incidentNum = incidentId;
  report.timeReceived = nowTs();
  report.type = '';
  report.location = '';
  report.priority = '';
  report.caller = '';
  report.units = [];
  report.suspects = [];
  report.narrative = '';

  setStats({ incident: incidentId });
  const callIdBadge = document.getElementById('call-id-badge');
  if (callIdBadge) callIdBadge.textContent = incidentId;

  startTimer();
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
  setPhase('intake');
  document.getElementById('rpt-status').textContent = 'IN PROGRESS';
  addEvent(
    'intake',
    `<span class="err">▶ Call started</span> — incident <span class="purple">${esc(incidentId)}</span>`,
  );

  stopBrowserMic();
  if (runSimulator) startCallSimulator(incidentId);

  updateCallControlState();
}

export function endLiveCallUI(): void {
  stopBrowserMic();
  stopSimulationAndSpeech();
  stopTimer();
  setPhase('close');
  addEvent('close', '<span class="ok">✓ Call ended</span> — report finalized');
  document.getElementById('rpt-status').textContent = 'FILED';
  setDispatchTracking(false);
  setDemoDecision('Mission complete');
  setDemoNarration('Incident closed. System standing by for the next call.');
  setDemoPolicyState('pass', 'NemoClaw: policy pass');
  setDemoPhase('CLOSE');
  activeIncidentId = null;
  updateCallControlState();
}

export function handleBusMessage(envelope: Record<string, unknown>): void {
  const topic = String(envelope.topic || '');
  const data = (envelope.data as Record<string, unknown>) || {};

  if (topic === 'system.heartbeat' || topic === 'system.snapshot') {
    if (backendAvailable) setConnectionStatus('connected');
    return;
  }

  if (!matchesActiveIncident(envelope)) return;

  if (topic === 'system.call_started' || topic === 'system.incident_started') {
    const id = envelopeIncidentId(envelope);
    if (id && !activeIncidentId) beginLiveCall(id);
    return;
  }

  if (topic === 'system.call_ended' || topic === 'call.end') {
    if (activeIncidentId) endLiveCallUI();
    return;
  }

  if (topic === 'transcript.chunk') {
    const text = String(data.text || '');
    if (text && !scenarioPlaybackActive) {
      silentAlertAcknowledged = false;
      silentAlertShownThisCall = false;
      const speaker = String(data.speaker || 'caller').toLowerCase() === 'dispatch' ? 'dispatch' : 'caller';
      displayTranscriptLine(speaker, text);
    }
    return;
  }

  if (topic === 'triage.update') {
    setPhase('triage');
    const etype = String(data.emergency_type || '');
    const sub = String(data.sub_type || '');
    const typeLabel = sub ? `${etype} — ${sub}` : etype;
    const sev = String(data.severity || '');
    const { label, priorityClass } = severityToPriority(sev);
    setStats({ type: typeLabel, priority: label.slice(0, 2), priorityClass });
    if (typeLabel) setReportField('type', typeLabel);
    if (sev) setReportField('priority', label, priorityClass);
    const conf = data.confidence != null ? `${(Number(data.confidence) * 100).toFixed(0)}%` : '?';
    const confNum = Number(data.confidence ?? 1);
    setDemoDecision(`Triage: ${typeLabel || 'Unclassified incident'}`);
    setDemoNarration(`Severity ${sev || 'unknown'} with ${conf} confidence. Determining dispatch strategy.`);
    if (Number.isFinite(confNum) && confNum < 0.75) {
      setDemoPolicyState('warn', 'NemoClaw: confidence gate');
    } else {
      setDemoPolicyState('pass', 'NemoClaw: policy pass');
    }
    addEvent(
      'triage',
      `<span class="warn">Triage</span> — ${esc(etype)} / ${esc(sub)} · ${esc(sev)} · conf ${conf}`,
    );
    return;
  }

  if (topic === 'location.confirmed' || topic === 'location.updated') {
    setPhase('assign');
    const addr =
      String(data.resolved_address || data.raw_mention || data.address || '');
    if (addr) {
      setStats({ location: addr });
      setReportField('location', addr);
      addEvent('assign', `<span class="info">Location</span> — ${esc(addr)}`);
      setDemoDecision('Location confirmed');
      setDemoNarration(`Incident pinned at ${addr}. Generating the fastest response path.`);
      void setDispatchDestination(addr);
    }
    return;
  }

  if (topic === 'dispatch.proposed') {
    const proposalId = String(data.proposal_id || `${envelope.incident_id}-${Date.now()}`);
    if (seenDispatchProposals.has(proposalId)) return;
    seenDispatchProposals.add(proposalId);

    const units = (data.proposed_units as Record<string, unknown>[]) || [];
    const incident = (data.incident as Record<string, unknown>) || {};
    const addr = String(incident.address || '');
    const typeLabel = [incident.type, incident.sub_type].filter(Boolean).join(' — ');
    const unitList = units
      .map((u) => String(u.callsign || u.unit_id || '?'))
      .join(', ');

    setPhase('dispatch');
    setDemoDecision('Dispatch proposal — approval required');
    setDemoNarration(
      `AI proposes ${units.length} unit${units.length === 1 ? '' : 's'}${addr ? ` to ${addr}` : ''}. Awaiting dispatcher decision.`,
    );
    setDemoPolicyState('warn', 'NemoClaw: human approval required');
    addEvent(
      'dispatch',
      `<span class="warn">Dispatch proposed</span> — ${units.length} unit(s)${addr ? ` → ${esc(addr)}` : ''}`,
    );

    proposeAction({
      type: 'DISPATCH',
      label: `Dispatch ${units.length} unit${units.length === 1 ? '' : 's'}`,
      details: {
        Incident: { val: typeLabel || 'Unknown' },
        Location: { val: addr || '—' },
        Units: { val: unitList || '—' },
      },
      reason: 'Approve to mark units EN_ROUTE and update the map. Deny to keep units available.',
      autoDelay: 600000,
      onApprove: async () => {
        const iid = activeIncidentId || String(data.incident_id || '');
        if (!iid) return;
        try {
          await approveDispatch(iid, proposalId);
          addEvent('dispatch', '<span class="ok">Dispatch approved</span> by dispatcher');
          setDemoPolicyState('pass', 'NemoClaw: human-approved dispatch');
        } catch (err) {
          addEvent('system', `<span class="err">Approve failed</span> — ${esc(String(err))}`);
        }
      },
      onDeny: async () => {
        const iid = activeIncidentId || String(data.incident_id || '');
        if (!iid) return;
        try {
          await denyDispatch(iid, proposalId);
          addEvent('dispatch', '<span class="warn">Dispatch denied</span> by dispatcher');
          setDemoPolicyState('warn', 'NemoClaw: dispatch denied');
          setDemoNarration('Dispatcher rejected the proposed unit assignment.');
        } catch (err) {
          addEvent('system', `<span class="err">Deny failed</span> — ${esc(String(err))}`);
        }
      },
    });
    return;
  }

  if (topic === 'dispatch.denied') {
    addEvent('dispatch', '<span class="warn">Dispatch proposal denied</span>');
    return;
  }

  if (topic === 'dispatch.confirmed') {
    setPhase('dispatch');
    const units = (data.units as Record<string, unknown>[]) || [];
    const addr = String((data.incident as Record<string, unknown>)?.address || '');
    const unitIds = units
      .map((u) => String(u.callsign || u.unit_id || '?'))
      .join(',');
    const fingerprint = `${addr}|${unitIds}`;
    if (fingerprint && fingerprint === lastDispatchFingerprint) {
      return;
    }
    lastDispatchFingerprint = fingerprint;
    unitCount = units.length;
    setDispatchUnits(units.length);
    setDispatchTracking(units.length > 0);
    setStats({ units: units.length, unitsLabel: 'dispatched' });
    for (const u of units) {
      const name = String(u.callsign || u.unit_id || '?');
      const eta = u.eta_seconds
        ? `ETA ${Math.ceil(Number(u.eta_seconds) / 60)} min`
        : 'En route';
      addUnit(name, eta, 'green');
    }
    if (addr) void setDispatchDestination(addr);
    setDemoDecision(`Units dispatched: ${units.length}`);
    setDemoNarration(
      `${units.length} unit${units.length === 1 ? '' : 's'} en route${addr ? ` to ${addr}` : ''}. Tracking live routes now.`,
    );
    setDemoPolicyState('pass', 'NemoClaw: autonomous dispatch');
    addEvent(
      'dispatch',
      `<span class="ok">Dispatch confirmed</span> — ${units.length} unit(s)${addr ? ` → ${esc(addr)}` : ''}`,
    );
    return;
  }

  if (topic === 'report.update') {
    applyReportFromBackend(data);
    return;
  }

  if (topic === 'supervisor.escalation') {
    const alertId = String(data.alert_id || `${topic}-${Date.now()}`);
    if (seenEscalations.has(alertId)) return;
    const trigger = String(data.trigger || '').toLowerCase();
    const isSilentCallEscalation = trigger === 'silent_call';
    if (isSilentCallEscalation && (silentAlertAcknowledged || silentAlertShownThisCall)) return;
    seenEscalations.add(alertId);
    if (isSilentCallEscalation) silentAlertShownThisCall = true;
    addEvent(
      'triage',
      `<span class="err">Supervisor</span> — ${esc(String(data.message || data.trigger || 'alert'))}`,
    );
    const sev = String(data.severity || '').toUpperCase();
    const msg = String(data.message || data.trigger || 'Human review required');
    setDemoDecision('Supervisor intervention');
    setDemoNarration(msg);
    setDemoPolicyState(sev === 'CRITICAL' ? 'block' : 'warn', `NemoClaw: ${sev || 'warning'} escalation`);
    if (data.requires_human_decision) {
      proposeAction({
        type: 'SUPERVISOR',
        label: String(data.trigger || 'Human review required'),
        details: {
          Severity: { val: String(data.severity || '?') },
          Alert: { val: String(data.message || '').slice(0, 120) },
        },
        reason: String(data.suggested_action || data.message || ''),
        autoDelay: 600000,
        onApprove: () => {
          addEvent('dispatch', '<span class="ok">Escalation acknowledged</span> by dispatcher');
          setDemoPolicyState('pass', 'NemoClaw: human-approved');
          setDemoNarration('Human dispatcher approved supervisor recommendation. Continuing autonomous execution.');
        },
        onDeny: () => {
          addEvent('dispatch', '<span class="warn">Escalation dismissed</span> by dispatcher');
          setDemoPolicyState('warn', 'NemoClaw: override requested');
          setDemoNarration('Human dispatcher overrode the recommendation. System adjusting to operator command.');
        },
      });
    }
    return;
  }

  if (topic === 'supervisor.alert') {
    const trigger = String(data.trigger || '').toLowerCase();
    const isSilentCallEscalation = trigger === 'silent_call';
    if (isSilentCallEscalation && (silentAlertAcknowledged || silentAlertShownThisCall)) return;
    if (isSilentCallEscalation) silentAlertShownThisCall = true;
    addEvent('triage', `<span class="warn">Supervisor alert</span> — ${esc(String(data.trigger || ''))}`);
  }
}

async function startLiveSession(): Promise<void> {
  if (!backendAvailable || activeIncidentId) return;
  warmupSpeechSynthesis();
  resetUI();
  try {
    const incidentId = await startCall();
    beginLiveCall(incidentId, true);
  } catch (err) {
    stopSimulationAndSpeech();
    activeIncidentId = null;
    updateCallControlState();
    addEvent('system', `<span class="err">Failed to start call</span> — ${esc(String(err))}`);
    throw err;
  }
}

async function endLiveSession(): Promise<void> {
  if (!activeIncidentId) return;
  stopSimulationAndSpeech();
  const id = activeIncidentId;
  try {
    await endCall(id);
  } catch (err) {
    addEvent('system', `<span class="err">End call error</span> — ${esc(String(err))}`);
  }
  endLiveCallUI();
}

async function toggleCallSession(): Promise<void> {
  if (activeIncidentId || isScenarioPlaying()) {
    await endLiveSession();
    return;
  }
  await startLiveSession();
}

// ═════════════════════════════════════════════════════════════════════════════
// INITIALIZATION
// ═════════════════════════════════════════════════════════════════════════════

export function toggleCollapsiblePanel(panelId: string): void {
  const panel = document.getElementById(panelId);
  if (!panel) return;

  const collapsed = panel.classList.toggle('collapsed');
  const btn = panel.querySelector('.panel-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.textContent = collapsed ? '▸' : '▾';
    btn.setAttribute('title', collapsed ? 'Expand panel' : 'Collapse panel');
  }

  if (panelId === 'event-panel') {
    document.querySelector('.main')?.classList.toggle('event-panel-collapsed', collapsed);
  }
}

function bindActionQueueClicks(): void {
  const queue = document.getElementById('action-queue');
  if (!queue) return;
  queue.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const btn = target.closest('[data-action]') as HTMLElement | null;
    if (!btn) return;
    const aid = btn.getAttribute('data-aid');
    const action = btn.getAttribute('data-action');
    if (!aid || !action) return;
    resolveAction(aid, action === 'approve');
  });
}

/** Initialize dashboard — requires backend for call control. */
export function initDashboard(): void {
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    refreshSpeechVoices();
    window.speechSynthesis.onvoiceschanged = refreshSpeechVoices;
  }
  initDispatchViz();

  window.addEventListener('dispatch-viz-arrival', () => {
    if (document.body.classList.contains('demo-mode')) return;
    addEvent(
      'dispatch',
      '<span class="ok">Units arrived on scene</span> — responders reached the destination',
    );
  });

  const toggleCallHandler = async () => {
    try {
      await toggleCallSession();
    } catch {
      /* error surfaced in event feed */
    }
  };
  const startMissionHandler = async () => {
    document.body.classList.remove('demo-mode');
    window.dispatchEvent(new Event('resize'));
    try {
      await toggleCallSession();
    } catch {
      /* error surfaced in event feed */
    }
  };
  document.getElementById('start-call-btn')?.addEventListener('click', toggleCallHandler);
  document.getElementById('demo-start-call-btn')?.addEventListener('click', startMissionHandler);
  document.getElementById('stop-call-btn')?.addEventListener('click', toggleCallHandler);
  document.getElementById('demo-stop-call-btn')?.addEventListener('click', toggleCallHandler);

  updateCallControlState();

  document.querySelector('#report-panel .panel-toggle')?.addEventListener('click', () => {
    toggleCollapsiblePanel('report-panel');
  });
  document.querySelector('#event-panel .panel-toggle')?.addEventListener('click', () => {
    toggleCollapsiblePanel('event-panel');
  });

  bindActionQueueClicks();
  initReportInlineEdit();

  void listScenarios().then((ids) => {
    const sel = document.getElementById('scenario-select') as HTMLSelectElement | null;
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = '';
    for (const id of ids) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id.replace(/_/g, ' ');
      sel.appendChild(opt);
    }
    if (ids.includes(current)) sel.value = current;
    else if (ids.includes('cardiac_arrest')) sel.value = 'cardiac_arrest';
  });

  addEvent(
    'system',
    '<span class="ok">◈ DispatchAI ready</span> — pick a scenario, then <strong>Start Call</strong> (TTS audio, then transcript, then agents)',
  );
}
