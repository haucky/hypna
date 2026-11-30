import { RATE, FRAME, Resampler, Framer, Vad, Segmenter, floatToInt16, assembleWavParts } from './audio-core.js';
import { Detector } from './detector.js';
import * as db from './db.js';
import { loadEngine, disposeEngine, synthesize, modelCacheInfo, clearModelCache } from './tts.js';

const $ = (sel, root = document) => root.querySelector(sel);

// ---------------------------------------------------------------------------
// Einstellungen (Standardwerte fürs Einschlafen)
// ---------------------------------------------------------------------------
const SETTINGS_KEY = 'hypna.v3';
const DEFAULT_PROMPTS = [
  'Was ist gerade da?',
  'Was siehst du gerade?',
  'Was geht dir gerade durch den Kopf?',
  'Wo bist du gerade?',
  'Wie fühlt es sich gerade an?',
  'Was war das Letzte, bevor ich gefragt habe?',
].join('\n');

const DEFAULT_SETTINGS = {
  // Einschlaf-Erkennung
  tiltEnabled: true,
  tiltDeg: 50,          // deutliches Kippen, normales Zurechtrücken löst nicht aus
  tiltHoldSec: 1.5,
  calibrationSec: 5,
  minArmedSec: 30,      // nach dem Hinlegen erst mal Ruhe
  delaySec: 45,         // etwas tiefer wegdriften lassen, bevor gefragt wird
  cancelOnRegrip: true,
  // Fragen
  maxPrompts: 4,
  promptAfterMin: 0,    // Stille-Nachfrage aus: beim Einschlafen stört sie eher
  promptOrder: 'sequence',
  chime: true,
  chimeGapSec: 2,
  insertPrompts: true,
  // Aufnahme
  maxSilenceSec: 5,
  sensitivityDb: 12,
  // Allgemein
  autoLock: true,
  volume: 0.8,
  promptTexts: DEFAULT_PROMPTS,
  voice: '',
  temperature: null,    // null = Standard des Modells
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}
let settings = loadSettings();

function outText(key) {
  if (key === 'volume') return `${Math.round(settings.volume * 100)} %`;
  return String(settings[key]);
}

function bindSettings() {
  document.querySelectorAll('[data-setting]').forEach((el) => {
    const key = el.dataset.setting;
    const apply = () => {
      if (el.type === 'checkbox') el.checked = !!settings[key];
      else el.value = settings[key];
      const out = $(`[data-out="${key}"]`);
      if (out) out.textContent = outText(key);
    };
    apply();
    el._apply = apply;
    el.addEventListener('input', () => {
      if (el.type === 'checkbox') settings[key] = el.checked;
      else if (el.type === 'number' || el.type === 'range') {
        const v = parseFloat(el.value);
        if (Number.isFinite(v)) settings[key] = v;
      } else settings[key] = el.value;
      const out = $(`[data-out="${key}"]`);
      if (out) out.textContent = outText(key);
      saveSettings();
      applyLiveSettings();
    });
  });
  $('#btnReset').addEventListener('click', () => {
    const keep = { promptTexts: settings.promptTexts, voice: settings.voice, temperature: settings.temperature };
    settings = { ...DEFAULT_SETTINGS, ...keep };
    saveSettings();
    document.querySelectorAll('[data-setting]').forEach((el) => el._apply && el._apply());
    applyLiveSettings();
  });
}

function applyLiveSettings() {
  if (S.vad) S.vad.sensitivityDb = settings.sensitivityDb;
  if (S.segmenter) S.segmenter.setMaxSilence(settings.maxSilenceSec);
  if (S.gain) S.gain.gain.value = settings.volume;
  detector.setOptions({
    calibrationSec: settings.calibrationSec,
    minArmedSec: settings.minArmedSec,
    tiltDeg: settings.tiltDeg,
    tiltHoldSec: settings.tiltHoldSec,
  });
}

// ---------------------------------------------------------------------------
// Zustand
// ---------------------------------------------------------------------------
const detector = new Detector();
const S = {
  phase: 'idle',           // idle | starting | listening | prompting | saving
  sensor: 'off',           // off | none | calibrating | armed | waiting | waitHand | done
  sensorEndsAt: null,
  session: null,
  startedAt: 0,
  ctx: null,
  gain: null,
  stream: null,
  source: null,
  worklet: null,
  sink: null,
  wakeLock: null,
  resampler: null,
  framer: null,
  vad: null,
  segmenter: null,
  seq: 0,
  spokenSec: 0,
  lastActivity: 0,
  promptsAsked: 0,
  promptIndex: 0,
  promptBuffers: [],       // [{ text, buffer, source }]
  suppressUntil: 0,
  lastDb: -100,
  motionSamples: 0,
  lastMotionAt: 0,
  waitToken: 0,
  regripSince: null,
  sawMotion: false,
  stillSince: null,
  pending: Promise.resolve(),
};
const now = () => performance.now() / 1000;
const running = () => ['listening', 'prompting'].includes(S.phase);
const later = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------
const logEl = $('#log');
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function appendLogLine(ev) {
  const li = document.createElement('li');
  li.innerHTML = `<b>${fmtTime(ev.ts)}</b> `;
  li.append(document.createTextNode(ev.msg));
  logEl.prepend(li);
  while (logEl.children.length > 200) logEl.lastChild.remove();
}
function log(msg) {
  const ev = { ts: Date.now(), session: S.session, msg };
  appendLogLine(ev);
  db.addEvent(ev).catch(() => {});
  console.log('[hypna]', msg);
}
async function loadLog() {
  try { (await db.listEvents()).slice(-200).forEach(appendLogLine); } catch { /* ignore */ }
}
function showWarn(msg) { const el = $('#warn'); el.textContent = msg; el.hidden = false; }
function hideWarn() { $('#warn').hidden = true; }

