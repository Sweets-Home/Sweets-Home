// Walkable-area grid: collision for the founder and walking paths (A*) for everyone.
// Pure code with no DOM or Three.js, so it is covered by `node --test`.

export class NavGrid {
  /**
   * @param {{x0:number,z0:number,x1:number,z1:number}} bounds  area in metres (x across, z depth)
   * @param {number} cell    grid cell size in metres
   * @param {number} radius  body radius kept clear of every obstacle
   */
  constructor(bounds, cell = 0.2, radius = 0.28) {
    this.b = bounds;
    this.cell = cell;
    this.radius = radius;
    this.cols = Math.ceil((bounds.x1 - bounds.x0) / cell);
    this.rows = Math.ceil((bounds.z1 - bounds.z0) / cell);
    this.blocked = new Uint8Array(this.cols * this.rows);
    this.boxes = [];
  }

  /** Mark an axis-aligned obstacle {x0,z0,x1,z1}; the body radius is added around it. */
  addBox(box) {
    this.boxes.push(box);
    const r = this.radius;
    const c0 = Math.max(0, Math.floor((box.x0 - r - this.b.x0) / this.cell));
    const c1 = Math.min(this.cols - 1, Math.floor((box.x1 + r - this.b.x0) / this.cell));
    const r0 = Math.max(0, Math.floor((box.z0 - r - this.b.z0) / this.cell));
    const r1 = Math.min(this.rows - 1, Math.floor((box.z1 + r - this.b.z0) / this.cell));
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const { x, z } = this.center(col, row);
        // distance from the cell centre to the box, so corners stay rounded
        const dx = Math.max(box.x0 - x, 0, x - box.x1);
        const dz = Math.max(box.z0 - z, 0, z - box.z1);
        if (dx * dx + dz * dz <= r * r) this.blocked[row * this.cols + col] = 1;
      }
    }
  }

  center(col, row) {
    return { x: this.b.x0 + (col + 0.5) * this.cell, z: this.b.z0 + (row + 0.5) * this.cell };
  }

  cellOf(x, z) {
    return [Math.floor((x - this.b.x0) / this.cell), Math.floor((z - this.b.z0) / this.cell)];
  }

  freeCell(col, row) {
    return col >= 0 && row >= 0 && col < this.cols && row < this.rows && !this.blocked[row * this.cols + col];
  }

  isFree(x, z) {
    const [c, r] = this.cellOf(x, z);
    return this.freeCell(c, r);
  }

  /** True when a body can slide along the straight line between two points. */
  lineFree(ax, az, bx, bz) {
    const len = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil(len / (this.cell * 0.5)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (!this.isFree(ax + (bx - ax) * t, az + (bz - az) * t)) return false;
    }
    return true;
  }

  /** The closest free point within maxDist, or null. */
  nearestFree(x, z, maxDist = 1.5) {
    const [c, r] = this.cellOf(x, z);
    if (this.freeCell(c, r)) return { x, z };
    const maxRing = Math.ceil(maxDist / this.cell);
    for (let ring = 1; ring <= maxRing; ring++) {
      let best = null, bestD = Infinity;
      for (let dr = -ring; dr <= ring; dr++) {
        for (let dc = -ring; dc <= ring; dc++) {
          if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring || !this.freeCell(c + dc, r + dr)) continue;
          const p = this.center(c + dc, r + dr);
          const d = (p.x - x) ** 2 + (p.z - z) ** 2;
          if (d < bestD) { bestD = d; best = p; }
        }
      }
      if (best) return best;
    }
    return null;
  }

  /** Move a body by (dx, dz), sliding along obstacles instead of passing through them. */
  move(x, z, dx, dz) {
    if (this.isFree(x + dx, z + dz)) return { x: x + dx, z: z + dz };
    if (dx && this.isFree(x + dx, z)) return { x: x + dx, z };
    if (dz && this.isFree(x, z + dz)) return { x, z: z + dz };
    return { x, z };
  }

  /**
   * Shortest walking route from a to b around obstacles, as a list of corner points ending at b
   * (b is snapped to the nearest free point). Returns null when b cannot be reached.
   */
  findPath(ax, az, bx, bz) {
    const start = this.nearestFree(ax, az, 1.0);
    const goal = this.nearestFree(bx, bz, 1.0);
    if (!start || !goal) return null;
    const [sc, sr] = this.cellOf(start.x, start.z);
    const [gc, gr] = this.cellOf(goal.x, goal.z);
    const W = this.cols, N = W * this.rows;
    const g = new Float32Array(N).fill(Infinity);
    const from = new Int32Array(N).fill(-1);
    const closed = new Uint8Array(N);
    const heap = new MinHeap();
    const sIdx = sr * W + sc, gIdx = gr * W + gc;
    const h = (c, r) => {
      const dx = Math.abs(c - gc), dz = Math.abs(r - gr);
      return Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz);
    };
    g[sIdx] = 0;
    heap.push(sIdx, h(sc, sr));
    const dirs = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];
    let found = false;
    while (heap.size) {
      const idx = heap.pop();
      if (idx === gIdx) { found = true; break; }
      if (closed[idx]) continue;
      closed[idx] = 1;
      const c = idx % W, r = (idx - c) / W;
      for (const [dc, dr, cost] of dirs) {
        const nc = c + dc, nr = r + dr;
        if (!this.freeCell(nc, nr)) continue;
        if (dc && dr && (!this.freeCell(c + dc, r) || !this.freeCell(c, r + dr))) continue; // no corner cutting
        const n = nr * W + nc;
        const ng = g[idx] + cost;
        if (ng < g[n]) { g[n] = ng; from[n] = idx; heap.push(n, ng + h(nc, nr)); }
      }
    }
    if (!found) return null;
    const cells = [];
    for (let i = gIdx; i !== -1; i = from[i]) cells.push(i);
    cells.reverse();
    const pts = cells.map((i) => this.center(i % W, Math.floor(i / W)));
    pts[0] = start; pts[pts.length - 1] = goal;
    // string-pull: keep only the corners needed to stay clear of obstacles
    const out = [pts[0]];
    let anchor = 0;
    while (anchor < pts.length - 1) {
      let next = pts.length - 1;
      while (next > anchor + 1 && !this.lineFree(pts[anchor].x, pts[anchor].z, pts[next].x, pts[next].z)) next--;
      out.push(pts[next]);
      anchor = next;
    }
    return out.slice(1);
  }
}

