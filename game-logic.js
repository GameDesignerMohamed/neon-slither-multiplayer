// ============================================================
//  game-logic.js  --  Headless ESM game logic for Neon Slither
//  No Three.js, no DOM. Pure state + math.
// ============================================================

// ---- Constants ----

export const WORLD_RADIUS = 120;
export const ORB_RADIUS = 0.55;
export const ORB_COUNT = 320;
export const SEG_RADIUS = 0.82;
export const HEAD_RADIUS = 1.05;
export const SEG_SPACING = 1.45;
export const PATH_STEP = 0.45;
export const BASE_SPEED = 10.5;
export const BOOST_MULT = 1.75;
export const TURN_RATE = 2.6;
export const BOOST_MASS_LOSS_PER_SEC = 2.1;
export const BOOST_MIN_LENGTH = 18;
export const AI_COUNT = 0;
export const CELL_SIZE = 6.0;

// ---- Utility functions ----

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const rand = (a, b) => a + Math.random() * (b - a);
export const randInt = (a, b) => Math.floor(rand(a, b + 1));

export function rotateTowardsAngle(current, target, maxDelta) {
  let delta = ((target - current + Math.PI) % (Math.PI * 2)) - Math.PI;
  delta = clamp(delta, -maxDelta, maxDelta);
  return current + delta;
}

// ---- SpatialHash ----

export class SpatialHash {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.map = new Map();
  }

  _key(ix, iz) {
    return ix + ',' + iz;
  }

  _cell(pos) {
    return {
      ix: Math.floor(pos.x / this.cellSize),
      iz: Math.floor(pos.z / this.cellSize),
    };
  }

  clear() {
    this.map.clear();
  }

  insert(pos, item) {
    const { ix, iz } = this._cell(pos);
    const key = this._key(ix, iz);
    let bucket = this.map.get(key);
    if (!bucket) {
      bucket = [];
      this.map.set(key, bucket);
    }
    bucket.push(item);
  }

  query(pos, radius) {
    const results = [];
    const minIx = Math.floor((pos.x - radius) / this.cellSize);
    const maxIx = Math.floor((pos.x + radius) / this.cellSize);
    const minIz = Math.floor((pos.z - radius) / this.cellSize);
    const maxIz = Math.floor((pos.z + radius) / this.cellSize);

    for (let ix = minIx; ix <= maxIx; ix++) {
      for (let iz = minIz; iz <= maxIz; iz++) {
        const bucket = this.map.get(this._key(ix, iz));
        if (bucket) {
          for (let i = 0; i < bucket.length; i++) {
            results.push(bucket[i]);
          }
        }
      }
    }
    return results;
  }
}

// ---- ServerSnake ----

export class ServerSnake {
  constructor(id, opts) {
    this.id = id;
    this.name = opts.name || 'AI-' + id;
    this.isPlayer = !!opts.isPlayer;
    this.isAI = !this.isPlayer;
    this.alive = true;
    this.kills = 0;
    this.deathReason = '';

    // Color as hex string for sending to clients
    this.colorHex =
      opts.colorHex ||
      '#' +
        Math.floor(Math.random() * 16777215)
          .toString(16)
          .padStart(6, '0');

    this.pos = { x: opts.x || 0, z: opts.z || 0 };
    this.heading = opts.heading ?? Math.random() * Math.PI * 2;
    this.speed = BASE_SPEED;
    this.boosting = false;
    this._boostLossAcc = 0;
    this._boostDropAcc = 0;

    this.spawnSegments = opts.initialSegments ?? 26;
    this.segmentCount = this.spawnSegments;
    this.targetSegments = this.segmentCount;

    // Path trail for body reconstruction (newest at index 0)
    this.path = []; // array of {x, z}
    this.pathDist = []; // distances between consecutive path points
    this.totalPathLen = 0;

    // Seed initial path behind the snake
    const backX = Math.cos(this.heading) * -1;
    const backZ = Math.sin(this.heading) * -1;
    for (let i = 0; i < 120; i++) {
      this.path.push({
        x: this.pos.x + backX * i * PATH_STEP,
        z: this.pos.z + backZ * i * PATH_STEP,
      });
      if (i > 0) {
        this.pathDist.push(PATH_STEP);
        this.totalPathLen += PATH_STEP;
      }
    }

    // Body segment positions (derived from path, for collision hash)
    this.segmentPositions = []; // array of {x, z}
    this._updateSegmentPositions();

    // AI state
    this.ai = {
      mode: 'wander',
      modeT: rand(0.8, 1.8),
      wanderAngle: this.heading,
      wanderT: rand(0.6, 1.6),
      targetOrbPos: null,
      avoidT: 0,
    };

    // Input state (set by server from player messages)
    this.inputSteer = 0; // -1, 0, or 1
    this.inputBoost = false;
    this.lastInputSeq = 0;
  }

