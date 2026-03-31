import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SpatialHash,
  ServerSnake,
  ServerOrbField,
  checkCollisions,
  rotateTowardsAngle,
  WORLD_RADIUS,
  HEAD_RADIUS,
  SEG_RADIUS,
  CELL_SIZE,
  BASE_SPEED,
  BOOST_MIN_LENGTH,
} from './game-logic.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeOrbField() {
  return new ServerOrbField();
}

function makeSnakeHash() {
  return new SpatialHash(CELL_SIZE);
}

function makeSnake(id, opts = {}) {
  return new ServerSnake(id, {
    name: opts.name || 'test-' + id,
    isPlayer: opts.isPlayer ?? true,
    x: opts.x ?? 0,
    z: opts.z ?? 0,
    heading: opts.heading ?? 0,
    initialSegments: opts.initialSegments ?? 26,
    colorHex: opts.colorHex ?? '#ff0000',
  });
}

// ---------------------------------------------------------------------------
// 1. SpatialHash
// ---------------------------------------------------------------------------

describe('SpatialHash', () => {
  it('should insert and query items', () => {
    const h = new SpatialHash(6);
    h.insert({ x: 5, z: 5 }, { id: 1 });
    const results = h.query({ x: 5, z: 5 }, 3);
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 1);
  });

  it('should return empty array when nothing inserted', () => {
    const h = new SpatialHash(6);
    const results = h.query({ x: 10, z: 10 }, 5);
    assert.equal(results.length, 0);
  });

  it('should filter by query radius correctly', () => {
    const h = new SpatialHash(6);
    h.insert({ x: 0, z: 0 }, { id: 'near' });
    h.insert({ x: 100, z: 100 }, { id: 'far' });
    const results = h.query({ x: 0, z: 0 }, 5);
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 'near');
  });
});

// ---------------------------------------------------------------------------
// 2. rotateTowardsAngle
// ---------------------------------------------------------------------------

describe('rotateTowardsAngle', () => {
  it('should reach target when maxDelta is large enough', () => {
    const result = rotateTowardsAngle(0, Math.PI / 2, Math.PI);
    assert.ok(
      Math.abs(result - Math.PI / 2) < 1e-9,
      `Expected ~PI/2 but got ${result}`
    );
  });

  it('should move by exactly maxDelta when target is far away', () => {
    const result = rotateTowardsAngle(0, Math.PI / 2, 0.1);
    assert.ok(
      Math.abs(result - 0.1) < 1e-9,
      `Expected ~0.1 but got ${result}`
    );
  });

  it('should take the short path when wrapping past PI', () => {
    // From 0.1 toward a target at 2PI-0.1 (≈6.18). The short path is
    // to go negative (clockwise), distance ~0.2, not the long way around ~6.08.
    const current = 0.1;
    const target = Math.PI * 2 - 0.1; // ≈ 6.183
    const result = rotateTowardsAngle(current, target, 0.5);
    // Short path means result should be less than current (moved negative).
    assert.ok(
      result < current,
      `Expected result < ${current} (short path negative), got ${result}`
    );
    // And the movement should be small (~0.2), not large (~6).
    assert.ok(
      Math.abs(result - current) < 0.5,
      `Expected small movement, got delta=${Math.abs(result - current)}`
    );
  });
});

// ---------------------------------------------------------------------------
// 3. ServerSnake movement
// ---------------------------------------------------------------------------

