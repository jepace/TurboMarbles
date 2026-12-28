// PositionLab.js — "Analyze a live game": follow a game played elsewhere (at a table).
// Set up the board, enter each roll, see the best plays, pick the play that was made.
// Every decision is analysed (instant estimate at once, then played out in a worker) and
// they build up into a report the page shows in the analysis panel.
//
// Labs live in memory by a random id the page keeps, so a phone that sleeps or a page
// reload picks the game up again (12 hours; a server restart loses it). Positions are given
// in each player's own square numbers ("base", "hub", "h1".."h4", "1".."84"). The rules stay
// here: the page only offers plays from allPlays.
import { randomBytes } from 'crypto';
import { Worker } from 'worker_threads';
import { createGame, ARM_MAP, PLAYER_CONFIG, earnsExtraRoll, nextTurn, ALL_STARS } from './GameEngine.js';
import { parseLocName } from '../public/js/constants.js';
import { allPlays, robotPlay, describeRoll, evaluateDecision, notation } from './Analysis.js';
import { evaluate1 } from './Evaluator.js';

const MAX_ROLLS = 600, MAX_LABS = 200, TTL = 12 * 3600_000;
const CHECKED = { screen: 16, deep: 150, keep: 3, maxDeep: 300 };
const MAX_RUNNING = 2;           // play-outs in progress, all labs
const labs = new Map();          // id → lab

const snap = g => structuredClone({ players: g.players, turnIndex: g.turnIndex, phase: g.phase, dice: g.dice, diceUsed: g.diceUsed, winner: g.winner });
const COLORS = PLAYER_CONFIG.map(c => c.color);
// By colour, not identity: positions are cloned.
const armOf = (g, pi) => COLORS.indexOf(g.players[pi].config.color);
const marblesOf = g => g.players.map(p => p.marbles);
const clearDice = g => Object.assign(g, { dice: null, diceUsed: [false, false], phase: 'IN_TURN' });

function placeMarbles(game, pos) {
  if (!Array.isArray(pos) || pos.length !== game.players.length) return 'One line of four places per player.';
  for (let pi = 0; pi < pos.length; pi++) {
    const arm = armOf(game, pi), toks = String(pos[pi] ?? '').trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
    while (toks.length < 4) toks.push('base');
    if (toks.length > 4) return `${game.players[pi].name}: four marbles, not ${toks.length}.`;
    for (let m = 0; m < 4; m++) {
      const loc = parseLocName(toks[m], arm);
      if (!loc) return `${game.players[pi].name}: "${toks[m]}" isn't a place (base, hub, h1–h4, 1–84).`;
      Object.assign(game.players[pi].marbles[m], { zone: loc.zone, space: loc.space ?? null, slot: loc.slot ?? null, starEligible: loc.zone === 'track' && ALL_STARS.has(loc.space) });
    }
  }
  // Two marbles on one square (or two in the hub, or one home slot twice) can't happen.
  const seen = new Set();
  for (const p of game.players) for (const m of p.marbles) {
    const k = m.zone === 'track' ? 't' + m.space : m.zone === 'center' ? 'hub' : m.zone === 'home' ? `h${p.index}:${m.slot}` : null;
    if (!k) continue;
    if (seen.has(k)) return m.zone === 'center' ? 'Only one marble fits in the hub.' : 'Two marbles on one place.';
    seen.add(k);
  }
  for (const p of game.players) if (p.marbles.every(m => m.zone === 'home')) return `${p.name} has already won.`;
  return null;
}

// Where the game stands. The decisions go along only when the page needs them all.
function view(lab, full = false) {
  const g = lab.game;
  return {
    event: 'labState', id: lab.id, players: lab.players,
    turn: g.turnIndex, turnNo: lab.turnNo, winner: g.winner, dice: g.dice, marbles: marblesOf(g),
    plays: lab.plays?.map(({ key, moves, steps, eq, n, robot, changed }) => ({ key, moves, steps, eq, n, robot, changed })) ?? null,
    count: lab.rolls.length, ...(full ? { rolls: lab.rolls.map(r => r.view) } : {}),
  };
}