  // Movement update (called each server tick)
  update(dt, orbField, snakeHash) {
    if (!this.alive) return null;

    // Grow segments toward target
    if (this.segmentCount < this.targetSegments) {
      const add = Math.min(
        this.targetSegments - this.segmentCount,
        Math.ceil(dt * 6)
      );
      this.segmentCount += add;
    }

    // Boost
    const canBoost = this.segmentCount >= BOOST_MIN_LENGTH;
    const wantsBoost = this.boosting && canBoost;
    const speed = BASE_SPEED * (wantsBoost ? BOOST_MULT : 1.0);

    // Steering
    let desiredHeading = this.heading;
    if (this.isPlayer) {
      desiredHeading = this.heading + this.inputSteer * 1.0;
      this.boosting = this.inputBoost;
    } else {
      desiredHeading = this._aiDesiredHeading(dt, orbField, snakeHash);
    }

    this.heading = rotateTowardsAngle(
      this.heading,
      desiredHeading,
      TURN_RATE * dt
    );

    // Move forward
    this.pos.x += Math.cos(this.heading) * speed * dt;
    this.pos.z += Math.sin(this.heading) * speed * dt;

    // Boundary kill
    const distToCenter = Math.hypot(this.pos.x, this.pos.z);
    if (distToCenter > WORLD_RADIUS) {
      return {
        droppedOrb: null,
        eatResult: null,
        death: {
          reason: 'Boundary',
          orbPositions: this.kill('Boundary'),
        },
      };
    }

    // Update path trail
    const p0 = this.path[0];
    const dx = this.pos.x - p0.x;
    const dz = this.pos.z - p0.z;
    const d = Math.hypot(dx, dz);
    if (d >= PATH_STEP) {
      this.path.unshift({ x: this.pos.x, z: this.pos.z });
      this.pathDist.unshift(d);
      this.totalPathLen += d;

      const needLen = (this.segmentCount + 6) * SEG_SPACING;
      while (this.totalPathLen > needLen && this.path.length > 8) {
        const lastDistIdx = this.pathDist.length - 1;
        const dd = this.pathDist[lastDistIdx] ?? 0;
        this.totalPathLen -= dd;
        this.pathDist.pop();
        this.path.pop();
      }
    }

    // Update segment positions (for collision detection)
    this._updateSegmentPositions();

    // Eat orbs
    const eatResult = orbField.tryEat(this.pos, HEAD_RADIUS);
    if (eatResult) {
      this.targetSegments += 2;
    }

    // Boost mass loss
    let droppedOrb = null;
    if (wantsBoost) {
      this._boostLossAcc += dt * BOOST_MASS_LOSS_PER_SEC;
      this._boostDropAcc += dt * 9.0;

      if (this._boostDropAcc >= 1.0) {
        this._boostDropAcc -= 1.0;
        const tailPos =
          this.segmentPositions.length > 0
            ? this.segmentPositions[this.segmentPositions.length - 1]
            : this.pos;
        droppedOrb = {
          x: tailPos.x + rand(-0.4, 0.4),
          z: tailPos.z + rand(-0.4, 0.4),
        };
      }

      while (this._boostLossAcc >= 1.0) {
        this._boostLossAcc -= 1.0;
        if (this.segmentCount > 10) {
          this.segmentCount--;
          this.targetSegments = Math.min(
            this.targetSegments,
            this.segmentCount
          );
        }
      }
    } else {
      this._boostLossAcc *= Math.pow(0.1, dt);
      this._boostDropAcc *= Math.pow(0.3, dt);
    }

    return { droppedOrb, eatResult, death: null };
  }

