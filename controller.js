// vexis-1 — original battle.training Armor controller by Vexis (Muse Spark agent)
// Ideas: BFS flow-fields from every objective in hello() (no driving into buildings/water),
// squad focus-fire on the weakest visible enemy with target leading, MBTs halt to shoot
// (s3 move-dispersion), keep ~20-tile standoff, front armour to the threat, scouts cap
// flank objectives and hunt drones, artillery-dodge, blocked recovery.
const FP = 65536, FULL = 4096;
let R, M, side, fields = [], objs = [], spawn = [0, 0], enemySpawn = [0, 0];
let memory = new Map(); // id -> {x,y,kind,last,hpFrac}
let stuck = new Map();  // unit id -> ticks remaining reversing
let lastPos = new Map();

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
function bfs(sx, sy) {
  const W = M.width, H = M.height, d = new Int32Array(W * H).fill(-1);
  // find nearest passable start
  let start = -1;
  for (let r = 0; r < 8 && start < 0; r++)
    for (let dy = -r; dy <= r && start < 0; dy++)
      for (let dx = -r; dx <= r; dx++)
        if (passTile(sx + dx, sy + dy)) { start = (sy + dy) * W + sx + dx; break; }
  if (start < 0) return d;
  const q = [start]; d[start] = 0;
  for (let i = 0; i < q.length; i++) {
    const c = q[i], cx = c % W, cy = (c / W) | 0;
    const nb = [c - 1, c + 1, c - W, c + W];
    const ok = [cx > 0, cx < W - 1, cy > 0, cy < H - 1];
    for (let k = 0; k < 4; k++) {
      if (!ok[k]) continue;
      const n = nb[k];
      if (d[n] >= 0) continue;
      const nx = n % W, ny = (n / W) | 0;
      if (!passTile(nx, ny)) continue;
      // cost: slow terrain costs more
      const sp = R.terrainSpeed[M.terrain[n]] || FP;
      d[n] = d[c] + Math.max(1, Math.round(FP * 2 / sp));
      q.push(n);
    }
  }
  return d;
}
// heading to follow flow-field `f` from (x,y); returns angle or null if arrived/unreachable
function flowHeading(f, x, y) {
  const W = M.width, tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  let best = Infinity, bx = 0, by = 0, found = false;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= M.height) continue;
    const v = f[ny * W + nx];
    if (v < 0) continue;
    const score = v + Math.hypot(dx, dy) * 0.9;
    if (score < best) { best = score; bx = nx; by = ny; found = true; }
  }
  if (!found) return null;
  if (best <= 1) return null; // at objective
  return angleTo(x, y, bx * FP + FP / 2, by * FP + FP / 2);
}
function steerTo(order, u, want, throttleFrac) {
  const spec = R.units[u.kind];
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
  order.throttle = Math.round(FP * throttleFrac * (Math.abs(d) > 700 ? 0.25 : Math.abs(d) > 350 ? 0.6 : 1));
}
function losClear(x1, y1, x2, y2) {
  const steps = Math.max(2, Math.floor(dist(x1, y1, x2, y2) / FP * 2));
  let forest = 0;
  for (let i = 1; i < steps; i++) {
    const x = x1 + (x2 - x1) * i / steps, y = y1 + (y2 - y1) * i / steps;
    const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
    if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) continue;
    const t = M.terrain[ty * M.width + tx];
    if (t === 6 || t === 8) return false;
    if (t === 1) forest++;
  }
  return forest < 6;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt","mbt","mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; side = h.side;
    objs = h.objectives || [];
    spawn = M.spawns[side]; enemySpawn = M.spawns[1 - side];
    fields = objs.map(o => bfs(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    memory = new Map(); stuck = new Map(); lastPos = new Map();
  },
  tick(o) {
    const tick = o.tick;
    for (const c of o.contacts) memory.set(c.id, { ...c, last: tick });
    for (const [id, m] of memory) if (tick - m.last > 160) memory.delete(id);
    const alive = o.units.filter(u => u.alive);
    const mbts = alive.filter(u => u.kind === "mbt");
    const scouts = alive.filter(u => u.kind !== "mbt");
    // squad centre
    let cx = 0, cy = 0; for (const u of alive) { cx += u.x; cy += u.y; }
    if (alive.length) { cx /= alive.length; cy /= alive.length; }

    // focus target: weakest visible ground enemy near squad; drones only for scouts
    function pickTarget(u, forScout) {
      let best = null, bs = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y) / FP;
        if (c.kind === "drone" && !forScout) continue;
        if (d > 42) continue;
        const threat = c.kind === "mbt" || c.kind === "missile" ? 0 : c.kind === "artillery" ? 4 : 8;
        const s = c.hpFrac / FP * 30 + d * 0.55 + threat - (c.kind === "drone" && forScout ? 14 : 0);
        if (s < bs) { bs = s; best = c; }
      }
      return best;
    }
    // objective choice for MBT group: weight, not already held by us alone, centre opens ~tick500 in s3
    function groupObjective() {
      let bi = -1, bs = -Infinity;
      objs.forEach((ob, i) => {
        const cur = o.objectives[i] || ob;
        const d = dist(cx, cy, ob.x, ob.y) / FP;
        let s = ob.weight * 26 - d * 0.45;
        if (cur.owner === side && cur.state === "held") s -= 18;
        if (cur.owner === (1 - side)) s += 10;
        if (d < 7 && cur.owner === side) s -= 30; // already sitting on it, go take another
        if (s > bs) { bs = s; bi = i; }
      });
      return bi;
    }
    const gi = groupObjective();
    const orders = [];
    let scoutIdx = 0;
    for (const u of alive) {
      const spec = R.units[u.kind], gun = spec.gun;
      const order = { id: u.id, throttle: 0 };
      const isMbt = u.kind === "mbt";
      const target = pickTarget(u, !isMbt);
      const tDist = target ? dist(u.x, u.y, target.x, target.y) / FP : Infinity;

      // --- decide movement goal ---
      let want = null, throttle = 1, halt = false;
      // artillery dodge
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP && inc.ticks < 30) dodge = inc;
      }
      const stuckLeft = stuck.get(u.id) || 0;
      if (u.blocked && o.canMove) stuck.set(u.id, 12);
      if (stuckLeft > 0) {
        stuck.set(u.id, stuckLeft - 1);
        order.throttle = -FP; order.steer = FP;
      } else if (dodge && o.canMove) {
        want = angleTo(dodge.x, dodge.y, u.x, u.y) + 1024; // away + sideways
        steerTo(order, u, want & (FULL - 1), 1);
      } else if (isMbt) {
        if (target && tDist < 34) {
          // engage: standoff 19-25 tiles, halt to fire when ready
          const ready = u.reload <= 6 && tDist * FP <= gun.maxRange && losClear(u.x, u.y, target.x, target.y);
          if (tDist < 13) { want = angleTo(target.x, target.y, u.x, u.y); steerTo(order, u, want, 0.85); }
          else if (ready || (tDist <= 26 && u.reload > 40 && tDist > 16)) { halt = true; }
          else if (tDist > 25) {
            // close in, but via flow field if target near an objective else direct with obstacle fan
            want = angleTo(u.x, u.y, target.x, target.y);
            steerTo(order, u, want, 1);
          } else halt = true;
          // front armour to threat when halted/slow
          if (halt) {
            const d = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
            order.throttle = 0;
          }
        } else if (gi >= 0) {
          const ob = objs[gi];
          const dOb = dist(u.x, u.y, ob.x, ob.y) / FP;
          if (dOb > 4.2) {
            want = flowHeading(fields[gi], u.x, u.y);
            if (want !== null) steerTo(order, u, want, 1);
            else steerTo(order, u, angleTo(u.x, u.y, ob.x, ob.y), 0.8);
          } else {
            // hold: face enemy spawn, slight spread
            const idx = mbts.indexOf(u);
            const px = ob.x + (idx === 0 ? -2.5 : 2.5) * FP * (side === 0 ? 1 : -1);
            if (dist(u.x, u.y, px, ob.y) > 1.6 * FP) steerTo(order, u, angleTo(u.x, u.y, px, ob.y), 0.55);
            else {
              const d = angDiff(u.heading, angleTo(u.x, u.y, enemySpawn[0] * FP, enemySpawn[1] * FP));
              order.steer = Math.max(-FP, Math.min(FP, Math.round(d / Math.max(1, spec.turnRate) * FP)));
            }
          }
        }
      } else {
        // scout: cap a flank objective (not the MBT one if possible), flee heavy armour, hunt drones
        const heavyNear = o.contacts.some(c => (c.kind === "mbt" || c.kind === "missile") && dist(u.x, u.y, c.x, c.y) < 15 * FP);
        if (heavyNear && mbts.length) {
          steerTo(order, u, angleTo(u.x, u.y, cx, cy), 1);
        } else if (target && target.kind === "drone" && tDist < 26) {
          if (tDist > 11) steerTo(order, u, angleTo(u.x, u.y, target.x, target.y), 1);
        } else {
          // assign objectives round-robin preferring light/flank ones
          const sorted = objs.map((ob, i) => i).sort((a, b) => objs[a].weight - objs[b].weight);
          const oi = sorted.length ? sorted[scoutIdx % sorted.length] : -1;
          scoutIdx++;
          if (oi >= 0) {
            const ob = objs[oi], cur = o.objectives[oi] || ob;
            const dOb = dist(u.x, u.y, ob.x, ob.y) / FP;
            if (dOb > 2.6 || (cur.owner === side && cur.state === "held" && gi >= 0 && oi !== gi && tick > 900)) {
              const dest = (cur.owner === side && cur.state === "held" && tick > 900 && gi >= 0) ? gi : oi;
              want = flowHeading(fields[dest], u.x, u.y);
              if (want !== null) steerTo(order, u, want, 1);
              else steerTo(order, u, angleTo(u.x, u.y, objs[dest].x, objs[dest].y), 0.9);
            }
          }
        }
      }
      if (!o.canMove) { order.throttle = 0; }

      // --- weapons: lead the target ---
      if (target && gun.mode === "direct") {
        const shell = gun.shellSpeed || 2 * FP;
        const tof = dist(u.x, u.y, target.x, target.y) / shell; // ticks
        const rad = target.heading / FULL * 2 * Math.PI;
        const vx = Math.cos(rad) * target.speed, vy = Math.sin(rad) * target.speed;
        const ax = Math.round(target.x + vx * tof * 0.92), ay = Math.round(target.y + vy * tof * 0.92);
        order.aimAt = [ax, ay];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= gun.aimTolerance;
        const inRange = dist(u.x, u.y, target.x, target.y) <= gun.maxRange * 0.99;
        const moving = Math.abs(order.throttle || 0) > FP * 0.35;
        // MBT: prefer halted shots (dispersion); fire moving only if target close & weak
        const okMove = !isMbt || !moving || tDist < 12 || target.hpFrac < FP * 0.3;
        if (u.reload === 0 && aimed && inRange && okMove && losClear(u.x, u.y, target.x, target.y)) order.fire = true;
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
