'use strict';
// End-to-end over real WebSockets: host creates a room, players join, play a round,
// one player "refreshes" and reclaims their seat, the host page reconnects.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { server, rooms } = require('../server/index');

let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `ws://127.0.0.1:${server.address().port}/ws`;
});
test.after(() => {
  for (const ws of clients) ws.terminate();
  for (const e of rooms.values()) e.room.destroy();
  server.close();
});

const clients = [];
function client() {
  const ws = new WebSocket(base);
  clients.push(ws);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    inbox.push(m);
    for (const w of [...waiters]) if (w.pred(m)) {
      waiters.splice(waiters.indexOf(w), 1);
      c.seen = inbox.length;
      w.resolve(m);
    }
  });
  const c = {
    seen: 0,
    ws,
    inbox,
    send: (o) => ws.send(JSON.stringify(o)),
    wait(pred, ms = 3000) {
      // first: an already-received, not-yet-consumed match
      for (let i = c.seen; i < inbox.length; i++) {
        if (pred(inbox[i])) {
          c.seen = i + 1;
          return Promise.resolve(inbox[i]);
        }
      }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error('timeout waiting for message')), ms).unref();
      });
    },
    /** latest state message matching pred (waits for a new one if needed) */
    state(pred = () => true) {
      const states = inbox.filter((m) => m.t === 'state');
      const last = states[states.length - 1];
      if (last && pred(last.state)) {
        c.seen = inbox.length;
        return Promise.resolve(last.state);
      }
      return c.wait((m) => m.t === 'state' && pred(m.state)).then((m) => m.state);
    },
    open: () => new Promise((r) => ws.once('open', r)),
  };
  return c;
}
const deck = {
  name: 'עברית',
  black: ['מה הכי מצחיק? ___.'],
  white: Array.from({ length: 30 }, (_, i) => `תשובה ${i}`),
};

test('full networked game flow with reclaim', async () => {
  const host = client();
  await host.open();
  host.send({ t: 'host:create', deck, settings: { totalRounds: 2 } });
  const hosting = await host.wait((m) => m.t === 'hosting');
  assert.match(hosting.code, /^\d{6}$/);
  const code = hosting.code;

  // unknown code
  const stray = client();
  await stray.open();
  stray.send({ t: 'join:check', code: '000000' });
  assert.equal((await stray.wait((m) => m.t === 'error')).for, 'join:check');

  const players = [];
  for (const name of ['Alice', 'בוב', 'Carol']) {
    const c = client();
    await c.open();
    c.send({ t: 'join:check', code });
    const info = await c.wait((m) => m.t === 'join:info');
    assert.equal(info.reclaimable.length, 0);
    c.send({ t: 'join', code, name });
    c.joined = await c.wait((m) => m.t === 'joined');
    players.push(c);
  }
  await host.state((s) => s.players.length === 3);

  host.send({ t: 'host:start' });
  const s0 = await host.state((s) => s.phase === 'picking');
  const chooserId = s0.round.chooserId;
  const answering = players.filter((p) => p.joined.playerId !== chooserId);

  // each answerer plays first card from their own hand
  for (const p of answering) {
    const st = await p.state((s) => s.phase === 'picking' && s.me);
    p.send({ t: 'play', card: st.me.hand[0].id });
  }
  const judging = await host.state((s) => s.phase === 'judging');
  assert.equal(judging.round.answers.length, 2);
  assert.ok(!JSON.stringify(judging.round.answers).includes(answering[0].joined.playerId), 'answers are anonymous');

  // a player refreshes: their socket drops, a new socket is offered "are you X?"
  const victim = answering[0];
  const victimName = victim.joined.name;
  victim.ws.close();
  await host.state((s) => s.players.some((p) => p.name === victimName && !p.connected));
  const fresh = client();
  await fresh.open();
  fresh.send({ t: 'join:check', code });
  const info = await fresh.wait((m) => m.t === 'join:info');
  assert.deepEqual(info.reclaimable.map((p) => p.name), [victimName]);
  fresh.send({ t: 'join:reclaim', code, playerId: info.reclaimable[0].id });
  const rejoined = await fresh.wait((m) => m.t === 'joined');
  assert.equal(rejoined.playerId, victim.joined.playerId);
  assert.equal(rejoined.name, victimName);
  const fs = await fresh.state((s) => s.phase === 'judging' && s.me);
  assert.equal(fs.me.hand.length, 4, 'hand preserved (minus the played card)');

  // the chooser picks the victim's card
  const chooser = players.find((p) => p.joined.playerId === chooserId);
  chooser.send({ t: 'judge', subId: judging.round.answers[0].id });
  const res = await host.state((s) => s.phase === 'result');
  assert.ok(res.round.winner);

  // host page reload: resume with token
  host.ws.close();
  const host2 = client();
  await host2.open();
  host2.send({ t: 'host:resume', code, hostToken: hosting.hostToken });
  await host2.wait((m) => m.t === 'hosting');
  const hs = await host2.state();
  assert.equal(hs.code, code);
  assert.equal(hs.players.reduce((a, p) => a + p.score, 0), 1);

  // silent resume (network blip, page not reloaded)
  const blip = client();
  await blip.open();
  blip.send({ t: 'resume', code, token: rejoined.token });
  const again = await blip.wait((m) => m.t === 'joined');
  assert.equal(again.playerId, victim.joined.playerId);
  // the older socket of that player gets told it was replaced
  const removed = await fresh.wait((m) => m.t === 'removed');
  assert.match(removed.reason, /somewhere else/);

  // bad host token
  const evil = client();
  await evil.open();
  evil.send({ t: 'host:resume', code, hostToken: 'nope' });
  assert.equal((await evil.wait((m) => m.t === 'error')).for, 'host:resume');

  host2.send({ t: 'host:end' });
  await host2.wait((m) => m.t === 'ended');
  assert.ok(!rooms.has(code));
});

