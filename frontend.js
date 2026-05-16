// ─────────────────────────────────────────────────────────────────────────────
// DispatchAI Frontend — Single Call View
// ─────────────────────────────────────────────────────────────────────────────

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

function toggleCollapsiblePanel(panelId) {
  const panel = document.getElementById(panelId);
  if (!panel) return;

  const collapsed = panel.classList.toggle('collapsed');
  const btn = panel.querySelector('.panel-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.textContent = collapsed ? '▸' : '▾';
    btn.title = collapsed ? 'Expand panel' : 'Collapse panel';
  }

  if (panelId === 'event-panel') {
    document.querySelector('.main')?.classList.toggle('event-panel-collapsed', collapsed);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// STATE MANAGEMENT
// ═════════════════════════════════════════════════════════════════════════════

let callActive = false;
let callStartTime = null;
let durationInterval = null;
let scenarioTimers = [];
let actionIdCounter = 0;
let pendingActions = 0;
let unitCount = 0;
let reportEditMode = false;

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

function addTranscript(speaker, text) {
  const feed = document.getElementById('transcript-feed');
  const empty = document.getElementById('transcript-empty');
  if (empty) empty.remove();

  const line = document.createElement('div');
  line.className = 'tx-line';
  line.innerHTML = `
    <span class="tx-offset">${callOffset()}</span>
    <div class="tx-bubble ${speaker}">
      <div class="tx-speaker">${speaker === 'caller' ? '📞 Caller' : '🎙 Dispatch'}</div>
      <div class="tx-text">${highlightText(text)}</div>
    </div>`;
  feed.appendChild(line);
  feed.scrollTop = feed.scrollHeight;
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

  // Show edit button when report has content
  const editBtn = document.getElementById('edit-report-btn');
  if (editBtn) editBtn.style.display = 'inline-block';

  if (reportEditMode) {
    renderReportEdit(body);
    return;
  }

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
        .map((s, i) => `  <div class="rpt-field" style="padding-left:130px;"><span class="rpt-val">#${i + 1}  ${esc(s)}</span></div>`)
        .join('')
    : '';

  const cursorHtml = narrativeTyping ? '<span class="rpt-cursor"></span>' : '';

  body.innerHTML = `
<div class="rpt-divider">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>
<div class="rpt-field" style="margin:2px 0;"><span class="rpt-key">  INCIDENT REPORT</span><span class="rpt-val purple">${esc(report.incidentNum)}</span></div>
<div class="rpt-divider">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>
${report.timeReceived ? `<div class="rpt-field"><span class="rpt-key">  TIME RECEIVED</span><span class="rpt-val">${esc(report.timeReceived)}</span></div>` : ''}
${report.type ? `<div class="rpt-field"><span class="rpt-key">  INCIDENT TYPE</span><span class="rpt-val">${esc(report.type)}</span></div>` : ''}
${report.location ? `<div class="rpt-field"><span class="rpt-key">  LOCATION</span><span class="rpt-val blue">${esc(report.location)}</span></div>` : ''}
${report.priority ? `<div class="rpt-field"><span class="rpt-key">  PRIORITY</span><span class="rpt-val ${report.priorityClass}">${esc(report.priority)}</span></div>` : ''}
${report.caller ? `<div class="rpt-field"><span class="rpt-key">  CALLER</span><span class="rpt-val">${esc(report.caller)}</span></div>` : ''}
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
<div style="padding:4px 2px 0 2px; color:var(--text); line-height:1.7; white-space:pre-wrap;">${esc(report.narrative)}${cursorHtml}</div>`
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
// REPORT EDIT MODE
// ═════════════════════════════════════════════════════════════════════════════

function renderReportEdit(body) {
  const suspectsValue = report.suspects.join('\n');
  const unitsValue = report.units.map(u => `${u.name} - ${u.status}`).join('\n');

  body.innerHTML = `
<div class="rpt-divider">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>
<div class="rpt-field" style="margin:2px 0;"><span class="rpt-key">  INCIDENT REPORT</span><span class="rpt-val purple">${esc(report.incidentNum)}</span></div>
<div class="rpt-divider">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>
<div class="rpt-field"><span class="rpt-key">  TIME RECEIVED</span><input type="text" id="edit-timeReceived" value="${esc(report.timeReceived)}" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:2px 6px;font-family:monospace;font-size:11px;width:150px;"></div>
<div class="rpt-field"><span class="rpt-key">  INCIDENT TYPE</span><input type="text" id="edit-type" value="${esc(report.type)}" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:2px 6px;font-family:monospace;font-size:11px;width:200px;"></div>
<div class="rpt-field"><span class="rpt-key">  LOCATION</span><input type="text" id="edit-location" value="${esc(report.location)}" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:2px 6px;font-family:monospace;font-size:11px;width:200px;"></div>
<div class="rpt-field"><span class="rpt-key">  PRIORITY</span><input type="text" id="edit-priority" value="${esc(report.priority)}" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:2px 6px;font-family:monospace;font-size:11px;width:150px;"></div>
<div class="rpt-field"><span class="rpt-key">  CALLER</span><input type="text" id="edit-caller" value="${esc(report.caller)}" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:2px 6px;font-family:monospace;font-size:11px;width:200px;"></div>
<div class="rpt-divider" style="margin-top:4px;">─────────────────────────────────────────────</div>
<div class="rpt-section">  UNITS RESPONDING</div>
<div style="padding:4px 2px 0 2px;"><textarea id="edit-units" rows="3" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:4px 6px;font-family:monospace;font-size:11px;width:100%;resize:vertical;">${esc(unitsValue)}</textarea></div>
<div class="rpt-divider" style="margin-top:4px;">─────────────────────────────────────────────</div>
<div class="rpt-section">  SUSPECT DESCRIPTIONS</div>
<div style="padding:4px 2px 0 2px;"><textarea id="edit-suspects" rows="3" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:4px 6px;font-family:monospace;font-size:11px;width:100%;resize:vertical;">${esc(suspectsValue)}</textarea></div>
<div class="rpt-divider" style="margin-top:4px;">─────────────────────────────────────────────</div>
<div class="rpt-section">  NARRATIVE</div>
<div style="padding:4px 2px 0 2px;"><textarea id="edit-narrative" rows="8" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:4px 6px;font-family:monospace;font-size:11px;width:100%;resize:vertical;white-space:pre-wrap;">${esc(report.narrative)}</textarea></div>
<div class="rpt-divider" style="margin-top:6px;">━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</div>`;
}

function toggleReportEditMode() {
  reportEditMode = !reportEditMode;
  const editBtn = document.getElementById('edit-report-btn');
  const saveBtn = document.getElementById('save-report-btn');
  const cancelBtn = document.getElementById('cancel-report-btn');

  if (reportEditMode) {
    editBtn.style.display = 'none';
    saveBtn.style.display = 'inline-block';
    cancelBtn.style.display = 'inline-block';
  } else {
    editBtn.style.display = 'inline-block';
    saveBtn.style.display = 'none';
    cancelBtn.style.display = 'none';
  }
  renderReport();
}

function saveReportEdit() {
  report.timeReceived = document.getElementById('edit-timeReceived').value;
  report.type = document.getElementById('edit-type').value;
  report.location = document.getElementById('edit-location').value;
  report.priority = document.getElementById('edit-priority').value;
  report.caller = document.getElementById('edit-caller').value;
  report.narrative = document.getElementById('edit-narrative').value;

  const unitsText = document.getElementById('edit-units').value;
  report.units = unitsText.split('\n').filter(line => line.trim()).map(line => {
    const parts = line.split(' - ');
    return { name: parts[0] || line, status: parts[1] || 'Unknown', cls: 'green' };
  });

  const suspectsText = document.getElementById('edit-suspects').value;
  report.suspects = suspectsText.split('\n').filter(line => line.trim());

  reportEditMode = false;
  const editBtn = document.getElementById('edit-report-btn');
  const saveBtn = document.getElementById('save-report-btn');
  const cancelBtn = document.getElementById('cancel-report-btn');
  editBtn.style.display = 'inline-block';
  saveBtn.style.display = 'none';
  cancelBtn.style.display = 'none';

  renderReport();
}

function cancelReportEdit() {
  reportEditMode = false;
  const editBtn = document.getElementById('edit-report-btn');
  const saveBtn = document.getElementById('save-report-btn');
  const cancelBtn = document.getElementById('cancel-report-btn');
  editBtn.style.display = 'inline-block';
  saveBtn.style.display = 'none';
  cancelBtn.style.display = 'none';

  renderReport();
}

// ═════════════════════════════════════════════════════════════════════════════
// ACTION APPROVAL QUEUE
// ═════════════════════════════════════════════════════════════════════════════

function proposeAction({
  id,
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
      <button class="btn-approve" onclick="resolveAction('${aid}', true)">✓ Approve</button>
      <button class="btn-deny"    onclick="resolveAction('${aid}', false)">✗ Deny</button>
    </div>`;

  document.getElementById('action-queue').prepend(card);

  // Auto-approve after delay
  const timer = setTimeout(() => {
    if (document.getElementById(aid)?.classList.contains('pending')) {
      resolveAction(aid, true, true);
      if (onApprove) onApprove();
    }
  }, autoDelay);
  scenarioTimers.push(timer);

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
  if (dot2) dot2.classList.remove('off');
  label.className = 'rec-live';
  label.innerHTML = '<span class="rec-dot" id="rec-dot2"></span> LIVE';
  dur.classList.remove('inactive');
  durationInterval = setInterval(() => {
    const s = Math.floor((Date.now() - callStartTime) / 1000);
    dur.textContent = `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
  }, 1000);
}

function stopTimer() {
  clearInterval(durationInterval);
  const label = document.getElementById('rec-label');
  if (label) {
    label.className = 'rec-live off';
    label.innerHTML = '<span class="rec-dot off" id="rec-dot2"></span> ENDED';
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// NOTIFICATIONS
// ═════════════════════════════════════════════════════════════════════════════

function showToast(type, title, body) {
  // Toast notifications disabled to reduce UI noise.
}

// ═════════════════════════════════════════════════════════════════════════════
// DEMO SCENARIO EXECUTION
// ═════════════════════════════════════════════════════════════════════════════

function S(ms, fn) {
  scenarioTimers.push(setTimeout(fn, ms));
}

function runScenario() {
  const INC = 'INC-2847';
  const LOC = '1425 Oak Street';
  const TYPE = 'Armed Robbery';

  // Init report skeleton
  (report.incidentNum = INC),
    (report.timeReceived = nowTs()),
    (report.type = ''),
    (report.location = ''),
    (report.priority = ''),
    (report.caller = ''),
    (report.units = []),
    (report.suspects = []),
    (report.narrative = '');

  setStats({ incident: INC });

  // Update header badge (if present)
  const callIdBadge = document.getElementById('call-id-badge');
  if (callIdBadge) callIdBadge.textContent = INC;

  // ── t=0: System online
  addEvent('system', '<span class="ok">◈ DispatchAI online</span> — monitoring 911 line');
  setPhase('intake');

  // ── t=0.8s: Call comes in
  S(800, () => {
    startTimer();
    showToast('err', '🚨 Incoming 911 Call', 'Anonymous caller — cell 555-0147');
    addEvent(
      'intake',
      '<span class="err">▶ 911 call received</span> — cell 555-0147 · AI intake initiated',
    );
  });

  // ── t=1.5s: Dispatcher picks up
  S(1500, () => {
    addTranscript('dispatch', '911, what is your emergency?');
  });

  // ── t=3.5s: Caller reports robbery
  S(3500, () => {
    addTranscript(
      'caller',
      "Yes — there's an armed robbery happening right now at Oak Street Pharmacy, 1425 Oak Street. Please hurry!",
    );
    addEvent('intake', `<span class="info">Location extracted</span>: ${LOC} — Oak Street Pharmacy`);
    renderReport();
  });

  // ── t=5s: AI extracts location, begins triage
  S(5000, () => {
    setPhase('triage');
    addAiNote('Location confirmed: 1425 Oak Street · initiating triage…');
    addEvent(
      'triage',
      '<span class="warn">AI triage initiated</span> — analyzing call urgency indicators',
    );
    setReportField('location', '1425 Oak Street — Oak Street Pharmacy');
    setReportField('type', TYPE);
    setStats({ type: TYPE, location: '1425 Oak St' });
    document.getElementById('rpt-status').textContent = 'IN PROGRESS';
  });

  // ── t=6s: Dispatcher asks about suspects
  S(6000, () => {
    addTranscript('dispatch', 'Are the suspects still inside the building?');
  });

  // ── t=8s: Caller confirms
  S(8000, () => {
    addTranscript('caller', 'Yes! Two of them — at least one has a gun. They\'re behind the counter with the staff.');
    addAiNote('Armed threat confirmed — elevating to Priority 1');
  });

  // ── t=9.5s: Priority determined
  S(9500, () => {
    setPhase('triage');
    addEvent(
      'triage',
      '<span class="err">P1 — IMMEDIATE</span> · armed threat confirmed · civilians at risk',
    );
    setReportField('priority', 'P1 — IMMEDIATE RESPONSE', 'red');
    setStats({ priority: 'P1', priorityClass: 'red' });
    const prioBadge = document.getElementById('priority-badge');
    if (prioBadge) {
      prioBadge.className = 'priority-badge show';
      prioBadge.textContent = 'P1 — CRITICAL';
    }
  });

  // ── t=10.5s: Ask about people inside
  S(10500, () => {
    addTranscript('dispatch', 'How many people are inside? Staff and customers?');
  });

  // ── t=12.5s: Caller answers
  S(12500, () => {
    addTranscript(
      'caller',
      'I can see through the window — four, maybe five people. Two staff behind the counter, a few customers against the wall.',
    );
    addEvent(
      'intake',
      '<span class="info">Civilian count</span>: ~4–5 persons inside · caller is safe, external vantage',
    );
    setReportField('caller', 'Anonymous · cell 555-0147 · external observer');
  });

  // ── t=13.5s: Move to assign phase, propose first action
  S(13500, () => {
    setPhase('assign');
    addEvent(
      'assign',
      '<span class="purple">Unit analysis</span>: ALPHA-2 identified — closest armed unit · 2.1 mi · ETA 4 min',
    );
    proposeAction({
      type: 'DISPATCH UNIT',
      label: 'ALPHA-2 → 1425 Oak Street',
      details: {
        Unit: { val: 'ALPHA-2', cls: 'blue' },
        Location: { val: '1425 Oak Street', cls: '' },
        Distance: { val: '2.1 mi', cls: '' },
        ETA: { val: '~4 min', cls: 'green' },
        Confidence: { val: '96%', cls: 'green' },
      },
      reason:
        'Closest available armed unit. Recommended for P1 immediate response per protocol 7-A.',
      autoDelay: 9000,
      onApprove: () => {
        addUnit('ALPHA-2', 'Dispatched · ETA 4 min', 'yellow');
        setStats({ units: 1, unitsLabel: 'en route' });
        S(0, () => {
          setPhase('dispatch');
          addEvent(
            'dispatch',
            '<span class="ok">✓ ALPHA-2 dispatched</span> → 1425 Oak Street · radio open channel 4',
          );
          showToast('info', '📡 ALPHA-2 Dispatched', '1425 Oak St · ETA 4 min');
        });
        S(1500, () => {
          setPhase('enroute');
          addEvent(
            'enroute',
            '<span class="info">ALPHA-2 en route</span> — confirmed departure · ETA 4 min',
          );
          updateUnit('ALPHA-2', 'En Route · ETA 4 min', 'blue');
        });
        triggerBackupProposal();
      },
      onDeny: () => {
        addEvent(
          'assign',
          '<span class="warn">ALPHA-2 dispatch denied</span> — re-running unit selection…',
        );
        S(1500, () => {
          addEvent(
            'assign',
            '<span class="purple">Re-assigned</span>: BRAVO-1 selected as alternative · 3.4 mi · ETA 6 min',
          );
          addUnit('BRAVO-1', 'En Route · ETA 6 min', 'blue');
          setStats({ units: 1, unitsLabel: 'en route' });
        });
        triggerBackupProposal();
      },
    });
  });

  // ── Backup unit proposal (triggered after first dispatch)
  function triggerBackupProposal() {
    S(6000, () => {
      setPhase('assign');
      addEvent(
        'assign',
        '<span class="purple">Backup analysis</span>: BRAVO-3 available · high-risk call — backup recommended',
      );
      proposeAction({
        type: 'REQUEST BACKUP',
        label: 'BRAVO-3 as secondary unit',
        details: {
          Unit: { val: 'BRAVO-3', cls: 'blue' },
          Location: { val: '1425 Oak Street', cls: '' },
          Distance: { val: '3.8 mi', cls: '' },
          ETA: { val: '~7 min', cls: 'yellow' },
          Reason: { val: 'Armed P1 support', cls: '' },
        },
        reason:
          'Armed robbery with multiple suspects. Protocol recommends 2-unit minimum for P1 armed incidents.',
        autoDelay: 10000,
        onApprove: () => {
          addUnit('BRAVO-3', 'En Route · ETA 7 min', 'blue');
          setStats({ units: 2, unitsLabel: 'en route' });
          addEvent(
            'dispatch',
            '<span class="ok">✓ BRAVO-3 dispatched</span> — backup for ALPHA-2 · ETA 7 min',
          );
          showToast('info', '📡 BRAVO-3 Dispatched', 'Backup unit · ETA 7 min');
        },
        onDeny: () => {
          addEvent(
            'assign',
            '<span class="warn">Backup request denied</span> — single unit response confirmed',
          );
        },
      });
    });
  }

  // ── t=17s: Ask for descriptions
  S(17000, () => {
    addTranscript('dispatch', 'Can you describe the suspects to me?');
  });

  // ── t=19s: Caller describes suspects
  S(19000, () => {
    addTranscript(
      'caller',
      'Both male. One is wearing a red hoodie, medium build. The other one is in a black jacket — he\'s the one with the gun.',
    );
    addAiNote('Suspect descriptions logged — BOLO criteria captured');
    addEvent(
      'triage',
      '<span class="info">Suspect descriptions</span>: #1 male red hoodie · #2 male black jacket, armed',
    );
    S(500, () => {
      addSuspect('Male · Red hoodie · Medium build');
      addSuspect('Male · Black jacket · Armed with firearm');
    });
  });

  // ── t=22s: Narrator fills in, dispatcher update
  S(22000, () => {
    addTranscript(
      'dispatch',
      'Units are on their way. Stay on the line and stay out of sight. Do not approach the building.',
    );
  });

  // ── t=23.5s: Narrative starts typing
  S(23500, () => {
    document.getElementById('rpt-status').textContent = 'WRITING';
    typeNarrative(
      `Caller (anonymous, cell 555-0147) reporting active armed robbery at Oak Street Pharmacy, 1425 Oak Street. Two male suspects confirmed inside premises — one armed with a firearm. Approximately 4–5 civilians (staff and customers) present inside.\n\nCaller is observing from external vantage point across the street and is not in immediate danger. Suspects have not exited the building as of initial report.\n\nSuspect #1: Male, red hoodie, medium build.\nSuspect #2: Male, black jacket, armed with firearm.`,
      () => {
        document.getElementById('rpt-status').textContent = 'DRAFTED';
      },
    );
  });

  // ── t=26s: Caller says suspect is coming out
  S(26000, () => {
    addTranscript(
      'caller',
      'Wait — one of them is coming out! The one in the black jacket — he\'s looking around — oh god he\'s running north on Oak Street!',
    );
    addAiNote('Escalation detected: suspect fleeing on foot — northbound Oak Street');
    addEvent(
      'scene',
      '<span class="warn">⚠ Escalation</span>: suspect fleeing northbound Oak Street · situation dynamic',
    );
    showToast('err', '⚠ Escalation — Suspect Fleeing', 'Northbound Oak Street on foot');
  });

  // ── t=27.5s: BOLO proposal
  S(27500, () => {
    proposeAction({
      type: 'ISSUE BOLO',
      label: 'Armed suspect fleeing north on Oak St',
      details: {
        Subject: { val: 'Male, black jacket', cls: 'red' },
        Direction: { val: 'Northbound Oak Street', cls: 'yellow' },
        Armed: { val: 'YES — Firearm', cls: 'red' },
        Status: { val: 'Fleeing on foot', cls: 'yellow' },
      },
      reason:
        'Suspect actively fleeing scene. BOLO enables coordinated area-wide intercept with neighboring units.',
      autoDelay: 8000,
      onApprove: () => {
        addEvent(
          'dispatch',
          '<span class="warn">BOLO issued</span> — armed male, black jacket, northbound Oak Street',
        );
        showToast('warn', '📢 BOLO Issued', 'Armed suspect · northbound Oak St');
      },
      onDeny: () => {
        addEvent(
          'dispatch',
          '<span class="warn">BOLO declined</span> — manual broadcast recommended',
        );
      },
    });
  });

  // ── t=29s: Dispatcher holds caller
  S(29000, () => {
    addTranscript(
      'dispatch',
      'Keep your distance — do not follow. Can you still see the second suspect inside the store?',
    );
  });

  S(31000, () => {
    addTranscript('caller', 'Yes, he\'s still inside with the staff. The other one is gone, he went north.');
  });

  // ── t=33s: ALPHA-2 arrives
  S(33000, () => {
    setPhase('scene');
    updateUnit('ALPHA-2', 'On Scene', 'yellow');
    addEvent(
      'scene',
      '<span class="warn">◉ ALPHA-2 on scene</span> — 1425 Oak Street · establishing perimeter',
    );
    showToast('info', '◉ ALPHA-2 On Scene', '1425 Oak Street · perimeter established');
    setStats({ units: 1, unitsLabel: 'on scene' });
  });

  // ── t=34s: Reassure caller
  S(34000, () => {
    addTranscript(
      'dispatch',
      'Units have arrived. Please stay where you are. Officers are entering the building now.',
    );
    addTranscript('caller', 'Okay — thank you. They\'re going in.');
  });

  // ── t=37s: Scene update
  S(37000, () => {
    addEvent(
      'scene',
      '<span class="info">Scene update</span>: 1 suspect detained inside · hostages unharmed · suspect #2 outstanding',
    );
    updateUnit('ALPHA-2', 'On Scene — 1 detained', 'green');
    showToast('success', '✓ Suspect In Custody', '1 of 2 detained · hostages safe');
  });

  // ── t=40s: BRAVO-3 arrives
  S(40000, () => {
    // Only if backup was added
    if (report.units.find((u) => u.name === 'BRAVO-3')) {
      updateUnit('BRAVO-3', 'On Scene — perimeter', 'yellow');
      setStats({ units: 2, unitsLabel: 'on scene' });
      addEvent(
        'scene',
        '<span class="warn">◉ BRAVO-3 on scene</span> — perimeter secured · suspect #2 search active',
      );
    }
    addTranscript('caller', 'They got him — they got the one inside. The staff look okay.');
    addTranscript(
      'dispatch',
      'Thank you for your help. Officers may need to take your statement shortly. You\'re safe to stay nearby.',
    );
  });

  // ── t=44s: Narrative update with resolution
  S(44000, () => {
    document.getElementById('rpt-status').textContent = 'UPDATING';
    typeNarrative(
      `Caller (anonymous, cell 555-0147) reporting active armed robbery at Oak Street Pharmacy, 1425 Oak Street. Two male suspects confirmed inside premises — one armed with a firearm. Approximately 4–5 civilians (staff and customers) present inside.\n\nSuspect #2 (black jacket) fled scene on foot, northbound Oak Street, prior to unit arrival. BOLO issued.\n\nALPHA-2 arrived on scene at ${nowTs()}. Suspect #1 (red hoodie) detained without incident. All civilians confirmed unharmed. Scene secured.\n\nSuspect #2 remains outstanding. Area search underway.`,
      () => {
        document.getElementById('rpt-status').textContent = 'UPDATED';
      },
    );
  });

  // ── t=48s: Call end
  S(48000, () => {
    setPhase('close');
    stopTimer();
    addTranscript('dispatch', 'You can disconnect now. Thank you for calling. Stay safe.');
    addEvent(
      'close',
      '<span class="ok">✓ Call closed</span> — incident active · units on scene · report filed',
    );
    showToast('success', '✓ Call Complete', 'Incident active — units managing scene');

    const nextBtn = document.getElementById('next-btn');
    nextBtn.style.display = '';
    updateUnit('ALPHA-2', 'On Scene — scene control', 'green');
    document.getElementById('rpt-status').textContent = 'FILED';
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// UI RESET & RESTART
// ═════════════════════════════════════════════════════════════════════════════

function resetUI() {
  // Clear timers
  scenarioTimers.forEach((t) => clearTimeout(t));
  scenarioTimers = [];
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
  recLabel.className = 'rec-live off';
  recLabel.innerHTML = '<span class="rec-dot off" id="rec-dot2"></span> STANDBY';
  document.getElementById('next-btn').style.display = 'none';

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
}

function restartScenario() {
  resetUI();
  setTimeout(runScenario, 300);
}

// ═════════════════════════════════════════════════════════════════════════════
// INITIALIZATION
// ═════════════════════════════════════════════════════════════════════════════

// Boot — standby, waiting for manual start
document.addEventListener('DOMContentLoaded', () => {
  const restartBtn = document.getElementById('restart-btn');
  if (restartBtn) {
    restartBtn.textContent = '▶ Start Demo';
    restartBtn.style.borderColor = 'var(--success)';
    restartBtn.style.color = 'var(--success)';
    restartBtn.style.background = '#0d2a0d';
  }
});
