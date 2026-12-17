/* SIK ROYAL — online match server (server-authoritative deterministic lockstep).
 *
 *   npm install        (installs "ws")
 *   PORT=8080 node index.js
 *
 * Put it behind TLS (Caddy / nginx / a host like Fly.io, Render, Railway) and enter the
 * wss:// address in the game's Settings → "Online server address".
 *
 * How it works
 *  - Matchmaking: players queue; the two closest in trophies are paired (window widens with wait).
 *  - The server runs the SAME sim.js as the phones at 60 ticks/s. It is the only authority:
 *    a client sends "play card X at (x,y)"; the server checks it against its own state
 *    (card in hand, enough energy, legal tile) and, if valid, schedules it INPUT_DELAY ticks
 *    ahead and broadcasts {tick, player, card, x, y}. Invalid requests get a "reject".
 *  - Clients may only simulate up to the tick the server confirms ("tick" messages), so both
 *    phones run identical states. Every 2 s the server sends a state hash; a client that drifts
 *    asks for a snapshot and resyncs.
 *  - Anti-cheat: online matches use fixed "tournament" levels (cards and towers level 9), so a
 *    modified client cannot bring boosted cards; decks are validated; plays are rate-limited.
 *  - Disconnects: a player has RECONNECT_GRACE seconds to come back (resume with matchId+token,
 *    receiving a snapshot). Otherwise the opponent wins. Forfeit ends the match at once.
 */
'use strict';
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');

// Deployed copy keeps the shared game code in ./game; in the project it lives in the app assets.
const GAME = fs.existsSync(path.join(__dirname, 'game', 'sim.js')) ? path.join(__dirname, 'game')
  : path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'game', 'js');
const Data = require(path.join(GAME, 'cards.js'));
const Sim = require(path.join(GAME, 'sim.js'));

const PORT = +process.env.PORT || 8080;
const INPUT_DELAY = 6;          // ticks (100 ms) between accepting a play and executing it
const TICK_BROADCAST = 3;       // send the confirmed tick every 3 ticks (50 ms)
const HASH_EVERY = 120;         // ticks
const RECONNECT_GRACE = 20;     // seconds
const TOURNAMENT_LEVEL = 9;

const queue = [];               // waiting clients
const matches = new Map();      // matchId -> match
const rooms = new Map();        // friend code -> waiting host client

function newCode() {
  for (let i = 0; i < 50; i++) { const c = String(1000 + crypto.randomInt(9000)); if (!rooms.has(c)) return c; }
  return String(10000 + crypto.randomInt(90000));
}
function leaveRoom(c) { if (c.room && rooms.get(c.room) === c) rooms.delete(c.room); c.room = null; }

function send(c, m) { if (c && c.ws && c.ws.readyState === 1) c.ws.send(JSON.stringify(m)); }
function validDeck(d) { return Array.isArray(d) && d.length === Data.DECK_SIZE && new Set(d).size === d.length && d.every(id => Data.CARDS[id]); }
function cleanName(n) { return String(n || 'Player').replace(/[^\w \-.]/g, '').slice(0, 16) || 'Player'; }

function tryMatch() {
  queue.sort((a, b) => a.trophies - b.trophies);
  for (let i = 0; i + 1 < queue.length; i++) {
    const a = queue[i], b = queue[i + 1];
    const waited = Math.min(Date.now() - a.queuedAt, Date.now() - b.queuedAt) / 1000;
    if (Math.abs(a.trophies - b.trophies) <= 100 + waited * 40) {
      queue.splice(i, 2);
      startMatch(a, b);
      return tryMatch();
    }
  }
}

function startMatch(a, b) {
  const id = crypto.randomBytes(8).toString('hex');
  const seed = crypto.randomBytes(4).readUInt32LE(0) || 1;
  const players = Math.random() < 0.5 ? [a, b] : [b, a];
  const lv = { cards: Object.fromEntries(Data.ORDER.map(k => [k, TOURNAMENT_LEVEL])), tower: TOURNAMENT_LEVEL };
  const decks = players.map(p => p.deck), levels = [lv, lv];
  const state = Sim.createMatch({ seed, decks, levels });
  const m = { id, seed, decks, levels, state, players, pending: [], timer: null, over: false, lastPlay: [0, 0], arena: Math.floor(Math.random() * 3) };
  players.forEach((p, i) => { p.match = m; p.seat = i; p.token = crypto.randomBytes(12).toString('hex'); p.connected = true; });
  matches.set(id, m);
  players.forEach((p, i) => send(p, {
    t: 'match', matchId: id, token: p.token, you: i, seed, decks, levels, arena: m.arena,
    names: players.map(q => q.name), trophies: players.map(q => q.trophies),
  }));
  console.log(`match ${id}: ${players[0].name} vs ${players[1].name}`);
  m.timer = setInterval(() => stepMatch(m), 1000 / 60);
}

function stepMatch(m) {
  const s = m.state;
  if (m.over) return;
  for (let i = 0; i < m.pending.length; i++) {
    const c = m.pending[i];
    if (c.tick === s.tick) { Sim.play(s, c.p, c.card, c.x, c.y); m.pending.splice(i--, 1); }
  }
  Sim.step(s);
  s.events = [];
  if (s.tick % TICK_BROADCAST === 0) m.players.forEach(p => send(p, { t: 'tick', tick: s.tick }));
  if (s.tick % HASH_EVERY === 0) { const h = Sim.hash(s); m.players.forEach(p => send(p, { t: 'hash', tick: s.tick, hash: h })); }
  if (s.phase === 'ended') endMatch(m, s.winner, s.endReason);
}

