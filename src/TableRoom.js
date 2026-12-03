"use strict";
/**
 * TableRoom — one "Match Table" card table for 2-4 players.
 *
 * The server is AUTHORITATIVE: hands and the deck live only in this room
 * (never in the synced schema). The synced state carries public info only
 * (names, seats, hand COUNTS, scores, the top discard, whose turn it is,
 * and the table-talk log). Each player's actual hand is sent privately to
 * that player's client via a "yourHand" message whenever it changes.
 *
 * Game: "Match Table" — an original, unbranded matching game.
 * Deck: 4 colors x numbers 0-9 (40 cards) + 4 wilds = 44 cards.
 * Card codes: "R5" (red 5), "B0", "G9", "Y3", "W" (wild).
 * Rules: 7 cards each. On your turn, play a card matching the top card's
 * color or number, or play a wild (and name the new color). If you can't
 * (or choose not to) play, draw one card and your turn ends. First player
 * to empty their hand wins the round and scores the face value of the
 * cards left in everyone else's hands (wilds count 10).
 */
const { Room } = require("colyseus");
const { Schema, MapSchema, ArraySchema, defineTypes } = require("@colyseus/schema");

const COLORS = ["R", "B", "G", "Y"];
const COLOR_NAMES = { R: "red", B: "blue", G: "green", Y: "yellow" };
const MAX_PLAYERS = 4;
const HAND_SIZE = 7;
const MAX_TALK = 30;

class Player extends Schema {
  constructor() {
    super();
    this.name = "";
    this.seat = -1;
    this.handCount = 0;
    this.score = 0;
    this.connected = true;
  }
}
defineTypes(Player, {
  name: "string",
  seat: "number",
  handCount: "number",
  score: "number",
  connected: "boolean",
});

class TableState extends Schema {
  constructor() {
    super();
    this.players = new MapSchema();
    this.discardTop = ""; // card code, "" before the first round
    this.currentColor = ""; // "R" | "B" | "G" | "Y" | ""
    this.currentPlayerId = ""; // sessionId whose turn it is
    this.phase = "waiting"; // waiting | playing | roundOver
    this.winnerName = "";
    this.round = 0;
    this.tableTalk = new ArraySchema();
  }
}
defineTypes(TableState, {
  players: { map: Player },
  discardTop: "string",
  currentColor: "string",
  currentPlayerId: "string",
  phase: "string",
  winnerName: "string",
  round: "number",
  tableTalk: { array: "string" },
});