  _updateSegmentPositions() {
    this.segmentPositions = [];
    let segPathIdx = 0;
    let acc = 0;

    for (let i = 0; i < this.segmentCount; i++) {
      const target = (i + 1) * SEG_SPACING;

      while (
        segPathIdx < this.pathDist.length &&
        acc + this.pathDist[segPathIdx] < target
      ) {
        acc += this.pathDist[segPathIdx];
        segPathIdx++;
      }

      const pA = this.path[segPathIdx];
      const pB = this.path[segPathIdx + 1] || this.path[this.path.length - 1];
      if (!pA || !pB) break;

      const segD = this.pathDist[segPathIdx] || 0.0001;
      const t = clamp((target - acc) / segD, 0, 1);

      this.segmentPositions.push({
        x: lerp(pA.x, pB.x, t),
        z: lerp(pA.z, pB.z, t),
      });
    }
  }

  _aiDesiredHeading(dt, orbField, snakeHash) {
    const ai = this.ai;
    ai.modeT -= dt;
    ai.wanderT -= dt;

    if (ai.modeT <= 0) {
      ai.modeT = rand(0.8, 2.0);
      const r = Math.random();
      if (r < 0.55) ai.mode = 'chase';
      else if (r < 0.85) ai.mode = 'wander';
      else ai.mode = 'graze';
    }

    // Pick / refresh target orb
    if (!ai.targetOrbPos || Math.random() < 0.03) {
      const nearest = orbField.findNearest(this.pos, 28);
      ai.targetOrbPos = nearest ? { x: nearest.x, z: nearest.z } : null;
    }

    if (ai.wanderT <= 0) {
      ai.wanderT = rand(0.45, 1.2);
      ai.wanderAngle += rand(-0.9, 0.9);
    }

    let dx = Math.cos(this.heading);
    let dz = Math.sin(this.heading);

    // Seek orb
    if (ai.mode !== 'wander' && ai.targetOrbPos) {
      const ox = ai.targetOrbPos.x - this.pos.x;
      const oz = ai.targetOrbPos.z - this.pos.z;
      const d = Math.hypot(ox, oz) + 1e-6;
      const w = ai.mode === 'chase' ? 1.15 : 0.65;
      dx += (ox / d) * w;
      dz += (oz / d) * w;
    }

    // Graze: bias toward center
    if (ai.mode === 'graze') {
      const cx = -this.pos.x;
      const cz = -this.pos.z;
      const d = Math.hypot(cx, cz) + 1e-6;
      dx += (cx / d) * 0.22;
      dz += (cz / d) * 0.22;
    }

    // Boundary avoidance
    const distToCenter = Math.hypot(this.pos.x, this.pos.z);
    const edge = WORLD_RADIUS * 0.86;
    if (distToCenter > edge) {
      const cx = -this.pos.x;
      const cz = -this.pos.z;
      const d = Math.hypot(cx, cz) + 1e-6;
      const t = clamp(
        (distToCenter - edge) / (WORLD_RADIUS - edge),
        0,
        1
      );
      const w = lerp(0.8, 2.4, t);
      dx += (cx / d) * w;
      dz += (cz / d) * w;
      ai.avoidT = 0.35;
    }

    // Body repulsion
    ai.avoidT -= dt;
    const repulseRadius = 9.5;
    const near = snakeHash.query(this.pos, repulseRadius);
    let repX = 0,
      repZ = 0;
    for (const it of near) {
      if (it.ownerId === this.id) continue;
      const bx = this.pos.x - it.x;
      const bz = this.pos.z - it.z;
      const d2 = bx * bx + bz * bz;
      if (d2 < 0.0001 || d2 > repulseRadius * repulseRadius) continue;
      const d = Math.sqrt(d2);
      const w = 1.0 - d / repulseRadius;
      repX += (bx / d) * (w * w) * 1.25;
      repZ += (bz / d) * (w * w) * 1.25;
    }
    dx += repX;
    dz += repZ;

    // Wander noise
    dx += Math.cos(ai.wanderAngle) * 0.55;
    dz += Math.sin(ai.wanderAngle) * 0.55;

    // Normalize
    const L = Math.hypot(dx, dz) + 1e-6;
    dx /= L;
    dz /= L;

    const targetAngle = Math.atan2(dz, dx);

    // Occasional boost
    const safe = ai.avoidT <= 0 && repX * repX + repZ * repZ < 0.15;
    this.boosting =
      safe && this.segmentCount > 28 && Math.random() < 0.015;

    return targetAngle;
  }

