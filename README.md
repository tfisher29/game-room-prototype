# Match Table — Shared Game Room, Prototype v0

A browser-based multiplayer card table for 2–4 far-apart friends. Everyone
joins one room, sits at a round table as a simple avatar, sees each other's
card counts and names, talks in a table-talk log, and plays a simple matching
card game together.

**This is a feeling test, not a product.** It exists to answer one question:
*does it feel like being at the table together?* Everything else — hosting,
voice, VR, polish — is deliberately out of scope until that answer is yes.

The game, **Match Table**, uses original, unbranded mechanics: a deck of
4 colors × numbers 0–9 plus 4 wilds. Play a card matching the top card's
color or number, or a wild (and name the new color); if you can't play, draw
one. First to empty their hand wins the round and scores the face value of
everyone else's remaining cards (wilds = 10).

## Architecture

One Node.js process (`index.js`) serves everything:

- **Server** (`src/TableRoom.js`) — a [Colyseus](https://colyseus.io) room
  named `table` (2–4 players). The server is **authoritative**:
  - Real hands and the deck live only on the server, never in synced state.
  - The synced schema carries public info only: names, seats, hand *counts*,
    scores, the top discard, the current color, whose turn it is, the round
    phase, and the table-talk log (last 30 lines).
  - Each player's actual hand is pushed privately to their own client in a
    `yourHand` message whenever it changes. Clients re-request it with
    `syncHand` right after connecting (messages sent during join can race
    handler registration and be dropped).
  - Every move is validated server-side: turn order, card ownership, and
    legality (color/number match or wild). Clients only send intents:
    `play {index, chosenColor?}`, `draw`, `chat {text}`, `newRound`.
- **Client** (`public/`) — plain HTML/JS, no build step.
  - Three.js scene: round table, capsule avatars with floating name labels,
    face-down card fans sized to each opponent's hand count, a center
    discard pile showing the top card, and a current-color indicator disc.
    The camera sits behind your own seat.
  - Your hand is a 2D overlay at the bottom of the screen (click to play;
    wilds open a color picker). Turn banner, winner banner, "Deal a new
    round" button, scoreboard, and the table-talk panel round out the HUD.
  - `three.min.js` and the Colyseus browser client are served from
    `node_modules` at pinned versions — no CDN, so it works offline on a LAN.
  - **WebXR presence (v1 step):** on a headset browser that supports
    immersive-vr, an "Enter VR" button appears after joining. It seats
    you at your seat at the table (camera rig + `renderer.xr`, optional
    local-floor and hand-tracking). Presence only — your hand is still
    the 2D overlay, so you can't play cards from inside VR yet.
- **Smoke test** (`scripts/smoke-test.js`) — connects two real Colyseus
  clients to one room, plays a legal move, sends a chat, and asserts both
  clients observe the same resulting state.

Pinned dependencies (see `package.json` / `package-lock.json`): colyseus
0.15.57, colyseus.js 0.15.25, @colyseus/schema 2.0.35, three 0.149.0,
express 4.21.2, cors 2.8.5, ws 8.18.0 (ws is only used by the smoke test).

## Run it locally

```bash
cd prototype-v0
npm install
npm start
```

Then open **http://localhost:2567** in a browser, enter a display name, and
sit down. Open a second browser window (or an incognito window) at the same
address to be the second player — the round starts automatically at 2
players. Port can be changed with `PORT=3000 npm start`.

Verify the sync works (server running, second terminal):

```bash
npm run smoke
```

Expected ending line: `[smoke] PASS — two clients joined one room, state
synced, a legal move and chat were observed by both.` A captured run,
plus a full-round bot test, is in `VERIFICATION.md`.

## How a friend joins on the same network

1. Start the server on your machine (`npm start`).
2. Find your machine's LAN IP (e.g. `ipconfig` on Windows, `ifconfig` /
   `ip addr` on Mac/Linux — something like `192.168.1.42`).
3. Your friend, on the **same Wi-Fi/LAN**, opens
   `http://192.168.1.42:2567` in their browser and enters a name.
4. If they can't connect, the usual cause is the host machine's firewall —
   allow inbound TCP on port 2567 for Node.js.

There is exactly one room type and matchmaking is `joinOrCreate`, so the
first four people to arrive land at the same table.

## What is NOT done (on purpose)

- **Public hosting** — the server runs on your machine only; nobody outside
  your network can reach it yet.
- **Voice** — use a Discord/phone call alongside for now. (The leads dossier
  points at Normcore/WebRTC voice for a later version.)
- **VR interaction** — WebXR gives presence at the table only (see
  above); no locomotion, no in-VR card play, no controller model yet.
- **Persistence** — no saved rooms, no "leave the game on the table and come
  back Tuesday." If the server restarts, the table is gone.
- **Accounts** — display names are typed per visit; no logins, no identity,
  no moderation, no security hardening of any kind. Do not expose this
  server to the open internet as-is.
- **Mobile/touch polish, sound, animations** — functional placeholders only.
- A player who joins mid-round spectates (and can table-talk) until the
  next round is dealt.

## Known next step for public testing

Put the server on a free-tier host under an account in the **founder's
name** (e.g. Colyseus Cloud, or a free-tier Node host such as Render/Fly.io
per the project's leads dossier), point friends at the public URL, and run
the same feeling test with players in different houses. No code changes are
needed for that step beyond setting `PORT` — the client already connects to
whatever host served the page. Do that only after the LAN feeling test
passes, and expect to add basic hardening before sharing the link widely.
