'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { Room, validateDeck } = require('./game');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const FONT_DIR = path.join(ROOT, 'node_modules', '@fontsource', 'rubik');
const HEARTBEAT_MS = 20_000; // server -> client ws ping; dead sockets are dropped after ~2 missed pongs
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000; // rooms with nobody connected are cleaned up after 3h

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function serveFile(res, base, rel, cache) {
  const file = path.normalize(path.join(base, rel));
  if (file !== base && !file.startsWith(base + path.sep)) return notFound(res);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cache ? 'public, max-age=604800, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
  });
}
function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function badRequest(res) {
  if (res.headersSent) return res.destroy();
  res.writeHead(400, { 'Content-Type': 'text/plain' });
  res.end('Bad request');
}

// Never let a malformed request reach an unhandled rejection: that would crash the process
// (and end every running game).
const server = http.createServer((req, res) => {
  handleHttp(req, res).catch(() => badRequest(res));
});
async function handleHttp(req, res) {
  let url, p;
  try {
    url = new URL(req.url, 'http://x');
    p = decodeURIComponent(url.pathname);
  } catch {
    return badRequest(res);
  }
  if (p.includes('\0')) return badRequest(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);

  if (p === '/api/info') return json(res, 200, { lan: lanAddresses(), port: PORT });
  if (p === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });
  if (p === '/qr.svg') {
    const data = (url.searchParams.get('data') || '').slice(0, 500);
    if (!data) return notFound(res);
    try {
      const svg = await QRCode.toString(data, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
      return res.end(svg);
    } catch {
      return notFound(res);
    }
  }
  if (p.startsWith('/fonts/')) return serveFile(res, FONT_DIR, p.slice('/fonts/'.length), true);
  if (p === '/' || p === '/index.html') return serveFile(res, PUBLIC_DIR, 'index.html', false);
  return serveFile(res, PUBLIC_DIR, p.slice(1), false);
}

/* ------------------------------------------------------------------ */
/* Rooms                                                               */
/* ------------------------------------------------------------------ */
const rooms = new Map(); // code -> { room, hosts:Set<ws>, players: Map<playerId, ws> }

function newCode() {
  for (let i = 0; i < 1000; i++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!rooms.has(code)) return code;
  }
  throw new Error('No free game codes, try again.');
}

function createRoom(deck, settings) {
  const code = newCode();
  const entry = { room: null, hosts: new Set(), players: new Map(), syncQueued: false };
  entry.room = new Room(code, deck, settings, { onChange: () => scheduleSync(entry) });
  rooms.set(code, entry);
  return entry;
}

// Coalesce many state changes in the same tick into one broadcast.
function scheduleSync(entry) {
  if (entry.syncQueued) return;
  entry.syncQueued = true;
  queueMicrotask(() => {
    entry.syncQueued = false;
    broadcast(entry);
  });
}
function broadcast(entry) {
  const pub = entry.room.publicState();
  const hostMsg = JSON.stringify({ t: 'state', role: 'host', state: pub });
  for (const ws of entry.hosts) send(ws, hostMsg);
  for (const [pid, ws] of entry.players) {
    if (!entry.room.players.has(pid)) {
      // player was removed (timed out / kicked) while this socket is somehow still around
      send(ws, JSON.stringify({ t: 'removed', reason: 'You were removed from the game.' }));
      entry.players.delete(pid);
      ws.ctx = {};
      continue;
    }
    send(ws, JSON.stringify({ t: 'state', role: 'player', state: entry.room.playerState(pid) }));
  }
}
function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

setInterval(() => {
  const now = Date.now();
  for (const [code, entry] of rooms) {
    const anyone = entry.hosts.size > 0 || entry.players.size > 0;
    if (!anyone && now - entry.room.lastActivity > ROOM_IDLE_MS) {
      entry.room.destroy();
      rooms.delete(code);
    }
  }
}, 60_000).unref();

/* ------------------------------------------------------------------ */
/* WebSocket protocol                                                  */
/* ------------------------------------------------------------------ */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

function attachPlayer(ws, entry, p) {
  const prev = entry.players.get(p.id);
  if (prev && prev !== ws) {
    // same player opened in another tab / reconnected before the old socket died
    prev.ctx = {};
    send(prev, { t: 'removed', reason: 'You opened this game somewhere else.' });
    prev.close(4000, 'replaced');
  }
  const c = ws.ctx || {};
  // re-attaching the same seat on the same socket (e.g. a double "resume"): detaching would mark
  // the player we just reconnected as disconnected and start their 30s removal timer
  if (!(c.role === 'player' && c.code === entry.room.code && c.playerId === p.id)) detach(ws);
  ws.ctx = { code: entry.room.code, role: 'player', playerId: p.id };
  entry.players.set(p.id, ws);
  send(ws, { t: 'joined', code: entry.room.code, playerId: p.id, token: p.token, name: p.name });
  scheduleSync(entry);
}
function attachHost(ws, entry) {
  detach(ws);
  ws.ctx = { code: entry.room.code, role: 'host' };
  entry.hosts.add(ws);
  send(ws, { t: 'hosting', code: entry.room.code, hostToken: entry.room.hostToken });
  scheduleSync(entry);
}
function detach(ws) {
  const ctx = ws.ctx || {};
  const entry = ctx.code && rooms.get(ctx.code);
  ws.ctx = {};
  if (!entry) return;
  if (ctx.role === 'host') entry.hosts.delete(ws);
  if (ctx.role === 'player' && entry.players.get(ctx.playerId) === ws) {
    entry.players.delete(ctx.playerId);
    entry.room.markDisconnected(ctx.playerId);
  }
}

