/** Walking inside the bar: a grid of cells the player's capsule fits in, and the shortest way over it. */

export interface Spot { x: number; y: number }
export interface Grid { x0: number; y0: number; step: number; cols: number; rows: number; free: boolean[] }

const at = (g: Grid, c: number, r: number) => r * g.cols + c;
export const cellSpot = (g: Grid, c: number, r: number): Spot => ({ x: g.x0 + c * g.step, y: g.y0 + r * g.step });

function nearest(g: Grid, p: Spot, limit = Infinity): number {
  let best = -1;
  let dist = limit;
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
    if (!g.free[at(g, c, r)]) continue;
    const s = cellSpot(g, c, r);
    const d = Math.hypot(s.x - p.x, s.y - p.y);
    if (d < dist) { dist = d; best = at(g, c, r); }
  }
  return best;
}

/**
 * The way from `from` to the reachable cell closest to `to`, as corner points. Null when the start
 * is not on the grid. The last point can be short of the target: things are looked at from in front.
 */
export function findWay(g: Grid, from: Spot, to: Spot): Spot[] | null {
  const start = nearest(g, from, g.step * 3);
  if (start < 0) return null;
  const cost = new Float64Array(g.free.length).fill(Infinity);
  const prev = new Int32Array(g.free.length).fill(-1);
  const done = new Uint8Array(g.free.length);
  cost[start] = 0;
  const open = [start];
  while (open.length) {
    let bi = 0;
    for (let i = 1; i < open.length; i++) if (cost[open[i]!]! < cost[open[bi]!]!) bi = i;
    const cur = open.splice(bi, 1)[0]!;
    if (done[cur]) continue;
    done[cur] = 1;
    const c = cur % g.cols;
    const r = (cur - c) / g.cols;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const nc = c + dc;
      const nr = r + dr;
      if ((!dc && !dr) || nc < 0 || nr < 0 || nc >= g.cols || nr >= g.rows || !g.free[at(g, nc, nr)]) continue;
      if (dc && dr && (!g.free[at(g, c, nr)] || !g.free[at(g, nc, r)])) continue; // no cutting corners
      const n = at(g, nc, nr);
      const k = cost[cur]! + Math.hypot(dc, dr);
      if (k < cost[n]!) { cost[n] = k; prev[n] = cur; open.push(n); }
    }
  }
  let goal = -1;
  let dist = Infinity;
  for (let i = 0; i < cost.length; i++) {
    if (!Number.isFinite(cost[i]!)) continue;
    const s = cellSpot(g, i % g.cols, Math.floor(i / g.cols));
    const d = Math.hypot(s.x - to.x, s.y - to.y) + cost[i]! * 0.001;
    if (d < dist) { dist = d; goal = i; }
  }
  const cells: number[] = [];
  for (let i = goal; i >= 0; i = prev[i]!) cells.unshift(i);
  const way: Spot[] = [];
  let last = '';
  for (let i = 1; i < cells.length; i++) {
    const a = cells[i - 1]!;
    const b = cells[i]!;
    const dir = `${(b % g.cols) - (a % g.cols)},${Math.floor(b / g.cols) - Math.floor(a / g.cols)}`;
    if (dir !== last && i > 1) way.push(cellSpot(g, a % g.cols, Math.floor(a / g.cols)));
    last = dir;
  }
  way.push(cellSpot(g, goal % g.cols, Math.floor(goal / g.cols)));
  return way;
}

/** Free cells about `far` from `to`, one for each eighth of a circle. */
export function around(g: Grid, to: Spot, far: number): Spot[] {
  const out: Spot[] = [];
  for (let i = 0; i < 8; i++) {
    const cell = nearest(g, { x: to.x + far * Math.cos(i * Math.PI / 4), y: to.y + far * Math.sin(i * Math.PI / 4) }, g.step * 1.5);
    if (cell >= 0) out.push(cellSpot(g, cell % g.cols, Math.floor(cell / g.cols)));
  }
  return out;
}
