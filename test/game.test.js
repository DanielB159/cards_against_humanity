'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Room, validateDeck, LIMITS } = require('../server/game');

/** Deterministic fake clock + timers. */
function fakeTime() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) {
        const id = ++seq;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}
const deck = () =>
  validateDeck({
    name: 'Test',
    black: ['השאלה הראשונה ___.', 'Second ___?', 'Third'],
    white: Array.from({ length: 40 }, (_, i) => `answer ${i}`),
  });
function setup(n = 3, settings = {}) {
  const t = fakeTime();
  const room = new Room('123456', deck(), settings, { now: t.now, timers: t.timers });
  const ps = Array.from({ length: n }, (_, i) => room.addPlayer(`P${i}`));
  return { t, room, ps };
}
const answerers = (room, ps) => ps.filter((p) => p.id !== room.round.chooserId);

test('validateDeck rejects bad decks and cleans text', () => {
  assert.throws(() => validateDeck({ black: [], white: [] }), /black/);
  assert.throws(() => validateDeck({ black: ['a'], white: ['x'] }), /10 white/);
  const d = validateDeck({ black: ['  hi   ___ '], white: Array(10).fill('w'), name: '' });
  assert.equal(d.black[0], 'hi ___');
  assert.equal(d.name, 'Custom deck');
});

test('cannot start with fewer than 3 players', () => {
  const { room } = setup(2);
  assert.throws(() => room.start(), /at least 3/);
});

test('full round: picking -> judging -> result -> next round, anonymous answers', () => {
  const { t, room, ps } = setup(4, { endEarly: false });
  room.start();
  assert.equal(room.phase, 'picking');
  for (const p of ps) assert.equal(p.hand.length, 5);
  const [a, b, c] = answerers(room, ps);
  room.play(a.id, a.hand[0]);
  room.play(b.id, b.hand[1]);
  room.play(b.id, b.hand[2]); // change of mind replaces
  room.play(c.id, c.hand[0]);
  assert.equal(room.round.submissions.size, 3);
  assert.equal(room.phase, 'picking', 'endEarly off: waits for the timer');
  t.advance(60_000);
  assert.equal(room.phase, 'judging');
  const pub = room.publicState();
  assert.equal(pub.round.answers.length, 3);
  // no player ids leak in answers
  for (const ans of pub.round.answers) assert.deepEqual(Object.keys(ans).sort(), ['id', 'text']);
  assert.ok(!JSON.stringify(pub.round.answers).includes(a.id));
  // played cards left the hands
  assert.equal(a.hand.length, 4);
  assert.throws(() => room.judge(a.id, pub.round.answers[0].id), /Only the chooser/);
  const bSub = room.round.submissions.get(b.id).id;
  room.judge(room.round.chooserId, bSub);
  assert.equal(room.phase, 'result');
  assert.equal(b.score, 1);
  assert.equal(room.publicState().round.winner.name, b.name);
  const firstChooser = room.round.chooserId;
  t.advance(LIMITS.resultMs);
  assert.equal(room.phase, 'picking');
  assert.notEqual(room.round.chooserId, firstChooser, 'chooser rotates');
  for (const p of ps) assert.equal(p.hand.length, 5, 'hands refilled');
});

test('ends early when everyone answered (default)', () => {
  const { t, room, ps } = setup(3);
  room.start();
  for (const p of answerers(room, ps)) room.play(p.id, p.hand[0]);
  t.advance(1500);
  assert.equal(room.phase, 'judging');
});

test('nobody answers -> round voided and next round starts', () => {
  const { t, room } = setup(3);
  room.start();
  t.advance(60_000);
  assert.equal(room.phase, 'result');
  assert.ok(room.notice);
  t.advance(LIMITS.voidRoundMs);
  assert.equal(room.phase, 'picking');
  assert.equal(room.round.num, 2);
});

