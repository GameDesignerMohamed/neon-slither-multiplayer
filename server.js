import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import {
  WORLD_RADIUS, ORB_COUNT, BASE_SPEED, BOOST_MULT, TURN_RATE,
  AI_COUNT, CELL_SIZE, HEAD_RADIUS, SEG_RADIUS, SEG_SPACING,
  PATH_STEP, BOOST_MIN_LENGTH, BOOST_MASS_LOSS_PER_SEC, ORB_RADIUS,
  clamp, lerp, rand, randInt, rotateTowardsAngle,
  SpatialHash, ServerSnake, ServerOrbField,
  checkCollisions
} from './game-logic.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const round1 = v => Math.round(v * 10) / 10;
const round2 = v => Math.round(v * 100) / 100;

const MIME_TYPES = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.png':  'image/png',
};

function randomSpawnPos() {
  const a = Math.random() * Math.PI * 2;
  const r = Math.sqrt(Math.random()) * WORLD_RADIUS * 0.65;
  return { x: Math.cos(a) * r, z: Math.sin(a) * r };
}

function broadcast(msg) {
  const str = typeof msg === 'string' ? msg : JSON.stringify(msg);
  for (const [ws] of players) {
    if (ws.readyState === 1) ws.send(str);
  }
}

// ---------------------------------------------------------------------------
// HTTP server — static files from ./public/
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.join(PUBLIC_DIR, urlPath);

  // Prevent directory traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
});

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------

const MAX_PLAYERS = 20;

const wss = new WebSocketServer({ server });

// ---------------------------------------------------------------------------
// Game state
// ---------------------------------------------------------------------------

let nextPlayerId = 1;
const players = new Map();          // ws → { id, snake, lastInputSeq }
const snakeHash = new SpatialHash(CELL_SIZE);
const orbField = new ServerOrbField();
const allSnakes = [];               // players + AI

// Spawn AI snakes on startup
for (let i = 0; i < AI_COUNT; i++) {
  const a = Math.random() * Math.PI * 2;
  const r = Math.sqrt(Math.random()) * WORLD_RADIUS * 0.75 + 18;
  const snake = new ServerSnake(nextPlayerId++, {
    name: `Neon-${i + 1}`,
    x: Math.cos(a) * r,
    z: Math.sin(a) * r,
    heading: rand(0, Math.PI * 2),
    initialSegments: randInt(20, 34),
  });
  allSnakes.push(snake);
}

// ---------------------------------------------------------------------------
// Connection handling
// ---------------------------------------------------------------------------

