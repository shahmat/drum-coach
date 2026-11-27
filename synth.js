/* Synthetic drum performance with known timing: used for the example take and for self-tests. */
(function (root) {
'use strict';
function rng(seed) { let s = seed % 2147483647; if (s <= 0) s += 2147483646; return () => (s = s * 16807 % 2147483647) / 2147483647; }

function make(sr, o) {
  o = Object.assign({ bpm: 96, endBpm: 93, bars: 8, jitterMs: 8, kickLateMs: 5, seed: 7, lead: 0.6 }, o || {});
  const rand = rng(o.seed);
  const gauss = () => { let u = 0, v = 0; while (!u) u = rand(); v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const beats = o.bars * 4;
  // beat times with a gradual tempo change
  const bt = [o.lead];
  for (let k = 1; k <= beats + 1; k++) { const frac = k / beats; const bpm = o.bpm + (o.endBpm - o.bpm) * frac; bt.push(bt[k - 1] + 60 / bpm); }
  const dur = bt[beats] + 1.2;
  const pcm = new Float32Array(Math.ceil(dur * sr));
  const truth = [];
  const at = (k, q) => bt[k] + q * (bt[k + 1] - bt[k]);
  const noise = () => rand() * 2 - 1;

  function kick(t0, amp) {
    const s0 = Math.round(t0 * sr), L = Math.round(0.35 * sr);
    let ph = 0;
    for (let i = 0; i < L && s0 + i < pcm.length; i++) {
      const t = i / sr, f = 50 + 90 * Math.exp(-t / 0.03);
      ph += 2 * Math.PI * f / sr;
      let v = Math.sin(ph) * Math.exp(-t / 0.18) * amp * Math.min(1, (L - i) / (0.05 * sr));
      if (i < 0.004 * sr) v += noise() * 0.5 * amp * (1 - i / (0.004 * sr));
      pcm[s0 + i] += v;
    }
  }
  function snare(t0, amp) {
    const s0 = Math.round(t0 * sr), L = Math.round(0.3 * sr);
    let prev = 0, lp = 0; const a = Math.exp(-2 * Math.PI * 4500 / sr);
    for (let i = 0; i < L && s0 + i < pcm.length; i++) {
      const t = i / sr, n = noise(), d = n - prev; prev = n; lp = a * lp + (1 - a) * d; const hp = lp * 3;
      pcm[s0 + i] += amp * Math.min(1, (L - i) / (0.05 * sr)) * (0.55 * hp * Math.exp(-t / 0.09) + 0.6 * Math.sin(2 * Math.PI * 190 * t) * Math.exp(-t / 0.06));
    }
  }
  function hat(t0, amp) {
    const s0 = Math.round(t0 * sr), L = Math.round(0.12 * sr);
    let p1 = 0, p2 = 0;
    for (let i = 0; i < L && s0 + i < pcm.length; i++) {
      const t = i / sr, n = noise(), h1 = n - p1; p1 = n; const h2 = h1 - p2; p2 = h1;
      pcm[s0 + i] += amp * 0.35 * h2 * Math.exp(-t / 0.03) * Math.min(1, (L - i) / (0.02 * sr));
    }
  }
  const play = { BD: kick, SN: snare, HH: hat };
  function hit(type, k, q, amp, bias) {
    const g = at(k, q), j = gauss() * o.jitterMs + (bias || 0);
    const t = g + j / 1000;
    play[type](t, amp);
    truth.push({ type, k, q, grid: g, t, off: j });
  }
  if (o.only) { // isolated hits of one drum, for teaching
    for (let k = 0; k < 8; k++) hit(o.only, k, 0, 0.5 + 0.4 * rand());
  } else if (o.pattern === 'quarters') { // hi-hat on every beat, kick on 1 & 3, snare on 2 & 4
    for (let k = 0; k < o.bars * 4; k++) { hit('HH', k, 0, 0.45 + 0.1 * rand()); hit(k % 2 ? 'SN' : 'BD', k, 0, 0.8 + 0.1 * rand()); }
  } else
  for (let bar = 0; bar < o.bars; bar++) {
    const last = bar === o.bars - 1;
    for (let b = 0; b < 4; b++) {
      const k = bar * 4 + b;
      if (last && b >= 2) { // triplet snare fill
        [0, 1 / 3, 2 / 3].forEach(q => hit('SN', k, q, 0.55 + 0.1 * rand()));
        continue;
      }
      hit('HH', k, 0, 0.5 + 0.1 * rand()); hit('HH', k, 0.5, 0.35 + 0.1 * rand());
      if (b === 0 || b === 2) hit('BD', k, 0, 0.9, o.kickLateMs);
      if (b === 1 || b === 3) hit('SN', k, 0, 0.8);
      if (b === 2 && bar % 2 === 1) hit('BD', k, 0.5, 0.75, o.kickLateMs);
    }
  }
  if (!o.only) hit('BD', beats, 0, 0.9, o.kickLateMs);
  // room noise floor (~ -60 dBFS, slightly pink) like a real mic
  if (o.noise !== 0) { let pn = 0; const g = o.noise == null ? 0.001 : o.noise; for (let i = 0; i < pcm.length; i++) { pn = 0.9 * pn + 0.1 * noise(); pcm[i] += g * (noise() * 0.5 + pn * 3); } }
  let mx = 0; for (let i = 0; i < pcm.length; i++) mx = Math.max(mx, Math.abs(pcm[i]));
  if (mx > 0.95) for (let i = 0; i < pcm.length; i++) pcm[i] *= 0.95 / mx;
  truth.sort((a, b) => a.t - b.t);
  return { pcm, sr, truth, bpm: o.bpm };
}
const API = { make };
if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.DrumSynth = API;
})(typeof self !== 'undefined' ? self : this);