function endMatch(m, winner, reason) {
  if (m.over) return;
  m.over = true; clearInterval(m.timer);
  m.players.forEach(p => { send(p, { t: 'tick', tick: m.state.tick + 1 }); send(p, { t: 'end', winner, reason }); p.match = null; });
  setTimeout(() => matches.delete(m.id), 60000);
  console.log(`match ${m.id} ended: winner ${winner} (${reason})`);
}

function onPlay(c, msg) {
  const m = c.match; if (!m || m.over) return;
  const s = m.state, now = Date.now();
  if (now - m.lastPlay[c.seat] < 150) return send(c, { t: 'reject', reason: 'Too fast' });
  const x = +msg.x, y = +msg.y, card = String(msg.card);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  // Validate against the state the play will actually run in: the server's own copy.
  const pl = s.players[c.seat], cd = Data.CARDS[card];
  if (!cd || !pl.hand.includes(card)) return send(c, { t: 'reject', reason: 'Card not in hand' });
  const queued = m.pending.filter(p => p.p === c.seat).reduce((a, p) => a + Data.CARDS[p.card].cost, 0);
  if (s.elixir[c.seat] - queued < cd.cost) return send(c, { t: 'reject', reason: 'Not enough energy' });
  if (m.pending.some(p => p.p === c.seat && p.card === card)) return send(c, { t: 'reject', reason: 'Already played' });
  const err = Sim.placementError(s, c.seat, card, x, y);
  if (err) return send(c, { t: 'reject', reason: err });
  m.lastPlay[c.seat] = now;
  const cmd = { t: 'cmd', tick: s.tick + INPUT_DELAY, p: c.seat, card, x, y };
  m.pending.push(cmd);
  m.players.forEach(p => send(p, cmd));
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(`SIK ROYAL match server. Online: ${wss.clients.size}, in queue: ${queue.length}, friend rooms: ${rooms.size}, matches: ${[...matches.values()].filter(m => !m.over).length}\n`);
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', ws => {
  const c = { ws, name: 'Player', trophies: 0, deck: null, match: null };
  ws.on('message', raw => {
    let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
    switch (msg.t) {
      case 'hello':
        c.name = cleanName(msg.name); c.trophies = Math.max(0, Math.min(100000, +msg.trophies || 0)); c.deviceId = String(msg.deviceId || '').slice(0, 64);
        if (validDeck(msg.deck)) c.deck = msg.deck;
        send(c, { t: 'welcome' });
        break;
      case 'queue':
        if (validDeck(msg.deck)) c.deck = msg.deck;
        if (!c.deck) return send(c, { t: 'error', message: 'Invalid deck' });
        if (c.match || queue.includes(c)) return;
        c.queuedAt = Date.now(); queue.push(c); send(c, { t: 'queued' }); tryMatch();
        break;
      case 'room': {   // play a friend: no code = create one, with code = join that friend
        if (validDeck(msg.deck)) c.deck = msg.deck;
        if (!c.deck) return send(c, { t: 'error', message: 'Invalid deck' });
        if (c.match) return;
        const i = queue.indexOf(c); if (i >= 0) queue.splice(i, 1);
        const want = String(msg.code || '').replace(/\D/g, '');
        if (!want) { leaveRoom(c); c.room = newCode(); rooms.set(c.room, c); return send(c, { t: 'room', code: c.room }); }
        const host = rooms.get(want);
        if (!host || host === c || host.ws.readyState !== 1) return send(c, { t: 'error', message: 'No game with code ' + want });
        leaveRoom(host); leaveRoom(c);
        startMatch(host, c);
        break;
      }
      case 'cancel': { const i = queue.indexOf(c); if (i >= 0) queue.splice(i, 1); leaveRoom(c); break; }
      case 'play': onPlay(c, msg); break;
      case 'snapshot': if (c.match) send(c, { t: 'snap', state: Sim.serialize(c.match.state), tick: c.match.state.tick }); break;
      case 'forfeit': if (c.match) endMatch(c.match, 1 - c.seat, 'forfeit'); break;
      case 'resume': {
        const m = matches.get(String(msg.matchId));
        if (!m || m.over) return send(c, { t: 'error', message: 'Match is over' });
        const seat = m.players.findIndex(p => p.token === msg.token);
        if (seat < 0) return send(c, { t: 'error', message: 'Invalid token' });
        const old = m.players[seat];
        Object.assign(c, { name: old.name, trophies: old.trophies, deck: old.deck, token: old.token, seat, match: m, connected: true });
        clearTimeout(old.graceTimer);
        m.players[seat] = c;
        send(c, { t: 'resumed' });
        send(c, { t: 'snap', state: Sim.serialize(m.state), tick: m.state.tick });
        m.pending.filter(p => p.tick >= m.state.tick).forEach(p => send(c, p));
        send(m.players[1 - seat], { t: 'oppReconnected' });
        break;
      }
    }
  });
  ws.on('close', () => {
    const i = queue.indexOf(c); if (i >= 0) queue.splice(i, 1);
    leaveRoom(c);
    const m = c.match;
    if (m && !m.over && m.players[c.seat] === c) {
      c.connected = false;
      send(m.players[1 - c.seat], { t: 'oppDisconnected', grace: RECONNECT_GRACE });
      c.graceTimer = setTimeout(() => { if (!c.connected && m.players[c.seat] === c) endMatch(m, 1 - c.seat, 'disconnect'); }, RECONNECT_GRACE * 1000);
    }
  });
});

setInterval(tryMatch, 1000);
server.listen(PORT, () => console.log(`SIK ROYAL server on :${PORT}`));