wss.on('connection', (ws) => {
  // Enforce max players — close immediately if at capacity
  if (players.size >= MAX_PLAYERS) {
    ws.close(1013, 'Server full');
    return;
  }

  console.log(`[ws] new connection (${players.size + 1} players)`);

  let player = null;   // set after join message

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // ignore malformed messages
    }

    // --- Join -----------------------------------------------------------
    if (msg.t === 'j') {
      if (player) return; // already joined

      const id = nextPlayerId++;
      const spawn = randomSpawnPos();
      const snake = new ServerSnake(id, {
        name: String(msg.name || 'Anon').slice(0, 16),
        isPlayer: true,
        x: spawn.x,
        z: spawn.z,
        heading: rand(0, Math.PI * 2),
        initialSegments: 10,
      });

      player = { id, snake, lastInputSeq: 0 };
      snake.lastInputSeq = 0;
      players.set(ws, player);
      allSnakes.push(snake);

      // Send welcome
      ws.send(JSON.stringify({
        t: 'w',
        id,
        cfg: {
          WORLD_RADIUS, BASE_SPEED, BOOST_MULT, TURN_RATE,
          HEAD_RADIUS, SEG_RADIUS, SEG_SPACING, PATH_STEP,
          BOOST_MIN_LENGTH, BOOST_MASS_LOSS_PER_SEC, ORB_RADIUS,
        },
        orbs: orbField.getFullState(),
      }));

      // Broadcast spawn to other players
      broadcast({
        t: 'sp',
        id,
        x: round1(spawn.x),
        z: round1(spawn.z),
        h: round2(snake.heading),
        seg: snake.segmentCount,
        color: snake.colorHex,
        name: snake.name,
      });

      console.log(`[ws] player ${id} "${snake.name}" joined`);
      return;
    }

    // Everything below requires an active player
    if (!player) return;

    // --- Input ----------------------------------------------------------
    if (msg.t === 'i') {
      player.snake.inputSteer = msg.steer ?? 0;
      player.snake.inputBoost = !!msg.boost;
      player.snake.lastInputSeq = msg.seq ?? 0;
      player.lastInputSeq = player.snake.lastInputSeq;
      return;
    }

    // --- Respawn --------------------------------------------------------
    if (msg.t === 'r') {
      if (player.snake.alive) return;
      const spawn = randomSpawnPos();
      player.snake.respawn(spawn.x, spawn.z, rand(0, Math.PI * 2));
      broadcast({
        t: 'sp',
        id: player.id,
        x: round1(spawn.x),
        z: round1(spawn.z),
        h: round2(player.snake.heading),
        seg: player.snake.segmentCount,
        color: player.snake.colorHex,
        name: player.snake.name,
      });
      return;
    }

    // --- Ping -----------------------------------------------------------
    if (msg.t === 'p') {
      ws.send(JSON.stringify({ t: 'pp', c: msg.c, s: Date.now() }));
      return;
    }
  });

  ws.on('error', (err) => {
    console.error(`[ws] error for player ${player?.id ?? '(pending)'}:`, err.message);
  });

  ws.on('close', () => {
    if (!player) {
      console.log('[ws] pending connection closed');
      return;
    }

    console.log(`[ws] player ${player.id} "${player.snake.name}" disconnected`);

    // Kill the snake and broadcast death
    if (player.snake.alive) {
      const orbPositions = player.snake.kill('disconnect', null);
      for (const op of orbPositions) {
        const spawned = orbField.spawnAt(op.x, op.z, player.snake.colorHex);
        broadcast({
          t: 'os',
          id: spawned.id,
          x: round1(spawned.x),
          z: round1(spawned.z),
          c: spawned.colorHex,
        });
      }
      broadcast({ t: 'd', id: player.id, killer: null, reason: 'disconnect' });
    }

    // Remove from players map
    players.delete(ws);

    // Remove from allSnakes
    const idx = allSnakes.indexOf(player.snake);
    if (idx !== -1) allSnakes.splice(idx, 1);

    // Spawn a replacement AI after 5 seconds
    setTimeout(() => {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * WORLD_RADIUS * 0.75 + 18;
      const aiSnake = new ServerSnake(nextPlayerId++, {
        name: `Neon-${nextPlayerId - 1}`,
        x: Math.cos(a) * r,
        z: Math.sin(a) * r,
        heading: rand(0, Math.PI * 2),
        initialSegments: randInt(20, 34),
      });
      allSnakes.push(aiSnake);
      console.log(`[ai] spawned replacement AI ${aiSnake.id}`);
    }, 5000);
  });
});

// ---------------------------------------------------------------------------
// Game tick loop — 20 Hz
// ---------------------------------------------------------------------------

let tick = 0;

