// Turns a LibreDWG DwgDatabase (model space) into flat data for the viewer:
// stroke/fill groups per layer and colour, texts, and snap points.
export const KIND = { RAW: 0, POINT: 1, VERTEX: 2, INSERT: 3, CENTER: 4, MID: 5, QUAD: 6, INT: 7, PERP: 8, NEAR: 9 };
export const INK = -1; // ACI 7 / white / black: drawn in the page's ink colour

const TAU = Math.PI * 2;
const ACI = (() => {
  const t = new Array(256).fill(0xffffff);
  [0, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff, 0xff00ff, 0xffffff, 0x808080, 0xc0c0c0].forEach((c, i) => { t[i] = c; });
  const vals = [1, 1, 0.8, 0.8, 0.6, 0.6, 0.5, 0.5, 0.3, 0.3];
  for (let i = 10; i < 250; i++) {
    const h = Math.floor((i - 10) / 10) * 15, k = i % 10, v = vals[k], s = k % 2 ? 0.5 : 1;
    const f = n => { const q = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(q, 4 - q, 1)); };
    t[i] = (Math.round(f(5) * 255) << 16) | (Math.round(f(3) * 255) << 8) | Math.round(f(1) * 255);
  }
  [0x333333, 0x505050, 0x696969, 0x828282, 0xbebebe, 0xffffff].forEach((c, j) => { t[250 + j] = c; });
  return t;
})();
const norm = c => (c === 0xffffff || c === 0 || c == null) ? INK : c;
// DWG lineweight index -> 1/100 mm; -1 ByLayer, -2 ByBlock, -3 default
const LWT = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
const lwOf = v => (v >= 0 && v < 24) ? LWT[v] : v === 29 ? -1 : v === 30 ? -2 : -3;

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const Tm = (x, y) => [1, 0, 0, 1, x || 0, y || 0];
const Rm = a => [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
const Sm = (x, y) => [x, 0, 0, y, 0, 0];
const FLIP = [-1, 0, 0, 1, 0, 0];
const ocs = (m, e) => (e && e.extrusionDirection && e.extrusionDirection.z < -0.5) ? mul(m, FLIP) : m;

function arcPts(out, cx, cy, r, a0, a1, ccw) {
  let sw = a1 - a0;
  if (ccw) { while (sw <= 1e-12) sw += TAU; while (sw > TAU + 1e-9) sw -= TAU; }
  else { while (sw >= -1e-12) sw -= TAU; while (sw < -TAU - 1e-9) sw += TAU; }
  const n = Math.max(4, Math.min(144, Math.ceil(Math.abs(sw) / (Math.PI / 36))));
  for (let i = 0; i <= n; i++) { const a = a0 + sw * i / n; out.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
}
function bulgeTo(out, x1, y1, x2, y2, b) {
  if (!b) { out.push(x2, y2); return; }
  const th = 4 * Math.atan(b), dx = x2 - x1, dy = y2 - y1, ch = Math.hypot(dx, dy);
  if (!ch) return;
  const r = ch / (2 * Math.sin(th / 2)), h = r * Math.cos(th / 2);
  const cx = (x1 + x2) / 2 - dy / ch * h, cy = (y1 + y2) / 2 + dx / ch * h;
  const a0 = Math.atan2(y1 - cy, x1 - cx), rr = Math.abs(r);
  const n = Math.max(2, Math.min(90, Math.ceil(Math.abs(th) / (Math.PI / 36))));
  for (let i = 1; i <= n; i++) { const a = a0 + th * i / n; out.push(cx + rr * Math.cos(a), cy + rr * Math.sin(a)); }
}
function ellPts(out, cx, cy, mx, my, ratio, t0, t1, nz, ccw) {
  let sw = t1 - t0;
  if (ccw) { while (sw <= 1e-12) sw += TAU; while (sw > TAU + 1e-9) sw -= TAU; }
  else { while (sw >= -1e-12) sw -= TAU; while (sw < -TAU - 1e-9) sw += TAU; }
  const vx = -nz * my * ratio, vy = nz * mx * ratio;
  const n = Math.max(8, Math.min(144, Math.ceil(Math.abs(sw) / (Math.PI / 36))));
  for (let i = 0; i <= n; i++) { const t = t0 + sw * i / n, c = Math.cos(t), s = Math.sin(t); out.push(cx + mx * c + vx * s, cy + my * c + vy * s); }
}
function splinePts(cps, knots, p, w) {
  const n = cps.length, out = [];
  if (n < 2) return out;
  if (!(p >= 1) || !knots || knots.length !== n + p + 1 || !(knots[n] > knots[p])) { for (const c of cps) out.push(c.x, c.y); return out; }
  const lo = knots[p], hi = knots[n], N = Math.min(400, Math.max(16, n * 8));
  for (let i = 0; i <= N; i++) {
    const t = lo + (hi - lo) * i / N;
    let k = p; while (k < n - 1 && t >= knots[k + 1]) k++;
    const d = [];
    for (let j = 0; j <= p; j++) { const c = cps[j + k - p], ww = (w && w[j + k - p]) || c.weight || 1; d.push([c.x * ww, c.y * ww, ww]); }
    for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
      const ii = j + k - p, den = knots[ii + p - r + 1] - knots[ii], a = den ? (t - knots[ii]) / den : 0;
      d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1], (1 - a) * d[j - 1][2] + a * d[j][2]];
    }
    out.push(d[p][0] / d[p][2], d[p][1] / d[p][2]);
  }
  return out;
}

