/* Drum Coach notation: turns analysed hits into a drum staff (VexFlow), with timing-coloured
   noteheads, a per-hit timing strip, tap targets, and time->x anchors for the playhead. */
(function (root) {
'use strict';
// standard drum-kit staff positions (percussion clef)
const KEYS = { CR: 'a/5/x2', C2: 'b/5/x2', HH: 'g/5/x2', RD: 'f/5/x2', SN: 'c/5', T1: 'e/5', T2: 'd/5', FT: 'a/4', BD: 'f/4' };
const ORDER = ['BD', 'FT', 'SN', 'T2', 'T1', 'RD', 'HH', 'CR', 'C2'];
const STAVE_Y = 30, STRIP_GAP = 24, STRIP_H = 36;
const SVGNS = 'http://www.w3.org/2000/svg';
const D1 = { 1: 'q' }, D4 = { 1: '16', 2: '8', 3: '8d', 4: 'q' }, D3 = { 1: '8', 2: 'q', 3: 'q' }, D2 = { 1: '8', 2: 'q' };
const RANK = { good: 0, ok: 1, off: 2 };

function beatEvents(list, n) {
  const slots = new Map();
  list.forEach(h => {
    if (!slots.has(h.slot)) slots.set(h.slot, { slot: h.slot, labels: new Set(), hits: [] });
    const s = slots.get(h.slot); h.labels.forEach(l => s.labels.add(l)); s.hits.push(h.idx);
  });
  const on = Array.from(slots.values()).sort((a, b) => a.slot - b.slot);
  const ev = [];
  const first = on.length ? on[0].slot : n;
  if (first > 0) ev.push({ rest: true, slot: 0, len: first });
  on.forEach((s, i) => {
    const next = i + 1 < on.length ? on[i + 1].slot : n;
    ev.push({ rest: false, slot: s.slot, len: next - s.slot, labels: Array.from(s.labels).filter(l => KEYS[l]).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)), hits: s.hits });
  });
  return ev;
}

function el(tag, attrs) { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; }
function lerp(anchors, t) {
  if (!anchors.length) return 0;
  if (t <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i++) {
    const [t1, x1] = anchors[i];
    if (t <= t1) { const [t0, x0] = anchors[i - 1]; return t1 > t0 ? x0 + (x1 - x0) * (t - t0) / (t1 - t0) : x1; }
  }
  return anchors[anchors.length - 1][1];
}
function unlerp(anchors, x) {
  if (!anchors.length) return 0;
  if (x <= anchors[0][1]) return anchors[0][0];
  for (let i = 1; i < anchors.length; i++) {
    const [t1, x1] = anchors[i];
    if (x <= x1) { const [t0, x0] = anchors[i - 1]; return x1 > x0 ? t0 + (t1 - t0) * (x - x0) / (x1 - x0) : t1; }
  }
  return anchors[anchors.length - 1][0];
}