describe('ServerSnake movement', () => {
  it('should move in x direction when heading is 0', () => {
    const snake = makeSnake('s1', { x: 0, z: 0, heading: 0 });
    const orbs = makeOrbField();
    orbs.rebuildHash();
    const hash = makeSnakeHash();

    snake.update(0.05, orbs, hash);

    assert.ok(snake.pos.x > 0, `Expected positive x, got ${snake.pos.x}`);
    assert.ok(
      Math.abs(snake.pos.z) < 0.01,
      `Expected z near 0, got ${snake.pos.z}`
    );
  });

  it('should kill snake that crosses the boundary', () => {
    // Place snake just inside the boundary, heading outward
    const snake = makeSnake('s2', {
      x: WORLD_RADIUS - 0.1,
      z: 0,
      heading: 0,
    });
    const orbs = makeOrbField();
    orbs.rebuildHash();
    const hash = makeSnakeHash();
    let deathResult = null;

    // Several updates to push it past the boundary
    for (let i = 0; i < 20; i++) {
      deathResult = snake.update(0.05, orbs, hash);
      if (!snake.alive) break;
    }

    assert.equal(snake.alive, false);
    assert.equal(snake.deathReason, 'Boundary');
    assert.equal(deathResult?.death?.reason, 'Boundary');
    assert.ok(
      Array.isArray(deathResult?.death?.orbPositions) &&
        deathResult.death.orbPositions.length > 0,
      'Boundary death should return orb positions for server events'
    );
  });

  it('should respawn at its original starting length', () => {
    const snake = makeSnake('s3', {
      x: 0,
      z: 0,
      heading: 0,
      initialSegments: 10,
    });

    snake.segmentCount = 37;
    snake.targetSegments = 37;
    snake.kills = 4;
    snake.kill('Collision');

    snake.respawn(5, -3, Math.PI / 2);

    assert.equal(snake.alive, true);
    assert.equal(snake.segmentCount, 10);
    assert.equal(snake.targetSegments, 10);
    assert.equal(snake.kills, 0);
  });

  it('should gain exactly one segment target when eating one orb', () => {
    const orbs = makeOrbField();
    const target = orbs.orbs[0];
    orbs.rebuildHash();

    const snake = makeSnake('s4', {
      x: target.x,
      z: target.z,
      heading: 0,
      initialSegments: 10,
    });
    const hash = makeSnakeHash();

    const beforeTarget = snake.targetSegments;
    const eatResult = snake.update(0, orbs, hash);

    assert.ok(eatResult?.eatResult, 'Snake should eat the orb it starts on');
    assert.equal(
      snake.targetSegments,
      beforeTarget + 1,
      'One orb should add exactly one target segment'
    );

    snake.update(0.05, orbs, hash);
    assert.equal(snake.segmentCount, 11);
  });
});

// ---------------------------------------------------------------------------
// 4. ServerSnake AI
// ---------------------------------------------------------------------------

describe('ServerSnake AI', () => {
  it('should stay alive and move after several updates', () => {
    const snake = makeSnake('ai1', {
      x: 0,
      z: 0,
      heading: 0,
      isPlayer: false,
      name: 'AI-test',
    });
    const orbs = makeOrbField();
    const hash = makeSnakeHash();

    for (let i = 0; i < 30; i++) {
      orbs.rebuildHash();
      hash.clear();
      snake.addToHash(hash);
      snake.update(0.05, orbs, hash);
    }

    assert.ok(snake.alive, 'AI snake should still be alive');
    const dist = Math.hypot(snake.pos.x, snake.pos.z);
    assert.ok(dist > 0.5, `AI snake should have moved, distance=${dist}`);
  });

  it('should steer toward center when near boundary', () => {
    // Place AI snake near the edge heading outward
    const snake = makeSnake('ai2', {
      x: WORLD_RADIUS * 0.9,
      z: 0,
      heading: 0, // heading away from center
      isPlayer: false,
    });
    const orbs = makeOrbField();
    const hash = makeSnakeHash();

    const initialHeading = snake.heading;

    // Run several updates — boundary avoidance should kick in
    for (let i = 0; i < 20; i++) {
      orbs.rebuildHash();
      hash.clear();
      snake.addToHash(hash);
      snake.update(0.05, orbs, hash);
      if (!snake.alive) break;
    }

    // Heading should have changed from 0 (pointing away from center)
    assert.ok(
      Math.abs(snake.heading - initialHeading) > 0.1,
      `Heading should have changed toward center, delta=${Math.abs(snake.heading - initialHeading)}`
    );
  });
});

// ---------------------------------------------------------------------------
// 5. ServerOrbField
// ---------------------------------------------------------------------------

