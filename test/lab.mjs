// PositionLab: set up a position, enter rolls, pick plays, analysis builds up (no server needed).
import { handleLab } from '../src/PositionLab.js';
let pass = 0, fail = 0;
const assert = (c, t) => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${t}`); };
const ws = {}, out = []; let id;
const act = (m, w = ws) => { const k = out.length; handleLab(w, { id, ...m }, (to, x) => out.push({ ...structuredClone(x), to })); return out[k]; };
const until = async f => { for (let i = 0; i < 1200 && !out.some(f); i++) await new Promise(r => setTimeout(r, 50)); return out.find(f); };
const zones = r => r.marbles.map(ms => ms.map(m => m.zone[0]).join(''));
assert(act({ action: 'labRoll', dice: [1, 2] }).event === 'labGone', 'no game yet');
assert(act({ action: 'labStart', players: 9 }).event === 'labError', '9 players refused');
assert(act({ action: 'labStart', players: 2, colors: ['white', 'white'] }).event === 'labError', 'same colour twice refused');
let r = act({ action: 'labStart', players: 2, names: ['Ann', 'Bob'], colors: ['orange', 'white'] }); id = r.id;
assert(r.event === 'labState' && r.players[0].color === 'orange' && zones(r).join() === 'bbbb,bbbb', 'starts with everyone in base, colours as chosen');
r = act({ action: 'labSet', pos: ['30 12 h4 base', '40 base base base'], turn: 0 });
assert(zones(r)[0] === 'tthb', 'position set');
for (const [pos, why] of [[['30 30', ''], 'two on one square'], [['99', ''], 'no such square'], [['h2 h2', ''], 'one home slot twice'], [['hub', 'hub'], 'two in the hub'], [['h1 h2 h3 h4', ''], 'already won'], [['1'], 'a player missing']])
  assert(act({ action: 'labSet', pos }).event === 'labError', `refused: ${why}`);
assert(act({ action: 'labRoll', dice: [7, 1] }).event === 'labError', 'bad dice refused');
r = act({ action: 'labRoll', dice: [2, 3] });
assert(r.dice.join() === '3,2' && r.plays.length > 1 && r.plays.filter(p => p.robot).length === 1, `plays listed (${r.plays.length}), the coach's marked`);
assert((await until(x => x.plays?.some(p => p.n > 0)))?.plays[0].n > 0, 'the best plays get played out before one is chosen');
r = act({ action: 'labPlay', key: r.plays.at(-1).key });
assert(r.turn === 1 && r.count === 1 && r.roll.analysis.options.some(o => o.played), 'played: next player, decision analysed at once');
assert(act({ action: 'labPlay', key: 'x' }).count === 1, 'a second click changes nothing');
assert(await until(x => x.event === 'labAnalysis' && x.analysis?.level === 1), 'then played out');
assert(await until(x => x.event === 'labAnalysis' && x.luck != null), 'luck worked out');
r = act({ action: 'labRoll', dice: [6, 2] }); r = act({ action: 'labPlay', key: r.plays[0].key });
assert(r.turn === 1 && r.turnNo === 2, 'a 6 keeps the turn');
r = act({ action: 'labUndo' });
assert(r.count === 1 && r.turn === 1 && r.dice === null, 'undo takes the play back');
r = act({ action: 'labRoll', dice: [3, 2] }); assert(act({ action: 'labUnroll' }).plays === null, 'wrong dice can be taken back');
const ws2 = {}; r = act({ action: 'labResume' }, ws2);
assert(r.to === ws2 && r.rolls.length === 1, 'picked up again on a new connection');
act({ action: 'labSet', pos: ['h4 h3 h2 1', '40'], turn: 0 });
r = act({ action: 'labRoll', dice: [3, 1] }); r = act({ action: 'labPlay', key: r.plays[0].key });
assert(r.winner === 0, 'the last marble home wins');
assert(act({ action: 'labRoll', dice: [3, 1] }).event === 'labError', 'no roll after the win');
// A whole six-player game through it, every play legal and every state consistent.
id = act({ action: 'labStart', players: 6 }).id;
let n = 0; const roll = () => 1 + Math.floor(Math.random() * 6);
for (r = act({ action: 'labResume' }); r.winner == null && n < 590; n++) { r = act({ action: 'labRoll', dice: [roll(), roll()] }); if (r.event !== 'labState') break; r = act({ action: 'labPlay', key: (r.plays.find(p => p.robot) ?? r.plays[0]).key }); }
assert(r.winner != null && r.count === n, `a six-player game plays through to a win (${n} rolls)`);
console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`); process.exit(fail ? 1 : 0);
