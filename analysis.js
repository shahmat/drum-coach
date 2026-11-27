/* Drum Coach analysis engine.
   detect(): audio -> drum hits (precise onset times + spectral fingerprints)
   analyze(): hits -> drum labels, beat grid, per-hit timing offsets, tempo, stats
   Runs on the main thread, in a Web Worker, or in a test harness. */
(function (root) {
'use strict';

const N = 1024, HOP = 256;
const EDGES = [30, 70, 110, 160, 220, 300, 400, 530, 700, 920, 1200, 1600, 2100, 2800, 3700, 4900, 6400, 8400, 11000, 14000, 18000];
const NB = EDGES.length - 1;
let FEXP = 0.5; // compression of per-band energy rise (0.5 = magnitude)

const DRUMS = [
  { id: 'CR', name: 'Crash 1', short: 'C1', cym: true },
  { id: 'C2', name: 'Crash 2', short: 'C2', cym: true },
  { id: 'HH', name: 'Hi-hat', short: 'HH', cym: true },
  { id: 'RD', name: 'Ride', short: 'RD', cym: true },
  { id: 'SN', name: 'Snare', short: 'SN', cym: false },
  { id: 'T1', name: 'High tom 1', short: 'T1', cym: false },
  { id: 'T2', name: 'High tom 2', short: 'T2', cym: false },
  { id: 'FT', name: 'Floor tom', short: 'FT', cym: false },
  { id: 'BD', name: 'Kick', short: 'BD', cym: false },
];

// Generic starting fingerprints (magnitude rise per band). "Teach my kit" replaces them.
const DEFAULT_TEMPLATES = {
  BD: [1, 1, .85, .6, .4, .25, .15, .1, .08, .07, .07, .08, .1, .12, .12, .1, .06, .04, .02, .01],
  SN: [.1, .15, .3, .55, .8, .9, .8, .65, .55, .55, .6, .65, .7, .7, .65, .6, .5, .4, .3, .2],
  HH: [.02, .02, .02, .02, .03, .03, .04, .05, .06, .08, .1, .14, .2, .3, .45, .65, .85, 1, .9, .7],
};

function makeFFT(n) {
  const levels = Math.round(Math.log2(n));
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b); rev[i] = r; }
  return function (re, im) {
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const tre = re[l] * cos[k] + im[l] * sin[k];
          const tim = -re[l] * sin[k] + im[l] * cos[k];
          re[l] = re[j] - tre; im[l] = im[j] - tim; re[j] += tre; im[j] += tim;
        }
      }
    }
  };
}