const handlers = {
  ping(ws) {
    send(ws, { t: 'pong', now: Date.now() });
  },
  'host:create'(ws, m) {
    const deck = validateDeck(m.deck);
    const entry = createRoom(deck, m.settings);
    attachHost(ws, entry);
  },
  'host:resume'(ws, m) {
    const entry = rooms.get(String(m.code));
    if (!entry || entry.room.hostToken !== m.hostToken) throw new Error('That game no longer exists.');
    attachHost(ws, entry);
  },
  'join:check'(ws, m) {
    const entry = rooms.get(String(m.code || '').trim());
    if (!entry) throw new Error('No game with that code. Check the number on the host screen.');
    send(ws, {
      t: 'join:info',
      code: entry.room.code,
      deckName: entry.room.deck.name,
      phase: entry.room.phase,
      reclaimable: entry.room.reclaimable(m.token),
    });
  },
  join(ws, m) {
    const entry = rooms.get(String(m.code || '').trim());
    if (!entry) throw new Error('That game no longer exists.');
    const p = entry.room.addPlayer(m.name);
    attachPlayer(ws, entry, p);
  },
  'join:reclaim'(ws, m) {
    const entry = rooms.get(String(m.code || '').trim());
    if (!entry) throw new Error('That game no longer exists.');
    // Authorise FIRST (throws if the seat is connected and the token doesn't match). Only then
    // does attachPlayer evict the seat's previous socket (it clears that socket's ctx before closing
    // it, so its close can't mark the reclaimed player disconnected again).
    const p = entry.room.reclaim(String(m.playerId), m.token);
    attachPlayer(ws, entry, p);
  },
  /** Silent resume after a network blip (same page, still holding the player token). */
  resume(ws, m) {
    const entry = rooms.get(String(m.code || '').trim());
    const p = entry && [...entry.room.players.values()].find((x) => x.token === m.token);
    if (!p) {
      send(ws, { t: 'resume:failed', reason: entry ? 'Your seat was given up after being away too long.' : 'That game has ended.' });
      return;
    }
    handlers['join:reclaim'](ws, { code: m.code, playerId: p.id, token: m.token });
  },
  play(ws, m) {
    const { entry, ctx } = playerCtx(ws);
    entry.room.play(ctx.playerId, Number(m.card));
  },
  judge(ws, m) {
    const { entry, ctx } = playerCtx(ws);
    entry.room.judge(ctx.playerId, String(m.subId));
  },
  leave(ws) {
    const { entry, ctx } = playerCtx(ws);
    entry.players.delete(ctx.playerId);
    ws.ctx = {};
    entry.room.removePlayer(ctx.playerId);
    send(ws, { t: 'left' });
  },
  'host:start'(ws) {
    hostCtx(ws).room.start();
  },
  'host:skip'(ws) {
    hostCtx(ws).room.skipRound();
  },
  'host:judge'(ws, m) {
    hostCtx(ws).room.judge(null, String(m.subId), { asHost: true });
  },
  'host:kick'(ws, m) {
    const entry = hostCtx(ws);
    const target = entry.players.get(m.playerId);
    entry.room.kick(String(m.playerId));
    if (target) {
      entry.players.delete(m.playerId);
      target.ctx = {};
      send(target, { t: 'removed', reason: 'The host removed you from the game.' });
    }
  },
  'host:settings'(ws, m) {
    hostCtx(ws).room.updateSettings(m.settings || {});
  },
  'host:lobby'(ws) {
    hostCtx(ws).room.backToLobby();
  },
  'host:end'(ws) {
    const entry = hostCtx(ws);
    entry.room.destroy();
    rooms.delete(entry.room.code);
    for (const p of entry.players.values()) {
      p.ctx = {};
      send(p, { t: 'ended', reason: 'The host ended the game.' });
    }
    for (const h of entry.hosts) {
      h.ctx = {};
      send(h, { t: 'ended', reason: 'Game ended.' });
    }
  },
};
function playerCtx(ws) {
  const ctx = ws.ctx || {};
  const entry = ctx.role === 'player' && rooms.get(ctx.code);
  if (!entry || !entry.room.players.has(ctx.playerId)) throw new Error('You are not in a game.');
  return { entry, ctx };
}
function hostCtx(ws) {
  const ctx = ws.ctx || {};
  const entry = ctx.role === 'host' && rooms.get(ctx.code);
  if (!entry) throw new Error('You are not hosting a game.');
  return entry;
}

wss.on('connection', (ws) => {
  ws.ctx = {};
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (raw) => {
    ws.isAlive = true;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const h = m && typeof m.t === 'string' && Object.hasOwn(handlers, m.t) && handlers[m.t];
    if (!h) return;
    try {
      h(ws, m);
    } catch (e) {
      send(ws, { t: 'error', for: m.t, message: e.message || 'Something went wrong.' });
    }
  });
  ws.on('close', () => detach(ws));
  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate(); // triggers 'close' -> player marked disconnected -> 30s reclaim window
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
}, HEARTBEAT_MS);
heartbeat.unref();
wss.on('close', () => clearInterval(heartbeat));

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`\n  Cards game server running:`);
    console.log(`    This computer:  http://localhost:${PORT}`);
    for (const ip of lanAddresses()) console.log(`    Same Wi-Fi:     http://${ip}:${PORT}`);
    console.log('');
  });
}

module.exports = { server, rooms };
