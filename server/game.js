'use strict';
/**
 * Pure-ish game/room logic. Networking lives in server/index.js.
 * A Room calls `this.onChange()` whenever state changed and clients should be re-synced.
 */
const crypto = require('crypto');

const DEFAULTS = {
  totalRounds: 3, // a round = every player is the chooser once
  roundSeconds: 60,
  handSize: 5,
  endEarly: true, // move to judging as soon as every connected player has answered
};
const LIMITS = {
  minPlayers: 3, // one chooser + at least two answerers
  reclaimWindowMs: 30_000,
  resultMs: 8_000,
  voidRoundMs: 4_000,
  maxCardLen: 300,
  maxCards: 5000,
  maxNameLen: 20,
};

const BLANK_RE = /_{2,}/;

function token() {
  return crypto.randomBytes(18).toString('base64url');
}
function shortId() {
  return crypto.randomBytes(6).toString('base64url');
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function cleanText(s, max) {
  if (typeof s !== 'string') return '';
  // collapse whitespace, strip control chars (keep bidi marks which are useful for Hebrew)
  return s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Validates & normalises an imported deck. Throws Error with a friendly message. */
function validateDeck(deck) {
  if (!deck || typeof deck !== 'object') throw new Error('Deck file is not a valid JSON object.');
  const pick = (arr) =>
    Array.isArray(arr)
      ? arr
          .map((c) => (typeof c === 'string' ? c : c && typeof c.text === 'string' ? c.text : ''))
          .map((c) => cleanText(c, LIMITS.maxCardLen))
          .filter(Boolean)
      : [];
  const black = pick(deck.black || deck.blackCards);
  const white = pick(deck.white || deck.whiteCards);
  if (black.length < 1) throw new Error('The deck needs at least 1 black card.');
  if (white.length < 10) throw new Error('The deck needs at least 10 white cards.');
  if (black.length + white.length > LIMITS.maxCards) throw new Error(`The deck is too big (max ${LIMITS.maxCards} cards).`);
  return { name: cleanText(deck.name || 'Custom deck', 80) || 'Custom deck', black, white };
}

function normaliseSettings(s = {}, base = DEFAULTS) {
  const int = (v, lo, hi, d) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    totalRounds: int(s.totalRounds, 1, 20, base.totalRounds),
    roundSeconds: int(s.roundSeconds, 15, 300, base.roundSeconds),
    handSize: int(s.handSize, 3, 12, base.handSize),
    endEarly: typeof s.endEarly === 'boolean' ? s.endEarly : base.endEarly,
  };
}

class Room {
  constructor(code, deck, settings, { onChange = () => {}, now = () => Date.now(), timers = { setTimeout, clearTimeout } } = {}) {
    this.code = code;
    this.hostToken = token();
    this.deck = deck;
    this.settings = normaliseSettings(settings);
    this.onChange = onChange;
    this.now = now;
    this.timers = timers;
    this.players = new Map(); // id -> player
    this.order = []; // join order, used for chooser rotation
    this.phase = 'lobby'; // lobby | picking | judging | result | waiting | gameover
    this.round = null;
    this.roundNum = 0; // turns played (one black card each)
    this.cycle = 0; // current round: every connected player is the chooser once per round
    this.choseThisCycle = new Set();
    this.lastChooserId = null;
    this.notice = null; // short message shown to everyone (e.g. "round skipped")
    this.winnerIds = [];
    this.phaseTimer = null;
    this.createdAt = now();
    this.lastActivity = now();
    this.resetWhite();
    this.resetBlack();
  }

  /* ---------------- decks ---------------- */
  /** White cards are reshuffled for every new game (all hands are returned). */
  resetWhite() {
    this.whiteDraw = shuffle(this.deck.white.map((_, i) => i));
    this.whiteDiscard = [];
  }
  /** Black cards are only reshuffled once the whole deck has been used — NOT when a new game
   * starts — so "Play again" keeps showing questions this room hasn't seen yet. */
  resetBlack() {
    this.blackDraw = shuffle(this.deck.black.map((_, i) => i));
    this.blackDiscard = [];
  }
  drawWhite() {
    if (this.whiteDraw.length === 0) {
      if (this.whiteDiscard.length === 0) return null;
      this.whiteDraw = shuffle(this.whiteDiscard);
      this.whiteDiscard = [];
    }
    return this.whiteDraw.pop();
  }
  drawBlack() {
    if (this.blackDraw.length === 0) {
      this.blackDraw = shuffle(this.blackDiscard);
      this.blackDiscard = [];
    }
    return this.blackDraw.pop();
  }
  fillHand(p) {
    this.fillHands([p]);
  }
  /** Deal one card at a time to whoever holds the fewest (ties: join order), so a deck too small
   * for every hand is shared evenly instead of the last players in join order going without. */
  fillHands(list) {
    const need = list.filter((p) => p && p.hand.length < this.settings.handSize);
    while (need.length) {
      let low = 0;
      for (let i = 1; i < need.length; i++) if (need[i].hand.length < need[low].hand.length) low = i;
      const c = this.drawWhite();
      if (c == null) return;
      const p = need[low];
      p.hand.push(c);
      if (p.hand.length >= this.settings.handSize) need.splice(low, 1);
    }
  }
  /** Players who are expected to answer this round: connected, not the chooser, holding cards. */
  answerers() {
    const r = this.round;
    return this.connectedPlayers().filter((p) => (!r || p.id !== r.chooserId) && (p.hand.length > 0 || (r && r.submissions.has(p.id))));
  }

  /* ---------------- players ---------------- */
  connectedPlayers() {
    return this.order.map((id) => this.players.get(id)).filter((p) => p && p.connected);
  }
  uniqueName(name) {
    const taken = new Set([...this.players.values()].map((p) => p.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let i = 2; ; i++) {
      const n = `${name} ${i}`;
      if (!taken.has(n.toLowerCase())) return n;
    }
  }
  addPlayer(rawName) {
    const name = cleanText(rawName, LIMITS.maxNameLen);
    if (!name) throw new Error('Please enter a name.');
    const p = {
      id: shortId(),
      token: token(),
      name: this.uniqueName(name),
      score: 0,
      hand: [],
      connected: true,
      disconnectedAt: null,
      removeTimer: null,
    };
    this.players.set(p.id, p);
    this.order.push(p.id);
    if (this.phase !== 'lobby' && this.phase !== 'gameover') this.fillHand(p);
    this.touch();
    this.maybeResume();
    this.recheckEarlyEnd();
    this.onChange();
    return p;
  }
  /** Players that dropped within the reclaim window: offered as "Are you X?" to anyone joining. */
  reclaimable(tokenHint) {
    return [...this.players.values()]
      .filter((p) => !p.connected || (tokenHint && p.token === tokenHint))
      .map((p) => ({ id: p.id, name: p.name, score: p.score, mine: !!tokenHint && p.token === tokenHint }));
  }
  /** Re-attach a player. Allowed if they're currently disconnected (inside the 30s window), or the caller holds their token. */
  reclaim(playerId, tokenHint) {
    const p = this.players.get(playerId);
    if (!p) throw new Error('That player is no longer in the game.');
    if (p.connected && p.token !== tokenHint) throw new Error('That player is already connected.');
    this.markConnected(p);
    return p;
  }
  markConnected(p) {
    if (p.removeTimer) this.timers.clearTimeout(p.removeTimer);
    p.removeTimer = null;
    p.connected = true;
    p.disconnectedAt = null;
    this.touch();
    this.maybeResume();
    this.recheckEarlyEnd();
    this.onChange();
  }
  markDisconnected(playerId) {
    const p = this.players.get(playerId);
    if (!p || !p.connected) return;
    p.connected = false;
    p.disconnectedAt = this.now();
    p.removeTimer = this.timers.setTimeout(() => this.removePlayer(p.id), LIMITS.reclaimWindowMs);
    this.checkAllSubmitted();
    this.onChange();
  }
  removePlayer(playerId) {
    const p = this.players.get(playerId);
    if (!p) return;
    if (p.removeTimer) this.timers.clearTimeout(p.removeTimer);
    this.players.delete(playerId);
    if (this.lastChooserId === playerId) {
      // keep the rotation going from the seat they occupied: the next chooser is whoever sat after them
      const i = this.order.indexOf(playerId);
      const prev = this.order[(i - 1 + this.order.length) % this.order.length];
      this.lastChooserId = prev !== playerId ? prev : null;
    }
    this.order = this.order.filter((id) => id !== playerId);
    const r = this.round;
    // While picking, a submitted card is still in the hand, so withdrawing the submission and
    // discarding the hand covers it. After picking, the submitted card lives on in the round
    // (anonymous answers stay on screen) and is discarded when the round ends.
    if (r && this.phase === 'picking') r.submissions.delete(playerId);
    this.whiteDiscard.push(...p.hand);
    p.hand = [];
    if (r && r.chooserId === playerId && (this.phase === 'picking' || this.phase === 'judging')) {
      this.voidRound(`${p.name} (the chooser) left — skipping this round.`);
      return;
    }
    this.checkAllSubmitted();
    this.onChange();
  }
  kick(playerId) {
    this.removePlayer(playerId);
  }

  /* ---------------- flow ---------------- */
  touch() {
    this.lastActivity = this.now();
  }
  clearPhaseTimer() {
    if (this.phaseTimer) this.timers.clearTimeout(this.phaseTimer);
    this.phaseTimer = null;
  }
  setPhaseTimer(ms, fn) {
    this.clearPhaseTimer();
    this.phaseTimer = this.timers.setTimeout(() => {
      this.phaseTimer = null;
      fn();
    }, ms);
  }
  canStart() {
    return this.connectedPlayers().length >= LIMITS.minPlayers;
  }
  start() {
    if (this.phase !== 'lobby') throw new Error('The game has already started.');
    if (!this.canStart()) throw new Error(`You need at least ${LIMITS.minPlayers} connected players to start.`);
    for (const p of this.players.values()) {
      p.score = 0;
      p.hand = [];
    }
    this.resetWhite(); // black cards carry over between games (see resetBlack)
    this.roundNum = 0;
    this.cycle = 0;
    this.choseThisCycle.clear();
    this.lastChooserId = null;
    this.winnerIds = [];
    this.nextRound();
  }
  /** Connected players who haven't been the chooser yet in the current round. */
  pendingChoosers() {
    return this.connectedPlayers().filter((p) => !this.choseThisCycle.has(p.id)).map((p) => p.id);
  }
  /** Walk the join order starting after the last chooser and pick the first eligible player. */
  pickChooser(eligible) {
    if (!eligible.length) return null;
    const allIds = this.order;
    const lastIdx = allIds.indexOf(this.lastChooserId); // -1 if none / left the game
    for (let k = 1; k <= allIds.length; k++) {
      const id = allIds[(lastIdx + k) % allIds.length];
      if (eligible.includes(id)) return id;
    }
    return eligible[0];
  }
  nextRound() {
    this.clearPhaseTimer();
    this.notice = null;
    // discard previous round's cards
    if (this.round) {
      this.blackDiscard.push(this.round.blackIdx);
      for (const s of this.round.submissions.values()) this.whiteDiscard.push(s.card);
      this.round = null;
    }
    if (!this.canStart()) {
      this.phase = 'waiting';
      this.onChange();
      return;
    }
    // Round bookkeeping: a round ends once every connected player has been the chooser
    // (players who join mid-round get their turn in it; a player who is away when their
    // turn comes is skipped). The game ends after the last round.
    if (this.cycle > this.settings.totalRounds) return this.toGameOver(); // host lowered it
    let eligible = this.pendingChoosers();
    if (this.cycle === 0 || eligible.length === 0) {
      if (this.cycle >= this.settings.totalRounds) return this.toGameOver();
      this.cycle += 1;
      this.choseThisCycle.clear();
      eligible = this.pendingChoosers();
    }
    this.fillHands(this.order.map((id) => this.players.get(id)));
    const chooserId = this.pickChooser(eligible);
    this.lastChooserId = chooserId;
    this.choseThisCycle.add(chooserId);
    this.roundNum += 1;
    const blackIdx = this.drawBlack();
    this.round = {
      num: this.roundNum,
      chooserId,
      blackIdx,
      deadline: this.now() + this.settings.roundSeconds * 1000,
      submissions: new Map(), // playerId -> { id, card }
      reveal: [], // shuffled submission ids for judging
      winner: null,
    };
    this.phase = 'picking';
    this.setPhaseTimer(this.settings.roundSeconds * 1000, () => this.toJudging());
    this.onChange();
  }
  maybeResume() {
    if (this.phase === 'waiting' && this.canStart()) this.nextRound();
  }
  play(playerId, card) {
    const p = this.players.get(playerId);
    const r = this.round;
    if (!p || this.phase !== 'picking' || !r) throw new Error('You can’t play a card right now.');
    if (r.chooserId === playerId) throw new Error('You are the chooser this round.');
    if (!p.hand.includes(card)) throw new Error('That card is not in your hand.');
    const prev = r.submissions.get(playerId);
    r.submissions.set(playerId, { id: prev ? prev.id : shortId(), card });
    this.touch();
    this.checkAllSubmitted();
    this.onChange();
  }
  /** Someone (re)joined during the short "everyone answered" beat: give them the rest of the round. */
  recheckEarlyEnd() {
    const r = this.round;
    if (this.phase !== 'picking' || !r || !r.earlyEnd) return;
    if (this.answerers().every((p) => r.submissions.has(p.id))) return;
    r.earlyEnd = false;
    this.setPhaseTimer(Math.max(0, r.deadline - this.now()), () => this.toJudging());
  }
  checkAllSubmitted() {
    if (!this.settings.endEarly || this.phase !== 'picking' || !this.round) return;
    const answerers = this.answerers();
    if (answerers.length > 0 && answerers.every((p) => this.round.submissions.has(p.id))) {
      // brief beat so the last player sees their card go in
      this.round.earlyEnd = true;
      this.setPhaseTimer(1200, () => this.toJudging());
    }
  }
  toJudging() {
    const r = this.round;
    if (this.phase !== 'picking' || !r) return;
    // submitted cards leave the hands now
    for (const [pid, s] of r.submissions) {
      const p = this.players.get(pid);
      if (p) p.hand = p.hand.filter((c) => c !== s.card);
    }
    if (r.submissions.size === 0) {
      this.voidRound('Nobody played a card — next round!');
      return;
    }
    r.reveal = shuffle([...r.submissions.values()].map((s) => s.id));
    this.phase = 'judging';
    this.clearPhaseTimer();
    this.onChange();
  }
  judge(byPlayerId, subId, { asHost = false } = {}) {
    const r = this.round;
    if (this.phase !== 'judging' || !r) throw new Error('It’s not time to choose.');
    if (!asHost && r.chooserId !== byPlayerId) throw new Error('Only the chooser can pick the winner.');
    if (asHost) {
      const chooser = this.players.get(r.chooserId);
      if (chooser && chooser.connected) throw new Error('The chooser is connected — let them pick.');
    }
    let winnerPid = null;
    let winnerSub = null;
    for (const [pid, s] of r.submissions) if (s.id === subId) { winnerPid = pid; winnerSub = s; }
    if (!winnerSub) throw new Error('Unknown card.');
    const wp = this.players.get(winnerPid);
    if (wp) wp.score += 1;
    r.winner = { subId, playerId: winnerPid, name: wp ? wp.name : 'A player who left', card: winnerSub.card };
    this.phase = 'result';
    this.touch();
    this.setPhaseTimer(LIMITS.resultMs, () => this.nextRound());
    this.onChange();
  }
  voidRound(msg) {
    // during picking the played cards are still in players' hands: just forget the submissions
    if (this.phase === 'picking' && this.round) this.round.submissions.clear();
    this.phase = 'result';
    if (this.round) this.round.winner = null;
    this.notice = msg;
    this.setPhaseTimer(LIMITS.voidRoundMs, () => this.nextRound());
    this.onChange();
  }
  skipRound() {
    if (!['picking', 'judging', 'result'].includes(this.phase)) throw new Error('Nothing to skip.');
    if (this.phase === 'picking' || this.phase === 'judging') {
      this.voidRound('The host skipped this round.');
    } else {
      this.nextRound(); // ends the game if that was the last turn
    }
  }
  toGameOver() {
    this.clearPhaseTimer();
    const max = Math.max(...[...this.players.values()].map((p) => p.score), 0);
    this.winnerIds = max > 0 ? [...this.players.values()].filter((p) => p.score === max).map((p) => p.id) : [];
    this.phase = 'gameover';
    this.onChange();
  }
  backToLobby() {
    this.clearPhaseTimer();
    if (this.round) {
      this.blackDiscard.push(this.round.blackIdx); // it was seen: keep it out until the deck goes round
      this.round = null;
    }
    for (const p of this.players.values()) {
      p.score = 0;
      p.hand = [];
    }
    this.resetWhite();
    this.cycle = 0;
    this.choseThisCycle.clear();
    this.phase = 'lobby';
    this.notice = null;
    this.winnerIds = [];
    this.onChange();
  }
  updateSettings(s) {
    // A lowered round count mid-game takes effect when the current turn ends (see nextRound).
    this.settings = normaliseSettings(s, this.settings);
    this.onChange();
  }
  destroy() {
    this.clearPhaseTimer();
    for (const p of this.players.values()) if (p.removeTimer) this.timers.clearTimeout(p.removeTimer);
  }

  /* ---------------- views ---------------- */
  publicState() {
    const r = this.round;
    const players = this.order.map((id) => {
      const p = this.players.get(id);
      return {
        id: p.id,
        name: p.name,
        score: p.score,
        connected: p.connected,
        isChooser: !!r && r.chooserId === p.id && this.phase !== 'lobby',
        submitted: !!r && this.phase === 'picking' && r.submissions.has(p.id),
      };
    });
    let round = null;
    if (r) {
      const answersVisible = this.phase === 'judging' || this.phase === 'result';
      const subById = new Map([...r.submissions.values()].map((s) => [s.id, s]));
      round = {
        num: r.num,
        chooserId: r.chooserId,
        chooserName: (this.players.get(r.chooserId) || {}).name || '—',
        black: this.deck.black[r.blackIdx],
        deadline: r.deadline,
        submittedCount: r.submissions.size,
        answerCount: this.phase === 'picking' ? this.answerers().length : this.connectedPlayers().filter((p) => p.id !== r.chooserId).length,
        // anonymous: only card text + opaque id, never who played it
        answers: answersVisible
          ? r.reveal.filter((id) => subById.has(id)).map((id) => ({ id, text: this.deck.white[subById.get(id).card] }))
          : [],
        winner: r.winner ? { subId: r.winner.subId, name: r.winner.name, text: this.deck.white[r.winner.card] } : null,
      };
    }
    return {
      code: this.code,
      deckName: this.deck.name,
      deckSize: { black: this.deck.black.length, white: this.deck.white.length },
      phase: this.phase,
      settings: this.settings,
      minPlayers: LIMITS.minPlayers,
      players,
      round,
      notice: this.notice,
      // which round we're in and how far through it (turn = this round's chooser count so far)
      progress:
        this.cycle > 0 && this.phase !== 'lobby' && this.phase !== 'gameover'
          ? {
              round: this.cycle,
              totalRounds: this.settings.totalRounds,
              turn: this.choseThisCycle.size,
              turns: this.choseThisCycle.size + this.pendingChoosers().length,
            }
          : null,
      winnerIds: this.winnerIds,
      reclaimWindowMs: LIMITS.reclaimWindowMs,
      serverNow: this.now(),
    };
  }
  playerState(playerId) {
    const s = this.publicState();
    const p = this.players.get(playerId);
    if (!p) return s;
    const sub = this.round && this.round.submissions.get(playerId);
    s.me = {
      id: p.id,
      name: p.name,
      score: p.score,
      hand: p.hand.map((c) => ({ id: c, text: this.deck.white[c] })),
      submittedCard: sub ? sub.card : null,
    };
    return s;
  }
}

module.exports = { Room, validateDeck, normaliseSettings, DEFAULTS, LIMITS, BLANK_RE, cleanText };