// ---------------------------------------------------------------------------
// Plattform & Willkommen
// ---------------------------------------------------------------------------
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(navigator.userAgent);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const WELCOME_KEY = 'hypna.welcome.v1';

function showWelcome(on) {
  const el = $('#welcome');
  el.hidden = !on;
  if (!on) return;
  const platform = isStandalone ? 'installed' : isIOS ? 'ios' : isAndroid ? 'android' : 'desktop';
  el.querySelectorAll('[data-platform]').forEach((n) => {
    const p = n.dataset.platform;
    // Plattform-Hinweise im Installationsschritt exakt, sonst nur iOS-spezifisches ausblenden
    if (n.closest('#stepInstall')) n.hidden = p !== platform;
    else n.hidden = p === 'ios' && !isIOS;
  });
  el.scrollTop = 0;
}

function bindWelcome() {
  let seen = false;
  try { seen = !!localStorage.getItem(WELCOME_KEY); } catch { /* ignore */ }
  if (!seen) showWelcome(true);
  $('#btnWelcomeDone').addEventListener('click', () => {
    try { localStorage.setItem(WELCOME_KEY, String(Date.now())); } catch { /* ignore */ }
    showWelcome(false);
  });
  $('#btnHelp').addEventListener('click', () => showWelcome(true));
}

// ---------------------------------------------------------------------------
// Fragen: Texte, mitgelieferte Audios, eigene Vertonung (Pocket TTS)
// ---------------------------------------------------------------------------
const PROMPTS_KEY = 'prompts';
let bundled = new Map(); // Text → Datei

async function loadBundled() {
  try {
    const res = await fetch('./audio/prompts.json');
    const j = await res.json();
    bundled = new Map(j.items.map((it) => [it.text, it.file]));
  } catch { bundled = new Map(); }
}

function promptLines() {
  return settings.promptTexts.split('\n').map((s) => s.trim()).filter(Boolean);
}

async function getPromptSet() {
  try { return (await db.getFile(PROMPTS_KEY)) || null; } catch { return null; }
}

let previewAudio = null;
function playPreview(src) {
  if (previewAudio) {
    previewAudio.pause();
    if (previewAudio._url) URL.revokeObjectURL(previewAudio._url);
    previewAudio = null;
  }
  const isBlob = src instanceof Blob;
  const url = isBlob ? URL.createObjectURL(src) : src;
  previewAudio = new Audio(url);
  if (isBlob) previewAudio._url = url;
  previewAudio.volume = settings.volume;
  previewAudio.play().catch((e) => showWarn(`Abspielen fehlgeschlagen: ${e.message}`));
}

async function renderPromptList() {
  const set = await getPromptSet();
  const list = $('#promptList');
  list.innerHTML = '';
  const own = new Map((set?.items || []).map((it) => [it.text, it]));
  let missing = 0;
  for (const text of promptLines()) {
    const li = document.createElement('li');
    li.innerHTML = '<div class="prompt-item"><span></span><em class="tag"></em></div>';
    $('span', li).textContent = text;
    const it = own.get(text);
    const file = bundled.get(text);
    let play = null;
    if (it) { $('.tag', li).textContent = it.voice || 'eigene'; play = () => playPreview(it.blob); }
    else if (file) { $('.tag', li).textContent = 'Flüsterstimme'; play = () => playPreview(file); }
    else { missing++; $('.tag', li).textContent = 'Sprachausgabe'; $('.tag', li).classList.add('stale'); }
    if (play) {
      const b = document.createElement('button');
      b.textContent = '▶︎';
      b.addEventListener('click', play);
      $('.prompt-item', li).append(b);
    }
    list.append(li);
  }
  $('#ttsStatus').textContent = missing
    ? `${missing} Frage(n) ohne Vertonung – die liest die Sprachausgabe des Handys vor. Unten kannst du sie vertonen.`
    : '';
}