const uni = s => s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
const sym = s => s.replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoOkK]/g, '').replace(/%%%/g, '%');
export const cleanText = s => sym(uni(String(s ?? '')));
export const cleanMText = s => sym(uni(String(s ?? '')))
  .replace(/\\P/g, '\n').replace(/\\X/g, '\n')
  .replace(/\\S([^;]*?)[\^#/]([^;]*);/g, '$1/$2')
  .replace(/\\[ACcFfHhQqTtWwp][^;\\]*;/g, '')
  .replace(/\\[LlOoKkNn]/g, '').replace(/\\~/g, ' ')
  .replace(/\\([{}\\])/g, '\u0001$1').replace(/[{}]/g, '').replace(/\u0001(.)/g, '$1')
  .replace(/\n+$/g, '');
const apAlign = ap => { ap = (ap >= 1 && ap <= 9) ? ap : 1; return [(ap - 1) % 3, 3 - Math.floor((ap - 1) / 3)]; };

export function flatten(db) {
  const layers = [], li = new Map();
  const addLayer = (name, l) => {
    const ci = l ? Math.abs(l.colorIndex ?? 7) : 7;
    const rgb = l && l.color > 0 ? norm(l.color) : norm(ACI[ci]);
    li.set(name, layers.length);
    layers.push({ name, rgb, lw: l ? Math.max(0, lwOf(l.lineweight)) : 0, on: !(l && (l.off || l.frozen || (l.colorIndex ?? 0) < 0)), n: 0 });
    return layers.length - 1;
  };
  for (const l of db.tables?.LAYER?.entries || []) if (!li.has(l.name)) addLayer(l.name, l);
  const layerOf = name => li.get(name) ?? addLayer(name, null);

  const blocks = new Map(), blocksH = new Map();
  for (const b of db.tables?.BLOCK_RECORD?.entries || []) { blocks.set(String(b.name).toUpperCase(), b); blocksH.set(b.handle, b); }
  const msb = blocks.get('*MODEL_SPACE');
  let top = msb ? db.entities.filter(e => e.ownerBlockRecordSoftId === msb.handle) : [];
  if (!top.length) top = msb?.entities?.length ? msb.entities : db.entities.filter(e => !e.isInPaperSpace);

  const G = new Map();
  const grp = (layer, rgb, kind, lw = 0) => { const k = layer + ':' + rgb + ':' + kind + ':' + lw; let g = G.get(k); if (!g) { g = { layer, rgb, kind, lw, d: [] }; G.set(k, g); } return g; };
  let budget = 16e6, truncated = false;
  const poly = (g, m, pts, close) => {
    if (pts.length < 4) return;
    if (budget <= 0) { truncated = true; return; }
    budget -= pts.length;
    const d = g.d;
    for (let i = 0; i < pts.length; i += 2) { const x = pts[i], y = pts[i + 1]; d.push(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]); }
    if (close) d.push(m[0] * pts[0] + m[2] * pts[1] + m[4], m[1] * pts[0] + m[3] * pts[1] + m[5]);
    d.push(NaN, NaN);
  };
  const SX = [], SY = [], SZ = [], SK = [], SL = [], SR = [], SC = [], refs = [];
  const snap = (m, x, y, z, k, layer, ref, rgb) => {
    SX.push(m[0] * x + m[2] * y + m[4]); SY.push(m[1] * x + m[3] * y + m[5]);
    SZ.push(z); SK.push(k); SL.push(layer); SR.push(ref ?? -1); SC.push(rgb ?? INK);
  };
  const texts = [];
  const addText = (m, x, y, h, rot, wf, s, ha, va, layer, rgb, ls, noSearch) => {
    if (!s || !(h > 0)) return;
    const dx = Math.cos(rot), dy = Math.sin(rot);
    texts.push({
      x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5],
      h: h * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])),
      r: Math.atan2(m[1] * dx + m[3] * dy, m[0] * dx + m[2] * dy),
      w: wf > 0 ? wf : 1, s, ha, va, l: layer, c: rgb, ls: ls || 1, q: noSearch ? 0 : 1
    });
  };
  const textBase = (tb, m, layer, rgb, q) => {
    const align = (tb.halign || tb.valign) && tb.halign !== 3 && tb.halign !== 5;
    const p = (align && tb.endPoint) ? tb.endPoint : tb.startPoint;
    if (!p) return;
    let ha = tb.halign || 0, va = tb.valign || 0;
    if (ha === 4) { ha = 1; va = 2; }
    if (ha > 2) ha = 0;
    addText(ocs(m, tb), p.x, p.y, tb.textHeight, tb.rotation || 0, tb.xScale, cleanText(tb.text), ha, va, layer, rgb, 1, q);
  };
  const skipped = {};
  const polyCCW = (g, m, pts) => {
    let a = 0;
    for (let i = 0, n = pts.length; i < n; i += 2) { const j = (i + 2) % n; a += pts[i] * pts[j + 1] - pts[j] * pts[i + 1]; }
    if (a * (m[0] * m[3] - m[1] * m[2]) < 0) { const r = []; for (let i = pts.length - 2; i >= 0; i -= 2) r.push(pts[i], pts[i + 1]); pts = r; }
    poly(g, m, pts, true);
  };
  const unit = (x1, y1, x2, y2) => { const L = Math.hypot(x2 - x1, y2 - y1); return L ? [(x2 - x1) / L, (y2 - y1) / L] : null; };
  const wideRec = (g, m, v, nseg, W0, W1, closed) => {
    const n = v.length, info = [];
    for (let i = 0; i < nseg; i++) {
      const a = v[i], b = v[(i + 1) % n], h0 = W0(i) / 2, h1 = W1(i) / 2, P = [a.x, a.y];
      if (a.bulge) bulgeTo(P, a.x, a.y, b.x, b.y, a.bulge); else P.push(b.x, b.y);
      const k = P.length / 2, Ls = [0];
      for (let j = 1; j < k; j++) Ls.push(Ls[j - 1] + Math.hypot(P[2 * j] - P[2 * j - 2], P[2 * j + 1] - P[2 * j - 1]));
      const tot = Ls[k - 1] || 1;
      if (h0 > 0 || h1 > 0) for (let j = 1; j < k; j++) {
        const x1 = P[2 * j - 2], y1 = P[2 * j - 1], x2 = P[2 * j], y2 = P[2 * j + 1], u = unit(x1, y1, x2, y2);
        if (!u) continue;
        const nx = -u[1], ny = u[0], ha = h0 + (h1 - h0) * Ls[j - 1] / tot, hb = h0 + (h1 - h0) * Ls[j] / tot;
        polyCCW(g, m, [x1 + nx * ha, y1 + ny * ha, x2 + nx * hb, y2 + ny * hb, x2 - nx * hb, y2 - ny * hb, x1 - nx * ha, y1 - ny * ha]);
      }
      info.push({ d0: k > 1 ? unit(P[0], P[1], P[2], P[3]) : null, d1: k > 1 ? unit(P[2 * k - 4], P[2 * k - 3], P[2 * k - 2], P[2 * k - 1]) : null, h0, h1, ex: P[2 * k - 2], ey: P[2 * k - 1] });
    }
    for (let i = 0, joins = closed ? nseg : nseg - 1; i < joins; i++) {
      const s1 = info[i], s2 = info[(i + 1) % nseg], h = Math.min(s1.h1, s2.h0);
      if (!(h > 0) || !s1.d1 || !s2.d0) continue;
      const [ax, ay] = s1.d1, [bx, by] = s2.d0, cr = ax * by - ay * bx;
      if (Math.abs(cr) < 1e-9) continue;
      const sg = cr > 0 ? -1 : 1, vx = s1.ex, vy = s1.ey, n1x = -ay, n1y = ax, n2x = -by, n2y = bx, dot = n1x * n2x + n1y * n2y;
      const p1x = vx + sg * n1x * h, p1y = vy + sg * n1y * h, p2x = vx + sg * n2x * h, p2y = vy + sg * n2y * h;
      if (1 + dot > 0.12) { const q = h / (1 + dot); polyCCW(g, m, [vx, vy, p1x, p1y, vx + sg * (n1x + n2x) * q, vy + sg * (n1y + n2y) * q, p2x, p2y]); }
      else polyCCW(g, m, [vx, vy, p1x, p1y, p2x, p2y]);
    }
  };
  let patBudget = 600000; // pattern segments for the whole drawing
  const XL = [];
  const PG = []; // one group per pattern hatch, so each can be culled and skipped when too dense
  const Z = (cx, z) => cx.zo + cx.zs * (z || 0);
  // exact geometry for object snaps (Float64, world coordinates): straight segments and true arcs
  const GX1 = [], GY1 = [], GX2 = [], GY2 = [], GZ1 = [], GZ2 = [], GL = [], GF = [];
  const AX = [], AY = [], AR = [], AS = [], AW = [], AZ = [], AL = [];
  let geoBudget = 700000;
  const segRec = (m, x1, y1, z1, x2, y2, z2, layer, f) => {
    if (geoBudget-- <= 0) return;
    GX1.push(m[0] * x1 + m[2] * y1 + m[4]); GY1.push(m[1] * x1 + m[3] * y1 + m[5]);
    GX2.push(m[0] * x2 + m[2] * y2 + m[4]); GY2.push(m[1] * x2 + m[3] * y2 + m[5]);
    GZ1.push(z1); GZ2.push(z2); GL.push(layer); GF.push(f);
  };
  const ptsRec = (m, pts, z, layer) => { for (let i = 2; i < pts.length; i += 2) segRec(m, pts[i - 2], pts[i - 1], z, pts[i], pts[i + 1], z, layer, 0); };
  const arcRec = (m, cx0, cy0, r, a0, sw, z, layer) => {
    const a = m[0], b = m[1], c = m[2], d = m[3], s1 = Math.hypot(a, b), s2 = Math.hypot(c, d);
    if (Math.abs(a * c + b * d) > 1e-9 * s1 * s2 || Math.abs(s1 - s2) > 1e-9 * s1) { const pts = []; arcPts(pts, cx0, cy0, r, a0, a0 + sw, sw > 0); ptsRec(m, pts, z, layer); return; }
    if (geoBudget-- <= 0) return;
    const phi = Math.atan2(b, a);
    AX.push(a * cx0 + c * cy0 + m[4]); AY.push(b * cx0 + d * cy0 + m[5]); AR.push(r * s1); AZ.push(z); AL.push(layer);
    if (a * d - b * c > 0) { AS.push(a0 + phi); AW.push(sw); } else { AS.push(phi - a0); AW.push(-sw); }
  };
  const bulgeRec = (m, x1, y1, x2, y2, bl, z, layer) => {
    const th = 4 * Math.atan(bl), dx = x2 - x1, dy = y2 - y1, ch = Math.hypot(dx, dy);
    if (!ch) return;
    const r = ch / (2 * Math.sin(th / 2)), h = r * Math.cos(th / 2);
    const cx0 = (x1 + x2) / 2 - dy / ch * h, cy0 = (y1 + y2) / 2 + dx / ch * h;
    arcRec(m, cx0, cy0, Math.abs(r), Math.atan2(y1 - cy0, x1 - cx0), th, z, layer);
  };

  const ent = (e, cx) => {
    if (!e || e.isVisible === false) return;
    const t = e.type;
    const layer = ((e.layer === '0' || !e.layer) && cx.layer != null) ? cx.layer : layerOf(e.layer || '0');
    const ci = e.colorIndex ?? 256;
    const rgb = ci === 256 ? layers[layer].rgb : ci === 0 ? cx.color : (e.color != null && e.color >= 0 ? norm(e.color) : norm(ACI[ci]));
    const m = cx.m, top = cx.depth === 0;
    let lw = lwOf(e.lineweight ?? 29);
    if (lw === -1) lw = layers[layer].lw; else if (lw === -2) lw = cx.lw || 0;
    if (lw < 0) lw = 0;
    if (top) layers[layer].n++;
    switch (t) {
      case 'LINE': {
        const a = e.startPoint, b = e.endPoint;
        poly(grp(layer, rgb, 0, lw), m, [a.x, a.y, b.x, b.y]);
        if (!cx.dim && !cx.nogeo) segRec(m, a.x, a.y, Z(cx, a.z), b.x, b.y, Z(cx, b.z), layer, 1);
        if (top) { snap(m, a.x, a.y, Z(cx, a.z), KIND.VERTEX, layer, -1, rgb); snap(m, b.x, b.y, Z(cx, b.z), KIND.VERTEX, layer, -1, rgb); }
        break;
      }
      case 'LWPOLYLINE': case 'POLYLINE2D': case 'POLYLINE3D': {
        const is3 = t === 'POLYLINE3D';
        // LWPOLYLINE keeps DWG flags: 512 closed, 16 has bulges, 32 has widths; POLYLINE2D/3D: 1 closed, 16/64 mesh/polyface
        if (t === 'POLYLINE2D' && (e.flag & 80)) break;
        const closedF = t === 'LWPOLYLINE' ? !!(e.flag & 512) : !!closedF;
        const v = (e.vertices || []).filter(p => !(p.flag & 16));
        if (!v.length) break;
        const mm = is3 ? m : ocs(m, e), pts = [v[0].x, v[0].y];
        for (let i = 1; i < v.length; i++) bulgeTo(pts, v[i - 1].x, v[i - 1].y, v[i].x, v[i].y, is3 ? 0 : v[i - 1].bulge);
        const last = v[v.length - 1];
        if (closedF && v.length > 2) bulgeTo(pts, last.x, last.y, v[0].x, v[0].y, is3 ? 0 : last.bulge);
        poly(grp(layer, rgb, 0, lw), mm, pts);
        if (!is3) {
          // wide polylines are drawn filled, as AutoCAD does (arrows, thick outlines)
          const cw = t === 'LWPOLYLINE' ? (+e.constantWidth || 0) : 0, n = v.length, nseg = closedF && n > 2 ? n : n - 1;
          const W0 = i => cw || (v[i].startWidth ?? e.startWidth ?? 0) || 0, W1 = i => cw || (v[i].endWidth ?? e.endWidth ?? 0) || 0;
          let wide = false;
          for (let i = 0; i < nseg && !wide; i++) wide = W0(i) > 0 || W1(i) > 0;
          if (wide) wideRec(grp(layer, rgb, 4), mm, v, nseg, W0, W1, closedF && n > 2);
        }
        if (!cx.dim && !cx.nogeo) {
          const zz = p => is3 ? Z(cx, p.z) : Z(cx, e.elevation || p.z || 0), n = v.length, segs = closedF && n > 2 ? n : n - 1;
          for (let i = 0; i < segs; i++) {
            const p1 = v[i], p2 = v[(i + 1) % n], bl = is3 ? 0 : p1.bulge;
            if (bl) bulgeRec(mm, p1.x, p1.y, p2.x, p2.y, bl, zz(p1), layer);
            else segRec(mm, p1.x, p1.y, zz(p1), p2.x, p2.y, zz(p2), layer, 1);
          }
        }
        if (top) for (const p of v) snap(mm, p.x, p.y, is3 ? Z(cx, p.z) : Z(cx, e.elevation || p.z || 0), KIND.VERTEX, layer, -1, rgb);
        break;
      }
      case 'CIRCLE': case 'ARC': {
        const mm = ocs(m, e), c = e.center, pts = [];
        if (t === 'CIRCLE') arcPts(pts, c.x, c.y, e.radius, 0, TAU, true);
        else arcPts(pts, c.x, c.y, e.radius, e.startAngle, e.endAngle, true);
        poly(grp(layer, rgb, 0, lw), mm, pts);
        if (!cx.dim && !cx.nogeo) {
          let sw = t === 'CIRCLE' ? TAU : e.endAngle - e.startAngle;
          while (sw <= 1e-12) sw += TAU;
          while (sw > TAU + 1e-9) sw -= TAU;
          arcRec(mm, c.x, c.y, e.radius, t === 'CIRCLE' ? 0 : e.startAngle, sw, Z(cx, c.z), layer);
        }
        if (top) {
          snap(mm, c.x, c.y, Z(cx, c.z), KIND.CENTER, layer, -1, rgb);
          if (t === 'ARC') { snap(mm, pts[0], pts[1], Z(cx, c.z), KIND.VERTEX, layer, -1, rgb); snap(mm, pts[pts.length - 2], pts[pts.length - 1], Z(cx, c.z), KIND.VERTEX, layer, -1, rgb); }
        }
        break;
      }
      case 'ELLIPSE': {
        const c = e.center, M = e.majorAxisEndPoint, nz = e.extrusionDirection && e.extrusionDirection.z < -0.5 ? -1 : 1, pts = [];
        ellPts(pts, c.x, c.y, M.x, M.y, e.axisRatio || 1, e.startAngle || 0, e.endAngle || TAU, nz, true);
        poly(grp(layer, rgb, 0, lw), m, pts);
        if (!cx.dim && !cx.nogeo) ptsRec(m, pts, Z(cx, c.z), layer);
        if (top) snap(m, c.x, c.y, Z(cx, c.z), KIND.CENTER, layer, -1, rgb);
        break;
      }
      case 'SPLINE': {
        const cps = e.controlPoints || [];
        const pts = cps.length >= 2 ? splinePts(cps, e.knots, e.degree, e.weights) : [];
        if (pts.length < 4) for (const p of e.fitPoints || []) pts.push(p.x, p.y);
        poly(grp(layer, rgb, 0, lw), m, pts);
        if (!cx.dim && !cx.nogeo) ptsRec(m, pts, NaN, layer);
        if (top && pts.length >= 4) { snap(m, pts[0], pts[1], NaN, KIND.VERTEX, layer, -1, rgb); snap(m, pts[pts.length - 2], pts[pts.length - 1], NaN, KIND.VERTEX, layer, -1, rgb); }
        break;
      }
      case 'POINT': {
        const p = e.position;
        if (!cx.dim) snap(m, p.x, p.y, Z(cx, p.z), KIND.POINT, layer, -1, rgb);
        break;
      }
      case 'TEXT': textBase(e, m, layer, rgb, cx.dim); break;
      case 'MTEXT': {
        const p = e.insertionPoint, d = e.direction;
        const rot = d && (d.x || d.y) ? Math.atan2(d.y, d.x) : (e.rotation || 0);
        const [ha, va] = apAlign(e.attachmentPoint);
        addText(m, p.x, p.y, e.textHeight, rot, 1, cleanMText(e.text), ha, va, layer, rgb, e.lineSpacing, cx.dim);
        break;
      }
      case 'INSERT': {
        const b = blocks.get(String(e.name || '').toUpperCase());
        const mm = ocs(m, e), ip = e.insertionPoint || { x: 0, y: 0, z: 0 };
        const sx = e.xScale || 1, sy = e.yScale || 1, sz = e.zScale || 1;
        const rows = Math.max(1, e.rowCount || 1), cols = Math.max(1, e.columnCount || 1);
        if (b && b.entities && cx.depth < 12 && rows * cols <= 400) {
          const bp = b.basePoint || { x: 0, y: 0, z: 0 };
          const base = mul(mm, mul(Tm(ip.x, ip.y), Rm(e.rotation || 0))), tail = mul(Sm(sx, sy), Tm(-bp.x, -bp.y));
          const sub = { zo: Z(cx, ip.z) - cx.zs * sz * (bp.z || 0), zs: cx.zs * sz, layer, color: rgb, lw, depth: cx.depth + 1, dim: cx.dim, nogeo: cx.nogeo };
          for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
            sub.m = mul(mul(base, Tm(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0))), tail);
            for (const be of b.entities) if (be.type !== 'ATTDEF') ent(be, sub);
          }
        }
        let ref = -1;
        if (top) {
          ref = refs.length;
          refs.push({ name: String(e.name || ''), at: (e.attribs || []).map(a => [a.tag || a.attrTag || '', cleanText(a.text?.text)]).filter(a => a[1]) });
          snap(mm, ip.x, ip.y, Z(cx, ip.z), KIND.INSERT, layer, ref, rgb);
        }
        for (const a of e.attribs || []) {
          if (!a || (a.flags & 1) || !a.text) continue;
          const al = (a.layer === '0' && cx.layer != null) ? cx.layer : layerOf(a.layer || '0');
          const ac = a.colorIndex ?? 256;
          const argb = ac === 256 ? layers[al].rgb : ac === 0 ? cx.color : (a.color != null && a.color >= 0 ? norm(a.color) : norm(ACI[ac]));
          if (a.mtextFlag && a.mtext?.text) {
            const [ha, va] = apAlign(a.mtext.attachmentPoint);
            addText(m, a.mtext.insertionPoint.x, a.mtext.insertionPoint.y, a.mtext.textHeight || a.text.textHeight, a.mtext.rotation || 0, 1, cleanMText(a.mtext.text), ha, va, al, argb, 1);
          } else textBase(a.text, m, al, argb, false);
        }
        break;
      }
      case 'DIMENSION': {
        const b = blocks.get(String(e.name || '').toUpperCase());
        if (b && b.entities && cx.depth < 12) {
          const sub = { m, zo: cx.zo, zs: cx.zs, layer, color: rgb, lw, depth: cx.depth + 1, dim: true };
          for (const be of b.entities) ent(be, sub);
        }
        break;
      }
      case 'ACAD_TABLE': {
        const b = blocksH.get(e.blockRecordHandle);
        if (b && b.entities && cx.depth < 12) {
          const sub = { m, zo: cx.zo, zs: cx.zs, layer, color: rgb, lw, depth: cx.depth + 1, dim: cx.dim, nogeo: true };
          for (const be of b.entities) ent(be, sub);
        }
        break;
      }
      case 'HATCH': {
        const mm = ocs(m, e), loops = [];
        for (const p of e.boundaryPaths || []) { const pts = hatchPath(p); if (pts.length >= 6) loops.push(pts); }
        if (e.solidFill === 1 || e.gradientFlag === 1) { const g = grp(layer, rgb, 1); for (const l of loops) poly(g, mm, l, true); }
        else if (patBudget > 0 && loops.length && (e.definitionLines || []).length) {
          // pattern hatch: real pattern lines clipped to the boundary, as AutoCAD shows them
          const r = hatchLines(loops, e.definitionLines);
          if (r) {
            const sp = r.sp * Math.sqrt(Math.abs(mm[0] * mm[3] - mm[1] * mm[2])), segs = r.segs;
            let g;
            if (PG.length < 3000) { g = { layer, rgb, kind: 3, d: [], sp }; PG.push(g); }
            else { g = grp(layer, rgb, 3); g.sp = Math.min(g.sp ?? Infinity, sp); }
            patBudget -= segs.length / 4;
            for (let i = 0; i < segs.length; i += 4) poly(g, mm, [segs[i], segs[i + 1], segs[i + 2], segs[i + 3]]);
          }
          else skipped['плотная штриховка'] = (skipped['плотная штриховка'] || 0) + 1;
        }
        break;
      }
      case 'SOLID': case 'TRACE': {
        const mm = ocs(m, e), a = e.corner1, b = e.corner2, c = e.corner3, d = e.corner4 || e.corner3;
        if (a && b && c) poly(grp(layer, rgb, 1), mm, [a.x, a.y, b.x, b.y, d.x, d.y, c.x, c.y], true);
        break;
      }
      case '3DFACE': {
        const cs = [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3].filter(Boolean), pts = [];
        for (const p of cs) pts.push(p.x, p.y);
        poly(grp(layer, rgb, 0, lw), m, pts, true);
        break;
      }
      case 'LEADER': {
        const pts = [];
        for (const p of e.vertices || []) pts.push(p.x, p.y);
        poly(grp(layer, rgb, 0, lw), m, pts);
        break;
      }
      case 'MULTILEADER': {
        const g = grp(layer, rgb, 0, lw);
        for (const sec of e.leaderSections || []) {
          const lp = sec.lastLeaderLinePoint;
          for (const ll of sec.leaderLines || []) {
            const pts = [];
            for (const p of ll.vertices || []) pts.push(p.x, p.y);
            if (lp) pts.push(lp.x, lp.y);
            poly(g, m, pts);
          }
          const dv = sec.doglegVector, dl = sec.doglegLength ?? 0;
          if (lp && dv && e.doglegEnabled !== false && dl) poly(g, m, [lp.x, lp.y, lp.x + dv.x * dl, lp.y + dv.y * dl]);
        }
        if (e.textContent && e.textAnchor) {
          const d = e.textDirection, [ha, va] = apAlign(e.textAttachmentPoint);
          addText(m, e.textAnchor.x, e.textAnchor.y, e.textHeight || 2.5, d && (d.x || d.y) ? Math.atan2(d.y, d.x) : (e.textRotation || 0), 1, cleanMText(e.textContent), ha, va, layer, rgb, e.textLineSpacingFactor);
        }
        break;
      }
      case 'XLINE': case 'RAY': {
        // infinite lines: drawn once the drawing's size is known
        const p = e.firstPoint, u = e.unitDirection;
        if (!p || !u) break;
        const ux = m[0] * u.x + m[2] * u.y, uy = m[1] * u.x + m[3] * u.y, L = Math.hypot(ux, uy);
        if (!L) break;
        XL.push({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5], z: Z(cx, p.z), dx: ux / L, dy: uy / L, ray: t === 'RAY', layer, rgb, lw, geo: !cx.dim && !cx.nogeo });
        break;
      }
      case 'ATTDEF': case 'VIEWPORT': break;
      default: skipped[t] = (skipped[t] || 0) + 1;
    }
  };

  const hatchPath = p => {
    const out = [];
    if (p.vertices) {
      const v = p.vertices;
      if (!v.length) return out;
      out.push(v[0].x, v[0].y);
      for (let i = 1; i < v.length; i++) bulgeTo(out, v[i - 1].x, v[i - 1].y, v[i].x, v[i].y, p.hasBulge ? v[i - 1].bulge : 0);
      const l = v[v.length - 1];
      bulgeTo(out, l.x, l.y, v[0].x, v[0].y, p.hasBulge ? l.bulge : 0);
      return out;
    }
    for (const ed of p.edges || []) {
      if (ed.type === 1) out.push(ed.start.x, ed.start.y, ed.end.x, ed.end.y);
      else if (ed.type === 2) {
        const ccw = ed.isCCW !== false;
        arcPts(out, ed.center.x, ed.center.y, ed.radius, ccw ? ed.startAngle : -ed.startAngle, ccw ? ed.endAngle : -ed.endAngle, ccw);
      } else if (ed.type === 3) {
        const ccw = ed.isCCW !== false;
        ellPts(out, ed.center.x, ed.center.y, ed.end.x, ed.end.y, ed.lengthOfMinorAxis || 1, ccw ? ed.startAngle : -ed.startAngle, ccw ? ed.endAngle : -ed.endAngle, 1, ccw);
      } else if (ed.type === 4) {
        const s = (ed.controlPoints || []).length >= 2 ? splinePts(ed.controlPoints, ed.knots, ed.degree) : [];
        if (s.length < 4) for (const q of ed.fitDatum || []) s.push(q.x, q.y);
        for (const q of s) out.push(q);
      }
    }
    return out;
  };

  const root = { m: [1, 0, 0, 1, 0, 0], zo: 0, zs: 1, layer: null, color: INK, depth: 0, dim: false };
  for (const e of top) { try { ent(e, root); } catch (err) { skipped['ошибка ' + e.type] = (skipped['ошибка ' + e.type] || 0) + 1; } }

  // Robust extents: ignore stray objects far from the drawing.
  const xs = [], ys = [];
  const take = (x, y) => { if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); } };
  const vis = i => layers[i].on;
  for (let pass = 0; pass < 2 && !xs.length; pass++) {
    const ok = i => pass === 1 || vis(i);
    for (let i = 0; i < SX.length; i++) if (SK[i] !== KIND.INSERT && ok(SL[i])) take(SX[i], SY[i]);
    for (const g of G.values()) { if (g.kind === 3 || !ok(g.layer)) continue; const st = Math.max(2, (Math.ceil(g.d.length / 40000) * 2)); for (let i = 0; i < g.d.length; i += st) take(g.d[i], g.d[i + 1]); }
    for (const t of texts) if (ok(t.l)) take(t.x, t.y);
  }
  const box = robustBox(xs, ys);
  const ox = Math.round((box[0] + box[2]) / 2), oy = Math.round((box[1] + box[3]) / 2);
  const span = 50 * Math.max(box[2] - box[0], box[3] - box[1], 1);
  for (const q of XL) {
    const x1 = q.ray ? q.x : q.x - q.dx * span, y1 = q.ray ? q.y : q.y - q.dy * span, x2 = q.x + q.dx * span, y2 = q.y + q.dy * span;
    grp(q.layer, q.rgb, 0, q.lw).d.push(x1, y1, x2, y2, NaN, NaN);
    if (q.geo) segRec([1, 0, 0, 1, 0, 0], x1, y1, q.z, x2, y2, q.z, q.layer, 0);
  }

  const groups = [];
  for (const g of [...G.values(), ...PG]) {
    if (!g.d.length) continue;
    const f = new Float32Array(g.d.length);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < g.d.length; i += 2) {
      const x = g.d[i] - ox, y = g.d[i + 1] - oy;
      f[i] = x; f[i + 1] = y;
      if (x === x) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    groups.push({ layer: g.layer, rgb: g.rgb, kind: g.kind, lw: g.lw || 0, d: f, b: [x0, y0, x1, y1], sp: g.sp || 0 });
  }
  for (const t of texts) { t.x -= ox; t.y -= oy; }
  const geo = {
    sx1: Float64Array.from(GX1), sy1: Float64Array.from(GY1), sx2: Float64Array.from(GX2), sy2: Float64Array.from(GY2),
    sz1: Float64Array.from(GZ1), sz2: Float64Array.from(GZ2), sl: Uint32Array.from(GL), sf: Uint8Array.from(GF),
    ax: Float64Array.from(AX), ay: Float64Array.from(AY), ar: Float64Array.from(AR), as: Float64Array.from(AS), aw: Float64Array.from(AW), az: Float64Array.from(AZ), al: Uint32Array.from(AL)
  };
  geo.grid = buildGrid(geo, box);
  return {
    layers, groups, texts, refs, origin: [ox, oy], box: [box[0] - ox, box[1] - oy, box[2] - ox, box[3] - oy],
    snaps: { x: Float64Array.from(SX), y: Float64Array.from(SY), z: Float64Array.from(SZ), k: Uint8Array.from(SK), l: Uint32Array.from(SL), r: Int32Array.from(SR), c: Int32Array.from(SC) },
    geo, lwdisplay: !!(db.header && db.header.LWDISPLAY), pd: { mode: +(db.header && db.header.PDMODE) || 0, size: +(db.header && db.header.PDSIZE) || 0 },
    stats: { top: top.length, skipped, truncated, geoFull: geoBudget <= 0 }
  };
}

