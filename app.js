/* Drum Coach app: recording, review (stats, tempo, tab, playback), history, setup. */
{
'use strict';
const DA = window.DrumAnalysis;
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DRUM = Object.fromEntries(DA.DRUMS.map(d => [d.id, d]));
const TOLS = { tight: { good: 5, ok: 15 }, normal: { good: 10, ok: 25 }, relaxed: { good: 20, ok: 40 } };
const fmtT = s => { s = Math.max(0, s); const m = Math.floor(s / 60), r = Math.floor(s % 60); return m + ':' + String(r).padStart(2, '0'); };
const round = (v, d = 0) => { const p = 10 ** d; return Math.round(v * p) / p; };

/* ---------- settings ---------- */
const SKEY = 'drumcoach.settings.v1';
const S = { clickOn: false, clickBpm: 100, countIn: true, bpb: 4, tol: 'normal', templates: {}, latencyMs: null, clickTemplate: null, hpLatencyMs: null, tabMode: 'notes', bpl: 0, sens: 'normal', levels: {} };
try { Object.assign(S, JSON.parse(localStorage.getItem(SKEY) || '{}')); } catch (e) { /* private mode */ }
function saveS() { try { localStorage.setItem(SKEY, JSON.stringify(S)); } catch (e) { /* ignore */ } }
const templates = () => Object.assign({}, DA.DEFAULT_TEMPLATES, S.templates);
const tol = () => TOLS[S.tol] || TOLS.normal;
const cls = off => { const a = Math.abs(off), t = tol(); return a <= t.good ? 'good' : a <= t.ok ? 'ok' : 'off'; };

/* ---------- small UI helpers ---------- */
function toast(msg, ms) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => { t.hidden = true; }, ms || 3600); }
function busy(msg) { if (msg) { $('#busyMsg').textContent = msg; $('#busy').hidden = false; } else $('#busy').hidden = true; }
const tick = () => new Promise(r => setTimeout(r, 30));
function segSet(el, v) { el.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === String(v))); }

/* ---------- storage (IndexedDB, on this device) ---------- */
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('drumcoach', 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('takes', { keyPath: 'id' }); d.createObjectStore('audio', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode); const req = fn(t.objectStore(store));
    t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const put = (s, o) => idb(s, 'readwrite', st => st.put(o));
const get = (s, id) => idb(s, 'readonly', st => st.get(id));
const all = s => idb(s, 'readonly', st => st.getAll());
const del = (s, id) => idb(s, 'readwrite', st => st.delete(id));
function toInt16(f) { const o = new Int16Array(f.length); for (let i = 0; i < f.length; i++) { const v = Math.max(-1, Math.min(1, f[i])); o[i] = v < 0 ? v * 32768 : v * 32767; } return o; }
function fromInt16(a) { const o = new Float32Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] / 32768; return o; }

/* ---------- analysis worker ---------- */
let worker = null, wid = 0;
const pend = new Map();
function mainThreadDetect(pcm, sr) { return tick().then(() => DA.detect(pcm, sr)); }
function detectAsync(pcm, sr) {
  if (worker === null) {
    try {
      worker = new Worker('analysis.js');
      worker.onmessage = e => { const p = pend.get(e.data.id); if (!p) return; pend.delete(e.data.id); if (e.data.error) p.rej(new Error(e.data.error)); else p.res(e.data.det); };
      worker.onerror = () => { worker = false; pend.forEach(p => p.fallback()); pend.clear(); };
    } catch (e) { worker = false; }
  }
  if (!worker) return mainThreadDetect(pcm, sr);
  return new Promise((res, rej) => {
    const id = ++wid;
    pend.set(id, { res, rej, fallback: () => mainThreadDetect(pcm, sr).then(res, rej) });
    worker.postMessage({ id, pcm, sr });
  });
}

/* ---------- audio ---------- */
let ctx = null;
async function ensureCtx() {
  if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; ctx = new AC({ latencyHint: 'interactive' }); }
  if (ctx.state !== 'running') await ctx.resume();
  return ctx;
}
const outLat = () => (ctx && (ctx.outputLatency || ctx.baseLatency)) || 0;
async function openMic() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch (e) { /* older Safari */ }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('nomic');
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
}
function micError(e) {
  if (e && e.message === 'nomic') return 'This page can’t reach the microphone. Open it over https in Safari.';
  if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'Microphone access was blocked. Allow it in Settings › Safari › Microphone, then try again.';
  return 'Couldn’t start the microphone: ' + (e && e.message || e);
}
function makeRecorder(stream, onBuf) {
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const sink = ctx.createGain(); sink.gain.value = 0;
  const chunks = []; let total = 0, startEst = Infinity;
  proc.onaudioprocess = e => {
    const c = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(c); total += c.length;
    const est = ctx.currentTime - total / ctx.sampleRate; // earliest-possible start; callback delays only push it later
    if (est < startEst) startEst = est;
    if (onBuf) onBuf(c);
  };
  src.connect(proc); proc.connect(sink); sink.connect(ctx.destination);
  return {
    get startCtx() { return startEst; },
    get seconds() { return total / ctx.sampleRate; },
    stop() {
      proc.onaudioprocess = null;
      try { src.disconnect(); proc.disconnect(); sink.disconnect(); } catch (e) { /* already */ }
      stream.getTracks().forEach(t => t.stop());
      const out = new Float32Array(total); let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.length; }
      return out;
    },
  };
}
function clickAt(t, accent) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = accent ? 2000 : 1400;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(accent ? 0.9 : 0.55, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
  o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.05);
  return o;
}
// generic look-ahead scheduler: timeOf(n) -> [ctxTime, accent] or null when finished
function scheduler(timeOf) {
  let n = 0, done = false; const live = [];
  const run = () => {
    while (!done) {
      const it = timeOf(n);
      if (!it) { done = true; break; }
      if (it[0] > ctx.currentTime + 0.2) break;
      if (it[0] > ctx.currentTime - 0.01) live.push(clickAt(it[0], it[1]));
      n++;
    }
    if (live.length > 48) live.splice(0, live.length - 48);
  };
  run(); const h = setInterval(run, 25);
  return { stop() { clearInterval(h); live.forEach(o => { try { o.stop(); } catch (e) { /* ended */ } }); } };
}

/* ---------- navigation ---------- */
let view = 'rec';
function show(v) {
  view = v;
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $$('.view').forEach(s => s.classList.toggle('on', s.id === 'v-' + v));
  closePop();
  if (v === 'review') renderReview();
  if (v === 'history') renderHistory();
  if (v === 'setup') renderSetup();
  if (v === 'rec') renderRecOpts();
  window.scrollTo(0, 0);
}
$$('.tabs button').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
document.addEventListener('click', e => { const a = e.target.closest('[data-goto]'); if (a) { e.preventDefault(); show(a.dataset.goto); } });