function explainTtsError(msg) {
  const m = msg.toLowerCase();
  if (m.includes('fetch') || m.includes('network') || m.includes('404') || m.includes('403'))
    return 'Das Modell konnte nicht geladen werden. Ist das Handy online?';
  if (m.includes('memory') || m.includes('allocation') || m.includes('out of'))
    return 'Zu wenig Arbeitsspeicher. Schließ andere Apps und Tabs und versuch es noch einmal.';
  return '';
}

async function renderModelInfo() {
  const el = $('#modelInfo');
  const i = await modelCacheInfo();
  const mb = (b) => `${Math.round(b / 1e6)} MB`;
  if (i.bytes > 50e6) {
    el.textContent = `Sprachmodell auf dem Handy gespeichert (${mb(i.bytes)}).`;
    $('#btnModelDel').hidden = false;
  } else {
    el.textContent = 'Sprachmodell noch nicht geladen.';
    $('#btnModelDel').hidden = true;
  }
}

function setProgress(frac, text) {
  $('#ttsProgress').hidden = frac == null;
  if (frac != null) $('#ttsProgressFill').style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
  if (text != null) $('#ttsStatus').textContent = text;
}

function fillVoices(voices, def) {
  const sel = $('#voiceSelect');
  sel.innerHTML = '';
  for (const v of voices) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v === def ? `${v} (Standard)` : v;
    sel.append(o);
  }
  if (!voices.includes(settings.voice)) settings.voice = def || voices[0] || '';
  sel.value = settings.voice;
}

let generating = false;
async function generatePrompts({ onlyFirst = false } = {}) {
  if (generating) return;
  const lines = promptLines();
  if (!lines.length) return;
  generating = true;
  $('#btnGenerate').disabled = true;
  $('#btnTry').disabled = true;
  try {
    setProgress(0, 'Starte Pocket TTS …');
    const engine = await loadEngine((stage, p) => {
      const from = p && p.cached ? ' (vom Handy)' : '';
      if (p && p.total) setProgress(p.loaded / p.total, `Lade Sprachmodell${from} … ${Math.round(p.loaded / 1e6)} / ${Math.round(p.total / 1e6)} MB`);
    });
    fillVoices(engine.voices || [], engine.defaultVoice);
    saveSettings();
    const voice = settings.voice || engine.defaultVoice;
    if (onlyFirst) {
      setProgress(null, 'Erzeuge Probe …');
      const blob = await synthesize(engine, lines[0], voice, { temperature: settings.temperature });
      setProgress(null, 'Probe fertig.');
      playPreview(blob);
      return;
    }
    const old = await getPromptSet();
    const reuse = new Map((old?.items || []).filter((it) => it.voice === voice && it.temperature === settings.temperature).map((it) => [it.text, it]));
    const items = [];
    for (let i = 0; i < lines.length; i++) {
      setProgress(i / lines.length, `Vertone ${i + 1} / ${lines.length}: „${lines[i]}“`);
      const keep = reuse.get(lines[i]);
      if (keep) { items.push(keep); continue; }
      const blob = await synthesize(engine, lines[i], voice, { temperature: settings.temperature });
      items.push({ text: lines[i], voice, temperature: settings.temperature, blob });
    }
    await db.putFile(PROMPTS_KEY, { createdAt: Date.now(), items });
    setProgress(null, '');
    log(`${items.length} Fragen vertont`);
    await renderPromptList();
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    log(`TTS-Fehler: ${msg}`);
    setProgress(null);
    await renderPromptList();
    const st = $('#ttsStatus');
    st.innerHTML = '';
    const b = document.createElement('span');
    b.className = 'error';
    b.textContent = `Fehler: ${msg}`;
    st.append(b, document.createTextNode(' ' + explainTtsError(msg)));
  } finally {
    await disposeEngine();
    generating = false;
    $('#btnGenerate').disabled = false;
    $('#btnTry').disabled = false;
    renderModelInfo();
  }
}

function bindPrompts() {
  const ta = $('#promptTexts');
  ta.value = settings.promptTexts;
  ta.addEventListener('input', () => {
    settings.promptTexts = ta.value;
    saveSettings();
    clearTimeout(ta._t);
    ta._t = setTimeout(renderPromptList, 400);
  });
  $('#btnPromptsReset').addEventListener('click', () => {
    settings.promptTexts = DEFAULT_PROMPTS;
    ta.value = DEFAULT_PROMPTS;
    saveSettings();
    renderPromptList();
  });
  fillVoices(['juergen', 'alba'], 'juergen');
  $('#voiceSelect').addEventListener('change', (e) => { settings.voice = e.target.value; saveSettings(); });
  const tr = $('#tempRange');
  tr.value = settings.temperature ?? 0.7;
  $('#tempOut').textContent = settings.temperature ?? 'Standard';
  tr.addEventListener('input', () => {
    settings.temperature = parseFloat(tr.value);
    $('#tempOut').textContent = settings.temperature;
    saveSettings();
  });
  $('#btnGenerate').addEventListener('click', () => generatePrompts());
  $('#btnTry').addEventListener('click', () => generatePrompts({ onlyFirst: true }));
  $('#btnModelDel').addEventListener('click', async () => {
    if (!confirmDelete()) return;
    await clearModelCache();
    renderModelInfo();
  });
  renderModelInfo();
  renderPromptList();
}

