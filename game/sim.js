/* SIK ROYAL — deterministic battle simulation.
 * Pure data in, pure data out: no DOM, no Math.random, fixed 60 Hz step. The same file runs
 * in the phone (practice vs AI, and lockstep replay of online matches) and on the online
 * server, which is the authority that validates every card play.
 * Field: 18 x 32 tiles. Team 0 defends the bottom (y > 16), team 1 the top. */
(function (root) {
  'use strict';
  const Data = (typeof module !== 'undefined' && module.exports) ? require('./cards.js') : root.SR.Data;
  const { CARDS, TOWERS, statAt } = Data;

  const W = 18, H = 32, RIVER_Y = 16, RIVER_HALF = 1.0, BRIDGES = [3.5, 14.5], DT = 1 / 60;
  const ELIXIR_PER_SEC = 1 / 2.8, MAX_ELIXIR = 10;
  const TOWER_SPOTS = [
    { lane: 'left', sub: 'princess', x: 3.5, y: 25.5 },
    { lane: 'right', sub: 'princess', x: 14.5, y: 25.5 },
    { lane: 'king', sub: 'king', x: 9, y: 29 },
  ];

  // ---------- deterministic RNG (state lives in the match so it serialises) ----------
  function rand(s) {
    let t = (s.rng = (s.rng + 0x6D2B79F5) | 0);
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function createMatch(opts) {
    const s = {
      W, H, tick: 0, time: 0, phase: 'countdown', countdown: opts.countdown != null ? opts.countdown : 3,
      remaining: opts.duration || 180, overtime: opts.overtime || 60, overtimeLeft: 0, elixirMul: 1,
      elixir: [5, 5], players: [], entities: [], projectiles: [], spells: [], nextId: 1,
      crowns: [0, 0], winner: null, endReason: null, events: [], rng: (opts.seed >>> 0) || 1,
      stats: [newStats(), newStats()],
    };
    for (let p = 0; p < 2; p++) {
      const deck = opts.decks[p].slice();
      for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(rand(s) * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
      const levels = opts.levels[p] || { cards: {}, tower: 1 };
      s.players.push({ deck: opts.decks[p].slice(), hand: deck.slice(0, 4), queue: deck.slice(4), levels });
      for (const spot of TOWER_SPOTS) {
        const t = TOWERS[spot.sub], lvl = levels.tower || 1;
        const hp = statAt(t.hp, lvl);
        s.entities.push({
          id: s.nextId++, team: p, kind: 'tower', sub: spot.sub, lane: spot.lane, card: spot.sub,
          x: spot.x, y: p === 0 ? spot.y : H - spot.y, hp, maxHp: hp, dmg: statAt(t.dmg, lvl), hitSpeed: t.hitSpeed,
          range: t.range, sight: t.range, targets: 'both', flying: false, radius: t.radius, mass: 1e6,
          cd: 0.5, target: null, deploy: 0, active: spot.sub !== 'king', level: lvl, atkT: -9, lastHit: -9,
          projectile: t.projectile, walk: 0, face: p === 0 ? -1 : 1, retarget: 0,
        });
      }
    }
    return s;
  }
  function newStats() { return { played: 0, dmg: 0, towers: 0, cards: {} }; }

  // ---------- placement ----------
  function ownsSide(team, y) { return team === 0 ? y >= RIVER_Y + RIVER_HALF : y <= RIVER_Y - RIVER_HALF; }
  function towerAlive(s, team, lane) { return s.entities.some(e => e.kind === 'tower' && e.team === team && e.lane === lane && e.hp > 0); }

  /** Returns null if the card may be played at (x, y) by `team`, otherwise a reason string. */
  function placementError(s, team, cardId, x, y) {
    const c = CARDS[cardId];
    if (!c) return 'Unknown card';
    if (!(x >= 0.5 && x <= W - 0.5 && y >= 0.5 && y <= H - 0.5)) return 'Out of the arena';
    if (c.type === 'spell') return null;
    let ok = ownsSide(team, y);
    if (!ok) {
      // Pocket: once an enemy side tower falls, its half of the enemy side opens up.
      const enemy = 1 - team, lane = x < W / 2 ? 'left' : 'right';
      const pocketY = team === 0 ? y >= 11 : y <= H - 11;
      if (!towerAlive(s, enemy, lane) && pocketY && Math.abs(y - RIVER_Y) > RIVER_HALF) ok = true;
    }
    if (!ok) return 'You can only deploy on your side';
    for (const e of s.entities) {
      if ((e.kind === 'tower' || e.kind === 'building') && e.hp > 0) {
        const r = e.radius + (c.type === 'building' ? c.radius : 0.3);
        if (Math.hypot(e.x - x, e.y - y) < r) return 'Blocked';
      }
    }
    return null;
  }

  /** Validates and executes a card play. This is the only way units enter the battle. */
  function play(s, team, cardId, x, y) {
    if (s.phase !== 'battle' && s.phase !== 'overtime') return { ok: false, reason: 'Not now' };
    const pl = s.players[team], c = CARDS[cardId];
    const slot = pl.hand.indexOf(cardId);
    if (!c || slot < 0) return { ok: false, reason: 'Card not in hand' };
    if (s.elixir[team] < c.cost - 1e-9) return { ok: false, reason: 'Not enough energy' };
    const err = placementError(s, team, cardId, x, y);
    if (err) return { ok: false, reason: err };
    x = Math.round(x * 4) / 4; y = Math.round(y * 4) / 4;
    s.elixir[team] -= c.cost;
    pl.hand[slot] = pl.queue.shift();
    pl.queue.push(cardId);
    const lvl = (pl.levels.cards && pl.levels.cards[cardId]) || 1;
    const st = s.stats[team]; st.played++; st.cards[cardId] = (st.cards[cardId] || 0) + 1;
    if (c.type === 'spell') {
      s.spells.push({ id: s.nextId++, team, card: cardId, x, y, t: c.delay, total: c.delay, dmg: statAt(c.dmg, lvl), level: lvl });
      s.events.push({ type: 'spellCast', team, card: cardId, x, y });
    } else {
      const offs = formation(c.count || 1);
      for (const o of offs) spawnUnit(s, team, c, lvl, clampX(x + o[0]), y + (team === 0 ? o[1] : -o[1]));
      s.events.push({ type: 'deploy', team, card: cardId, x, y });
    }
    return { ok: true };
  }
  function clampX(x) { return Math.max(0.5, Math.min(W - 0.5, x)); }
  function formation(n) {
    if (n === 1) return [[0, 0]];
    if (n === 2) return [[-0.55, 0], [0.55, 0]];
    if (n === 3) return [[0, -0.5], [-0.55, 0.4], [0.55, 0.4]];
    return [[-0.5, -0.45], [0.5, -0.45], [-0.5, 0.45], [0.5, 0.45]];
  }

  function spawnUnit(s, team, c, lvl, x, y) {
    const hp = statAt(c.hp, lvl);
    const e = {
      id: s.nextId++, team, kind: c.type === 'building' ? 'building' : 'troop', card: c.id, x, y,
      hp, maxHp: hp, dmg: statAt(c.dmg, lvl), hitSpeed: c.hitSpeed, range: c.range, sight: c.sight,
      speed: c.speed || 0, targets: c.targets, flying: !!c.flying, radius: c.radius, mass: c.mass,
      cd: 0.35, target: null, deploy: c.deployTime || 1, life: c.lifetime || 0, level: lvl,
      atkT: -9, lastHit: -9, projectile: c.projectile || null, walk: 0, face: team === 0 ? -1 : 1,
      retarget: 0, pending: null, spawnT: s.time,
    };
    s.entities.push(e);
    return e;
  }

  // ---------- helpers ----------
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function canHit(e, o) {
    if (o.flying && e.targets !== 'both') return false;
    if (e.targets === 'buildings' && o.kind === 'troop') return false;
    return true;
  }
  function edgeDist(a, b) { return dist(a, b) - b.radius - (a.kind === 'troop' ? a.radius * 0.5 : 0); }

  function findTarget(s, e, byId) {
    let best = null, bd = Infinity;
    for (const o of s.entities) {
      if (o.team === e.team || o.hp <= 0 || o.deploy > 0 || !canHit(e, o)) continue;
      if (o.kind === 'tower' && o.sub === 'king' && !o.active && e.kind !== 'troop') { /* towers/buildings still may hit */ }
      const d = edgeDist(e, o);
      const limit = e.targets === 'buildings' ? Infinity : (e.kind === 'troop' ? e.sight : e.range);
      if (d <= limit && d < bd) { bd = d; best = o; }
    }
    return best;
  }
  function defaultObjective(s, e) {
    // Walk to the closest standing enemy tower (the side tower of this lane, then the king).
    let best = null, bd = Infinity;
    for (const o of s.entities) {
      if (o.team === e.team || o.kind !== 'tower' || o.hp <= 0) continue;
      if (e.flying === false && e.targets !== 'buildings' && false) continue;
      const lanePenalty = o.sub === 'princess' && ((o.x < W / 2) !== (e.x < W / 2)) ? 6 : 0;
      const d = dist(e, o) + lanePenalty;
      if (d < bd) { bd = d; best = o; }
    }
    return best;
  }
  function nearestBridge(x, tx) {
    let b = BRIDGES[0], bc = Infinity;
    for (const bx of BRIDGES) { const c = Math.abs(x - bx) + Math.abs(tx - bx) * 0.5; if (c < bc) { bc = c; b = bx; } }
    return b;
  }
  function inRiver(y) { return Math.abs(y - RIVER_Y) < RIVER_HALF + 0.05; }
  function waypoint(e, tx, ty) {
    if (e.flying) return [tx, ty];
    const eTop = e.y < RIVER_Y, tTop = ty < RIVER_Y;
    if (!inRiver(e.y) && eTop === tTop) return [tx, ty];
    const bx = nearestBridge(e.x, tx);
    const exitY = tTop ? RIVER_Y - RIVER_HALF - 0.45 : RIVER_Y + RIVER_HALF + 0.45;
    if (inRiver(e.y)) return [bx, exitY];
    const entryY = eTop ? RIVER_Y - RIVER_HALF - 0.3 : RIVER_Y + RIVER_HALF + 0.3;
    if (Math.abs(e.x - bx) < 0.25 && Math.abs(e.y - entryY) < 0.6) return [bx, exitY];
    return [bx, entryY];
  }

  function damage(s, target, amount, src, kind) {
    if (target.hp <= 0) return;
    target.hp -= amount;
    target.lastHit = s.time;
    if (src != null) s.stats[src].dmg += Math.min(amount, amount + target.hp);
    if (target.kind === 'tower' && target.sub === 'king' && !target.active) wakeKing(s, target);
    s.events.push({ type: 'hit', x: target.x, y: target.y, kind, id: target.id, flying: target.flying, tower: target.kind === 'tower', amount });
  }
  function wakeKing(s, king) {
    if (king.active) return;
    king.active = true; king.cd = 0.6;
    s.events.push({ type: 'kingAwake', team: king.team, x: king.x, y: king.y });
  }

  function attack(s, e, t) {
    e.cd = e.hitSpeed;
    e.atkT = s.time;
    e.face = t.y < e.y ? -1 : 1;
    e.faceX = Math.sign(t.x - e.x);
    if (e.projectile) {
      const h = e.flying ? 1.4 : (e.kind === 'tower' ? (e.sub === 'king' ? 2.6 : 2.2) : 0.7);
      s.projectiles.push({
        id: s.nextId++, team: e.team, x: e.x, y: e.y, h, tid: t.id, tx: t.x, ty: t.y, speed: e.projectile.speed,
        dmg: e.dmg, kind: e.projectile.kind, sx: e.x, sy: e.y,
      });
      s.events.push({ type: 'shoot', kind: e.projectile.kind, x: e.x, y: e.y, card: e.card });
    } else {
      e.pending = { tid: t.id, at: s.time + Math.min(0.25, e.hitSpeed * 0.3) };
      s.events.push({ type: 'swing', card: e.card, x: e.x, y: e.y });
    }
  }

  // ---------- main step ----------
  function step(s) {
    if (s.phase === 'ended') return;
    s.tick++;
    if (s.phase === 'countdown') {
      s.countdown -= DT;
      if (s.countdown <= 0) { s.phase = 'battle'; s.events.push({ type: 'start' }); }
      return;
    }
    s.time += DT;

    // Clock, double energy, overtime.
    if (s.phase === 'battle') {
      s.remaining -= DT;
      if (s.remaining <= 60 && s.elixirMul === 1) { s.elixirMul = 2; s.events.push({ type: 'double' }); }
      if (s.remaining <= 0) {
        s.remaining = 0;
        if (s.crowns[0] !== s.crowns[1]) return finish(s, s.crowns[0] > s.crowns[1] ? 0 : 1, 'time');
        s.phase = 'overtime'; s.overtimeLeft = s.overtime; s.elixirMul = 3;
        s.events.push({ type: 'overtime' });
      }
    } else if (s.phase === 'overtime') {
      s.overtimeLeft -= DT;
      if (s.overtimeLeft <= 0) { s.overtimeLeft = 0; return tiebreak(s); }
    }
    for (let p = 0; p < 2; p++) s.elixir[p] = Math.min(MAX_ELIXIR, s.elixir[p] + DT * ELIXIR_PER_SEC * s.elixirMul);

    const byId = new Map();
    for (const e of s.entities) byId.set(e.id, e);

    for (const e of s.entities) {
      if (e.hp <= 0) continue;
      if (e.deploy > 0) {
        e.deploy -= DT;
        if (e.deploy <= 0) s.events.push({ type: 'landed', card: e.card, x: e.x, y: e.y, team: e.team, flying: e.flying });
        continue;
      }
      if (e.kind === 'building') { e.life -= DT; e.hp -= e.maxHp / (CARDS[e.card].lifetime) * DT; if (e.hp <= 0) e.decayed = true; }
      if (e.kind === 'tower' && !e.active) continue;
      if (e.cd > 0) e.cd -= DT;

      // Melee hit lands after the wind-up.
      if (e.pending && s.time >= e.pending.at) {
        const t = byId.get(e.pending.tid);
        e.pending = null;
        if (t && t.hp > 0) damage(s, t, e.dmg, e.team, e.card);
      }

      let t = e.target != null ? byId.get(e.target) : null;
      const valid = t && t.hp > 0 && canHit(e, t);
      const inRange = valid && edgeDist(e, t) <= e.range + 0.05;
      e.retarget -= DT;
      if (!valid || (!inRange && e.retarget <= 0)) {
        if (!(valid && e.kind !== 'troop' && inRange)) {
          t = findTarget(s, e, byId);
          e.target = t ? t.id : null;
          e.retarget = 0.25;
        }
      }
      if (e.kind !== 'troop') {
        if (t && t.hp > 0 && edgeDist(e, t) <= e.range + 0.05) { if (e.cd <= 0) attack(s, e, t); }
        else e.target = null;
        continue;
      }

      const goal = t || defaultObjective(s, e);
      if (!goal) continue;
      if (t && edgeDist(e, t) <= e.range + 0.05) {
        e.moving = false;
        if (e.cd <= 0 && !e.pending) attack(s, e, t);
        continue;
      }
      // Move toward the goal (through a bridge if needed).
      const [wx, wy] = waypoint(e, goal.x, goal.y);
      const dx = wx - e.x, dy = wy - e.y, d = Math.hypot(dx, dy);
      if (d > 1e-4) {
        const stepLen = Math.min(d, e.speed * DT);
        e.x += dx / d * stepLen; e.y += dy / d * stepLen;
        e.walk += stepLen;
        e.face = dy < 0 ? -1 : 1;
        if (Math.abs(dx) > 0.05) e.faceX = Math.sign(dx);
        e.moving = true;
      }
    }

    // Projectiles (homing).
    for (const pr of s.projectiles) {
      const t = byId.get(pr.tid);
      if (t && t.hp > 0) { pr.tx = t.x; pr.ty = t.y; }
      const dx = pr.tx - pr.x, dy = pr.ty - pr.y, d = Math.hypot(dx, dy);
      const stepLen = pr.speed * DT;
      if (d <= stepLen + 0.05) {
        pr.done = true;
        if (t && t.hp > 0) damage(s, t, pr.dmg, pr.team, pr.kind);
        else s.events.push({ type: 'fizzle', x: pr.tx, y: pr.ty, kind: pr.kind });
      } else { pr.x += dx / d * stepLen; pr.y += dy / d * stepLen; }
    }
    s.projectiles = s.projectiles.filter(p => !p.done);

    // Spells.
    for (const sp of s.spells) {
      sp.t -= DT;
      if (sp.t > 0) continue;
      sp.done = true;
      const c = CARDS[sp.card];
      s.events.push({ type: 'spellImpact', card: sp.card, x: sp.x, y: sp.y, radius: c.splash, team: sp.team });
      for (const o of s.entities) {
        if (o.team === sp.team || o.hp <= 0) continue;
        const d = Math.hypot(o.x - sp.x, o.y - sp.y);
        if (d > c.splash + o.radius * 0.5) continue;
        damage(s, o, o.kind === 'tower' ? Math.round(sp.dmg * c.towerPct) : sp.dmg, sp.team, sp.card);
        if (o.kind === 'troop' && o.mass < 10 && c.knockback) {
          const k = c.knockback * (1 - Math.min(1, d / c.splash) * 0.5);
          const nx = d > 0.01 ? (o.x - sp.x) / d : 0, ny = d > 0.01 ? (o.y - sp.y) / d : (sp.team === 0 ? -1 : 1);
          o.x += nx * k; o.y += ny * k;
        }
      }
    }
    s.spells = s.spells.filter(p => !p.done);

    separate(s);

    // Deaths, crowns, victory.
    let removed = false;
    for (const e of s.entities) {
      if (e.hp > 0) continue;
      removed = true;
      s.events.push({ type: e.kind === 'tower' ? 'towerDown' : 'death', card: e.card, team: e.team, x: e.x, y: e.y, sub: e.sub, flying: e.flying, decayed: !!e.decayed, radius: e.radius });
      if (e.kind === 'tower') {
        const foe = 1 - e.team;
        s.stats[foe].towers++;
        if (e.sub === 'king') {
          s.stats[foe].towers += 2 - countDown(s, e.team);
          s.crowns[foe] = 3;
        } else {
          s.crowns[foe]++;
          const king = s.entities.find(k => k.team === e.team && k.sub === 'king' && k.hp > 0);
          if (king) wakeKing(s, king);
        }
        s.events.push({ type: 'crown', team: foe, crowns: s.crowns[foe] });
      }
    }
    if (removed) s.entities = s.entities.filter(e => e.hp > 0);
    if (s.crowns[0] >= 3 || s.crowns[1] >= 3) return finish(s, s.crowns[0] >= 3 ? 0 : 1, 'king');
    if (s.phase === 'overtime' && s.crowns[0] !== s.crowns[1]) return finish(s, s.crowns[0] > s.crowns[1] ? 0 : 1, 'overtime');
  }
  function countDown(s, team) { return 2 - s.entities.filter(e => e.team === team && e.kind === 'tower' && e.sub === 'princess' && e.hp > 0).length; }

  function separate(s) {
    const units = s.entities.filter(e => e.hp > 0 && e.kind === 'troop');
    const solid = s.entities.filter(e => e.hp > 0 && e.kind !== 'troop');
    for (let i = 0; i < units.length; i++) {
      const a = units[i];
      for (let j = i + 1; j < units.length; j++) {
        const b = units[j];
        if (a.flying !== b.flying) continue;
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
        const min = (a.radius + b.radius) * 0.82;
        if (d >= min) continue;
        const ov = min - d, nx = d > 1e-4 ? dx / d : 1, ny = d > 1e-4 ? dy / d : 0;
        const wa = b.mass / (a.mass + b.mass), wb = 1 - wa;
        const k = Math.min(ov, 0.08);
        a.x -= nx * k * wa; a.y -= ny * k * wa; b.x += nx * k * wb; b.y += ny * k * wb;
      }
      if (!a.flying) {
        for (const o of solid) {
          const dx = a.x - o.x, dy = a.y - o.y, d = Math.hypot(dx, dy);
          const min = o.radius * 0.9 + a.radius * 0.6;
          if (d < min && d > 1e-4) { a.x = o.x + dx / d * min; a.y = o.y + dy / d * min; }
        }
        // Ground troops cannot stand in the river except on a bridge.
        if (inRiver(a.y)) {
          const bx = BRIDGES.reduce((m, b) => Math.abs(a.x - b) < Math.abs(a.x - m) ? b : m, BRIDGES[0]);
          if (Math.abs(a.x - bx) > 0.85) {
            if (Math.abs(a.x - bx) < 1.6) a.x = bx + Math.sign(a.x - bx) * 0.85;
            else a.y = a.y < RIVER_Y ? RIVER_Y - RIVER_HALF - 0.06 : RIVER_Y + RIVER_HALF + 0.06;
          }
        }
      }
      a.x = Math.max(0.4, Math.min(W - 0.4, a.x));
      a.y = Math.max(0.4, Math.min(H - 0.4, a.y));
    }
  }

  function tiebreak(s) {
    const low = [1, 1];
    for (const e of s.entities) if (e.kind === 'tower') low[e.team] = Math.min(low[e.team], e.hp / e.maxHp);
    if (Math.abs(low[0] - low[1]) < 1e-6) return finish(s, -1, 'draw');
    finish(s, low[0] > low[1] ? 0 : 1, 'tiebreak');
  }
  function finish(s, winner, reason) {
    s.phase = 'ended'; s.winner = winner; s.endReason = reason;
    s.events.push({ type: 'end', winner, reason });
  }

  function hash(s) {
    let h = 2166136261;
    const mix = v => { h ^= (v | 0); h = Math.imul(h, 16777619); };
    mix(s.tick); mix(s.entities.length);
    for (const e of s.entities) { mix(e.id); mix(Math.round(e.x * 100)); mix(Math.round(e.y * 100)); mix(Math.round(e.hp)); }
    mix(Math.round(s.elixir[0] * 100)); mix(Math.round(s.elixir[1] * 100));
    return h >>> 0;
  }
  function serialize(s) { const { events, ...rest } = s; return JSON.stringify(rest); }
  function deserialize(str) { const s = JSON.parse(str); s.events = []; return s; }

  const api = { W, H, RIVER_Y, RIVER_HALF, BRIDGES, DT, MAX_ELIXIR, TOWER_SPOTS, createMatch, step, play, placementError, hash, serialize, deserialize, towerAlive };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.SR = root.SR || {}; root.SR.Sim = api; }
})(typeof self !== 'undefined' ? self : this);