// Uniform grid over the snap geometry: cell -> items (segments first, then arcs). Items spanning too many cells go to 'big'.
function buildGrid(g, box) {
  const nS = g.sx1.length, nA = g.ax.length, nI = nS + nA;
  const bw = Math.max(box[2] - box[0], 1e-6), bh = Math.max(box[3] - box[1], 1e-6);
  const x0 = box[0] - bw * 0.5, y0 = box[1] - bh * 0.5, N = Math.max(8, Math.min(512, Math.ceil(Math.sqrt(nI / 2))));
  const cw = bw * 2 / N, ch = bh * 2 / N;
  const cx = v => Math.min(N - 1, Math.max(0, Math.floor((v - x0) / cw))), cy = v => Math.min(N - 1, Math.max(0, Math.floor((v - y0) / ch)));
  const rng = i => {
    if (i < nS) return [cx(Math.min(g.sx1[i], g.sx2[i])), cy(Math.min(g.sy1[i], g.sy2[i])), cx(Math.max(g.sx1[i], g.sx2[i])), cy(Math.max(g.sy1[i], g.sy2[i]))];
    const j = i - nS, r = g.ar[j];
    return [cx(g.ax[j] - r), cy(g.ay[j] - r), cx(g.ax[j] + r), cy(g.ay[j] + r)];
  };
  const count = new Uint32Array(N * N + 1), big = [];
  for (let i = 0; i < nI; i++) {
    const [a, b, c, d] = rng(i);
    if ((c - a + 1) * (d - b + 1) > 1024) { big.push(i); continue; }
    for (let y = b; y <= d; y++) for (let x = a; x <= c; x++) count[y * N + x + 1]++;
  }
  for (let k = 1; k <= N * N; k++) count[k] += count[k - 1];
  const start = count.slice(), fill = count.slice(0, N * N), items = new Uint32Array(count[N * N]);
  for (let i = 0; i < nI; i++) {
    const [a, b, c, d] = rng(i);
    if ((c - a + 1) * (d - b + 1) > 1024) continue;
    for (let y = b; y <= d; y++) for (let x = a; x <= c; x++) items[fill[y * N + x]++] = i;
  }
  return { x0, y0, cw, ch, n: N, start, items, big: Uint32Array.from(big) };
}

