// The transfer-film peel used on the home page: a flat sheet folded along a line.
// The sheet's bottom-right corner C=(W,H) is pulled to Q; the fold is the perpendicular bisector of CQ.
// Points on C's side of the fold lift and reflect across it to form the flap. Pure geometry, no DOM.
export type Point = readonly [number, number];
export type Fold = { keep: Point[]; flap: Point[]; cut: Point[]; lifted: number; normal: Point; mid: Point; distance: number };

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const area = (poly: readonly Point[]) => {
  let sum = 0;
  poly.forEach(([x1, y1], i) => { const [x2, y2] = poly[(i + 1) % poly.length] as Point; sum += x1 * y2 - x2 * y1; });
  return Math.abs(sum) / 2;
};

export function foldSheet(width: number, height: number, q: Point): Fold {
  const W = Math.max(width, 1), H = Math.max(height, 1);
  const rect: [Point, Point, Point, Point] = [[0, 0], [W, 0], [W, H], [0, H]];
  const dx = W - q[0], dy = H - q[1], distance = Math.hypot(dx, dy);
  if (distance < 0.5) return { keep: rect, flap: [], cut: [], lifted: 0, normal: [0, 0], mid: [W, H], distance: 0 };
  const normal: Point = [dx / distance, dy / distance], mid: Point = [(W + q[0]) / 2, (H + q[1]) / 2];
  const side = (p: Point) => (p[0] - mid[0]) * normal[0] + (p[1] - mid[1]) * normal[1];
  const keep: Point[] = [], lift: Point[] = [], cut: Point[] = [];
  for (let i = 0; i < 4; i++) {
    const a = rect[i] as Point, b = rect[(i + 1) % 4] as Point, fa = side(a), fb = side(b);
    (fa <= 0 ? keep : lift).push(a);
    if ((fa <= 0) !== (fb <= 0)) { const t = fa / (fa - fb), x: Point = [lerp(a[0], b[0], t), lerp(a[1], b[1], t)]; keep.push(x); lift.push(x); cut.push(x); }
  }
  const flap = lift.map((p): Point => { const k = 2 * side(p); return [p[0] - k * normal[0], p[1] - k * normal[1]]; });
  return { keep, flap, cut, lifted: area(lift) / (W * H), normal, mid, distance };
}

// The default path: the corner travels up the diagonal with a slight bow, like a real cold peel.
// t=0 is the flat sheet; t=1 is fully clear of the sheet.
export function peelPath(t: number, width: number, height: number): Point {
  const k = Math.min(Math.max(t, 0), 1);
  return [width - k * 2.12 * width + Math.sin(Math.PI * k) * 0.12 * width, height - k * 2.12 * height - Math.sin(Math.PI * k) * 0.1 * height];
}