/* o: { width, bpl, colors: {good, ok, off}, tol: {good, ok}, cls: off -> 'good'|'ok'|'off', strip: bool, xToT } */
function render(container, res, o) {
  const VF = root.Vex.Flow;
  const W = o.width, bpb = res.bpb, bpl = Math.max(1, o.bpl);
  const trip = new Set(res.trip);
  const nFor = k => trip.has(k) ? 3 : res.grid === '4' ? 1 : res.grid === '8' ? 2 : 4;
  const byBeat = new Map();
  res.hits.forEach((h, idx) => {
    const n = nFor(h.k), slot = Math.min(n - 1, Math.round(h.q * n));
    if (!byBeat.has(h.k)) byBeat.set(h.k, []);
    byBeat.get(h.k).push({ idx, slot, labels: h.labels });
  });
  const bars = []; for (let k = res.A; k < res.B; k += bpb) bars.push(k);
  const systems = [];
  const perW = (W - 8) / bpl;
  for (let s = 0; s < bars.length; s += bpl) {
    const div = document.createElement('div');
    div.className = 'sysn';
    container.appendChild(div);
    const renderer = new VF.Renderer(div, VF.Renderer.Backends.SVG);
    const ctx = renderer.getContext();
    const svg = div.querySelector('svg');
    const sysBars = bars.slice(s, s + bpl);
    const anchors = [], notesOut = [], overlays = [], strip = [];
    let lineTop = 0, lineBottom = 0, endX = 0;
    sysBars.forEach((k0, j) => {
      const stave = new VF.Stave(4 + j * perW, STAVE_Y, perW);
      if (j === 0) {
        stave.addClef('percussion');
        if (s === 0) stave.addTimeSignature(bpb + '/4');
        stave.setMeasure(Math.floor((k0 - res.O) / bpb) + 1);
      }
      if (s + j === bars.length - 1) stave.setEndBarType(VF.Barline.type.END);
      stave.setContext(ctx).draw();
      lineTop = stave.getYForLine(0); lineBottom = stave.getYForLine(4);
      const notes = [], meta = [], tuplets = [];
      for (let b = 0; b < bpb; b++) {
        const k = k0 + b, n = nFor(k);
        const ev = beatEvents(byBeat.get(k) || [], n);
        const D = n === 3 ? D3 : n === 2 ? D2 : n === 1 ? D1 : D4;
        const beatNotes = [];
        ev.forEach(e => {
          let dur = D[e.len];
          const keys = e.rest || !e.labels.length ? ['b/4'] : e.labels.map(l => KEYS[l]);
          const isRest = e.rest || !e.labels.length;
          const note = new VF.StaveNote({ keys, duration: dur + (isRest ? 'r' : ''), stem_direction: 1, auto_stem: false });
          if (dur.endsWith('d')) VF.Dot.buildAndAttach([note], { all: true });
          if (!isRest) {
            let worst = 'good';
            e.hits.forEach(i => { const c = o.cls(res.hits[i].off); if (RANK[c] > RANK[worst]) worst = c; });
            const col = o.colors[worst];
            keys.forEach((_, i) => note.setKeyStyle(i, { fillStyle: col, strokeStyle: col }));
          }
          notes.push(note); beatNotes.push(note);
          meta.push({ k, slot: e.slot, n, hits: isRest ? [] : e.hits });
        });
        if (n === 3 && beatNotes.length > 1) tuplets.push(new VF.Tuplet(beatNotes, { num_notes: 3, notes_occupied: 2, ratioed: false }));
      }
      const beams = VF.Beam.generateBeams(notes, { stem_direction: 1, flat_beams: true, groups: [new VF.Fraction(1, 4)] });
      const voice = new VF.Voice({ num_beats: bpb, beat_value: 4 }).setMode(VF.Voice.Mode.SOFT).addTickables(notes);
      new VF.Formatter().joinVoices([voice]).formatToStave([voice], stave);
      voice.draw(ctx, stave);
      beams.forEach(bm => bm.setContext(ctx).draw());
      tuplets.forEach(t => t.setContext(ctx).draw());
      if (j === 0) anchors.push([o.xToT(k0), stave.getNoteStartX()]);
      notes.forEach((note, i) => {
        const m = meta[i];
        const x = note.getAbsoluteX() + 6;
        anchors.push([o.xToT(m.k + m.slot / m.n), x]);
        if (m.hits.length) {
          const g = note.getSVGElement ? note.getSVGElement() : null;
          notesOut.push({ el: g, hits: m.hits });
          overlays.push({ x, hits: m.hits });
          m.hits.forEach(hi => strip.push({ x, off: res.hits[hi].off, c: o.cls(res.hits[hi].off) }));
        }
      });
      endX = stave.getNoteEndX();
      anchors.push([o.xToT(k0 + bpb), endX]);
    });
    anchors.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    // timing strip under the staff
    const sTop = lineBottom + STRIP_GAP, sMid = sTop + STRIP_H / 2, sc = (STRIP_H / 2 - 3) / 50;
    const H = o.strip ? sTop + STRIP_H + 6 : lineBottom + 34;
    renderer.resize(W, H);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.style.width = '100%'; svg.style.height = 'auto';
    // theme: VexFlow paints black; make it follow the page ink colour
    svg.querySelectorAll('[fill="black"],[fill="#000"],[fill="#000000"]').forEach(e => e.setAttribute('fill', 'currentColor'));
    svg.querySelectorAll('[stroke="black"],[stroke="#000"],[stroke="#000000"],[stroke="#444"]').forEach(e => e.setAttribute('stroke', 'currentColor'));
    if (o.strip) {
      const x0 = 4 + 40, x1 = endX;
      svg.appendChild(el('rect', { class: 'lane', x: x0, y: sMid - o.tol.good * sc, width: Math.max(0, x1 - x0), height: 2 * o.tol.good * sc }));
      svg.appendChild(el('line', { class: 'zero', x1: x0, x2: x1, y1: sMid, y2: sMid }));
      const t1 = el('text', { class: 'lanelbl', x: 4, y: sTop + 9 }); t1.textContent = 'late'; svg.appendChild(t1);
      const t2 = el('text', { class: 'lanelbl', x: 4, y: sTop + STRIP_H - 1 }); t2.textContent = 'early'; svg.appendChild(t2);
      strip.forEach(p => svg.appendChild(el('circle', { class: 'ldot ' + p.c, cx: p.x, cy: sMid - Math.max(-50, Math.min(50, p.off)) * sc, r: 3 })));
    }
    overlays.forEach(ov => {
      const r = el('rect', { class: 'nhit', x: ov.x - 12, y: lineTop - 34, width: 24, height: lineBottom - lineTop + 48 });
      r.dataset.h = ov.hits[0]; svg.appendChild(r);
    });
    systems.push({ el: div, svg, W, H, anchors, t0: anchors[0][0], t1: anchors[anchors.length - 1][0], lineTop, lineBottom, bottom: o.strip ? sTop + STRIP_H : lineBottom, notes: notesOut });
  }
  return { kind: 'notes', systems, lerp, unlerp };
}

root.DrumNotation = { render, lerp, unlerp, KEYS };
})(typeof self !== 'undefined' ? self : this);