// ---------------------------------------------------------------------------
// Wiedergabe
// ---------------------------------------------------------------------------
function decode(arrayBuffer) {
  return new Promise((res, rej) => {
    const p = S.ctx.decodeAudioData(arrayBuffer, res, rej);
    if (p && p.then) p.then(res, rej);
  });
}

async function loadPromptBuffers() {
  S.promptBuffers = [];
  const set = await getPromptSet();
  const own = new Map((set?.items || []).map((it) => [it.text, it]));
  for (const text of promptLines()) {
    let buffer = null;
    let source = 'Sprachausgabe';
    try {
      if (own.has(text)) {
        buffer = await decode(await own.get(text).blob.arrayBuffer());
        source = 'eigene';
      } else if (bundled.has(text)) {
        buffer = await decode(await (await fetch(bundled.get(text))).arrayBuffer());
        source = 'mitgeliefert';
      }
    } catch { buffer = null; }
    S.promptBuffers.push({ text, buffer, source });
  }
}

function playBuffer(buffer, fadeInSec = 0.5) {
  return new Promise((resolve) => {
    const src = S.ctx.createBufferSource();
    src.buffer = buffer;
    const g = S.ctx.createGain();
    const t0 = S.ctx.currentTime;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(1, t0 + fadeInSec);
    src.connect(g);
    g.connect(S.gain);
    src.onended = () => resolve();
    src.start();
  });
}

function chimeBuffer() {
  const rate = S.ctx.sampleRate;
  const buf = S.ctx.createBuffer(1, Math.round(rate * 3), rate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) {
    const t = i / rate;
    const env = Math.min(1, t / 0.02) * Math.exp(-t * 1.8);
    d[i] = 0.3 * env * (Math.sin(2 * Math.PI * 523.25 * t) + 0.35 * Math.sin(2 * Math.PI * 1046.5 * t) + 0.12 * Math.sin(2 * Math.PI * 1568 * t));
  }
  return buf;
}

function speakFallback(text) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'de-DE';
    u.rate = 0.85;
    u.volume = settings.volume;
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    u.onend = fin;
    u.onerror = fin;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
    setTimeout(fin, 4000 + text.length * 150);
  });
}

function bufferTo16k(buffer) {
  return new Resampler(buffer.sampleRate, RATE).process(buffer.getChannelData(0));
}

// ---------------------------------------------------------------------------
// Aufnahme (Mikrofon → Sprach-Erkennung → Stille raus → IndexedDB)
// ---------------------------------------------------------------------------
function storeChunk(pcmFloat, contiguous, kind = 'speech') {
  const pcm = floatToInt16(pcmFloat);
  if (kind === 'speech') S.spokenSec += pcm.length / RATE;
  const chunk = { session: S.session, seq: S.seq++, kind, contiguous, ts: Date.now(), pcm: pcm.buffer };
  S.pending = S.pending.then(() => db.addChunk(chunk)).catch((e) => log(`Speichern fehlgeschlagen: ${e.message}`));
}

function onFrame(frame) {
  const t = now();
  let speech = S.vad.process(frame);
  S.lastDb = S.vad.db;
  if (S.phase === 'prompting' || t < S.suppressUntil) speech = false;
  if (speech) S.lastActivity = t;
  for (const seg of S.segmenter.push(frame, speech)) storeChunk(seg.pcm, seg.contiguous);
}

function onAudioBlock(e) {
  if (!running()) return;
  S.framer.push(S.resampler.process(e.data), onFrame);
}

// ---------------------------------------------------------------------------
// Einschlaf-Erkennung über den Bewegungssensor
// ---------------------------------------------------------------------------
const SENSOR_TEXT = {
  off: ['', ''],
  none: ['Hört zu', 'Kein Bewegungssensor – es wird nach Stille gefragt.'],
  calibrating: ['Kalibriere', 'Handy locker halten und kurz ruhig bleiben.'],
  armed: ['Wache', 'Lass dich einfach einschlafen.'],
  waiting: ['Eingeschlafen erkannt', 'Gleich kommt eine leise Frage.'],
  waitHand: ['Warte auf dich', 'Nimm das Handy wieder zwischen die Finger und halte es kurz ruhig.'],
  done: ['Alle Fragen gestellt', 'Schlaf gut. Gesprochenes wird weiter aufgenommen.'],
};

function setSensor(state, endsInSec = null) {
  S.sensor = state;
  S.sensorEndsAt = endsInSec != null ? now() + endsInSec : null;
}

function promptsLeft() {
  return settings.maxPrompts === 0 || S.promptsAsked < settings.maxPrompts;
}

function startCalibration() {
  detector.startCalibration(now());
  setSensor('calibrating', settings.calibrationSec);
}

