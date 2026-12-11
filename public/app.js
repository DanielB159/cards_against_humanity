// Punchline — client. Plain ES module, no build step.
const APP_NAME = 'Punchline';
const app = document.getElementById('app');

/* ================================================================== */
/* Helpers                                                             */
/* ================================================================== */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtCode = (c) => String(c || '').replace(/^(\d{3})(\d{3})$/, '$1 $2');
const store = {
  get(k, session = false) {
    try {
      return JSON.parse((session ? sessionStorage : localStorage).getItem(k));
    } catch {
      return null;
    }
  },
  set(k, v, session = false) {
    try {
      (session ? sessionStorage : localStorage).setItem(k, JSON.stringify(v));
    } catch {}
  },
  del(k, session = false) {
    try {
      (session ? sessionStorage : localStorage).removeItem(k);
    } catch {}
  },
};

/* ---------- Hebrew / RTL support ----------
 * Direction is decided per card from its first "strong" character, so a Hebrew card is laid out
 * right-to-left even if it starts with a blank, a number or punctuation. Inserted answers are wrapped
 * in <bdi> so an English answer inside a Hebrew sentence (or vice versa) never scrambles the line. */
const RTL_CHAR = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const LTR_CHAR = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ]/;
function textDir(s) {
  // Majority of strong letters wins, so a Hebrew sentence that happens to start with a Latin word
  // ("P = NP אם ורק אם ___") is still right-to-left. Ties go to the first strong letter.
  let rtl = 0;
  let ltr = 0;
  let first = null;
  for (const ch of String(s || '')) {
    if (RTL_CHAR.test(ch)) {
      rtl++;
      first ??= 'rtl';
    } else if (LTR_CHAR.test(ch)) {
      ltr++;
      first ??= 'ltr';
    }
  }
  if (!first) return 'auto';
  return rtl > ltr ? 'rtl' : ltr > rtl ? 'ltr' : first;
}
function sizeClass(s) {
  const n = String(s || '').length;
  return n > 150 ? 'sz-xl' : n > 100 ? 'sz-l' : n > 55 ? 'sz-m' : 'sz-s';
}
const BLANK_SPLIT = /_{2,}/;
function blackCardHTML(text, { fill = null, cls = '' } = {}) {
  const dir = textDir(text);
  const parts = String(text).split(BLANK_SPLIT);
  let body;
  if (parts.length > 1) {
    const blank = fill != null ? `<bdi class="fill">${esc(fill)}</bdi>` : '<span class="blank" aria-label="blank"></span>';
    body = parts.map(esc).join(blank);
  } else {
    body = esc(text) + (fill != null ? `<span class="fill-below"><bdi class="fill">${esc(fill)}</bdi></span>` : '');
  }
  return `<div class="card black ${sizeClass(text + (fill || ''))} ${cls}" dir="${dir}" lang="${dir === 'rtl' ? 'he' : 'en'}"><div class="card-text">${body}</div><div class="card-brand" dir="ltr">${APP_NAME}</div></div>`;
}
function whiteCardHTML(text, { cls = '', attrs = '', tag = 'div', badge = '' } = {}) {
  const dir = textDir(text);
  return `<${tag} class="card white ${sizeClass(text)} ${cls}" dir="${dir}" lang="${dir === 'rtl' ? 'he' : 'en'}" ${attrs}><div class="card-text">${esc(text)}</div>${badge}<div class="card-brand" dir="ltr">${APP_NAME}</div></${tag}>`;
}

function toast(msg, kind = 'info', ms = 3500) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  el.dir = 'auto';
  document.getElementById('toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}
function vibrate(p) {
  try {
    navigator.vibrate && navigator.vibrate(p);
  } catch {}
}

/* Keep the screen awake while a game is on (phones otherwise sleep and drop the connection). */
let wakeLock = null;
async function wantWakeLock(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {}
}

/* ================================================================== */
/* UI state                                                            */
/* ================================================================== */
const ui = {
  view: 'home', // home | join | player | host-setup | host | editor | ended
  game: null, // latest state from the server
  clockOffset: 0,
  join: { code: '', step: 'code', info: null, error: '', busy: false, newName: false },
  selectedCard: null,
  selectedAnswer: null,
  lastKey: '',
  ended: null,
  hostDeck: null,
  hostSettings: { totalRounds: 3, roundSeconds: 60, handSize: 5, endEarly: true },
  lanBase: null,
};
const playerSession = () => store.get('pl.player', true); // per tab, survives refresh
const hostSession = () => store.get('pl.host'); // survives closing the tab

/* ================================================================== */
/* Connection: auto-reconnect, heartbeat, wake-from-sleep recovery     */
/* ================================================================== */
const conn = {
  ws: null,
  open: false,
  retryMs: 300,
  timer: null,
  lastRx: 0,
  downSince: 0,
  connect() {
    clearTimeout(this.timer);
    if (this.ws && this.ws.readyState <= 1) return;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.open = true;
      this.retryMs = 300;
      this.lastRx = Date.now();
      this.downSince = 0;
      showConn();
      onConnected();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      onMessage(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.open = false;
      if (!this.downSince) this.downSince = Date.now();
      showConn();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 1.7, 4000);
    };
    ws.onerror = () => {};
  },
  /** Drop the current socket (server starts the 30s reclaim timer) and open a fresh, anonymous one. */
  restart() {
    const ws = this.ws;
    this.ws = null;
    this.open = false;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onopen = null;
      try {
        ws.close();
      } catch {}
    }
    this.retryMs = 300;
    this.connect();
  },
  send(obj) {
    if (!this.open) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  },
};
/** User-initiated action: tell them if we're offline instead of silently dropping it. */
function act(obj) {
  if (!conn.send(obj)) toast('Not connected — reconnecting…', 'warn');
}
// App-level heartbeat: detects half-open connections (common on mobile networks) within ~25s.
setInterval(() => {
  if (!conn.open) return;
  conn.send({ t: 'ping' });
  if (Date.now() - conn.lastRx > 25_000) conn.restart();
}, 8_000);
// Phones freeze background tabs; when the page comes back, verify the socket right away.
function checkAlive() {
  if (!conn.open) {
    conn.retryMs = 300;
    conn.connect();
    return;
  }
  const sentAt = Date.now();
  conn.send({ t: 'ping' });
  setTimeout(() => {
    if (conn.open && conn.lastRx < sentAt) conn.restart();
  }, 3000);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    checkAlive();
    if (inGameView()) wantWakeLock(true);
  }
});
window.addEventListener('online', checkAlive);
window.addEventListener('pageshow', (e) => e.persisted && checkAlive());

const inGameView = () => ui.view === 'player' || ui.view === 'host';
let connBannerTimer = null;
function showConn() {
  const el = document.getElementById('conn');
  clearTimeout(connBannerTimer);
  if (conn.open || !inGameView()) {
    el.classList.add('hidden');
    return;
  }
  // avoid flashing the banner for sub-second blips
  connBannerTimer = setTimeout(() => {
    if (conn.open) return;
    el.textContent = 'Connection lost — reconnecting…';
    el.classList.remove('hidden');
  }, 900);
}