function buildDeck() {
  const deck = [];
  for (const c of COLORS) {
    for (let n = 0; n <= 9; n++) deck.push(c + n);
  }
  for (let i = 0; i < 4; i++) deck.push("W");
  return deck;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function cardColor(card) {
  return card === "W" ? null : card[0];
}
function cardNumber(card) {
  return card === "W" ? null : parseInt(card.slice(1), 10);
}
function cardValue(card) {
  return card === "W" ? 10 : parseInt(card.slice(1), 10);
}
function describeCard(card) {
  if (card === "W") return "a wild";
  return `the ${COLOR_NAMES[cardColor(card)]} ${cardNumber(card)}`;
}

class TableRoom extends Room {
  onCreate() {
    this.setState(new TableState());
    this.maxClients = MAX_PLAYERS;

    // Server-only (never synced): real hands, deck, discard pile, who's in the round.
    this.hands = new Map(); // sessionId -> string[]
    this.deck = [];
    this.discardPile = [];
    this.inRound = new Set(); // sessionIds dealt into the current round

    // Clients send "syncHand" right after attaching their message handlers:
    // messages sent during onJoin/startRound can arrive before a handler
    // exists and be dropped, so the hand is always re-sendable on demand.
    this.onMessage("syncHand", (client) => this.sendHand(client));
    this.onMessage("play", (client, msg) => this.handlePlay(client, msg));
    this.onMessage("draw", (client) => this.handleDraw(client));
    this.onMessage("chat", (client, msg) => this.handleChat(client, msg));
    this.onMessage("newRound", () => {
      if (this.state.phase !== "playing" && this.state.players.size >= 2) {
        this.startRound();
      }
    });
  }

  // ---------- helpers ----------

  talk(text) {
    this.state.tableTalk.push(text);
    while (this.state.tableTalk.length > MAX_TALK) this.state.tableTalk.shift();
  }

  playerOf(client) {
    return this.state.players.get(client.sessionId);
  }

  sendHand(client) {
    const hand = this.hands.get(client.sessionId) || [];
    client.send("yourHand", { cards: [...hand] });
    const p = this.playerOf(client);
    if (p) p.handCount = hand.length;
  }

  broadcastHands() {
    for (const client of this.clients) this.sendHand(client);
  }

  nextSeatPlayerId(fromSessionId) {
    // Active = dealt into this round and still present.
    const active = [...this.inRound].filter((id) => this.state.players.has(id));
    if (active.length === 0) return "";
    const orderedIds = active
      .slice()
      .sort(
        (a, b) => this.state.players.get(a).seat - this.state.players.get(b).seat
      );
    const i = orderedIds.indexOf(fromSessionId);
    return orderedIds[(i + 1) % orderedIds.length];
  }

  drawCard() {
    if (this.deck.length === 0) {
      // Reshuffle the discard pile (except the top card) into the deck.
      const top = this.discardPile.pop();
      this.deck = shuffle(this.discardPile);
      this.discardPile = top ? [top] : [];
      this.talk("The discard pile was shuffled back into the deck.");
    }
    return this.deck.pop();
  }

  // ---------- lifecycle ----------

  onJoin(client, options) {
    const name =
      (options && typeof options.name === "string" && options.name.trim()) ||
      `Player ${this.state.players.size + 1}`;
    const usedSeats = new Set();
    this.state.players.forEach((p) => usedSeats.add(p.seat));
    let seat = 0;
    while (usedSeats.has(seat)) seat++;

    const player = new Player();
    player.name = String(name).slice(0, 24);
    player.seat = seat;
    this.state.players.set(client.sessionId, player);
    this.hands.set(client.sessionId, []);
    this.sendHand(client);
    this.talk(`${player.name} sat down at seat ${seat + 1}.`);

    if (this.state.phase === "waiting" && this.state.players.size >= 2) {
      this.startRound();
    } else if (this.state.phase === "playing") {
      this.talk(`${player.name} will be dealt in next round.`);
    }
  }

  onLeave(client) {
    const player = this.playerOf(client);
    const wasCurrent = this.state.currentPlayerId === client.sessionId;
    if (player) this.talk(`${player.name} left the table.`);
    this.state.players.delete(client.sessionId);
    this.hands.delete(client.sessionId);
    this.inRound.delete(client.sessionId);

    if (this.state.phase === "playing") {
      const remaining = [...this.inRound].filter((id) =>
        this.state.players.has(id)
      );
      if (remaining.length < 2) {
        this.state.phase = "waiting";
        this.state.currentPlayerId = "";
        this.talk("Not enough players — round paused. Waiting for players.");
      } else if (wasCurrent) {
        this.state.currentPlayerId = this.nextSeatPlayerId(client.sessionId);
      }
    }
  }

  // ---------- game flow ----------

  startRound() {
    this.deck = shuffle(buildDeck());
    this.discardPile = [];
    this.inRound = new Set();
    this.state.round += 1;
    this.state.winnerName = "";

    for (const client of this.clients) {
      const hand = [];
      for (let i = 0; i < HAND_SIZE; i++) hand.push(this.deck.pop());
      this.hands.set(client.sessionId, hand);
      this.inRound.add(client.sessionId);
    }

    // Flip a starting card; wilds go to the bottom until a number card shows.
    let top = this.deck.pop();
    while (top === "W") {
      this.deck.unshift(top);
      top = this.deck.pop();
    }
    this.discardPile.push(top);
    this.state.discardTop = top;
    this.state.currentColor = cardColor(top);

    // Lowest seat starts.
    const orderedIds = [...this.inRound].sort(
      (a, b) => this.state.players.get(a).seat - this.state.players.get(b).seat
    );
    this.state.currentPlayerId = orderedIds[0];
    this.state.phase = "playing";
    this.broadcastHands();
    this.talk(
      `Round ${this.state.round} started. Top card is ${describeCard(top)}. ` +
        `${this.state.players.get(this.state.currentPlayerId).name} goes first.`
    );
  }

  isLegalPlay(card) {
    if (card === "W") return true;
    const top = this.state.discardTop;
    if (!top) return true;
    return (
      cardColor(card) === this.state.currentColor ||
      (top !== "W" && cardNumber(card) === cardNumber(top))
    );
  }

  handlePlay(client, msg) {
    if (this.state.phase !== "playing") return;
    if (this.state.currentPlayerId !== client.sessionId) return;
    const hand = this.hands.get(client.sessionId);
    if (!hand) return;
    const index = msg && msg.index;
    if (typeof index !== "number" || index < 0 || index >= hand.length) return;
    const card = hand[index];
    if (!this.isLegalPlay(card)) {
      client.send("rejected", { reason: "That card doesn't match the color or number." });
      return;
    }

    hand.splice(index, 1);
    this.discardPile.push(card);
    this.state.discardTop = card;
    const player = this.playerOf(client);

    if (card === "W") {
      const chosen = msg && msg.chosenColor;
      this.state.currentColor = COLORS.includes(chosen)
        ? chosen
        : this.mostCommonColor(hand) || "R";
      this.talk(
        `${player.name} played a wild — color is now ${COLOR_NAMES[this.state.currentColor]}.`
      );
    } else {
      this.state.currentColor = cardColor(card);
      this.talk(`${player.name} played ${describeCard(card)}.`);
    }
    this.sendHand(client);

    if (hand.length === 0) {
      // Round won: score the face value of everyone else's remaining cards.
      let gained = 0;
      for (const [id, h] of this.hands) {
        if (id !== client.sessionId) {
          for (const c of h) gained += cardValue(c);
        }
      }
      player.score += gained;
      this.state.winnerName = player.name;
      this.state.phase = "roundOver";
      this.state.currentPlayerId = "";
      this.talk(`${player.name} emptied their hand and wins the round (+${gained} points)!`);
      this.broadcastHands();
      return;
    }

    this.state.currentPlayerId = this.nextSeatPlayerId(client.sessionId);
  }

  mostCommonColor(hand) {
    const counts = { R: 0, B: 0, G: 0, Y: 0 };
    for (const c of hand) if (c !== "W") counts[cardColor(c)]++;
    let best = null;
    let bestN = 0;
    for (const c of COLORS) if (counts[c] > bestN) { best = c; bestN = counts[c]; }
    return best;
  }

  handleDraw(client) {
    if (this.state.phase !== "playing") return;
    if (this.state.currentPlayerId !== client.sessionId) return;
    const hand = this.hands.get(client.sessionId);
    if (!hand) return;
    const card = this.drawCard();
    if (card) hand.push(card);
    const player = this.playerOf(client);
    this.talk(`${player.name} drew a card.`);
    this.sendHand(client);
    this.state.currentPlayerId = this.nextSeatPlayerId(client.sessionId);
  }

  handleChat(client, msg) {
    const player = this.playerOf(client);
    if (!player) return;
    const text = msg && typeof msg.text === "string" ? msg.text.trim() : "";
    if (!text) return;
    this.talk(`${player.name}: ${text.slice(0, 200)}`);
  }
}

module.exports = { TableRoom };