const tickInterval = setInterval(() => {
  tick++;
  const dt = 0.05; // fixed timestep

  // Rebuild orb hash
  orbField.rebuildHash();

  // Rebuild snake hash (for AI steering)
  snakeHash.clear();
  for (const s of allSnakes) s.addToHash(snakeHash);

  // Update all snakes
  const events = [];
  for (const s of allSnakes) {
    if (!s.alive) continue;
    const result = s.update(dt, orbField, snakeHash);
    if (result) {
      if (result.eatResult) {
        events.push({ t: 'oe', id: result.eatResult.eaten.id });
        events.push({
          t: 'os',
          id: result.eatResult.spawned.id,
          x: round1(result.eatResult.spawned.x),
          z: round1(result.eatResult.spawned.z),
          c: result.eatResult.spawned.colorHex,
        });
      }
      if (result.droppedOrb) {
        const spawned = orbField.spawnAt(result.droppedOrb.x, result.droppedOrb.z, s.colorHex);
        events.push({
          t: 'os',
          id: spawned.id,
          x: round1(spawned.x),
          z: round1(spawned.z),
          c: spawned.colorHex,
        });
      }
    }
  }

  // Rebuild hash after movement for collision detection
  snakeHash.clear();
  for (const s of allSnakes) s.addToHash(snakeHash);

  // Check collisions
  const deaths = checkCollisions(allSnakes, snakeHash);
  for (const d of deaths) {
    // Spawn orbs from dead body
    for (const op of d.orbPositions) {
      const deadSnake = allSnakes.find(s => s.id === d.deadId);
      const spawned = orbField.spawnAt(op.x, op.z, deadSnake?.colorHex || '#ffffff');
      events.push({
        t: 'os',
        id: spawned.id,
        x: round1(spawned.x),
        z: round1(spawned.z),
        c: spawned.colorHex,
      });
    }
    events.push({ t: 'd', id: d.deadId, killer: d.killerId, reason: d.reason });
  }

  // Respawn dead AI snakes after a delay
  for (const s of allSnakes) {
    if (s.isAI && !s.alive) {
      if (!s._respawnTimer) s._respawnTimer = rand(1.5, 3.5);
      s._respawnTimer -= dt;
      if (s._respawnTimer <= 0) {
        s._respawnTimer = null;
        const a = Math.random() * Math.PI * 2;
        const r = WORLD_RADIUS * 0.6 + Math.sqrt(Math.random()) * WORLD_RADIUS * 0.25;
        s.respawn(Math.cos(a) * r, Math.sin(a) * r, rand(0, Math.PI * 2));
        events.push({
          t: 'sp',
          id: s.id,
          x: round1(s.pos.x),
          z: round1(s.pos.z),
          h: round2(s.heading),
          seg: s.segmentCount,
          color: s.colorHex,
          name: s.name,
          ai: 1,
        });
      }
    }
  }

  // Build snapshot — serialize once, patch ack per client
  const snakesData = allSnakes.filter(s => s.alive).map(s => ({
    id: s.id,
    x: round1(s.pos.x),
    z: round1(s.pos.z),
    h: round2(s.heading),
    seg: s.segmentCount,
    b: s.boosting ? 1 : 0,
    ai: s.isAI ? 1 : 0,
    name: s.name,
    color: s.colorHex,
    path: s.getRecentPath(6),
  }));

  // Leaderboard — top 5 by segment count
  const lb = allSnakes
    .filter(s => s.alive)
    .sort((a, b) => b.segmentCount - a.segmentCount)
    .slice(0, 5)
    .map(s => ({ id: s.id, name: s.name, seg: s.segmentCount }));

  const baseSnapshot = JSON.stringify({
    t: 's',
    tick,
    ack: '__ACK__',
    snakes: snakesData,
    lb,
    ev: events,
  });

  // Send to each player with their personal ack sequence
  for (const [ws, pl] of players) {
    if (ws.readyState !== 1) continue; // OPEN
    const msg = baseSnapshot.replace('"__ACK__"', String(pl.snake.lastInputSeq));
    ws.send(msg);
  }
}, 50);

// ---------------------------------------------------------------------------
// Start listening
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`[server] Neon Slither running on http://localhost:${PORT}`);
  console.log(`[server] AI snakes: ${AI_COUNT}, max players: ${MAX_PLAYERS}`);
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

function shutdown() {
  console.log('\n[server] shutting down...');
  clearInterval(tickInterval);

  // Close all WebSocket connections
  for (const [ws] of players) {
    try { ws.close(1001, 'Server shutting down'); } catch { /* ignore */ }
  }

  wss.close(() => {
    server.close(() => {
      console.log('[server] goodbye');
      process.exit(0);
    });
  });

  // Force exit after 3 seconds if graceful close stalls
  setTimeout(() => process.exit(0), 3000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