function onConnected() {
  if (ui.view === 'host') {
    const hs = hostSession();
    if (hs) conn.send({ t: 'host:resume', code: hs.code, hostToken: hs.hostToken });
    else go('home');
  } else if (ui.view === 'player') {
    const ps = playerSession();
    if (ps) conn.send({ t: 'resume', code: ps.code, token: ps.token });
    else go('home');
  } else if (ui.view === 'join' && ui.join.step !== 'code' && ui.join.code) {
    checkJoin();
  }
}

/* ================================================================== */
/* Server messages                                                     */
/* ================================================================== */
function onMessage(m) {
  switch (m.t) {
    case 'pong':
      break;
    case 'hosting':
      store.set('pl.host', { code: m.code, hostToken: m.hostToken });
      ui.view = 'host';
      setHash(`#host/${m.code}`);
      break;
    case 'joined': {
      store.set('pl.player', { code: m.code, token: m.token, playerId: m.playerId, name: m.name }, true);
      store.set('pl.name', m.name.replace(/ \d+$/, ''));
      ui.view = 'player';
      ui.join = { code: '', step: 'code', info: null, error: '', busy: false };
      setHash(`#play/${m.code}`);
      break;
    }
    case 'state': {
      const prev = ui.game;
      ui.game = m.state;
      ui.clockOffset = m.state.serverNow - Date.now();
      if ((m.role === 'host' && ui.view === 'host') || (m.role === 'player' && ui.view === 'player')) {
        onStateChange(prev, m.state, m.role);
        render();
      }
      break;
    }
    case 'join:info':
      ui.join.info = m;
      ui.join.busy = false;
      ui.join.step = m.reclaimable.length && !ui.join.newName ? 'who' : 'name';
      if (ui.view === 'join') render();
      break;
    case 'resume:failed': {
      const ps = playerSession();
      store.del('pl.player', true);
      ui.game = null;
      toast(m.reason, 'warn', 6000);
      if (ps) startJoin(ps.code);
      else go('home');
      break;
    }
    case 'removed':
    case 'ended':
    case 'left':
      if (m.t !== 'removed' || ui.view === 'player') store.del('pl.player', true);
      if (m.t === 'ended' && ui.view === 'host') store.del('pl.host');
      if (m.reason?.includes('somewhere else')) {
        ui.ended = { title: 'Opened elsewhere', text: m.reason };
      } else {
        ui.ended = m.t === 'left' ? { title: 'You left the game', text: 'Thanks for playing!' } : { title: 'Game over', text: m.reason };
      }
      ui.game = null;
      ui.view = 'ended';
      setHash('');
      conn.restart();
      render();
      break;
    case 'error':
      handleError(m);
      break;
  }
}

function handleError(m) {
  if (m.for === 'host:resume') {
    store.del('pl.host');
    toast(m.message, 'error');
    go('home');
    return;
  }
  if (m.for === 'join:check' || m.for === 'join' || m.for === 'join:reclaim') {
    ui.join.busy = false;
    ui.join.error = m.message;
    if (m.for === 'join:check') ui.join.step = 'code';
    if (m.for === 'join:reclaim') checkJoin(); // refresh the "are you X?" list
    if (ui.view === 'join') render();
    return;
  }
  if (m.for === 'host:create') {
    ui.hostCreating = false;
    if (ui.view === 'host-setup') render();
  }
  toast(m.message, 'error');
}

/** Side effects on transitions: reset selections, buzz phones. */
function onStateChange(prev, s, role) {
  const key = `${s.phase}:${s.round?.num ?? 0}`;
  const changed = key !== ui.lastKey;
  ui.phaseChanged = changed;
  if (!changed) return;
  ui.lastKey = key;
  ui.selectedCard = null;
  ui.selectedAnswer = null;
  if (role !== 'player' || !s.me) return;
  const chooser = s.round?.chooserId === s.me.id;
  if (s.phase === 'picking') vibrate(chooser ? [80, 60, 80] : 60);
  if (s.phase === 'judging' && chooser) vibrate([100, 50, 100]);
  if (s.phase === 'result' && s.round?.winner?.name === s.me.name) vibrate([60, 40, 60, 40, 200]);
}