export const LAB_ACTIONS = new Set(['labStart', 'labResume', 'labSet', 'labRoll', 'labUnroll', 'labPlay', 'labUndo', 'labEnd']);

export function handleLab(ws, msg, send) {
  const err = message => send(ws, { event: 'labError', message });
  if (msg.action === 'labStart') {
    const n = Number(msg.players);
    if (!Number.isInteger(n) || n < 2 || n > 6) return err('2 to 6 players.');
    const arms = ARM_MAP[n];
    const colors = arms.map((a, i) => (COLORS.includes(msg.colors?.[i]) ? msg.colors[i] : COLORS[a]));
    if (new Set(colors).size !== n) return err('Give every player a different colour.');
    const names = colors.map((c, i) => String(msg.names?.[i] ?? '').replace(/[\p{C}]/gu, '').trim().slice(0, 20) || c[0].toUpperCase() + c.slice(1));
    const turn = Number(msg.turn);
    const game = createGame(names.map((name, i) => ({ id: 'lab' + i, name, color: colors[i] })), arms, turn >= 0 && turn < n ? Math.floor(turn) : 0);
    const now = Date.now();
    for (const [id, l] of labs) if (now - l.at > TTL) labs.delete(id);
    while (labs.size >= MAX_LABS) labs.delete([...labs].sort((a, b) => a[1].at - b[1].at)[0][0]);
    const lab = { id: randomBytes(12).toString('hex'), at: now, ws, send, game, turnNo: 1, rolls: [], plays: null,
      players: names.map((name, i) => ({ name, color: colors[i], arm: arms[i], isRobot: false })) };
    labs.set(lab.id, lab);
    return send(ws, view(lab, true));
  }
  const lab = labs.get(msg.id);
  if (!lab) return send(ws, { event: 'labGone' });
  lab.at = Date.now(); lab.ws = ws; lab.send = send;
  // The roll's play-outs are only worth finishing while its plays are on the table.
  if (msg.action !== 'labResume') setImmediate(() => { if (lab.job && (labs.get(lab.id) !== lab || !lab.job.wanted())) { lab.job.worker.terminate(); lab.job = null; } });

  switch (msg.action) {
    case 'labResume': return send(ws, view(lab, true));
    case 'labEnd': labs.delete(lab.id); return;
    case 'labSet': {   // set or fix the position and whose turn it is
      const g = structuredClone(lab.game);
      if (msg.pos) { const bad = placeMarbles(g, msg.pos); if (bad) return err(bad); g.winner = null; }
      if (Number.isInteger(msg.turn) && msg.turn >= 0 && msg.turn < g.players.length) g.turnIndex = msg.turn;
      lab.game = clearDice(g); lab.plays = null;
      return send(ws, view(lab));
    }
    case 'labRoll': {
      const d = (Array.isArray(msg.dice) ? msg.dice : []).map(Number);
      if (d.length !== 2 || !d.every(x => Number.isInteger(x) && x >= 1 && x <= 6)) return err('Two dice, 1 to 6.');
      const g = lab.game;
      if (g.winner != null) return err('The game is over.');
      d.sort((a, b) => b - a);
      Object.assign(g, { dice: d, diceUsed: [false, false], phase: 'AWAITING_MOVE' });
      const before = lab.before = snap(g), pi = g.turnIndex, next = earnsExtraRoll(d) ? pi : (pi + 1) % g.players.length;
      const robot = robotPlay(before, pi).key;
      lab.plays = allPlays(before, pi).map(p => ({ key: p.key, game: p.game, moves: notation(p.moves, armOf(before, pi)), steps: p.moves,
        eq: Math.round((p.game.winner === pi ? 1 : 2 * (evaluate1(p.game, next)?.[pi] ?? 0) - 1) * 1000) / 1000, n: 0, robot: p.key === robot,
        // Only the marbles that moved: a roll can have a hundred plays.
        changed: p.game.players.flatMap((q, qi) => q.marbles.flatMap((m, mi) => {
          const o = before.players[qi].marbles[mi];
          return o.zone === m.zone && o.space === m.space && o.slot === m.slot ? [] : [[qi, mi, m]];
        })) })).sort((a, b) => b.eq - a.eq);
      send(ws, view(lab));
      // Play the best few out while the players think.
      const plays = lab.plays;
      if (plays.length > 1) playOut({ lab, live: true, wanted: () => lab.plays === plays, data: { decisions: [{ idx: 0, before, after: plays[0].game, pi }] },
        onItem: item => {
          for (const o of item.options) { const p = plays.find(x => x.moves === o.moves); if (p) { p.eq = o.eq; p.n = o.n; } }
          plays.sort((a, b) => (b.n > 0) - (a.n > 0) || b.eq - a.eq);
          lab.send(lab.ws, view(lab));
        } });
      return;
    }
    case 'labUnroll': clearDice(lab.game); lab.plays = null; return send(ws, view(lab));   // wrong dice entered
    case 'labPlay': {   // the play that was made
      const p = lab.plays?.find(x => x.key === msg.key);
      if (!p) return send(ws, view(lab));      // a double click, or an old list
      if (lab.rolls.length >= MAX_ROLLS) return err('That is a very long game: start a new one.');
      const { before } = lab, pi = before.turnIndex, after = snap(p.game), idx = lab.rolls.length;
      const info = describeRoll(before, after, pi);
      const rec = { before, turnNo: lab.turnNo, view: { turn: lab.turnNo, pi, dice: before.dice.slice(), forced: info.forced, played: info.played ?? p.moves,
        options: info.options, steps: p.steps, marbles: marblesOf(before), after: marblesOf(after), analysis: null } };
      if (!info.forced) rec.view.analysis = { ...evaluateDecision({ before, after, pi }, { keep: 3 }), level: 0 };
      lab.rolls.push(rec);
      // The same player again after a 6, else the next one.
      const g = structuredClone(p.game);
      if (g.winner == null) { if (earnsExtraRoll(before.dice)) clearDice(g); else { nextTurn(g); lab.turnNo++; } }
      lab.game = g; lab.plays = null;
      send(ws, { ...view(lab), idx, roll: rec.view });
      playOut({ lab, wanted: () => lab.rolls[idx] === rec, data: { decisions: info.forced ? [] : [{ idx, before, after, pi }], luck: [{ idx, before, pi }] },
        onItem: item => { rec.view.analysis = item; lab.send(lab.ws, { event: 'labAnalysis', id: lab.id, idx, analysis: item }); },
        onLuck: luck => { rec.view.luck = luck; lab.send(lab.ws, { event: 'labAnalysis', id: lab.id, idx, luck }); } });
      return;
    }
    case 'labUndo': {
      const r = lab.rolls.pop();
      if (!r) return err('Nothing to undo.');
      lab.game = clearDice(structuredClone(r.before));
      lab.turnNo = r.turnNo; lab.plays = null;
      return send(ws, view(lab));
    }
  }
}

// Play decisions out (the "checked" level) off the main thread, MAX_RUNNING at a time
// over all labs; work nobody waits for any more is dropped.
let running = 0;
const queue = [];
function playOut(job) { queue.push(job); pump(); }
function pump() {
  while (running < MAX_RUNNING && queue.length) {
    const { lab, live, wanted, data, onItem, onLuck } = queue.shift();
    const ok = () => labs.get(lab.id) === lab && wanted();
    if (!ok()) continue;
    running++;
    const w = new Worker(new URL('./analysisWorker.js', import.meta.url), { workerData: { ...data, options: { ...CHECKED, level: 1, ...(live ? { screenBy: 'eval' } : {}) } } });
    if (live) lab.job = { worker: w, wanted };
    w.on('message', m => {
      if (!ok()) { w.terminate(); return; }
      if (m.type === 'item') onItem?.(m.item); else if (m.type === 'luck') onLuck?.(m.luck);
    });
    w.on('error', e => console.error('[lab] worker', e));
    w.on('exit', () => { running--; pump(); });
  }
}