class MinHeap {
  constructor() { this.k = []; this.p = []; }
  get size() { return this.k.length; }
  push(key, pri) {
    const k = this.k, p = this.p;
    let i = k.length; k.push(key); p.push(pri);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (p[parent] <= pri) break;
      k[i] = k[parent]; p[i] = p[parent]; i = parent;
    }
    k[i] = key; p[i] = pri;
  }
  pop() {
    const k = this.k, p = this.p;
    const top = k[0];
    const lastK = k.pop(), lastP = p.pop();
    if (k.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mp = lastP;
        if (l < k.length && p[l] < mp) { m = l; mp = p[l]; }
        if (r < k.length && p[r] < mp) { m = r; mp = p[r]; }
        if (m === i) break;
        k[i] = k[m]; p[i] = p[m]; i = m;
      }
      k[i] = lastK; p[i] = lastP;
    }
    return top;
  }
}

/** Axis-aligned footprint of a w×d rectangle centred at (x, z) and turned by ry radians. */
export function footprint(x, z, w, d, ry = 0) {
  const c = Math.abs(Math.cos(ry)), s = Math.abs(Math.sin(ry));
  const hw = (c * w + s * d) / 2, hd = (s * w + c * d) / 2;
  return { x0: x - hw, z0: z - hd, x1: x + hw, z1: z + hd };
}