// Pattern lines of one hatch, clipped to its loops with the odd-parity rule.
// Returns flat [x1,y1,x2,y2,...] in the hatch's own coordinates, or null when too dense to draw.
function hatchLines(loops, defs, cap = 60000) {
  const E = [];
  for (const L of loops) { const n = L.length / 2; for (let i = 0; i < n; i++) { const j = (i + 1) % n; E.push(L[2 * i], L[2 * i + 1], L[2 * j], L[2 * j + 1]); } }
  const out = [];
  let spMin = Infinity;
  for (const d of defs) {
    const ux = Math.cos(d.angle || 0), uy = Math.sin(d.angle || 0), nx = -uy, ny = ux;
    let ox = d.offset ? d.offset.x : 0, oy = d.offset ? d.offset.y : 0, sp = ox * nx + oy * ny;
    if (!(Math.abs(sp) > 1e-9)) continue;
    if (sp < 0) { ox = -ox; oy = -oy; sp = -sp; }
    const bx = d.base ? d.base.x : 0, by = d.base ? d.base.y : 0, b0 = bx * nx + by * ny;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < E.length; i += 2) { const q = E[i] * nx + E[i + 1] * ny; if (q < lo) lo = q; if (q > hi) hi = q; }
    const k0 = Math.ceil((lo - b0) / sp), k1 = Math.floor((hi - b0) / sp), nk = k1 - k0 + 1;
    if (nk <= 0) continue;
    if (nk > 5000) return null;
    spMin = Math.min(spMin, sp);
    const bk = Array.from({ length: nk }, () => []);
    for (let i = 0; i < E.length; i += 4) {
      const ax = E[i], ay = E[i + 1], cx = E[i + 2], cy = E[i + 3], pa = ax * nx + ay * ny, pc = cx * nx + cy * ny;
      if (pa === pc) continue;
      const ka = Math.max(k0, Math.ceil((Math.min(pa, pc) - b0) / sp)), kb = Math.min(k1, Math.ceil((Math.max(pa, pc) - b0) / sp) - 1);
      for (let k = ka; k <= kb; k++) { const f = (b0 + k * sp - pa) / (pc - pa); bk[k - k0].push((ax + f * (cx - ax)) * ux + (ay + f * (cy - ay)) * uy); }
    }
    const dl = d.dashLengths || [], per = dl.reduce((s, v) => s + Math.abs(v), 0), dot = sp * 0.04;
    for (let k = k0; k <= k1; k++) {
      const ts = bk[k - k0];
      if (ts.length < 2) continue;
      ts.sort((a, b) => a - b);
      const c = b0 + k * sp, qx = nx * c, qy = ny * c, t00 = (bx + k * ox) * ux + (by + k * oy) * uy;
      const seg = (a, b) => out.push(qx + ux * a, qy + uy * a, qx + ux * b, qy + uy * b);
      for (let j = 0; j + 1 < ts.length; j += 2) {
        const ta = ts[j], tb = ts[j + 1];
        if (!(tb > ta)) continue;
        if (!dl.length || !(per > 1e-12)) seg(ta, tb);
        else {
          if ((tb - ta) / per * dl.length > cap) return null;
          let t = t00 + Math.floor((ta - t00) / per) * per;
          while (t < tb) {
            for (const len of dl) {
              if (len > 0) { const a = Math.max(t, ta), b = Math.min(t + len, tb); if (b > a) seg(a, b); }
              else if (len === 0 && t >= ta && t < tb) seg(t, Math.min(t + dot, tb));
              t += Math.abs(len);
              if (t >= tb) break;
            }
          }
        }
        if (out.length / 4 > cap) return null;
      }
    }
  }
  return out.length ? { segs: out, sp: spMin } : null;
}

function robustBox(xs, ys) {
  if (!xs.length) return [-50, -50, 50, 50];
  // full extent, but cut off stray objects lying far outside the bulk of the drawing
  const ax = (v) => {
    const a = Float64Array.from(v).sort(), q = p => a[Math.min(a.length - 1, Math.max(0, Math.round(p * (a.length - 1))))];
    const c0 = q(0.002), c1 = q(0.998), w = Math.max(c1 - c0, 1e-6);
    let lo = Math.max(a[0], c0 - w / 2), hi = Math.min(a[a.length - 1], c1 + w / 2);
    if (hi - lo < 1e-6) { lo -= 5; hi += 5; }
    return [lo, hi];
  };
  const [x0, x1] = ax(xs), [y0, y1] = ax(ys);
  return [x0, y0, x1, y1];
}