/* ---------- record ---------- */
let rec = null, recState = 'idle', recTimer = 0, lvlAvg = 0;
function renderRecOpts() {
  $('#clickOn').checked = S.clickOn; $('#clickBpm').value = S.clickBpm; $('#countIn').checked = S.countIn;
  segSet($('#bpbSeg'), S.bpb);
  $('#bpmStep').style.opacity = S.clickOn ? 1 : 0.45;
  $('#clickHint').hidden = !S.clickOn;
  $('#calHint').hidden = !(S.clickOn && S.hpLatencyMs == null);
}
$('#clickOn').addEventListener('change', e => { S.clickOn = e.target.checked; saveS(); renderRecOpts(); });
$('#countIn').addEventListener('change', e => { S.countIn = e.target.checked; saveS(); });
$('#clickBpm').addEventListener('change', e => { S.clickBpm = Math.max(30, Math.min(300, Math.round(+e.target.value || 100))); saveS(); renderRecOpts(); });
$('#bpmStep').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.clickBpm = Math.max(30, Math.min(300, S.clickBpm + (+b.dataset.d))); saveS(); renderRecOpts(); });
$('#bpbSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.bpb = +b.dataset.v; saveS(); renderRecOpts(); });

function onLiveBuf(c) {
  let sq = 0, pk = 0;
  for (let i = 0; i < c.length; i++) { const v = c[i]; sq += v * v; const a = v < 0 ? -v : v; if (a > pk) pk = a; }
  const rms = Math.sqrt(sq / c.length);
  const db = 20 * Math.log10(rms + 1e-9);
  const lvl = Math.max(0, Math.min(1, (db + 60) / 60));
  $('#lvlRing').style.strokeDashoffset = String(578 * (1 - lvl));
  $('#lvlRing').style.stroke = pk > 0.98 ? 'var(--off)' : '';
  if (rms > lvlAvg * 2.2 && rms > 0.01) { const d = $('#recBtn'); d.classList.add('flash'); setTimeout(() => d.classList.remove('flash'), 90); }
  lvlAvg = lvlAvg * 0.8 + rms * 0.2;
  if (pk > 0.98) $('#recHits').textContent = 'Very loud: move the iPad back a little';
}

async function toggleRec() {
  if (recState === 'recording') return stopRec();
  if (recState !== 'idle') return;
  recState = 'starting';
  stopPlay();
  try {
    await ensureCtx();
    const stream = await openMic();
    rec = makeRecorder(stream, onLiveBuf);
    rec.click = null;
    if (S.clickOn) {
      const P = 60 / S.clickBpm, t0 = ctx.currentTime + 0.6, bpb = S.bpb;
      rec.click = { startCtx: t0, bpm: S.clickBpm, countIn: S.countIn ? bpb : 0 };
      rec.metro = scheduler(n => [t0 + n * P, n % bpb === 0]);
    }
    recState = 'recording';
    rec.began = performance.now();
    $('#recBtn').classList.add('recording');
    $('#recBtn').setAttribute('aria-label', 'Stop recording');
    $('#recHits').textContent = S.clickOn && S.countIn ? 'Count-in…' : 'Recording, tap to stop';
    $('#recMsg').textContent = 'Play whenever you’re ready. Tap the drum head again to stop.';
    recTimer = setInterval(() => {
      const s = (performance.now() - rec.began) / 1000;
      $('#recTime').textContent = fmtT(s);
      if (S.clickOn && S.countIn && rec.click && ctx.currentTime > rec.click.startCtx + rec.click.countIn * 60 / rec.click.bpm && $('#recHits').textContent === 'Count-in…') $('#recHits').textContent = 'Recording, tap to stop';
      if (s > 15 * 60) stopRec();
    }, 200);
  } catch (e) {
    recState = 'idle';
    toast(micError(e), 6000);
  }
}
async function stopRec() {
  if (recState !== 'recording') return;
  recState = 'idle';
  clearInterval(recTimer);
  if (rec.metro) rec.metro.stop();
  const startCtx = rec.startCtx;
  const pcm = rec.stop(), sr = ctx.sampleRate;
  $('#recBtn').classList.remove('recording');
  $('#recBtn').setAttribute('aria-label', 'Start recording');
  $('#recTime').textContent = 'Tap to record'; $('#recHits').textContent = '';
  $('#lvlRing').style.strokeDashoffset = '578';
  $('#recMsg').textContent = 'Put the iPad on its stand near the kit, tap the drum head, and play.';
  if (pcm.length < sr * 2) { toast('That was too short to analyse. Record at least a few bars.'); return; }
  const click = rec.click ? { bpm: rec.click.bpm, countIn: rec.click.countIn, rel: rec.click.startCtx - startCtx } : null;
  rec = null;
  busy('Finding your hits…');
  try {
    const det = await detectAsync(pcm, sr);
    const d = new Date();
    const take = {
      id: 'T' + d.getTime(), date: d.getTime(), dur: pcm.length / sr, sr, click,
      name: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
      settings: { grid: '16t', ref: 'follow', tempoScale: 1, barShift: 0, bpb: S.bpb, clickMode: S.hpLatencyMs != null ? 'cal' : 'auto', latencyMs: S.hpLatencyMs != null ? S.hpLatencyMs : 0 },
      overrides: {},
    };
    setCur({ take, pcm, det, saved: false });
    try { await put('audio', { id: take.id, pcm: toInt16(pcm), sr, det }); cur.saved = true; await saveTake(); }
    catch (e) { toast('Couldn’t save this take on the iPad (storage may be full). You can still review it now.', 6000); }
    show('review');
  } catch (e) {
    toast('Analysis failed: ' + (e && e.message || e), 6000);
  } finally { busy(); }
}
$('#recBtn').addEventListener('click', toggleRec);

/* ---------- current take ---------- */
let cur = null;
function setCur(c) {
  stopPlay();
  if (cur && cur.wavUrl) URL.revokeObjectURL(cur.wavUrl);
  cur = c; cur.buf = null; cur.wavUrl = null; P.pos = 0;
  analyzeCur();
}
function analyzeCur() {
  const { take } = cur, st = take.settings;
  cur.res = DA.analyze(cur.det, {
    levels: take.demoTemplates ? take.demoLevels : S.levels, templates: take.demoTemplates || templates(), clickTemplate: S.clickTemplate, overrides: take.overrides,
    sens: S.sens, grid: st.grid, ref: st.ref, tempoScale: st.tempoScale, bpb: st.bpb, barShift: st.barShift, tol: tol(),
    click: take.click ? { bpm: take.click.bpm, countIn: take.click.countIn, auto: st.clickMode !== 'cal', start: take.click.rel + (st.clickMode === 'cal' ? st.latencyMs / 1000 : 0) } : null,
  });
  if (!cur.res.error) {
    const s = cur.res.stats;
    take.summary = { bpm: s.bpmAvg, pctGood: s.pctGood, meanAbs: s.meanAbs, n: s.n };
  }
}
let saveH = 0;
function saveTake(soon) {
  if (!cur || !cur.saved) return Promise.resolve();
  const t = cur.take;
  const rec = { id: t.id, name: t.name, date: t.date, dur: t.dur, sr: t.sr, click: t.click, settings: t.settings, overrides: t.overrides, summary: t.summary };
  clearTimeout(saveH);
  if (soon) { saveH = setTimeout(() => put('takes', rec).catch(() => {}), 400); return Promise.resolve(); }
  return put('takes', rec);
}
function reanalyze() { analyzeCur(); renderReview(); saveTake(true); }

/* ---------- review ---------- */
function renderReview() {
  const has = !!cur;
  $('#revEmpty').hidden = has; $('#revBody').hidden = !has;
  if (!has) return;
  const { take, res } = cur, st = take.settings;
  $('#takeName').value = take.name;
  $('#takeName').readOnly = take.id === 'demo';
  $('#takeMeta').textContent = (take.id === 'demo' ? 'Synthetic drums, for trying the app · ' : new Date(take.date).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' · ') + fmtT(take.dur) + (take.click ? ' · with click at ' + take.click.bpm + ' BPM' : '');
  $('#plDur').textContent = fmtT(take.dur);
  segSet($('#gridSeg'), st.grid); segSet($('#refSeg'), st.ref); segSet($('#rateSeg'), P.rate);
  $('#refCtrl').hidden = !!take.click; $('#tempoCtrl').hidden = !!take.click; $('#latCtrl').hidden = !take.click;
  const autoLat = st.clickMode !== 'cal';
  segSet($('#latSeg'), autoLat ? 'auto' : 'cal');
  $('#latVal').textContent = (autoLat ? (res.click && res.click.lagMs != null ? round(res.click.lagMs) : 0) : round(st.latencyMs)) + ' ms';
  $('#latMinus').disabled = autoLat; $('#latPlus').disabled = autoLat;
  $('#lgGood').textContent = tol().good; $('#lgOk').textContent = tol().ok;
  $('#exportWav').hidden = take.id === 'demo'; $('#delTake').hidden = take.id === 'demo' || !cur.saved;
  if (res.error) {
    $('#stats').innerHTML = '<div class="stat" style="grid-column:1/-1"><div class="lbl">Couldn’t read the timing</div><div class="sub">' + esc(res.error) + '</div></div>';
    $('#tempoFig').innerHTML = ''; clearTab();
    return;
  }
  renderStats(); drawTempo(); renderTab(); updatePlayhead(P.pos || 0);
}

function renderStats() {
  const { res, take } = cur, s = res.stats, t = tol();
  const pct = Math.round(s.pctGood * 100);
  const tone = pct >= 70 ? 'good' : pct >= 45 ? 'ok' : 'off';
  const drift = Math.abs(s.drift) >= 1 ? (s.drift > 0 ? ' · sped up ' : ' · slowed ') + Math.abs(round(s.drift)) : '';
  let tendTitle, tendBig, tendSub;
  const drums = s.drumStats.filter(d => d.n >= 3);
  if (take.click) {
    const m = s.meanSigned;
    tendTitle = 'Against the click';
    if (res.click && res.click.auto) {
      tendBig = 'Lined up';
      tendSub = 'the click was lined up with your playing (' + round(res.click.lagMs) + ' ms of headphone/iPad delay). Calibrate in Setup to see rushing or dragging.';
    } else {
      tendBig = Math.abs(m) < 2 ? 'Centred' : m < 0 ? 'Rushing' : 'Dragging';
      tendSub = Math.abs(m) < 2 ? 'on average within 2 ms of the click' : 'on average ' + Math.abs(round(m, 1)) + ' ms ' + (m < 0 ? 'ahead of' : 'behind') + ' the click';
    }
  } else {
    tendTitle = 'Drum balance';
    const spread = drums.length > 1 ? Math.max(...drums.map(d => d.mean)) - Math.min(...drums.map(d => d.mean)) : 0;
    tendBig = spread < 3 ? 'Together' : round(spread) + '<small>ms apart</small>';
    tendSub = 'which drums sit ahead (−) or behind (+) the beat';
  }
  const drumRow = drums.map(d => '<span>' + esc(DRUM[d.id] ? DRUM[d.id].name : d.id) + ' <b>' + (d.mean > 0 ? '+' : '') + round(d.mean, 1) + '</b></span>').join('');
  $('#stats').innerHTML =
    '<div class="stat"><div class="lbl">Tempo</div><div class="big">' + round(s.bpmAvg) + '<small>BPM</small></div><div class="sub">' +
      (take.click ? 'click ' + take.click.bpm + ' · you ' + round(s.bpmMin) + '–' + round(s.bpmMax) : 'ranged ' + round(s.bpmMin) + '–' + round(s.bpmMax) + drift) + '</div></div>' +
    '<div class="stat tone-' + tone + '"><div class="lbl">On time</div><div class="big">' + pct + '<small>%</small></div><div class="sub">of ' + s.n + ' hits within ' + t.good + ' ms · ' + Math.round(s.pctOk * 100) + '% within ' + t.ok + '</div></div>' +
    '<div class="stat"><div class="lbl">Average miss</div><div class="big">±' + round(s.meanAbs, 1) + '<small>ms</small></div><div class="sub">median ' + round(s.medianAbs, 1) + ' ms from the grid</div></div>' +
    '<div class="stat"><div class="lbl">' + tendTitle + '</div><div class="big word">' + tendBig + '</div><div class="sub">' + tendSub + '</div><div class="drumrow">' + drumRow + '</div></div>';
  $('#tempoNote').textContent = take.click ? 'dashed line = the click' : take.settings.ref === 'strict' ? 'judged against one steady tempo (dashed)' : 'judged against your own tempo, smoothed over about 2 bars';
}

function drawTempo() {
  const fig = $('#tempoFig'), { res, take } = cur;
  const W = fig.clientWidth || 600, H = fig.clientHeight || 150;
  const pts = res.tempo; if (!pts.length) { fig.innerHTML = ''; return; }
  const ml = 40, mr = 12, mt = 10, mb = 22;
  const vals = pts.map(p => p.bpm).concat(take.click ? [take.click.bpm] : [res.stats.bpmAvg]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const mid = (lo + hi) / 2; if (hi - lo < 8) { lo = mid - 4; hi = mid + 4; }
  lo = Math.floor(lo - 1); hi = Math.ceil(hi + 1);
  const x = t => ml + (t / take.dur) * (W - ml - mr), y = v => mt + (1 - (v - lo) / (hi - lo)) * (H - mt - mb);
  const step = (hi - lo) > 30 ? 10 : (hi - lo) > 12 ? 5 : 2;
  let g = '';
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) g += '<line x1="' + ml + '" x2="' + (W - mr) + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="var(--line)"/><text x="' + (ml - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + v + '</text>';
  const tstep = take.dur > 240 ? 60 : take.dur > 90 ? 30 : take.dur > 30 ? 10 : 5;
  for (let t = 0; t <= take.dur; t += tstep) g += '<text x="' + x(t) + '" y="' + (H - 5) + '" text-anchor="middle">' + fmtT(t) + '</text>';
  const refV = take.click ? take.click.bpm : res.stats.bpmAvg;
  g += '<line x1="' + ml + '" x2="' + (W - mr) + '" y1="' + y(refV) + '" y2="' + y(refV) + '" stroke="var(--mute)" stroke-dasharray="5 4"/>';
  const d = pts.map((p, i) => (i ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + y(p.bpm).toFixed(1)).join('');
  g += '<path d="' + d + '" fill="none" stroke="var(--acc)" stroke-width="2.5" stroke-linejoin="round"/>';
  g += '<line id="tempoHead" x1="0" x2="0" y1="' + mt + '" y2="' + (H - mb) + '" stroke="var(--ink)" stroke-width="1.5" opacity=".6"/>';
  fig.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '">' + g + '</svg>';
  fig.onclick = e => { const r = fig.getBoundingClientRect(); const t = ((e.clientX - r.left) - ml) / (r.width - ml - mr) * take.dur; seek(Math.max(0, Math.min(take.dur, t))); };
  cur.tempoX = x;
}

/* ---------- the tab ---------- */
const ROW_H = 24, TOP = 20, LANE_H = 46, LABEL_W = 36;
function clearTab() { $$('#tab svg.sys, #tab .sysn').forEach(s => s.remove()); $('#playhead').hidden = true; cur && (cur.lay = null); }
function subName(q, beatInBar) {
  if (Math.abs(q) < 1e-6) return 'beat ' + beatInBar;
  const n = { 0.25: 'e', 0.5: '&', 0.75: 'a' }[round(q, 2)] || (Math.abs(q - 1 / 3) < 0.01 ? 'trip' : Math.abs(q - 2 / 3) < 0.01 ? 'let' : '');
  return 'the “' + n + '” of beat ' + beatInBar;
}
function autoBpl(W) { return Math.max(1, Math.min(4, Math.floor(W / 480))); }
function renderTab() {
  const notes = S.tabMode === 'notes' && window.Vex && window.DrumNotation;
  $('#tab').classList.toggle('notes', !!notes);
  segSet($('#modeSeg'), notes ? 'notes' : 'grid');
  $('#zoomCtl').hidden = !notes; $('#tailNote').hidden = !!notes;
  if (notes) return renderNotes();
  renderGrid();
}
// colours as real values (VexFlow writes them into SVG attributes, where CSS variables don't work)
function resolvedColors() {
  const probe = document.createElement('span'); document.body.appendChild(probe);
  const out = {};
  ['good', 'ok', 'off'].forEach(k => { probe.style.color = 'var(--' + k + ')'; out[k] = getComputedStyle(probe).color; });
  document.body.removeChild(probe);
  return out;
}
function renderNotes() {
  clearTab();
  const { res } = cur, tab = $('#tab');
  const W = tab.clientWidth || 700;
  const bpl = S.bpl || autoBpl(W);
  $('#zoomVal').textContent = bpl + (bpl === 1 ? ' bar' : ' bars');
  try {
    cur.lay = DrumNotation.render(tab, res, { width: W, bpl, colors: resolvedColors(), tol: tol(), cls, strip: true, xToT: x => DA.xToT(res.ref, x) });
  } catch (e) {
    console.error(e); S.tabMode = 'grid'; toast('Couldn’t draw the notation, showing the grid instead.'); return renderTab();
  }
  cur.noteEls = {};
  cur.lay.systems.forEach(sys => sys.notes.forEach(n => n.hits.forEach(h => { if (n.el) (cur.noteEls[h] = cur.noteEls[h] || []).push(n.el); })));
  cur.nowSet = new Set(); cur.lastSys = -1;
}
function renderGrid() {
  clearTab();
  const { res } = cur, tab = $('#tab'), t = tol();
  const W = tab.clientWidth || 700, bpb = res.bpb;
  const bpl = Math.max(1, Math.min(8, Math.floor((W - LABEL_W - 6) / (66 * bpb))));
  const beatW = (W - LABEL_W - 6) / (bpl * bpb);
  const used = new Set(); res.hits.forEach(h => h.labels.forEach(l => used.add(l)));
  const rows = DA.DRUMS.map(d => d.id).filter(id => used.has(id) || id === 'HH' || id === 'SN' || id === 'BD');
  const rowY = {}; rows.forEach((id, r) => { rowY[id] = TOP + r * ROW_H + ROW_H / 2; });
  const rowsBottom = TOP + rows.length * ROW_H;
  const laneTop = rowsBottom + 8, laneMid = laneTop + LANE_H / 2, H = laneTop + LANE_H + 4;
  const trip = new Set(res.trip);
  const per = bpl * bpb, nSys = Math.max(1, Math.ceil((res.B - res.A) / per));
  const subs = res.grid === '4' ? 1 : res.grid === '8' ? 2 : 4;
  const maxTail = beatW / subs * 0.42;
  const systems = [];
  const bySys = Array.from({ length: nSys }, () => []);
  res.hits.forEach((h, idx) => { const s = Math.floor((h.k - res.A) / per); if (s >= 0 && s < nSys) bySys[s].push(idx); });
  const frag = document.createDocumentFragment();
  for (let s = 0; s < nSys; s++) {
    const kS = res.A + s * per, kE = Math.min(res.B, kS + per);
    const xEnd = LABEL_W + (kE - kS) * beatW;
    let g = '';
    rows.forEach(id => { g += '<line class="rowline" x1="' + LABEL_W + '" x2="' + xEnd + '" y1="' + rowY[id] + '" y2="' + rowY[id] + '"/><text class="lbl" x="2" y="' + (rowY[id] + 4) + '">' + DRUM[id].short + '</text>'; });
    // timing lane
    const sc = (LANE_H / 2 - 4) / 50;
    g += '<rect class="lane" x="' + LABEL_W + '" width="' + (xEnd - LABEL_W) + '" y="' + (laneMid - t.good * sc) + '" height="' + (2 * t.good * sc) + '"/>';
    g += '<line class="zero" x1="' + LABEL_W + '" x2="' + xEnd + '" y1="' + laneMid + '" y2="' + laneMid + '"/>';
    g += '<text class="lanelbl" x="2" y="' + (laneTop + 10) + '">late</text><text class="lanelbl" x="2" y="' + (laneTop + LANE_H - 2) + '">early</text>';
    for (let k = kS; k <= kE; k++) {
      const x = LABEL_W + (k - kS) * beatW;
      const isBar = (k - res.O) % bpb === 0;
      if (isBar) {
        g += '<line class="barline" x1="' + x + '" x2="' + x + '" y1="' + (TOP + 2) + '" y2="' + (rowsBottom - 2) + '"/>';
        if (k < kE) g += '<text class="barno" x="' + (x + 4) + '" y="' + (TOP - 6) + '">' + (Math.floor((k - res.O) / bpb) + 1) + '</text>';
      } else if (k < kE) g += '<line class="beatline" x1="' + x + '" x2="' + x + '" y1="' + (TOP + 4) + '" y2="' + (rowsBottom - 4) + '"/>';
      if (k === kE) continue;
      const n = trip.has(k) ? 3 : subs;
      for (let j = 1; j < n; j++) { const xs = x + beatW * j / n; g += '<line class="subline" x1="' + xs + '" x2="' + xs + '" y1="' + (TOP + 6) + '" y2="' + (rowsBottom - 6) + '"/>'; }
      if (trip.has(k)) g += '<text class="trip" x="' + (x + beatW / 2) + '" y="' + (TOP - 6) + '" text-anchor="middle">3</text>';
    }
    // notes + lane dots
    bySys[s].forEach(idx => {
      const h = res.hits[idx], x = LABEL_W + (h.xg - kS) * beatW, c = cls(h.off);
      const a = Math.abs(h.off), tail = a < t.good / 2 ? 0 : Math.sign(h.off) * Math.min(maxTail, maxTail * 0.35 + (a / t.ok) * maxTail * 0.4);
      h.labels.forEach(id => {
        if (rowY[id] == null) return;
        const y = rowY[id], sz = 3.2 + 3.2 * h.vel;
        const glyph = DRUM[id].cym
          ? '<path class="cx glyph" d="M' + (x - sz) + ' ' + (y - sz) + 'L' + (x + sz) + ' ' + (y + sz) + 'M' + (x + sz) + ' ' + (y - sz) + 'L' + (x - sz) + ' ' + (y + sz) + '"/>'
          : '<circle class="dot glyph" cx="' + x + '" cy="' + y + '" r="' + (sz + 0.5) + '"/>';
        g += '<g class="note ' + c + '" data-h="' + idx + '"><rect class="hitarea" x="' + (x - 13) + '" y="' + (y - 12) + '" width="26" height="24"/>' +
          (tail ? '<line class="tail" x1="' + x + '" x2="' + (x + tail) + '" y1="' + y + '" y2="' + y + '"/>' : '') + glyph + '</g>';
      });
      const ly = laneMid - Math.max(-50, Math.min(50, h.off)) * sc;
      g += '<circle class="ldot ' + c + '" cx="' + x + '" cy="' + ly + '" r="3"/>';
    });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'sys'); svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('height', H);
    svg.dataset.s = s; svg.innerHTML = g;
    frag.appendChild(svg);
    systems.push({ el: svg, kS, kE });
  }
  tab.appendChild(frag);
  cur.lay = { W, bpl, per, beatW, systems, H, rowsBottom, laneBottom: laneTop + LANE_H };
  cur.noteEls = {};
  $$('#tab .note').forEach(el => { (cur.noteEls[el.dataset.h] = cur.noteEls[el.dataset.h] || []).push(el); });
  cur.nowSet = new Set(); cur.lastSys = -1;
}

$('#tab').addEventListener('click', e => {
  if (!cur || !cur.lay) return;
  const note = e.target.closest('.note, .nhit');
  if (note) { openPop(+note.dataset.h, note); return; }
  if (cur.lay.kind === 'notes') {
    const div = e.target.closest('.sysn'); if (!div) return;
    const sys = cur.lay.systems.find(q => q.el === div), r = sys.svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * (sys.W / r.width);
    seek(Math.max(0, Math.min(cur.take.dur, cur.lay.unlerp(sys.anchors, px))));
    return;
  }
  const svg = e.target.closest('svg.sys'); if (!svg) return;
  const sys = cur.lay.systems[+svg.dataset.s], r = svg.getBoundingClientRect();
  const px = (e.clientX - r.left) * (cur.lay.W / r.width);
  if (px < LABEL_W) return;
  const xk = sys.kS + (px - LABEL_W) / cur.lay.beatW;
  seek(Math.max(0, Math.min(cur.take.dur, DA.xToT(cur.res.ref, xk))));
});

/* ---------- note popover: details + correct the drum ---------- */
let popH = -1;
function closePop() { $('#pop').hidden = true; $$('#tab .note.sel').forEach(n => n.classList.remove('sel')); popH = -1; }
function openPop(idx, el) {
  const { res, take } = cur, h = res.hits[idx];
  popH = idx;
  $$('#tab .note.sel').forEach(n => n.classList.remove('sel'));
  (cur.noteEls[idx] || []).forEach(n => n.classList.add('sel'));
  const bar = Math.floor((h.k - res.O) / res.bpb) + 1, beat = ((h.k - res.O) % res.bpb + res.bpb) % res.bpb + 1;
  const off = round(h.off, 1), c = cls(h.off);
  const where = 'Bar ' + bar + ', ' + subName(h.q, beat);
  const verdict = Math.abs(off) < 0.5 ? 'right on the grid' : Math.abs(off) + ' ms ' + (off < 0 ? 'early' : 'late');
  const choices = DA.DRUMS.map(d => '<button data-id="' + d.id + '" class="' + (h.labels.includes(d.id) ? 'on' : '') + '">' + esc(d.name) + '</button>').join('');
  const p = $('#pop');
  p.innerHTML = '<div class="ttl">' + esc(h.labels.map(id => DRUM[id].name).join(' + ')) + '</div>' +
    '<div class="muted">' + esc(where) + ' · at ' + fmtT(h.t) + '</div>' +
    '<div class="off-v" style="color:var(--' + c + ');font-weight:700;margin-top:4px">' + esc(verdict) + '</div>' +
    '<div class="muted small" style="margin-top:8px">Wrong drum? Tap to change what was hit' + (h.auto ? '' : ' (you corrected this one)') + '.</div>' +
    '<div class="choices">' + choices + '<button class="del" data-id="__del">Not a hit</button>' + (h.auto ? '' : '<button data-id="__auto">Undo my change</button>') + '</div>';
  p.hidden = false;
  const r = el.getBoundingClientRect(), pw = p.offsetWidth, ph = p.offsetHeight;
  let left = Math.min(window.innerWidth - pw - 12, Math.max(12, r.left + r.width / 2 - pw / 2));
  let top = r.bottom + 8; if (top + ph > window.innerHeight - 12) top = Math.max(12, r.top - ph - 8);
  p.style.left = left + 'px'; p.style.top = top + 'px';
}
$('#pop').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || popH < 0) return;
  const h = cur.res.hits[popH], ov = cur.take.overrides, id = b.dataset.id;
  if (id === '__del') ov[h.i] = [];
  else if (id === '__auto') delete ov[h.i];
  else {
    const set = new Set(h.labels);
    if (set.has(id)) set.delete(id); else set.add(id);
    if (!set.size) return;
    ov[h.i] = DA.DRUMS.map(d => d.id).filter(x => set.has(x));
  }
  const keepT = h.t;
  closePop(); reanalyze();
  if (id !== '__del') { const ni = cur.res.hits.findIndex(x => x.t === keepT); if (ni >= 0 && cur.noteEls[ni]) openPop(ni, cur.noteEls[ni][0]); }
});
document.addEventListener('pointerdown', e => { if (!$('#pop').hidden && !e.target.closest('#pop') && !e.target.closest('.note')) closePop(); });