/** Play one full turn: every answerer plays, the chooser picks `pick(answers)` (default: first). */
function playTurn(t, room, ps, winnerOf = null) {
  for (const p of answerers(room, ps)) if (p.connected && p.hand.length) room.play(p.id, p.hand[0]);
  t.advance(60_000);
  const sub = winnerOf ? room.round.submissions.get(winnerOf.id).id : room.round.reveal[0];
  room.judge(room.round.chooserId, sub);
  t.advance(LIMITS.resultMs);
}

test('the game lasts totalRounds rounds, each player choosing once per round', () => {
  const { t, room, ps } = setup(3, { totalRounds: 2 });
  room.start();
  const choosers = [];
  for (let i = 0; i < 6; i++) {
    assert.equal(room.phase, 'picking', `turn ${i + 1} is played`);
    const g = room.publicState().progress;
    assert.deepEqual(g, { round: i < 3 ? 1 : 2, totalRounds: 2, turn: (i % 3) + 1, turns: 3 });
    choosers.push(room.round.chooserId);
    playTurn(t, room, ps);
  }
  assert.equal(room.phase, 'gameover');
  assert.deepEqual(choosers, [...ps, ...ps].map((p) => p.id));
  assert.equal(room.publicState().progress, null);
  room.backToLobby();
  assert.equal(room.phase, 'lobby');
  assert.ok(ps.every((p) => p.score === 0));
});

test('everyone tied for the top score is a winner', () => {
  const { t, room, ps } = setup(3, { totalRounds: 1 });
  room.start();
  playTurn(t, room, ps, ps[1]); // P0 chooses, P1 wins
  playTurn(t, room, ps, ps[2]); // P1 chooses, P2 wins
  playTurn(t, room, ps, ps[1]); // P2 chooses, P1 wins
  assert.equal(room.phase, 'gameover');
  assert.deepEqual(room.winnerIds, [ps[1].id]);

  room.backToLobby();
  room.start();
  playTurn(t, room, ps, ps[1]);
  playTurn(t, room, ps, ps[2]);
  playTurn(t, room, ps, ps[0]);
  assert.deepEqual(new Set(room.winnerIds), new Set(ps.map((p) => p.id)), 'three-way tie');
});

test('a player joining mid-round still gets a turn as chooser in that round', () => {
  const { t, room, ps } = setup(3, { totalRounds: 1 });
  room.start();
  playTurn(t, room, ps);
  const late = room.addPlayer('Late');
  ps.push(late);
  assert.equal(room.publicState().progress.turns, 4);
  const choosers = [ps[0].id];
  while (room.phase !== 'gameover') {
    choosers.push(room.round.chooserId);
    playTurn(t, room, ps);
  }
  assert.deepEqual(choosers, ps.map((p) => p.id));
});

test('a disconnected player is skipped as chooser, and the last round still ends', () => {
  const { t, room, ps } = setup(4, { totalRounds: 1 });
  room.start();
  room.markDisconnected(ps[1].id);
  playTurn(t, room, ps); // P0 chooses
  assert.equal(room.round.chooserId, ps[2].id, 'P1 is away: skipped');
  playTurn(t, room, ps);
  playTurn(t, room, ps); // P3
  assert.equal(room.phase, 'gameover');
});

test('host skipping the last result ends the game', () => {
  const { t, room, ps } = setup(3, { totalRounds: 1 });
  room.start();
  playTurn(t, room, ps);
  playTurn(t, room, ps);
  for (const p of answerers(room, ps)) room.play(p.id, p.hand[0]);
  t.advance(60_000);
  room.judge(room.round.chooserId, room.round.reveal[0]);
  room.skipRound();
  assert.equal(room.phase, 'gameover');
});

