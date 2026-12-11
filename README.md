# Punchline — a fill-in-the-blank party card game (Hebrew + English)

A web-based "black card / white card" party game. One screen (TV / laptop) **hosts**; everyone
**joins** from their phone with a 6-digit code. Write your own decks in the built-in editor —
Hebrew cards are fully supported and laid out right-to-left automatically.

## Run it locally

```bash
npm install
npm start          # http://localhost:3000  (PORT=8080 npm start to change the port)
```

The server prints two addresses:

- `http://localhost:3000` — open this on the computer connected to the TV and click **Host game**.
- `http://192.168.x.x:3000` — phones on the **same Wi-Fi** use this. The host screen shows this
  address and a **QR code** automatically, so players can scan and join.

## How to play

| Screen | What it does |
| --- | --- |
| **Create game** | Write black cards (questions — put `___` where the answer goes) and white cards (answers). **Save** downloads a `.json` deck. You can also **Open** a saved deck to keep editing. Drafts auto-save in the browser. |
| **Host game** | Import a deck `.json` (or use the built-in Hebrew pack / English starter pack), set **total rounds** (default 3; in each round every player is the chooser once), time per turn (default 60s) and hand size (default 5 cards), then **Open game room** → you get a 6-digit code. Start whenever at least 3 players are in. |
| **Join game** | Type the 6-digit code (or scan the QR), enter your name, play. |

Each turn:
1. One player is the **chooser** (rotates every turn). Everyone else has 60 seconds to pick the
   white card that best fills the blank (you can switch your pick until time is up).
2. Answers are revealed on every screen — **anonymously**, only the cards, never who played them.
3. The chooser taps the funniest; whoever played it gets a point.

A **round** is over once every player has been the chooser once. After the last round the game
shows the final standings as a bar chart: 🏆 for everyone tied for first, 🥈 for second, 🥉 for third.

Option: *"Reveal as soon as everyone answered"* (on by default) skips the rest of the timer when all
players already played. Turn it off on the host screen to always wait the full 60 seconds.

## Connections, refreshes and late joiners

- **Players can join at any time**, including mid-game (they start with 0 points and are dealt a hand).
- **Accidental refresh / dropped connection:** a disconnected player keeps their seat, hand and points
  for **30 seconds**. Anyone who joins in that window is asked **"Are you X?"** — tap it to continue
  as that player. After 30 seconds the seat is released and you join as a new player.
- Short network blips (e.g. Wi-Fi hiccup without reloading) reconnect silently and automatically.
- The host screen can be refreshed/closed and reopened at any time — it resumes the same game.
- Connections are kept alive with heartbeats in both directions; dead connections are detected and
  re-established automatically, including when a phone wakes from sleep. Phones keep the screen awake
  during the game where the browser allows it (Wake Lock — needs HTTPS or localhost).
- If the chooser leaves for good, the round is skipped; if they're only reconnecting, the host can
  pick on their behalf. The host can also **Skip round**, remove players, or go **Back to lobby**.
- If fewer than 3 players remain connected, the game pauses and resumes automatically.

## Hebrew support

- Font: **Rubik** (served locally from `@fontsource/rubik`, no internet needed) — clear, modern, full
  Hebrew + Latin coverage.
- Every card detects its own direction from its first letter, so Hebrew cards are right-to-left and
  English cards left-to-right, even in the same deck. Answers inserted into a sentence are isolated
  (`<bdi>`) so mixing Hebrew and English never scrambles the punctuation.
- The editor and name fields switch direction automatically while you type.

## Deck file format

```json
{
  "name": "הקלפים של החבר׳ה",
  "version": 1,
  "black": ["מה הדבר האחרון שאמא שלי מצאה בטלפון שלי? ___."],
  "white": ["הודעה קולית של ארבע דקות", "פקק באיילון"]
}
```

A playable deck needs at least 1 black card and 10 white cards. Black cards without `___` work too —
the answer is shown under the question.

## Putting it on your own domain

It's a single Node.js process (no database; games live in memory, so restarting the server ends
running games).

1. On a server/VPS with Node 18+: `npm install --omit=dev && PORT=3000 npm start`
   (keep it running with `pm2`, `systemd`, or Docker — a `Dockerfile` is included).
2. Put a reverse proxy with HTTPS in front of it. It **must forward WebSockets** on `/ws`.
   Caddy (automatic HTTPS):
   ```
   yourdomain.com {
       reverse_proxy localhost:3000
   }
   ```
   nginx:
   ```nginx
   location / {
       proxy_pass http://127.0.0.1:3000;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header Host $host;
       proxy_read_timeout 1h;
   }
   ```
3. Players then just open `https://yourdomain.com` — the host screen shows that address and QR code
   automatically.

## Development

```bash
npm run dev    # restarts the server on file changes
npm test       # game-logic tests + end-to-end WebSocket tests
```

- `server/game.js` — game rules and room state (rounds, timers, scoring, 30s reclaim window)
- `server/index.js` — HTTP static server, QR codes, WebSocket protocol, heartbeats
- `public/` — the web client (no build step): `app.js`, `style.css`, starter `packs/`