/* ---------- review controls ---------- */
$('#modeSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b || !cur) return; S.tabMode = b.dataset.v; saveS(); closePop(); renderTab(); updatePlayhead(curPos()); });
function zoom(d) { if (!cur) return; const b0 = S.bpl || autoBpl($('#tab').clientWidth || 700); S.bpl = Math.max(1, Math.min(4, b0 + d)); saveS(); renderTab(); updatePlayhead(curPos()); }
$('#zoomIn').addEventListener('click', () => zoom(-1));
$('#zoomOut').addEventListener('click', () => zoom(1));
$('#takeName').addEventListener('change', e => { if (!cur) return; cur.take.name = e.target.value.trim() || cur.take.name; saveTake(true); });
$('#gridSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b || !cur) return; cur.take.settings.grid = b.dataset.v; reanalyze(); });
$('#refSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b || !cur) return; cur.take.settings.ref = b.dataset.v; reanalyze(); });
$('#tHalf').addEventListener('click', () => { if (!cur) return; cur.take.settings.tempoScale = Math.max(0.25, cur.take.settings.tempoScale / 2); reanalyze(); });
$('#tDouble').addEventListener('click', () => { if (!cur) return; cur.take.settings.tempoScale = Math.min(4, cur.take.settings.tempoScale * 2); reanalyze(); });
$('#barPrev').addEventListener('click', () => { if (!cur) return; const st = cur.take.settings; st.barShift = ((st.barShift - 1) % st.bpb + st.bpb) % st.bpb; reanalyze(); });
$('#barNext').addEventListener('click', () => { if (!cur) return; const st = cur.take.settings; st.barShift = (st.barShift + 1) % st.bpb; reanalyze(); });
$('#latMinus').addEventListener('click', () => { if (!cur) return; cur.take.settings.latencyMs -= 5; reanalyze(); });
$('#latPlus').addEventListener('click', () => { if (!cur) return; cur.take.settings.latencyMs += 5; reanalyze(); });
$('#latSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || !cur) return;
  const st = cur.take.settings;
  if (b.dataset.v === 'cal' && st.clickMode !== 'cal') {
    // start from the headphone calibration, or from what auto found
    st.latencyMs = S.hpLatencyMs != null ? S.hpLatencyMs : Math.round((cur.res.click && cur.res.click.lagMs) || 0);
    if (S.hpLatencyMs == null) toast('No headphone calibration yet: starting from the auto value. Use − / + to adjust.');
  }
  st.clickMode = b.dataset.v; reanalyze();
});
$('#rateSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; const wasPlaying = P.playing, pos = curPos(); P.rate = +b.dataset.v; segSet($('#rateSeg'), P.rate); if (wasPlaying) play(pos); });
$('#gridClick').addEventListener('change', () => { if (P.playing) play(curPos()); });
$('#exportWav').addEventListener('click', e => {
  if (!cur) return;
  if (!cur.wavUrl) {
    const t = cur.take, r = cur.res;
    const meta = { app: 'drum-coach', v: 1, name: t.name, date: t.date, sr: t.sr, click: t.click, settings: t.settings, overrides: t.overrides, latency: { hpLatencyMs: S.hpLatencyMs, outLat: outLat() },
      result: r && !r.error ? { stats: r.stats, click: r.click } : null, ua: navigator.userAgent };
    cur.wavUrl = URL.createObjectURL(wavBlob(cur.pcm, t.sr, meta));
  }
  e.currentTarget.href = cur.wavUrl;
  e.currentTarget.download = (cur.take.name || 'take').replace(/[^\w\- ,]+/g, '') + '.wav';
});
let delArm = 0;
$('#delTake').addEventListener('click', async e => {
  if (!cur || !cur.saved) return;
  const b = e.currentTarget;
  if (Date.now() - delArm > 3000) { delArm = Date.now(); b.textContent = 'Tap again to delete'; setTimeout(() => { b.textContent = 'Delete take'; }, 3000); return; }
  const id = cur.take.id;
  await del('takes', id).catch(() => {}); await del('audio', id).catch(() => {});
  stopPlay(); cur = null; b.textContent = 'Delete take'; toast('Take deleted.'); show('history');
});
// 16-bit mono WAV; `meta` (take settings, click timing) rides along in a private 'dcjs' chunk that players ignore
function wavBlob(pcm, sr, meta) {
  const js = meta ? new TextEncoder().encode(JSON.stringify(meta)) : new Uint8Array(0);
  const mlen = js.length ? 8 + js.length + (js.length % 2) : 0;
  const n = pcm.length, buf = new ArrayBuffer(44 + n * 2 + mlen), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2 + mlen, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true); }
  if (js.length) { const o = 44 + n * 2; w(o, 'dcjs'); v.setUint32(o + 4, js.length, true); new Uint8Array(buf, o + 8, js.length).set(js); }
  return new Blob([buf], { type: 'audio/wav' });
}

/* ---------- playback ---------- */
const P = { playing: false, src: null, startCtx: 0, from: 0, rate: 1, metro: null, pos: 0, raf: 0 };
function curPos() {
  if (!P.playing) return P.pos;
  return Math.min(cur ? cur.take.dur : 0, P.from + Math.max(0, ctx.currentTime - P.startCtx - outLat()) * P.rate);
}
async function play(from) {
  if (!cur || cur.res.error) return;
  await ensureCtx();
  stopPlay(true);
  if (from >= cur.take.dur - 0.05) from = 0;
  if (!cur.buf) { cur.buf = ctx.createBuffer(1, cur.pcm.length, cur.take.sr); cur.buf.getChannelData(0).set(cur.pcm); }
  const src = ctx.createBufferSource();
  src.buffer = cur.buf; src.playbackRate.value = P.rate; src.connect(ctx.destination);
  const when = ctx.currentTime + 0.06;
  src.start(when, from);
  Object.assign(P, { src, startCtx: when, from, playing: true });
  src.onended = () => { if (P.src === src) { P.pos = 0; stopPlay(); updatePlayhead(0); } };
  if ($('#gridClick').checked) {
    const ref = cur.res.ref, res = cur.res;
    let k0 = res.A; while (k0 < res.B && ref[k0] < from) k0++;
    P.metro = scheduler(n => { const k = k0 + n; if (k > res.B) return null; return [when + (ref[k] - from) / P.rate, (k - res.O) % res.bpb === 0]; });
  }
  $('#playIcon').setAttribute('d', 'M6 4h4v16H6zM14 4h4v16h-4z');
  $('#playBtn').setAttribute('aria-label', 'Pause');
  cancelAnimationFrame(P.raf);
  const loop = () => { if (!P.playing) return; updatePlayhead(curPos(), true); P.raf = requestAnimationFrame(loop); };
  P.raf = requestAnimationFrame(loop);
}
function stopPlay(keep) {
  if (P.playing) P.pos = curPos();
  if (P.src) { try { P.src.onended = null; P.src.stop(); } catch (e) { /* not started */ } }
  if (P.metro) P.metro.stop();
  P.src = null; P.metro = null; P.playing = false;
  cancelAnimationFrame(P.raf);
  if (!keep) { $('#playIcon').setAttribute('d', 'M7 4l13 8-13 8z'); $('#playBtn').setAttribute('aria-label', 'Play'); }
}
function seek(t) { if (P.playing) play(t); else { P.pos = t; updatePlayhead(t); } }
$('#playBtn').addEventListener('click', () => { if (P.playing) { stopPlay(); updatePlayhead(P.pos); } else play(P.pos); });

function updatePlayhead(t, follow) {
  if (!cur || !cur.lay || cur.res.error) return;
  $('#plPos').textContent = fmtT(t);
  const th = document.getElementById('tempoHead');
  if (th && cur.tempoX) { const x = cur.tempoX(t); th.setAttribute('x1', x); th.setAttribute('x2', x); }
  const { lay, res } = cur;
  const xk = DA.tToX(res.ref, t);
  let s = Math.floor((xk - res.A) / lay.per);
  const ph = $('#playhead');
  if (lay.kind === 'notes') {
    const sy = lay.systems;
    s = sy.findIndex(q => t < q.t1);
    if (!sy.length || t < sy[0].t0 || s < 0) ph.hidden = true;
    else {
      const sys = sy[s], scale = sys.svg.getBoundingClientRect().width / sys.W || 1;
      ph.hidden = false;
      ph.style.left = (lay.lerp(sys.anchors, t) * scale) + 'px';
      ph.style.top = (sys.el.offsetTop + (sys.lineTop - 30) * scale) + 'px';
      ph.style.height = ((sys.bottom - sys.lineTop + 34) * scale) + 'px';
      if (follow && s !== cur.lastSys) {
        cur.lastSys = s;
        const r = sys.el.getBoundingClientRect(), topBar = $('.player').getBoundingClientRect().bottom;
        if (r.bottom > window.innerHeight - 10 || r.top < topBar + 4) window.scrollBy({ top: r.top - topBar - 16, behavior: 'smooth' });
      }
    }
  } else if (xk < res.A || xk > res.B) { ph.hidden = true; } else {
    s = Math.max(0, Math.min(lay.systems.length - 1, s));
    const sys = lay.systems[s], el = sys.el;
    const scale = el.getBoundingClientRect().width / lay.W || 1;
    ph.hidden = false;
    ph.style.left = ((LABEL_W + (xk - sys.kS) * lay.beatW) * scale) + 'px';
    ph.style.top = (el.offsetTop + (TOP - 4) * scale) + 'px';
    ph.style.height = ((lay.laneBottom - TOP + 4) * scale) + 'px';
    if (follow && s !== cur.lastSys) {
      cur.lastSys = s;
      const r = el.getBoundingClientRect(), topBar = $('.player').getBoundingClientRect().bottom;
      if (r.bottom > window.innerHeight - 10 || r.top < topBar + 4) window.scrollBy({ top: r.top - topBar - 16, behavior: 'smooth' });
    }
  }
  // light up notes sounding now
  const now = new Set();
  if (P.playing) res.hits.forEach((h, i) => { if (t - h.t > -0.02 && t - h.t < 0.12) now.add(String(i)); });
  cur.nowSet.forEach(i => { if (!now.has(i)) (cur.noteEls[i] || []).forEach(n => n.classList.remove('now')); });
  now.forEach(i => { if (!cur.nowSet.has(i)) (cur.noteEls[i] || []).forEach(n => n.classList.add('now')); });
  cur.nowSet = now;
}

/* ---------- history ---------- */
async function renderHistory() {
  let takes = [];
  try { takes = await all('takes'); } catch (e) { toast('Couldn’t read saved takes on this device.'); }
  takes.sort((a, b) => b.date - a.date);
  $('#histEmpty').hidden = takes.length > 0;
  $('#histList').innerHTML = takes.map(t => {
    const s = t.summary || {}, pct = s.pctGood != null ? Math.round(s.pctGood * 100) : null;
    const tone = pct == null ? '' : pct >= 70 ? 'good' : pct >= 45 ? 'ok' : 'off';
    return '<li data-id="' + esc(t.id) + '"><div><div class="nm">' + esc(t.name) + '</div><div class="dt">' + esc(new Date(t.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })) + (t.click ? ' · click ' + t.click.bpm : '') + '</div></div>' +
      '<div class="num dur">' + fmtT(t.dur) + '<small>length</small></div>' +
      '<div class="num">' + (s.bpm ? Math.round(s.bpm) : '–') + '<small>BPM</small></div>' +
      '<div class="num pct ' + tone + '">' + (pct == null ? '–' : pct + '%') + '<small>on time</small></div></li>';
  }).join('');
  drawTrend(takes.slice().reverse());
}
function drawTrend(takes) {
  const fig = $('#trendFig'), box = fig.parentElement;
  const pts = takes.filter(t => t.summary && t.summary.pctGood != null);
  box.hidden = pts.length < 2;
  if (pts.length < 2) return;
  const W = fig.clientWidth || 600, H = fig.clientHeight || 170, ml = 40, mr = 14, mt = 12, mb = 24;
  const x = i => ml + (pts.length === 1 ? 0.5 : i / (pts.length - 1)) * (W - ml - mr), y = v => mt + (1 - v / 100) * (H - mt - mb);
  let g = '';
  [0, 25, 50, 75, 100].forEach(v => { g += '<line x1="' + ml + '" x2="' + (W - mr) + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="var(--line)"/><text x="' + (ml - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + v + '</text>'; });
  const v = pts.map(t => t.summary.pctGood * 100);
  g += '<path d="' + v.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p).toFixed(1)).join('') + '" fill="none" stroke="var(--acc)" stroke-width="2.5"/>';
  v.forEach((p, i) => { g += '<circle cx="' + x(i) + '" cy="' + y(p) + '" r="4" fill="var(--acc)"/>'; });
  const d = t => new Date(t.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  g += '<text x="' + x(0) + '" y="' + (H - 6) + '">' + esc(d(pts[0])) + '</text><text x="' + x(pts.length - 1) + '" y="' + (H - 6) + '" text-anchor="end">' + esc(d(pts[pts.length - 1])) + '</text>';
  g += '<text x="' + (W - mr) + '" y="' + (y(v[v.length - 1]) - 10) + '" text-anchor="end" style="fill:var(--ink);font-weight:700">' + Math.round(v[v.length - 1]) + '%</text>';
  fig.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '">' + g + '</svg>';
}
$('#histList').addEventListener('click', async e => {
  const li = e.target.closest('li'); if (!li) return;
  busy('Opening take…');
  try {
    const [take, audio] = await Promise.all([get('takes', li.dataset.id), get('audio', li.dataset.id)]);
    if (!take || !audio) { toast('That take’s audio is missing.'); return; }
    setCur({ take, pcm: fromInt16(audio.pcm), det: audio.det, saved: true });
    show('review');
  } catch (err) { toast('Couldn’t open that take.'); } finally { busy(); }
});

/* ---------- setup: teach kit, calibrate, tolerance ---------- */
let teaching = null;
function renderSetup() {
  $('#teachGrid').innerHTML = DA.DRUMS.map(d => {
    const taught = !!S.templates[d.id], generic = !!DA.DEFAULT_TEMPLATES[d.id];
    const st = teaching && teaching.id === d.id ? 'Listening… hit it now' : taught ? (S.levels && S.levels[d.id] ? 'Learned ✓' : 'Learned · tap to re-teach') : generic ? 'Using a generic sound' : 'Not taught yet';
    return '<button data-id="' + d.id + '" class="' + (taught ? 'taught ' : '') + (teaching && teaching.id === d.id ? 'listening' : '') + '">' + esc(d.name) + '<small>' + st + '</small></button>';
  }).join('') + (Object.keys(S.templates).length ? '<button data-id="__reset"><span>Forget my kit</span><small>back to generic sounds</small></button>' : '');
  $('#calVal').textContent = S.clickTemplate ? 'Click sound learned' : 'Not done';
  $('#hpVal').textContent = S.hpLatencyMs == null ? 'Not calibrated yet' : 'Measured delay: ' + S.hpLatencyMs + ' ms';
  segSet($('#tolSeg'), S.tol);
  $('#ghostOn').checked = S.sens === 'high';
  if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(e => { $('#storeInfo').textContent = 'Using ' + (e.usage / 1048576).toFixed(1) + ' MB on this iPad.'; }).catch(() => {});
}
$('#teachGrid').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.id;
  if (id === '__reset') { S.templates = {}; S.levels = {}; saveS(); renderSetup(); if (cur) analyzeCur(); toast('Back to the generic drum sounds.'); return; }
  if (teaching) { if (teaching.id === id) teaching.finish(); return; }
  try {
    await ensureCtx();
    const stream = await openMic();
    const r = makeRecorder(stream);
    let fin = false;
    const finish = async () => {
      if (fin) return; fin = true; clearTimeout(timer);
      const pcm = r.stop(); teaching = null; renderSetup();
      const det = await detectAsync(pcm, ctx.sampleRate);
      const res = DA.templateFromHits(det.hits);
      const m = $('#teachMsg'); m.hidden = false;
      if (!res || res.n < 3) { m.textContent = 'Only heard ' + (res ? res.n : 0) + ' clear hits. Try again: hit the ' + DRUM[id].name.toLowerCase() + ' 6–8 times, alone, at medium volume.'; return; }
      S.templates[id] = res.template; S.levels = S.levels || {}; S.levels[id] = res.level; saveS(); renderSetup();
      m.textContent = 'Learned your ' + DRUM[id].name.toLowerCase() + ' from ' + res.n + ' hits.';
      if (cur) analyzeCur();
    };
    const timer = setTimeout(finish, 8000);
    teaching = { id, finish };
    renderSetup();
    const m = $('#teachMsg'); m.hidden = false; m.textContent = 'Hit the ' + DRUM[id].name.toLowerCase() + ' alone, 6–8 times, about one per second. Stops by itself after 8 seconds, or tap it again.';
  } catch (err) { teaching = null; toast(micError(err), 6000); renderSetup(); }
});
$('#calBtn').addEventListener('click', async () => {
  const btn = $('#calBtn'); if (btn.disabled) return;
  btn.disabled = true; $('#calVal').textContent = 'Listening… stay quiet';
  try {
    await ensureCtx();
    const stream = await openMic();
    const r = makeRecorder(stream);
    await new Promise(res => setTimeout(res, 500));
    const t0 = ctx.currentTime + 0.3, P = 0.5;
    for (let i = 0; i < 8; i++) clickAt(t0 + i * P, i % 4 === 0);
    await new Promise(res => setTimeout(res, (0.3 + 8 * P + 0.6) * 1000));
    const startCtx = r.startCtx, pcm = r.stop();
    const det = await detectAsync(pcm, ctx.sampleRate);
    const lats = [], feats = [];
    for (let i = 0; i < 8; i++) {
      const rel = t0 + i * P - startCtx;
      const h = det.hits.filter(x => x.t > rel - 0.05 && x.t < rel + 0.35).sort((a, b) => b.strength - a.strength)[0];
      if (h) { lats.push(h.t - rel); feats.push(h.feat); }
    }
    if (lats.length < 5) { $('#calVal').textContent = 'Couldn’t hear the clicks clearly (' + lats.length + ' of 8). Turn the volume up, take headphones off, and try again.'; return; }
    lats.sort((a, b) => a - b);
    S.latencyMs = Math.round(lats[lats.length >> 1] * 1000);
    S.clickTemplate = DA.makeTemplate(feats);
    saveS(); renderSetup(); renderRecOpts();
    toast('Click sound learned.');
  } catch (err) { toast(micError(err), 6000); renderSetup(); }
  finally { btn.disabled = false; }
});
// headphone play-along calibration: measures click-to-hit delay through the player's own headphones
$('#hpBtn').addEventListener('click', async () => {
  const btn = $('#hpBtn'); if (btn.disabled) return;
  btn.disabled = true;
  try {
    await ensureCtx();
    const stream = await openMic();
    const r = makeRecorder(stream);
    await new Promise(res => setTimeout(res, 500));
    const bpm = 80, P = 60 / bpm, N = 4 + 16, t0 = ctx.currentTime + 0.4;
    for (let i = 0; i < N; i++) clickAt(t0 + i * P, i % 4 === 0);
    const tick0 = setInterval(() => {
      const i = Math.floor((ctx.currentTime - t0) / P);
      $('#hpVal').textContent = i < 0 ? 'Get ready…' : i < 4 ? 'Count-in ' + (i + 1) + '…' : i < N ? 'Hit the snare with the click: ' + (i - 3) + ' of 16' : 'Analysing…';
    }, 100);
    await new Promise(res => setTimeout(res, (0.4 + N * P + 0.8) * 1000));
    clearInterval(tick0);
    const startCtx = r.startCtx, pcm = r.stop();
    const det = await detectAsync(pcm, ctx.sampleRate);
    const first = t0 - startCtx + 4 * P;
    const hits = det.hits.filter(h => h.t > first - 0.2 && h.t < first + 16 * P + 0.5);
    if (hits.length < 8) { $('#hpVal').textContent = 'Only heard ' + hits.length + ' hits. Try again, playing a little louder.'; return; }
    const lag = DA.clickLag(hits, first, P);
    const offs = [];
    for (let i = 0; i < 16; i++) {
      const c = first + i * P + lag;
      const h = hits.filter(x => Math.abs(x.t - c) < P / 3).sort((x, y) => Math.abs(x.t - c) - Math.abs(y.t - c))[0];
      if (h) offs.push(h.t - (first + i * P));
    }
    if (offs.length < 8) { $('#hpVal').textContent = 'Couldn’t match enough hits to clicks (' + offs.length + ' of 16). Try again.'; return; }
    offs.sort((x, y) => x - y);
    const med = offs[offs.length >> 1];
    const spread = offs.map(v => Math.abs(v - med)).sort((x, y) => x - y)[offs.length >> 1];
    if (spread > 0.04 || med > 0.5 || med < -0.05) { $('#hpVal').textContent = 'Those hits didn’t line up steadily with the clicks (varied ±' + Math.round(spread * 1000) + ' ms). Try again, one snare hit exactly on each click.'; return; }
    S.hpLatencyMs = Math.round(med * 1000); saveS(); renderSetup(); renderRecOpts();
    toast('Headphone delay: ' + S.hpLatencyMs + ' ms (your hits varied about ±' + Math.round(spread * 1000) + ' ms).' + (S.hpLatencyMs > 120 ? ' That’s typical of Bluetooth; wired headphones are steadier.' : ''), 7000);
  } catch (err) { toast(micError(err), 6000); renderSetup(); }
  finally { btn.disabled = false; }
});
$('#ghostOn').addEventListener('change', e => { S.sens = e.target.checked ? 'high' : 'normal'; saveS(); if (cur) analyzeCur(); });
$('#tolSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.tol = b.dataset.v; saveS(); renderSetup(); if (cur) analyzeCur(); });

/* ---------- example take ---------- */
function loadDemo() {
  busy('Building an example take…');
  setTimeout(() => {
    try {
      const sr = 44100, syn = window.DrumSynth.make(sr, { bars: 12, bpm: 98, endBpm: 95, jitterMs: 9, kickLateMs: 6, seed: 21 });
      const det = DA.detect(syn.pcm, sr);
      // the example drums are synthetic, so teach the example its own kit (as you would in Setup)
      const demoTemplates = {}, demoLevels = {};
      ['BD', 'SN', 'HH'].forEach(ty => { const iso = window.DrumSynth.make(sr, { only: ty, seed: 5 }); const r = DA.templateFromHits(DA.detect(iso.pcm, sr).hits); if (r) { demoTemplates[ty] = r.template; demoLevels[ty] = r.level; } });
      const take = { demoTemplates, demoLevels, id: 'demo', name: 'Example take', date: Date.now(), dur: syn.pcm.length / sr, sr, click: null, settings: { grid: '16t', ref: 'follow', tempoScale: 1, barShift: 0, bpb: 4, latencyMs: 0 }, overrides: {} };
      setCur({ take, pcm: syn.pcm, det, saved: false });
      show('review');
    } finally { busy(); }
  }, 30);
}
$('#revEmpty').insertAdjacentHTML('beforeend', '<p><button class="btn" id="demoBtn">Load an example take</button></p>');
$('#demoBtn').addEventListener('click', loadDemo);

/* ---------- resize ---------- */
let rsz = 0;
window.addEventListener('resize', () => { clearTimeout(rsz); rsz = setTimeout(() => { if (view === 'review' && cur && !cur.res.error) { drawTempo(); renderTab(); updatePlayhead(curPos()); } if (view === 'history') renderHistory(); }, 150); });

/* ---------- boot ---------- */
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
renderRecOpts();
if (location.hash === '#demo') loadDemo();
window.__dc = { get cur() { return cur; }, loadDemo, show };
}