function onMotion(e) {
  const a = e.accelerationIncludingGravity;
  if (!a || a.x == null) return;
  const t = now();
  S.motionSamples++;
  S.lastMotionAt = t;
  const ev = detector.update(t, a.x, a.y, a.z);
  if (ev && ev.type === 'armed' && S.sensor === 'calibrating') {
    setSensor('armed');
    log('Wache über das Einschlafen');
  }
  if (ev && ev.type === 'trigger') onTilt(ev.angle);
  sensorChecks(t);
}

function onTilt(angle) {
  if (S.sensor !== 'armed' || !running()) return;
  if (!promptsLeft()) { setSensor('done'); return; }
  detector.pause();
  S.regripSince = null;
  log(`Handy gekippt (${Math.round(angle)}°) – frage in ${settings.delaySec} s`);
  setSensor('waiting', settings.delaySec);
  const token = ++S.waitToken;
  later(settings.delaySec * 1000).then(async () => {
    if (token !== S.waitToken || S.sensor !== 'waiting' || !running()) return;
    await askPrompt('eingeschlafen');
  });
}

function sensorChecks(t) {
  // In der Wartezeit wieder richtig gegriffen? Dann warst du wohl noch wach.
  if (S.sensor === 'waiting' && settings.cancelOnRegrip) {
    if (detector.angle < settings.tiltDeg / 2) {
      if (S.regripSince == null) S.regripSince = t;
      if (t - S.regripSince >= 3) {
        S.waitToken++;
        S.regripSince = null;
        detector.rearm(t);
        setSensor('armed');
        log('Handy wieder in der Hand – keine Frage');
      }
    } else S.regripSince = null;
  }
  // Nach einer Frage: warten, bis das Handy aufgenommen und ruhig gehalten wird
  if (S.sensor === 'waitHand') {
    if (detector.lastLin > 1.5) { S.sawMotion = true; S.stillSince = null; }
    if (S.sawMotion && detector.activity < 0.35) {
      if (S.stillSince == null) S.stillSince = t;
      if (t - S.stillSince >= 2) {
        S.sawMotion = false;
        S.stillSince = null;
        startCalibration();
      }
    } else if (detector.activity >= 0.35) S.stillSince = null;
  }
}

function afterPrompt() {
  if (!promptsLeft()) { setSensor('done'); detector.pause(); return; }
  if (['armed', 'waiting', 'waitHand', 'calibrating'].includes(S.sensor)) {
    detector.pause();
    S.sawMotion = false;
    S.stillSince = null;
    setSensor('waitHand');
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------
async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    S.wakeLock = await navigator.wakeLock.request('screen');
    S.wakeLock.addEventListener('release', () => { S.wakeLock = null; });
  } catch (e) {
    log(`Bildschirm kann nicht wach gehalten werden: ${e.message}`);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!running()) return;
  if (document.visibilityState === 'visible') {
    if (!S.wakeLock) requestWakeLock();
    if (S.ctx && S.ctx.state !== 'running') S.ctx.resume();
    log('App wieder im Vordergrund');
  } else {
    log('Achtung: App im Hintergrund – Aufnahme pausiert');
  }
});

