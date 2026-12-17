/* SIK ROYAL — card catalogue. Shared by the client and the online server (UMD).
 * Every number here is the LEVEL 1 value; stats grow 10% per level (see statAt).
 * To add a card: add an entry here, give it a drawer in art.js (SR.Art.drawUnit) and,
 * if it needs new behaviour, a branch in sim.js. Nothing else is hard-coded to the card list. */
(function (root) {
  'use strict';

  const SPEED = { slow: 0.8, medium: 1.05, fast: 1.5, veryfast: 1.9 }; // tiles / second

  const CARDS = {
    mudlings: {
      id: 'mudlings', name: 'Mudlings', type: 'troop', role: 'Swarm', rarity: 'common', cost: 2,
      count: 4, hp: 115, dmg: 62, hitSpeed: 1.0, speed: SPEED.fast, speedLabel: 'Fast',
      range: 0.5, sight: 5.5, targets: 'ground', flying: false, radius: 0.36, mass: 1,
      deployTime: 1.0, arena: 0,
      desc: 'Four squishy swamp sprites with oversized clubs. Cheap, fast and terrible news for anything big and slow.',
    },
    flaretwins: {
      id: 'flaretwins', name: 'Flare Twins', type: 'troop', role: 'Ranged', rarity: 'common', cost: 3,
      count: 2, hp: 290, dmg: 98, hitSpeed: 1.1, speed: SPEED.medium, speedLabel: 'Medium',
      range: 5.5, sight: 6.0, targets: 'both', flying: false, radius: 0.42, mass: 2,
      projectile: { kind: 'ember', speed: 9 }, deployTime: 1.0, arena: 0,
      desc: 'Two sibling pyromancers who never agree on anything except setting things on fire. Hit air and ground from range.',
    },
    stonehorn: {
      id: 'stonehorn', name: 'Stonehorn', type: 'troop', role: 'Tank', rarity: 'epic', cost: 5,
      count: 1, hp: 2650, dmg: 175, hitSpeed: 1.5, speed: SPEED.slow, speedLabel: 'Slow',
      range: 0.9, sight: 7.5, targets: 'buildings', flying: false, radius: 0.8, mass: 12,
      deployTime: 1.0, arena: 0,
      desc: 'A granite-plated war beast that ignores troops and charges straight for towers. Protect it and it will flatten them.',
    },
    gearwing: {
      id: 'gearwing', name: 'Gearwing', type: 'troop', role: 'Flying', rarity: 'rare', cost: 4,
      count: 1, hp: 820, dmg: 128, hitSpeed: 1.25, speed: SPEED.fast * 0.85, speedLabel: 'Fast',
      range: 3.5, sight: 6.0, targets: 'both', flying: true, radius: 0.55, mass: 4,
      projectile: { kind: 'bolt', speed: 11 }, deployTime: 1.0, arena: 0,
      desc: 'A clockwork owl built by a bored tinkerer. Flies over the river and fires charged brass bolts at anything below.',
    },
    thornspire: {
      id: 'thornspire', name: 'Thorn Spire', type: 'building', role: 'Defense', rarity: 'rare', cost: 4,
      count: 1, hp: 1050, dmg: 112, hitSpeed: 0.9, range: 6.5, sight: 6.5, targets: 'both', flying: false,
      radius: 1.0, mass: 1000, lifetime: 35, projectile: { kind: 'thorn', speed: 13 }, deployTime: 1.0, arena: 0,
      desc: 'An enchanted bramble tower that spits iron-hard thorns. Pulls attackers away from your towers. Withers after 35 seconds.',
    },
    ironguard: {
      id: 'ironguard', name: 'Ironguard', type: 'troop', role: 'Melee', rarity: 'common', cost: 3,
      count: 1, hp: 1420, dmg: 168, hitSpeed: 1.2, speed: SPEED.medium, speedLabel: 'Medium',
      range: 0.8, sight: 5.5, targets: 'ground', flying: false, radius: 0.55, mass: 6,
      deployTime: 1.0, arena: 0,
      desc: 'A stubborn shield-bearer in a dented helmet. Soaks up hits for cheap and swings a heavy blade at anything on the ground.',
    },
    glimmerbats: {
      id: 'glimmerbats', name: 'Glimmerbats', type: 'troop', role: 'Air swarm', rarity: 'common', cost: 2,
      count: 3, hp: 90, dmg: 72, hitSpeed: 1.0, speed: SPEED.veryfast, speedLabel: 'Very fast',
      range: 0.6, sight: 5.5, targets: 'both', flying: true, radius: 0.32, mass: 1,
      deployTime: 1.0, arena: 0,
      desc: 'Three glowing cave bats that dive at anything, flying or not. Fragile, but almost nothing on the ground can swat them.',
    },
    sparkbolt: {
      id: 'sparkbolt', name: 'Spark Bolt', type: 'spell', role: 'Quick spell', rarity: 'rare', cost: 2,
      dmg: 205, towerPct: 0.3, splash: 1.9, delay: 0.25, knockback: 0, arena: 0,
      desc: 'A crack of lightning that lands almost instantly. Wipes out swarms and finishes off weakened troops.',
    },
    comet: {
      id: 'comet', name: 'Comet Strike', type: 'spell', role: 'Spell', rarity: 'legendary', cost: 4,
      dmg: 390, towerPct: 0.32, splash: 2.6, delay: 0.9, knockback: 1.2, arena: 1,
      desc: 'Calls down a blazing star. Heavy area damage and knock-back; reduced damage to towers. Unlocks in Ember Canyon.',
    },
  };

  const RARITY = {
    common: { label: 'Common', color: '#9fb3c8', glow: '#d8e6f5', cardsMul: 1, goldMul: 1 },
    rare: { label: 'Rare', color: '#f0a23a', glow: '#ffd28a', cardsMul: 0.5, goldMul: 1.5 },
    epic: { label: 'Epic', color: '#b05cf0', glow: '#e1b3ff', cardsMul: 0.2, goldMul: 2.5 },
    legendary: { label: 'Legendary', color: '#3fe0c5', glow: '#b8fff1', cardsMul: 0.1, goldMul: 4 },
  };

  const TOWERS = {
    princess: { hp: 1550, dmg: 56, hitSpeed: 0.8, range: 7.5, radius: 1.5, projectile: { kind: 'arrow', speed: 14 } },
    king: { hp: 2750, dmg: 72, hitSpeed: 1.0, range: 7.0, radius: 2.0, projectile: { kind: 'orb', speed: 10 } },
  };

  const MAX_LEVEL = 10;
  const DECK_SIZE = 8;

  function statAt(base, level) { return Math.round(base * Math.pow(1.1, Math.max(0, level - 1))); }

  const api = { CARDS, RARITY, TOWERS, SPEED, MAX_LEVEL, DECK_SIZE, statAt, ORDER: Object.keys(CARDS) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.SR = root.SR || {}; root.SR.Data = api; }
})(typeof self !== 'undefined' ? self : this);
