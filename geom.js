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

// Placement of a block or of an object's own plane in the world, as AutoCAD does it: a 3D affine map, row by row,
// world = M · (x, y, z, 1). A block turned in 3D or an object drawn in a tilted plane lands where AutoCAD puts it, height included.
const M3 = (m, n) => [
  m[0] * n[0] + m[1] * n[4] + m[2] * n[8], m[0] * n[1] + m[1] * n[5] + m[2] * n[9], m[0] * n[2] + m[1] * n[6] + m[2] * n[10], m[0] * n[3] + m[1] * n[7] + m[2] * n[11] + m[3],
  m[4] * n[0] + m[5] * n[4] + m[6] * n[8], m[4] * n[1] + m[5] * n[5] + m[6] * n[9], m[4] * n[2] + m[5] * n[6] + m[6] * n[10], m[4] * n[3] + m[5] * n[7] + m[6] * n[11] + m[7],
  m[8] * n[0] + m[9] * n[4] + m[10] * n[8], m[8] * n[1] + m[9] * n[5] + m[10] * n[9], m[8] * n[2] + m[9] * n[6] + m[10] * n[10], m[8] * n[3] + m[9] * n[7] + m[10] * n[11] + m[11]];
const I3 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const T3 = (x, y, z) => [1, 0, 0, x || 0, 0, 1, 0, y || 0, 0, 0, 1, z || 0];
const R3 = a => { const c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0]; };
const S3 = (x, y, z) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0];
const W = (M, x, y, z) => [M[0] * x + M[1] * y + M[2] * z + M[3], M[4] * x + M[5] * y + M[6] * z + M[7], M[8] * x + M[9] * y + M[10] * z + M[11]];
const Wp = (M, p) => W(M, p.x, p.y, p.z || 0);
const ID2 = [1, 0, 0, 1, 0, 0];
// the object's own coordinate system from its extrusion, by AutoCAD's arbitrary axis algorithm; null when it is the world's own
const ocsOf = e => {
  const d = e && e.extrusionDirection;
  if (!d) return null;
  let nx = +d.x || 0, ny = +d.y || 0, nz = d.z == null ? 1 : +d.z || 0;
  const L = Math.hypot(nx, ny, nz);
  if (!(L > 0)) return null;
  nx /= L; ny /= L; nz /= L;
  if (nx === 0 && ny === 0 && nz > 0) return null;
  let ax, ay, az;
  if (Math.abs(nx) < 1 / 64 && Math.abs(ny) < 1 / 64) { ax = nz; ay = 0; az = -nx; } else { ax = -ny; ay = nx; az = 0; }
  const la = Math.hypot(ax, ay, az); ax /= la; ay /= la; az /= la;
  let bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
  const lb = Math.hypot(bx, by, bz); bx /= lb; by /= lb; bz /= lb;
  return [ax, bx, nx, 0, ay, by, ny, 0, az, bz, nz, 0];
};
const withOcs = (M, e) => { const o = ocsOf(e); return o ? M3(M, o) : M; };
// a plane z = h of the system M: the 2D map of (x, y) to world X, Y, and world Z = a·x + b·y + c on it
const plane = (M, h) => ({ m: [M[0], M[4], M[1], M[5], M[2] * h + M[3], M[6] * h + M[7]], a: M[8], b: M[9], c: M[10] * h + M[11] });
const pz = (P, x, y) => P.a * x + P.b * y + P.c;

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
// the parameter that halves the length of a curve t0..t0+sw, given its speed |dP/dt|: Simpson's rule on fine panels, then Newton steps
function halfLength(speed, t0, sw) {
  const N = 1024, h = sw / N, cum = [0];
  for (let i = 0; i < N; i++) { const a = t0 + i * h; cum.push(cum[i] + h / 6 * (speed(a) + 4 * speed(a + h / 2) + speed(a + h))); }
  const half = cum[N] / 2;
  let i = 0; while (i < N - 1 && cum[i + 1] < half) i++;
  let t = t0 + i * h + h * (half - cum[i]) / ((cum[i + 1] - cum[i]) || 1);
  const len = (a, b) => (b - a) / 6 * (speed(a) + 4 * speed((a + b) / 2) + speed(b));
  for (let k = 0; k < 4; k++) { const s = speed(t); if (!(s > 0)) break; t -= (cum[i] + len(t0 + i * h, t) - half) / s; }
  return t;
}
// points of a spline as x, y, z triples (z3) or x, y pairs
function splinePts(cps, knots, p, w, z3) {
  const n = cps.length, out = [];
  if (n < 2) return out;
  if (!(p >= 1) || !knots || knots.length !== n + p + 1 || !(knots[n] > knots[p])) { for (const c of cps) z3 ? out.push(c.x, c.y, c.z || 0) : out.push(c.x, c.y); return out; }
  const lo = knots[p], hi = knots[n], N = Math.min(400, Math.max(16, n * 8));
  for (let i = 0; i <= N; i++) {
    const t = lo + (hi - lo) * i / N;
    let k = p; while (k < n - 1 && t >= knots[k + 1]) k++;
    const d = [];
    for (let j = 0; j <= p; j++) { const c = cps[j + k - p], ww = (w && w[j + k - p]) || c.weight || 1; d.push([c.x * ww, c.y * ww, (c.z || 0) * ww, ww]); }
    for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
      const ii = j + k - p, den = knots[ii + p - r + 1] - knots[ii], a = den ? (t - knots[ii]) / den : 0;
      d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1], (1 - a) * d[j - 1][2] + a * d[j][2], (1 - a) * d[j - 1][3] + a * d[j][3]];
    }
    const q = d[p];
    z3 ? out.push(q[0] / q[3], q[1] / q[3], q[2] / q[3]) : out.push(q[0] / q[3], q[1] / q[3]);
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