function percentile(arr, p) {
  const n = arr.length; if (!n) return 0;
  const stride = Math.max(1, Math.floor(n / 6000));
  const s = []; for (let i = 0; i < n; i += stride) s.push(arr[i]);
  s.sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
}
function median(a) { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

/* ---------- detection ---------- */

function refineOnset(pcm, sr, f) {
  const W = Math.max(2, Math.round(0.002 * sr));
  const s0 = Math.max(3 * W + 2, f * HOP + (N >> 2) - 2 * HOP);
  const s1 = Math.min(pcm.length - W - 2, f * HOP + N + HOP);
  if (s1 <= s0) return (f * HOP + N / 2) / sr;
  const a0 = s0 - 3 * W, a1 = s1 + W;
  const env = new Float32Array(a1 - a0 + 1);
  const alpha = Math.exp(-1 / (0.0007 * sr));
  let e = 0;
  for (let n = a0; n <= a1; n++) { const x = Math.abs(pcm[n] - pcm[n - 1]); e = x > alpha * e ? x : alpha * e; env[n - a0] = e; }
  let m = s0, best = -Infinity;
  for (let n = s0; n <= s1; n++) { const d = env[n - a0] - env[n - W - a0]; if (d > best) { best = d; m = n; } }
  let base = Infinity, pk = 0;
  for (let n = m - W; n <= m; n++) base = Math.min(base, env[n - a0]);
  for (let n = m; n <= Math.min(a1, m + W); n++) pk = Math.max(pk, env[n - a0]);
  const thr = base + 0.25 * (pk - base);
  for (let n = m - W; n <= Math.min(a1, m + W); n++) if (env[n - a0] >= thr) return n / sr;
  return m / sr;
}

function detect(pcm, sr) {
  const fft = makeFFT(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  const binBand = new Int8Array(N / 2).fill(-1);
  for (let k = 1; k < N / 2; k++) { const fq = k * sr / N; for (let b = 0; b < NB; b++) if (fq >= EDGES[b] && fq < EDGES[b + 1]) { binBand[k] = b; break; } }
  const F = pcm.length >= N ? Math.floor((pcm.length - N) / HOP) + 1 : 0;
  const fr = sr / HOP;
  const E = new Float32Array(F * NB);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < F; f++) {
    const off = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = pcm[off + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const base = f * NB;
    for (let k = 1; k < N / 2; k++) { const b = binBand[k]; if (b >= 0) E[base + b] += re[k] * re[k] + im[k] * im[k]; }
  }
  const empty = { sr, fr, hop: HOP, F, o: new Float32Array(F), hits: [], bias: N / 2 / sr };
  if (F < 8) return empty;

  const floor = new Float64Array(NB);
  const col = new Float32Array(F);
  for (let b = 0; b < NB; b++) { for (let f = 0; f < F; f++) col[f] = E[f * NB + b]; floor[b] = Math.max(percentile(col, 0.2), 1e-12); }

  const raw = new Float32Array(F);
  const Lp = new Float64Array(NB);
  for (let b = 0; b < NB; b++) Lp[b] = Math.log(1 + E[b] / floor[b]);
  for (let f = 1; f < F; f++) {
    let s = 0;
    for (let b = 0; b < NB; b++) { const L = Math.log(1 + E[f * NB + b] / floor[b]); const d = L - Lp[b]; if (d > 0) s += d; Lp[b] = L; }
    raw[f] = s / NB;
  }
  const o = new Float32Array(F);
  for (let f = 1; f < F - 1; f++) o[f] = 0.25 * raw[f - 1] + 0.5 * raw[f] + 0.25 * raw[f + 1];
  const p99 = percentile(o, 0.995);
  if (!(p99 > 1e-6)) return empty;
  for (let f = 0; f < F; f++) o[f] /= p99;

  const minGap = Math.max(3, Math.round(0.03 * fr));
  const peaks = [];
  const winBuf = [];
  for (let f = 3; f < F - 3; f++) {
    const v = o[f];
    if (v < 0.025) continue;
    if (!(v >= o[f - 1] && v >= o[f - 2] && v >= o[f - 3] && v > o[f + 1] && v > o[f + 2] && v > o[f + 3])) continue;
    winBuf.length = 0;
    for (let j = Math.max(0, f - 30); j < Math.min(F, f + 10); j++) winBuf.push(o[j]);
    if (v < 0.02 + 1.5 * median(winBuf)) continue;
    const last = peaks[peaks.length - 1];
    if (last && f - last.f < minGap) { if (v > last.v) { last.f = f; last.v = v; } continue; }
    peaks.push({ f, v });
  }

  const hits = peaks.map(p => {
    const t = refineOnset(pcm, sr, p.f);
    const feat = new Array(NB);
    let strength = 0;
    for (let b = 0; b < NB; b++) {
      let post = 0; for (let j = p.f; j <= Math.min(F - 1, p.f + 5); j++) post = Math.max(post, E[j * NB + b]);
      let pre = 0, c = 0; for (let j = Math.max(0, p.f - 6); j <= Math.max(0, p.f - 3); j++) { pre += E[j * NB + b]; c++; }
      pre /= Math.max(1, c);
      feat[b] = Math.pow(Math.max(0, post - pre), FEXP);
      strength += feat[b];
    }
    return { t, f: p.f, v: p.v, feat, strength };
  });
  // loudness gate: drop near-silent blips (keeps ghost notes down to ~1/40 of a typical hit)
  const ref = percentile(hits.map(h => h.strength), 0.9) || 0;
  const loud = hits.filter(h => h.strength >= 0.025 * ref);
  // masking: a much weaker blip within 60 ms of a strong hit is that hit's tail, not a new stroke
  const kept = [];
  loud.forEach(h => {
    const prev = kept[kept.length - 1];
    if (prev && h.t - prev.t < 0.06 && h.strength < 0.3 * prev.strength) return;
    kept.push(h);
  });
  const bias = median(kept.map(h => h.t - h.f * HOP / sr));
  return { sr, fr, hop: HOP, F, o, hits: kept, bias: kept.length ? bias : N / 2 / sr };
}

/* ---------- classification ---------- */

function unit(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map(x => x / s); }

// teaching: use only clear strokes (ignore soft blips and noise)
function templateFromHits(hits) {
  if (!hits.length) return null;
  const mx = Math.max(...hits.map(h => h.strength));
  const good = hits.filter(h => h.strength >= 0.3 * mx);
  // level: how loud this drum is on its own (used when a take never plays it alone)
  const level = median(good.map(h => Math.sqrt(h.feat.reduce((s, v) => s + v * v, 0))));
  return { template: makeTemplate(good.map(h => h.feat)), n: good.length, level };
}

function makeTemplate(feats) {
  const acc = new Array(NB).fill(0);
  feats.forEach(f => { const u = unit(f); for (let b = 0; b < NB; b++) acc[b] += u[b]; });
  return unit(acc);
}

function nnls(x, T) {
  const K = T.length, a = new Float64Array(K), r = x.slice();
  for (let it = 0; it < 80; it++) {
    for (let k = 0; k < K; k++) {
      let g = 0; for (let b = 0; b < NB; b++) g += T[k][b] * r[b];
      const na = Math.max(0, a[k] + g), d = na - a[k];
      if (d) { for (let b = 0; b < NB; b++) r[b] -= d * T[k][b]; a[k] = na; }
    }
  }
  return a;
}

// templates: {id: [NB]}; returns per-hit labels; null label list = click bleed (drop)
function classify(hits, templates, clickTemplate, levels) {
  const ids = Object.keys(templates).filter(id => templates[id] && templates[id].length === NB);
  // work in POWER: energies of drums struck together add, magnitudes don't
  const pw = v => v.map(x => x * x);
  let T = ids.map(id => unit(pw(unit(templates[id]))));
  const useClick = clickTemplate && clickTemplate.length === NB;
  if (useClick) T.push(unit(pw(unit(clickTemplate))));
  // whiten bands so a quiet hi-hat counts as much as a loud kick's low end
  const w = new Array(NB).fill(0);
  T.forEach(t => t.forEach((v, b) => { if (v > w[b]) w[b] = v; }));
  for (let b = 0; b < NB; b++) w[b] = Math.max(w[b], 0.02);
  // a solo stroke at the taught level, expressed in the same (whitened power) units as the contributions below
  const levelCoef = ids.map((id, k) => {
    const L = levels && levels[id]; if (!L) return 0;
    // solo power spectrum = L^2 * pw(unit(t)) = L^2 * |pw(unit(t))| * T[k]
    const p = pw(unit(templates[id])); let pn = 0; for (const v of p) pn += v * v;
    const u = T[k]; let s = 0; for (let b = 0; b < NB; b++) s += (u[b] / w[b]) ** 2;
    return L * L * Math.sqrt(pn) * Math.sqrt(s);
  });
  T = T.map(t => unit(t.map((v, b) => v / w[b])));
  if (!T.length) return hits.map(() => ({ labels: ['SN'], shares: {} }));
  const K = T.length, isDrum = k => k < ids.length;
  // absolute contributions (same units for every hit), so a quiet partner can be judged on its own loudness
  const A = hits.map(h => nnls(h.feat.map((v, b) => v * v / w[b]), T));
  const prim = A.map(a => { let m = 0; for (let k = 1; k < K; k++) if (a[k] > a[m]) m = k; return m; });
  // each drum's typical contribution when it is the main thing struck
  const typical = new Array(K).fill(0);
  for (let k = 0; k < K; k++) {
    const solo = [], any = [];
    A.forEach((a, n) => { if (prim[n] !== k) return; let t = 0; for (const v of a) t += v; any.push(a[k]); if (t && a[k] / t > 0.6) solo.push(a[k]); });
    typical[k] = solo.length >= 3 ? median(solo) : (levelCoef[k] || median(any));
  }
  const fallback = median(A.map((a, n) => a[prim[n]])) || 1;
  return A.map((a, n) => {
    let tot = 0; for (const v of a) tot += v;
    const order = Array.from(a.keys()).sort((p, q) => a[q] - a[p]);
    const shares = {};
    order.forEach(k => { shares[isDrum(k) ? ids[k] : 'CLICK'] = tot ? a[k] / tot : 0; });
    if (useClick && !isDrum(order[0]) && a[order[0]] / (tot || 1) > 0.6) return { labels: null, shares };
    const labels = [];
    order.forEach(k => {
      if (!isDrum(k) || labels.length >= 3) return;
      if (!labels.length) { labels.push(ids[k]); return; }
      const ty = typical[k] || fallback;
      if (a[k] >= 0.08 * ty && a[k] / (tot || 1) >= 0.02) labels.push(ids[k]);
    });
    if (!labels.length) labels.push(ids[order.find(isDrum)] || ids[0]);
    return { labels, shares };
  });
}

/* ---------- tempo + beat tracking ---------- */

function estimatePeriod(o, f0, f1, fr) {
  const lagMin = Math.floor(fr * 60 / 240), lagMax = Math.ceil(fr * 60 / 40);
  let mean = 0; for (let f = f0; f < f1; f++) mean += o[f]; mean /= Math.max(1, f1 - f0);
  const sc = new Float64Array(lagMax + 2);
  for (let lag = lagMin; lag <= lagMax + 1; lag++) {
    let s = 0; for (let f = f0; f + lag < f1; f++) s += (o[f] - mean) * (o[f + lag] - mean);
    s /= Math.max(1, f1 - f0 - lag);
    const bpm = 60 * fr / lag;
    const l2 = Math.log2(bpm / 120) / 0.9;
    sc[lag] = s * Math.exp(-0.5 * l2 * l2);
  }
  let best = lagMin;
  for (let lag = lagMin; lag <= lagMax; lag++) if (sc[lag] > sc[best]) best = lag;
  const y0 = sc[best - 1] || 0, y1 = sc[best], y2 = sc[best + 1] || 0;
  const den = y0 - 2 * y1 + y2;
  const d = den < 0 ? 0.5 * (y0 - y2) / den : 0;
  return best + Math.max(-0.5, Math.min(0.5, d));
}

function trackBeats(o, f0, f1, p, tight) {
  const F = f1 - f0;
  let m = 0, sd = 0;
  for (let f = f0; f < f1; f++) m += o[f]; m /= F;
  for (let f = f0; f < f1; f++) sd += (o[f] - m) ** 2; sd = Math.sqrt(sd / F) || 1;
  const g = Math.max(1, p / 32), R = Math.ceil(3 * g);
  const kern = []; for (let j = -R; j <= R; j++) kern.push(Math.exp(-0.5 * (j / g) ** 2));
  const local = new Float64Array(F);
  for (let n = 0; n < F; n++) { let s = 0; for (let j = -R; j <= R; j++) { const q = n + j; if (q >= 0 && q < F) s += kern[j + R] * o[f0 + q]; } local[n] = s / sd; }
  const lo = Math.max(1, Math.round(p / 2)), hi = Math.round(2 * p);
  const tx = new Float64Array(hi + 1);
  for (let d = lo; d <= hi; d++) tx[d] = -tight * Math.log(d / p) ** 2;
  const score = new Float64Array(F), back = new Int32Array(F).fill(-1);
  for (let n = 0; n < F; n++) {
    let best = -Infinity, bm = -1;
    for (let d = lo; d <= hi; d++) { const q = n - d; if (q < 0) break; const v = score[q] + tx[d]; if (v > best) { best = v; bm = q; } }
    if (bm >= 0 && best > 0) { score[n] = local[n] + best; back[n] = bm; } else score[n] = local[n];
  }
  let end = Math.max(0, F - Math.ceil(p));
  for (let n = end; n < F; n++) if (score[n] > score[end]) end = n;
  const beats = [];
  for (let n = end; n >= 0; n = back[n]) beats.push(f0 + n);
  return beats.reverse();
}

/* ---------- grid fitting ---------- */

function tToX(b, t) {
  const K = b.length;
  if (t < b[0]) return (t - b[0]) / (b[1] - b[0]);
  if (t >= b[K - 1]) return K - 1 + (t - b[K - 1]) / (b[K - 1] - b[K - 2]);
  let lo = 0, hi = K - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (b[mid] <= t) lo = mid; else hi = mid; }
  return lo + (t - b[lo]) / (b[lo + 1] - b[lo]);
}
function xToT(b, x) {
  const K = b.length;
  const k = Math.max(0, Math.min(K - 2, Math.floor(x)));
  return b[k] + (x - k) * (b[k + 1] - b[k]);
}

const S4 = [0, 1], S8 = [0, 0.5, 1], S16 = [0, 0.25, 0.5, 0.75, 1], S3 = [0, 1 / 3, 2 / 3, 1];
function nearest(phi, set) { let q = set[0], d = Infinity; for (const s of set) { const e = Math.abs(phi - s); if (e < d) { d = e; q = s; } } return q; }

function assign(hs, b, grid) {
  const groups = new Map();
  hs.forEach(h => { h.x = tToX(b, h.t); const k = Math.floor(h.x + 0.125); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(h); });
  const trip = new Map();
  groups.forEach((list, k) => {
    let set = grid === '4' ? S4 : grid === '8' ? S8 : S16, isT = false;
    if (grid === '16t') {
      let c16 = 0, c3 = 0, hasT = false;
      list.forEach(h => {
        const phi = h.x - k;
        const d16 = Math.abs(phi - nearest(phi, S16)), d3 = Math.abs(phi - nearest(phi, S3));
        c16 += d16; c3 += d3;
        if (Math.min(Math.abs(phi - 1 / 3), Math.abs(phi - 2 / 3)) < 0.06 && d16 > 0.04) hasT = true;
      });
      if (hasT && c3 < c16 * 0.75) { set = S3; isT = true; }
    }
    if (isT) trip.set(k, true);
    list.forEach(h => {
      const q = nearest(h.x - k, set);
      if (q === 1) { h.k = k + 1; h.q = 0; } else { h.k = k; h.q = q; }
      h.xg = h.k + h.q;
    });
  });
  return trip;
}

function fitGrid(hs, b, mode, W) {
  const K = b.length;
  const pts = hs.map(h => ({ x: h.xg, t: h.t, w: h.rw == null ? 1 : h.rw })).sort((p, q) => p.x - q.x);
  if (mode === 'strict') {
    let sw = 0, sx = 0, st = 0, sxx = 0, sxt = 0;
    pts.forEach(p => { sw += p.w; sx += p.w * p.x; st += p.w * p.t; sxx += p.w * p.x * p.x; sxt += p.w * p.x * p.t; });
    const den = sw * sxx - sx * sx;
    if (den <= 0) return b;
    const T = (sw * sxt - sx * st) / den, a = (st - T * sx) / sw;
    return b.map((_, k) => a + T * k);
  }
  const nb = b.slice();
  let lo = 0;
  for (let k = 0; k < K; k++) {
    while (lo < pts.length && pts[lo].x < k - W - 0.5) lo++;
    let sw = 0, sx = 0, st = 0, sxx = 0, sxt = 0, n = 0;
    for (let i = lo; i < pts.length && pts[i].x <= k + W + 0.5; i++) {
      const p = pts[i], d = Math.abs(p.x - k) / (W + 0.5);
      const w = p.w * (1 - d * d * d) ** 3;
      if (w <= 0) continue;
      sw += w; sx += w * p.x; st += w * p.t; sxx += w * p.x * p.x; sxt += w * p.x * p.t; n++;
    }
    const den = sw * sxx - sx * sx;
    if (n >= 3 && den > 1e-9) { const T = (sw * sxt - sx * st) / den; nb[k] = st / sw + T * (k - sx / sw); }
  }
  for (let k = 1; k < K; k++) if (nb[k] <= nb[k - 1] + 0.05) nb[k] = nb[k - 1] + Math.max(0.05, b[k] - b[k - 1]);
  return nb;
}

function runFit(hs, b, grid, mode, iters) {
  let trip = new Map();
  for (let it = 0; it < iters; it++) {
    trip = assign(hs, b, grid);
    hs.forEach(h => { const r = h.t - xToT(b, h.xg); h.rw = 1 / (1 + (r / 0.03) ** 2); });
    b = fitGrid(hs, b, mode, 4);
  }
  trip = assign(hs, b, grid);
  return { b, trip };
}

/* Constant offset between the click and the player (headphone + device delay), from the hits'
   phase against the beat: the weighted circular mean. Returned in [-60 ms, P - 60 ms). */
function clickLag(hits, start, P) {
  let re = 0, im = 0;
  hits.forEach(h => { const w = Math.sqrt(h.strength || 1), ph = 2 * Math.PI * (h.t - start) / P; re += w * Math.cos(ph); im += w * Math.sin(ph); });
  let lag = Math.atan2(im, re) / (2 * Math.PI) * P;
  while (lag < -0.06) lag += P;
  while (lag >= P - 0.06) lag -= P;
  return lag;
}

/* ---------- full analysis ---------- */

/* opts: templates, clickTemplate, overrides {hitIndex: [labels] | []}, grid '8'|'16'|'16t',
   ref 'follow'|'strict', tempoScale (1, 2, 0.5), bpb, barShift, tol {good, ok} (ms),
   click: {start (s, recording time incl. latency), bpm, countIn (beats)} | null */
/* Real-room clean-up: drop faint blips (stick clicks, rattles, voices) and the ring/echo that
   follows a hit by up to ~130 ms. sens 'high' keeps quiet ghost notes. Returns kept det indices. */
function cleanHits(hits, sens) {
  const ref = percentile(hits.map(h => h.strength), 0.9) || 0;
  const gate = sens === 'high' ? 0.025 : 0.07, mask = sens === 'high' ? 0.15 : 0.3;
  // typical attack sharpness of a real stroke (median of the sharper half)
  const vs = hits.map(h => h.v).sort((a, b) => a - b);
  const typV = vs.length ? vs[Math.floor(vs.length * 0.75)] : 1;
  const keep = new Set();
  let prev = null;
  hits.forEach((h, i) => {
    if (h.strength < gate * ref) return;
    // stick bounce / ring / echo: a soft-attack onset just after a stroke
    if (prev && h.t - prev.t < 0.13 && (h.v < mask * prev.v || (sens !== 'high' && h.v < 0.35 * typV))) return;
    keep.add(i); prev = h;
  });
  return keep;
}

function analyze(det, opts) {
  opts = opts || {};
  const grid = opts.grid || '16t', bpb = opts.bpb || 4, tol = opts.tol || { good: 10, ok: 25 };
  const keep = cleanHits(det.hits, opts.sens);
  const cls = classify(det.hits, opts.templates || DEFAULT_TEMPLATES, opts.click ? opts.clickTemplate : null, opts.levels);
  const ov = opts.overrides || {};
  const hs = [];
  det.hits.forEach((h, i) => {
    if (!keep.has(i) && !(ov[i] && ov[i].length)) return;
    let labels = cls[i].labels;
    if (ov[i]) labels = ov[i];
    if (!labels || !labels.length) return;
    hs.push({ i, t: h.t, f: h.f, strength: h.strength, labels, auto: !ov[i], shares: cls[i].shares });
  });
  if (hs.length < 6) return { error: 'Not enough drum hits were detected. Try recording at least a few bars, closer to the kit.' };

  const fr = det.fr, hop = det.hop;
  const ft = f => f * hop / det.sr + det.bias;
  let ref, tempoB, trip, clickInfo = null;

  // Player's own tempo (always): DP beat tracking, refined by a local fit to the hits.
  const fFirst = Math.max(0, hs[0].f - 8), fLast = Math.min(det.F, hs[hs.length - 1].f + 8);
  let p;
  if (opts.click) p = fr * 60 / opts.click.bpm;
  else p = estimatePeriod(det.o, fFirst, fLast, fr) / (opts.tempoScale || 1);
  p = Math.max(fr * 60 / 300, Math.min(fr * 60 / 30, p));
  const pad = Math.ceil(2 * p);
  const bf = trackBeats(det.o, Math.max(0, fFirst - pad), Math.min(det.F, fLast + pad), p, 100);
  let b0 = bf.map(ft);
  if (b0.length < 3) { const P = p / fr; b0 = []; for (let t = ft(fFirst) - P; t < ft(fLast) + 2 * P; t += P) b0.push(t); }
  // extend one beat both ends so edge hits have a beat on either side
  b0.unshift(b0[0] - (b0[1] - b0[0])); b0.push(b0[b0.length - 1] + (b0[b0.length - 1] - b0[b0.length - 2]));
  const own = runFit(hs.map(h => ({ ...h })), b0, grid, 'follow', 4);
  tempoB = own.b;

  if (opts.click) {
    const P = 60 / opts.click.bpm, dur = det.F * hop / det.sr + 1;
    let start = opts.click.start, lagMs = null;
    if (opts.click.auto) {
      const played = hs.filter(h => h.t > start + (opts.click.countIn || 0) * P - 0.1);
      const lag = clickLag(played.length >= 6 ? played : hs, start, P);
      start += lag; lagMs = lag * 1000;
    }
    const b = [];
    for (let t = start; t < dur + P; t += P) b.push(t);
    while (b.length < 3) b.push(b[b.length - 1] + P);
    ref = b;
    trip = assign(hs, ref, grid);
    clickInfo = { bpm: opts.click.bpm, countIn: opts.click.countIn || 0, auto: !!opts.click.auto, lagMs };
  } else if (opts.ref === 'strict') {
    const r = runFit(hs, b0, grid, 'strict', 5);
    ref = r.b; trip = r.trip;
  } else {
    const r = runFit(hs, b0, grid, 'follow', 4);
    ref = r.b; trip = r.trip;
  }

  hs.forEach(h => { h.g = xToT(ref, h.xg); h.off = (h.t - h.g) * 1000; });
  const strengths = hs.map(h => h.strength).sort((a, c) => a - c);
  const sMax = strengths[Math.floor(0.95 * (strengths.length - 1))] || 1;
  hs.forEach(h => { h.vel = Math.max(0.15, Math.min(1, h.strength / sMax)); });

  const kFirst = Math.min(...hs.map(h => h.k)), kLast = Math.max(...hs.map(h => h.k));
  const origin = (clickInfo ? clickInfo.countIn : kFirst) + (opts.barShift || 0);
  // bars start at origin + n*bpb; choose first bar so it contains kFirst
  const barA = origin + Math.floor((kFirst - origin) / bpb) * bpb;
  const barB = origin + Math.ceil((kLast + 1 - origin) / bpb) * bpb;
  // make sure ref covers [barA, barB]
  while (ref.length <= barB + 1) ref.push(ref[ref.length - 1] + (ref[ref.length - 1] - ref[ref.length - 2]));
  let shiftK = 0;
  if (barA < 0) { const P = ref[1] - ref[0]; const pre = []; for (let k = barA; k < 0; k++) pre.push(ref[0] + k * P); ref = pre.concat(ref); shiftK = -barA; }
  if (shiftK) {
    hs.forEach(h => { h.k += shiftK; h.xg += shiftK; });
    const t2 = new Map(); trip.forEach((v, k) => t2.set(k + shiftK, v)); trip = t2;
  }
  const A = barA + shiftK, B = barB + shiftK, O = origin + shiftK;

  // tempo curve (player's own tempo), per beat, inside the played span
  const tempo = [];
  const tStart = hs[0].t - 0.05, tEnd = hs[hs.length - 1].t + 0.05;
  for (let k = 0; k < tempoB.length - 1; k++) {
    const t = tempoB[k], d = tempoB[k + 1] - t;
    if (t + d < tStart || t > tEnd || d <= 0) continue;
    tempo.push({ t: t + d / 2, bpm: 60 / d });
  }
  const bpms = tempo.map(x => x.bpm);
  const span = tEnd - tStart;
  const nBeats = tToX(tempoB, tEnd) - tToX(tempoB, tStart);
  const bpmAvg = nBeats > 0 ? 60 * nBeats / span : 0;

  const offs = hs.map(h => h.off);
  const abs = offs.map(Math.abs);
  const meanAbs = abs.reduce((s, v) => s + v, 0) / abs.length;
  const meanSigned = offs.reduce((s, v) => s + v, 0) / offs.length;
  const pctGood = abs.filter(v => v <= tol.good).length / abs.length;
  const pctOk = abs.filter(v => v <= tol.ok).length / abs.length;
  const byDrum = {};
  hs.forEach(h => h.labels.forEach(id => { (byDrum[id] = byDrum[id] || []).push(h.off); }));
  const drumStats = Object.keys(byDrum).map(id => {
    const a = byDrum[id];
    return { id, n: a.length, mean: a.reduce((s, v) => s + v, 0) / a.length, meanAbs: a.reduce((s, v) => s + Math.abs(v), 0) / a.length };
  }).sort((x, y) => y.n - x.n);
  const firstBars = bpms.slice(0, bpb * 4), lastBars = bpms.slice(-bpb * 4);
  const avg = a => a.reduce((s, v) => s + v, 0) / (a.length || 1);

  return {
    ref, A, B, O, bpb, grid,
    trip: Array.from(trip.keys()),
    hits: hs.map(h => ({ i: h.i, t: h.t, labels: h.labels, auto: h.auto, k: h.k, q: h.q, xg: h.xg, g: h.g, off: h.off, vel: h.vel })),
    tempo, click: clickInfo,
    stats: {
      bpmAvg, bpmMin: bpms.length ? Math.min(...bpms) : 0, bpmMax: bpms.length ? Math.max(...bpms) : 0,
      drift: bpms.length > bpb * 8 ? avg(lastBars) - avg(firstBars) : 0,
      n: hs.length, meanAbs, meanSigned, medianAbs: median(abs), pctGood, pctOk, drumStats,
    },
  };
}

const API = { setFexp: v => { FEXP = v; }, clickLag, cleanHits, detect, analyze, classify, makeTemplate, templateFromHits, tToX, xToT, DRUMS, DEFAULT_TEMPLATES, NB };

if (typeof module !== 'undefined' && module.exports) module.exports = API;
else root.DrumAnalysis = API;

// Worker mode: postMessage({id, pcm, sr}) -> {id, det}
if (typeof importScripts === 'function' && typeof document === 'undefined') {
  self.onmessage = e => {
    const { id, pcm, sr } = e.data;
    try { const det = detect(pcm, sr); self.postMessage({ id, det }); }
    catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
  };
}
})(typeof self !== 'undefined' ? self : this);