/* ================================================================== */
/* Routing                                                             */
/* ================================================================== */
function setHash(h) {
  if (location.hash !== h) history.replaceState(null, '', h || location.pathname);
}
function go(view, hash = '') {
  ui.view = view;
  setHash(hash);
  render();
}
function route() {
  const h = location.hash;
  let m;
  if (h === '#create') return go('editor', '#create');
  if (h === '#host') return go('host-setup', '#host');
  if ((m = h.match(/^#host\/(\d{6})$/))) {
    const hs = hostSession();
    if (hs && hs.code === m[1]) {
      ui.view = 'host';
      render();
      if (conn.open) onConnected();
      return;
    }
    return go('home');
  }
  if ((m = h.match(/^#play\/(\d{6})$/))) {
    // refresh / reopened tab that still holds this game's seat token: resume silently. If the seat
    // is gone, the server answers resume:failed and we fall back to the normal join screen.
    const ps = playerSession();
    if (ps && ps.code === m[1]) {
      ui.view = 'player';
      render();
      if (conn.open) onConnected();
      return;
    }
  }
  if ((m = h.match(/^#(?:join|play)\/(\d{6})$/))) return startJoin(m[1]);
  if (h === '#join') return go('join', '#join');
  go('home');
}
window.addEventListener('hashchange', () => {
  // leaving a live game through browser navigation: free our seat (30s reclaim window applies)
  if (inGameView()) conn.restart();
  ui.game = null;
  route();
});

function startJoin(code) {
  ui.view = 'join';
  ui.join = { code, step: 'checking', info: null, error: '', busy: true, newName: false };
  setHash(`#join/${code}`);
  render();
  if (conn.open) checkJoin();
}
function checkJoin() {
  const ps = playerSession();
  conn.send({ t: 'join:check', code: ui.join.code, token: ps && ps.code === ui.join.code ? ps.token : undefined });
}

/* ================================================================== */
/* Rendering                                                           */
/* ================================================================== */
function render() {
  document.body.dataset.view = ui.view;
  wantWakeLock(inGameView());
  showConn();
  const views = { home: viewHome, join: viewJoin, player: viewPlayer, host: viewHost, 'host-setup': viewHostSetup, editor: viewEditor, ended: viewEnded };
  (views[ui.view] || viewHome)();
  tick();
}

/* ---------- timers (updated 5x/sec without re-rendering) ---------- */
function tick() {
  const now = Date.now() + ui.clockOffset;
  for (const el of document.querySelectorAll('[data-deadline]')) {
    const total = Number(el.dataset.total) * 1000;
    const left = Math.max(0, Number(el.dataset.deadline) - now);
    const secs = Math.ceil(left / 1000);
    const frac = total ? left / total : 0;
    const num = el.querySelector('.timer-num');
    if (num) num.textContent = secs;
    el.style.setProperty('--frac', frac.toFixed(4));
    el.classList.toggle('urgent', secs <= 10);
  }
}
setInterval(tick, 200);

/* ---------- Home ---------- */
function viewHome() {
  const hs = hostSession();
  app.innerHTML = `
  <section class="home">
    <header class="hero">
      <div class="hero-cards" aria-hidden="true">
        ${blackCardHTML('The best part of game night is ___.', { cls: 'tilt-l' })}
        ${whiteCardHTML('הקלפים בעברית!', { cls: 'tilt-r' })}
      </div>
      <h1 class="logo">${APP_NAME}</h1>
      <p class="tagline">The fill-in-the-blank party game for terrible people. Bring your own cards — Hebrew welcome. <bdi>עברית בכיף</bdi></p>
    </header>
    <div class="home-actions">
      <form class="action-card join-card" id="home-join" autocomplete="off">
        <div class="action-icon">🎮</div>
        <h2>Join game</h2>
        <p>Enter the 6-digit code on the host's screen</p>
        <input class="code-input" id="home-code" inputmode="numeric" pattern="\\d{6}" maxlength="6" placeholder="000000" aria-label="Game code" />
        <button class="btn primary big" type="submit">Join</button>
      </form>
      <button class="action-card" id="go-host">
        <div class="action-icon">📺</div>
        <h2>Host game</h2>
        <p>Import a deck, pick the points to win, and put it on the big screen</p>
        <span class="btn big">Host</span>
      </button>
      <button class="action-card" id="go-create">
        <div class="action-icon">✍️</div>
        <h2>Create game</h2>
        <p>Write your own black &amp; white cards and save them as a deck file</p>
        <span class="btn big">Create</span>
      </button>
    </div>
    ${hs ? `<p class="resume-host">You're hosting game <b>${fmtCode(hs.code)}</b> — <a href="#host/${hs.code}">return to it</a></p>` : ''}
  </section>`;
  const input = document.getElementById('home-code');
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    if (input.value.length === 6) startJoin(input.value);
  });
  document.getElementById('home-join').addEventListener('submit', (e) => {
    e.preventDefault();
    if (/^\d{6}$/.test(input.value)) startJoin(input.value);
    else {
      toast('The game code has 6 digits.', 'warn');
      input.focus();
    }
  });
  document.getElementById('go-host').onclick = () => go('host-setup', '#host');
  document.getElementById('go-create').onclick = () => go('editor', '#create');
}

/* ---------- Ended / removed ---------- */
function viewEnded() {
  const e = ui.ended || { title: 'Disconnected', text: '' };
  app.innerHTML = `
  <section class="center-screen">
    <div class="panel narrow">
      <h1>${esc(e.title)}</h1>
      <p class="muted" dir="auto">${esc(e.text)}</p>
      <button class="btn primary big" id="home">Back to home</button>
    </div>
  </section>`;
  document.getElementById('home').onclick = () => go('home');
}

/* ---------- Join flow ---------- */
function viewJoin() {
  const j = ui.join;
  let inner;
  if (j.step === 'code') {
    inner = `
      <h1>Join game</h1>
      <form id="code-form" autocomplete="off">
        <input class="code-input" id="code" inputmode="numeric" maxlength="6" placeholder="000000" value="${esc(j.code)}" aria-label="Game code" />
        ${j.error ? `<p class="error">${esc(j.error)}</p>` : '<p class="muted">The code is shown on the host’s screen.</p>'}
        <button class="btn primary big wide" type="submit">Continue</button>
      </form>`;
  } else if (j.step === 'checking') {
    inner = `<h1>Game ${fmtCode(j.code)}</h1><p class="muted">Finding the game…</p><div class="spinner"></div>`;
  } else if (j.step === 'who') {
    const list = j.info.reclaimable;
    const mine = list.filter((p) => p.mine);
    const others = list.filter((p) => !p.mine);
    inner = `
      <h1>Welcome back?</h1>
      <p class="muted">Someone just dropped out of game <b class="nowrap">${fmtCode(j.code)}</b>. Is that you?</p>
      <div class="who-list">
        ${[...mine, ...others]
          .map(
            (p) => `<button class="btn who ${p.mine ? 'primary' : ''}" data-reclaim="${esc(p.id)}" ${j.busy ? 'disabled' : ''}>
              <span>Are you <bdi>${esc(p.name)}</bdi>?</span> <span class="who-score">${p.score} pt${p.score === 1 ? '' : 's'}</span></button>`
          )
          .join('')}
      </div>
      ${j.error ? `<p class="error">${esc(j.error)}</p>` : ''}
      <button class="btn ghost wide" id="not-me">No — I’m a new player</button>`;
  } else {
    const name = store.get('pl.name') || '';
    inner = `
      <h1>Game ${fmtCode(j.code)}</h1>
      ${j.info ? `<p class="muted">Deck: <bdi>${esc(j.info.deckName)}</bdi>${j.info.phase !== 'lobby' ? ' · game in progress — you’ll start with 0 points' : ''}</p>` : ''}
      <form id="name-form" autocomplete="off">
        <label class="label" for="name">Your name</label>
        <input class="text-input big" id="name" maxlength="20" dir="auto" placeholder="e.g. Dana / דנה" value="${esc(name)}" required />
        ${j.error ? `<p class="error">${esc(j.error)}</p>` : ''}
        <button class="btn primary big wide" type="submit" ${j.busy ? 'disabled' : ''}>Join game</button>
      </form>`;
  }
  app.innerHTML = `
  <section class="center-screen">
    <div class="panel narrow">
      <button class="back" id="back">← Home</button>
      ${inner}
    </div>
  </section>`;
  document.getElementById('back').onclick = () => go('home');
  const codeForm = document.getElementById('code-form');
  if (codeForm) {
    const input = document.getElementById('code');
    input.focus();
    input.addEventListener('input', () => (input.value = input.value.replace(/\D/g, '').slice(0, 6)));
    codeForm.onsubmit = (e) => {
      e.preventDefault();
      if (/^\d{6}$/.test(input.value)) startJoin(input.value);
      else toast('The game code has 6 digits.', 'warn');
    };
  }
  for (const b of document.querySelectorAll('[data-reclaim]')) {
    b.onclick = () => {
      ui.join.busy = true;
      ui.join.error = '';
      const ps = playerSession();
      act({ t: 'join:reclaim', code: j.code, playerId: b.dataset.reclaim, token: ps && ps.code === j.code ? ps.token : undefined });
      render();
    };
  }
  const notMe = document.getElementById('not-me');
  if (notMe)
    notMe.onclick = () => {
      ui.join.step = 'name';
      ui.join.newName = true;
      ui.join.error = '';
      render();
    };
  const nameForm = document.getElementById('name-form');
  if (nameForm) {
    const input = document.getElementById('name');
    if (!input.value) input.focus();
    nameForm.onsubmit = (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      ui.join.busy = true;
      ui.join.error = '';
      act({ t: 'join', code: j.code, name });
      render();
    };
  }
}

/* ---------- shared game bits ---------- */
function timerHTML(s, cls = '') {
  if (s.phase !== 'picking' || !s.round) return '';
  return `<div class="timer ${cls}" data-deadline="${s.round.deadline}" data-total="${s.settings.roundSeconds}">
      <svg viewBox="0 0 100 100" aria-hidden="true"><circle class="timer-bg" cx="50" cy="50" r="44"/><circle class="timer-fg" cx="50" cy="50" r="44" pathLength="100"/></svg>
      <span class="timer-num"></span>
    </div>`;
}
function timerBarHTML(s) {
  if (s.phase !== 'picking' || !s.round) return '';
  return `<div class="timer-bar" data-deadline="${s.round.deadline}" data-total="${s.settings.roundSeconds}"><div class="timer-bar-fill"></div><span class="timer-num"></span></div>`;
}
function scoreboardHTML(s, { compact = false, kick = false } = {}) {
  const sorted = [...s.players].sort((a, b) => b.score - a.score);
  if (!sorted.length) return '<p class="muted">No players yet.</p>';
  return `<ol class="scoreboard ${compact ? 'compact' : ''}">${sorted
    .map((p) => {
      const status =
        s.phase === 'picking'
          ? p.isChooser
            ? '<span class="tag chooser">👑 chooser</span>'
            : p.submitted
              ? '<span class="tag done">✓ played</span>'
              : p.connected
                ? '<span class="tag thinking">thinking…</span>'
                : ''
          : p.isChooser && s.phase === 'judging'
            ? '<span class="tag chooser">👑 choosing</span>'
            : '';
      return `<li class="${p.connected ? '' : 'offline'} ${s.me && s.me.id === p.id ? 'me' : ''}">
        <span class="sb-name"><bdi>${esc(p.name)}</bdi>${p.connected ? '' : ' <span class="tag off">reconnecting…</span>'}</span>
        ${status}
        <span class="sb-score">${p.score}</span>
        ${kick ? `<button class="kick" data-kick="${esc(p.id)}" title="Remove ${esc(p.name)}" aria-label="Remove ${esc(p.name)}">✕</button>` : ''}
      </li>`;
    })
    .join('')}</ol>`;
}
function bindKicks() {
  for (const b of document.querySelectorAll('[data-kick]')) {
    b.onclick = () => {
      const p = ui.game.players.find((x) => x.id === b.dataset.kick);
      if (p && confirm(`Remove ${p.name} from the game?`)) act({ t: 'host:kick', playerId: p.id });
    };
  }
}
function needMore(s) {
  return Math.max(0, s.minPlayers - s.players.filter((p) => p.connected).length);
}

/* ---------- Host (big screen) ---------- */
async function loadLanBase() {
  if (ui.lanBase) return;
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
  ui.lanBase = location.origin;
  if (!local) return;
  try {
    const info = await (await fetch('/api/info')).json();
    if (info.lan && info.lan.length) ui.lanBase = `${location.protocol}//${info.lan[0]}:${location.port || info.port}`;
    if (ui.view === 'host') render();
  } catch {}
}
function joinUrl(code) {
  return `${ui.lanBase || location.origin}/#join/${code}`;
}

function viewHost() {
  const s = ui.game;
  loadLanBase();
  if (!s) {
    app.innerHTML = `<section class="center-screen"><div class="panel narrow"><h1>Connecting to your game…</h1><div class="spinner"></div></div></section>`;
    return;
  }
  const url = joinUrl(s.code);
  const enter = ui.phaseChanged ? 'enter' : '';
  let main;
  const r = s.round;
  if (s.phase === 'lobby') {
    const need = needMore(s);
    main = `
      <div class="lobby">
        <div class="lobby-join">
          <p class="eyebrow">Join at <b>${esc(url.replace(/^https?:\/\//, '').replace(/\/#.*/, ''))}</b> with code</p>
          <div class="big-code">${fmtCode(s.code)}</div>
          <img class="qr" src="/qr.svg?data=${encodeURIComponent(url)}" alt="QR code to join" />
          <p class="muted">Scan to join from your phone</p>
        </div>
        <div class="lobby-side">
          <h2>Players <span class="count">${s.players.length}</span></h2>
          <div class="player-chips">${
            s.players.length
              ? s.players
                  .map(
                    (p) =>
                      `<span class="chip ${chipCls(p)} ${p.connected ? '' : 'offline'}"><bdi>${esc(p.name)}</bdi><button class="kick" data-kick="${esc(p.id)}" aria-label="Remove ${esc(p.name)}">✕</button></span>`
                  )
                  .join('')
              : '<p class="muted">Waiting for players to join…</p>'
          }</div>
          <h2>Settings</h2>
          ${settingsHTML(s.settings, true)}
          <p class="muted small">Deck: <bdi>${esc(s.deckName)}</bdi> · ${s.deckSize.black} black · ${s.deckSize.white} white</p>
          <button class="btn primary huge wide" id="start" ${need ? 'disabled' : ''}>${need ? `Need ${need} more player${need > 1 ? 's' : ''}` : 'Start game ▶'}</button>
        </div>
      </div>`;
  } else if (s.phase === 'waiting') {
    main = `<div class="stage-msg ${enter}"><h1>Waiting for players…</h1><p class="muted">Need at least ${s.minPlayers} connected players. The game resumes automatically.</p><p class="eyebrow">Join with code <b>${fmtCode(s.code)}</b></p></div>`;
  } else if (s.phase === 'picking') {
    main = `
      <div class="stage ${enter}">
        <div class="stage-black">${blackCardHTML(r.black, { cls: 'xl-card' })}</div>
        <div class="stage-info">
          ${timerHTML(s, 'big')}
          <p class="round-label">${progressLabel(s)}</p>
          <p class="chooser-line">👑 <bdi>${esc(r.chooserName)}</bdi> is the chooser</p>
          <div class="answer-dots">${dotsHTML(r.submittedCount, r.answerCount)}</div>
          <p class="muted">${r.submittedCount} of ${r.answerCount} answers in — pick your card on your phone!</p>
        </div>
      </div>`;
  } else if (s.phase === 'judging') {
    const chooser = s.players.find((p) => p.id === r.chooserId);
    const hostPicks = !chooser || !chooser.connected;
    main = `
      <div class="judging ${enter}">
        <div class="judging-head">
          ${blackCardHTML(r.black, { cls: 'md-card' })}
          <div>
            <p class="round-label">${progressLabel(s)}</p>
            <h1 class="judge-title">${hostPicks ? 'The chooser dropped out — tap the funniest card on this screen' : `👑 <bdi>${esc(r.chooserName)}</bdi> is choosing the funniest…`}</h1>
          </div>
        </div>
        <div class="answers ${r.answers.length > 6 ? 'many' : ''}">
          ${r.answers.map((a, i) => whiteCardHTML(a.text, { cls: `reveal ${hostPicks ? 'pickable' : ''}`, attrs: `style="--i:${i}" ${hostPicks ? `data-hostpick="${esc(a.id)}"` : ''}`, tag: hostPicks ? 'button' : 'div' })).join('')}
        </div>
      </div>`;
  } else if (s.phase === 'result') {
    main = resultHTML(s, enter, true);
  } else if (s.phase === 'gameover') {
    main = gameOverHTML(s, enter, true);
  }

  const inGame = !['lobby'].includes(s.phase);
  app.innerHTML = `
  <section class="host-screen phase-${s.phase}">
    <header class="host-bar">
      <span class="brand">${APP_NAME}</span>
      ${inGame ? `<span class="join-mini">Join: <b>${esc((ui.lanBase || location.origin).replace(/^https?:\/\//, ''))}</b> · code <b class="mono">${fmtCode(s.code)}</b></span>` : '<span></span>'}
      <span class="host-controls">
        ${['picking', 'judging', 'result'].includes(s.phase) ? '<button class="btn small ghost" id="skip">Skip round</button>' : ''}
        ${inGame && s.phase !== 'gameover' ? '<button class="btn small ghost" id="to-lobby">Back to lobby</button>' : ''}
        <button class="btn small ghost" id="fullscreen" title="Full screen">⛶</button>
        <button class="btn small ghost danger" id="end">End game</button>
      </span>
    </header>
    <div class="host-body ${inGame ? 'with-side' : ''}">
      <div class="host-main">${main}</div>
      ${inGame ? `<aside class="host-side"><h2>Scores <span class="muted small">${s.progress ? `round ${s.progress.round} of ${s.progress.totalRounds}` : ''}</span></h2>${scoreboardHTML(s, { kick: true })}</aside>` : ''}
    </div>
  </section>`;

  bindKicks();
  bindSettings();
  const $ = (id) => document.getElementById(id);
  if ($('start')) $('start').onclick = () => act({ t: 'host:start' });
  if ($('skip')) $('skip').onclick = () => act({ t: 'host:skip' });
  if ($('to-lobby')) $('to-lobby').onclick = () => confirm('Stop this game and go back to the lobby? Scores will reset.') && act({ t: 'host:lobby' });
  if ($('again')) $('again').onclick = () => act({ t: 'host:lobby' });
  $('fullscreen').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
  const end = () => confirm('End the game for everyone?') && act({ t: 'host:end' });
  $('end').onclick = end;
  if ($('end2')) $('end2').onclick = end;
  for (const b of document.querySelectorAll('[data-hostpick]')) {
    b.onclick = () => confirm('Pick this card as the winner?') && act({ t: 'host:judge', subId: b.dataset.hostpick });
  }
}
const seenChips = new Set();
/** "pop" animation only the first time a player's chip appears, not on every re-render. */
function chipCls(p) {
  if (seenChips.has(p.id)) return '';
  seenChips.add(p.id);
  return 'new';
}
function dotsHTML(n, total) {
  let out = '';
  for (let i = 0; i < Math.max(total, n); i++) out += `<span class="dot ${i < n ? 'on' : ''}"></span>`;
  return out;
}
function settingsHTML(st, editable) {
  const row = (key, label, val, unit) => `
    <div class="setting">
      <span class="setting-label">${label}</span>
      <span class="stepper">
        ${editable ? `<button class="step" data-set="${key}" data-d="-1" aria-label="Decrease ${label}">−</button>` : ''}
        <b>${val}</b>${unit ? ` <span class="muted small">${unit}</span>` : ''}
        ${editable ? `<button class="step" data-set="${key}" data-d="1" aria-label="Increase ${label}">+</button>` : ''}
      </span>
    </div>`;
  return `<div class="settings">
    ${row('totalRounds', 'Total rounds', st.totalRounds, '')}
    <p class="muted small setting-hint">In each round every player is the chooser once.</p>
    ${row('roundSeconds', 'Time to answer', st.roundSeconds, 'sec')}
    ${row('handSize', 'Cards in hand', st.handSize, '')}
    <label class="setting toggle"><span class="setting-label">Reveal as soon as everyone answered</span>
      <input type="checkbox" data-toggle="endEarly" ${st.endEarly ? 'checked' : ''} ${editable ? '' : 'disabled'} /></label>
  </div>`;
}
const STEP = { totalRounds: 1, roundSeconds: 15, handSize: 1 };
function bindSettings(local) {
  for (const b of document.querySelectorAll('[data-set]')) {
    b.onclick = (e) => {
      e.preventDefault();
      const key = b.dataset.set;
      const base = local ? ui.hostSettings : ui.game.settings;
      const next = { ...base, [key]: base[key] + Number(b.dataset.d) * STEP[key] };
      if (local) {
        ui.hostSettings = clampSettings(next);
        render();
      } else act({ t: 'host:settings', settings: next });
    };
  }
  for (const c of document.querySelectorAll('[data-toggle]')) {
    c.onchange = () => {
      const base = local ? ui.hostSettings : ui.game.settings;
      const next = { ...base, [c.dataset.toggle]: c.checked };
      if (local) ui.hostSettings = next;
      else act({ t: 'host:settings', settings: next });
    };
  }
}
function clampSettings(s) {
  const c = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  return { ...s, totalRounds: c(s.totalRounds, 1, 20), roundSeconds: c(s.roundSeconds, 15, 300), handSize: c(s.handSize, 3, 12) };
}

function resultHTML(s, enter, host) {
  const r = s.round;
  if (!r.winner) {
    return `<div class="stage-msg ${enter}"><h1 dir="auto">${esc(s.notice || 'Round skipped')}</h1><p class="muted">Next round starting…</p></div>`;
  }
  const meWon = s.me && r.winner.name === s.me.name;
  return `
    <div class="result ${enter}">
      <p class="eyebrow">${meWon ? '🎉 You won this round!' : 'Winner of this turn'}</p>
      ${blackCardHTML(r.black, { fill: r.winner.text, cls: host ? 'xl-card winner-card' : 'winner-card' })}
      <h1 class="winner-name"><bdi>${esc(r.winner.name)}</bdi> <span class="plus-one">+1</span></h1>
      ${r.answers.length > 1 ? `<div class="also-ran">${r.answers.filter((a) => a.id !== r.winner.subId).map((a) => whiteCardHTML(a.text, { cls: 'tiny' })).join('')}</div>` : ''}
    </div>`;
}
/** "Round 2 of 3 · Turn 4 of 11" */
function progressLabel(s) {
  const g = s.progress;
  if (!g) return '';
  return `Round ${g.round} of ${g.totalRounds} · Turn ${g.turn} of ${g.turns}`;
}
const MEDALS = ['🏆', '🥈', '🥉'];
/** Final standings as a bar chart. Places are by distinct score, so everyone tied shares a place:
 * all players tied for the top score get the trophy, the next score down silver, then bronze. */
function podiumHTML(s) {
  const players = [...s.players].sort((a, b) => b.score - a.score);
  if (!players.length) return '';
  const levels = [...new Set(players.map((p) => p.score))]; // distinct scores, high → low
  const max = Math.max(levels[0], 1);
  return `<div class="podium" style="--n:${players.length}">${players
    .map((p, i) => {
      const place = levels.indexOf(p.score); // 0 = first place
      const medal = p.score > 0 && place < 3 ? MEDALS[place] : '';
      const h = Math.max(4, Math.round((p.score / max) * 100));
      return `<div class="pod ${place < 3 && p.score > 0 ? `place-${place + 1}` : ''} ${s.me && s.me.id === p.id ? 'me' : ''}" style="--h:${h}%;--i:${i}">
        <div class="pod-track">
          <div class="pod-bar">
            <span class="pod-medal" aria-hidden="true">${medal}</span>
            <span class="pod-score">${p.score}</span>
          </div>
        </div>
        <div class="pod-name" dir="auto" title="${esc(p.name)}">${esc(p.name)}</div>
      </div>`;
    })
    .join('')}</div>`;
}
function gameOverHTML(s, enter, host) {
  const winners = s.players.filter((p) => s.winnerIds.includes(p.id));
  const names = winners.map((p) => `<bdi>${esc(p.name)}</bdi>`).join(' & ') || '—';
  const meWon = s.me && s.winnerIds.includes(s.me.id);
  const tie = winners.length > 1;
  return `
    <div class="gameover ${enter}">
      <p class="eyebrow">${meWon ? (tie ? 'You share the crown!' : 'You are the funniest person here!') : tie ? 'It’s a tie! The winners are' : 'And the winner is'}</p>
      <h1 class="winner-name huge-name">${names}</h1>
      ${podiumHTML(s)}
      ${host ? '<div class="row center"><button class="btn primary huge" id="again">Play again</button><button class="btn ghost" id="end2">End game</button></div>' : '<p class="muted">Waiting for the host to start a new game…</p>'}
    </div>`;
}

/* ---------- Host setup ---------- */
function viewHostSetup() {
  const d = ui.hostDeck;
  const draft = store.get('pl.draft');
  const draftOk = draft && draft.black?.length >= 1 && draft.white?.length >= 10;
  app.innerHTML = `
  <section class="page">
    <div class="panel">
      <button class="back" id="back">← Home</button>
      <h1>Host a game</h1>
      <h2 class="step-title"><span class="step-n">1</span> Choose a deck</h2>
      <label class="dropzone ${d ? 'has-deck' : ''}" id="drop">
        <input type="file" id="file" accept=".json,application/json" hidden />
        ${
          d
            ? `<div class="deck-summary"><span class="deck-icon">🃏</span><div><b dir="auto">${esc(d.name)}</b><br><span class="muted">${d.black.length} black cards · ${d.white.length} white cards</span></div><span class="btn small ghost">Change</span></div>`
            : `<div><b>Import a deck file (.json)</b><br><span class="muted">Click to choose, or drag &amp; drop it here</span></div>`
        }
      </label>
      <div class="quick-decks">
        <span class="muted small">Or use:</span>
        <button class="btn small" data-pack="hebrew-big">החבילה הגדולה (עברית)</button>
        <button class="btn small" data-pack="english-starter">Starter pack (English)</button>
        ${draftOk ? `<button class="btn small" id="use-draft">My deck from “Create game”</button>` : ''}
      </div>
      <h2 class="step-title"><span class="step-n">2</span> Rules</h2>
      ${settingsHTML(ui.hostSettings, true)}
      <h2 class="step-title"><span class="step-n">3</span> Open the room</h2>
      <p class="muted">You’ll get a 6-digit code. Put this screen on the TV — players join from their phones.</p>
      <button class="btn primary huge wide" id="create" ${!d || ui.hostCreating ? 'disabled' : ''}>${ui.hostCreating ? 'Opening…' : 'Open game room'}</button>
    </div>
  </section>`;
  bindSettings(true);
  const $ = (id) => document.getElementById(id);
  $('back').onclick = () => go('home');
  const file = $('file');
  file.onchange = () => file.files[0] && loadDeckFile(file.files[0]);
  const drop = $('drop');
  drop.ondragover = (e) => {
    e.preventDefault();
    drop.classList.add('over');
  };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) loadDeckFile(f);
  };
  for (const b of document.querySelectorAll('[data-pack]')) {
    b.onclick = async () => {
      try {
        const deck = await (await fetch(`/packs/${b.dataset.pack}.json`)).json();
        setHostDeck(deck);
      } catch {
        toast('Could not load that pack.', 'error');
      }
    };
  }
  if ($('use-draft')) $('use-draft').onclick = () => setHostDeck(store.get('pl.draft'));
  $('create').onclick = () => {
    if (!ui.hostDeck) return;
    if (!conn.open) return toast('Not connected to the server yet…', 'warn');
    ui.hostCreating = true;
    render();
    // forget any previous hosted room in this browser
    store.del('pl.host');
    act({ t: 'host:create', deck: ui.hostDeck, settings: ui.hostSettings });
  };
}
function checkDeck(deck) {
  const strings = (a) => (Array.isArray(a) ? a.map((c) => (typeof c === 'string' ? c : c?.text)).filter((c) => typeof c === 'string' && c.trim()) : []);
  const black = strings(deck?.black || deck?.blackCards);
  const white = strings(deck?.white || deck?.whiteCards);
  if (!black.length) throw new Error('This deck has no black cards.');
  if (white.length < 10) throw new Error('A deck needs at least 10 white cards.');
  return { name: String(deck.name || 'Custom deck'), black, white };
}
function setHostDeck(deck) {
  try {
    ui.hostDeck = checkDeck(deck);
    toast(`Deck loaded: \u2068${ui.hostDeck.name}\u2069`, "ok");
  } catch (e) {
    toast(e.message, 'error', 5000);
  }
  render();
}
async function loadDeckFile(f) {
  try {
    setHostDeck(JSON.parse(await f.text()));
  } catch {
    toast('That file is not a valid deck (.json).', 'error', 5000);
  }
}

/* ---------- Player (phone) ---------- */
function viewPlayer() {
  const s = ui.game;
  if (!s || !s.me) {
    app.innerHTML = `<section class="center-screen"><div class="panel narrow"><h1>Rejoining…</h1><div class="spinner"></div></div></section>`;
    return;
  }
  const me = s.me;
  const r = s.round;
  const isChooser = r && r.chooserId === me.id && s.phase !== 'lobby';
  const enter = ui.phaseChanged ? 'enter' : '';
  let main = '';
  let footer = '';

  if (s.phase === 'lobby') {
    main = `
      <div class="p-msg ${enter}">
        <div class="big-emoji">🙌</div>
        <h1>You’re in, <bdi>${esc(me.name)}</bdi>!</h1>
        <p class="muted">Waiting for the host to start the game${needMore(s) ? ` (needs ${needMore(s)} more player${needMore(s) > 1 ? 's' : ''})` : ''}…</p>
        <div class="player-chips center">${s.players.map((p) => `<span class="chip ${chipCls(p)} ${p.id === me.id ? 'me' : ''} ${p.connected ? '' : 'offline'}"><bdi>${esc(p.name)}</bdi></span>`).join('')}</div>
        <button class="btn ghost small" id="leave">Leave game</button>
      </div>`;
  } else if (s.phase === 'waiting') {
    main = `<div class="p-msg ${enter}"><div class="big-emoji">⏳</div><h1>Waiting for more players</h1><p class="muted">The game continues automatically when at least ${s.minPlayers} players are connected.</p></div>`;
  } else if (s.phase === 'picking' && isChooser) {
    main = `
      <div class="p-chooser ${enter}">
        <p class="banner chooser-banner">👑 You’re the chooser this round</p>
        ${blackCardHTML(r.black)}
        ${timerBarHTML(s)}
        <p class="muted center">Relax — the others are picking answers. <b>${r.submittedCount}/${r.answerCount}</b> in.</p>
      </div>`;
  } else if (s.phase === 'picking') {
    const played = me.submittedCard;
    const sel = ui.selectedCard ?? null;
    main = `
      <div class="p-pick ${enter}">
        ${blackCardHTML(r.black, { fill: sel != null ? me.hand.find((c) => c.id === sel)?.text : played != null ? me.hand.find((c) => c.id === played)?.text : null, cls: 'compact' })}
        ${timerBarHTML(s)}
        <p class="hint">${played != null ? '✓ Card played! You can still switch until time runs out.' : 'Tap the card that best fills the blank'}</p>
        <div class="hand">
          ${me.hand
            .map((c) =>
              whiteCardHTML(c.text, {
                tag: 'button',
                cls: `hand-card ${c.id === sel ? 'selected' : ''} ${c.id === played ? 'played' : ''}`,
                attrs: `data-card="${c.id}"`,
                badge: c.id === played ? '<span class="badge">✓ played</span>' : '',
              })
            )
            .join('')}
        </div>
      </div>`;
    if (sel != null && sel !== played) {
      footer = `<div class="sticky-action"><button class="btn primary huge wide" id="play">${played != null ? 'Switch to this card' : 'Play this card'}</button></div>`;
    }
  } else if (s.phase === 'judging') {
    const sel = ui.selectedAnswer;
    const selText = sel ? r.answers.find((a) => a.id === sel)?.text : null;
    main = `
      <div class="p-judge ${enter}">
        <p class="banner ${isChooser ? 'chooser-banner' : ''}">${isChooser ? '👑 Pick the funniest answer!' : `👑 <bdi>${esc(r.chooserName)}</bdi> is choosing…`}</p>
        ${blackCardHTML(r.black, { fill: isChooser ? selText : null, cls: 'compact' })}
        <div class="hand answers-list">
          ${r.answers
            .map((a, i) =>
              whiteCardHTML(a.text, {
                tag: isChooser ? 'button' : 'div',
                cls: `reveal ${isChooser ? 'hand-card' : ''} ${a.id === sel ? 'selected' : ''}`,
                attrs: `style="--i:${i}" ${isChooser ? `data-answer="${esc(a.id)}"` : ''}`,
              })
            )
            .join('')}
        </div>
      </div>`;
    if (isChooser && sel) footer = `<div class="sticky-action"><button class="btn primary huge wide" id="judge">This one wins! 🏆</button></div>`;
    if (!isChooser) main += myCardsHTML(me);
  } else if (s.phase === 'result') {
    main = resultHTML(s, enter, false) + myCardsHTML(me);
  } else if (s.phase === 'gameover') {
    main = gameOverHTML(s, enter, false);
  }

  app.innerHTML = `
  <section class="player-screen phase-${s.phase}">
    <header class="p-bar">
      <span class="p-code">#${fmtCode(s.code)}</span>
      <span class="p-me"><bdi>${esc(me.name)}</bdi></span>
      <span class="p-score" title="Your points">${me.score} <small>pts</small></span>
    </header>
    <div class="p-main">${main}</div>
    ${s.phase !== 'lobby' ? `<details class="p-scores"><summary>Scoreboard</summary>${scoreboardHTML(s, { compact: true })}</details>` : ''}
    ${footer}
  </section>`;

  for (const b of document.querySelectorAll('[data-card]')) {
    b.onclick = () => {
      const id = Number(b.dataset.card);
      ui.selectedCard = ui.selectedCard === id ? null : id;
      ui.phaseChanged = false;
      render();
    };
  }
  for (const b of document.querySelectorAll('[data-answer]')) {
    b.onclick = () => {
      ui.selectedAnswer = ui.selectedAnswer === b.dataset.answer ? null : b.dataset.answer;
      ui.phaseChanged = false;
      render();
    };
  }
  const $ = (id) => document.getElementById(id);
  if ($('play'))
    $('play').onclick = () => {
      act({ t: 'play', card: ui.selectedCard });
      ui.selectedCard = null;
      vibrate(30);
    };
  if ($('judge')) $('judge').onclick = () => act({ t: 'judge', subId: ui.selectedAnswer });
  if ($('leave')) $('leave').onclick = () => confirm('Leave this game?') && act({ t: 'leave' });
}

/** The player's own white cards, read-only, shown while waiting (judging / result). */
function myCardsHTML(me) {
  if (!me.hand.length) return '';
  return `
    <div class="my-cards">
      <h3 class="my-cards-title">Your cards</h3>
      <div class="hand">${me.hand.map((c) => whiteCardHTML(c.text, { cls: 'idle-card' })).join('')}</div>
    </div>`;
}

/* ---------- Deck editor ("Create game") ---------- */
const editor = {
  draft: null,
  load() {
    this.draft = store.get('pl.draft') || { name: '', black: [], white: [] };
  },
  save() {
    store.set('pl.draft', this.draft);
  },
};
function viewEditor() {
  if (!editor.draft) editor.load();
  const d = editor.draft;
  const list = (kind) =>
    d[kind]
      .map(
        (text, i) => `
      <div class="ed-card card ${kind === 'black' ? 'black' : 'white'}">
        <textarea class="ed-text" data-kind="${kind}" data-i="${i}" dir="${textDir(text)}" rows="3" maxlength="300" aria-label="${kind} card ${i + 1}">${esc(text)}</textarea>
        <div class="ed-foot"><span class="ed-num">#${i + 1}</span><button class="ed-del" data-del="${kind}" data-i="${i}" aria-label="Delete card">🗑</button></div>
      </div>`
      )
      .reverse() // newest first
      .join('');
  const column = (kind, title, hint, placeholder) => `
    <div class="ed-col">
      <div class="ed-col-head">
        <h2>${title} <span class="count">${d[kind].length}</span></h2>
        <p class="muted small">${hint}</p>
      </div>
      <form class="ed-add" data-add="${kind}">
        <textarea class="text-input" rows="2" dir="auto" maxlength="300" placeholder="${esc(placeholder)}" data-input="${kind}"></textarea>
        <div class="row">
          ${kind === 'black' ? '<button type="button" class="btn small" data-blank>Insert blank ___</button>' : ''}
          <button type="button" class="btn small ghost" data-bulk="${kind}">Paste many…</button>
          <button type="submit" class="btn small primary">Add card</button>
        </div>
      </form>
      <div class="ed-list ${kind}">${list(kind) || '<p class="muted small empty">No cards yet.</p>'}</div>
    </div>`;

  app.innerHTML = `
  <section class="page editor">
    <div class="ed-top">
      <button class="back" id="back">← Home</button>
      <input class="text-input deck-name" id="deck-name" dir="auto" maxlength="80" placeholder="Deck name (e.g. ״הקלפים של החבר׳ה״)" value="${esc(d.name)}" />
      <div class="row">
        <button class="btn ghost small" id="new">New</button>
        <label class="btn ghost small">Open deck…<input type="file" id="open" accept=".json,application/json" hidden /></label>
        <button class="btn small" id="host-this">Host with this deck</button>
        <button class="btn primary" id="save">Save (.json)</button>
      </div>
    </div>
    <p class="muted small ed-help">Black cards are the questions — use <code>___</code> (two or more underscores) where the answer goes. White cards are the answers. Hebrew and English both work; each card is shown right-to-left automatically when it’s in Hebrew. Your work is auto-saved in this browser.</p>
    <div class="ed-cols">
      ${column('black', 'Black cards', 'Questions / sentences with a blank', 'הדבר הכי מביך שקרה לי בחתונה: ___.')}
      ${column('white', 'White cards', 'Answers (at least 10)', 'דוח חנייה')}
    </div>
  </section>`;

  const $ = (id) => document.getElementById(id);
  $('back').onclick = () => go('home');
  $('deck-name').oninput = (e) => {
    d.name = e.target.value;
    editor.save();
  };
  for (const ta of document.querySelectorAll('.ed-text')) {
    autoGrow(ta);
    ta.oninput = () => {
      d[ta.dataset.kind][Number(ta.dataset.i)] = ta.value.replace(/\n/g, ' ');
      ta.dir = textDir(ta.value);
      autoGrow(ta);
      editor.save();
    };
  }
  for (const b of document.querySelectorAll('[data-del]')) {
    b.onclick = () => {
      d[b.dataset.del].splice(Number(b.dataset.i), 1);
      editor.save();
      render();
    };
  }
  for (const f of document.querySelectorAll('[data-add]')) {
    const kind = f.dataset.add;
    const input = f.querySelector('textarea');
    const add = () => {
      const t = input.value.replace(/\s+/g, ' ').trim();
      if (!t) return;
      d[kind].push(t);
      editor.save();
      render();
      document.querySelector(`[data-input="${kind}"]`).focus();
    };
    f.onsubmit = (e) => {
      e.preventDefault();
      add();
    };
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        add();
      }
    };
  }
  const blankBtn = document.querySelector('[data-blank]');
  if (blankBtn)
    blankBtn.onclick = () => {
      const ta = document.querySelector('[data-input="black"]');
      const { selectionStart: a, selectionEnd: b, value } = ta;
      const ins = (a > 0 && value[a - 1] !== ' ' ? ' ' : '') + '___' + (value[b] && value[b] !== ' ' ? ' ' : '');
      ta.value = value.slice(0, a) + ins + value.slice(b);
      ta.focus();
      ta.selectionStart = ta.selectionEnd = a + ins.length;
    };
  for (const b of document.querySelectorAll('[data-bulk]')) {
    b.onclick = () => openBulk(b.dataset.bulk);
  }
  $('new').onclick = () => {
    if (!d.black.length && !d.white.length) return;
    if (!confirm('Start a new empty deck? (Save the current one first if you want to keep it.)')) return;
    editor.draft = { name: '', black: [], white: [] };
    editor.save();
    render();
  };
  $('open').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const deck = JSON.parse(await f.text());
      const str = (a) => (Array.isArray(a) ? a.map((c) => (typeof c === 'string' ? c : c?.text)).filter((c) => typeof c === 'string') : []);
      editor.draft = { name: String(deck.name || ''), black: str(deck.black || deck.blackCards), white: str(deck.white || deck.whiteCards) };
      editor.save();
      toast('Deck opened for editing.', 'ok');
      render();
    } catch {
      toast('That file is not a valid deck (.json).', 'error');
    }
  };
  $('save').onclick = () => {
    const clean = cleanDraft();
    if (!clean.black.length || clean.white.length < 10) {
      toast(`A playable deck needs at least 1 black and 10 white cards (you have ${clean.black.length} / ${clean.white.length}). Saving anyway.`, 'warn', 5000);
    }
    const blob = new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(clean.name || 'deck').replace(/[\\/:*?"<>|]+/g, '').trim() || 'deck'}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  $('host-this').onclick = () => {
    const clean = cleanDraft();
    try {
      ui.hostDeck = checkDeck(clean);
    } catch (e) {
      return toast(e.message, 'warn', 5000);
    }
    go('host-setup', '#host');
  };
}
function cleanDraft() {
  const d = editor.draft;
  const c = (a) => a.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return { name: d.name.trim() || 'My deck', version: 1, black: c(d.black), white: c(d.white) };
}
function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
}
function openBulk(kind) {
  const dlg = document.createElement('dialog');
  dlg.className = 'bulk';
  dlg.innerHTML = `
    <form method="dialog">
      <h2>Add many ${kind} cards</h2>
      <p class="muted small">One card per line.${kind === 'black' ? ' Use ___ for the blank.' : ''}</p>
      <textarea class="text-input" rows="12" dir="auto" placeholder="${kind === 'black' ? 'כרטיס ראשון ___\nSecond card ___' : 'תשובה ראשונה\nSecond answer'}"></textarea>
      <div class="row end"><button class="btn ghost" value="cancel">Cancel</button><button class="btn primary" value="ok">Add cards</button></div>
    </form>`;
  document.body.appendChild(dlg);
  dlg.showModal();
  dlg.addEventListener('close', () => {
    if (dlg.returnValue === 'ok') {
      const lines = dlg.querySelector('textarea').value.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
      editor.draft[kind].push(...lines);
      editor.save();
      toast(`Added ${lines.length} card${lines.length === 1 ? '' : 's'}.`, 'ok');
      render();
    }
    dlg.remove();
  });
}

/* ================================================================== */
/* Boot                                                                */
/* ================================================================== */
conn.connect();
route();