async function startSession() {
  $('#btnStart').disabled = true;
  hideWarn();
  S.phase = 'starting';
  renderStatus();
  let motionOk = false;
  try {
    // Alles, was einen Tap braucht, zuerst – iOS ist da streng
    const Ctx = window.AudioContext || window.webkitAudioContext;
    S.ctx = new Ctx();
    S.ctx.resume();
    if (settings.tiltEnabled && typeof DeviceMotionEvent !== 'undefined') {
      if (typeof DeviceMotionEvent.requestPermission === 'function') {
        let res = 'denied';
        try { res = await DeviceMotionEvent.requestPermission(); } catch { /* ignore */ }
        // iOS liefert ohne Erlaubnis keine Daten; andere Browser oft trotzdem
        motionOk = res === 'granted' || !isIOS;
        if (res !== 'granted') log(isIOS ? 'Bewegungssensor nicht erlaubt – es wird nach Stille gefragt' : 'Bewegungssensor nicht ausdrücklich erlaubt – versuche es trotzdem');
      } else motionOk = true;
    }
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* ignore */ }
    S.gain = S.ctx.createGain();
    S.gain.gain.value = settings.volume;
    S.gain.connect(S.ctx.destination);
    if ('speechSynthesis' in window) {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    }
    if (!navigator.mediaDevices) throw new Error('Mikrofon wird von diesem Browser nicht unterstützt.');
    S.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    if (!S.ctx.audioWorklet) throw new Error('Dieser Browser ist zu alt (AudioWorklet fehlt).');
    await S.ctx.audioWorklet.addModule('./capture-worklet.js');
    S.source = S.ctx.createMediaStreamSource(S.stream);
    S.worklet = new AudioWorkletNode(S.ctx, 'capture');
    S.sink = S.ctx.createGain();
    S.sink.gain.value = 0;
    S.source.connect(S.worklet);
    S.worklet.connect(S.sink);
    S.sink.connect(S.ctx.destination);
    S.worklet.port.onmessage = onAudioBlock;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await requestWakeLock();
    await loadPromptBuffers();
  } catch (e) {
    const msg = e && e.name === 'NotAllowedError' ? 'Mikrofon wurde nicht erlaubt. Erlaube es in den Einstellungen und versuch es noch einmal.' : (e.message || String(e));
    showWarn(msg);
    log(`Start fehlgeschlagen: ${msg}`);
    await teardown();
    S.phase = 'idle';
    renderStatus();
    $('#btnStart').disabled = false;
    return;
  }

  S.session = new Date().toISOString();
  S.startedAt = now();
  S.lastActivity = now();
  S.seq = 0;
  S.spokenSec = 0;
  S.promptsAsked = 0;
  S.promptIndex = 0;
  S.motionSamples = 0;
  S.resampler = new Resampler(S.ctx.sampleRate, RATE);
  S.framer = new Framer(FRAME);
  S.vad = new Vad({ sensitivityDb: settings.sensitivityDb });
  S.segmenter = new Segmenter({ maxSilenceSec: settings.maxSilenceSec });
  S.suppressUntil = now() + 1;
  S.phase = 'listening';

  applyLiveSettings();
  detector.mode = 'idle';
  detector.base = null;
  detector.g = null;
  detector.lastT = null;
  if (settings.tiltEnabled && motionOk) {
    window.addEventListener('devicemotion', onMotion);
    startCalibration();
    // Kommen nach 4 s keine Sensordaten, ohne Sensor weitermachen
    later(4000).then(() => {
      if (running() && S.motionSamples === 0) {
        window.removeEventListener('devicemotion', onMotion);
        setSensor('none');
        log('Keine Sensordaten – es wird nach 5 min Stille gefragt');
      }
    });
  } else {
    setSensor(settings.tiltEnabled ? 'none' : 'off');
  }

  const counts = S.promptBuffers.reduce((m, p) => ({ ...m, [p.source]: (m[p.source] || 0) + 1 }), {});
  log(`Session gestartet (${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'keine Fragen'})`);
  toggleRunningUI(true);
  if (settings.autoLock) showNight(true);
}

function nextPrompt() {
  const n = S.promptBuffers.length;
  if (!n) return null;
  let i;
  if (settings.promptOrder === 'random') {
    i = Math.floor(Math.random() * n);
    if (n > 1 && i === S.promptIndex) i = (i + 1) % n;
  } else i = S.promptsAsked % n;
  S.promptIndex = i;
  return S.promptBuffers[i];
}

async function askPrompt(reason) {
  if (S.phase !== 'listening') return;
  const p = nextPrompt();
  if (!p) return;
  S.phase = 'prompting';
  S.promptsAsked++;
  log(`Frage ${S.promptsAsked} (${reason}): „${p.text}“`);
  for (const seg of S.segmenter.flush()) storeChunk(seg.pcm, seg.contiguous);
  try {
    if (settings.chime) {
      await playBuffer(chimeBuffer(), 0.01);
      await later(settings.chimeGapSec * 1000);
    }
    if (S.phase !== 'prompting') return;
    if (p.buffer) {
      if (settings.insertPrompts) storeChunk(bufferTo16k(p.buffer), false, 'prompt');
      await playBuffer(p.buffer, 0.8);
    } else await speakFallback(p.text);
  } catch (e) {
    log(`Frage fehlgeschlagen: ${e.message}`);
  }
  if (S.phase !== 'prompting') return;
  S.suppressUntil = now() + 0.4;
  S.lastActivity = now();
  S.phase = 'listening';
  afterPrompt();
}

async function teardown() {
  window.removeEventListener('devicemotion', onMotion);
  try { S.worklet && (S.worklet.port.onmessage = null); } catch { /* ignore */ }
  try { S.source && S.source.disconnect(); } catch { /* ignore */ }
  try { S.worklet && S.worklet.disconnect(); } catch { /* ignore */ }
  if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  if (S.wakeLock) { try { await S.wakeLock.release(); } catch { /* ignore */ } }
  if (S.ctx) { try { await S.ctx.close(); } catch { /* ignore */ } }
  Object.assign(S, { stream: null, source: null, worklet: null, sink: null, wakeLock: null, ctx: null, gain: null });
}

async function stopSession() {
  if (!running()) return;
  S.phase = 'saving';
  S.waitToken++;
  setSensor('off');
  renderStatus();
  for (const seg of S.segmenter.flush()) storeChunk(seg.pcm, seg.contiguous);
  await teardown();
  await S.pending;
  const saved = await finalizeSession(S.session, { prompts: S.promptsAsked });
  log(saved ? `Gespeichert: ${fmtDur(saved.durationSec)} Aufnahme` : 'Session beendet – nichts gesprochen, nichts gespeichert');
  S.phase = 'idle';
  S.session = null;
  toggleRunningUI(false);
  showNight(false);
  $('#btnStart').disabled = false;
  renderStatus();
  renderRecordings();
}