test('http serves app, fonts, packs and QR', async () => {
  const port = server.address().port;
  const get = (p) => fetch(`http://127.0.0.1:${port}${p}`);
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/app.js')).status, 200);
  assert.equal((await get('/fonts/400.css')).status, 200);
  const css = await (await get('/fonts/400.css')).text();
  const heb = css.match(/url\(\.\/(files\/rubik-hebrew-400-normal\.woff2)\)/);
  assert.ok(heb, 'Hebrew subset present');
  assert.equal((await get('/fonts/' + heb[1])).status, 200);
  assert.equal((await get('/packs/hebrew-big.json')).status, 200);
  const qr = await get('/qr.svg?data=hello');
  assert.equal(qr.headers.get('content-type'), 'image/svg+xml');
  assert.equal((await get('/../package.json')).status, 404);
  assert.equal((await get('/%2e%2e/package.json')).status, 404);
});

/* ---------------- regressions from the battle test ---------------- */

test('malformed HTTP requests get 400 and never crash the server', async () => {
  const net = require('net');
  const port = server.address().port;
  for (const p of ['/%', '/%E0%A4%A', '/index.html%00.js', '/fonts/%00']) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${p}`)).status, 400, p);
  }
  await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GET http://[ HTTP/1.1\r\nHost: x\r\n\r\n'));
    s.on('data', () => s.destroy());
    s.on('close', resolve);
    s.on('error', resolve);
  });
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200, 'still alive');
});

async function roomWith(names) {
  const host = client();
  await host.open();
  host.send({ t: 'host:create', deck });
  const { code } = await host.wait((m) => m.t === 'hosting');
  const ps = [];
  for (const name of names) {
    const c = client();
    await c.open();
    c.send({ t: 'join', code, name });
    c.joined = await c.wait((m) => m.t === 'joined');
    ps.push(c);
  }
  return { host, code, ps };
}

test('reclaiming a connected player without their token does not disturb them', async () => {
  const { host, code, ps } = await roomWith(['A', 'B', 'C']);
  const victim = ps[0];
  const attacker = client();
  await attacker.open();
  attacker.send({ t: 'join:reclaim', code, playerId: victim.joined.playerId });
  assert.equal((await attacker.wait((m) => m.t === 'error')).for, 'join:reclaim');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(victim.ws.readyState, WebSocket.OPEN, 'victim socket untouched');
  assert.ok(!victim.inbox.some((m) => m.t === 'removed'));
  const s = await host.state();
  assert.ok(s.players.find((p) => p.id === victim.joined.playerId).connected);
});

test('a double resume on the same socket keeps the player connected', async () => {
  const { host, code, ps } = await roomWith(['A', 'B', 'C']);
  const a = ps[0];
  a.send({ t: 'resume', code, token: a.joined.token });
  a.send({ t: 'resume', code, token: a.joined.token });
  await new Promise((r) => setTimeout(r, 150));
  const s = await host.state();
  assert.ok(s.players.find((p) => p.id === a.joined.playerId).connected, 'still connected');
  const entry = rooms.get(code);
  assert.equal(entry.room.players.get(a.joined.playerId).removeTimer, null, 'no removal timer pending');
});