test('lowering total rounds below the current round ends the game after this turn', () => {
  const { t, room, ps } = setup(3, { totalRounds: 3 });
  room.start();
  for (let i = 0; i < 4; i++) playTurn(t, room, ps); // now in round 2
  assert.equal(room.publicState().progress.round, 2);
  room.updateSettings({ totalRounds: 1 });
  assert.equal(room.phase, 'picking', 'the current turn is played out');
  playTurn(t, room, ps);
  assert.equal(room.phase, 'gameover');
});
test('disconnect keeps the player for 30s and allows reclaim with score intact', () => {
  const { t, room, ps } = setup(3, { totalRounds: 20 });
  room.start();
  const [a] = answerers(room, ps);
  a.score = 4;
  room.markDisconnected(a.id);
  assert.deepEqual(room.reclaimable().map((p) => p.name), [a.name]);
  t.advance(20_000);
  const back = room.reclaim(a.id);
  assert.equal(back, a);
  assert.equal(a.connected, true);
  assert.equal(a.score, 4);
  t.advance(60_000);
  assert.ok(room.players.has(a.id), 'not removed after reclaim');
});

test('after 30s the disconnected player is gone and cannot be reclaimed', () => {
  const { t, room, ps } = setup(4);
  room.start();
  const [a] = answerers(room, ps);
  room.markDisconnected(a.id);
  t.advance(LIMITS.reclaimWindowMs + 1);
  assert.ok(!room.players.has(a.id));
  assert.throws(() => room.reclaim(a.id), /no longer/);
  assert.equal(room.reclaimable().length, 0);
});

test('connected player cannot be hijacked without their token', () => {
  const { room, ps } = setup(3);
  assert.throws(() => room.reclaim(ps[0].id), /already connected/);
  assert.equal(room.reclaim(ps[0].id, ps[0].token), ps[0]);
});

test('chooser leaving voids the round', () => {
  const { t, room } = setup(4);
  room.start();
  const chooser = room.round.chooserId;
  room.markDisconnected(chooser);
  t.advance(LIMITS.reclaimWindowMs + 1);
  assert.equal(room.phase, 'result');
  assert.match(room.notice, /chooser/);
  t.advance(LIMITS.voidRoundMs);
  assert.equal(room.phase, 'picking');
});

test('dropping below 3 players pauses and auto-resumes', () => {
  const { t, room, ps } = setup(3);
  room.start();
  const leaver = answerers(room, ps)[0];
  room.removePlayer(leaver.id);
  t.advance(61_000);
  // round ends (no answers) then the next round can't start
  t.advance(LIMITS.voidRoundMs + LIMITS.resultMs);
  assert.equal(room.phase, 'waiting');
  const newbie = room.addPlayer('Late');
  assert.equal(room.phase, 'picking');
  assert.equal(newbie.score, 0);
  assert.equal(newbie.hand.length, 5);
});

test('mid-game joiner gets a hand and can play right away', () => {
  const { room } = setup(3);
  room.start();
  const late = room.addPlayer('Late');
  assert.equal(late.hand.length, 5);
  room.play(late.id, late.hand[0]);
  assert.ok(room.round.submissions.has(late.id));
});

test('host can judge only when chooser is disconnected', () => {
  const { t, room, ps } = setup(4, { endEarly: false });
  room.start();
  const [a] = answerers(room, ps);
  room.play(a.id, a.hand[0]);
  t.advance(60_000);
  const sub = room.publicState().round.answers[0].id;
  assert.throws(() => room.judge(null, sub, { asHost: true }), /let them pick/);
  room.markDisconnected(room.round.chooserId);
  room.judge(null, sub, { asHost: true });
  assert.equal(a.score, 1);
});

test('white cards are conserved across many rounds (no duplicates / leaks)', () => {
  const { t, room, ps } = setup(5, { totalRounds: 20 });
  room.start();
  for (let i = 0; i < 40; i++) {
    for (const p of answerers(room, ps)) if (p.connected) room.play(p.id, p.hand[i % p.hand.length]);
    t.advance(60_000);
    if (room.phase === 'judging') room.judge(room.round.chooserId, room.publicState().round.answers[0].id);
    t.advance(LIMITS.resultMs);
    const all = [...room.whiteDraw, ...room.whiteDiscard, ...ps.flatMap((p) => p.hand)];
    if (room.round) for (const s of room.round.submissions.values()) if (room.phase !== 'picking') all.push(s.card);
    assert.equal(new Set(all).size, all.length, `duplicate card at round ${i}`);
    assert.equal(all.length, 40, `card leak at round ${i}`);
  }
});