// The UCS the drawing was saved in, null when it is the world one. AutoCAD shows every coordinate in it (ID, LIST,
// Properties). The header keeps it in every version; R12 has no UCS in its VPORT table, other versions keep it there too.
export function savedUcs(db) {
  const h = db.header || {}, vp = ((db.tables && db.tables.VPORT && db.tables.VPORT.entries) || []).find(v => /^\*active$/i.test(v.name || ''));
  const v3 = p => p && [+p.x, +p.y, +(p.z || 0)].every(Number.isFinite) ? [+p.x, +p.y, +(p.z || 0)] : null;
  const len = v => v ? Math.hypot(v[0], v[1], v[2]) : 0;
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = v => { const l = len(v); return [v[0] / l, v[1] / l, v[2] / l]; };
  let o = v3(h.UCSORG), x = v3(h.UCSXDIR), y = v3(h.UCSYDIR);
  if (!(len(x) > 1e-9 && len(y) > 1e-9) && vp) { o = v3(vp.ucsOrigin); x = v3(vp.ucsXAxis); y = v3(vp.ucsYAxis); }
  if (!(len(x) > 1e-9 && len(y) > 1e-9) || len(cross(x, y)) < 1e-9 * len(x) * len(y)) return null;
  o = o || [0, 0, 0]; x = unit(x);
  const z = unit(cross(x, y)); y = cross(z, x);
  const world = Math.max(...o.map(Math.abs)) <= 1e-9 && Math.abs(x[0] - 1) + Math.abs(x[1]) + Math.abs(x[2]) <= 1e-12 && Math.abs(y[0]) + Math.abs(y[1] - 1) + Math.abs(y[2]) <= 1e-12;
  if (world) return null;
  return { o, x, y, z, rot: Math.atan2(x[1], x[0]), tilt: Math.acos(Math.min(1, Math.max(-1, z[2]))), sig: [...o, ...x, ...y].map(v => +v.toPrecision(12)).join(',') };
}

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
  const textBase = (tb, M, layer, rgb, q) => {
    const align = (tb.halign || tb.valign) && tb.halign !== 3 && tb.halign !== 5;
    const p = (align && tb.endPoint) ? tb.endPoint : tb.startPoint;
    if (!p) return;
    let ha = tb.halign || 0, va = tb.valign || 0;
    if (ha === 4) { ha = 1; va = 2; }
    if (ha > 2) ha = 0;
    addText(plane(withOcs(M, tb), p.z || tb.elevation || 0).m, p.x, p.y, tb.textHeight, tb.rotation || 0, tb.xScale, cleanText(tb.text), ha, va, layer, rgb, 1, q);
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
  // exact geometry for object snaps (Float64, world coordinates): straight segments and true arcs
  const GX1 = [], GY1 = [], GX2 = [], GY2 = [], GZ1 = [], GZ2 = [], GL = [], GF = [];
  // AQ: the world angle of the arc's own X axis; AutoCAD puts the quadrants there, turned with the block
  const AX = [], AY = [], AR = [], AS = [], AW = [], AZ = [], AL = [], AQ = [];
  let geoBudget = 700000;
  const segRec = (m, x1, y1, z1, x2, y2, z2, layer, f) => {
    if (geoBudget-- <= 0) return;
    GX1.push(m[0] * x1 + m[2] * y1 + m[4]); GY1.push(m[1] * x1 + m[3] * y1 + m[5]);
    GX2.push(m[0] * x2 + m[2] * y2 + m[4]); GY2.push(m[1] * x2 + m[3] * y2 + m[5]);
    GZ1.push(z1); GZ2.push(z2); GL.push(layer); GF.push(f);
  };
  // a curve drawn as a broken line, from world x, y, z triples: good for «nearest», never offered as end or middle points
  const ptsRec3 = (w, layer) => { for (let i = 3; i < w.length; i += 3) segRec(ID2, w[i - 3], w[i - 2], w[i - 1], w[i], w[i + 1], w[i + 2], layer, 0); };
  const toWorld = (M, p3) => { const w = []; for (let i = 0; i < p3.length; i += 3) w.push(...W(M, p3[i], p3[i + 1], p3[i + 2])); return w; };
  const xyOf = w => { const o = []; for (let i = 0; i < w.length; i += 3) o.push(w[i], w[i + 1]); return o; };
  // an arc in the plane z = h of Mo. It stays a true arc when it still looks like one from above and keeps its height;
  // otherwise (squeezed block, tilted plane) it is kept as a broken line, with its exact ends and centre as snap points
  const arcRec = (Mo, h, cx0, cy0, r, a0, sw, layer, snapped) => {
    const P = plane(Mo, h), m = P.m, a = m[0], b = m[1], c = m[2], d = m[3], s1 = Math.hypot(a, b), s2 = Math.hypot(c, d);
    if (Math.abs(a * c + b * d) > 1e-9 * s1 * s2 || Math.abs(s1 - s2) > 1e-9 * s1 || Math.abs(P.a) > 1e-9 * s1 || Math.abs(P.b) > 1e-9 * s1) {
      const pts = []; arcPts(pts, cx0, cy0, r, a0, a0 + sw, sw > 0);
      const p3 = []; for (let i = 0; i < pts.length; i += 2) p3.push(pts[i], pts[i + 1], h);
      ptsRec3(toWorld(Mo, p3), layer);
      const part = Math.abs(sw) < TAU - 1e-9, on = t => W(Mo, cx0 + r * Math.cos(t), cy0 + r * Math.sin(t), h);
      if (!snapped) {
        snap(ID2, ...W(Mo, cx0, cy0, h), KIND.CENTER, layer, -1);
        if (part) for (const t of [a0, a0 + sw]) snap(ID2, ...on(t), KIND.VERTEX, layer, -1);
      }
      // AutoCAD takes the middle on the arc itself and carries it over with the block, the quadrants too
      if (part) snap(ID2, ...on(a0 + sw / 2), KIND.MID, layer, -1);
      for (let q = 0; q < 4; q++) {
        const qa = q * Math.PI / 2;
        let u = sw > 0 ? qa - a0 : a0 - qa; u = ((u % TAU) + TAU) % TAU;
        if (!part || u <= Math.abs(sw) + 1e-9) snap(ID2, ...on(qa), KIND.QUAD, layer, -1);
      }
      return;
    }
    if (geoBudget-- <= 0) return;
    const phi = Math.atan2(b, a);
    AX.push(a * cx0 + c * cy0 + m[4]); AY.push(b * cx0 + d * cy0 + m[5]); AR.push(r * s1); AZ.push(pz(P, cx0, cy0)); AL.push(layer); AQ.push(phi);
    if (a * d - b * c > 0) { AS.push(a0 + phi); AW.push(sw); } else { AS.push(phi - a0); AW.push(-sw); }
  };
  const bulgeRec = (Mo, h, x1, y1, x2, y2, bl, layer) => {
    const th = 4 * Math.atan(bl), dx = x2 - x1, dy = y2 - y1, ch = Math.hypot(dx, dy);
    if (!ch) return;
    const r = ch / (2 * Math.sin(th / 2)), hh = r * Math.cos(th / 2);
    const cx0 = (x1 + x2) / 2 - dy / ch * hh, cy0 = (y1 + y2) / 2 + dx / ch * hh;
    arcRec(Mo, h, cx0, cy0, Math.abs(r), Math.atan2(y1 - cy0, x1 - cx0), th, layer, false);
  };

  const ent = (e, cx) => {
    if (!e || e.isVisible === false) return;
    const t = e.type;
    const layer = ((e.layer === '0' || !e.layer) && cx.layer != null) ? cx.layer : layerOf(e.layer || '0');
    const ci = e.colorIndex ?? 256;
    const rgb = ci === 256 ? layers[layer].rgb : ci === 0 ? cx.color : (e.color != null && e.color >= 0 ? norm(e.color) : norm(ACI[ci]));
    const M = cx.M, top = cx.depth === 0, geo = !cx.dim && !cx.nogeo;
    let lw = lwOf(e.lineweight ?? 29);
    if (lw === -1) lw = layers[layer].lw; else if (lw === -2) lw = cx.lw || 0;
    if (lw < 0) lw = 0;
    if (top) layers[layer].n++;
    switch (t) {
      case 'LINE': {
        const a = Wp(M, e.startPoint), b = Wp(M, e.endPoint);
        poly(grp(layer, rgb, 0, lw), ID2, [a[0], a[1], b[0], b[1]]);
        if (geo) segRec(ID2, a[0], a[1], a[2], b[0], b[1], b[2], layer, 1);
        if (top) { snap(ID2, a[0], a[1], a[2], KIND.VERTEX, layer, -1, rgb); snap(ID2, b[0], b[1], b[2], KIND.VERTEX, layer, -1, rgb); }
        break;
      }
      case 'LWPOLYLINE': case 'POLYLINE2D': case 'POLYLINE3D': {
        // a DXF of R12 has no POLYLINE3D: LibreDWG reads its 3D polyline as POLYLINE2D with flag 8
        const is3 = t === 'POLYLINE3D' || (t === 'POLYLINE2D' && !!(e.flag & 8));
        // LWPOLYLINE keeps DWG flags: 512 closed, 16 has bulges, 32 has widths; POLYLINE2D/3D: 1 closed, 16/64 mesh/polyface
        if (t === 'POLYLINE2D' && (e.flag & 80)) break;
        const closedF = t === 'LWPOLYLINE' ? !!(e.flag & 512) : !!(e.flag & 1);
        const v = (e.vertices || []).filter(p => !(p.flag & 16));
        if (!v.length) break;
        // a closed polyline of two vertices has two segments, as a DONUT does
        const n = v.length, nseg = closedF && n > 1 ? n : n - 1;
        if (is3) {
          // 3D polyline: vertices in world coordinates of the block
          const w = v.map(p => Wp(M, p)), pts = [];
          for (const q of w) pts.push(q[0], q[1]);
          if (closedF && n > 1) pts.push(w[0][0], w[0][1]);
          poly(grp(layer, rgb, 0, lw), ID2, pts);
          if (geo) for (let i = 0; i < nseg; i++) { const a = w[i], b = w[(i + 1) % n]; segRec(ID2, a[0], a[1], a[2], b[0], b[1], b[2], layer, 1); }
          if (top) for (const q of w) snap(ID2, q[0], q[1], q[2], KIND.VERTEX, layer, -1, rgb);
          break;
        }
        // 2D polyline: a flat figure in its own plane at its elevation
        const Mo = withOcs(M, e), h = e.elevation || v[0].z || 0, P = plane(Mo, h), mm = P.m, pts = [v[0].x, v[0].y];
        for (let i = 1; i < n; i++) bulgeTo(pts, v[i - 1].x, v[i - 1].y, v[i].x, v[i].y, v[i - 1].bulge);
        const last = v[n - 1];
        if (closedF && n > 1) bulgeTo(pts, last.x, last.y, v[0].x, v[0].y, last.bulge);
        poly(grp(layer, rgb, 0, lw), mm, pts);
        // wide polylines are drawn filled, as AutoCAD does (arrows, thick outlines)
        const cw = t === 'LWPOLYLINE' ? (+e.constantWidth || 0) : 0;
        const W0 = i => cw || (v[i].startWidth ?? e.startWidth ?? 0) || 0, W1 = i => cw || (v[i].endWidth ?? e.endWidth ?? 0) || 0;
        let wide = false;
        for (let i = 0; i < nseg && !wide; i++) wide = W0(i) > 0 || W1(i) > 0;
        if (wide) wideRec(grp(layer, rgb, 4), mm, v, nseg, W0, W1, closedF && n > 1);
        if (geo) for (let i = 0; i < nseg; i++) {
          const p1 = v[i], p2 = v[(i + 1) % n];
          if (p1.bulge) bulgeRec(Mo, h, p1.x, p1.y, p2.x, p2.y, p1.bulge, layer);
          else segRec(mm, p1.x, p1.y, pz(P, p1.x, p1.y), p2.x, p2.y, pz(P, p2.x, p2.y), layer, 1);
        }
        if (top) for (const p of v) snap(mm, p.x, p.y, pz(P, p.x, p.y), KIND.VERTEX, layer, -1, rgb);
        break;
      }
      case 'CIRCLE': case 'ARC': {
        const Mo = withOcs(M, e), c = e.center, h = c.z || 0, P = plane(Mo, h), mm = P.m, pts = [];
        if (t === 'CIRCLE') arcPts(pts, c.x, c.y, e.radius, 0, TAU, true);
        else arcPts(pts, c.x, c.y, e.radius, e.startAngle, e.endAngle, true);
        poly(grp(layer, rgb, 0, lw), mm, pts);
        if (geo) {
          let sw = t === 'CIRCLE' ? TAU : e.endAngle - e.startAngle;
          while (sw <= 1e-12) sw += TAU;
          while (sw > TAU + 1e-9) sw -= TAU;
          arcRec(Mo, h, c.x, c.y, e.radius, t === 'CIRCLE' ? 0 : e.startAngle, sw, layer, top);
        }
        if (top) {
          snap(mm, c.x, c.y, pz(P, c.x, c.y), KIND.CENTER, layer, -1, rgb);
          if (t === 'ARC') { const x1 = pts[0], y1 = pts[1], x2 = pts[pts.length - 2], y2 = pts[pts.length - 1]; snap(mm, x1, y1, pz(P, x1, y1), KIND.VERTEX, layer, -1, rgb); snap(mm, x2, y2, pz(P, x2, y2), KIND.VERTEX, layer, -1, rgb); }
        }
        break;
      }
      case 'ELLIPSE': {
        // centre and major axis are in world coordinates of the block, the minor axis turns 90° from it about the extrusion
        const c = e.center, J = e.majorAxisEndPoint, d = e.extrusionDirection || { x: 0, y: 0, z: 1 }, k = e.axisRatio || 1;
        const dl = Math.hypot(d.x || 0, d.y || 0, d.z ?? 1) || 1, nx = (d.x || 0) / dl, ny = (d.y || 0) / dl, nz = (d.z ?? 1) / dl;
        const jz = J.z || 0, mx = (ny * jz - nz * J.y) * k, my = (nz * J.x - nx * jz) * k, mz = (nx * J.y - ny * J.x) * k;
        const t0 = e.startAngle || 0, t1 = e.endAngle || TAU;
        let sw = t1 - t0; while (sw <= 1e-12) sw += TAU; while (sw > TAU + 1e-9) sw -= TAU;
        const at = q => { const cs = Math.cos(q), sn = Math.sin(q); return W(M, c.x + J.x * cs + mx * sn, c.y + J.y * cs + my * sn, (c.z || 0) + jz * cs + mz * sn); };
        const N = Math.max(8, Math.min(144, Math.ceil(sw / (Math.PI / 36)))), w = [];
        for (let i = 0; i <= N; i++) w.push(...at(t0 + sw * i / N));
        poly(grp(layer, rgb, 0, lw), ID2, xyOf(w));
        if (geo) ptsRec3(w, layer);
        if (!cx.dim) {
          snap(ID2, ...Wp(M, c), KIND.CENTER, layer, -1, rgb);
          if (sw < TAU - 1e-9) {
            snap(ID2, ...at(t0), KIND.VERTEX, layer, -1, rgb); snap(ID2, ...at(t0 + sw), KIND.VERTEX, layer, -1, rgb);
            // the middle by length, as AutoCAD's snap has it, found once per ellipse of the block
            if (e._mid == null) e._mid = halfLength((q) => { const cs = Math.cos(q), sn = Math.sin(q); return Math.hypot(-J.x * sn + mx * cs, -J.y * sn + my * cs, -jz * sn + mz * cs); }, t0, sw);
            snap(ID2, ...at(e._mid), KIND.MID, layer, -1, rgb);
          }
          // quadrants are the ends of the axes
          for (let q = 0; q < 4; q++) { const qa = q * Math.PI / 2; if ((((qa - t0) % TAU) + TAU) % TAU <= sw + 1e-9) snap(ID2, ...at(qa), KIND.QUAD, layer, -1, rgb); }
        }
        break;
      }
      case 'SPLINE': {
        const cps = e.controlPoints || [];
        let p3 = cps.length >= 2 ? splinePts(cps, e.knots, e.degree, e.weights, true) : [];
        if (p3.length < 6) { p3 = []; for (const p of e.fitPoints || []) p3.push(p.x, p.y, p.z || 0); }
        const w = toWorld(M, p3);
        poly(grp(layer, rgb, 0, lw), ID2, xyOf(w));
        if (geo) ptsRec3(w, layer);
        if (!cx.dim && w.length >= 6 && !e.closed) { snap(ID2, w[0], w[1], w[2], KIND.VERTEX, layer, -1, rgb); snap(ID2, w[w.length - 3], w[w.length - 2], w[w.length - 1], KIND.VERTEX, layer, -1, rgb); }
        break;
      }
      case 'POINT': {
        if (!cx.dim) snap(ID2, ...Wp(M, e.position), KIND.POINT, layer, -1, rgb);
        break;
      }
      case 'TEXT': textBase(e, M, layer, rgb, cx.dim); break;
      case 'MTEXT': {
        const p = e.insertionPoint, d = e.direction;
        const rot = d && (d.x || d.y) ? Math.atan2(d.y, d.x) : (e.rotation || 0);
        const [ha, va] = apAlign(e.attachmentPoint);
        addText(plane(M, p.z || 0).m, p.x, p.y, e.textHeight, rot, 1, cleanMText(e.text), ha, va, layer, rgb, e.lineSpacing, cx.dim);
        break;
      }
      case 'INSERT': {
        const b = blocks.get(String(e.name || '').toUpperCase());
        const Mo = withOcs(M, e), ip = e.insertionPoint || { x: 0, y: 0, z: 0 };
        const sx = e.xScale || 1, sy = e.yScale || 1, sz = e.zScale || 1;
        const rows = Math.max(1, e.rowCount || 1), cols = Math.max(1, e.columnCount || 1);
        // a MINSERT is drawn whole up to 100 000 objects in all its copies (a single insert of any block is drawn); past
        // that, or nested too deep, the drawing says it shows only part of the geometry
        const many = b && b.entities && (cx.depth >= 12 || (rows * cols > 1 && rows * cols * Math.max(1, b.entities.length) > 1e5));
        if (many) { truncated = true; skipped['большой массив блоков'] = (skipped['большой массив блоков'] || 0) + 1; }
        if (b && b.entities && !many) {
          const bp = b.basePoint || { x: 0, y: 0, z: 0 };
          const base = M3(Mo, M3(T3(ip.x, ip.y, ip.z), R3(e.rotation || 0))), tail = M3(S3(sx, sy, sz), T3(-bp.x, -bp.y, -(bp.z || 0)));
          const sub = { layer, color: rgb, lw, depth: cx.depth + 1, dim: cx.dim, nogeo: cx.nogeo };
          for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
            sub.M = M3(M3(base, T3(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0), 0)), tail);
            for (const be of b.entities) if (be.type !== 'ATTDEF') ent(be, sub);
          }
        }
        let ref = -1;
        if (top) {
          ref = refs.length;
          refs.push({ name: String(e.name || ''), at: (e.attribs || []).map(a => [a.tag || a.attrTag || '', cleanText(a.text?.text)]).filter(a => a[1]) });
          snap(ID2, ...Wp(Mo, ip), KIND.INSERT, layer, ref, rgb);
        }
        for (const a of e.attribs || []) {
          if (!a || (a.flags & 1) || !a.text) continue;
          const al = (a.layer === '0' && cx.layer != null) ? cx.layer : layerOf(a.layer || '0');
          const ac = a.colorIndex ?? 256;
          const argb = ac === 256 ? layers[al].rgb : ac === 0 ? cx.color : (a.color != null && a.color >= 0 ? norm(a.color) : norm(ACI[ac]));
          if (a.mtextFlag && a.mtext?.text) {
            const [ha, va] = apAlign(a.mtext.attachmentPoint), q = a.mtext.insertionPoint;
            addText(plane(M, q.z || 0).m, q.x, q.y, a.mtext.textHeight || a.text.textHeight, a.mtext.rotation || 0, 1, cleanMText(a.mtext.text), ha, va, al, argb, 1);
          } else textBase(a.text, M, al, argb, false);
        }
        break;
      }
      case 'DIMENSION': {
        const b = blocks.get(String(e.name || '').toUpperCase());
        if (b && b.entities && cx.depth < 12) {
          const sub = { M, layer, color: rgb, lw, depth: cx.depth + 1, dim: true };
          for (const be of b.entities) ent(be, sub);
        }
        break;
      }
      case 'ACAD_TABLE': {
        const b = blocksH.get(e.blockRecordHandle);
        if (b && b.entities && cx.depth < 12) {
          const sub = { M, layer, color: rgb, lw, depth: cx.depth + 1, dim: cx.dim, nogeo: true };
          for (const be of b.entities) ent(be, sub);
        }
        break;
      }
      case 'HATCH': {
        const mm = plane(withOcs(M, e), 0).m, loops = [];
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
        const a = e.corner1, b = e.corner2, c = e.corner3, d = e.corner4 || e.corner3;
        if (a && b && c) poly(grp(layer, rgb, 1), plane(withOcs(M, e), a.z || 0).m, [a.x, a.y, b.x, b.y, d.x, d.y, c.x, c.y], true);
        break;
      }
      case '3DFACE': {
        const pts = [];
        for (const p of [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3].filter(Boolean)) { const q = Wp(M, p); pts.push(q[0], q[1]); }
        poly(grp(layer, rgb, 0, lw), ID2, pts, true);
        break;
      }
      case 'LEADER': {
        const pts = [];
        for (const p of e.vertices || []) { const q = Wp(M, p); pts.push(q[0], q[1]); }
        poly(grp(layer, rgb, 0, lw), ID2, pts);
        break;
      }
      case 'MULTILEADER': {
        const g = grp(layer, rgb, 0, lw);
        for (const sec of e.leaderSections || []) {
          const lp = sec.lastLeaderLinePoint;
          for (const ll of sec.leaderLines || []) {
            const pts = [];
            for (const p of ll.vertices || []) { const q = Wp(M, p); pts.push(q[0], q[1]); }
            if (lp) { const q = Wp(M, lp); pts.push(q[0], q[1]); }
            poly(g, ID2, pts);
          }
          const dv = sec.doglegVector, dl = sec.doglegLength ?? 0;
          if (lp && dv && e.doglegEnabled !== false && dl) { const q1 = Wp(M, lp), q2 = W(M, lp.x + dv.x * dl, lp.y + dv.y * dl, (lp.z || 0) + (dv.z || 0) * dl); poly(g, ID2, [q1[0], q1[1], q2[0], q2[1]]); }
        }
        if (e.textContent && e.textAnchor) {
          const d = e.textDirection, [ha, va] = apAlign(e.textAttachmentPoint);
          addText(plane(M, e.textAnchor.z || 0).m, e.textAnchor.x, e.textAnchor.y, e.textHeight || 2.5, d && (d.x || d.y) ? Math.atan2(d.y, d.x) : (e.textRotation || 0), 1, cleanMText(e.textContent), ha, va, layer, rgb, e.textLineSpacingFactor);
        }
        break;
      }
      case 'XLINE': case 'RAY': {
        // infinite lines: drawn once the drawing's size is known
        const p = e.firstPoint, u = e.unitDirection;
        if (!p || !u) break;
        const q = Wp(M, p), ux = M[0] * u.x + M[1] * u.y + M[2] * (u.z || 0), uy = M[4] * u.x + M[5] * u.y + M[6] * (u.z || 0), uz = M[8] * u.x + M[9] * u.y + M[10] * (u.z || 0), L = Math.hypot(ux, uy);
        if (!L) break;
        XL.push({ x: q[0], y: q[1], z: q[2], dx: ux / L, dy: uy / L, dz: uz / L, ray: t === 'RAY', layer, rgb, lw, geo });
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

  const root = { M: I3, layer: null, color: INK, depth: 0, dim: false };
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
    if (q.geo) segRec(ID2, x1, y1, q.ray ? q.z : q.z - q.dz * span, x2, y2, q.z + q.dz * span, q.layer, 0);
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
    ax: Float64Array.from(AX), ay: Float64Array.from(AY), ar: Float64Array.from(AR), as: Float64Array.from(AS), aw: Float64Array.from(AW), az: Float64Array.from(AZ), al: Uint32Array.from(AL), aq: Float64Array.from(AQ)
  };
  geo.grid = buildGrid(geo, box);
  return {
    layers, groups, texts, refs, origin: [ox, oy], box: [box[0] - ox, box[1] - oy, box[2] - ox, box[3] - oy],
    snaps: { x: Float64Array.from(SX), y: Float64Array.from(SY), z: Float64Array.from(SZ), k: Uint8Array.from(SK), l: Uint32Array.from(SL), r: Int32Array.from(SR), c: Int32Array.from(SC) },
    geo, ucs: savedUcs(db), lwdisplay: !!(db.header && db.header.LWDISPLAY), pd: { mode: +(db.header && db.header.PDMODE) || 0, size: +(db.header && db.header.PDSIZE) || 0 },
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