async function finalizeSession(session, meta = {}) {
  const chunks = (await db.listChunks(session)).sort((a, b) => a.seq - b.seq);
  if (!chunks.some((c) => c.kind === 'speech')) {
    await db.deleteChunks(session);
    return null;
  }
  const { parts, seconds } = assembleWavParts(chunks);
  const rec = {
    ts: chunks[0].ts,
    session,
    durationSec: seconds,
    prompts: meta.prompts ?? chunks.filter((c) => c.kind === 'prompt').length,
    recovered: !!meta.recovered,
    mime: 'audio/wav',
    blob: new Blob(parts, { type: 'audio/wav' }),
  };
  await db.addRecording(rec);
  await db.deleteChunks(session);
  return rec;
}

async function recoverSessions() {
  try {
    const sessions = await db.listAllChunkSessions();
    for (const s of sessions) {
      const rec = await finalizeSession(s, { recovered: true });
      if (rec) log(`Unterbrochene Nacht wiederhergestellt (${fmtDur(rec.durationSec)})`);
    }
    if (sessions.length) renderRecordings();
  } catch (e) {
    log(`Wiederherstellung fehlgeschlagen: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Anzeige
// ---------------------------------------------------------------------------
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function toggleRunningUI(on) {
  $('#btnStart').hidden = on;
  $('#btnStop').hidden = !on;
  $('#btnLock').hidden = !on;
  $('#btnAsk').hidden = !on;
}

function renderStatus() {
  const t = now();
  let title = 'Bereit';
  let detail = 'Leg dich hin, tippe auf Start und halte das Handy locker zwischen zwei Fingern.';
  if (S.phase === 'starting') { title = 'Starte …'; detail = 'Bitte Bewegung und Mikrofon erlauben.'; }
  if (S.phase === 'saving') { title = 'Speichere …'; detail = ''; }
  if (S.phase === 'prompting') { title = 'Frage'; detail = 'Antworte einfach laut.'; }
  if (S.phase === 'listening') {
    const speaking = S.vad && S.vad.active && t >= S.suppressUntil;
    const [st, sd] = SENSOR_TEXT[S.sensor] || ['', ''];
    title = st || (speaking ? 'Nimmt auf' : 'Hört zu');
    detail = sd || 'Stille wird nicht gespeichert.';
    if (S.sensorEndsAt) title += ` · ${Math.max(0, Math.ceil(S.sensorEndsAt - t))} s`;
    else if (S.sensor === 'armed') {
      const left = Math.ceil(detector.armedRemaining(t));
      if (left > 0) title += ` · scharf in ${left} s`;
    }
    if (speaking) detail = '🎙 Du sprichst – wird aufgenommen.';
  }
  $('#phase').textContent = title;
  $('#phaseDetail').textContent = detail;
  $('#nightPhase').textContent = title;

  const on = running();
  $('#statElapsed').textContent = on ? fmtDur(t - S.startedAt) : '–';
  $('#statSpoken').textContent = on ? fmtDur(S.spokenSec) : '–';
  $('#statPrompts').textContent = on ? `${S.promptsAsked}${settings.maxPrompts ? `/${settings.maxPrompts}` : ''}` : '–';
  const hasTilt = on && detector.base && !['off', 'none'].includes(S.sensor);
  $('#statAngle').textContent = hasTilt ? `${Math.round(detector.angle)}°` : '–';

  const tf = $('#tiltFill');
  tf.style.width = hasTilt ? `${Math.min(100, (detector.angle / 90) * 100)}%` : '0';
  tf.classList.toggle('over', hasTilt && detector.angle > settings.tiltDeg);
  $('#tiltMark').style.left = `${(settings.tiltDeg / 90) * 100}%`;

  const pos = (d) => Math.max(0, Math.min(100, ((d + 80) / 70) * 100));
  const fill = $('#meterFill');
  fill.style.width = on ? `${pos(S.lastDb)}%` : '0';
  fill.classList.toggle('over', on && S.vad && S.vad.active);
  const fl = on && S.vad && S.vad.floor != null;
  $('#meterFloor').style.left = fl ? `${pos(S.vad.floor)}%` : '0';
  $('#meterThresh').style.left = fl ? `${pos(S.vad.floor + settings.sensitivityDb)}%` : '0';
}

function uiTick() {
  // Stille-Nachfrage: eingestellt, oder automatisch 5 min, wenn kein Sensor da ist
  const after = settings.promptAfterMin || (S.sensor === 'none' ? 5 : 0);
  if (S.phase === 'listening' && after > 0 && promptsLeft() && S.sensor !== 'waiting') {
    if (now() - S.lastActivity >= after * 60) askPrompt('Stille');
  }
  renderStatus();
}

// Sperre: schwarzer Bildschirm, schluckt alle Berührungen; Entsperren per Ziehen
function showNight(on) {
  $('#night').hidden = !on;
  resetKnob();
}
let drag = null;
function resetKnob() {
  const knob = $('#unlockKnob');
  knob.style.transform = 'translate(0, 0)';
  knob.classList.remove('dragging');
  $('#unlockTarget').classList.remove('hit');
  drag = null;
}
function inside(rect, x, y, pad = 0) {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}
function bindNight() {
  const el = $('#night');
  const knob = $('#unlockKnob');
  const target = $('#unlockTarget');
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (drag) return;
    if (!inside(knob.getBoundingClientRect(), e.clientX, e.clientY, 12)) return;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY };
    knob.classList.add('dragging');
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  el.addEventListener('pointermove', (e) => {
    e.preventDefault();
    if (!drag || e.pointerId !== drag.id) return;
    knob.style.transform = `translate(${e.clientX - drag.x0}px, ${e.clientY - drag.y0}px)`;
    target.classList.toggle('hit', inside(target.getBoundingClientRect(), e.clientX, e.clientY));
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const ok = e.type === 'pointerup' && inside(target.getBoundingClientRect(), e.clientX, e.clientY);
    resetKnob();
    if (ok) { showNight(false); log('Entsperrt'); }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  ['touchstart', 'touchmove', 'touchend', 'gesturestart', 'dblclick', 'contextmenu'].forEach((t) =>
    el.addEventListener(t, (e) => e.preventDefault(), { passive: false })
  );
}

// ---------------------------------------------------------------------------
// Aufnahmen-Liste
// ---------------------------------------------------------------------------
let recUrls = [];
function fileStamp(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}
function extFor(mime = '') {
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mp4') || mime.includes('aac')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  return 'webm';
}

async function renderRecordings() {
  const box = $('#recordings');
  recUrls.forEach((u) => URL.revokeObjectURL(u));
  recUrls = [];
  let recs = [];
  try { recs = await db.listRecordings(); } catch {
    box.innerHTML = '<p class="muted">Aufnahmen konnten nicht geladen werden.</p>';
    return;
  }
  if (!recs.length) {
    box.innerHTML = '<p class="muted">Noch keine Aufnahmen. Nach der ersten Nacht findest du sie hier.</p>';
    return;
  }
  box.innerHTML = '';
  recs.sort((a, b) => b.ts - a.ts);
  let lastDay = '';
  for (const r of recs) {
    const day = new Date(r.ts).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
    if (day !== lastDay) {
      const h = document.createElement('div');
      h.className = 'rec-date';
      h.textContent = day;
      box.append(h);
      lastDay = day;
    }
    const url = URL.createObjectURL(r.blob);
    recUrls.push(url);
    const el = document.createElement('div');
    el.className = 'rec';
    const info = [fmtDur(r.durationSec || 0)];
    if (r.prompts != null) info.push(`${r.prompts} Fragen`);
    if (r.recovered) info.push('wiederhergestellt');
    el.innerHTML = `
      <div class="rec-head"><span>${fmtTime(r.ts)}</span><span></span></div>
      <audio controls preload="metadata"></audio>
      <div class="rec-actions"><a download>Herunterladen</a><button class="small">Löschen</button></div>`;
    $('.rec-head span:last-child', el).textContent = info.join(' · ');
    $('audio', el).src = url;
    const a = $('a', el);
    a.href = url;
    a.download = `hypna_${fileStamp(r.ts)}.${extFor(r.mime || r.blob.type)}`;
    $('button', el).addEventListener('click', async () => {
      if (!confirmDelete()) return;
      await db.deleteRecording(r.id);
      renderRecordings();
    });
    box.append(el);
  }
}

let pendingDelete = 0;
function confirmDelete() {
  const t = Date.now();
  if (t - pendingDelete < 2500) { pendingDelete = 0; return true; }
  pendingDelete = t;
  showWarn('Zum Löschen noch einmal tippen.');
  setTimeout(hideWarn, 2500);
  return false;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function init() {
  bindWelcome();
  bindSettings();
  bindNight();
  await loadBundled();
  bindPrompts();
  renderRecordings();
  loadLog();
  recoverSessions();

  $('#btnStart').addEventListener('click', startSession);
  $('#btnStop').addEventListener('click', stopSession);
  $('#btnLock').addEventListener('click', () => { showNight(true); log('Gesperrt'); });
  $('#btnAsk').addEventListener('click', () => askPrompt('Test'));
  $('#btnExportLog').addEventListener('click', async () => {
    const events = await db.listEvents();
    const blob = new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `hypna-log_${fileStamp(Date.now())}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
  $('#btnClearLog').addEventListener('click', async () => {
    await db.clearEvents();
    logEl.innerHTML = '';
  });

  setInterval(uiTick, 250);
  renderStatus();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  if (!window.isSecureContext) showWarn('Mikrofon und Sensor brauchen HTTPS. Auf GitHub Pages passt das automatisch.');
}

init();