test('names are de-duplicated', () => {
  const { room } = setup(0);
  assert.equal(room.addPlayer('Dana').name, 'Dana');
  assert.equal(room.addPlayer('dana').name, 'dana 2');
  assert.equal(room.addPlayer('דנה').name, 'דנה');
});

/* ---------------- regressions from the battle test ---------------- */

test('a deck too small for every hand is dealt fairly, and empty hands do not block early end', () => {
  // 40 white cards, 10 players x 12 = 120 wanted
  const { t, room, ps } = setup(10, { handSize: 12 });
  room.start();
  const sizes = ps.map((p) => p.hand.length);
  assert.ok(Math.min(...sizes) >= 3, `everyone gets cards: ${sizes}`);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `shared evenly: ${sizes}`);
  for (let round = 0; round < 6; round++) {
    for (const p of answerers(room, ps)) if (p.hand.length) room.play(p.id, p.hand[0]);
    t.advance(1300);
    assert.equal(room.phase, 'judging', 'ended early (did not wait for the full timer)');
    room.judge(room.round.chooserId, room.round.reveal[0]);
    t.advance(LIMITS.resultMs);
  }
});

test('chooser rotation continues from the seat of a chooser who left', () => {
  const { t, room, ps } = setup(4, { totalRounds: 20 });
  room.start();
  assert.equal(room.round.chooserId, ps[0].id);
  for (const p of answerers(room, ps)) room.play(p.id, p.hand[0]);
  t.advance(1300);
  room.judge(ps[0].id, room.round.reveal[0]);
  t.advance(LIMITS.resultMs);
  assert.equal(room.round.chooserId, ps[1].id);
  room.removePlayer(ps[1].id); // chooser leaves -> round voided
  t.advance(LIMITS.voidRoundMs);
  assert.equal(room.round.chooserId, ps[2].id, 'next seat, not back to the first player');
});


test('a player joining during the "everyone answered" beat gets the rest of the round', () => {
  const { t, room, ps } = setup(3);
  room.start();
  for (const p of answerers(room, ps)) room.play(p.id, p.hand[0]);
  t.advance(500); // inside the 1.2s beat
  const late = room.addPlayer('Late');
  t.advance(1000);
  assert.equal(room.phase, 'picking', 'waits for the newcomer');
  room.play(late.id, late.hand[0]);
  t.advance(1300);
  assert.equal(room.phase, 'judging');
  assert.equal(room.round.reveal.length, 3);
});

test('default hand size is 5', () => {
  const { room, ps } = setup(3);
  room.start();
  for (const p of ps) assert.equal(p.hand.length, 5);
});

test('"Play again" keeps used black cards out until the whole deck has gone round', () => {
  // 9 black cards; a 3-player, 1-round game uses 3 of them
  const t = fakeTime();
  const d = validateDeck({ black: Array.from({ length: 9 }, (_, i) => `Q${i} ___`), white: Array.from({ length: 40 }, (_, i) => `a${i}`) });
  const room = new Room('123456', d, { totalRounds: 1 }, { now: t.now, timers: t.timers });
  const ps = ['A', 'B', 'C'].map((n) => room.addPlayer(n));
  const seen = [];
  const playOneGame = () => {
    room.start();
    while (room.phase !== 'gameover') {
      seen.push(room.round.blackIdx);
      playTurn(t, room, ps);
    }
    room.backToLobby();
  };
  playOneGame();
  playOneGame();
  playOneGame();
  assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4, 5, 6, 7, 8], `3 games, 9 different questions: ${seen}`);
  playOneGame(); // deck exhausted -> reshuffled, so any card may come back now
  assert.equal(seen.length, 12);
});

test('"Back to lobby" mid-game also counts the current question as used', () => {
  const { room } = setup(3);
  room.start();
  const first = room.round.blackIdx;
  room.backToLobby();
  room.start();
  assert.notEqual(room.round.blackIdx, first);
});