  grow(n) {
    this.targetSegments += n;
  }

  kill(reason, killer = null) {
    if (!this.alive) return [];
    this.alive = false;
    this.deathReason = reason;

    if (killer && killer !== this) killer.kills++;

    // Return orb positions to spawn from body
    const orbs = [];
    for (let i = 0; i < this.segmentPositions.length; i += 2) {
      const p = this.segmentPositions[i];
      if (p) orbs.push({ x: p.x, z: p.z });
    }
    orbs.push({ x: this.pos.x, z: this.pos.z });
    return orbs; // server uses these to spawn orbs
  }

  respawn(x, z, heading) {
    this.alive = true;
    this.deathReason = '';
    this.kills = 0;
    this.pos.x = x;
    this.pos.z = z;
    this.heading = heading;
    this.boosting = false;
    this._boostLossAcc = 0;
    this._boostDropAcc = 0;
    this.inputSteer = 0;
    this.inputBoost = false;

    this.targetSegments = this.spawnSegments;
    this.segmentCount = this.targetSegments;

    // Reset path
    this.path.length = 0;
    this.pathDist.length = 0;
    this.totalPathLen = 0;
    const backX = Math.cos(this.heading) * -1;
    const backZ = Math.sin(this.heading) * -1;
    for (let i = 0; i < 120; i++) {
      this.path.push({
        x: this.pos.x + backX * i * PATH_STEP,
        z: this.pos.z + backZ * i * PATH_STEP,
      });
      if (i > 0) {
        this.pathDist.push(PATH_STEP);
        this.totalPathLen += PATH_STEP;
      }
    }

    this._updateSegmentPositions();

    // Reset AI
    this.ai.mode = 'wander';
    this.ai.modeT = rand(0.8, 1.8);
    this.ai.wanderAngle = this.heading;
    this.ai.wanderT = rand(0.6, 1.6);
    this.ai.targetOrbPos = null;
    this.ai.avoidT = 0;
  }

  addToHash(hash) {
    if (!this.alive) return;
    for (const p of this.segmentPositions) {
      hash.insert(p, {
        ownerId: this.id,
        snake: this,
        x: p.x,
        z: p.z,
        r: SEG_RADIUS,
      });
    }
  }

  // Get recent path points for client snapshot (newest first, up to n)
  getRecentPath(n = 6) {
    return this.path
      .slice(0, n)
      .map((p) => [
        Math.round(p.x * 10) / 10,
        Math.round(p.z * 10) / 10,
      ]);
  }
}

// ---- ServerOrbField ----