describe('ServerOrbField', () => {
  it('should start with 320 orbs', () => {
    const field = new ServerOrbField();
    assert.equal(field.orbs.length, 320);
  });

  it('should eat an orb at its position and keep total at 320', () => {
    const field = new ServerOrbField();
    field.rebuildHash();

    // Pick the first orb and try to eat at its exact position
    const target = field.orbs[0];
    const result = field.tryEat({ x: target.x, z: target.z }, HEAD_RADIUS);

    assert.ok(result !== null, 'Should have eaten an orb');
    assert.ok(result.eaten, 'Should return eaten orb');
    assert.ok(result.spawned, 'Should return spawned replacement');
    assert.equal(field.orbs.length, 320, 'Total orb count should stay at 320');
  });

  it('should return null when eating far from any orb', () => {
    const field = new ServerOrbField();
    field.rebuildHash();

    // Query way outside the world — no orbs here
    const result = field.tryEat({ x: 99999, z: 99999 }, HEAD_RADIUS);
    assert.equal(result, null);
  });

  it('should return array of correct length from getFullState', () => {
    const field = new ServerOrbField();
    const state = field.getFullState();
    assert.equal(state.length, 320);
    // Each entry should have id, x, z, c
    assert.ok('id' in state[0]);
    assert.ok('x' in state[0]);
    assert.ok('z' in state[0]);
    assert.ok('c' in state[0]);
  });
});

// ---------------------------------------------------------------------------
// 6. checkCollisions
// ---------------------------------------------------------------------------

describe('checkCollisions', () => {
  it('should detect death when head overlaps another snake body segment', () => {
    const snakeA = makeSnake('a', { x: 0, z: 0, heading: 0 });
    const snakeB = makeSnake('b', { x: 20, z: 0, heading: Math.PI });

    // We need B's body segments in the hash. Run a few updates so segments populate.
    const orbs = makeOrbField();
    orbs.rebuildHash();
    const hash = makeSnakeHash();

    // Manually place snakeA's head right on top of one of snakeB's body segments.
    // First ensure snakeB has segments.
    assert.ok(
      snakeB.segmentPositions.length > 0,
      'snakeB should have segment positions'
    );

    // Move snakeA's head to snakeB's first segment
    const seg = snakeB.segmentPositions[0];
    snakeA.pos.x = seg.x;
    snakeA.pos.z = seg.z;

    // Build collision hash with snakeB's body
    hash.clear();
    snakeB.addToHash(hash);

    const deaths = checkCollisions([snakeA, snakeB], hash);
    assert.ok(deaths.length > 0, 'Should detect at least one death');
    assert.equal(deaths[0].deadId, 'a');
    assert.equal(deaths[0].killerId, 'b');
  });

  it('should NOT cause self-collision', () => {
    const snake = makeSnake('solo', { x: 0, z: 0, heading: 0 });
    const hash = makeSnakeHash();

    hash.clear();
    snake.addToHash(hash);

    const deaths = checkCollisions([snake], hash);
    assert.equal(deaths.length, 0, 'Snake should not collide with itself');
  });

  it('should not detect collision when snakes are far apart', () => {
    const snakeA = makeSnake('far1', { x: 0, z: 0, heading: 0 });
    const snakeB = makeSnake('far2', { x: 80, z: 80, heading: 0 });

    const hash = makeSnakeHash();
    snakeA.addToHash(hash);
    snakeB.addToHash(hash);

    const deaths = checkCollisions([snakeA, snakeB], hash);
    assert.equal(deaths.length, 0, 'Far-apart snakes should not collide');
  });
});

// ---------------------------------------------------------------------------
// 7. ServerSnake boost
// ---------------------------------------------------------------------------

describe('ServerSnake boost', () => {
  it('should lose segments when boosting', () => {
    const snake = makeSnake('boost1', {
      x: 0,
      z: 0,
      heading: 0,
      initialSegments: 40, // well above BOOST_MIN_LENGTH
    });

    const orbs = makeOrbField();
    const hash = makeSnakeHash();

    const initialSegments = snake.segmentCount;
    // For player snakes, update() reads inputBoost to set boosting.
    snake.inputBoost = true;

    // Run many updates to accumulate boost mass loss.
    // Place snake at center heading inward so it doesn't hit boundary or eat orbs easily.
    for (let i = 0; i < 100; i++) {
      orbs.rebuildHash();
      hash.clear();
      snake.addToHash(hash);
      snake.update(0.05, orbs, hash);
      if (!snake.alive) break;
    }

    assert.ok(snake.alive, 'Snake should still be alive');
    assert.ok(
      snake.segmentCount < initialSegments,
      `Segments should decrease: started at ${initialSegments}, now ${snake.segmentCount}`
    );
  });
});