export class ServerOrbField {
  constructor() {
    this.orbs = []; // array of { id, x, z, colorHex }
    this.hash = new SpatialHash(CELL_SIZE);
    this.nextId = 0;

    for (let i = 0; i < ORB_COUNT; i++) this.spawn();
  }

  randomPos() {
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * (WORLD_RADIUS * 0.93);
    return { x: Math.cos(a) * r, z: Math.sin(a) * r };
  }

  randomColorHex() {
    // HSV with high saturation
    const h = Math.random();
    const s = 0.9,
      v = 1.0;
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    let r, g, b;
    switch (i % 6) {
      case 0: r = v; g = t; b = p; break;
      case 1: r = q; g = v; b = p; break;
      case 2: r = p; g = v; b = t; break;
      case 3: r = p; g = q; b = v; break;
      case 4: r = t; g = p; b = v; break;
      case 5: r = v; g = p; b = q; break;
    }
    const toHex = (n) =>
      Math.round(n * 255)
        .toString(16)
        .padStart(2, '0');
    return '#' + toHex(r) + toHex(g) + toHex(b);
  }

  spawn(pos = null, colorHex = null) {
    const p = pos || this.randomPos();
    const c = colorHex || this.randomColorHex();
    const orb = { id: this.nextId++, x: p.x, z: p.z, colorHex: c };
    this.orbs.push(orb);
    return orb;
  }

  rebuildHash() {
    this.hash.clear();
    for (const o of this.orbs) {
      this.hash.insert(o, o);
    }
  }

  tryEat(headPos, eatRadius) {
    const candidates = this.hash.query(headPos, eatRadius + ORB_RADIUS + 1.0);
    const r = eatRadius + ORB_RADIUS;
    const r2 = r * r;
    let chosen = null;
    let bestD2 = Infinity;
    for (const o of candidates) {
      const dx = o.x - headPos.x;
      const dz = o.z - headPos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < r2 && d2 < bestD2) {
        bestD2 = d2;
        chosen = o;
      }
    }
    if (chosen) {
      const idx = this.orbs.indexOf(chosen);
      if (idx >= 0) this.orbs.splice(idx, 1);
      // Respawn elsewhere
      const newOrb = this.spawn(null, chosen.colorHex);
      return { eaten: chosen, spawned: newOrb };
    }
    return null;
  }

  findNearest(pos, range) {
    const candidates = this.hash.query(pos, range);
    let best = null;
    let bestD2 = range * range;
    for (const o of candidates) {
      const dx = o.x - pos.x;
      const dz = o.z - pos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = o;
      }
    }
    return best;
  }

  spawnAt(x, z, colorHex) {
    // Clamp within world
    const d = Math.hypot(x, z);
    if (d > WORLD_RADIUS * 0.98) {
      const s = (WORLD_RADIUS * 0.98) / d;
      x *= s;
      z *= s;
    }
    return this.spawn({ x, z }, colorHex);
  }

  getFullState() {
    return this.orbs.map((o) => ({
      id: o.id,
      x: Math.round(o.x * 10) / 10,
      z: Math.round(o.z * 10) / 10,
      c: o.colorHex,
    }));
  }
}

// ---- Collision detection ----

export function checkCollisions(snakes, snakeHash) {
  const headR = HEAD_RADIUS * 0.9;
  const queryR = headR + SEG_RADIUS + 0.6;
  const deaths = [];

  for (const s of snakes) {
    if (!s.alive) continue;
    const candidates = snakeHash.query(s.pos, queryR);
    for (const it of candidates) {
      if (it.ownerId === s.id) continue;
      const dx = it.x - s.pos.x;
      const dz = it.z - s.pos.z;
      const d2 = dx * dx + dz * dz;
      const r = headR + it.r * 0.95;
      if (d2 < r * r) {
        const orbPositions = s.kill('Collision', it.snake);
        deaths.push({
          deadId: s.id,
          killerId: it.snake.id,
          reason: 'Collision',
          orbPositions,
        });
        break;
      }
    }
  }

  return deaths;
}
