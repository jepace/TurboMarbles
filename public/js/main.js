// main.js — UI controller, screen management, game event handling

import { connect, on, send, setReconnectInfo, onOpen } from './socket.js';
import { init as initBoard, drawBoard, resize as resizeBoard,
         hitTestMarble, highlightSpaces, highlightMarbleAt, getSpacePosition,
         setMarbleOverride, clearMarbleOverride,
         setAnimatingMarble, clearAnimatingMarble,
         getBasePosition, clearAllMarbleOverrides, spaceAt, drawMoveArrows, setViewArm, setSquareLabels, setColorShift, setBoardLook, setSeatLabels, setLite, setArmColors, THEMES, FINISHES, DEFAULT_PALETTE } from './board.js';
import { ARM_MAP, ARM_COLORS, PLAYER_CONFIG, spaceName, pipCount, countdown, squareNumber, armOf, locName, ALL_STARS } from './constants.js';
import { playBonk, playClick, playHomeChime, setMuted, setSfxVolume } from './sounds.js';
import { createCommentator } from './commentary.js';
import { TEAMS, LEAGUE_NAME, captainOf, marbleFullName } from './league.js';
import { setMusic, setMusicMuted, setMusicVolume, musicUpdate, musicRoll, musicHit, musicDuck, musicHome, musicWin, musicReset, songName, musicOn, musicMove, musicStuck, musicCube, setMusicActive, musicRecordStart, musicRecordStop } from './music.js';

// ---- State ----
let myPlayerIndex = null;
let watching = false;
let watchRoomId = null;     // the game being watched (for reconnecting)      // watch mode: robots play every seat; this viewer only watches
let myName = null;
let roomId = null;
let gameState = null;
let selectedMarble = null;      // { playerIndex, marbleId } currently selected
let legalMovesCache = null;     // { 0: [...], 1: [...] } from server after roll
let legalCombos = {};           // { marbleId: [{ toZone, toSpace, toSlot, first, second }] }: both dice on one marble
let selectedComboMoves = [];    // the selected marble's two-dice destinations (not reachable with one die)
let pendingSecond = null;       // second move of a two-dice destination the player clicked
let selectedMarbleMoves = [];   // filtered moves for selectedMarble (for highlighting)
let selectedDie = null;         // 0 or 1 — player-locked die; null means auto
let commitPending = false;      // true when readyToCommit received, waiting for Commit click

// ---- Per-turn move log accumulation (for backgammon notation) ----
let turnNumber    = 0;    // increments each turnChanged; set to 1 on gameStarted
let turnLogMoves  = [];   // [{ marbleId, path: [str,...], bumped }] for current turn
const turnHitColors = new Map();   // '42*' → the colour of the marble hit there (this turn)
let turnLogDice   = null; // [die0, die1] rolled this turn
let turnLogPlayer = null; // playerIndex for current turn
let pendingFeedback = null; // { text, cls } — robot comparison for my roll, logged with it

// ---- Player options (remembered in this browser) ----
// Move feedback: after committing a roll, show how the robot would have played it.
// Post-game analysis: offer the "Analyze Game" button when a game ends.
const settings = { feedback: true, analysis: true, numbers: true, sfx: false, music: true, musicVol: 0.7, sfxVol: 0.8, commentary: null };   // commentary null = on (the default)
try {
  const saved = JSON.parse(localStorage.getItem('tm.settings') ?? '{}');
  if (typeof saved.feedback === 'boolean') settings.feedback = saved.feedback;
  if (typeof saved.analysis === 'boolean') settings.analysis = saved.analysis;
  if (typeof saved.numbers === 'boolean') settings.numbers = saved.numbers;
  if (typeof saved.myColor === 'string') settings.myColor = saved.myColor;
  if (typeof saved.music === 'boolean') settings.music = saved.music;
  if (typeof saved.sfx === 'boolean') settings.sfx = saved.sfx;
  if (typeof saved.commentary === 'boolean') settings.commentary = saved.commentary;
  else if (typeof saved.muted === 'boolean') settings.sfx = !saved.muted;   // the old Mute option
  for (const k of ['musicVol', 'sfxVol']) if (typeof saved[k] === 'number') settings[k] = saved[k];
  if (typeof saved.boardTrack === 'string') settings.boardTrack = saved.boardTrack;
  if (typeof saved.boardMarbles === 'string') settings.boardMarbles = saved.boardMarbles;
  for (const k of ['boardTheme', 'boardFinish', 'palette', 'appTheme']) if (typeof saved[k] === 'string') settings[k] = saved[k];
} catch { /* storage unavailable: use defaults */ }
function saveSettings() {
  if (KIOSK) return;   // the stream page's options are per URL, not saved
  try { localStorage.setItem('tm.settings', JSON.stringify(settings)); } catch { /* ignore */ }
}
// Bumps seen since the last marbleMoved. The server emits marbleBumped right
// before the attacker's marbleMoved, so we stash them here and the very next
// marbleMoved enqueues their fly-home tweens (after the attacker's). Purely an
// event-correlation handoff — never held across animations.
let bumpHandoff   = []; // [{ ownerIndex, marbleId, fromPos }]
let lastAnimEnd   = null; // { playerIndex, marbleId } — last marble whose tween just finished

// Maps color name (from gameState / lobbyState) to hex — ARM_MAP means player 1 in
// a 2-player game uses 'white' not 'orange', so we can't index COLORS by player index.
const COLOR_MAP = {
  yellow: '#f5d000', orange: '#ff7800', pink: '#e8208c',
  white:  '#e0e0e0', green:  '#44bb44', blue: '#2288f0',
};
// The viewer's palette (Board page): one colour per arm, in PLAYER_CONFIG order.
// COLOR_MAP follows it, so dots, labels and names everywhere match the board.
const paletteOf = str => { const a = String(str ?? '').split(','); return a.length === 6 && a.every(h => /^#[0-9a-f]{6}$/i.test(h)) ? a : null; };
function applyPaletteMap() {
  const pal = paletteOf(settings.palette) ?? DEFAULT_PALETTE;
  PLAYER_CONFIG.forEach((c, i) => { COLOR_MAP[c.color] = pal[i]; });
}

// ARM_MAP and ARM_COLORS imported from ./constants.js

let selectedHostColor = 'blue';

// ---- My colour: the board's colours turn round the ring (order kept) so my
// arm shows in my favourite colour. Display only, for me alone; chosen on the
// start screen or the settings page, applied when a game starts.
// Players' colours aren't tied to their seats: each player has a colour (in the
// league: their team) and an arm (seat). dc() is the colour a player's colour is
// shown in: the same, except "my colour" swaps mine with my favourite (and whoever
// had it gets mine). The board paints each seat in its player's shown colour.
let colorSwap = {};
const armOfColor = c => PLAYER_CONFIG.findIndex(x => x.color === c);
function dc(c) { return colorSwap[c] ?? c; }
// A player's seat: their arm (stored games from before seats were free: their colour's arm).
function armOfP(p) { return Number.isInteger(p?.arm) ? p.arm : armOfColor(p?.color); }
function paintSeats(players) {
  const byArm = {};
  for (const p of players ?? []) { const a = armOfP(p), c = armOfColor(dc(p.color)); if (a >= 0 && c >= 0) byArm[a] = c; }
  setArmColors(byArm);
}
function applyColorSwap() {
  const fav = labOn ? null : settings.myColor, mine = gameState?.players?.[myPlayerIndex]?.color;
  colorSwap = fav && mine && fav !== mine ? { [mine]: fav, [fav]: mine } : {};
  paintSeats(gameState?.players);
}

// ---- Screen management ----
function show(id) {
  const prev = document.querySelector('.screen.active')?.id;
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById(id);
  el.classList.add('active');
  setMusicActive(id === 'screen-game');
  if (id === 'screen-home') setTimeout(() => loadLiveGames(), 0);
  // Pages outside a game get the side navigation.
  document.body.classList.toggle('with-nav', el.classList.contains('page'));
  for (const b of document.querySelectorAll('#side-nav .nav-item')) b.classList.toggle('on', b.dataset.go === id);
  // The Board page borrows the board renderer for its preview: give it back.
  if ((prev === 'screen-board' && id !== 'screen-board') || (prev === 'screen-profile' && boardBorrowed)) { initBoard($('board-canvas')); paintSeats(gameState?.players); boardBorrowed = false; }
  if (id === 'screen-landing') focusName();
}

// Put the cursor in the name box (selected, so typing replaces a remembered
// name and Enter keeps it). Browsers don't reliably honour autofocus on reload.
function focusName() {
  const el = $('landing-name');
  if (!el) return;
  requestAnimationFrame(() => { el.focus(); el.select(); });
}
window.addEventListener('pageshow', () => { if ($('screen-landing').classList.contains('active')) focusName(); });

// ---- DOM refs ----
const $ = id => document.getElementById(id);

// ---- Landing ----
// Login → home (the lobby to everything).
function goHome() {
  if (pendingJoin) { const code = pendingJoin; pendingJoin = null; myName = me?.name ?? myName; connect(); send({ action: 'joinRoom', code, name: myName }); return; }
  $('play-title').textContent = `Ready to race, ${me?.name ?? myName}?`;
  $('home-hello').textContent = me ? '' : 'Playing as a guest · create an account to keep your stats';
  renderNavMe();
  for (const b of document.querySelectorAll('#side-nav .acct')) b.style.display = me ? '' : 'none';
  show('screen-home');
  if (me) send({ action: 'friends' });
}
// ---- Side navigation ----
function renderNavMe() {
  $('nav-me').replaceChildren(el('div', { class: 'nav-name' }, me?.name ?? myName ?? ''),
    el('div', { class: 'muted' }, me ? (myRating ? `Rating ${myRating.rating}` : '') : 'guest'));
}
let myRating = null;
// ---- Admin ----
let isAdminUser = false, adminTab = 'reports';
function setAdminUser(on) { isAdminUser = on; for (const b of document.querySelectorAll('#side-nav .admin-only')) b.style.display = on ? '' : 'none'; }
const fmtTime = t => (t ? new Date(t).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '—');
function adminLoad() { send({ action: adminTab === 'reports' ? 'adminReports' : adminTab === 'players' ? 'adminSearch' : adminTab === 'stream' ? 'adminSettings' : 'adminStatus', q: $('admin-q')?.value ?? '' }); }
on('adminLocked', () => { $('admin-lock').style.display = 'flex'; $('admin-body').style.display = 'none'; setTimeout(() => $('admin-pass').focus(), 0); });
on('adminUnlocked', () => { $('admin-lock').style.display = 'none'; $('admin-body').style.display = ''; $('admin-pass').value = ''; adminLoad(); });
$('admin-lock').addEventListener('submit', e => { e.preventDefault(); send({ action: 'adminUnlock', password: $('admin-pass').value }); });
for (const b of document.querySelectorAll('#admin-tabs .chip')) b.addEventListener('click', () => {
  adminTab = b.dataset.t; for (const x of document.querySelectorAll('#admin-tabs .chip')) x.classList.toggle('on', x === b);
  $('admin-content').replaceChildren(); adminLoad();
});
on('adminDone', ({ what }) => { toastAnywhere(`✓ ${what}`); adminLoad(); });
function playerActions(p) {
  return [
    p.bannedAt ? smallBtn('Unban', () => send({ action: 'adminUnban', id: p.id }))
      : smallBtn('Ban', () => { const reason = prompt(`Ban ${p.name}? Reason (shown to them):`); if (reason != null) send({ action: 'adminBan', id: p.id, reason }); }, 'secondary danger'),
    smallBtn('Rename', () => { const n = prompt(`New name for ${p.name}:`, p.name); if (n && n.trim() !== p.name) send({ action: 'adminRename', id: p.id, name: n.trim() }); }),
    smallBtn('Reset rating', () => { if (confirm(`Reset ${p.name}'s rating to 1400?`)) send({ action: 'adminResetRating', id: p.id }); }),
    smallBtn('Delete', () => { const c = prompt(`Delete ${p.name} for good? Type the name to confirm:`); if (c) send({ action: 'adminDelete', id: p.id, confirm: c }); }, 'secondary danger'),
  ];
}
on('adminReports', ({ reports }) => {
  $('badge-admin').textContent = reports.length || '';
  $('admin-content').replaceChildren(...(reports.length ? reports.map(r => el('div', { class: 'friend-row admin-row' },
    el('div', { class: 'fname' }, el('b', {}, r.targetName ?? '(deleted)'), r.targetBanned ? el('span', { class: 'muted' }, ' · banned') : '',
      el('div', { class: 'muted' }, `${r.context || 'report'} · by ${r.reporter ?? '(deleted)'} · ${fmtTime(r.createdAt)}`),
      r.body ? el('div', {}, `“${r.body}”`) : ''),
    ...(r.target ? playerActions({ id: r.target, name: r.targetName, bannedAt: r.targetBanned }).slice(0, 2) : []),
    smallBtn('Resolve', () => { const note = prompt('Note (optional):') ?? ''; send({ action: 'adminResolve', reportId: r.id, note }); }, 'btn-go')))
    : [el('p', { class: 'muted' }, 'No open reports.')]));
});
on('adminPlayers', ({ players }) => {
  const q = $('admin-q')?.value ?? '';
  const search = el('form', { class: 'form-row' }, el('input', { id: 'admin-q', type: 'text', placeholder: 'Name', value: q }), el('button', { type: 'submit' }, 'Search'));
  search.addEventListener('submit', e => { e.preventDefault(); adminLoad(); });
  $('admin-content').replaceChildren(search, ...players.map(p => el('div', { class: 'friend-row admin-row' },
    el('div', { class: 'fname' }, el('b', {}, p.name), p.admin ? ' 🛡' : '', p.bannedAt ? el('span', { class: 'sev-blunder' }, ` · banned${p.banReason ? `: ${p.banReason}` : ''}`) : '',
      el('div', { class: 'muted' }, `rating ${p.rating} · ${p.games} games · ${p.reports} report${p.reports === 1 ? '' : 's'} · joined ${fmtTime(p.createdAt)} · seen ${fmtTime(p.lastSeen)}${p.email ? ' · ' + p.email : ''}`)),
    ...(p.admin ? [] : playerActions(p)))));
  const inp = $('admin-q'); if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
});
on('adminStatus', ({ counts, recent, online: on_, server }) => {
  const kv = (k, v) => el('div', { class: 'stat' }, el('div', { class: 'v' }, String(v)), el('div', { class: 'k' }, k));
  $('badge-admin').textContent = counts.openReports || '';
  $('admin-content').replaceChildren(
    el('div', { class: 'stat-grid' }, kv('online accounts', on_), kv('games in progress', server?.playing ?? '—'), kv('people in games', server?.peopleInGames ?? '—'),
      kv('waiting rooms', server?.lobbies ?? '—'), kv('players', counts.players), kv('games stored', counts.games), kv('games today', counts.gamesToday),
      kv('not analysed', counts.unanalysed), kv('analysis running / queued', `${server?.analyses ?? 0}+${server?.checks ?? 0} / ${server?.analysisQueue ?? 0}+${server?.checkQueue ?? 0}`),
      kv('open reports', counts.openReports), kv('banned', counts.banned), kv('up · memory', `${server?.uptimeMin ?? '?'} min · ${server?.memoryMB ?? '?'} MB`)),
    el('h3', {}, 'Games now'),
    ...(server?.games?.length ? server.games.map(g => el('div', { class: 'muted' }, `${g.code} · ${g.state}${g.match ? ' · match ' + g.match : ''} · ${g.players.join(', ')}`)) : [el('p', { class: 'muted' }, 'None.')]),
    el('h3', {}, 'Recent games (who played)'),
    ...(recent?.length ? recent.map(g => el('div', { class: 'muted' }, `${fmtTime(g.at)} · ${g.seats.map(x => `${x.won ? '🏆 ' : ''}${x.name}${x.robot ? ' (robot)' : x.guest ? ' (guest)' : ''}`).join(', ')}`)) : [el('p', { class: 'muted' }, 'None.')]),
    el('h3', {}, 'Recent errors'),
    ...(server?.errors?.length ? server.errors.slice().reverse().map(e => el('pre', { class: 'admin-err' }, `${fmtTime(e.at)}  ${e.text}`)) : [el('p', { class: 'muted' }, 'None.')]));
});
// Banned while signed in: signed out at once.
on('banned', ({ reason }) => { saveKey(null); me = null; setAdminUser(false); updateLanding(); show('screen-landing'); loginMsg(`This account is banned${reason ? `: ${reason}` : '.'}`); });
on('reported', () => toastAnywhere('Thanks — the report has been sent.'));
function reportPlayer(target, context) {
  const body = prompt('What happened? (optional)');
  if (body == null) return;
  send({ action: 'report', ...target, context, body });
}
function navigate(id) {
  if (id === 'screen-admin') { show(id); send({ action: 'adminStatus' }); return; }
  // Leaving a waiting room through the menu leaves the room.
  if ($('screen-lobby').classList.contains('active') && id !== 'screen-lobby') { send({ action: 'quit' }); setReconnectInfo(null); }
  if (id === 'lab') { openLab(); return; }
  if (id === 'screen-profile' || id === 'screen-settings') { openProfile(id, 'screen-home'); return; }
  if (id === 'screen-board') { show(id); renderBoardPage(); return; }
  if (id === 'screen-leaderboard') send({ action: 'leaderboard' });
  if (id === 'screen-league') loadLeague();
  if (id === 'screen-friends') send({ action: 'friends' });
  show(id);
  if (id === 'screen-friends') renderMessages();
}
for (const b of document.querySelectorAll('#side-nav [data-go]')) b.addEventListener('click', () => navigate(b.dataset.go));

// ---- Quick match ----
// The Play page's choices: chips that set the (hidden) form values.
const MARBLE_HEX = ['#2288f0', '#e8208c', '#ff7800', '#f5d000', '#44bb44', '#e0e0e0'];
function renderPlayPicks() {
  const n = Number($('qm-players').value), m = Number($('qm-match').value);
  $('pick-players').replaceChildren(...[2, 3, 4, 5, 6].map(k => {
    const b = el('button', { class: 'chip' + (k === n ? ' on' : '') }, el('span', { class: 'mini-marbles' },
      ...MARBLE_HEX.slice(0, k).map(c => el('i', { style: `background:${c}` }))), String(k));
    b.addEventListener('click', () => { $('qm-players').value = String(k); updateQmOptions(); });
    return b;
  }));
  $('pick-length').replaceChildren(...[[0, 'One game'], [3, 'Match to 3'], [5, 'to 5'], [7, 'to 7'], [9, 'to 9']].map(([v, t]) => {
    const b = el('button', { class: 'chip' + (v === m ? ' on' : '') }, t);
    b.addEventListener('click', () => { $('qm-match').value = String(v); updateQmOptions(); });
    return b;
  }));
  $('pick-length-row').style.display = n === 2 ? '' : 'none';
  $('pick-cube-row').style.display = n === 2 && !m ? '' : 'none';
  $('pick-cube').classList.toggle('on', $('qm-cube').checked);
}
$('pick-cube').addEventListener('click', () => { $('qm-cube').checked = !$('qm-cube').checked; renderPlayPicks(); });
function updateQmOptions() {
  renderPlayPicks();
  const two = $('qm-players').value === '2';
  $('qm-match-row').style.display = two ? '' : 'none';
  const m = Number($('qm-match').value);
  $('qm-cube-row').style.display = two && !m ? '' : 'none';
}
$('qm-players').addEventListener('change', updateQmOptions);
$('qm-match').addEventListener('change', updateQmOptions);
$('qm-cube').addEventListener('change', updateQmOptions);
updateQmOptions();
$('btn-quick').addEventListener('click', () => {
  const n = Number($('qm-players').value), m = n === 2 ? Number($('qm-match').value) : 0;
  connect();
  send({ action: 'quickMatch', name: me?.name ?? myName, players: n, matchTo: m, cube: n === 2 && (m ? m >= 2 : $('qm-cube').checked) });
  $('qm-status').textContent = 'Looking for players…';
  $('btn-quick').disabled = true; $('btn-quick-cancel').style.display = '';
});
$('btn-quick-cancel').addEventListener('click', () => send({ action: 'quickMatchCancel' }));
function resetQuick() { $('qm-status').textContent = ''; $('btn-quick').disabled = false; $('btn-quick-cancel').style.display = 'none'; }
on('quickMatchWaiting', ({ waiting, need }) => { $('qm-status').textContent = `Waiting for players… ${waiting} of ${need}`; });
on('quickMatchCancelled', resetQuick);
on('quickMatchFound', resetQuick);

// Played better too: the rating exchange counted twice.
on('ratingBonus', ({ winSeat, loseSeat, ratings }) => {
  log(`📈 Analysis: ${playerName(winSeat)} also outplayed ${playerName(loseSeat)} — rating exchange ×2`);
  const mine = ratings?.[myPlayerIndex];
  if (mine?.rating) { myRating = { ...(myRating ?? {}), rating: mine.rating }; renderNavMe();
    log(`Your rating: ${mine.rating} (${mine.change >= 0 ? '+' : ''}${mine.change} more)`); }
});
// ---- Leaderboard ----
on('leaderboard', ({ players, me: mine }) => {
  if (mine) { myRating = mine; renderNavMe(); }
  $('lb-me').textContent = mine ? `Your rating: ${mine.rating} (${mine.games} rated game${mine.games === 1 ? '' : 's'})` : '';
  $('lb-table').replaceChildren(el('tr', {}, el('th', {}, '#'), el('th', {}, 'Player'), el('th', {}, 'Rating'), el('th', {}, 'Games')),
    ...players.map(p => el('tr', { class: me && p.id === me.id ? 'me' : '' }, el('td', {}, String(p.rank)), el('td', {}, p.name), el('td', {}, String(p.rating)), el('td', {}, String(p.games)))));
  if (!players.length) $('lb-table').append(el('tr', {}, el('td', { colSpan: 4, class: 'muted' }, 'No rated games yet.')));
});

// ---- Friends ----
let friendsData = { friends: [], incoming: [], outgoing: [], blocked: [] };
const dot = on_ => el('span', { class: 'online-dot' + (on_ ? ' on' : ''), title: on_ ? 'online' : 'offline' });
function smallBtn(label, fn, cls = 'secondary') { const b = el('button', { class: cls + ' small' }, label); b.addEventListener('click', fn); return b; }
on('friends', data => {
  friendsData = data;
  const unread = data.friends.reduce((n, f) => n + (f.unread || 0), 0);
  $('badge-friends').textContent = (data.incoming.length + unread) || '';
  renderFriends(); renderMessages(); renderLobbyInvite();
});
on('presence', ({ id, online }) => {
  const f = friendsData.friends.find(x => x.id === id);
  if (f) { f.online = online; renderFriends(); renderMessages(); renderLobbyInvite(); }
});
function renderFriends() {
  const d = friendsData, box = $('friends-box');
  const sec = (title, rows) => rows.length ? [el('h3', {}, title), ...rows] : [];
  box.replaceChildren(
    ...sec('Requests', d.incoming.map(f => el('div', { class: 'friend-row' }, el('span', { class: 'fname' }, f.name),
      smallBtn('Accept', () => send({ action: 'friendRespond', id: f.id, accept: true }), 'btn-go'),
      smallBtn('Decline', () => send({ action: 'friendRespond', id: f.id, accept: false }))))),
    ...sec('Sent requests', d.outgoing.map(f => el('div', { class: 'friend-row' }, el('span', { class: 'fname' }, f.name), el('span', { class: 'muted' }, 'waiting'),
      smallBtn('Cancel', () => send({ action: 'friendRemove', id: f.id }))))),
    ...sec('Blocked', d.blocked.map(f => el('div', { class: 'friend-row' }, el('span', { class: 'fname' }, f.name), smallBtn('Unblock', () => send({ action: 'unblock', id: f.id }))))),
  );

}
$('btn-friend-add').addEventListener('click', () => { const n = $('friend-name').value.trim(); if (n) { send({ action: 'friendRequest', name: n }); $('friend-name').value = ''; } });
$('friend-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-friend-add').click(); });

// ---- Messages ----
let dmWith = null;
const dmLogs = new Map();          // friend id → [messages]
function renderMessages() {
  $('dm-list').replaceChildren(...friendsData.friends.map(f => {
    const b = el('button', { class: 'dm-friend' + (f.id === dmWith ? ' on' : '') }, dot(f.online), f.name, f.unread ? el('span', { class: 'nav-badge' }, String(f.unread)) : '');
    b.addEventListener('click', () => { dmWith = f.id; renderMessages(); });
    return b;
  }));
  if (!friendsData.friends.length) $('dm-list').append(el('p', { class: 'muted' }, 'Add friends to message them.'));
  const f = friendsData.friends.find(x => x.id === dmWith);
  $('dm-input').disabled = $('btn-dm-send').disabled = !f;
  $('dm-head').replaceChildren(...(f ? [el('b', {}, f.name), el('span', { class: 'muted' }, ` ${f.rating}`), el('span', { style: 'flex:1' }),
    smallBtn('Remove', () => { if (confirm(`Remove ${f.name} from your friends?`)) send({ action: 'friendRemove', id: f.id }); }),
    smallBtn('Block', () => { if (confirm(`Block ${f.name}?`)) send({ action: 'block', id: f.id }); }),
    smallBtn('Report', () => reportPlayer({ id: f.id }, 'message'))] : [el('span', { class: 'muted' }, friendsData.friends.length ? 'Pick a friend.' : 'No friends yet.')]));
  if (f && $('screen-friends').classList.contains('active') && !dmLogs.has(f.id)) send({ action: 'conversation', with: f.id });
  if (f && f.unread && $('screen-friends').classList.contains('active')) { send({ action: 'conversation', with: f.id }); f.unread = 0; }
  renderDmLog();
}
function renderDmLog() {
  const log = $('dm-log');
  log.replaceChildren(...(dmLogs.get(dmWith) ?? []).map(m => el('div', { class: 'dm-msg' + (me && m.from === me.id ? ' mine' : '') }, m.body)));
  log.scrollTop = log.scrollHeight;
}
on('conversation', ({ with: w, messages }) => { dmLogs.set(w, messages); if (w === dmWith) renderDmLog(); send({ action: 'friends' }); });
on('dm', ({ message: m }) => {
  const other = me && m.from === me.id ? m.to : m.from;
  if (dmLogs.has(other)) dmLogs.get(other).push(m);
  if (other === dmWith && $('screen-friends').classList.contains('active')) { renderDmLog(); if (m.from !== me?.id) send({ action: 'conversation', with: other }); }
  else if (m.from !== me?.id) { const f = friendsData.friends.find(x => x.id === other); if (f) { f.unread = (f.unread || 0) + 1; $('badge-friends').textContent = (friendsData.incoming.length + friendsData.friends.reduce((n, x) => n + (x.unread || 0), 0)) || ''; renderFriends(); }
    if (!$('screen-friends').classList.contains('active')) toastAnywhere(`💬 ${m.fromName}: ${m.body.slice(0, 80)}`); }
});
function sendDm() { const t = $('dm-input').value.trim(); if (t && dmWith) { send({ action: 'dm', to: dmWith, body: t }); $('dm-input').value = ''; } }
$('btn-dm-send').addEventListener('click', sendDm);
$('dm-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendDm(); });

// ---- Invitations ----
function renderLobbyInvite() {
  const box = $('lobby-invite');
  if (!box) return;
  const on_ = friendsData.friends.filter(f => f.online);
  box.replaceChildren(...(me && on_.length ? [el('div', { class: 'muted' }, 'Invite a friend:'),
    el('div', { class: 'chips' }, ...on_.map(f => { const b = el('button', { class: 'chip' }, dot(true), f.name);
      b.addEventListener('click', () => { send({ action: 'invite', to: f.id }); b.disabled = true; b.append(' ✓'); }); return b; }))] : []));
}
on('invited', ({ from, code }) => {
  const pop = $('invite-pop');
  const join = el('button', { class: 'btn-go' }, 'Join'), no = el('button', { class: 'secondary' }, 'Not now');
  pop.replaceChildren(el('div', {}, `${from} invites you to a game`), el('div', { class: 'btn-row' }, join, no));
  pop.style.display = 'flex';
  join.addEventListener('click', () => { pop.style.display = 'none'; myName = me?.name ?? myName; send({ action: 'joinRoom', code, name: myName }); });
  no.addEventListener('click', () => { pop.style.display = 'none'; });
});
// A notice that works on any screen.
function toastAnywhere(msg) {
  const t = el('div', { class: 'toast global' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 5000);
}

// ---- Chat (lobby and game) ----
function chatLine(name, text, color) {
  return el('div', { class: 'chat-line' }, el('b', { style: color ? `color:${COLOR_MAP[dc(color)] ?? ''}` : '' }, name + ': '), text);
}
on('chat', ({ playerIndex, name, text }) => {
  const color = gameState?.players?.[playerIndex]?.color;
  if ($('screen-lobby').classList.contains('active')) {
    const box = document.querySelector('#lobby-chat .chat-log');
    box.append(chatLine(name, text)); box.scrollTop = box.scrollHeight;
  } else {
    const entry = chatLine(name, text, color); entry.classList.add('log-entry', 'log-chat');
    $('game-log').append(entry); $('game-log').scrollTop = $('game-log').scrollHeight;
  }
});
for (const inp of [document.querySelector('#lobby-chat .chat-input'), $('game-chat-input')]) {
  inp.addEventListener('keydown', e => {
    e.stopPropagation();                       // typing must not trigger game keys
    if (e.key === 'Enter' && inp.value.trim()) { send({ action: 'chat', text: inp.value.trim() }); inp.value = ''; }
  });
}
// ---- Login screen: Log in / Create account / Guest (and a password reset) ----
const loginForms = { login: 'form-login', signup: 'form-signup', guest: 'form-guest', reset: 'form-reset' };
function loginTab(t) {
  for (const [k, id] of Object.entries(loginForms)) $(id).style.display = k === t ? '' : 'none';
  for (const b of document.querySelectorAll('#login-tabs .tab')) b.classList.toggle('on', b.dataset.tab === t);
  $('login-tabs').style.display = t === 'reset' ? 'none' : '';
  $('account-line').textContent = '';
  const first = $(loginForms[t]).querySelector('input:not([type=checkbox])');
  requestAnimationFrame(() => first?.focus());
}
for (const b of document.querySelectorAll('#login-tabs .tab')) b.addEventListener('click', () => loginTab(b.dataset.tab));
const loginMsg = m => { $('account-line').textContent = m; };
$('form-login').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('login-name').value.trim(), password = $('login-pass').value;
  if (!name || !password) { loginMsg('Enter your name and password.'); return; }
  pendingAfterRegister = () => { myName = me.name; goHome(); };
  connect(); send({ action: 'login', name, password });
});
$('form-signup').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('signup-name').value.trim(), password = $('signup-pass').value, email = $('signup-email').value.trim();
  if (!name) { loginMsg('Choose a name.'); return; }
  if (password.length < 8) { loginMsg('Use a password of 8 or more characters.'); return; }
  pendingAfterRegister = () => { myName = me.name; goHome(); if (email) toastAnywhere(`We sent a link to ${email} to confirm it.`); };
  connect(); send({ action: 'register', name, password, ...(email ? { email } : {}) });
});
$('form-guest').addEventListener('submit', e => { e.preventDefault(); withName(goHome); });
$('btn-forgot').addEventListener('click', () => {
  const n = prompt('Your name, or the email on your account:', $('login-name').value.trim());
  if (!n) return;
  connect(); send({ action: 'forgotPassword', name: n.trim() });
});
on('resetSent', () => loginMsg("If that account has a confirmed email, we've sent it a link to reset the password (it works for an hour)."));
// Links from emails: ?reset=… (new password) and ?verify=… (confirm an email).
const urlQ = new URLSearchParams(location.search);
const resetToken = urlQ.get('reset'), verifyToken = urlQ.get('verify');
const joinCode = (urlQ.get('join') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || null;
if (resetToken || verifyToken || joinCode) history.replaceState(null, '', location.pathname);
// Opened from an invite link: straight into the game. Signed in → join at once;
// otherwise the Guest tab (just a name) is shown first.
let pendingJoin = joinCode;
if (pendingJoin) { loginTab('guest'); loginMsg(`Joining game ${pendingJoin}. Pick a name (or log in).`); }
if (resetToken) loginTab('reset');
$('form-reset').addEventListener('submit', e => {
  e.preventDefault();
  const password = $('reset-pass').value;
  if (password.length < 8) { loginMsg('Use a password of 8 or more characters.'); return; }
  pendingAfterRegister = () => { myName = me.name; goHome(); toastAnywhere('Password changed. Other devices were signed out.'); };
  connect(); send({ action: 'resetPassword', token: resetToken, password });
});
if (verifyToken) { connect(); onOpen(() => send({ action: 'verifyEmail', token: verifyToken })); }
on('emailCleared', () => { if (profileData) { profileData.email = null; renderAccountSection(); } });
on('passwordSet', () => { if (profileData) { profileData.hasPassword = true; renderAccountSection(); } });
on('emailVerified', ({ email }) => { toastAnywhere(`Email confirmed: ${email}`); if (profileData) { profileData.email = email; renderAccountSection(); } });
// An account from before passwords: choose one now.
$('btn-pw-pop').addEventListener('click', () => {
  const password = $('pw-pop-pass').value, email = $('pw-pop-email').value.trim();
  if (password.length < 8) { alert('Use a password of 8 or more characters.'); return; }
  send({ action: 'setPassword', password });
  if (email) send({ action: 'setEmail', email });
  $('pw-pop').style.display = 'none';
});
on('passwordSet', () => toastAnywhere('Password saved.'));
on('emailPending', ({ email }) => toastAnywhere(`We sent a link to ${email}. Open it to confirm the address.`));
// Log out: this device's session ends on the server too.
$('btn-switch-user').addEventListener('click', () => {
  if (me) send({ action: 'logout' });
  saveKey(null); me = null; myPrefs = {}; myRating = null;
  updateLanding(); loginTab('login'); show('screen-landing');
});
// Friends & robots: a private room with the rules chosen above; robots and
// invitations are added in its waiting room.
$('btn-create').addEventListener('click', () => withName(() => {
  const n = Number($('qm-players').value), m = n === 2 ? Number($('qm-match').value) : 0;
  connect();
  send({ action: 'createRoom', name: myName, totalPlayers: n, hostColor: selectedHostColor,
    cube: n === 2 && (m ? m >= 2 : $('qm-cube').checked), matchTo: m });
}));
// Watch robots: every seat a robot, one game after another, until Quit.
$('btn-watch').addEventListener('click', () => withName(() => {
  const n = Number($('qm-players').value);
  connect();
  send({ action: 'createRoom', name: myName, totalPlayers: n, hostColor: selectedHostColor,
    cube: n === 2 && $('qm-cube').checked, matchTo: 0, watch: true });
}));
// Join by code, right on the Play page.
$('form-join-home').addEventListener('submit', e => {
  e.preventDefault();
  const code = $('home-join-code').value.trim().toUpperCase();
  if (!code) { $('home-join-code').focus(); return; }
  withName(() => { connect(); send({ action: 'joinRoom', code, name: myName }); });
});
function validateName() {
  const n = me ? me.name : $('landing-name').value.trim();
  if (!n) { $('landing-name').focus(); return false; }
  myName = n;
  return true;
}
// Continue once there is a name — registering it first if "Keep my stats" is
// ticked and this browser isn't signed in yet.
function withName(next) {
  if (!validateName()) return;
  if (me || !$('landing-remember').checked) { next(); return; }
  pendingAfterRegister = next;
  connect();
  send({ action: 'register', name: myName });
}
$('landing-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-continue').click(); });

// ---- Create ----
function updateColorPicker(n) {
  const el = $('create-colors');
  if (!el) return;
  const arms = ARM_MAP[n] ?? [0];
  el.innerHTML = '';
  for (const arm of arms) {
    const color = ARM_COLORS[arm];
    const swatch = document.createElement('button');
    swatch.className = 'color-swatch' + (color === selectedHostColor ? ' selected' : '');
    swatch.style.background = COLOR_MAP[color];
    swatch.title = color;
    swatch.dataset.color = color;
    swatch.addEventListener('click', e => {
      e.preventDefault();
      selectedHostColor = color;
      updateColorPicker(n);
    });
    el.appendChild(swatch);
  }
  // If current selectedHostColor not in available arms, reset to first
  const available = arms.map(a => ARM_COLORS[a]);
  if (!available.includes(selectedHostColor)) {
    selectedHostColor = available[0];
    updateColorPicker(n);
  }
}

$('btn-create-confirm').addEventListener('click', () => {
  const n = parseInt($('create-count').value, 10);
  if (n < 2 || n > 6) return;
  connect();
  const matchTo = n === 2 ? Math.max(0, Math.min(25, parseInt($('create-match').value, 10) || 0)) : 0;
  send({ action: 'createRoom', name: myName, totalPlayers: n, hostColor: selectedHostColor, cube: n === 2 && (matchTo ? matchTo >= 2 : $('create-cube').checked),
    matchTo });
});
$('btn-create-back').addEventListener('click', () => show('screen-home'));
// Enter on player-count field → confirm create
$('create-count').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-create-confirm').click(); });
$('create-count').addEventListener('input', () => {
  const n = parseInt($('create-count').value, 10);
  if (n >= 2 && n <= 6) updateColorPicker(n);
  updateCubeOption(n);
});
// The cube is for two-player games: always shown, enabled only for 2.
function updateCubeOption(n) {
  const ok = n === 2;
  $('create-cube').disabled = !ok;
  if (!ok) $('create-cube').checked = false;
  $('create-cube-note').textContent = ok ? '' : '— 2 players only';
  $('create-cube-row').style.opacity = ok ? '1' : '0.55';
  // Matches: two players.
  $('create-match').disabled = !ok;
  $('create-match-row').style.opacity = ok ? '1' : '0.55';
  const mlen = ok ? (parseInt($('create-match').value, 10) || 0) : 0;
  const match = mlen > 0;
  // A match is played with the cube (a 1-point match without): not a choice.
  if (match) { $('create-cube').checked = mlen >= 2; $('create-cube').disabled = true; }
}
$('create-cube').addEventListener('change', () => updateCubeOption(parseInt($('create-count').value, 10)));
$('create-match').addEventListener('input', () => updateCubeOption(parseInt($('create-count').value, 10)));
updateCubeOption(parseInt($('create-count').value, 10));
updateColorPicker(4); // initialize with default

// ---- Join ----
$('btn-join-confirm').addEventListener('click', () => {
  const code = $('join-code').value.trim().toUpperCase();
  if (!code) return; // the server validates the code itself
  connect();
  send({ action: 'joinRoom', code, name: myName });
});
$('btn-join-back').addEventListener('click', () => show('screen-home'));
// Enter on room-code field → confirm join
$('join-code').addEventListener('keydown', e => { if (e.key === 'Enter') $('btn-join-confirm').click(); });

// ---- Lobby ----
$('btn-lobby-leave').addEventListener('click', () => { send({ action: 'quit' }); setReconnectInfo(null); show('screen-home'); });
$('btn-add-robot').addEventListener('click', () => send({ action: 'addRobot' }));
$('btn-start').addEventListener('click', () => send({ action: 'startGame' }));
// An invite link: opening it joins this game (after a name, for guests).
$('btn-copy-link').addEventListener('click', () => {
  const link = `${location.origin}/?join=${$('lobby-code').textContent}`;
  navigator.clipboard.writeText(link).then(() => {
    const btn = $('btn-copy-link'); btn.textContent = 'Copied ✓';
    setTimeout(() => { btn.textContent = 'Copy invite link'; }, 1500);
  });
});
$('btn-copy-code').addEventListener('click', () => {
  const code = $('lobby-code').textContent;
  navigator.clipboard.writeText(code).then(() => {
    const btn = $('btn-copy-code');
    btn.textContent = '✓';
    setTimeout(() => { btn.textContent = '⧉'; }, 1500);
  });
});

// ---- Roll ----
$('btn-roll').addEventListener('click', doRoll);

for (let i = 0; i < 2; i++) {
  $(`die-${i}`).addEventListener('click', () => {
    if (!isMyTurn() || gameState?.phase !== 'AWAITING_MOVE') return;
    if (gameState?.diceUsed?.[i]) return;
    selectedDie = (selectedDie === i) ? null : i;
    selectedMarbleMoves = selectedMarble ? computeLegalDestinations(selectedMarble) : [];
    selectedComboMoves = selectedMarble ? computeComboDestinations(selectedMarble) : [];
    renderDice(gameState.dice);
    if (selectedMarble) {
      drawBoard(gameState);
      showDestinations();
    }
  });
}

function doRoll() {
  if ($('btn-roll').disabled) return;
  hideRollPopup();
  send({ action: 'roll' });
  $('die-0').classList.add('rolling');
  $('die-1').classList.add('rolling');
  setTimeout(() => { $('die-0').classList.remove('rolling'); $('die-1').classList.remove('rolling'); }, 500);
}

// ---- Commit / Undo ----
$('btn-commit').addEventListener('click', doCommit);
$('btn-undo').addEventListener('click', doUndo);
$('btn-skip').addEventListener('click', doSkipDie);

function doSkipDie() {
  const i = skippableDieIndex();
  if (i < 0) return;
  send({ action: 'forfeitDie', dieIndex: i });
  $('btn-skip').style.display = 'none';
  setUndoVisible(true);             // a skip is undoable; the turn ends with Commit
}

function doCommit() {
  send({ action: 'commit' });
  commitPending = false;
  $('btn-commit').style.display = 'none';
  $('btn-undo').style.display   = 'none';
  $('btn-skip').style.display   = 'none';  syncActionBar();
}

function doUndo() {
  send({ action: 'undo' });
  pendingSecond = null;
  commitPending = false;
  $('btn-commit').style.display = 'none';
  $('btn-undo').style.display   = 'none';
  syncActionBar();
  legalMovesCache = null;
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
}

// Undo available after any move; Commit only when both dice are used.
function setUndoVisible(visible)   { $('btn-undo').style.display   = visible ? 'inline-flex' : 'none'; syncActionBar(); }
function setCommitVisible(visible) { $('btn-commit').style.display  = visible ? 'inline-flex' : 'none'; syncActionBar(); }
// The action corner shows only while one of its buttons does.
function syncActionBar() {
  const any = ['btn-undo', 'btn-skip', 'btn-commit'].some(id => $(id).style.display !== 'none');
  $('commit-area').style.display = any ? 'flex' : 'none';
}

// The first unused die whose ONLY legal moves are optional (e.g. the pass-home
// "go around the board again" choice). Such a die can be voluntarily skipped
// rather than forcing the player to loop the track. Returns the die index or -1.
function skippableDieIndex() {
  if (!isMyTurn() || !legalMovesCache || commitPending) return -1;
  const used = gameState?.diceUsed ?? [false, false];
  // Mirrors the server: no skipping while the other die still has a mandatory
  // move, since playing it first might give this die one.
  const mandatory = i => !used[i] && (legalMovesCache[i] ?? []).some(m => !m.optional);
  for (let i = 0; i < 2; i++) {
    if (used[i]) continue;
    const moves = legalMovesCache[i] ?? [];
    if (moves.length > 0 && moves.every(m => m.optional) && !mandatory(1 - i)) return i;
  }
  return -1;
}

// Show the Skip Die button only when the active player has a die whose sole
// remaining option is to go around the board again.
function updateSkipButton() {
  $('btn-skip').style.display = skippableDieIndex() >= 0 ? 'inline-flex' : 'none';
  syncActionBar();
}

// ---- [Enter] key — create/start/roll/commit shortcuts ----
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  // Don't fire if user is typing in an input/textarea
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

  // Create screen: Enter confirms
  if ($('screen-create').classList.contains('active')) {
    $('btn-create-confirm').click(); return;
  }
  // Lobby: host can Enter to start
  if ($('screen-lobby').classList.contains('active')) {
    if ($('host-controls').style.display !== 'none') $('btn-start').click();
    return;
  }
  // Game: roll or commit
  if (!gameState) return;
  if (commitPending && isMyTurn()) {
    doCommit();
  } else if (!$('btn-roll').disabled && isMyTurn()) {
    doRoll();
  }
});

// ---- In-game [-] key — Skip Die (next to Enter on the number pad) ----
// The lobby's own "-" (remove a robot) only acts on the lobby screen.
document.addEventListener('keydown', e => {
  if (e.key !== '-') return;
  if (!$('screen-game').classList.contains('active')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if ($('btn-skip').style.display === 'none') return; // nothing to skip right now
  e.preventDefault();
  doSkipDie();
});

// ---- In-game [u] key — Undo the last die ----
document.addEventListener('keydown', e => {
  if (e.key !== 'u' && e.key !== 'U') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$('screen-game').classList.contains('active')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
  if ($('btn-undo').style.display === 'none') return; // nothing to undo right now
  e.preventDefault();
  doUndo();
});

// ---- Lobby [+]/[-] keys — host adds/removes a robot ----
document.addEventListener('keydown', e => {
  // "=" is an undocumented alias for "+" so adding robots doesn't require Shift.
  if (e.key !== '+' && e.key !== '=' && e.key !== '-') return;
  // Only in the waiting room, and only the host (host-controls visible)
  if (!$('screen-lobby').classList.contains('active')) return;
  if ($('host-controls').style.display === 'none') return;
  // Don't fire while typing in an input/textarea
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

  if (e.key === '+' || e.key === '=') {
    if (!$('btn-add-robot').disabled) send({ action: 'addRobot' });
  } else {
    // Remove the highest-index robot currently in a slot
    const items = [...document.querySelectorAll('#lobby-slots li')];
    for (let i = items.length - 1; i >= 0; i--) {
      const nameEl = items[i].querySelector('.slot-name');
      if (nameEl && nameEl.textContent.includes('🤖')) {
        const playerIndex = Number(items[i].id.replace('slot-', ''));
        send({ action: 'removeRobot', playerIndex });
        break;
      }
    }
  }
  e.preventDefault();
});

// ---- Play again ----
// Leave the room for good (after a game: back to the start screen to set up
// a different game; during one: quit — against people, a resignation).
function leaveForGood() {
  send({ action: 'quit' });
  watching = false; watchRoomId = null;
  setReconnectInfo(null);
  clearTimeout(autoRollTimer);
  $('win-overlay').style.display = 'none';
  if ($('game-layout').classList.contains('analysis-mode')) closeAnalysis();
  gameState = null;
  show(myName || me ? 'screen-home' : 'screen-landing');
}
$('btn-play-again').addEventListener('click', leaveForGood);
$('btn-quit').addEventListener('click', () => {
  const g = gameState;
  if (!g || g.winner != null || g.phase === 'GAME_OVER' || watching) { leaveForGood(); return; }
  const people = g.players.filter((p, i) => i !== myPlayerIndex && !p.isRobot).length;
  if (g.players.length > 2) { if (confirm(people ? 'Quit? A robot will play your marbles.' : 'Quit this game?')) leaveForGood(); return; }
  openResignDialog();
});
// Two players: offer to resign at 1×/2×/3× (on your turn), or abandon.
function boardPopup(id, ...kids) {
  $(id)?.remove();
  const p = el('div', { id, class: 'action-box resign-popup' }, ...kids);
  $('action-slot').append(p);
  return p;
}
const ptsTxt = n => `${n} pt${n === 1 ? '' : 's'}`;
function openResignDialog() {
  const g = gameState, stake = g.cube?.value ?? 1, opp = 1 - myPlayerIndex;
  const people = !g.players[opp]?.isRobot;
  const myTurn = isMyTurn() && ['IN_TURN', 'AWAITING_MOVE'].includes(g.phase) && !g.cubeOffer && !g.resignOffer;
  const mine = g.players[myPlayerIndex];
  const abandonMult = mine.marbles.some(m => m.zone === 'home') ? 1 : 3;
  const btn = (label, cls, fn, title = '') => { const b = el('button', { class: cls, title }, label); b.addEventListener('click', fn); return b; };
  const close = () => $('resign-popup')?.remove();
  clearTimeout(autoRollTimer);
  const offers = [[1, 'Single'], [2, 'Aggro'], [3, 'Baggro']].map(([m, name]) => {
    const b = btn(`${name} ${ptsTxt(stake * m)}`, 'secondary', () => { send({ action: 'resign', mult: m }); close(); });
    b.disabled = !myTurn;
    return b;
  });
  boardPopup('resign-popup',
    el('div', {}, 'Resign', help(`Offer the game at a single, aggro or baggro (× the cube). ${playerName(opp)} accepts or plays on. Only on your turn.`)),
    el('div', { class: 'btn-row' }, ...offers),
    el('div', { class: 'btn-row' },
      btn(people ? (g.match ? 'Abandon the match' : `Abandon −${stake * abandonMult}`) : 'Quit', 'secondary',
        () => { close(); leaveForGood(); }, people ? 'Leave now: you lose the most you still could' : ''),
      btn('Cancel', 'secondary', () => { close(); if (isMyTurn() && !$('btn-roll').disabled) enableRoll(); })));
}
on('resignOffered', ({ playerIndex, mult, points }) => {
  gameState.resignOffer = { from: playerIndex, to: 1 - playerIndex, mult, points, prevPhase: gameState.phase };
  gameState.phase = 'RESIGN_OFFERED';
  clearTimeout(autoRollTimer);
  hideRollPopup();
  const name = ['', 'a single game', 'an aggro', 'a baggro'][mult];
  log(`${playerName(playerIndex)} offers to resign: ${name}, ${ptsTxt(points)}`, gameState.players[playerIndex]?.color);
  if (playerIndex === myPlayerIndex) { $('turn-banner').textContent = `${playerName(1 - playerIndex)} to answer`; return; }
  const btn = (label, cls, accept) => { const b = el('button', { class: cls }, label); b.addEventListener('click', () => { send({ action: 'resignAnswer', accept }); $('resign-popup')?.remove(); }); return b; };
  boardPopup('resign-popup', el('div', {}, `${playerName(playerIndex)} resigns: ${ptsTxt(points)}`),
    el('div', { class: 'btn-row' }, btn('Play on', 'secondary', false), btn('Accept', 'btn-go', true)));
  $('turn-banner').textContent = 'Resignation offered';
});
on('resignAnswered', ({ playerIndex, accept }) => {
  $('resign-popup')?.remove();
  const o = gameState?.resignOffer;
  log(`${playerName(playerIndex)} ${accept ? 'accepts' : 'plays on'}`, gameState?.players[playerIndex]?.color);
  if (!gameState || !o) return;
  gameState.resignOffer = null;
  if (accept) return;
  gameState.phase = o.prevPhase;
  $('turn-banner').textContent = isMyTurn() ? 'Your turn' : `${playerName(gameState.turnIndex)}'s turn`;
  if (isMyTurn() && o.prevPhase === 'IN_TURN') enableRoll();
});
on('playerQuit', ({ playerIndex, resigned }) => {
  if (playerIndex !== myPlayerIndex) log(`${playerName(playerIndex)} ${resigned ? 'resigns' : 'left'}`, gameState?.players[playerIndex]?.color);
});

// ---- Copy log ----
// Plain-text move log, with a header naming each player's color, so a finished
// game can be pasted somewhere for review.
function moveLogText() {
  const players = (gameState?.players ?? [])
    .map(p => `  ${p.name} (${p.color})`)
    .join('\n');
  // Just the raw log: the robot's comments (feedback lines) stay on screen only.
  const lines = [...$('game-log').children].filter(el => !el.classList.contains('log-feedback')).map(el => el.textContent);
  return [
    `TurboMarbles game log — ${new Date().toISOString()}`,
    'Players:',
    players,
    '',
    ...lines,
    '',
  ].join('\n');
}

// A past game opened from the profile has no live log: rebuild it from the
// report (same format: mover's numbers; cube decisions in their place).
function reportLogText(rep, endedAt) {
  const name = i => rep.players[i]?.name ?? `Player ${i + 1}`;
  const cubes = rep.cube ?? [];
  const lines = [];
  let k = 0;
  const cubeLine = c => c.kind === 'double'
    ? (c.action ? `${name(c.pi)} doubles to ${c.v * 2}` : null)
    : `${name(c.pi)} ${c.action ? `takes — cube at ${c.v * 2}` : 'drops'}`;
  rep.rolls.forEach((r, idx) => {
    while (k < cubes.length && cubes[k].rollIdx <= idx) { const l = cubeLine(cubes[k++]); if (l) lines.push(l); }
    lines.push(`${r.turn}. ${name(r.pi)}: ${r.dice.join('-')}: ${r.played}`);
  });
  while (k < cubes.length) { const l = cubeLine(cubes[k++]); if (l) lines.push(l); }
  if (rep.winner != null) lines.push(`🏆 ${name(rep.winner)} wins the game!`);
  return [`TurboMarbles game log — ${new Date(endedAt ?? Date.now()).toISOString()}`, 'Players:',
    rep.players.map(p => `  ${p.name} (${p.color})`).join('\n'), '', ...lines, ''].join('\n');
}

// Copy text to the clipboard (or download it when the clipboard is unavailable).
async function copyText(btn, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied ✓';
  } catch {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = `turbomarbles-log-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
    btn.textContent = 'Downloaded ✓';
  }
  setTimeout(() => { btn.textContent = label; }, 2000);
}
$('btn-ap-copy').addEventListener('click', () => {
  const text = viewingStored && analysisReport ? reportLogText(analysisReport, storedEndedAt) : moveLogText();
  copyText($('btn-ap-copy'), text, 'Copy log');
});

$('btn-copy-log').addEventListener('click', async () => {
  const btn  = $('btn-copy-log');
  const text = moveLogText();
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied ✓';
  } catch {
    // Clipboard unavailable (e.g. non-HTTPS origin) — fall back to a download.
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = `turbomarbles-log-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
    btn.textContent = 'Downloaded ✓';
  }
  setTimeout(() => { btn.textContent = 'Copy Log'; }, 2000);
});

// ---- Canvas click (marble selection & move) ----
$('board-canvas').addEventListener('click', e => { if (labOn) labBoardClick(e); else onCanvasClick(e); });

// ---- Square names on hover ----
// Shows e.g. "B↓3 · 3 before Blue's home entry" next to the cursor.
const armName = a => ARM_COLORS[a][0].toUpperCase() + ARM_COLORS[a].slice(1);
function describeSquare(hit) {
  if (hit.kind === 'hub')  return ['hub', 'centre hub — leave with a 1'];
  if (hit.kind === 'base') return ['base', `${armName(hit.arm)}'s base`];
  if (hit.kind === 'home') return [`h${hit.slot}`, `${armName(hit.arm)}'s home, slot ${hit.slot}`];
  // Each player's number for this square: mine first ("30 for you · 54 for Sloane").
  const players = gameState?.players ?? [];
  const me = myPlayerIndex ?? 0;
  const mine = String(squareNumber(playerArm(me), hit.space));
  const others = players.filter(p => p.index !== me).slice(0, 5)
    .map(p => `${squareNumber(playerArm(p.index), hit.space)} for ${p.name}`);
  const arm = PLAYER_CONFIG.findIndex(c => c.start === hit.space || c.homeEntry === hit.space || c.star === hit.space);
  let what = '';
  if (arm !== -1) {
    const c = PLAYER_CONFIG[arm];
    what = c.start === hit.space ? `${armName(arm)}'s start` : c.homeEntry === hit.space ? `${armName(arm)}'s home entry` : `${armName(arm)}'s star`;
  }
  return [mine, [players.length ? 'for you' : '', ...others, what].filter(Boolean).join(' · ')];
}
// The marble under the pointer (canvas pixels), if any.
function marbleAt(x, y) {
  const cv = $('board-canvas'), r = cv.width * 0.024;
  for (const p of gameState?.players ?? []) for (const m of p.marbles) {
    const pos = m.zone === 'base' ? getBasePosition(p.index, m.id) : getSpacePosition(zoneToSpace(m, p.index));
    if (pos && Math.hypot(pos.x - x, pos.y - y) <= r) return { pi: p.index, id: m.id, m };
  }
  return null;
}
// League marbles' careers, for their cards (refreshed at most once a minute).
let marbleStats = null, marbleStatsAt = 0, leagueTeams = null;
function loadMarbleStats() {
  if (Date.now() - marbleStatsAt < 60000) return;
  marbleStatsAt = Date.now();
  fetch('/league.json').then(r => r.json()).then(d => { marbleStats = Object.fromEntries(d.marbles.map(m => [`${m.color}:${m.mid}`, m])); leagueTeams = Object.fromEntries(d.teams.map(t => [t.color, t])); }).catch(() => {});
}
// A marble's card: in the league, its player card (team, trait, bio, career);
// elsewhere, whose it is and where it stands.
function marbleCard(hit) {
  const p = gameState.players[hit.pi], color = p.color, info = TEAMS[color]?.marbles[hit.id];
  const where = hit.m.zone === 'base' ? 'in base' : hit.m.zone === 'home' ? `home (h${hit.m.slot})` : hit.m.zone === 'center' ? 'in the hub'
    : `${squareNumber(armOfP(p), hit.m.space)} from home`;
  const dot = el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(color)] ?? '#888'}` });
  if (!inLeague() || !info) return [el('div', { class: 'mc-name' }, dot, `${p.name} · marble ${hit.id + 1}`), el('div', { class: 'mc-where' }, where)];
  loadMarbleStats();
  const st = marbleStats?.[`${color}:${hit.id}`] ?? {};
  const stat = (v, k) => el('div', { class: 'mc-stat' }, el('b', {}, String(v ?? 0)), el('span', {}, k));
  return [
    el('div', { class: 'mc-name' }, dot, marbleFullName(color, hit.id), info.captain ? el('span', { class: 'mc-cap' }, ' ©') : ''),
    el('div', { class: 'mc-team' }, `${TEAMS[color].emoji} ${TEAMS[color].name}`),
    el('div', { class: 'mc-bio' }, info.bio),
    el('div', { class: 'mc-stats' }, stat(st.games, 'games'), stat(st.homes, 'home'), stat(st.firstHomes, 'first home'), stat(st.mvps, 'MVP'),
      stat(st.bonks, 'bonks'), stat(st.bonked, 'bonked'), stat(st.hubTrips, 'hub trips'), stat(st.turns ? ((st.pips ?? 0) / st.turns).toFixed(1) : '–', 'pips / turn')),
    ...[['nemesis', 'Nemesis'], ['victim', 'Favourite victim']].map(([k, label]) => { const x = st[k]; if (!x) return ''; const [c, i] = x.id.split(':');
      return el('div', { class: 'mc-where' }, `${label}: ${marbleFullName(c, +i)} (${TEAMS[c]?.short}) · ${x.n} bonk${x.n === 1 ? '' : 's'}`); }),
    el('div', { class: 'mc-where' }, `Now: ${where}`),
  ];
}
let pinnedCard = null;
function showTip(e, kids, card) {
  const tip = $('board-tip'), area = $('board-area').getBoundingClientRect();
  tip.replaceChildren(...kids);
  tip.classList.toggle('card', !!card);
  tip.style.display = 'block';
  // Keep it on screen: flip left / up near the edges.
  const x = e.clientX - area.left + 14, y = e.clientY - area.top + 14;
  tip.style.left = `${Math.min(x, area.width - tip.offsetWidth - 8)}px`;
  tip.style.top = `${Math.min(y, area.height - tip.offsetHeight - 8)}px`;
}
$('board-canvas').addEventListener('mousemove', e => {
  if (pinnedCard) return;
  const canvas = e.currentTarget, tip = $('board-tip');
  const rect = canvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) * canvas.width / rect.width, y = (e.clientY - rect.top) * canvas.height / rect.height;
  const mh = marbleAt(x, y);
  if (mh) { showTip(e, marbleCard(mh), true); return; }
  const hit = spaceAt(x, y);
  if (!hit) { tip.style.display = 'none'; return; }
  const [name, what] = describeSquare(hit);
  const b = document.createElement('b'); b.textContent = name;
  showTip(e, [b, what], false);
});
// Watching (or a touch screen): a click on a marble pins its card; another click closes it.
$('board-canvas').addEventListener('click', e => {
  if (!watching) return;
  const canvas = e.currentTarget, rect = canvas.getBoundingClientRect();
  const mh = marbleAt((e.clientX - rect.left) * canvas.width / rect.width, (e.clientY - rect.top) * canvas.height / rect.height);
  if (pinnedCard || !mh) { pinnedCard = null; $('board-tip').style.display = 'none'; return; }
  pinnedCard = mh; showTip(e, marbleCard(mh), true);
});
$('board-canvas').addEventListener('mouseleave', () => { if (!pinnedCard) $('board-tip').style.display = 'none'; });

// ---- Socket events ----

on('error', ({ code, message }) => {
  // A reconnect to a game that is gone (closed, or the server restarted):
  // stop trying, and say so quietly instead of a popup.
  if (KIOSK && (code === 'GAME_GONE' || code === 'RECONNECT_FAILED' || code === 'CREATE_FAILED')) { setReconnectInfo(null); setTimeout(startKiosk, 3000); return; }
  if (code === 'GAME_GONE' && !gameState) { setReconnectInfo(null); watching = false; alert(message); loadLiveGames(); return; }
  if (code === 'GAME_GONE' || code === 'RECONNECT_FAILED') {
    setReconnectInfo(null);
    log(code === 'GAME_GONE' ? 'This game is no longer on the server (it was closed, or the server restarted).' : 'Could not reconnect to this game.');
    return;
  }
  if (code && code.startsWith('ANALYSIS')) resetAnalyzeButton();
  // An invite link whose game has gone: carry on to the Play page.
  if (code === 'JOIN_FAILED' && $('screen-landing').classList.contains('active')) { alert(message); goHome(); return; }
  if (code === 'STATS_UNAVAILABLE') { statsUnavailable = true; pendingAfterRegister = null; updateLanding(); loginMsg('Accounts are off on this server: play as a guest.'); return; }
  // Login screen problems show under the form.
  if ($('screen-landing').classList.contains('active') && ['BAD_LOGIN', 'BAD_PASSWORD', 'BAD_EMAIL', 'NAME_TAKEN', 'RATE_LIMITED', 'BAD_TOKEN', 'MISSING_FIELDS'].includes(code)) {
    pendingAfterRegister = null; loginMsg(message); return;
  }
  if (code === 'NAME_TAKEN' || code === 'RATE_LIMITED' || code === 'BAD_LINK_CODE') pendingAfterRegister = null;
  alert(message);
});

// ---- Accounts: sign-in, profile, stats, history ----
// The device key (the login) lives in this browser only. The server keeps
// just its hash; see src/Accounts.js.
const KEY_STORE = 'tm.key';
let me = null;                    // { id, name } when signed in
let pendingAfterRegister = null;  // continue Create/Join after registering
let statsUnavailable = false;
let labOn = false;                // following a live game (see "Analyze live")
let viewingStored = false;        // the analysis page is showing a past game
let storedEndedAt = null;
let profileData = null, profileTab = 'people';
const loadKey = () => { try { return localStorage.getItem(KEY_STORE); } catch { return null; } };
const saveKey = k => { try { k ? localStorage.setItem(KEY_STORE, k) : localStorage.removeItem(KEY_STORE); } catch { /* private mode */ } };

onOpen(() => { const k = loadKey(); if (k) send({ action: 'identify', key: k }); });
if (loadKey()) connect();         // sign in straight away

function updateLanding() {
  $('btn-game-profile').style.display = me ? '' : 'none';
  // Accounts unavailable on this server: guests only.
  if (statsUnavailable && !me) { loginTab('guest'); $('login-tabs').style.display = 'none'; }
}
updateLanding();

let myPrefs = {};                  // account preferences (signed in)
on('prefs', ({ prefs }) => { myPrefs = prefs ?? {}; });
on('identity', ({ player, prefs, needsPassword, admin }) => {
  setAdminUser(!!player && !!admin);
  if (player && profileData) setTimeout(() => renderAccountSection(), 0);   // a rename shows at once
  if (player && needsPassword) { $('pw-pop-name').textContent = player.name; $('pw-pop').style.display = 'flex'; }
  if (!player) { saveKey(null); me = null; myPrefs = {}; } else { me = player; if (prefs) myPrefs = prefs; }
  for (const k of ['myColor', 'boardTrack', 'boardMarbles', 'boardTheme', 'boardFinish', 'palette', 'appTheme']) if (myPrefs[k] && myPrefs[k] !== settings[k]) { settings[k] = myPrefs[k]; saveSettings(); applyBoardLook(); }
  applyBoardLook();
  updateLanding();

  // Signed in already: skip the login screen.
  if (me && $('screen-landing').classList.contains('active')) { myName = me.name; goHome(); }
});
// ---- Signing in with Google and passkeys ----
// Google: the button comes from Google Identity Services (only when the server
// has a GOOGLE_CLIENT_ID); its token goes to the server, which checks it.
let googleId = null;
function loadGoogle(clientId) {
  if (!clientId || window.google?.accounts?.id) return;
  const sc = document.createElement('script');
  sc.src = 'https://accounts.google.com/gsi/client'; sc.async = true;
  sc.onload = () => {
    google.accounts.id.initialize({ client_id: clientId, callback: r => { connect(); if (!me) pendingAfterRegister = () => { myName = me.name; goHome(); }; send({ action: 'googleLogin', credential: r.credential }); } });
    renderGoogleButtons();
  };
  document.head.append(sc);
}
function renderGoogleButtons() {
  if (!window.google?.accounts?.id) return;
  for (const id of ['g-signin', 'g-link']) {
    const box = $(id); if (!box || box.dataset.done) continue;
    google.accounts.id.renderButton(box, { theme: 'filled_blue', size: 'large', shape: 'pill', text: id === 'g-link' ? 'continue_with' : 'signin_with', width: 260 });
    box.dataset.done = '1';
  }
}
fetch('/site.json').then(r => r.json()).then(({ googleClientId }) => { googleId = googleClientId; if (googleId && !KIOSK) loadGoogle(googleId); }).catch(() => {});
// Passkeys: the browser half of @simplewebauthn (served by the server).
const webauthn = () => import('/vendor/webauthn/index.js');
const passkeysWork = () => !!window.PublicKeyCredential;
if (!passkeysWork()) $('btn-passkey-login').style.display = 'none';
$('btn-passkey-login').addEventListener('click', () => { connect(); pendingAfterRegister = () => { myName = me.name; goHome(); }; send({ action: 'passkeyLoginStart' }); });
on('passkeyLoginOptions', async ({ options }) => {
  try { const { startAuthentication } = await webauthn(); send({ action: 'passkeyLoginFinish', response: await startAuthentication({ optionsJSON: options }) }); }
  catch (e) { if (e?.name !== 'NotAllowedError') toastAnywhere('Passkey sign-in was cancelled or failed.'); }
});
on('passkeyRegisterOptions', async ({ options }) => {
  try { const { startRegistration } = await webauthn(); send({ action: 'passkeyRegisterFinish', response: await startRegistration({ optionsJSON: options }), label: deviceLabel() }); }
  catch (e) { toastAnywhere(e?.name === 'InvalidStateError' ? 'This device already has a passkey for you.' : 'The passkey was not saved.'); }
});
const deviceLabel = () => { const u = navigator.userAgent; return /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Mac/.test(u) ? 'Mac' : /Android/.test(u) ? 'Android' : /Windows/.test(u) ? 'Windows' : 'This device'; };
// Settings: how you can sign in.
on('signInMethods', m => {
  const box = $('signin-methods'); if (!box) return;
  if (m.added === 'passkey') toastAnywhere('✓ Passkey added: sign in with it next time.');
  if (m.linked === 'google') toastAnywhere('✓ Google linked.');
  const row = (label, ...kids) => el('div', { class: 'sm-row' }, el('span', { class: 'sm-label' }, label), ...kids);
  const btn = (text, fn, cls = 'secondary small-btn') => { const b = el('button', { class: cls }, text); b.addEventListener('click', fn); return b; };
  const pk = m.passkeys ?? [];
  box.replaceChildren(el('h3', {}, 'Sign-in methods'),
    row('Password', el('span', { class: 'muted' }, m.password ? 'set' : 'none')),
    m.googleClientId ? row('Google', m.google ? el('span', { class: 'muted' }, typeof m.google === 'string' ? m.google : 'linked') : el('div', { id: 'g-link' }),
      m.google ? btn('Unlink', () => send({ action: 'googleUnlink' })) : '') : '',
    row('Passkeys', el('span', { class: 'muted' }, pk.length ? '' : 'none'), passkeysWork() ? btn('+ Add a passkey', () => send({ action: 'passkeyRegisterStart' })) : el('span', { class: 'muted' }, '(not supported in this browser)')),
    ...pk.map(p => el('div', { class: 'sm-row sm-sub' }, el('span', {}, `🔑 ${p.label ?? 'Passkey'}`),
      el('span', { class: 'muted' }, `added ${new Date(p.created).toLocaleDateString()}${p.lastUsed ? ` · used ${new Date(p.lastUsed).toLocaleDateString()}` : ''}`),
      btn('Remove', () => { if (confirm('Remove this passkey?')) send({ action: 'passkeyRemove', id: p.id }); }))));
  if (googleId) { loadGoogle(googleId); renderGoogleButtons(); }
});
on('registered', ({ player, key, linked, prefs, admin }) => {
  setAdminUser(!!admin);
  saveKey(key);
  me = player; myPrefs = prefs ?? {};
  updateLanding();
  if (linked) alert(`Signed in as ${player.name} on this device.`);
  const next = pendingAfterRegister; pendingAfterRegister = null;
  if (next) next();
});
on('accountDeleted', () => {
  saveKey(null); me = null; profileData = null;
  updateLanding(); show('screen-landing');
  alert('Your account has been deleted.');
});


// Stats and Settings both come from the profile data.
let profileFrom = 'screen-home', profileTarget = 'screen-profile';
const openProfile = (target, from) => { profileTarget = target; profileFrom = from; connect(); send({ action: 'profile', ...(typeof statsFilter !== 'undefined' ? statsFilter : {}) }); if (target === 'screen-settings') send({ action: 'signInMethods' }); };
$('btn-profile-back').addEventListener('click', () => show(profileFrom));
$('btn-settings-back').addEventListener('click', () => show(profileFrom));
$('btn-game-profile').addEventListener('click', () => openProfile('screen-settings', 'screen-game'));
const statsFilter = { players: 'all', robots: 'any' };
for (const [box, key] of [['sf-players', 'players'], ['sf-robots', 'robots']]) {
  for (const b of $(box).querySelectorAll('.chip')) b.addEventListener('click', () => {
    statsFilter[key] = b.dataset.v;
    for (const x of $(box).querySelectorAll('.chip')) x.classList.toggle('on', x === b);
    send({ action: 'profile', ...statsFilter });
  });
}

on('profile', data => { profileData = data; historyDone = (data.games?.length ?? 0) < 30; historyLoading = false; if (data.rating) { myRating = data.rating; renderNavMe(); } renderProfile(); show(profileTarget); });
// The game list loads 30 at a time; the next page comes in as you scroll near the end.
let historyLoading = false, historyDone = false;
on('history', ({ games }) => {
  historyLoading = false;
  if (!profileData) return;
  profileData.games.push(...games);
  if (games.length < 30) historyDone = true;
  renderProfile();
});
function loadMoreGames() {
  const last = profileData?.games.at(-1);
  if (!last || historyLoading || historyDone) return;
  historyLoading = true;
  send({ action: 'history', before: last.endedAt, ...statsFilter });
}
$('btn-more-games').addEventListener('click', loadMoreGames);
new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) loadMoreGames(); }, { rootMargin: '400px' })
  .observe($('btn-more-games'));

// Hovering a game card shows its final position on the small board.
function previewGame(g) {
  const box = $('games-preview');
  if (!box || !g.final) return;
  const gs = { players: g.seats.map((x, i) => ({ index: i, name: x.name, color: x.color, arm: x.arm, marbles: g.final[i] ?? [] })),
    turnIndex: 0, phase: 'GAME_OVER', dice: null, diceUsed: [false, false] };
  // Next frame: the page must be showing for the canvas to have its size.
  requestAnimationFrame(() => {
    if (!$('screen-profile').classList.contains('active')) return;
    colorSwap = {}; paintSeats(gs.players); setViewArm(Math.max(0, armOfP(gs.players[g.seat])));
    initBoard($('games-preview-canvas'));
    drawBoard(gs);
    boardBorrowed = true;
  });
}
let boardBorrowed = false;
// The PR chart: one dot per analysed game (green won, red lost; hover for the
// game, click to open its analysis), the 10-game average as a line, and the
// title bands behind (World Class at the bottom: lower PR is better).
function prChart(trend) {
  const games = trend.map(x => { const n = x.choices + x.cube_decisions; return n ? { ...x, pr: 500 * (2 * x.eq_lost + x.cube_eq_lost) / n } : null; }).filter(Boolean);
  if (games.length < 2) return '';
  const ns = 'http://www.w3.org/2000/svg', Wd = 900, Ht = 240, L = 40, R = 104, T = 12, B = 28;
  const TOP = 30;   // PR shown up to 30; worse games sit on the bottom edge
  const X = i => L + i * (Wd - L - R) / (games.length - 1), Y = v => Ht - B - Math.min(v, TOP) / TOP * (Ht - T - B);   // PR 0 at the bottom
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${Wd} ${Ht}`); svg.setAttribute('class', 'pr-chart');
  const add = (tag, attrs, parent = svg) => { const e = document.createElementNS(ns, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.append(e); return e; };
  const txt = (x, y, t, attrs = {}) => { const e = add('text', { x, y, ...attrs }); e.textContent = t; return e; };
  // Title bands.
  const BAND = ['#7ee08a', '#5fc6d8', '#7a9cf0', '#b08cf0', '#e0a85a', '#e07a7a'];
  let lo = 0;
  PR_TITLES.forEach(([max, name], k) => {
    const hi = Math.min(max, TOP); if (lo >= TOP) return;
    add('rect', { x: L, y: Y(hi), width: Wd - L - R, height: Y(lo) - Y(hi), fill: BAND[k], opacity: 0.07 });
    txt(Wd - R + 8, (Y(lo) + Y(hi)) / 2 + 4, name, { fill: BAND[k], 'font-size': 12, 'font-weight': 600 });
    lo = hi;
  });
  // PR axis.
  for (const v of [0, 5, 10, 15, 20, 25, 30]) {
    add('line', { x1: L, x2: Wd - R, y1: Y(v), y2: Y(v), stroke: '#ffffff12' });
    txt(L - 6, Y(v) + 4, v === 30 ? '30+' : String(v), { fill: '#9fb0c8', 'font-size': 11, 'text-anchor': 'end' });
  }
  // Dates along the bottom (a few).
  const ticks = Math.min(6, games.length);
  for (let k = 0; k < ticks; k++) {
    const i = Math.round(k * (games.length - 1) / Math.max(1, ticks - 1));
    txt(X(i), Ht - 8, new Date(games[i].t).toLocaleDateString([], { month: 'short', day: 'numeric' }), { fill: '#9fb0c8', 'font-size': 11, 'text-anchor': 'middle' });
  }
  // The 10-game average.
  const avg = games.map((_, i) => { const w = games.slice(Math.max(0, i - 9), i + 1); return w.reduce((a, g) => a + g.pr, 0) / w.length; });
  add('polyline', { points: avg.map((v, i) => `${X(i)},${Y(v)}`).join(' '), fill: 'none', stroke: '#f0c040', 'stroke-width': 3, 'stroke-linejoin': 'round' });
  // Each game.
  const tip = el('div', { class: 'pr-tip', style: 'display:none' });
  games.forEach((g, i) => {
    const c = add('circle', { cx: X(i), cy: Y(g.pr), r: 5, fill: g.won ? '#7ee08a' : '#ff8a7a', stroke: '#0b1626', 'stroke-width': 1.5, class: 'pr-dot' });
    c.addEventListener('mouseenter', () => {
      tip.replaceChildren(el('b', {}, `PR ${prText(g.pr)} · ${prTitle(g.pr)}`),
        el('div', {}, `${new Date(g.t).toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${g.n_players} players${g.vs_robot ? ' (robots)' : ''} · ${g.won ? 'won' : 'lost'}`),
        el('div', { class: 'muted' }, `10-game average ${prText(avg[i])} · click to open`));
      const box = svg.getBoundingClientRect(), k = box.width / Wd;
      tip.style.left = `${X(i) * k}px`; tip.style.top = `${Y(g.pr) * k}px`; tip.style.display = 'block';
    });
    c.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    c.addEventListener('click', () => send({ action: 'openGame', id: g.id }));
  });
  const now = avg.at(-1), first = avg[Math.min(9, avg.length - 1)];
  const trendWord = avg.length >= 12 ? (now < first - 1 ? '↘ improving' : now > first + 1 ? '↗ slipping' : '→ steady') : '';
  return el('div', { class: 'pr-wrap' },
    el('h3', {}, 'PR ', el('span', { class: 'pr-now', style: `color:${BAND[PR_TITLES.findIndex(([m]) => now < m)]}` }, `${prText(now)} · ${prTitle(now)}`), trendWord ? el('span', { class: 'muted pr-trend' }, ` ${trendWord}`) : ''),
    el('div', { class: 'pr-box' }, svg, tip),
    el('div', { class: 'muted', style: 'font-size:0.8rem' }, `${games.length} analysed games · gold line: 10-game average · dots: each game (green won, red lost); click one to open it · lower is better`));
}
window.__prChart = prChart;   // (console / tests)
function renderProfile() {
  const d = profileData;
  if (!d) return;
  const t = d.stats.totals;
  const pct = (a, b) => (b ? `${Math.round(100 * a / b)}%` : '—');
  const nDec = t.choices + t.cube_decisions;
  const rate = nDec ? (2 * t.eq_lost + (+t.cube_eq_lost)) / nDec : null;
  const stat = (v, k, title) => el('div', { class: 'stat', title: title ?? '' }, el('div', { class: 'v' }, String(v)), el('div', { class: 'k' }, k));
  const signed = n => `${n > 0 ? '+' : ''}${n}`;
  $('profile-stats').replaceChildren(el('div', { class: 'stat-grid' },
    stat(d.rating?.rating ?? '—', 'rating'),
    stat(rate == null ? '—' : prText(500 * rate), t.analysed >= 10 && rate != null ? prTitle(500 * rate) : 'PR',
      t.analysed >= 10 ? `Average PR over ${t.analysed} analysed games (lower is better)` : `Average PR · a title after 10 analysed games (${t.analysed} so far)`),
    stat(t.games, 'games'),
    stat(pct(t.wins, t.games), 'won', `${t.wins} of ${t.games}; an average player would win ${pct(t.expected * t.games, t.games)}`),
    stat(signed(t.points), 'net points', 'Everything won minus everything paid (each game sums to zero)'),
    stat(`${t.aggro_wins} / ${t.aggro_losses}`, 'aggros dealt / taken'),
    stat(t.luck_games ? `${t.luck >= 0 ? '+' : '−'}${Math.abs(t.luck / t.luck_games).toFixed(2)}` : '—', 'luck per game',
      t.luck_games ? `What the dice were worth on average (equity per game, ${t.luck_games} analysed games; 0 = average dice)` : 'From analysed games'),
  ));
  // Rating over time (rated games), starting from 1400.
  const hist = [{ rating: 1400 }, ...(d.ratingHistory ?? [])];
  if (hist.length >= 2) {
    const ns = 'http://www.w3.org/2000/svg', Wd = 600, Ht = 140, pad = 10;
    const rs = hist.map(x => x.rating);
    const lo = Math.min(...rs, 1400) - 10, hi = Math.max(...rs, 1400) + 10;
    const X = i => pad + i * (Wd - 2 * pad) / (hist.length - 1), Y = r => Ht - pad - (r - lo) / (hi - lo) * (Ht - 2 * pad);
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${Wd} ${Ht}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'rating-chart');
    const add = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); svg.append(e); return e; };
    add('line', { x1: 0, x2: Wd, y1: Y(1400), y2: Y(1400), stroke: '#fff3', 'stroke-dasharray': '4 4', 'vector-effect': 'non-scaling-stroke' });
    const pts = rs.map((r, i) => `${X(i)},${Y(r)}`);
    add('polygon', { points: `${X(0)},${Ht} ${pts.join(' ')} ${X(rs.length - 1)},${Ht}`, fill: '#f0c04022' });
    add('polyline', { points: pts.join(' '), fill: 'none', stroke: '#f0c040', 'stroke-width': 2.5, 'vector-effect': 'non-scaling-stroke' });
    const last = rs.at(-1), best = Math.max(...rs);
    $('profile-trend').replaceChildren(el('h3', {}, 'Rating'), svg,
      el('div', { class: 'muted', style: 'font-size:0.8rem' }, `${hist.length - 1} rated game${hist.length === 2 ? '' : 's'} · now ${last} · best ${best}`));
  } else $('profile-trend').replaceChildren();
  // PR over time (every analysed game in the filter, robots' games too).
  $('profile-trend').append(prChart(d.stats.trend ?? []));
  const h = d.stats.headToHead;
  $('profile-h2h').replaceChildren(h.length ? el('table', { class: 'ptable' },
    el('tr', {}, el('th', {}, 'Opponent'), el('th', {}, 'Games'), el('th', {}, 'Won'), el('th', {}, 'Points')),
    ...h.map(r => el('tr', {}, el('td', {}, r.name), el('td', {}, String(r.games)), el('td', {}, pct(r.wins, r.games)), el('td', {}, signed(r.points)))))
    : el('div', { class: 'muted' }, '—'));
  const games = d.games;   // already filtered by the server
  // Game cards: each player's points that game (winner's total, 0 for the
  // others), name and rating; click to open the analysis; hover shows the
  // final position.
  $('profile-games').replaceChildren(games.length ? el('div', { class: 'game-cards' }, ...games.map(g => {
    const card = el('button', { class: 'game-card', title: 'Open the analysis' },
      el('div', { class: 'gc-when muted' }, new Date(g.endedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })),
      el('div', { class: 'gc-rows' }, ...g.seats.map((x, i) => el('div', { class: 'gc-row' + (x.won ? ' won' : '') + (i === g.seat ? ' me' : '') },
        el('span', { class: 'gc-pts' + (x.points > 0 ? ' plus' : x.points < 0 ? ' minus' : '') }, `${x.points > 0 ? '+' : x.points < 0 ? '−' : ''}${Math.abs(x.points)}`),
        el('span', { class: 'log-dot', style: `background:${COLOR_MAP[x.color] ?? '#888'}` }),
        el('span', { class: 'gc-name' }, (i === g.seat ? 'You' : x.name) + (x.isRobot ? ' 🤖' : '') + (x.won ? ' 🏆' : '')),
        el('span', { class: 'gc-rating' }, x.rating != null && !x.isRobot ? String(x.rating) : ''),
        el('span', { class: 'gc-pr', title: 'PR (lower is better)' }, x.pr != null ? prText(x.pr) : '')))));
    card.addEventListener('click', () => send({ action: 'openGame', id: g.id }));
    card.addEventListener('mouseenter', () => previewGame(g));
    return card;
  })) : el('div', { class: 'muted' }, 'No games yet.'));
  if (games[0]) previewGame(games[0]);
  $('btn-more-games').style.display = historyDone || d.games.length < 30 ? 'none' : '';
  renderAccountSection();
}

const TRACK_LOOKS = [['', 'muted track'], ['solid', 'solid track'], ['deep', 'deep track'], ['outline', 'outlined track']];
const MARBLE_LOOKS = [['', 'socketed marbles'], ['classic', 'plain marbles'], ['dark', 'dark-ringed marbles'], ['white', 'white-ringed marbles']];
function applyBoardLook() {
  setBoardLook({ track: settings.boardTrack, marbles: settings.boardMarbles, theme: settings.boardTheme ?? 'midnight', finish: settings.boardFinish ?? 'glossy', palette: paletteOf(settings.palette) ?? DEFAULT_PALETTE });
  applyPaletteMap();
  applyAppTheme();
  if (gameState) drawBoard(gameState);
}
// Light / dark mode for the whole app ('auto' follows the system).
function applyAppTheme() {
  const mode = settings.appTheme ?? 'dark';
  const light = mode === 'light' || (mode === 'auto' && window.matchMedia?.('(prefers-color-scheme: light)').matches);
  document.body.classList.toggle('light', !!light && !KIOSK);
}
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => applyAppTheme());
function prefSelect(key, opts) {
  const s = el('select', {}, ...opts.map(([v, t]) => el('option', { value: v, textContent: t })));
  s.value = myPrefs[key] ?? '';
  s.addEventListener('change', () => {
    myPrefs = { ...myPrefs, [key]: s.value || undefined }; send({ action: 'setPrefs', prefs: myPrefs });

  });
  return s;
}
// Small inline editors: a value with ✎; click to edit in place.
function inlineEdit(display, makeForm) {
  const box = el('span', { class: 'inline-edit' });
  const view = () => { const pen = el('button', { class: 'icon-btn', title: 'Edit' }, '✎'); pen.addEventListener('click', () => box.replaceChildren(...makeForm(view))); box.replaceChildren(...display, pen); };
  view();
  return box;
}
function nameEditor() {
  return inlineEdit([el('b', {}, me?.name ?? '')], done => {
    const inp = el('input', { type: 'text', value: me?.name ?? '', maxLength: 20 });
    const save = () => { const n = inp.value.trim(); if (n && n !== me?.name) send({ action: 'rename', name: n }); done(); };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') done(); });
    setTimeout(() => inp.select(), 0);
    return [inp, smallBtn('Save', save, 'btn-go'), smallBtn('Cancel', done)];
  });
}
function emailEditor() {
  return inlineEdit([], done => {
    const inp = el('input', { type: 'email', value: profileData?.email ?? '', placeholder: 'you@example.com', maxLength: 200 });
    const save = () => { const e = inp.value.trim(); if (e) send({ action: 'setEmail', email: e }); done(); };
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') done(); });
    return [inp, smallBtn('Send link', save, 'btn-go'),
      ...(profileData?.email ? [smallBtn('Remove', () => { send({ action: 'clearEmail' }); done(); })] : []), smallBtn('Cancel', done)];
  });
}
function passwordEditor() {
  return inlineEdit([el('span', { class: 'muted' }, profileData?.hasPassword ? '••••••••' : 'not set')], done => {
    const cur = el('input', { type: 'password', placeholder: 'Current', maxLength: 200, autocomplete: 'current-password' });
    const nw = el('input', { type: 'password', placeholder: 'New (8+ characters)', maxLength: 200, autocomplete: 'new-password' });
    const save = () => {
      if (nw.value.length < 8) { alert('Use 8 or more characters.'); return; }
      send({ action: 'setPassword', password: nw.value, current: cur.value }); done();
    };
    return [...(profileData?.hasPassword ? [cur] : []), nw, smallBtn('Save', save, 'btn-go'), smallBtn('Cancel', done)];
  });
}
function renderAccountSection(extra) {
  const box = $('profile-account');
  const btn = (label, fn, cls = 'secondary') => { const b = el('button', { class: cls }, label); b.addEventListener('click', fn); return b; };
  const section = (title, ...kids) => el('section', { class: 'panel' }, el('h3', {}, title), ...kids);
  const row = (label, ...kids) => el('div', { class: 'set-row' }, el('div', { class: 'set-label' }, label), el('div', { class: 'set-ctl' }, ...kids));
  box.replaceChildren(
    section('Account', row('Name', nameEditor()),
      row('Email', profileData?.email ? el('span', {}, profileData.email) : el('span', { class: 'muted' }, '—'), emailEditor())),
    section('Analysis',
      row('Opens on', prefSelect('apFilter', [['', 'last used'], ['errors', 'errors only'], ['inacc', 'inaccuracies and worse'], ['all', 'all rolls']]),
        prefSelect('apPlayer', [['', 'last used'], ['me', 'my plays'], ['all', 'all players']]))),
    section('Security',
      row('Password', passwordEditor()),
      row('Devices', el('span', {}, `${profileData?.devices ?? 1} signed in`),
        ...(profileData?.devices > 1 ? [btn('Sign out the others', () => { if (confirm('Sign out every other device?')) send({ action: 'signOutOthers' }); })] : [])),
      ...(extra ? [extra] : [])),
    section('Danger zone',
      row('Account', btn('Delete account', () => {
        const c = prompt(`This deletes your account and stats for good (your past games stay in your opponents' histories, without your name). Type your name to confirm:`);
        if (c) send({ action: 'deleteAccount', confirm: c });
      }, 'secondary danger'))));
}
on('linkCode', ({ code, expiresInMin }) => renderAccountSection(el('div', {},
  el('div', { class: 'muted' }, `On your other device, open the start screen, choose "Use a link code" and enter this code within ${expiresInMin} minutes (it works once):`),
  el('div', { class: 'keybox', style: 'font-size:1.4rem;letter-spacing:2px;text-align:center' }, code))));

// A past game, opened from the history: the analysis page as a replay viewer.
on('storedGame', ({ game, report }) => {
  const mySeat = game.seats.findIndex(x => me && x.playerId === me.id);
  const last = report.rolls.at(-1)?.marbles;
  gameState = {
    players: report.players.map((p, i) => ({ index: i, name: p.name, color: p.color, arm: p.arm, isRobot: p.isRobot, marbles: last?.[i] ?? [] })),
    turnIndex: 0, phase: 'GAME_OVER', dice: null, diceUsed: [false, false], cube: null, score: null,
  };
  myPlayerIndex = mySeat >= 0 ? mySeat : 0;
  viewingStored = true;
  storedEndedAt = game.endedAt;
  analysisReport = report; apSel = -1;
  show('screen-game');
  $('win-overlay').style.display = 'none';
  initBoard($('board-canvas'));
  faceMyArm();
  openAnalysis();
  if (!report.rolls.some(r => r.analysis)) log('This game was not analysed — showing the moves only.');
});

// ---- Move feedback (robot comparison after each committed roll) ----
on('moveFeedback', fb => {
  if (fb.playerIndex !== myPlayerIndex || !settings.feedback) return;
  // A forced roll was played the only way it could be — the robot agrees.
  if (fb.forced) { pendingFeedback = { text: '✓ Coach agrees', cls: 'agree' }; return; }
  let text = fb.robotAgrees ? '✓ Coach agrees' : `Coach would play ${fb.robotMoves}`;
  if (fb.endgame) {
    text += fb.endgame.best ? ' · exact: best play'
      : ` · exact: costs +${fb.endgame.cost.toFixed(2)} turns (best ${fb.endgame.bestMoves})`;
  }
  const good = fb.robotAgrees && (!fb.endgame || fb.endgame.best);
  pendingFeedback = { text, cls: good ? 'agree' : 'differ' };
});

// ---- Post-game analysis ----
function resetAnalyzeButton() {
  const btn = $('btn-analyze');
  btn.disabled = false;
  btn.textContent = matchOver && matchGames.length > 1 ? 'Analyze Match' : 'Analyze Game';
}
// ---- Several games (a match): one report per game, by game number ----
const reports = new Map();         // game number → report
let curGame = null;                // game shown on the analysis page (null = match view)
let matchGames = [];               // finished games of this match/session: { n, score, result, winner }
let lastGameNo = null;
let matchOver = false;
const inMatch = () => !!gameState?.match;
$('btn-analyze').addEventListener('click', () => {
  if (reports.has(lastGameNo)) { showGame(lastGameNo); return; }
  const btn = $('btn-analyze');
  btn.disabled = true;
  btn.textContent = 'Analyzing…';
  if (inMatch() && matchGames.length > 1) send({ action: 'analyzeMatch' });
  else send({ action: 'analyzeGame', game: lastGameNo ?? undefined });
});
on('analysisProgress', ({ done, total, game }) => {
  if (game === waitingFor) $('ap-status').replaceChildren(el('span', {}, `Game ${game}: analysing… ${done}/${total}`));
  $('btn-analyze').textContent = matchGames.length > 1 ? `Analyzing game ${game}… ${done}/${total}` : `Analyzing… ${done}/${total}`;
});
on('analysisQueued', ({ game, ahead }) => {
  if (game === waitingFor) $('ap-status').replaceChildren(el('span', {}, `Game ${game}: queued${ahead > 0 ? ` (${ahead} ahead)` : ''}…`)); if (matchGames.length > 1) $('btn-analyze').textContent = `Game ${game} queued…`; });
on('analysisResult', ({ report, game }) => {
  const n = game ?? lastGameNo;
  reports.set(n, report);
  const btn = $('btn-analyze');
  btn.disabled = false;
  btn.textContent = matchGames.length > 1 ? 'Show Analysis' : 'Show Analysis';
  // Open the page on the first report; later games of a match just appear in the tabs.
  if (!$('game-layout').classList.contains('analysis-mode') || curGame === n || waitingFor === n) showGame(n);
  else renderGameTabs();
});
let waitingFor = null;
// Show one game's analysis (fetching it if needed), or the match view.
function showGame(n) {
  if (n === 'match') { curGame = null; openAnalysis(true); return; }
  const rep = reports.get(n);
  if (!rep) {
    waitingFor = n; send({ action: 'analyzeGame', game: n }); renderGameTabs();
    $('ap-status').replaceChildren(el('span', {}, `Game ${n}: analysing…`));
    return;
  }
  waitingFor = null;
  curGame = n;
  analysisReport = rep;
  deepening.clear(); cubeDeep.clear(); apSel = -1; apCube = null;
  openAnalysis();
}
// Tabs: Game 1 · Game 2 · … · Match (only when there is more than one game).
function renderGameTabs() {
  const box = $('ap-games');
  if (matchGames.length < 2 || viewingStored) { box.replaceChildren(); box.style.display = 'none'; return; }
  box.style.display = 'flex';
  const tab = (key, label, title) => {
    const b = el('button', { class: 'tab' + ((key === 'match' ? curGame == null : curGame === key) ? ' on' : ''), title }, label);
    b.addEventListener('click', () => showGame(key));
    return b;
  };
  box.replaceChildren(...matchGames.map(g => tab(g.n, `Game ${g.n}`,
    `${g.winner != null ? playerName(g.winner) + ' won' : ''}${g.result ? ` ${g.result.points} pt` : ''}${reports.has(g.n) ? '' : ' · not analysed yet'}`)),
    tab('match', 'Match', 'All games together'));
}
// The match view: everyone's numbers over all analysed games, and the games.
function renderMatchView() {
  const reps = matchGames.map(g => reports.get(g.n)).filter(Boolean);
  const base = reps[0];
  $('ap-status').replaceChildren(el('span', {}, `${reps.length} of ${matchGames.length} games analysed` + (reps.length < matchGames.length ? ' · open a game to analyse it' : '')));
  if (base) {
    analysisReport = { players: base.players, winner: null, rolls: reps.flatMap(r => r.rolls), cube: reps.flatMap(r => r.cube ?? []) };
    renderSummary();
    $('ap-status').prepend(el('span', {}, 'Whole match · '));
  } else $('ap-summary').replaceChildren();
  $('ap-chart').replaceChildren();
  $('ap-detail').replaceChildren();
  $('ap-moves').replaceChildren(...matchGames.map(g => {
    const row = el('div', { class: 'ap-row', style: 'grid-template-columns: 5em 1fr auto' },
      el('span', {}, `Game ${g.n}`),
      el('span', {}, `${g.winner != null ? playerName(g.winner) + ' won' : ''}${g.result ? ` · ${g.result.points} pt${g.result.points === 1 ? '' : 's'}${g.result.baggro ? ' (baggro)' : g.result.aggro ? ' (aggro)' : g.result.dropped ? ' (drop)' : ''}` : ''}${g.score ? ` · ${g.score.join('–')}` : ''}`),
      el('span', { class: 'muted' }, reports.has(g.n) ? 'open ›' : 'analyse ›'));
    row.addEventListener('click', () => showGame(g.n));
    return row;
  }));
}

// ---- Analysis page ----
// Every roll of the game in a list; the board shows the position of the
// selected roll, or the result of one of its options. Rolls with one way to
// play (or none) are correct by definition; the others were rolled out.
let analysisReport = null;
let apSel = -1;          // selected roll index
let apOpt = null;        // selected option index within the roll, or null = position before the roll
const SEV_LABEL = { error: 'Error', blunder: 'Blunder' };
const pts = x => (100 * x).toFixed(1);
// Everything evaluative is shown in equity: decimals of the stake (losing a
// game = 1.0). A move's win-chance loss x is 2x in equity.
const eqOf = x => (2 * x).toFixed(3);
const eqv = x => x.toFixed(3);
const pctTxt = x => `${Math.round(100 * x)}%`;
const colorVar = c => `var(--${dc(c)})`;


// PR (performance rating, as in XG / Galaxy): 500 × equity lost per decision,
// lower is better. Titles only from an average over 10+ analysed games; the
// bands are set against the robot (≈ PR 3.5 over many games).
const PR_TITLES = [[3.5, 'World Class'], [5, 'Expert'], [7.5, 'Advanced'], [11, 'Intermediate'], [16, 'Casual'], [Infinity, 'Beginner']];
const prTitle = pr => PR_TITLES.find(([max]) => pr < max)[1];
const prText = pr => (pr == null ? '—' : pr.toFixed(1));
// The analysis is still settling: estimates waiting to be played out.
const analysisPending = () => deepening.size > 0 || (analysisReport?.cube ?? []).some(c => c.pending);
function playerStats(rep, pi) {
  const rolls = rep.rolls.filter(r => r.pi === pi);
  const choices = rolls.filter(r => r.analysis);
  const sev = k => choices.filter(r => r.analysis.severity === k).length;
  // Every loss beyond the rollout noise counts, however small (a difference
  // inside the noise counts as 0; instant evaluations have no noise).
  const lost = choices.reduce((s, r) => s + (r.analysis.loss > 1.96 * (r.analysis.se ?? 0) ? r.analysis.loss : 0), 0);
  const cube = cubeStats(rep, pi);
  // One game, one score: moves and cube decisions together, in equity
  // (a move's win-chance loss x is 2x equity; cube losses already are).
  const moveEq = 2 * lost;
  const decisions = choices.length + cube.cubeN;
  const eqLost = moveEq + cube.cubeLost;
  const eqRate = decisions ? eqLost / decisions : 0;
  return {
    rolls: rolls.length, forced: rolls.length - choices.length, choices: choices.length,
    agree: choices.filter(r => r.analysis.robotAgrees).length,
    moveError: sev('error'), moveBlunder: sev('blunder'), moveEq,
    error: sev('error') + cube.cubeError, blunder: sev('blunder') + cube.cubeBlunder,
    decisions, eqLost, eqRate, pr: decisions ? 500 * eqRate : null,
    // Dice: luck (equity the rolls gave against average rolls).
    luck: rolls.some(r => r.luck != null) ? rolls.reduce((x, r) => x + (r.luck ?? 0), 0) : null,
    ...cube,
  };
}
function cubeStats(rep, pi) {
  const mine = (rep.cube ?? []).filter(c => c.pi === pi && c.analysis && !c.analysis.skip);
  const bad = mine.filter(c => c.analysis.severity !== 'ok');
  return { cubeN: mine.length, cubeError: bad.filter(c => c.analysis.severity === 'error').length,
    cubeBlunder: bad.filter(c => c.analysis.severity === 'blunder').length,
    // Every wrong cube action that isn't a close call counts, per unit of cube.
    cubeLost: mine.filter(c => !c.analysis.close && c.analysis.played !== c.analysis.best)
      .reduce((x, c) => x + (c.analysis.lossNorm ?? c.analysis.loss), 0), cubePending: (rep.cube ?? []).some(c => c.pi === pi && c.pending) };
}

// A small "?" whose explanation shows on hover, or on tap (touch screens).
const help = tip => {
  const h = el('span', { class: 'help', title: tip }, '?');
  h.addEventListener('click', e => {
    e.stopPropagation();
    const open = h.nextElementSibling?.classList.contains('help-tip');
    if (open) h.nextElementSibling.remove(); else h.after(el('span', { class: 'help-tip' }, tip));
  });
  return h;
};
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'style') e.style.cssText = v; else if (k.startsWith('data-')) e.setAttribute(k, v); else e[k] = v;
  }
  for (const c of kids) e.append(c);
  return e;
}

function loadApView() { try { return JSON.parse(localStorage.getItem('apView') ?? '{}'); } catch { return {}; } }
const apSession = {};
function saveApView() { apSession.filter = $('ap-filter').value; apSession.player = $('ap-player').value; try { localStorage.setItem('apView', JSON.stringify({ filter: $('ap-filter').value, player: $('ap-player').value })); } catch {} }
for (const id of ['ap-filter', 'ap-player']) $(id).addEventListener('change', saveApView);
function openAnalysis(matchView = false) {
  $('game-layout').classList.add('analysis-mode');
  $('analysis-panel').style.display = 'flex';
  renderGameTabs();
  if (matchView) { renderMatchView(); return; }
  const rep = analysisReport;
  if (!rep) return;
  $('btn-ap-dice').style.display = rep.dice ? '' : 'none';
  renderSummary();

  const sel = $('ap-player');
  sel.replaceChildren(el('option', { value: 'all', textContent: 'All players' }),
    ...rep.players.map((p, i) => el('option', { value: String(i), textContent: p.name })));
  // Default view: my own errors.
  const analysed = rep.rolls.some(r => r.analysis);
  if (myPlayerIndex != null && rep.players[myPlayerIndex]) { sel.value = String(myPlayerIndex); $('ap-filter').value = analysed ? 'errors' : 'all'; }
  else { sel.value = 'all'; $('ap-filter').value = 'all'; }
  // Sticky: once chosen, the filter and player stay across games (and visits).
  // This session's choice, else the account's preference, else the last choice in this browser.
  const last = loadApView();
  const filter = apSession.filter ?? myPrefs.apFilter ?? last.filter;
  const player = apSession.player ?? (myPrefs.apPlayer === 'all' ? 'all' : myPrefs.apPlayer === 'me' && myPlayerIndex != null ? String(myPlayerIndex) : null) ?? last.player;
  if (filter) $('ap-filter').value = filter;
  if (player && [...sel.options].some(o => o.value === player)) sel.value = player;
  drawChart();
  renderMoveList();
  const firstErr = rep.rolls.findIndex(r => r.pi === myPlayerIndex && r.analysis && r.analysis.severity !== 'ok');
  selectRoll(firstErr >= 0 ? firstErr : 0);
}

// How much work is behind the report: estimates vs played-out decisions.
let playingOutAll = false;
$('btn-ap-dice').addEventListener('click', async () => {
  const r = await verifyDice(analysisReport ?? {});
  toastAnywhere(r.ok ? `✓ All ${r.n} rolls match the dice fixed before the game` : `✗ ${r.why}`);
});
// ---- Provably fair dice: re-derive every roll from the revealed seed ----
// Same rule as the server (src/GameManager.js diceFromSeed): roll k = the first
// two bytes below 252 of HMAC-SHA256(seed, "k"), each 1 + byte mod 6.
const hexBytes = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const bytesHex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function verifyDice(rep) {
  const d = rep.dice;
  if (!d?.seed || !crypto?.subtle) return { ok: false, why: 'No dice record for this game.' };
  const seed = hexBytes(d.seed);
  if (bytesHex(await crypto.subtle.digest('SHA-256', seed)) !== d.commit) return { ok: false, why: 'The seed does not match the fingerprint shown at the start.' };
  const key = await crypto.subtle.importKey('raw', seed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  for (let k = 0; k < rep.rolls.length; k++) {
    const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(k))));
    const out = [];
    for (const byte of h) { if (byte < 252) out.push(1 + (byte % 6)); if (out.length === 2) break; }
    const want = out[0] >= out[1] ? out : [out[1], out[0]], got = rep.rolls[k].dice;
    if (got[0] !== want[0] || got[1] !== want[1]) return { ok: false, why: `Roll ${k + 1} doesn't match (played ${got.join('-')}, seed gives ${want.join('-')}).` };
  }
  return { ok: true, n: rep.rolls.length };
}
function renderStatus() {
  const rep = analysisReport;
  if (!rep) return;
  const dec = rep.rolls.filter(r => r.analysis);
  const played = dec.filter(r => !r.analysis.estimate);
  const games = played.reduce((s, r) => s + r.analysis.options.reduce((x, o) => x + (o.n ?? 0), 0), 0);
  const cubeGames = (rep.cube ?? []).reduce((s, c) => s + (c.analysis?.n ?? 0), 0);
  const parts = [`${dec.length} decisions`, `${dec.length - played.length} estimated`,
    `${played.length} played out (${(games + cubeGames).toLocaleString()} games)`];
  if (deepening.size) parts.push(`${deepening.size} being checked`);
  // Clocks: the quick pass, the base play-outs, Play out all.
  const t = rep.timing ?? {}, clock = ms => ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}`;
  const tp = [];
  if (t.quickMs != null) tp.push(`quick ${clock(t.quickMs)}`);
  if (t.playoutMs != null) tp.push(`play-outs ${clock(t.playoutMs)}`);
  else if (apPhase.playout) tp.push(`play-outs running ${clock(Date.now() - apPhase.playout)}`);
  if (t.playOutAllMs != null) tp.push(`play out all ${clock(t.playOutAllMs)}`);
  else if (apPhase.all) tp.push(`play out all running ${clock(Date.now() - apPhase.all)}`);
  if (tp.length) parts.push('⏱ ' + tp.join(' · '));
  const kids = [el('span', { title: 'Estimated = judged instantly by the formula (one roll ahead). Played out = options played to the end many times.' }, parts.join(' · '))];
  if (!viewingStored && (dec.some(r => (r.analysis.level ?? 0) < 2) || (rep.cube ?? []).some(c => c.analysis && !c.analysis.exact && !c.analysis.skip && (c.analysis.level ?? 0) < 1))) {
    const b = el('button', { class: 'secondary', title: 'Play out every move and cube decision at the deep level (minutes; runs in the background)' },
      playingOutAll ? 'Playing out all…' : 'Play out all');
    b.disabled = playingOutAll;
    b.addEventListener('click', () => { send({ action: 'playOutAll', game: curGame ?? undefined }); });
    kids.push(b);
  }
  $('ap-status').replaceChildren(...kids);
}
on('playOutAll', ({ running, game, started, timing }) => {
  if (game != null && game !== curGame) return;
  playingOutAll = running;
  if (started) apPhase.all = Date.now();
  if (!running) { apPhase.all = null; if (timing && analysisReport) analysisReport.timing = timing; }
  renderStatus();
});
// Analysis clocks (client-side tick while something runs).
const apPhase = { playout: null, all: null };
on('analysisPhase', ({ game, phase }) => { if (game != null && game !== curGame) return; if (phase === 'playout') apPhase.playout = Date.now(); renderStatus(); });
on('analysisTiming', ({ game, timing }) => {
  const rep = reports.get(game) ?? (game === curGame ? analysisReport : null);
  if (rep) rep.timing = timing;
  if (game == null || game === curGame) { apPhase.playout = null; renderStatus(); }
});
setInterval(() => { if ((apPhase.playout || apPhase.all) && $('game-layout').classList.contains('analysis-mode')) renderStatus(); }, 1000);

// Hover text splitting a combined number into moves and cube.
function cubeSplit(s, f) { return (analysisReport?.cube ?? []).length ? f(s) : ''; }

function renderSummary() {
  renderStatus();
  const rep = analysisReport;
  // Summary table, one column per player.
  const stats = rep.players.map((_, i) => playerStats(rep, i));
  const head = el('tr', {}, el('th'), ...rep.players.map((p, i) =>
    el('th', { title: p.name }, el('span', { class: 'aph' }, el('span', { class: 'log-dot', style: `background:${colorVar(p.color)}` }),
      el('span', { class: 'aph-name' }, p.name), rep.winner === i ? el('span', { class: 'aph-win' }, '🏆') : ''))));
  const row = (label, f, title) => el('tr', title ? { title } : {}, el('td', {}, label), ...stats.map(s => el('td', {}, f(s))));
  const table = el('table', {}, el('thead', {}, head), el('tbody', {},
    row('PR', s => analysisPending() ? el('span', { class: 'muted', title: 'Waiting for the play-outs' }, '…')
      : el('span', {}, el('b', {}, prText(s.pr)), s.pr != null && s.decisions >= 15 ? el('span', { class: 'pr-title' }, ' ' + prTitle(s.pr)) : ''),
      'Performance rating: 500 × equity lost per decision (lower is better); a title for this game once there are 15+ real decisions'),
    row('Luck', s => s.luck == null ? '…' : el('span', { class: s.luck >= 0 ? 'luck-plus' : 'luck-minus' }, `${s.luck >= 0 ? '+' : '−'}${eqv(Math.abs(s.luck))}`),
      'What the dice were worth: the equity each roll gave compared with an average roll from the same position, added up (+ lucky, − unlucky)'),
    row('Equity lost', s => el('span', { title: cubeSplit(s, x => `${eqv(x.moveEq)} on moves, ${eqv(x.cubeLost)} on the cube`) }, eqv(s.eqLost)),
      'Total over the game, moves and cube together'),
    row('Errors / Blunders', s => el('span', { title: cubeSplit(s, x => `moves ${x.moveError} / ${x.moveBlunder}, cube ${x.cubeError} / ${x.cubeBlunder}`) },
      el('span', { class: s.error ? 'sev-error' : '' }, String(s.error)), ' / ',
      el('span', { class: s.blunder ? 'sev-blunder' : '' }, String(s.blunder)), s.cubePending ? ' …' : ''),
      'Moves and cube decisions together. Error: 0.06–0.20 equity lost. Blunder: 0.20 or more'),
  ));
  $('ap-summary').replaceChildren(table);
}

// ---- Go deeper on one decision ----
const LEVEL_NAMES = ['instant', 'checked', 'deep', 'deepest'];
const deepening = new Set();       // roll indexes being redone
function analyzeDeeper(idx) {
  if (labOn) return;
  const a = analysisReport?.rolls[idx]?.analysis;
  if (!a || (a.level ?? 0) >= LEVEL_NAMES.length - 1 || deepening.has(idx)) return;
  send({ action: 'analyzeDeeper', idx, game: curGame ?? undefined });
}
const deepQueued = new Set();       // Go deeper requests waiting for the base analysis
on('analysisDeepening', ({ idx, game, queued }) => {
  if (game != null && game !== curGame) return;
  deepening.add(idx);
  if (queued) deepQueued.add(idx); else deepQueued.delete(idx);
  if ($('game-layout').classList.contains('analysis-mode')) { renderMoveList(); renderStatus(); renderSummary(); }
  if (idx === apSel) selectRoll(apSel, apOpt === 'played' || apOpt === 'before' ? apOpt : null);
});
on('cubeUpdate', ({ i, analysis, failed, game }) => {
  const rep0 = reports.get(game ?? curGame);
  if (game != null && game !== curGame) { const c0 = rep0?.cube?.[i]; if (c0) { c0.analysis = analysis; c0.pending = false; } return; }
  cubeDeep.delete(i);
  if (failed) log('Deeper cube analysis failed — try again.');
  const c = analysisReport?.cube?.[i];
  if (!c) return;
  c.analysis = analysis; c.pending = false;
  if (!$('game-layout').classList.contains('analysis-mode')) return;
  renderSummary();
  renderMoveList();
  if (apCube === i) selectCube(i); else drawChart();
});
on('cubeFeedback', ({ playerIndex, text, agrees, turn }) => {
  if (playerIndex !== myPlayerIndex || !settings.feedback) return;
  const line = log(`↳ cube: ${text}`, null, `log-feedback ${agrees ? 'agree' : 'differ'}`);
  // Worked out in the background, so it can arrive after the game moved on:
  // put it where the decision was made (before that turn's first roll).
  if (turn != null) {
    const later = [...$('game-log').querySelectorAll('[data-turn]')].find(e => +e.dataset.turn >= turn);
    if (later) later.before(line);
  }
});

on('analysisUpdate', ({ idx, analysis, failed, game }) => {
  if (game != null && game !== curGame) { const r0 = reports.get(game)?.rolls?.[idx]; if (r0) r0.analysis = analysis; return; }
  deepening.delete(idx); deepQueued.delete(idx);
  if (!analysisReport?.rolls[idx]) return;
  analysisReport.rolls[idx].analysis = analysis;
  if (!$('game-layout').classList.contains('analysis-mode')) return;
  renderSummary();
  renderMoveList();
  if (idx === apSel) selectRoll(apSel, typeof apOpt === 'number' ? null : apOpt);
  else drawChart();
  if (failed) log('Deeper analysis failed — try again.');
});

function closeAnalysis() {
  $('game-layout').classList.remove('analysis-mode');
  $('analysis-panel').style.display = 'none';
  if (labOn) { leaveLab(); return; }
  if (viewingStored) {
    viewingStored = false; gameState = null; analysisReport = null;
    show('screen-profile');
    return;
  }
  resizeBoard();
  if (gameState) drawBoard(gameState);
}
$('btn-close-analysis').addEventListener('click', closeAnalysis);
$('ap-filter').addEventListener('change', renderMoveList);
$('ap-player').addEventListener('change', renderMoveList);

// The move list: rolls, with each cube decision just before the roll it
// preceded. Items: { type: 'roll', r, idx } | { type: 'cube', c }.
function visibleItems() {
  const f = $('ap-filter').value, who = $('ap-player').value;
  // Skipped no-doubles (nowhere near the window) only show under "All rolls".
  const cubeOk = c => (c.analysis?.skip !== true || f === 'all') && (who === 'all' || c.pi === Number(who)) &&
    (f === 'all' || f === 'choices' || (f === 'errors' && c.analysis && c.analysis.severity !== 'ok')
      || (f === 'inacc' && c.analysis && (c.analysis.severity !== 'ok' || cubeInaccuracy(c.analysis))));
  const cubes = (analysisReport.cube ?? []).filter(cubeOk);
  const out = [];
  let k = 0;
  for (const it of visibleRolls()) {
    while (k < cubes.length && cubes[k].rollIdx <= it.idx) out.push({ type: 'cube', c: cubes[k++] });
    out.push({ type: 'roll', ...it });
  }
  while (k < cubes.length) out.push({ type: 'cube', c: cubes[k++] });
  return out;
}
const itemKey = it => (it.type === 'cube' ? 'c' + it.c.i : 'r' + it.idx);
let apCube = null;                 // selected cube decision (index into report.cube), or null

function visibleRolls() {
  const f = $('ap-filter').value, who = $('ap-player').value;
  return analysisReport.rolls.map((r, idx) => ({ r, idx })).filter(({ r }) =>
    (who === 'all' || r.pi === Number(who)) &&
    (f === 'all' || (f === 'choices' && r.analysis) || (f === 'errors' && r.analysis && r.analysis.severity !== 'ok')
      || (f === 'inacc' && r.analysis && (r.analysis.severity !== 'ok' || isInaccuracy(r.analysis)))));
}

// Inaccuracy: a real loss (clear of the noise, at least 0.01 equity) below the error threshold.
const isInaccuracy = a => a && a.severity === 'ok' && 2 * a.loss >= 0.01 && a.loss > 1.96 * (a.se ?? 0);
const cubeInaccuracy = a => a && !a.skip && a.severity === 'ok' && !a.close && a.played !== a.best && a.lossNorm >= 0.01;
// Severity as a coloured dot (as in Galaxy); the details are in its tooltip.
function badgeFor(r, idx) {
  const dot = (cls, title) => el('span', { class: `sev-dot ${cls}`, title });
  if (deepening.has(idx)) return dot('pending', deepQueued.has(idx) ? 'Queued: starts when the base analysis finishes' : 'Being played out…');
  if (!r.analysis) return dot('none', r.played === '--' ? 'No legal move' : 'Only one way to play');
  const a = r.analysis;
  if (a.severity === 'ok' && a.loss >= 0.03) return dot('unclear', `Maybe −${eqOf(a.loss)}, within the noise (± ${eqOf(1.96 * a.se)}); go deeper (+) to settle it`);
  if (isInaccuracy(a)) return dot('inacc', `Inaccuracy: −${eqOf(a.loss)}`);
  if (a.severity === 'ok') return dot('none', a.loss > 0 ? `Within the noise (−${eqOf(a.loss)} ± ${eqOf(1.96 * a.se)})` : 'Best play');
  return dot(a.severity, `${SEV_LABEL[a.severity]}: −${eqOf(a.loss)} (± ${eqOf(1.96 * a.se)})`);
}

function renderMoveList() {
  const rep = analysisReport;
  const box = $('ap-moves');
  // Cube decisions sit on the roll that follows them, as a small cube (like
  // backgammon apps); only one with no roll after it (a drop) gets its own row.
  const list = [];
  for (const it of visibleItems()) {
    const prev = list.at(-1);
    if (it.type === 'roll' && prev?.type === 'cube' && prev.c.rollIdx === it.idx) {
      const cubes = [];
      while (list.at(-1)?.type === 'cube' && list.at(-1).c.rollIdx === it.idx) cubes.unshift(list.pop().c);
      list.push({ ...it, cubes });
    } else list.push(it);
  }
  box.replaceChildren(...list.map(it => {
    if (it.type === 'cube') return cubeRow(it.c);
    const { r, idx } = it;
    const p = rep.players[r.pi];
    const rowEl = el('div', { class: 'ap-row' + (idx === apSel && apCube == null ? ' sel' : ''), title: p.name },
      el('span', { class: 'turn' }, `${r.turn}.`),
      el('span', { class: 'log-dot', style: `background:${colorVar(p.color)}` }),
      el('span', { class: 'mini-dice' }, ...r.dice.map(d => el('span', { class: 'mini-die', style: `--die-color:${colorVar(p.color)}` }, String(d)))),
      el('span', { class: 'play' }, r.played, ...cubeGroups(it.cubes ?? []).map(inlineCube).filter(Boolean)),
      badgeFor(r, idx));
    rowEl.dataset.idx = idx;
    rowEl.dataset.key = 'r' + idx;
    if (it.cubes) rowEl.dataset.cubes = it.cubes.map(c => 'c' + c.i).join(' ');
    rowEl.addEventListener('click', () => selectRoll(idx));
    return rowEl;
  }));
  if (!list.length) box.append(el('div', { class: 'muted', style: 'padding:6px' }, 'Nothing to show.'));
}

// Draw a position; with `movedFrom` (the position before the roll), arrows
// show which marbles moved where, and red dashed arrows show bumped marbles.
// `steps` (one per die: { marbleId, from, to, die }) draws one arrow per die,
// numbered with the die; without steps, one arrow per marble that moved.
function showPosition(marbles, movedFrom, mover, steps) {
  if (!gameState || !marbles) return;
  resizeBoard();
  const gs = { ...gameState, players: gameState.players.map((p, i) => ({ ...p, marbles: marbles[i] ?? p.marbles })) };
  drawBoard(gs, { instantHub: true });
  if (movedFrom) {
    const moves = [];
    marbles.forEach((ms, pi) => ms.forEach((m, k) => {
      const o = movedFrom[pi]?.[k];
      if (!o || JSON.stringify(o) === JSON.stringify(m)) return;
      if (pi === mover && steps?.length) return;         // drawn die by die below
      moves.push({ from: o, to: m, playerIndex: pi, bumped: pi !== mover });
    }));
    for (const st of steps ?? []) {
      moves.push({ from: { ...st.from, id: st.marbleId }, to: { ...st.to, id: st.marbleId }, playerIndex: mover, label: st.die });
    }
    drawMoveArrows(moves);
  }
}

// The position after roll i was played = the position at the next roll.
function afterOf(i) { return analysisReport.rolls[i]?.after ?? analysisReport.rolls[i + 1]?.marbles ?? null; }

function diceEl(dice, color) {
  return el('span', { class: 'ap-dice' }, ...dice.map(d =>
    el('span', { class: 'die small', style: `--die-color:${colorVar(color)}` }, String(d))));
}

// ---- Cube decisions on the analysis page ----
const CUBE_ACTION = { double: a => (a ? 'Doubles' : 'No double'), take: a => (a ? 'Takes' : 'Drops') };
const cubeDeep = new Set();        // cube decisions being redone deeper
function cubeBadge(c) {
  const a = c.analysis, dot = (cls, title) => el('span', { class: `sev-dot ${cls}`, title });
  if (!a || cubeDeep.has(c.i)) return dot('pending', 'Being worked out…');
  if (a.skip) return dot('none', 'Not near a double: not analysed (click to analyse anyway)');
  if (a.severity === 'ok') return cubeInaccuracy(a) ? dot('inacc', `Inaccuracy: −${eqv(a.loss)}`) : dot(a.close ? 'unclear' : 'none', a.close ? 'Close call' : 'Right decision');
  return dot(a.severity, `${a.label ?? SEV_LABEL[a.severity]}: −${eqv(a.loss)}`);
}
function analyzeDeeperCube(i) {
  const c = analysisReport?.cube?.[i];
  if (!c || viewingStored || cubeDeep.has(i) || c.analysis?.exact) return;
  send({ action: 'analyzeDeeperCube', i, game: curGame ?? undefined });
}
on('cubeDeepening', ({ i, game }) => {
  if (game != null && game !== curGame) return;
  cubeDeep.add(i);
  if (!$('game-layout').classList.contains('analysis-mode')) return;
  renderMoveList();
  if (apCube === i) selectCube(i);
});
// A cube decision on its roll's row: a small cube with the value at stake,
// red for a blunder, amber for an error. Plain right no-doubles aren't shown.
// A double and its answer are one event: group them (one cube on the row).
function cubeGroups(cubes) {
  const out = [];
  for (const c of cubes) {
    const prev = out.at(-1);
    if (prev && c.kind === 'take' && prev.some(x => x.kind === 'double' && x.action)) prev.push(c); else out.push([c]);
  }
  return out;
}
const SEV_RANK = { ok: 0, error: 1, blunder: 2 };
function inlineCube(group) {
  const shown = group.filter(c => {
    const a = c.analysis;
    return c.action || (a && !a.skip && a.severity !== 'ok') || cubeInaccuracy(a) || apCube === c.i;
  });
  if (!shown.length) return null;
  const sevOf = c => (c.analysis && !c.analysis.skip ? c.analysis.severity : 'ok');
  const worst = shown.reduce((w, c) => (SEV_RANK[sevOf(c)] > SEV_RANK[sevOf(w)] ? c : w), shown[0]);
  const line = c => {
    const a = c.analysis, p = analysisReport.players[c.pi];
    const what = CUBE_ACTION[c.kind](c.action) + (c.kind === 'double' && c.action ? ` to ${c.v * 2}` : '');
    return `${p.name}: ${what}` + (!a ? ' (being worked out)' : sevOf(c) !== 'ok' ? ` — ${a.label ?? SEV_LABEL[a.severity]}, −${eqv(a.loss)}` : a.close ? ' (close)' : ' ✓');
  };
  const top = group[0];
  const b = el('span', { class: 'cube-ico inline' + (sevOf(worst) !== 'ok' ? ' ' + sevOf(worst) : '') + (group.some(c => apCube === c.i) ? ' sel' : ''),
    title: shown.map(line).join('\n') + '\nclick for details' },
    String(top.kind === 'double' && !top.action ? top.v : top.v * 2));
  b.dataset.key = 'c' + worst.i;
  for (const c of group) b.dataset['k' + c.i] = '1';
  b.addEventListener('click', e => { e.stopPropagation(); selectCube((sevOf(worst) !== 'ok' ? worst : top).i); });
  return b;
}
function cubeRow(c) {
  const p = analysisReport.players[c.pi];
  const verb = c.kind === 'double' ? (c.action ? `doubles to ${c.v * 2}` : "doesn't double") : (c.action ? 'takes' : 'drops');
  const label = `${p.name} ${verb}`;
  const rowEl = el('div', { class: 'ap-row cube-row' + (apCube === c.i ? ' sel' : ''), title: `${p.name}: cube decision` },
    el('span', { class: 'turn' }, `${c.turn}.`),
    el('span', { class: 'log-dot', style: `background:${colorVar(p.color)}` }),
    el('span', { class: 'cube-ico', title: `Cube at ${c.v}` }, String(c.v)),
    el('span', { class: 'play' }, label),
    cubeBadge(c));
  rowEl.dataset.key = 'c' + c.i;
  rowEl.addEventListener('click', () => selectCube(c.i));
  return rowEl;
}
function markSelected(key) {
  for (const rowEl of $('ap-moves').children) rowEl.classList.toggle('sel', rowEl.dataset.key === key || (rowEl.dataset.cubes ?? '').split(' ').includes(key));
  for (const b of $('ap-moves').querySelectorAll('.cube-ico.inline')) b.classList.toggle('sel', b.dataset.key === key || (key?.startsWith('c') && b.dataset['k' + key.slice(1)] === '1'));
  $('ap-moves').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function selectCube(i) {
  const rep = analysisReport;
  const c = rep?.cube?.[i];
  if (!c) return;
  apCube = i; apSel = Math.min(c.rollIdx, rep.rolls.length - 1); apOpt = null;
  markSelected('c' + i);
  drawChart();
  const p = rep.players[c.pi];
  const a = c.analysis;
  const kids = [el('div', { class: 'ap-title' }, el('span', { class: 'cube-ico big' }, String(c.v)),
    el('b', {}, `Turn ${c.turn} · ${p.name}`), el('span', { class: 'muted' }, ` ${CUBE_ACTION[c.kind](c.action).toLowerCase()} (cube at ${c.v})`))];
  if (!a) kids.push(el('div', { class: 'muted' }, '…'));
  else if (a.skip) kids.push(el('div', { class: 'muted' }, `Not near a double (${a.p != null ? (100 * a.p).toFixed(0) + '%' : '<60%'}) — skipped`));
  else {
    const isDouble = c.kind === 'double';
    kids.push(el('div', { class: 'ap-opt head' }, el('span', {}, 'Decision'), el('span'), el('span', { class: 'num', title: 'Equity: expected stake won (+) or lost (−), at this cube' }, 'Equity'),
      el('span', { class: 'num' }, 'vs best')));
    // A double is worth the lower of take and drop (the opponent's best answer):
    // that row carries the double's tags.
    const dblKey = isDouble ? (a.options[1].eq <= a.options[2].eq ? 'dt' : 'dp') : null;
    // The value of each choice: no double vs double (= the opponent's better
    // answer); take vs drop. Its gap to the best choice is the "vs best" column.
    const valueOf = o => (isDouble ? (o.key === 'nd' ? o.eq : o.key === dblKey ? o.eq : null) : o.eq);
    const bestVal = Math.max(...a.options.map(valueOf).filter(v => v != null));
    for (const o of a.options) {
      const side = o.key === 'nd' ? 'no double' : o.key === dblKey ? 'double' : null;
      const bestHere = isDouble ? side != null && a.best === side : o.key === a.best;
      const playedHere = isDouble ? side != null && a.played === side : o.key === a.played;
      const tag = [bestHere ? 'best' : '', playedHere ? 'played' : ''].filter(Boolean).join(' · ');
      kids.push(el('div', { class: 'ap-opt' + (bestHere ? ' best-opt' : '') + (playedHere && !bestHere ? ' played-wrong' : '') }, el('span', {}, o.label, el('span', { class: 'tags' }, tag)), el('span'),
        el('span', { class: 'num' }, (o.eq > 0 ? '+' : '') + eqv(o.eq)),
        el('span', { class: 'num' }, valueOf(o) == null ? '' : bestVal - valueOf(o) > 0.0005 ? `−${eqv(bestVal - valueOf(o))}` : '')));
    }
    kids.push(el('div', { class: 'fact' }, `${p.name} ${(100 * a.p).toFixed(1)}%` +
      (a.aggroWin || a.aggroLoss ? ` (aggro ${(100 * a.aggroWin).toFixed(1)}% / ${(100 * a.aggroLoss).toFixed(1)}%)` : '') +
      (a.exact ? ' · exact' : '')));
    const verdict = a.severity !== 'ok' ? `${a.label ?? SEV_LABEL[a.severity]}: −${eqv(a.loss)}`
      : a.close ? 'Close' : '✓';
    kids.push(el('div', { class: 'muted' }, verdict + (a.match ? ` · ${isDouble ? a.match.a : a.match.b}-away / ${isDouble ? a.match.b : a.match.a}-away` : ''),
      help((a.match ? `Match equity in game units (EMG), from ${p.name}'s side.` : `Equity at cube ${c.v}, from ${p.name}'s side; losing a game at cube 1 = −1.`)
        + (isDouble ? ' A double is worth the lower of take and drop.' : '') + ' Janowski model, cube efficiency 0.68.'
        + (a.exact ? ' Chances exact (duel table).' : ` Chances from ${a.n} played-out games.`))));
  }
  // Depth, and going deeper (more games; or analyse a skipped no-double anyway).
  if (a && !a.exact) {
    const depth = el('div', { class: 'ap-depth' }, el('span', { class: 'muted' }, a.skip ? 'Not analysed' : `Depth: ${a.n} games`));
    const LV = [400, 1600, 6400];
    const next = a.skip ? LV[0] : LV[(a.level ?? 0) + 1];
    if (cubeDeep.has(i)) depth.append(el('span', { class: 'muted' }, ' · going deeper…'));
    else if (next && !viewingStored) {
      const b = el('button', { class: 'secondary ap-view', title: 'Redo this cube decision with more games (+)' },
        a.skip ? `Analyse anyway (${next} games)` : `Go deeper (+) → ${next.toLocaleString()} games`);
      b.addEventListener('click', () => analyzeDeeperCube(i));
      depth.append(b);
    }
    kids.push(depth);
  }
  $('ap-detail').replaceChildren(...kids);
  showPosition(c.marbles);
}

// Copying from a decision: the options table comes out as aligned columns
// (the cells are separate spans, which a plain copy runs together).
$('ap-detail').addEventListener('copy', e => {
  const sel = getSelection();
  if (!sel || sel.isCollapsed) return;
  const lines = [];
  for (const node of $('ap-detail').children) {
    if (!sel.containsNode(node, true)) continue;
    if (node.classList.contains('ap-opt')) {
      const [first, ...nums] = [...node.children].map(c => c.textContent.trim());
      lines.push(first.padEnd(30) + nums.map(n => n.padStart(9)).join(''));
    } else lines.push(node.innerText.trim());
  }
  e.clipboardData.setData('text/plain', lines.filter(Boolean).join('\n'));
  e.preventDefault();
});
function selectRoll(idx, opt = null) {
  if (labOn) setTimeout(labRender, 0);
  const rep = analysisReport;
  if (!rep || idx < 0 || idx >= rep.rolls.length) return;
  apSel = idx; apOpt = opt; apCube = null;
  const r = rep.rolls[idx];
  markSelected('r' + idx);
  $('ap-moves').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  drawChart();

  const p = rep.players[r.pi];
  const box = $('ap-detail');
  const after = afterOf(idx);
  // Views: 'before' (just rolled), 'played' (what was played, with arrows), or an option index.
  const view = opt ?? (after ? 'played' : 'before');
  apOpt = view;
  const title = el('div', { class: 'ap-title' }, diceEl(r.dice, p.color),
    el('b', {}, `Turn ${r.turn} · ${p.name}`), el('span', { class: 'muted' }, ` played ${r.played}`));
  const viewBtn = (key, label, tip) => {
    const b = el('button', { class: 'secondary ap-view' + (view === key ? ' on' : ''), title: tip }, label);
    b.addEventListener('click', () => selectRoll(idx, key));
    return b;
  };
  const kids = [title, el('div', { class: 'ap-views' },
    viewBtn('before', 'Before', 'The board right after the roll, before moving (B)'),
    ...(after ? [viewBtn('played', 'Played', 'What was played: arrows show who moved where (P)')] : []))];
  if (!r.analysis) {
    kids.push(el('div', { class: 'muted' }, r.played === '--' ? 'No legal move — nothing to decide.'
      : 'Only one way to play this roll — correct by definition.'));
  } else {
    const a = r.analysis;
    kids.push(el('div', { class: 'ap-opt head' },
      el('span', {}, 'Options (click to see on the board)'),
      el('span', { class: 'num', title: 'Chance an opponent can hit one of these marbles with their next roll' }, 'Hit'),
      el('span', { class: 'num', title: a.valued === 'match' ? 'Equity at this match score, in game units (EMG): what each ending (single, aggro, baggro) is worth to the match'
        : a.valued === 'money' ? 'Equity: points expected per unit of cube, counting aggros (2) and baggros (3)' : 'Equity: 2 × win chance − 1' }, a.valued === 'match' ? 'EMG' : 'Equity'),
      el('span', { class: 'num' }, 'vs best')));
    a.options.forEach((o, k) => {
      const tags = [k === 0 && 'best', o.played && 'played', o.robot && 'coach'].filter(Boolean).join(' · ');
      const cls = o.played ? (a.severity === 'ok' ? ' good' : ` ${a.severity}`) : '';
      const line = el('div', { class: 'ap-opt' + cls + (view === k ? ' sel' : ''), title: `${o.n} playouts` },
        el('span', {}, o.moves, el('span', { class: 'tags' }, tags ? ' ' + tags : '')),
        el('span', { class: 'num hit' }, o.facts && o.facts.anyHit > 0 ? pctTxt(o.facts.anyHit) : '—'),
        el('span', { class: 'num', title: o.win != null ? `wins ${pctTxt(o.win)}` : '' }, (e => `${e >= 0 ? '+' : ''}${e.toFixed(3)}`)(o.eq ?? 2 * o.win - 1)),
        el('span', { class: 'num' }, o.loss > 0 ? `−${eqOf(o.loss)}` : ''));
      line.addEventListener('click', () => selectRoll(idx, k));
      kids.push(line);
    });
    const verdict = a.severity === 'ok'
      ? (a.loss > 0 ? `✓ −${eqOf(a.loss)}${a.estimate ? '' : ` ± ${eqOf(1.96 * a.se)}`}` : '✓ Best')
      : `${SEV_LABEL[a.severity]}: −${eqOf(a.loss)}${a.estimate ? ' (estimate)' : ` ± ${eqOf(1.96 * a.se)}`}`;
    kids.push(el('div', { class: 'muted' }, `${verdict} · ${r.options} possible plays`,
      help(a.estimate ? 'From the instant evaluator; go deeper to play it out.'
        : `Equity lost against the best play, with its 95% noise range; a loss inside the noise counts as correct. The best few plays, yours and the coach's were played out.`)));
    const lvl = a.level ?? 0;
    const games = Math.max(...a.options.map(o => o.n ?? 0));
    const depth = el('div', { class: 'ap-depth' },
      el('span', { class: 'muted' }, a.estimate
        ? 'Depth: instant estimate (a formula, no games played)'
        : `Depth: ${LEVEL_NAMES[lvl] ?? lvl} · up to ${games} games per option${a.ms ? ` · ${(a.ms / 1000).toFixed(1)} s` : ''}`));
    if (deepening.has(idx)) depth.append(el('span', { class: 'muted' }, deepQueued.has(idx) ? ' · queued: starts when the base analysis finishes' : ' · going deeper…'));
    else if (lvl < LEVEL_NAMES.length - 1 && !viewingStored) {
      const b = el('button', { class: 'secondary ap-view', title: 'Redo this decision with more games (+)' }, `Go deeper (+) → ${LEVEL_NAMES[lvl + 1]}`);
      b.addEventListener('click', () => analyzeDeeper(idx));
      depth.append(b);
    }
    kids.push(depth);
  }
  if (r.analysis) {
    const a = r.analysis;
    const o = view === 'before' ? null : view === 'played' ? a.options.find(x => x.played) : a.options[view];
    const factsBox = renderFacts(rep, r, o, view === 'before' ? a.before : o?.facts);
    if (factsBox) kids.splice(kids.length - 1, 0, factsBox);
  }
  box.replaceChildren(...kids);
  if (view === 'before') showPosition(r.marbles);
  else if (view === 'played') showPosition(after, r.marbles, r.pi, r.steps);
  else showPosition(r.analysis.options[view].marbles, r.marbles, r.pi, r.analysis.options[view].steps);
}

// The exact facts behind an option: which of the mover's marbles can be hit
// next roll and by which rolls, and race odds for players near home.
function renderFacts(rep, r, opt, facts) {
  if (!facts) return null;
  const who = rep.players[r.pi].name;
  const lines = [];
  if (opt) {
    lines.push(el('div', { class: 'facts-head' }, `After ${opt.moves}:`));
    if (!facts.hits?.length) lines.push(el('div', { class: 'fact safe' }, `✓ None of ${who}'s marbles can be hit next roll.`));
    for (const h of facts.hits ?? []) {
      // Which rolls hit, and by whom (named when there are several opponents).
      const by = h.byOpp && rep.players.length > 2
        ? h.byOpp.map(x => `${x.rolls} by ${rep.players[x.opp]?.name ?? 'player ' + (x.opp + 1)}`).join('; ') : h.rolls;
      lines.push(el('div', { class: 'fact danger' }, el('b', {}, h.at), ` can be hit: ${pctTxt(h.p)} `, el('span', { class: 'muted' }, `(${by})`)));
    }
    if ((facts.hits?.length ?? 0) > 1) lines.push(el('div', { class: 'fact' }, `At least one hit: ${pctTxt(facts.anyHit)}`));
  }
  if (facts.duel != null) {
    lines.push(el('div', { class: 'fact' }, `🎯 Last-marble duel, exact with perfect play: ${who} wins ${(100 * facts.duel).toFixed(1)}%`));
  }
  for (const x of facts.race ?? []) {
    lines.push(el('div', { class: 'fact' }, `🏁 ${rep.players[x.pi].name} finishes next turn ${(100 * x.next).toFixed(1)}% · expected ${x.turns.toFixed(2)} turns to finish`));
  }
  if (!lines.length) return null;
  return el('div', { class: 'facts', title: 'Exact: every roll and every way to play it. Extra rolls after a 6 are not counted.' }, ...lines);
}

// Win chance through the game. For two players one line (the first player's
// chance; the other's is the rest); otherwise one line per player.
// From the chart: select that roll and bring it into view in the list (showing
// all rolls if the current filter hides it), centred.
function jumpToRoll(idx) {
  if (!visibleRolls().some(x => x.idx === idx)) { $('ap-filter').value = 'all'; $('ap-player').value = 'all'; renderMoveList(); }
  selectRoll(idx);
  $('ap-moves').querySelector(`[data-key="r${idx}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function drawChart() {
  const rep = analysisReport;
  const n = rep.rolls.length;
  const Wd = 500, Ht = 120, padX = 6, padY = 8;
  const x = i => padX + (n > 1 ? i / (n - 1) : 0.5) * (Wd - 2 * padX);
  const y = v => padY + (1 - v) * (Ht - 2 * padY);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${Wd} ${Ht}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const add = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); svg.append(e); return e; };
  add('line', { x1: 0, x2: Wd, y1: y(0.5), y2: y(0.5), stroke: '#fff3', 'stroke-dasharray': '4 4' });
  if (apSel >= 0) add('line', { x1: x(apSel), x2: x(apSel), y1: 0, y2: Ht, stroke: '#fff6' });
  const two = rep.players.length === 2;
  const lines = two ? [0] : rep.players.map((_, i) => i);
  const series = [];
  for (const pi of lines) {
    const ptsArr = rep.rolls.map((r, i) => {
      if (!r.analysis || r.analysis.playedWin == null) return null;
      if (r.pi === pi) return [i, r.analysis.playedWin];
      return two ? [i, 1 - r.analysis.playedWin] : null;
    }).filter(Boolean);
    if (rep.winner != null) ptsArr.push([n - 1, rep.winner === pi ? 1 : 0]);
    series.push({ pi, pts: ptsArr });
    if (!ptsArr.length) continue;
    const pl = add('polyline', { points: ptsArr.map(([i, v]) => `${x(i)},${y(v)}`).join(' '), fill: 'none', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' });
    pl.style.stroke = colorVar(rep.players[pi].color);
  }
  rep.rolls.forEach((r, i) => {
    const a = r.analysis;
    if (!a || a.severity === 'ok') return;
    const v = two && r.pi !== 0 ? 1 - a.playedWin : a.playedWin;
    // In the colour of the player who made it; blunders bigger, with a red ring.
    const big = a.severity === 'blunder';
    const c = add('circle', { cx: x(i), cy: y(v), r: big ? 6 : 4, stroke: big ? '#ff2040' : '#000', 'stroke-width': big ? 2 : 1, style: `cursor:pointer;fill:${colorVar(rep.players[r.pi].color)}` });
    const t = document.createElementNS(ns, 'title');
    t.textContent = `Turn ${r.turn} ${rep.players[r.pi].name}: ${SEV_LABEL[a.severity]} −${eqOf(a.loss)}`;
    c.append(t);
    c.addEventListener('click', () => jumpToRoll(i));
  });
  // A thin line follows the mouse; a box shows the moves around that point;
  // clicking anywhere jumps there.
  const hover = add('line', { x1: 0, x2: 0, y1: 0, y2: Ht, stroke: '#fffa', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke', visibility: 'hidden' });
  const tip = el('div', { class: 'chart-tip' });
  tip.style.display = 'none';
  const wrap = el('div', { class: 'chart-wrap' }, svg, tip);
  const idxAt = ev => {
    const box = svg.getBoundingClientRect();
    const fx = (ev.clientX - box.left) / box.width * Wd;
    return Math.max(0, Math.min(n - 1, Math.round(n > 1 ? (fx - padX) / (Wd - 2 * padX) * (n - 1) : 0)));
  };
  const lineFor = (r, i) => {
    const a = r.analysis;
    const v = !a ? '' : a.severity === 'ok' ? ' ✓' : ` · ${SEV_LABEL[a.severity]} −${eqOf(a.loss)}`;
    return el('div', { class: 'tip-line' + (i === apSel ? ' sel' : '') },
      el('span', { class: 'log-dot', style: `background:${colorVar(rep.players[r.pi].color)}` }),
      `${r.turn}. ${rep.players[r.pi].name} ${r.dice.join('-')}: ${r.played}${v}`);
  };
  svg.addEventListener('mousemove', ev => {
    const i = idxAt(ev);
    hover.setAttribute('x1', x(i)); hover.setAttribute('x2', x(i)); hover.setAttribute('visibility', 'visible');
    const from = Math.max(0, i - 2), to = Math.min(n, i + 3);
    // The chart's value at this point and how much this roll changed it.
    const valueLines = series.map(({ pi, pts }) => {
      const k = pts.findLastIndex(([j]) => j <= i);
      if (k < 0) return null;
      const now = pts[k][1], prev = k > 0 ? pts[k - 1][1] : (two ? 0.5 : 1 / rep.players.length);
      const ch = Math.round(100 * (now - prev));
      return el('div', { class: 'tip-value' }, el('span', { class: 'log-dot', style: `background:${colorVar(rep.players[pi].color)}` }),
        `${rep.players[pi].name} ${Math.round(100 * now)}%`, el('span', { class: ch > 0 ? 'luck-plus' : ch < 0 ? 'luck-minus' : 'muted' }, ` ${ch > 0 ? '+' : ch < 0 ? '−' : '±'}${Math.abs(ch)}`));
    }).filter(Boolean);
    tip.replaceChildren(...valueLines, ...(valueLines.length ? [el('div', { class: 'tip-sep' })] : []),
      ...rep.rolls.slice(from, to).map((r, k) => { const d = lineFor(r, from + k); if (from + k === i) d.classList.add('cur'); return d; }));
    tip.style.display = 'block';
    const box = svg.getBoundingClientRect(), px = ev.clientX - box.left;
    tip.style.left = `${Math.min(Math.max(0, px - 120), box.width - 250)}px`;
  });
  svg.addEventListener('mouseleave', () => { hover.setAttribute('visibility', 'hidden'); tip.style.display = 'none'; });
  svg.addEventListener('click', ev => { if (ev.target.tagName !== 'circle') jumpToRoll(idxAt(ev)); });
  svg.style.cursor = 'crosshair';
  const label = two ? `${rep.players[0].name}'s chance to win` : 'Each player’s chance to win';
  $('ap-chart').replaceChildren(wrap, el('div', { class: 'muted', style: 'font-size:0.72rem' }, label + ' after each real choice · dots are errors · click anywhere to jump there'));
}

document.addEventListener('keydown', e => {
  if (!$('game-layout').classList.contains('analysis-mode')) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'Escape') { closeAnalysis(); return; }
  if (e.key === 'b' || e.key === 'B') { selectRoll(apSel, 'before'); return; }
  if (e.key === '+' || e.key === '=') { if (apCube != null) analyzeDeeperCube(apCube); else analyzeDeeper(apSel); return; }
  if (e.key === 'p' || e.key === 'P') { selectRoll(apSel, null); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  const list = visibleItems();
  if (!list.length) return;
  const cur = apCube != null ? 'c' + apCube : 'r' + apSel;
  const pos = list.findIndex(it => itemKey(it) === cur);
  const step = (e.key === 'ArrowDown' || e.key === 'ArrowRight') ? 1 : -1;
  const next = pos < 0 ? list[0] : list[Math.max(0, Math.min(list.length - 1, pos + step))];
  if (next.type === 'cube') selectCube(next.c.i); else selectRoll(next.idx);
});

// ---- Options checkboxes ----
$('opt-feedback').checked = settings.feedback;
$('opt-numbers').checked = settings.numbers;
// Audio: music and effects, each on/off with its own volume.
function applyAudio() {
  $('opt-music').checked = !!settings.music; $('vol-music').value = Math.round(settings.musicVol * 100);
  $('opt-sfx').checked = !!settings.sfx;     $('vol-sfx').value = Math.round(settings.sfxVol * 100);
  $('vol-music').disabled = !settings.music; $('vol-sfx').disabled = !settings.sfx;
  setMusicVolume(settings.musicVol); setMusicMuted(false); setMusic(!!settings.music);
  setSfxVolume(settings.sfxVol); setMuted(!settings.sfx);
}
applyAudio();
applyBoardLook();

// ---- Board page: my colour, track and marble looks, with a live preview ----
const BALL = { blue: '#2288f0', pink: '#e8208c', orange: '#ff7800', yellow: '#f5d000', green: '#44bb44', white: '#e0e0e0' };
function setLook(key, value) {
  settings[key] = value || undefined; saveSettings(); applyBoardLook();
  if (me) { myPrefs = { ...myPrefs, [key]: settings[key] }; send({ action: 'setPrefs', prefs: myPrefs }); }
  renderBoardPage();
}
function chip(on, label, fn, ball) {
  const b = el('button', { class: 'chip' + (on ? ' on' : '') }, ...(ball ? [el('span', { class: 'ball', style: `background: radial-gradient(circle at 35% 35%, #fff8, ${ball} 45%, #0006)` })] : []), label);
  b.addEventListener('click', fn);
  return b;
}
function previewState() {
  const mk = (zone, id, extra) => ({ id, zone, space: null, slot: null, starEligible: false, ...extra });
  const cols = ['blue', 'pink', 'orange', 'yellow', 'green', 'white'];
  const spots = [[80, 3], [12, 30], [26, 47], [45, 82], [55, 64], [70, 36]];
  return { players: cols.map((color, i) => ({ index: i, color, name: i ? color : 'You',
    marbles: [mk('track', 0, { space: spots[i][0] }), mk('track', 1, { space: spots[i][1] }), mk('home', 2, { slot: 4 }), mk(i === 2 ? 'center' : 'base', 3)] })),
    turnIndex: 0, phase: 'IN_TURN', dice: null, diceUsed: [false, false] };
}
// Colour palettes (one colour per arm, in PLAYER_CONFIG order: the seats clockwise from the bottom).
const PALETTES = [
  ['classic', 'Classic', DEFAULT_PALETTE],
  ['rainbow', 'Rainbow', ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa']],
  ['safe', 'Colour-blind safe', ['#0072b2', '#e69f00', '#009e73', '#f0e442', '#cc79a7', '#56b4e9']],
  ['pastel', 'Pastel', ['#8ab6f9', '#f7a8d0', '#ffc48a', '#fbe58a', '#a8e6a3', '#f0f0f0']],
  ['earthy', 'Earthy', ['#3b6ea5', '#a23b72', '#c76b29', '#d4a72c', '#5b8c3a', '#d8d2c4']],
  ['jewel', 'Jewels', ['#0f52ba', '#9b111e', '#e67e22', '#ffbf00', '#046307', '#c0c0c0']],
  ['neon', 'Neon', ['#00f0ff', '#ff2bd6', '#ff8a00', '#fff36b', '#39ff14', '#ffffff']],
];
const THEME_NAMES = { midnight: 'Midnight', daylight: 'Daylight', wood: 'Wood', neon: 'Neon', felt: 'Felt', stone: 'Stone' };
const FINISH_NAMES = { glossy: 'Glossy', glass: 'Glass', swirl: "Cat's eye", matte: 'Matte', metal: 'Metallic', pearl: 'Pearl' };
const SEAT_NAMES = ['Bottom', 'Lower left', 'Upper left', 'Top', 'Upper right', 'Lower right'];
function renderBoardPage() {
  const cols = ['blue', 'pink', 'orange', 'yellow', 'green', 'white'];
  const pal = paletteOf(settings.palette) ?? DEFAULT_PALETTE;
  const ball = i => pal[i];
  $('pick-app').replaceChildren(...[['dark', '🌙 Dark'], ['light', '☀️ Light'], ['auto', '⚙ System']].map(([v, t]) => chip((settings.appTheme ?? 'dark') === v, t, () => setLook('appTheme', v === 'dark' ? '' : v))));
  $('pick-theme').replaceChildren(...Object.keys(THEMES).map(k => chip((settings.boardTheme ?? 'midnight') === k, THEME_NAMES[k] ?? k, () => setLook('boardTheme', k === 'midnight' ? '' : k))));
  $('pick-finish').replaceChildren(...FINISHES.map(k => chip((settings.boardFinish ?? 'glossy') === k, FINISH_NAMES[k] ?? k, () => setLook('boardFinish', k === 'glossy' ? '' : k), ball(0))));
  $('pick-palette').replaceChildren(...PALETTES.map(([k, t, p]) => {
    const on = pal.join(',') === p.join(',');
    const b = el('button', { class: 'chip pal-chip' + (on ? ' on' : '') }, el('span', { class: 'pal-strip' }, ...p.map(c => el('span', { style: `background:${c}` }))), t);
    b.addEventListener('click', () => setLook('palette', k === 'classic' ? '' : p.join(',')));
    return b;
  }));
  // Each seat's colour (the order round the board), with a picker.
  $('pick-seats').replaceChildren(...pal.map((c, i) => {
    const inp = el('input', { type: 'color', value: c, title: `${SEAT_NAMES[i]} seat` });
    inp.addEventListener('change', () => { const p = pal.slice(); p[i] = inp.value; setLook('palette', p.join(',')); });
    return el('label', { class: 'seat-pick' }, inp, el('span', { class: 'muted' }, SEAT_NAMES[i]));
  }), (() => { const b = el('button', { class: 'secondary small-btn', title: 'Turn the colours one seat round' }, '↻ Rotate'); b.addEventListener('click', () => setLook('palette', [pal[5], ...pal.slice(0, 5)].join(','))); return b; })(),
    (() => { const b = el('button', { class: 'secondary small-btn', title: 'Mix the colours up' }, '🔀 Shuffle'); b.addEventListener('click', () => setLook('palette', [...pal].sort(() => Math.random() - 0.5).join(','))); return b; })());
  $('pick-color').replaceChildren(chip(!settings.myColor, 'As dealt', () => setLook('myColor', '')),
    ...cols.map((c, i) => chip(settings.myColor === c, SEAT_NAMES[i], () => setLook('myColor', c), ball(i))));
  $('pick-track').replaceChildren(...TRACK_LOOKS.map(([v, t]) => chip((settings.boardTrack ?? '') === v, t.replace(' track', ''), () => setLook('boardTrack', v))));
  $('pick-marbles').replaceChildren(...MARBLE_LOOKS.map(([v, t]) => chip((settings.boardMarbles ?? '') === v, t.replace(' marbles', ''), () => setLook('boardMarbles', v))));
  // Preview: all six seats, a few marbles out, mine at the bottom.
  const gs = previewState();
  const fav = settings.myColor;
  setColorShift(fav ? (armOfColor(fav) - armOfColor('blue') + 6) % 6 : 0);
  setViewArm(0);
  initBoard($('preview-canvas'));
  drawBoard(gs);
}

$('btn-board-back').addEventListener('click', () => show('screen-home'));
$('opt-music').addEventListener('change', e => { settings.music = e.target.checked; saveSettings(); applyAudio(); updatePips(); });
$('opt-sfx').addEventListener('change', e => { settings.sfx = e.target.checked; saveSettings(); applyAudio(); });
$('vol-music').addEventListener('input', e => { settings.musicVol = e.target.value / 100; setMusicVolume(settings.musicVol); });
$('vol-sfx').addEventListener('input', e => { settings.sfxVol = e.target.value / 100; setSfxVolume(settings.sfxVol); });
for (const id of ['vol-music', 'vol-sfx']) $(id).addEventListener('change', saveSettings);
// A click on the effects slider plays a sample, so you hear the level.
$('vol-sfx').addEventListener('change', () => { if (settings.sfx) playClick(); });
$('opt-numbers').addEventListener('change', e => {
  settings.numbers = e.target.checked; saveSettings();
  applySquareNumbers();
  if (gameState) drawBoard(gameState);
});
// Off hides the feedback already in the log (on shows it again).
const applyFeedbackVisibility = () => $('game-log').classList.toggle('no-feedback', !settings.feedback);
applyFeedbackVisibility();
$('opt-feedback').addEventListener('change', e => { settings.feedback = e.target.checked; if (!settings.feedback) pendingFeedback = null; applyFeedbackVisibility(); saveSettings(); });

on('roomCreated', () => { renderLobbyInvite(); $('btn-lobby-leave').textContent = 'Cancel game'; });
on('joinedRoom', () => { $('btn-lobby-leave').textContent = 'Leave'; });
let recordToken = null;   // a stream page's music uploads (from the server, for its own room)
on('roomCreated', ({ roomId: rid, code, reconnectToken, color, totalPlayers, slots, cube, matchTo, watch, recordToken: rt }) => {
  if (KIOSK) recordToken = rt ?? null;
  roomId = rid;
  // Watch mode: the robots' game starts at once; this viewer has no seat.
  if (watch) { watching = true; watchRoomId = rid; myPlayerIndex = null; setReconnectInfo({ roomId: rid, watch: true }); return; }
  watching = false;
  myPlayerIndex = 0;
  setReconnectInfo({ roomId: rid, playerIndex: 0, reconnectToken });
  $('lobby-code').textContent = code;
  $('lobby-size').textContent = `${totalPlayers} players` + (matchTo ? ` · match to ${matchTo}` : '') + (cube ? ' · doubling cube' : '');
  $('host-controls').style.display = 'flex';
  $('lobby-wait-msg').style.display = 'none';
  renderLobbySlots(slots ?? [{ index: 0, name: myName, color: color ?? 'yellow', isRobot: false, filled: true }]);
  updateStartButton();
  show('screen-lobby');
});

on('joinedRoom', ({ roomId: rid, playerIndex, lobbyState, reconnectToken }) => {
  roomId = rid;
  watching = false;
  myPlayerIndex = playerIndex;
  setReconnectInfo({ roomId: rid, playerIndex, reconnectToken });
  $('lobby-code').textContent = lobbyState.code;
  $('lobby-size').textContent = `${lobbyState.totalPlayers} players`;
  $('host-controls').style.display = 'none';
  $('lobby-wait-msg').style.display = 'block';
  renderLobbySlots(lobbyState.slots);
  show('screen-lobby');
});

on('playerJoined', ({ playerIndex, name, color, isRobot }) => {
  const iAmHost = ($('host-controls').style.display !== 'none');
  const li = $(`slot-${playerIndex}`);
  if (!li) return;
  li.querySelector('.slot-name').textContent = name + (isRobot ? ' 🤖' : '');
  if (isRobot && iAmHost && !li.querySelector('.btn-remove-robot')) {
    const del = document.createElement('button');
    del.className = 'btn-remove-robot';
    del.textContent = '×';
    del.title = 'Remove robot';
    del.addEventListener('click', () => send({ action: 'removeRobot', playerIndex }));
    li.appendChild(del);
  }
  if (iAmHost) updateStartButton();
});

on('playerLeft', ({ playerIndex }) => {
  const li = $(`slot-${playerIndex}`);
  if (!li) return;
  li.querySelector('.slot-name').textContent = '(empty)';
  const del = li.querySelector('.btn-remove-robot');
  if (del) del.remove();
  if ($('host-controls').style.display !== 'none') updateStartButton();
});

function updateStartButton() {
  const empty = document.querySelectorAll('#lobby-slots .slot-name');
  const waiting = [...empty].filter(el => el.textContent === '(empty)').length;
  const btn = $('btn-start');
  btn.disabled = waiting > 0;
  btn.title = waiting > 0 ? `Waiting for ${waiting} more player${waiting > 1 ? 's' : ''}…` : '';
}

on('gameStarted', ({ gameState: gs }) => {
  if (leaveAfter && watching && !KIOSK) { leaveNow(); return; }   // asked to leave: never into the next game
  setTimeout(placeCommentary, 0);
  setTimeout(() => commentator.start(gs.players.map(p => ({ name: gs.league && TEAMS[p.color] ? TEAMS[p.color].short : p.name, color: p.color })), settings.music || KIOSK ? songName() : null, gs.league), 0);
  clearTimeout(watchCardTimer); $('watch-card').style.display = 'none';
  musicReset();
  if (KIOSK) setTimeout(() => musicRecordStart(), 200);   // the stream page always records (after the song switch)
  applyWatch(gs);
  gameState = gs;
  if (gs.diceCommit) setTimeout(() => log(`🎲 ${KIOSK ? `Dice fixed · ${gs.diceCommit.slice(0, 8)}` : `Dice fixed for this game · fingerprint ${gs.diceCommit.slice(0, 12)}…`}`, null, 'log-dice'), 0);
  pendingFeedback = null;
  resetAnalyzeButton();
  analysisReport = null; apSel = -1; curGame = null; waitingFor = null;
  // A match keeps its games' reports until a new match starts.
  if (!gs.match || gs.match.score.every(x => x === 0)) { reports.clear(); if (!gs.match || !matchGames.length || matchGames.at(-1)?.score?.some(x => x >= gs.match.length)) matchGames = []; }
  if ($('game-layout').classList.contains('analysis-mode')) closeAnalysis();
  show('screen-game');
  faceMyArm();
  $('win-overlay').style.display = 'none';         // a rematch starts from the game-over screen
  $('cube-offer').style.display = 'none';
  initBoard($('board-canvas'));
  setCommitVisible(false); setUndoVisible(false);
  commitPending = false;
  // Fresh game: drop everything left over from a previous game in this tab.
  $('game-log').replaceChildren();
  turnNumber    = 1;
  turnLogMoves  = []; turnHitColors.clear();
  turnLogDice   = null;
  turnLogPlayer = null;
  resetAnimations();
  renderSidebar();
  renderDice(null, gameState.players[gameState.turnIndex]?.color);
  drawBoard(gameState);
  if (isMyTurn()) enableRoll();
  renderCube();
});

on('rolled', ({ playerIndex, dice, moves, combos, envy }) => {
  if (envy) commentator.envy(envy, playerIndex, dice);
  musicRoll(dice, gameState?.players?.[playerIndex]?.color);
  if (moves && !Object.values(moves).some(m => m?.length)) musicStuck(gameState?.players?.[playerIndex]?.color);
  commentator.roll(playerIndex, dice);
  gameState.dice = dice;
  gameState.diceUsed = [false, false];
  gameState.phase = 'AWAITING_MOVE';
  legalMovesCache = moves ?? null;
  legalCombos = combos ?? {};
  pendingSecond = null;
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
  commitPending = false;
  setCommitVisible(false); setUndoVisible(false);
  renderDice(dice, gameState.players[playerIndex]?.color);
  $('btn-roll').disabled = true;
  renderCube();                       // rolled: no more doubling this turn

  // Capture dice for backgammon notation (extra roll starts a fresh move list)
  if (turnLogPlayer !== playerIndex) {
    turnLogMoves  = []; turnHitColors.clear();
    turnLogPlayer = playerIndex;
  }
  turnLogDice = dice;

  const isMe = playerIndex === myPlayerIndex;
  if (isMe) {
    const totalMoves = Object.values(legalMovesCache ?? {}).reduce((s, a) => s + a.length, 0);
    setHint(totalMoves === 0 ? '' : 'Click one of your marbles to see where it can move.');
  } else {
    setHint('');
  }
  updateSkipButton();
});

// Server sends updated legal moves after the player uses one die (so remaining
// die destinations can be highlighted correctly).
on('legalMoves', ({ moves, diceUsed, combos }) => {
  legalMovesCache = moves;
  legalCombos = combos ?? {};
  // Second half of a two-dice destination the player clicked: play it now if
  // it is still legal (the server checks it again anyway).
  if (pendingSecond) {
    const want = pendingSecond;
    pendingSecond = null;
    const ok = (moves?.[want.dieIndex] ?? []).find(m => JSON.stringify(m) === JSON.stringify(want));
    if (ok && isMyTurn()) { if (diceUsed && gameState) gameState.diceUsed = diceUsed; submitMove(ok); return; }
  }
  if (diceUsed && gameState) {
    gameState.diceUsed = diceUsed;
    renderDice(gameState.dice);
    // Show Undo as soon as any die has been used
    if (isMyTurn() && (diceUsed[0] || diceUsed[1])) {
      setUndoVisible(true);
    }
  }
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
  drawBoard(gameState);
  if (isMyTurn()) setHint('Click a marble to choose your next move.');
  updateSkipButton();
});

on('marbleMoved', ({ playerIndex, marbleId, from, to, path, dieIndex }) => {
  const marble = gameState.players[playerIndex].marbles[marbleId];
  if (to?.zone === 'home' && from?.zone !== 'home') {
    const others = gameState.players[playerIndex].marbles.filter((m, i) => i !== marbleId && m.zone === 'home').map(m => m.slot);
    const slots = [...others, to.slot];
    afterAnimations(() => commentator.home(playerIndex, slots.length, slots, marbleId));
  } else if (to?.zone === 'center') afterAnimations(() => commentator.hub(playerIndex, true));
  else if (from?.zone === 'center') afterAnimations(() => commentator.hub(playerIndex, false));
  { const color = gameState.players[playerIndex].color, f = from, t = to;
    afterAnimations(() => musicMove(color, f, t, l => l.zone === 'track' && ALL_STARS.has(l.space))); }
  // Grey out the die this move used — for everyone watching, not just the mover.
  if ((dieIndex === 0 || dieIndex === 1) && gameState.diceUsed) {
    gameState.diceUsed[dieIndex] = true;
    renderDice(gameState.dice);
  }

  // Capture from-position before updating state (for the tween start point).
  // A base has one slot per marble, so leaving base starts from this marble's
  // own slot (zoneToSpace has no single position for "base").
  const fromPos = from.zone === 'base'
    ? getBasePosition(playerIndex, marbleId)
    : getSpacePosition(zoneToSpace(from, playerIndex));

  // Update game state immediately — render is always driven by authoritative state
  Object.assign(marble, to);
  updatePips();
  const chime = to.zone === 'home' && from.zone !== 'home';
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];

  // Consume any bumps the server reported just before this move (this is the
  // attacker that caused them). They fly home after the attacker arrives.
  const victims = bumpHandoff;
  bumpHandoff = [];
  const bumped = victims.length > 0;

  // Accumulate move for backgammon notation; merge consecutive same-marble moves.
  // Bump spaces are marked with * inline (e.g. "28/29*/30") using the victim's
  // zone location so the asterisk lands on the right space, not the final one.
  // All in the mover's numbers (backgammon style: the countdown to their home).
  const bumpLocs = new Set(victims.map(v => locNotation(v.loc, playerIndex)));
  for (const v of victims) turnHitColors.set(locNotation(v.loc, playerIndex) + '*', gameState.players[v.ownerIndex]?.color);
  const fromStr = locNotation(from, playerIndex);
  const toStr   = locNotation(to, playerIndex) + (bumpLocs.has(locNotation(to, playerIndex)) ? '*' : '');
  const last    = turnLogMoves[turnLogMoves.length - 1];
  if (last && last.marbleId === marbleId) {
    // Strip any trailing * from the previous segment's last entry to compare cleanly
    const prevLast = last.path[last.path.length - 1].replace('*', '');
    if (prevLast === fromStr) {
      last.path.push(toStr);
    } else {
      turnLogMoves.push({ marbleId, path: [fromStr, toStr] });
    }
  } else {
    turnLogMoves.push({ marbleId, path: [fromStr, toStr] });
  }

  // Build canvas waypoints from server path
  const waypoints = (path ?? []).map(loc => getSpacePosition(zoneToSpace(loc, playerIndex))).filter(Boolean);
  const toPos = getSpacePosition(zoneToSpace(to, playerIndex));
  if (waypoints.length === 0 && toPos) waypoints.push(toPos);

  // The attacker's sound plays when it ARRIVES (tween end): bonk if it bumped,
  // else the home chime. (A move can't both bump and enter home.)
  const sound = bumped ? 'bonk' : (chime ? 'chime' : null);

  if (fromPos && waypoints.length > 0) {
    enqueueTween({ playerIndex, marbleId, fromPos, waypoints, sound });
  } else {
    // No animatable path (e.g. exiting base): just play the sound and render.
    momentSound(sound, playerIndex);
    drawBoard(gameState);
  }

  // After the attacker, send each bumped marble flying home.
  for (const v of victims) {
    const basePos = getBasePosition(v.ownerIndex, v.marbleId);
    if (v.fromPos && basePos) {
      enqueueTween({ playerIndex: v.ownerIndex, marbleId: v.marbleId,
                     fromPos: v.fromPos, waypoints: [basePos], sound: null });
    } else {
      clearMarbleOverride(v.ownerIndex, v.marbleId); // nowhere to fly from — just clear
    }
  }
  if (!animationRunning) drawBoard(gameState);
});

on('marbleBumped', ({ ownerIndex, marbleId, from }) => {
  musicDuck(gameState?.players?.[ownerIndex]?.color);
  {
    const by = gameState?.turnIndex, arm = playerArm(ownerIndex);
    const dist = from?.zone === 'track' ? squareNumber(arm, from.space) : null;
    lastBumped = { color: gameState?.players?.[ownerIndex]?.color, dist };
    const rn = commentator.rollId();
    // The bump is announced before the attacker's move: look the attacker up once that has arrived.
    const where = from?.zone === 'center' ? 'hub' : from?.zone === 'track' && ALL_STARS.has(from.space) ? 'star' : null;
    afterAnimations(() => commentator.hit(by, ownerIndex, dist, rn, lastMover[by], marbleId, where));
  }
  const marble = gameState.players[ownerIndex].marbles[marbleId];

  // Capture the pre-bump position so the marble lingers there (via override)
  // until the attacker arrives and its fly-home tween takes over.
  const fromPos = getSpacePosition(zoneToSpace(from, ownerIndex));

  marble.zone = 'base';
  marble.space = null;
  marble.slot = null;
  marble.starEligible = false;

  // Cancel any queued tween for this marble — it's going home now
  const idx = animationQueue.findIndex(a => a.playerIndex === ownerIndex && a.marbleId === marbleId);
  if (idx !== -1) animationQueue.splice(idx, 1);

  if (fromPos) setMarbleOverride(ownerIndex, marbleId, fromPos);
  else         clearMarbleOverride(ownerIndex, marbleId);
  bumpHandoff.push({ ownerIndex, marbleId, fromPos, loc: from });
  updatePips();
});

on('turnChanged', ({ playerIndex }) => {
  flushTurnLog();
  turnNumber++;
  gameState.turnIndex = playerIndex;
  gameState.phase = 'IN_TURN';
  gameState.dice = null;
  gameState.diceUsed = [false, false];
  legalMovesCache = null;
  selectedDie = null;
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
  commitPending = false;
  turnLogPlayer = null;
  setCommitVisible(false); setUndoVisible(false);
  updateSkipButton();
  setHint('');
  renderSidebar();
  renderDice(null, gameState.players[playerIndex]?.color);
  if (isMyTurn()) {
    enableRoll();
  } else {
    $('btn-roll').disabled = true;
  }
  renderCube();
});

on('extraRoll', ({ playerIndex }) => {
  flushTurnLog();
  gameState.phase = 'EXTRA_ROLL';
  commitPending = false;
  // Start fresh move accumulation for the extra roll
  turnLogMoves = []; turnHitColors.clear();
  setCommitVisible(false); setUndoVisible(false);
  if (playerIndex === myPlayerIndex) {
    enableRoll();
  }
  renderCube();
});

on('dieRestored', ({ dieIndex }) => {
  if (gameState?.diceUsed) gameState.diceUsed[dieIndex] = false;
  if (gameState) renderDice(gameState.dice);
  updateSkipButton();
});
on('dieForfeit', ({ dieIndex }) => {
  if (gameState?.diceUsed) gameState.diceUsed[dieIndex] = true;
  renderDice(gameState?.dice);
  updateSkipButton();
});

on('turnSkipped', ({ playerIndex }) => {
  flushTurnLog();
  turnLogPlayer = null;
});

on('readyToCommit', ({ playerIndex }) => {
  if (playerIndex !== myPlayerIndex) return;
  commitPending = true;
  setCommitVisible(true);
  setUndoVisible(true);
  setHint('Both dice used. Commit your turn or Undo to try again.');
  updateSkipButton();
});

on('undone', ({ gameState: gs }) => {
  gameState = gs;
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
  commitPending = false;
  // Clear any in-flight animations and overrides — server state is authoritative
  resetAnimations();
  // Undo reverts exactly one move (LIFO), so drop only that move from the log.
  popLastLoggedMove();
  setCommitVisible(false); setUndoVisible(false);
  renderDice(gameState.dice);
  drawBoard(gameState);
  if (isMyTurn()) setHint('Undone. Click a marble to make your moves.');
  updateSkipButton();
  updatePips();
});

on('gameOver', ({ winnerIndex }) => showGameOver(winnerIndex));

function showGameOver(winnerIndex) {
  if (gameState._overShown) return;   // once per game (the window itself may still be waiting for the animation)
  gameState._overShown = true;
  flushTurnLog();
  turnLogPlayer = null;
  gameState.phase = 'GAME_OVER';
  const name = playerName(winnerIndex);
  $('winner-msg').textContent = `${name} wins! 🎉`;
  $('score-msg').style.display = 'none';
  $('btn-analyze').style.display = '';
  $('btn-rematch').style.display = '';
  $('btn-rematch').disabled = false;
  $('btn-rematch').textContent = 'Rematch';
  $('rematch-msg').style.display = 'none';
  // The game-over window waits for the winning move's animation.
  afterAnimations(() => musicWin(gameState?.players?.[winnerIndex]?.color, !!gameState?.watch));
  // Stream page recording: the game through its fanfare, then upload.
  if (KIOSK) { const gameNo = gameState?.gameNo; setTimeout(() => musicRecordStop().then(r => {
    if (!r?.blob?.size || !(RECORD_KEY || recordToken)) return;
    fetch(`/music-upload?${RECORD_KEY ? `key=${encodeURIComponent(RECORD_KEY)}` : `token=${recordToken}`}&song=${encodeURIComponent(r.song)}&game=${gameNo ?? 0}`, { method: 'POST', headers: { 'Content-Type': r.blob.type }, body: r.blob }).catch(() => {});
  }), 9000); }
  if (!watching) afterAnimations(() => { if (gameState?.phase === 'GAME_OVER') $('win-overlay').style.display = 'flex'; });
  $('cube-offer').style.display = 'none';
  renderCube();
  // Board stays visible — no screen switch
  log(`🏆 ${name} wins the game!`);
}

// ---- Doubling cube (money play) ----
const cubeOwnerText = c => c.owner == null ? 'centred'
  : c.owner === myPlayerIndex ? 'your cube' : `${playerName(c.owner)}'s cube`;
// Dead cube (match play): its value already wins player pi the match.
function cubeDead(pi) {
  const c = gameState?.cube, m = gameState?.match;
  const away = m ? m.length - m.score[pi] : c?.away?.[pi];
  return !!c && away != null && away <= c.value;
}
function canIDouble() {
  const g = gameState, c = g?.cube;
  return !!c && !c.crawford && !cubeDead(myPlayerIndex) && isMyTurn() && g.phase === 'IN_TURN' && !g.dice && !g.cubeOffer &&
    (c.owner == null || c.owner === myPlayerIndex);
}
const leagueMonthName = m => { const [y, mo] = String(m ?? '').split('-').map(Number); return y && mo ? new Date(y, mo - 1, 1).toLocaleString('en', { month: 'long' }) : 'this month'; };
function renderCube() {
  const c = gameState?.cube;
  placeBoardCube();
  // The cube is on the board; the sidebar line only says what the cube can't show.
  const dead = !!c && c.owner != null && cubeDead(c.owner);
  $('cube-area').style.display = c && (c.crawford || dead) ? 'flex' : 'none';
  if (c) {
    $('cube').textContent = String(c.value);
    $('cube-owner').textContent = c.crawford ? 'Crawford game — no doubling'
      : cubeOwnerText(c) + (dead ? ' · dead' : '');
    const bd = $('btn-double');
    bd.style.display = canIDouble() ? '' : 'none';
    if ($('btn-roll').disabled) hideRollPopup();
    bd.title = `Double to ${c.value * 2} (D)`;
    // A double waiting for my answer (also after a reconnect).
    const o = gameState.cubeOffer;
    if (o && o.to === myPlayerIndex && gameState.phase === 'CUBE_OFFERED') {
      $('cube-offer-msg').replaceChildren(el('div', { class: 'cube-face' }, String(o.value)),
        el('div', {}, `${playerName(o.from)} doubles`, help(`Take: play on for ${o.value}, and own the cube. Drop: lose ${c.value} now.`)));
      showCubeOffer();
    } else if (!o) $('cube-offer').style.display = 'none';
  }
  const line = sessionLine(true);
  $('score-line').style.display = line || (watching && gameState?.score) ? 'block' : 'none';
  // League rooms: the teams change every game, so the table is the league's
  // month (every team; the session's games as a hint). Other watched rooms: a
  // leader list by seat. Else the one-line score.
  if (inLeague() && leagueTable) {
    $('score-line').style.display = 'block';
    $('kb-season').textContent = `Season · ${leagueMonthName(leagueMonth)}`;
    // Each team: won–lost this month, and wins above par (fair across game sizes).
    const sign = v => `${v > 0.05 ? '+' : v < -0.05 ? '−' : ''}${Math.abs(v ?? 0).toFixed(1)}`;
    $('score-line').replaceChildren(el('div', { class: 'standings season' },
      el('div', { class: 'st-row st-head' }, el('span'), el('span'), el('span'),
        el('span', { class: 'st-rec', title: 'Wins this month' }, 'W'),
        el('span', { class: 'st-rec', title: 'Share of games won (an even share in a 6-team game is 17%)' }, 'Win %'),
        el('span', { class: 'st-pts', title: 'Wins above par: a win in a game of n teams counts 1 − 1/n and a loss −1/n, so 2-team and 6-team games count fairly' }, '+/−')),
      ...leagueTable.map((t, k) => el('div', { class: 'st-row', 'data-team': t.color, 'data-card': 'season' },
      el('span', { class: 'st-rank' }, String(k + 1)),
      el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(t.color)] ?? '#888'}` }),
      el('span', { class: 'st-name' }, `${TEAMS[t.color]?.emoji ?? ''} ${TEAMS[t.color]?.short ?? t.color}`),
      el('span', { class: 'st-rec' }, String(t.wins)),
      el('span', { class: 'st-rec' }, t.games ? `${Math.round(100 * t.wins / t.games)}%` : '–'),
      el('span', { class: 'st-pts' + (t.par > 0.05 ? ' plus' : t.par < -0.05 ? ' minus' : '') }, sign(t.par))))));
  } else if (watching && gameState?.score && !gameState.match) $('score-line').replaceChildren(standings(gameState.score));
  else $('score-line').textContent = line;
}

// "Session: You +2 · Sloane −2" (money score, cube rooms) or
// "Games won: You 1 · Sloane 2" once at least one game is finished.
function sessionLine(you) {
  const g = gameState;
  if (!g) return '';
  const who = i => (you && i === myPlayerIndex) ? 'You' : g.players[i].name;
  if (g.match) return `Match to ${g.match.length}: ` + g.players.map((_, i) => `${who(i)} ${g.match.score[i]}`).join(' · ')
    + (g.match.crawford ? ' · Crawford game' : g.match.crawfordUsed ? ' · post-Crawford' : '');
  if (g.score) return 'Session: ' + g.players.map((_, i) => `${who(i)} ${g.score[i] > 0 ? '+' : ''}${g.score[i]}`).join(' · ');
  if (g.wins && g.wins.some(w => w > 0)) return 'Games won: ' + g.players.map((_, i) => `${who(i)} ${g.wins[i]}`).join(' · ');
  return '';
}
function doDouble() {
  if (!canIDouble()) return;
  send({ action: 'double' });
  hideRollPopup();
  $('btn-double').style.display = 'none';
  $('btn-roll').disabled = true;
}
$('btn-double').addEventListener('click', doDouble);
$('btn-take').addEventListener('click', () => { send({ action: 'take' }); $('cube-offer').style.display = 'none'; });
$('btn-drop').addEventListener('click', () => { send({ action: 'drop' }); $('cube-offer').style.display = 'none'; });
$('btn-rematch').addEventListener('click', () => {
  send({ action: 'rematch' });
  $('btn-rematch').disabled = true;
  $('btn-rematch').textContent = 'Waiting…';
});
// Someone asked for a rematch: it starts once every human player agrees.
on('rematchRequested', ({ playerIndex, waitingFor }) => {
  const names = waitingFor.map(i => i === myPlayerIndex ? 'you' : playerName(i)).join(', ');
  if (waitingFor.includes(myPlayerIndex)) {
    $('rematch-msg').textContent = `${playerName(playerIndex)} wants a rematch.`;
    $('btn-rematch').textContent = 'Accept Rematch';
    $('btn-rematch').disabled = false;
  } else {
    $('rematch-msg').textContent = `Waiting for ${names} to accept the rematch…`;
    $('btn-rematch').textContent = 'Waiting…';
    $('btn-rematch').disabled = true;
  }
  $('rematch-msg').style.display = '';
  log(`${playerName(playerIndex)} wants a rematch`);
});
on('opponentLeft', ({ playerIndex }) => {
  if (playerIndex === myPlayerIndex) return;
  $('rematch-msg').textContent = `${playerName(playerIndex)} left the room — no rematch.`;
  $('rematch-msg').style.display = '';
  $('btn-rematch').disabled = true;
  $('btn-rematch').textContent = 'Rematch';
});
// A double to answer: a pop-up in the middle of the board, nothing focused,
// and Enter does nothing (no taking a bad cube by habit): click, T or D.
function showCubeOffer() {
  const box = $('cube-offer');
  box.classList.add('cube-modal');
  if (box.parentElement !== $('board-area')) $('board-area').append(box);
  box.style.display = 'flex';
  centreOnBoard(box);
  document.activeElement?.blur?.();
}
const cubeOfferOpen = () => $('cube-offer').style.display !== 'none';
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && cubeOfferOpen() && $('screen-game').classList.contains('active')) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$('screen-game').classList.contains('active')) return;
  if ((e.key === 'd' || e.key === 'D') && cubeOfferOpen()) { e.preventDefault(); $('btn-drop').click(); return; }
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
  if ((e.key === 'd' || e.key === 'D') && canIDouble()) { e.preventDefault(); doDouble(); }
  if ((e.key === 't' || e.key === 'T') && $('cube-offer').style.display !== 'none') { e.preventDefault(); $('btn-take').click(); }
});

on('doubleOffered', ({ playerIndex, value }) => {
  gameState.cubeOffer = { from: playerIndex, to: 1 - playerIndex, value };
  musicCube('double', gameState.players[playerIndex]?.color);
  gameState.phase = 'CUBE_OFFERED';
  log(`${playerName(playerIndex)} doubles to ${value}`, gameState.players[playerIndex]?.color);
  $('btn-roll').disabled = true;
  if (playerIndex !== myPlayerIndex) {
    $('cube-offer-msg').replaceChildren(el('div', { class: 'cube-face' }, String(value)),
      el('div', {}, `${playerName(playerIndex)} doubles`, help(`Take: play on for ${value}, and own the cube. Drop: lose ${gameState.cube.value} now.`)));
    showCubeOffer();
    $('turn-banner').textContent = 'Doubled';
  } else {
    $('turn-banner').textContent = `${playerName(1 - playerIndex)} to answer`;
  }
  renderCube();
});
on('doubleTaken', ({ playerIndex, value, owner }) => {
  musicCube('take', gameState?.players?.[playerIndex]?.color);
  gameState.cube = { ...gameState.cube, value, owner };
  gameState.cubeOffer = null;
  gameState.phase = 'IN_TURN';
  $('cube-offer').style.display = 'none';
  log(`${playerName(playerIndex)} takes — cube at ${value}`, gameState.players[playerIndex]?.color);
  if (isMyTurn()) enableRoll(); else $('turn-banner').textContent = `${playerName(gameState.turnIndex)}'s turn`;
  renderCube();
});
on('doubleDropped', ({ playerIndex }) => {
  gameState.cubeOffer = null;
  $('cube-offer').style.display = 'none';
  log(`${playerName(playerIndex)} drops`, gameState.players[playerIndex]?.color);
});
on('gameResult', ({ winnerIndex, result, score, wins, match, game, ratings }) => {
  afterAnimations(() => commentator.win(winnerIndex, result));
  if (watching) afterAnimations(() => showWatchCard(winnerIndex, result, score));
  const myR = ratings?.[myPlayerIndex];
  if (myR) { myRating = { ...(myRating ?? {}), rating: myR.rating }; renderNavMe(); log(`Your rating: ${myR.rating} (${myR.change >= 0 ? '+' : ''}${myR.change})`); }
  if (game != null) {
    lastGameNo = game;
    if (!match) matchGames = [];
    matchGames.push({ n: game, winner: winnerIndex, result, score: match ? match.score.slice() : null });
    matchOver = !!match?.over;
    if (!$('btn-analyze').disabled) resetAnalyzeButton();
  }
  if (gameState) { gameState.score = score ?? null; if (wins) gameState.wins = wins; gameState.match = match ? { ...match, crawford: false } : null; }
  // Mid-match: no game-over screen — the next game starts at once.
  if (match && !match.over) {
    flushTurnLog(); turnLogPlayer = null; gameState.phase = 'GAME_OVER';
    const how = result?.dropped ? 'double dropped' : result?.baggro ? 'baggro' : result?.aggro ? 'aggro' : result?.resigned ? 'resigned' : 'single game';
    log(`${playerName(winnerIndex)} wins ${ptsTxt(result?.points ?? 1)} — ${how} · ${sessionLine(false)}`);
    renderCube();
    return;
  }
  showGameOver(winnerIndex);
  if (result) {
    const how = result.dropped ? 'double dropped' : result.resigned ? 'resigned' : result.baggro ? 'a baggro!' : result.aggro ? 'an aggro!' : 'single game';
    // Several losers: who paid what ("1 each from A, B and C · 2 from D (aggro)").
    let detail = `(${how})`;
    if ((result.losers?.length ?? 0) > 1) {
      const kind = m => m === 3 ? ' (baggro)' : m === 2 ? ' (aggro)' : '';
      const groups = new Map();
      for (const l of result.losers) { const k = `${l.points}|${l.mult}`; groups.set(k, [...(groups.get(k) ?? []), playerName(l.pi)]); }
      const list = a => a.length < 2 ? a[0] : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`;
      detail = ': ' + [...groups].map(([k, names]) => { const [pts, m] = k.split('|').map(Number);
        return `${names.length > 1 ? `${pts} each` : pts} from ${list(names)}${kind(m)}`; }).join(' · ');
    }
    const line = `${playerName(winnerIndex)} wins ${ptsTxt(result.points)}${detail.startsWith(':') ? detail : ' ' + detail}`;
    $('winner-msg').textContent = line + ' 🎉';
    log(line);
  }
  // Match: the match score (and the match result); money: the session score.
  let line = sessionLine(false);
  if (match?.over) {
    line = `${playerName(match.winner)} wins the match ${match.score[match.winner]}–${match.score[1 - match.winner]}! 🏆`;
    $('btn-rematch').textContent = 'New match';
  } else if (match) $('btn-rematch').textContent = 'Next game';
  $('score-msg').textContent = line;
  $('score-msg').style.display = line ? '' : 'none';
  renderCube();
});

on('playerDisconnected', ({ playerIndex, timeoutMs }) => {
  log(`${playerName(playerIndex)} disconnected (${timeoutMs / 1000}s to reconnect)`);
});

on('robotTookOver', ({ playerIndex }) => {
  commentator.note(`${playerName(playerIndex)} has left; a robot takes over the ${gameState?.players?.[playerIndex]?.color ?? ''} marbles.`, 2);
  if (gameState?.players?.[playerIndex]) gameState.players[playerIndex].isRobot = true;
  log(`${playerName(playerIndex)} is now a robot 🤖`, gameState?.players?.[playerIndex]?.color);
  if (playerIndex !== myPlayerIndex) toast(`${playerName(playerIndex)} left — a robot plays for them now 🤖`);
  renderSidebar();
});
// A short notice over the board.
function toast(msg) {
  const t = el('div', { class: 'toast' }, msg);
  $('board-area').append(t);
  setTimeout(() => t.remove(), 5000);
}

on('reconnected', ({ gameState: gs, watching: spectator }) => {
  setTimeout(placeCommentary, 0);
  if (spectator) { watching = true; setReconnectInfo({ roomId: gs?.roomId ?? watchRoomId, watch: true }); roomId = watchRoomId ?? roomId; }
  applyWatch(gs, spectator);
  if (spectator && gs?.turnNo) turnNumber = gs.turnNo;
  gameState = gs;
  show('screen-game');
  faceMyArm();
  initBoard($('board-canvas'));
  setCommitVisible(false); setUndoVisible(false);
  commitPending = false;
  legalMovesCache = null;
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
  resetAnimations();
  renderSidebar();
  renderDice(gameState.dice, gameState.players[gameState.turnIndex]?.color);
  // Restore the controls for whatever point of the turn we came back to. The
  // server follows up with legalMoves (mid-roll) or readyToCommit as needed.
  const canRoll = isMyTurn() && !gameState.dice
    && (gameState.phase === 'IN_TURN' || gameState.phase === 'EXTRA_ROLL');
  if (canRoll) enableRoll(); else $('btn-roll').disabled = true;
  updateSkipButton();
  drawBoard(gameState);
  renderCube();
});

on('hostChanged', ({ playerIndex }) => {
  if (playerIndex !== myPlayerIndex) return;
  // The previous host left the lobby; this player can now add robots and start.
  $('host-controls').style.display = 'flex';
  $('lobby-wait-msg').style.display = 'none';
  // Re-render so robot slots get their remove buttons.
  const slots = [...document.querySelectorAll('#lobby-slots li')].map(li => {
    const text = li.querySelector('.slot-name').textContent;
    return {
      index: Number(li.id.replace('slot-', '')),
      name: text.replace(/ 🤖$/, ''),
      color: li.dataset.color,
      isRobot: text.endsWith('🤖'),
      filled: text !== '(empty)',
    };
  });
  renderLobbySlots(slots);
  updateStartButton();
});

// ---- Canvas interaction ----

function onCanvasClick(e) {
  if (!gameState || !isMyTurn() || gameState.phase !== 'AWAITING_MOVE') return;

  const canvas = $('board-canvas');
  const rect   = canvas.getBoundingClientRect();
  // Scale from CSS display coords → canvas pixel coords (important when CSS sizes differ)
  const scaleX = canvas.width  / rect.width;
  const scaleY = canvas.height / rect.height;
  const cx = (e.clientX - rect.left) * scaleX;
  const cy = (e.clientY - rect.top)  * scaleY;

  // Clicking a highlighted destination submits that move.
  if (selectedMarbleMoves.length) {
    const dest = hitTestDestination(cx, cy, selectedMarbleMoves);
    if (dest) {
      submitMove(dest);
      return;
    }
  }
  // A two-dice destination: play the first die now, the second when the
  // server confirms it (see the legalMoves handler).
  if (selectedComboMoves.length) {
    const combo = hitTestDestination(cx, cy, selectedComboMoves);
    if (combo) {
      const second = combo.second;
      submitMove(combo.first);
      pendingSecond = second;
      return;
    }
  }

  // Clicking a marble selects it — or deselects if clicking the already-selected marble.
  const hit = hitTestMarble(gameState, cx, cy);
  if (!hit || hit.playerIndex !== myPlayerIndex) {
    selectedMarble = null;
    selectedMarbleMoves = []; selectedComboMoves = [];
    drawBoard(gameState);
    if (isMyTurn() && gameState.phase === 'AWAITING_MOVE') {
      setHint('Click one of your marbles to see where it can move.');
    }
    return;
  }

  // Deselect if clicking the same marble again
  if (selectedMarble && selectedMarble.marbleId === hit.marbleId) {
    selectedMarble = null;
    selectedMarbleMoves = []; selectedComboMoves = [];
    drawBoard(gameState);
    setHint('Click one of your marbles to see where it can move.');
    return;
  }

  selectedMarble = hit;
  selectedMarbleMoves = computeLegalDestinations(hit);
  selectedComboMoves = computeComboDestinations(hit);
  drawBoard(gameState);
  showDestinations();

  const n1 = selectedMarbleMoves.length, n2 = selectedComboMoves.length;
  if (n1 === 0 && n2 === 0) {
    setHint('No moves for that marble.');
  } else {
    setHint(`${n1} move${n1 === 1 ? '' : 's'} with one die` +
      (n2 ? ` (green), ${n2} more with both dice (dashed blue)` : '') + ' — click a highlighted space.');
  }
}

// Highlight the selected marble and where it can go: green with one die,
// dashed blue with both dice.
function showDestinations() {
  if (!selectedMarble) return;
  const marble = gameState.players[selectedMarble.playerIndex]?.marbles[selectedMarble.marbleId];
  highlightMarbleAt(marble, selectedMarble.playerIndex);
  highlightSpaces(selectedComboMoves.map(moveToSpace).filter(Boolean), 'two');
  highlightSpaces(selectedMarbleMoves.map(moveToSpace).filter(Boolean));
}

// Two-dice destinations for a marble (both dice unused, no die picked), minus
// squares one die already reaches.
function computeComboDestinations({ marbleId }) {
  if (selectedDie !== null || gameState?.diceUsed?.[0] || gameState?.diceUsed?.[1]) return [];
  const one = new Set(computeLegalDestinations({ marbleId }).map(m => JSON.stringify(moveToSpace(m))));
  return (legalCombos[marbleId] ?? []).filter(c => !one.has(JSON.stringify(moveToSpace(c))));
}

// Returns all legal moves for the given marble across all unused dice.
function computeLegalDestinations({ marbleId }) {
  if (!legalMovesCache) return [];
  const moves = [];
  const dice = selectedDie !== null ? [selectedDie] : [0, 1];
  for (const i of dice) {
    if (gameState?.diceUsed?.[i]) continue;
    for (const m of (legalMovesCache[i] ?? [])) {
      if (m.marbleId === marbleId) moves.push(m);
    }
  }
  return moves;
}

// Converts a move to a space descriptor for board highlighting / hit-testing.
// All move types now carry toZone (set by GameEngine), so this is a direct mapping.
function moveToSpace(move) {
  if (!move.toZone) return null;
  if (move.toZone === 'center') return { zone: 'center' };
  if (move.toZone === 'track')  return { zone: 'track', space: move.toSpace };
  if (move.toZone === 'home')   return { zone: 'home', playerIndex: myPlayerIndex, slot: move.toSlot };
  return null;
}

// Converts a zone/space descriptor from a marbleMoved event to a space descriptor for board
function zoneToSpace(loc, playerIndex) {
  if (!loc) return null;
  if (loc.zone === 'center') return { zone: 'center' };
  if (loc.zone === 'track')  return { zone: 'track', space: loc.space };
  if (loc.zone === 'home')   return { zone: 'home', playerIndex, slot: loc.slot };
  return null;
}

// Returns the move that the player clicked, or null.
function hitTestDestination(cx, cy, moves) {
  const R = $('board-canvas').width * 0.028;
  for (const move of moves) {
    const pos = getSpacePosition(moveToSpace(move));
    if (!pos) continue;
    const dx = cx - pos.x, dy = cy - pos.y;
    if (dx * dx + dy * dy <= R * R) return move;
  }
  return null;
}

function submitMove(move) {
  send({ action: 'move', move });
  selectedMarble = null;
  selectedMarbleMoves = []; selectedComboMoves = [];
  legalMovesCache = null; // will be refreshed by server via 'legalMoves' event if turn continues
  selectedDie = null;
}

// ---- Marble animation ----

const animationQueue = [];
let   animationRunning = false;

// Stimulus-response animation: each tween is a self-contained
//   { playerIndex, marbleId, fromPos, waypoints, sound }
// processed serially. Invariant: a marble's override exists ONLY while its tween
// is running and is ALWAYS cleared when the tween ends — so nothing is ever left
// stranded on the board. `sound` ('bonk' | 'chime' | null) plays at the tween's
// end, so it lands exactly when the marble arrives.
function enqueueTween(tween) {
  if (!tween.waypoints || tween.waypoints.length === 0) return;
  // A hidden tab doesn't animate (the browser pauses it): the move just lands,
  // so coming back shows the game as it is now, not a fast replay of the backlog.
  if (document.hidden) { drawBoard(gameState); return; }
  animationQueue.push(tween);
  pinQueuedMarbles();
  if (!animationRunning) runNextAnimation();
}

// The marble whose tween is currently playing (its override is set per frame).
let runningMarble = null;

// Game state jumps to a marble's final position as soon as the server's event
// arrives, but its tween may be waiting behind others (e.g. a robot's extra-
// roll chain sends moves faster than they animate). Pin every marble that has
// a queued tween at the start of its FIRST queued tween, so it waits visibly
// where it is instead of appearing at the end, then snapping back when its
// tween starts. Covers a marble whose second move is still queued after its
// first finished.
function pinQueuedMarbles() {
  const seen = new Set();
  for (const tw of animationQueue) {
    const key = `${tw.playerIndex}:${tw.marbleId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (runningMarble && runningMarble.playerIndex === tw.playerIndex
        && runningMarble.marbleId === tw.marbleId) continue;
    setMarbleOverride(tw.playerIndex, tw.marbleId, tw.fromPos);
  }
}

// Bumped by resetAnimations(). A running tween checks it on every frame and
// stops if it changed, so an undo / reconnect / new game mid-animation can't
// leave an old tween drawing a marble in a stale place or running a second
// queue-drain loop alongside a new one.
let animationGen = 0;
const afterAnimWaiters = [];

function resetAnimations() {
  animationGen++;
  animationQueue.length = 0;
  animationRunning = false;
  runningMarble = null;
  bumpHandoff = [];
  lastAnimEnd = null;
  clearAnimatingMarble();
  clearAllMarbleOverrides();
  for (const fn of afterAnimWaiters.splice(0)) fn();
}

// Run fn once every queued marble animation has finished (now if none).
// Leaving or returning to the tab: finish every queued animation at once.
function drainAnimations() {
  if (!animationRunning && !animationQueue.length) return;
  animationGen++;
  animationQueue.length = 0;
  clearAllMarbleOverrides(); clearAnimatingMarble();
  animationRunning = false; runningMarble = null; lastAnimEnd = null;
  for (const fn of afterAnimWaiters.splice(0)) fn();
  if (gameState) drawBoard(gameState);
}
document.addEventListener('visibilitychange', drainAnimations);
// Ctrl/⌘-A with the pointer over (or focus in) the move log selects just the log.
let overLog = false;
$('game-log').addEventListener('mouseenter', () => { overLog = true; });
$('game-log').addEventListener('mouseleave', () => { overLog = false; });
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'a') return;
  const log = $('game-log');
  if (!(overLog || log.contains(document.activeElement) || log.contains(getSelection()?.anchorNode))) return;
  e.preventDefault();
  const r = document.createRange(); r.selectNodeContents(log);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
});
function afterAnimations(fn) {
  if (!animationRunning && animationQueue.length === 0) fn();
  else afterAnimWaiters.push(fn);
}
function runNextAnimation() {
  if (animationQueue.length === 0) {
    animationRunning = false;
    runningMarble = null;
    lastAnimEnd = null;
    for (const fn of afterAnimWaiters.splice(0)) fn();
    return;
  }
  animationRunning = true;
  const gen = animationGen;
  const stale = () => gen !== animationGen;
  const { playerIndex, marbleId, fromPos, waypoints, sound } = animationQueue.shift();
  runningMarble = { playerIndex, marbleId };

  // Normal pace, or faster when moves are piling up behind this one, so the
  // board doesn't fall far behind the server (and the log) on long turns.
  const behind   = animationQueue.length >= 2;
  const STEP_MS  = behind ? 110 : 200; // per-waypoint duration
  const PAUSE_MS = behind ? 180 : 350; // beat between two consecutive moves of the same marble

  // Pause a beat when the same marble moves again (both dice on one marble) so a
  // bonk/landing on the prior move is legible before it sets off again.
  const samePrev = lastAnimEnd
    && lastAnimEnd.playerIndex === playerIndex
    && lastAnimEnd.marbleId === marbleId;

  let step = 0;
  let prevPos = fromPos;

  setAnimatingMarble(playerIndex, marbleId);
  // Pin at the start position so the marble doesn't flash at its (already-updated)
  // destination during the pause or before the first frame.
  setMarbleOverride(playerIndex, marbleId, fromPos);
  if (samePrev) drawBoard(gameState);

  function finish() {
    clearMarbleOverride(playerIndex, marbleId);
    clearAnimatingMarble();
    runningMarble = null;
    lastAnimEnd = { playerIndex, marbleId };
    momentSound(sound, playerIndex);
    // Re-pin anything still waiting — including this marble, if it has another
    // move queued — before drawing, so nothing shows at its final position early.
    pinQueuedMarbles();
    drawBoard(gameState);
    runNextAnimation();
  }

  function animateToNext() {
    if (stale()) return;
    if (step >= waypoints.length) { finish(); return; }
    const targetPos = waypoints[step++];
    const startPos  = prevPos;
    const start     = performance.now();

    function frame(now) {
      if (stale()) return;
      const t    = Math.min((now - start) / STEP_MS, 1);
      const ease = t * t * (3 - 2 * t); // smoothstep
      setMarbleOverride(playerIndex, marbleId, {
        x: startPos.x + (targetPos.x - startPos.x) * ease,
        y: startPos.y + (targetPos.y - startPos.y) * ease,
      });
      // Lite: at most 30 redraws a second (the stream is 30 fps anyway).
      if (!LITE || t >= 1 || now - lastLiteDraw >= 33) { lastLiteDraw = now; drawBoard(gameState); }
      if (t < 1) {
        requestAnimationFrame(frame);
      } else {
        prevPos = targetPos;
        animateToNext();
      }
    }
    requestAnimationFrame(frame);
  }

  if (samePrev) setTimeout(animateToNext, PAUSE_MS);
  else animateToNext();
}

// ---- Backgammon-style notation helpers ----

// Convert a zone-descriptor { zone, space?, slot? } to a notation string.
// A location in player pi's numbers (their countdown to home): "30", "h2", "hub".
function locNotation(loc, pi) {
  if (!loc) return '?';
  if (loc.zone === 'base')   return 'base';
  if (loc.zone === 'center') return 'hub';
  if (loc.zone === 'home')   return `h${loc.slot}`;
  if (loc.zone === 'track')  return String(squareNumber(playerArm(pi), loc.space));
  return '?';
}
function playerArm(pi) {
  const a = armOfP(gameState?.players?.[pi]);
  return a >= 0 ? a : 0;
}

// Remove the most recent move from this turn's notation (used by undo).
// Consecutive moves of one marble share an entry ("4/9/12"), so dropping the
// last move either shortens that path or removes the entry.
function popLastLoggedMove() {
  const last = turnLogMoves[turnLogMoves.length - 1];
  if (!last) return;
  if (last.path.length > 2) last.path.pop();
  else turnLogMoves.pop();
}

// Emit accumulated moves for the current turn as a single numbered log line.
function flushTurnLog() {
  if (!turnLogDice) return;
  const pi      = turnLogPlayer ?? gameState?.turnIndex;
  const name    = playerName(pi);
  const color   = gameState?.players[pi]?.color ?? null;
  const diceStr = `${turnLogDice[0]}-${turnLogDice[1]}`;
  const movesStr = turnLogMoves.length
    ? turnLogMoves.map(m => m.path.join('/')).join(' ')
    : '--';
  const line = log(`${turnNumber}. ${name}: ${diceStr}: ${movesStr}`, color);
  line.dataset.turn = turnNumber;
  // A hit square ("42*") in the colour of the marble it sent home.
  if (turnHitColors.size) {
    const t = line.querySelector('.log-text'), msg = t.textContent;
    t.replaceChildren(...msg.split(/([^\s/]+\*)/).map(part => {
      const c = turnHitColors.get(part);
      return c ? el('span', { class: 'log-hit', style: `color:${COLOR_MAP[dc(c)] ?? 'inherit'}` }, part) : part;
    }));
    turnHitColors.clear();
  }
  // Feedback lines start with "↳", so tools/replay.mjs ignores them in a copied log.
  // A roll with no legal move ("--") is never committed, so the server sends
  // no feedback for it; it was played the only way it could be.
  if (!pendingFeedback && pi === myPlayerIndex && settings.feedback && !turnLogMoves.length) {
    pendingFeedback = { text: '✓ Coach agrees', cls: 'agree' };
  }
  if (pendingFeedback && pi === myPlayerIndex && settings.feedback) log(`↳ ${pendingFeedback.text}`, null, `log-feedback ${pendingFeedback.cls}`);
  pendingFeedback = null;
  turnLogMoves = []; turnHitColors.clear();
  turnLogDice  = null;
}

// ---- Render helpers ----

// Seats: the host clicks one seat, then another, to swap them.
let seatPick = null, seatDrag = null, seatDragged = false;
on('seatChanged', ({ playerIndex, reconnectToken }) => {
  myPlayerIndex = playerIndex;
  setReconnectInfo({ roomId, playerIndex, reconnectToken });
});
on('lobbyState', ({ lobbyState }) => { seatPick = null; renderLobbySlots(lobbyState.slots); updateStartButton(); });
function renderLobbySlots(slots) {
  const ul = $('lobby-slots');
  const iAmHost = ($('host-controls').style.display !== 'none');
  ul.innerHTML = '';
  ul.classList.toggle('can-swap', iAmHost && slots.length > 2);
  for (const slot of slots) {
    const li = document.createElement('li');
    if (iAmHost && slots.length > 2) {
      li.title = 'Click two seats to swap them';
      if (seatPick === slot.index) li.classList.add('picked');
      li.addEventListener('click', e => {
        if (e.target.closest('button') || seatDragged) return;
        if (seatPick == null) { seatPick = slot.index; renderLobbySlots(slots); return; }
        if (seatPick !== slot.index) send({ action: 'swapSeats', a: seatPick, b: slot.index });
        seatPick = null; renderLobbySlots(slots);
      });
      // Drag a seat onto another to swap them (mouse or finger).
      li.addEventListener('pointerdown', e => {
        if (e.target.closest('button')) return;
        seatDrag = { from: slot.index, x: e.clientY, moved: false };
        seatDragged = false;
        li.setPointerCapture(e.pointerId);
      });
      li.addEventListener('pointermove', e => {
        if (!seatDrag) return;
        if (!seatDrag.moved && Math.abs(e.clientY - seatDrag.x) < 6) return;
        seatDrag.moved = true; li.classList.add('dragging');
        li.style.transform = `translateY(${e.clientY - seatDrag.x}px)`;
        const over = document.elementsFromPoint(e.clientX, e.clientY).find(x => x !== li && x.closest?.('#lobby-slots li'))?.closest('#lobby-slots li');
        for (const x of ul.children) x.classList.toggle('drop-target', x === over);
      });
      li.addEventListener('pointerup', e => {
        if (!seatDrag) return;
        const d = seatDrag; seatDrag = null;
        li.classList.remove('dragging'); li.style.transform = '';
        const over = [...ul.children].find(x => x.classList.contains('drop-target'));
        for (const x of ul.children) x.classList.remove('drop-target');
        if (!d.moved) return;
        seatDragged = true; setTimeout(() => { seatDragged = false; }, 0);
        const to = over ? Number(over.id.replace('slot-', '')) : null;
        if (to != null && to !== d.from) send({ action: 'swapSeats', a: d.from, b: to });
      });
    }
    li.id = `slot-${slot.index}`;
    li.dataset.color = slot.color;
    const dot = document.createElement('span');
    dot.className = 'slot-dot';
    dot.style.background = COLOR_MAP[dc(slot.color)] ?? '#888';
    const name = document.createElement('span');
    name.className = 'slot-name';
    name.textContent = slot.filled ? slot.name + (slot.isRobot ? ' 🤖' : '') : '(empty)';
    li.appendChild(dot);
    li.appendChild(name);
    if (slot.isRobot && iAmHost) {
      const del = document.createElement('button');
      del.className = 'btn-remove-robot';
      del.textContent = '×';
      del.title = 'Remove robot';
      del.addEventListener('click', () => send({ action: 'removeRobot', playerIndex: slot.index }));
      li.appendChild(del);
    }
    ul.appendChild(li);
  }
}

function renderSidebar() {
  if (!gameState) return;
  // The same game view for players, watchers and the stream page; `playing` keeps the player's controls.
  document.body.classList.toggle('playing', !KIOSK && !watching && !viewingStored);
  if (document.body.classList.toggle('streamview', true) !== document.body.dataset.sv) { document.body.dataset.sv = document.body.classList.contains('streamview'); setTimeout(placeCommentary, 0); }
  $('kb-game').textContent = gameState.gameNo ? `Game ${gameState.gameNo}` : '';
  renderShowClock();
  $('kb-season').style.display = KIOSK || (watching && gameState.score && !gameState.match) ? '' : 'none';
  $('btn-leave-after').style.display = watching && !KIOSK ? '' : 'none';
  const list = $('player-list');
  list.innerHTML = '';
  for (const p of gameState.players) {
    const row = document.createElement('div');
    row.dataset.team = p.color; row.dataset.card = 'game';
    row.className = 'player-row' + (p.index === gameState.turnIndex ? ' active-turn' : '') + (p.index === gameState.turnIndex && p.index === myPlayerIndex && !watching ? ' my-turn' : '');
    const dot = document.createElement('span');
    dot.className = 'player-dot';
    dot.style.background = COLOR_MAP[dc(p.color)] ?? '#888';
    const label = document.createElement('span');
    label.textContent = inLeague() ? teamLabel(p.index) : p.name + (p.isRobot ? ' 🤖' : '');
    const pips = document.createElement('span');
    pips.className = 'pips';
    pips.dataset.player = p.index;
    pips.title = 'Pip count: squares still to travel by the shortest route (stars and hub included), plus the empty home slots';
    row.appendChild(dot);
    row.appendChild(label);
    // Report another person (signed-in players; robots can't be reported).
    if (me && p.index !== myPlayerIndex && !p.isRobot) {
      const rb = document.createElement('button');
      rb.className = 'report-btn'; rb.textContent = '⚑'; rb.title = `Report ${p.name}`;
      rb.addEventListener('click', () => reportPlayer({ seat: p.index }, 'game'));
      row.appendChild(rb);
    }
    row.appendChild(pips);
    list.appendChild(row);
  }
  updatePips();
  const banner = $('turn-banner');
  banner.textContent = isMyTurn() ? 'Your turn' : inLeague() ? `${teamLabel(gameState.turnIndex)} to play` : `${playerName(gameState.turnIndex)}'s turn`;
  banner.style.color = isMyTurn() ? '#f0c040' : '#aaa';
}

// Refresh the pip counts in the player list (after every move or bump).
function updatePips() {
  if (!gameState) return;
  const standing = gameState.players.map(p => {
    const arm = armOfP(p);
    return { color: p.color, pips: arm >= 0 ? pipCount(arm, p.marbles) : 346,
      home: p.marbles.filter(m => m.zone === 'home').length, base: p.marbles.filter(m => m.zone === 'base').length };
  });
  musicUpdate(standing);
  afterAnimations(() => commentator.update(standing));
  // The race leader (fewest pips left) gets a quiet gold count; a tie lights both.
  const pipEls = [...document.querySelectorAll('#player-list .pips')].map(el => {
    const p = gameState.players[Number(el.dataset.player)], arm = armOfP(p);
    const n = arm >= 0 ? pipCount(arm, p.marbles) : null;
    el.textContent = n == null ? '' : `${n} pips`;
    return [el, n];
  });
  const least = Math.min(...pipEls.map(([, n]) => n ?? Infinity));
  for (const [el, n] of pipEls) el.classList.toggle('pip-lead', n != null && n === least && pipEls.length > 1);
}

function renderDice(dice, color) {
  for (let i = 0; i < 2; i++) {
    const el = $(`die-${i}`);
    el.textContent = dice ? dice[i] : '–';
    el.classList.toggle('used', !!(gameState?.diceUsed?.[i]));
    el.classList.toggle('selected-die', selectedDie === i);
    if (color !== undefined) el.style.setProperty('--die-color', color ? COLOR_MAP[dc(color)] ?? '' : '');
  }
}

// Roll and Double side by side when doubling is possible; otherwise (no cube,
// cube not mine, dead, Crawford, extra roll) roll automatically.
let autoRollTimer = null;
function enableRoll() {
  $('btn-roll').disabled = false;
  renderCube();
  const choose = canIDouble();
  $('turn-banner').textContent = 'Your turn';
  $('turn-banner').style.color = '#f0c040';
  clearTimeout(autoRollTimer);
  if (choose) showRollPopup();
  else autoRollTimer = setTimeout(() => {
    if (!isMyTurn() || $('btn-roll').disabled) return;
    doRoll();
    // Safety net: if the roll didn't go through, offer the button.
    autoRollTimer = setTimeout(() => { if (isMyTurn() && !$('btn-roll').disabled) showRollPopup(); }, 2500);
  }, 600);
}
function showRollPopup() { renderCube(); $('roll-popup').style.display = 'flex'; }
function hideRollPopup() { $('roll-popup').style.display = 'none'; }
$('pop-roll').addEventListener('click', doRoll);

const KEEP_HINTS = new Set(['No moves for that marble.']);
function setHint(msg) {
  if (msg && !KEEP_HINTS.has(msg)) msg = '';
  const el = $('move-hint');
  el.textContent = msg;
  el.style.display = msg ? 'block' : 'none';
}

// Watch mode: no seat of my own (no "You", no controls).
function applyWatch(gs, spectator = false) {
  if (gs?.watch || spectator) watching = true;
  if (watching) myPlayerIndex = null;
  $('game-chat-input').disabled = watching;
  $('game-chat-input').placeholder = watching ? 'Watching (chat is for the players)' : 'Chat…';
}

function isMyTurn() {
  return gameState && gameState.turnIndex === myPlayerIndex;
}

// Rotate the board so my own arm is at the bottom of the screen.
function faceMyArm() {
  applyColorSwap();
  const arm = armOfP(gameState?.players?.[myPlayerIndex]);
  setViewArm(arm >= 0 ? arm : 0);
  applySquareNumbers();
}
// My countdown numbers on the board (if the option is on).
function applySquareNumbers() {
  const arm = playerArm(myPlayerIndex ?? 0);
  setSquareLabels(settings.numbers ? s => squareNumber(arm, s) : null);
}

// League rooms (robot stream): a seat is a team.
const inLeague = () => !!gameState?.league;
function teamLabel(pi) {
  const p = gameState?.players?.[pi], t = p && TEAMS[p.color];
  if (!inLeague() || !t) return p?.name ?? `Player ${pi + 1}`;
  return `${t.emoji} ${t.short}`;
}

function playerName(index) {
  return gameState?.players?.[index]?.name ?? `Player ${index + 1}`;
}

// Keep the entire game history visible. The ceiling is just a safety guard
// against pathological unbounded DOM growth, not a normal-game limit.
const LOG_MAX = 5000;
function log(msg, color, cls) {
  const el = $('game-log');
  const entry = document.createElement('div');
  entry.className = 'log-entry' + (cls ? ' ' + cls : '');
  if (color) {
    const dot = document.createElement('span');
    dot.className = 'log-dot';
    dot.style.background = COLOR_MAP[dc(color)] ?? '#888';
    entry.appendChild(dot);
    entry.dataset.dot = dc(color);
  }
  // One text element, so names given a colour dot stay inline (the entry is a flex row).
  const text = document.createElement('span');
  text.className = 'log-text';
  text.textContent = msg;
  entry.appendChild(text);
  el.appendChild(entry);
  // Prevent unbounded growth on long games
  while (el.children.length > LOG_MAX) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
  return entry;
}

// ---- Canvas resize ----
// iPad/iPhone: the visible area changes as the browser toolbars show/hide.
// The height the browser really shows (iPad Safari's 100vh/100dvh can include
// space under its toolbars): the page and the board are sized from this.
function setAppHeight() {
  const h = Math.round(window.visualViewport?.height ?? window.innerHeight);
  document.documentElement.style.setProperty('--app-h', `${h}px`);
}
setAppHeight();
window.addEventListener('resize', setAppHeight);
window.addEventListener('orientationchange', () => setTimeout(() => { setAppHeight(); window.dispatchEvent(new Event('resize')); }, 300));
window.visualViewport?.addEventListener('resize', () => { setAppHeight(); window.dispatchEvent(new Event('resize')); });
window.addEventListener('orientationchange', () => setTimeout(() => window.dispatchEvent(new Event('resize')), 300));
window.addEventListener('resize', () => {
  resizeBoard();
  if ($('game-layout').classList.contains('analysis-mode') && apSel >= 0) selectRoll(apSel, apOpt);
  else if (gameState) drawBoard(gameState);
});

// ---- Initial connect on load ----
// Connection is deferred until user takes action (create/join)

// Name tags on the board by each player's base.
setSeatLabels(pi => { const p = gameState?.players?.[pi]; if (p && inLeague()) return teamLabel(pi); return p ? (pi === myPlayerIndex && !viewingStored ? 'You' : p.name) + (p.isRobot ? ' 🤖' : '') : null; });
// Development aid: with ?debug in the address, a report can be shown directly.
if (new URLSearchParams(location.search).has('debug')) {
  window.__tm = { showReport: rep => { analysisReport = rep; openAnalysis(); } };
}

// ---- A colour dot before every player name (game screen, analysis, game over) ----
// Text is scanned as it appears; each name of a player in the current game or
// the open analysis gets its colour dot. Places that already draw one (player
// list, lobby, a log line's leading dot) are left alone.
const NAME_SKIP = '#board-tip, #commentary, #player-list, #lobby-slots, .aph, .gc-name, .standings, #watch-card, .live-games, select, option, input, textarea, .pname, canvas';
function nameColors() {
  const m = new Map();
  for (const p of [...(analysisReport?.players ?? []), ...(gameState?.players ?? [])])
    if (p?.name && p.color && p.name.length > 1) m.set(p.name, p.color);
  return m;
}
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function dotNames(root) {
  const colors = nameColors();
  if (!colors.size) return;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${[...colors.keys()].sort((a, b) => b.length - a.length).map(reEsc).join('|')})(?![\\p{L}\\p{N}])`, 'gu');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const todo = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.data.trim() || n.parentElement?.closest(NAME_SKIP)) continue;
    re.lastIndex = 0;
    if (re.test(n.data)) todo.push(n);
  }
  for (const n of todo) {
    const frag = document.createDocumentFragment();
    let last = 0;
    re.lastIndex = 0;
    for (const m of n.data.matchAll(re)) {
      frag.append(n.data.slice(last, m.index));
      const prev = m.index === 0 ? n.previousSibling : null;
      const hasDot = (prev?.nodeType === 1 && /(^|\s)(log-dot|player-dot|slot-dot)(\s|$)/.test(prev.className))
        || n.parentElement?.closest('.log-entry')?.dataset.dot === dc(colors.get(m[1]));
      const span = el('span', { class: 'pname' });
      if (!hasDot) span.append(el('span', { class: 'name-dot', style: `background:${COLOR_MAP[dc(colors.get(m[1]))] ?? '#888'}` }));
      span.append(m[1]);
      frag.append(span);
      last = m.index + m[1].length;
    }
    frag.append(n.data.slice(last));
    n.replaceWith(frag);
  }
}
for (const id of ['screen-game', 'screen-gameover']) {
  const root = $(id);
  if (!root) continue;
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; dotNames(root); });
  }).observe(root, { childList: true, subtree: true, characterData: true });
}

// ---- Busy indicator while the analyser works ----
// Spinner by the title and a progress cursor over the panel while anything is
// being worked out: the first pass, the play-outs, Play out all, Go deeper.
setInterval(() => {
  const panel = $('analysis-panel');
  if (!panel || panel.style.display === 'none') return;
  const rep = analysisReport;
  const busy = waitingFor != null || playingOutAll || deepening.size > 0 || cubeDeep.size > 0 ||
    (apPhase.playout != null && rep?.timing?.playoutMs == null) ||
    !!rep?.rolls?.some(r => r.analysis == null && r.pending) || !!rep?.cube?.some(c => c.pending);
  panel.classList.toggle('busy', busy);
}, 250);


// ---- Live games: watch anyone's game ----
// The Play page lists the games on the server (refreshed while it's open);
// clicking one joins it as a spectator.
function loadLiveGames() { if (document.getElementById('screen-home')?.classList.contains('active')) { connect(); send({ action: 'listGames' }); } }
on('liveGames', ({ games }) => {
  const box = $('live-games');
  if (!games.length) { box.replaceChildren(el('span', { class: 'muted' }, 'No games right now.')); return; }
  box.replaceChildren(...games.map(g => {
    const who = g.players.map(p => el('span', { class: 'lg-player' },
      el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(p.color)] ?? '#888'}` }), (p.name ?? '?') + (p.isRobot ? ' 🤖' : '')));
    const info = [g.players.length + ' players', g.match ? `match to ${g.match.length} (${g.match.score.join('–')})` : g.cube ? 'cube' : null,
      `game ${g.game}`, g.state === 'finished' ? 'between games' : null, g.watchers ? `👀 ${g.watchers}` : null].filter(Boolean).join(' · ');
    const b = el('button', { class: 'live-game', title: 'Watch this game' }, el('div', { class: 'lg-players' }, ...who), el('div', { class: 'muted lg-info' }, info));
    b.addEventListener('click', () => { watchRoomId = g.roomId; roomId = g.roomId; send({ action: 'watchGame', roomId: g.roomId }); });
    return b;
  }));
});
on('watchEnded', () => {
  if (KIOSK) { setReconnectInfo(null); setTimeout(startKiosk, 3000); return; }
  if (!watching) return;
  watching = false; watchRoomId = null; setReconnectInfo(null);
  toastAnywhere('The game you were watching has ended.');
  if ($('game-layout').classList.contains('analysis-mode')) closeAnalysis();
  gameState = null;
  show(myName || me ? 'screen-home' : 'screen-landing');
});
setInterval(loadLiveGames, 5000);
document.addEventListener('visibilitychange', loadLiveGames);


// ---- Kiosk (for streaming, e.g. an OBS Browser Source) ----
// ?watch=robots[&players=2-6][&sound=1]: starts a robots-only watch room at
// once, no sign-in, no menus or buttons; starts a new one if the room goes
// (server restart). Sound is off unless sound=1.
var KIOSK = new URLSearchParams(location.search).get('watch') === 'robots';
// Settings → Streaming: build the kiosk URL from the options.
function streamUrl() {
  const q = new URLSearchParams({ watch: 'robots', players: $('sb-players').value });
  if ($('sb-numbers').checked) q.set('numbers', '1');
  if (!$('sb-log').checked) q.set('log', '0');
  if (!$('sb-pips').checked) q.set('players_list', '0');
  if ($('sb-theme').value !== 'midnight') q.set('theme', $('sb-theme').value);
  if ($('sb-finish').value !== 'glossy') q.set('finish', $('sb-finish').value);
  if ($('sb-palette').value !== 'classic') q.set('palette', $('sb-palette').value);
  if ($('sb-sound').checked) q.set('sound', '1');
  if (!$('sb-music').checked) q.set('music', '0');
  if ($('sb-speed').value !== 'normal') q.set('speed', $('sb-speed').value);
  return `${location.origin}/?${q}`;
}
function renderStreamUrl() { const u = streamUrl(); $('sb-url').value = u; $('sb-open').href = u; }
$('sb-theme').replaceChildren(...Object.keys(THEMES).map(k => el('option', { value: k, textContent: 'Board: ' + (THEME_NAMES[k] ?? k) })));
$('sb-finish').replaceChildren(...FINISHES.map(k => el('option', { value: k, textContent: 'Marbles: ' + (FINISH_NAMES[k] ?? k) })));
$('sb-palette').replaceChildren(...PALETTES.map(([k, t]) => el('option', { value: k, textContent: 'Colours: ' + t })));
for (const id of ['sb-players', 'sb-speed', 'sb-numbers', 'sb-log', 'sb-pips', 'sb-sound', 'sb-music', 'sb-theme', 'sb-finish', 'sb-palette']) $(id).addEventListener('change', renderStreamUrl);
renderStreamUrl();
$('sb-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('sb-url').value); toastAnywhere('Stream URL copied.'); }
  catch { $('sb-url').select(); }
});

// lite=1 (stream page): cheaper drawing for a machine with no graphics card.
// record=<key> (stream page): each game's music is recorded and kept on the server.
const RECORD_KEY = KIOSK ? new URLSearchParams(location.search).get('record') : null;
const LITE = KIOSK && new URLSearchParams(location.search).get('lite') === '1';
let lastLiteDraw = 0;
// ---- Shows (stream page show=<minutes>): a clock, a final game, a tie-breaker, a champion ----
function showLabel() {
  const sh = gameState?.show;
  if (!sh) return '';
  if (sh.tiebreak) return 'Tie-breaker!';
  const left = sh.endsAt - Date.now();
  if (left <= 0) return 'Final game';
  // A game clock, like a sport: 1:00:00, 59:59 … 0:01.
  const sec = Math.ceil(left / 1000), h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, ss = String(sec % 60).padStart(2, '0');
  return `⏱ ${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${ss} to play`;
}
// Every second (cheap): the last ten minutes count in seconds.
// The show's clock: its own line at the top of the right column, apart from the game.
function renderShowClock() {
  const c = $('kb-clock'); if (!c) return; const t = showLabel(); c.textContent = t; c.style.display = t ? '' : 'none';
  // In a timed match the eye goes clock → match score → this game; the month's season moves to the bottom.
  const inMatch = !!t, sb = $('sidebar');
  if (inMatch && $('kb-season').nextElementSibling === $('score-line') && $('score-line').nextElementSibling !== $('game-log')) {
    sb.insertBefore($('kb-season'), $('game-log')); sb.insertBefore($('score-line'), $('game-log'));
  }
  renderMatchScore(inMatch);
  // The log only earns its place with room for a few lines; squeezed below that, it goes.
  const log = $('game-log');
  if (log && sb) {
    let used = 0; for (const ch of sb.children) if (ch !== log) used += ch.offsetHeight;
    log.style.display = sb.clientHeight - used < 140 ? 'none' : '';
  }
}
// The match so far: wins and points per team that has played in it.
function renderMatchScore(show) {
  const box = $('match-score'); if (!box) return;
  const rows = show && leagueTable ? leagueTable.filter(t => t.sessionGames).sort((a, b) => b.sessionWins - a.sessionWins || b.sessionPoints - a.sessionPoints) : [];
  box.style.display = rows.length ? '' : 'none';
  if (!rows.length) return;
  const key = rows.map(t => `${t.color}${t.sessionWins}/${t.sessionPoints}`).join();
  if (box.dataset.key === key) return;   // unchanged: don't rebuild every second
  box.dataset.key = key;
  box.replaceChildren(el('div', { class: 'kb-head' }, 'Match'), el('div', { class: 'standings season' },
    el('div', { class: 'st-row st-head' }, el('span'), el('span'), el('span'), el('span', { class: 'st-rec', title: 'Wins in this match' }, 'W'), el('span', { class: 'st-rec', title: 'Games played in this match' }, 'GP'),
      el('span', { class: 'st-pts', title: 'Points in this match (aggro 2, baggro 3): they break ties in wins' }, 'Pts')),
    ...rows.map((t, k) => el('div', { class: 'st-row', 'data-team': t.color, 'data-card': 'season' },
      el('span', { class: 'st-rank' }, String(k + 1)), el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(t.color)] ?? '#888'}` }),
      el('span', { class: 'st-name' }, `${TEAMS[t.color]?.emoji ?? ''} ${TEAMS[t.color]?.short ?? t.color}`),
      el('span', { class: 'st-rec' }, String(t.sessionWins)), el('span', { class: 'st-rec' }, String(t.sessionGames)),
      el('span', { class: 'st-pts' + (t.sessionPoints > 0 ? ' plus' : t.sessionPoints < 0 ? ' minus' : '') }, `${t.sessionPoints > 0 ? '+' : t.sessionPoints < 0 ? '−' : ''}${Math.abs(t.sessionPoints)}`)))));
}
setInterval(renderShowClock, 1000);
on('showUpdate', ({ tiebreak }) => {
  if (gameState?.show) gameState.show.tiebreak = tiebreak;
  commentator.league([...tiebreak.flatMap((c, i) => [i ? (i === tiebreak.length - 1 ? ' and ' : ', ') : 'Time! ', { team: c }]), ' are level at the top: a tie-breaker decides the match!'], 3);
});
on('showOver', msg => afterAnimations(() => setTimeout(() => showChampionCard(msg), 7000)));   // the last game's card first
function showChampionCard({ champion, standings, minutes }) {
  // The champion's card stays up; then the next show (stream page: a short break first, so YouTube starts a new video).
  const card = $('watch-card'), col = COLOR_MAP[dc(champion)] ?? '#f0c040', t = TEAMS[champion];
  clearTimeout(watchCardTimer);
  card.style.setProperty('--win-color', col);
  card.replaceChildren(
    el('div', { class: 'wc-emoji' }, '🏆'),
    el('div', { class: 'wc-head' }, `${minutes}-minute match · champions`),
    el('div', { class: 'wc-title' }, `${t?.emoji ?? ''} ${t?.name ?? champion}`),
    el('div', { class: 'standings show-final' }, ...standings.map((x, k) => el('div', { class: 'st-row' },
      el('span', { class: 'st-rank' }, String(k + 1)), el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(x.color)] ?? '#888'}` }),
      el('span', { class: 'st-name' }, `${TEAMS[x.color]?.emoji ?? ''} ${TEAMS[x.color]?.short ?? x.color}`),
      el('span', { class: 'st-pts' }, `${x.wins}–${x.games - x.wins}`)))));
  card.style.display = 'flex';
  const a = $('board-area').getBoundingClientRect(), r = $('board-canvas').getBoundingClientRect();
  card.style.left = (r.left - a.left + r.width / 2) + 'px'; card.style.top = (r.top - a.top + r.height / 2) + 'px';
  if (!KIOSK) return;
  const q = new URLSearchParams(location.search), hold = 30000;
  // after=stop: one show, then the end. The champion card stays, the music fades,
  // and (with record=<RECORD_KEY>) the headless streamer is told to stop for good.
  if (q.get('after') !== 'next') {   // a timed match ends the stream unless after=next
    setTimeout(() => {
      card.append(el('div', { class: 'wc-head', style: 'margin-top:0.8rem' }, "Full time. Thanks for watching!"));
      setMusicActive(false);
      const key = q.get('record');
      if (key) fetch(`/stream-break?key=${encodeURIComponent(key)}&stop=1`, { method: 'POST' }).catch(() => {});
      // In OBS (Browser Source, Page permissions: "Advanced access to OBS"): stop the stream ourselves, 20 s after the farewell.
      setTimeout(() => { try { window.obsstudio?.stopStreaming?.(); } catch {} }, 20000);
    }, 8000);
    return;
  }
  setTimeout(() => {
    // break=<seconds>: ask the stream to pause (the headless streamer stops sending), so the next show is a new video.
    const brk = Number(q.get('break')) || 0, key = q.get('record');
    if (brk && key) fetch(`/stream-break?key=${encodeURIComponent(key)}&sec=${brk}`, { method: 'POST' }).catch(() => {});
    setTimeout(() => location.reload(), brk * 1000 + 2000);
  }, hold);
}

function startKiosk() {
  const q = new URLSearchParams(location.search);
  // A fresh stream page: any earlier "the show is over" stop is lifted.
  if (q.get('record')) fetch(`/stream-go?key=${encodeURIComponent(q.get('record'))}`, { method: 'POST' }).catch(() => {});
  const n = Math.min(6, Math.max(2, parseInt(q.get('players'), 10) || 6));
  myName = 'Viewer' + Math.floor(1000 + Math.random() * 9000);
  connect();
  send({ action: 'createRoom', name: myName, totalPlayers: n, matchTo: 0, cube: n === 2, watch: true, speed: q.get('speed') ?? 'normal', show: Number(q.get('match')) || 0, record: q.get('record') || undefined });
}
if (KIOSK) {
  const q = new URLSearchParams(location.search);
  document.body.classList.add('kiosk');
  setMuted(q.get('sound') !== '1');
  setMusicMuted(false);
  setMusic(q.get('music') !== '0');   // music on unless music=0
  // Board numbers are each player's own count, which means nothing to a
  // viewer: off unless numbers=1 (not saved to this browser's settings).
  settings.numbers = q.get('numbers') === '1';
  // Board look per URL: theme=wood, finish=swirl, palette=rainbow (a preset name) or six hex colours without '#'.
  if (THEMES[q.get('theme')]) settings.boardTheme = q.get('theme');
  if (FINISHES.includes(q.get('finish'))) settings.boardFinish = q.get('finish');
  const qp = q.get('palette');
  if (qp) { const preset = PALETTES.find(([k]) => k === qp); const hex = qp.split(',').map(h => '#' + h.replace(/^#/, '')).join(','); settings.palette = preset ? preset[2].join(',') : paletteOf(hex) ? hex : undefined; }
  applyBoardLook();
  setLite(LITE);
  settings.feedback = false;
  applySquareNumbers();
  document.body.classList.toggle('kiosk-nolog', q.get('log') === '0');
  document.body.classList.toggle('kiosk-nolist', q.get('players_list') === '0');
  $('kb-url').textContent = q.get('site') || location.host;
  // A timed match opens with a countdown card, so the stream is up before the first roll (countdown=<seconds>, 0 = none).
  const cd = q.get('match') ? Math.max(0, Math.min(120, Number(q.get('countdown') ?? 10) || 0)) : 0;
  if (cd) kioskCountdown(cd, Number(q.get('match')), startKiosk); else startKiosk();
  // In OBS (advanced access): a fresh load of a match page starts the stream if it is off, so Refresh after "Full time" = a new video.
  if (q.get("match")) try { window.obsstudio?.getStatus?.(s => { if (s && !s.streaming) window.obsstudio.startStreaming?.(); }); } catch {}
}


// ---- Watching: the result card and the standings ----
// Session points, best first: "1 ● McCoy +6".
function standings(score) {
  const g = gameState;
  const rows = g.players.map((p, i) => ({ p, pts: score[i] ?? 0 })).sort((a, b) => b.pts - a.pts);
  return el('div', { class: 'standings' }, ...rows.map((x, k) => el('div', { class: 'st-row' },
    el('span', { class: 'st-rank' }, String(k + 1)),
    el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(x.p.color)] ?? '#888'}` }),
    el('span', { class: 'st-name' }, inLeague() ? teamLabel(x.p.index) : x.p.name),
    el('span', { class: 'st-pts' + (x.pts > 0 ? ' plus' : x.pts < 0 ? ' minus' : '') }, `${x.pts > 0 ? '+' : x.pts < 0 ? '−' : ''}${Math.abs(x.pts)}`))));
}
// "Embers win!" over the board for 10 s: this game's points, then the session.
// Bonk / home: with music on, the music plays the moment in the song's key and
// beat (the effect would clash with it); the bonk keeps its thud.
function momentSound(sound, pi) {
  const color = gameState?.players?.[pi]?.color;
  if (sound === 'bonk') { playBonk(); musicHit(color, lastBumped?.color, lastBumped?.dist != null && lastBumped.dist <= 12); lastBumped = null; }
  else if (sound === 'chime') { if (!musicOn()) playHomeChime(); musicHome(color); }
}
let lastBumped = null;   // the marble the coming bonk sends home (music: its team's voice, heartbreak near home)
let leaveAfter = false;
function leaveNow() {
  leaveAfter = false; $('btn-leave-after').classList.remove('on'); $('btn-leave-after').textContent = 'Leave after this game';
  $('btn-quit').click();
}
$('btn-leave-after').addEventListener('click', () => {
  leaveAfter = !leaveAfter;
  // Already over (the result card is up): leave once the card has had its moment.
  const over = gameState && (gameState.winner != null || gameState.phase === 'GAME_OVER');
  if (leaveAfter && over) { setTimeout(() => { if (leaveAfter) leaveNow(); }, $('watch-card').style.display === 'none' ? 0 : 3000); }
  $('btn-leave-after').classList.toggle('on', leaveAfter);
  $('btn-leave-after').textContent = leaveAfter ? 'Leaving after this game ✓' : 'Leave after this game';
});
let watchCardTimer = null;
function showWatchCard(winnerIndex, result, score) {
  const g = gameState;
  if (!g || winnerIndex == null) return;
  const w = g.players[winnerIndex];
  const losers = result?.losers ?? (result ? g.players.map((_, i) => ({ pi: i, points: result.points })).filter(l => l.pi !== winnerIndex) : []);
  // Up only a few seconds: readable at a glance. The winner, big and in their
  // colour; a stamp for an aggro / baggro (or a dropped double); the marble of
  // the game. The numbers live in the Season table and on the League page.
  const card = $('watch-card'), col = COLOR_MAP[dc(w.color)] ?? '#f0c040';
  card.style.setProperty('--win-color', col);
  const stamps = [
    ...losers.filter(l => (l.mult ?? (result?.baggro ? 3 : result?.aggro ? 2 : 1)) >= 2).map(l => {
      const bag = (l.mult ?? (result?.baggro ? 3 : 2)) === 3;
      return el('div', { class: 'wc-stamp' + (bag ? ' bag' : '') }, bag ? 'BAGGRO!' : 'AGGRO!',
        el('span', { class: 'wc-over' }, ` over ${inLeague() ? teamLabel(l.pi) : g.players[l.pi].name}`));
    }),
    ...(result?.dropped ? [el('div', { class: 'wc-stamp' }, 'DOUBLE DROPPED')] : []),
  ];
  card.replaceChildren(
    el('div', { class: 'wc-emoji' }, inLeague() ? (TEAMS[w.color]?.emoji ?? '🏆') : '🏆'),
    el('div', { class: 'wc-title' }, inLeague() ? `${TEAMS[w.color]?.short ?? w.name} win!` : `${w.name} wins!`),
    ...stamps,
    inLeague() && leagueMvp ? el('div', { class: 'wc-mvp' }, `⭐ MVP: ${marbleFullName(leagueMvp[0], leagueMvp[1])}`) : '');
  { const a = $('board-area').getBoundingClientRect(), r = $('board-canvas').getBoundingClientRect();   // on the board's centre
    card.style.left = (r.left - a.left + r.width / 2) + 'px'; card.style.top = (r.top - a.top + r.height / 2) + 'px'; }
  card.style.display = 'flex';
  clearTimeout(watchCardTimer);
  watchCardTimer = setTimeout(() => { card.style.display = 'none'; }, 12000);
  // "Leave after this game": the result card, then out.
  if (leaveAfter && !KIOSK) setTimeout(() => { if (leaveAfter) leaveNow(); }, 8000);
}


// ---- In-game options: the gear pop-up ----
function setGear(open) {
  $('gear-pop').style.display = open ? 'flex' : 'none';
  $('btn-gear').setAttribute('aria-expanded', String(open));
  $('btn-gear').classList.toggle('on', open);
}
$('btn-gear').addEventListener('click', e => { e.stopPropagation(); setGear($('gear-pop').style.display === 'none'); });
document.addEventListener('click', e => { if (!e.target.closest('#gear-pop, #btn-gear')) setGear(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') setGear(false); });
$('btn-game-profile').addEventListener('click', () => setGear(false));


// ---- Commentary: a feed in the space beside the board ----
// Shown where the board leaves room on the left (the stream page always has it);
// in a game it is a gear option. Newest line at the bottom, older ones fade.
const COMMENT_MAX = 9;
// League lines name teams ("the Rollers"): plural, so the verb right after one
// agrees ("the Rollers takes" → "take", "the Waves's" → "the Waves'"), and a
// line that starts with one gets a capital "The".
const PLURAL = { is: 'are', has: 'have', was: 'were', does: 'do', "isn't": "aren't", "hasn't": "haven't", "doesn't": "don't", "wasn't": "weren't" };
function pluralVerb(str) {
  return str.replace(/^('s)(?=\s|$)/, "'").replace(/^(\s*)([A-Za-z']+)/, (m, sp, w) => {
    if (PLURAL[w]) return sp + PLURAL[w];
    if (/^(?:the|a|an|and|with|to|of|in|on|at|by|for|from|who|that|out|up|back|home|again|still|just|now)$/i.test(w) || !/s$/.test(w) || /ss$/.test(w)) return m;
    if (/ies$/.test(w)) return sp + w.slice(0, -3) + 'y';
    if (/(?:sses|shes|ches|xes|zes|oes)$/.test(w)) return sp + w.slice(0, -2);
    return sp + w.slice(0, -1);
  });
}
function leagueGrammar(parts) {
  if (!inLeague()) return parts;
  const isTeam = x => x && typeof x === 'object' && (x.team || (x.player != null && !x.marble));
  const out = parts.map((x, i) => (typeof x === 'string' && isTeam(parts[i - 1]) ? pluralVerb(x) : x));
  // "The" at the start of the line, or of a sentence ("…5-2. The Embers…").
  let atStart = true;
  return out.map(x => {
    if (typeof x === 'string') { if (x.trim() !== '') atStart = /[.!?…]\s*$/.test(x); return x; }
    const capped = atStart && isTeam(x) ? { ...x, cap: true } : x;
    atStart = false;
    return capped;
  });
}
const commentator = createCommentator((parts, level) => {
  const box = $('commentary');
  if (!box) return;
  parts = leagueGrammar(parts);
  const line = el('div', { class: 'cm-line lvl' + level },
    ...parts.map(x => typeof x === 'string' ? x : (() => {
      const p = gameState?.players?.[x.player];
      const color = x.team ?? (x.marble ? (typeof x.marble[0] === 'number' ? gameState?.players?.[x.marble[0]]?.color : x.marble[0]) : p?.color);
      const text = x.marble ? (TEAMS[color]?.marbles[x.marble[1]]?.name ?? 'a marble')
        : x.team ? (TEAMS[color] ? `The ${TEAMS[color].short}` : color)
        : inLeague() ? (TEAMS[p?.color] ? `The ${TEAMS[p.color].short}` : p?.name) : p?.name;
      return el('span', { class: 'cm-name' }, el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(color)] ?? '#888'}` }), text ?? '?');
    })()));
  box.append(line);
  while (box.children.length > (KIOSK ? 6 : box.classList.contains('in-sidebar') ? 3 : COMMENT_MAX)) box.firstChild.remove();
  [...box.children].forEach((c, i, all) => { c.style.opacity = String(Math.max(0.45, 1 - (all.length - 1 - i) * 0.09)); });
});
function placeCommentary() {
  const box = $('commentary'), area = $('board-area'), cv = $('board-canvas');
  if (!box || !area || !cv) return;
  // Watching / the stream page: the board sits right, and the whole gap left of
  // it is one column for the logo and the commentary. Playing: the board is
  // centred and the commentary takes the left gap.
  const stream = KIOSK || document.body.classList.contains('streamview');
  const room = stream ? area.clientWidth - cv.clientWidth - 24 : (area.clientWidth - cv.clientWidth) / 2 - 28;
  const want = KIOSK ? new URLSearchParams(location.search).get('commentary') !== '0' : commentaryOn();
  // No room beside the board (a small screen): the feed goes in the sidebar,
  // above the move log, newest lines only.
  const beside = KIOSK || room >= (stream ? 120 : 180);
  const home = beside ? area : $('sidebar');
  if (box.parentElement !== home) { if (beside) area.append(box); else $('sidebar').insertBefore(box, $('game-log')); }
  box.classList.toggle('in-sidebar', !beside);
  box.style.display = want ? 'flex' : 'none';
  box.style.width = beside ? (stream ? room : Math.min(room, 460)) + 'px' : '';
  // Text scales with the column (the stream page has its own large sizes).
  // One text size for the commentary, the season table and the game's rows (the stream page has its own).
  const svFont = `${Math.max(0.85, Math.min(1.35, room / 250))}rem`;
  box.style.fontSize = beside && stream && !KIOSK ? svFont : '';
  document.body.style.setProperty('--sv-font', svFont);
  // The logo and address: as wide as the column, on top; the commentary stops below.
  const brand = $('kiosk-brand');
  brand.classList.toggle('fits', beside && stream);
  brand.style.width = Math.max(100, room - 12) + 'px';
  // A narrow column gets the square logo (marbles over the name).
  const square = room < 330, img = brand.querySelector('img');
  brand.classList.toggle('square', square);
  const src = square ? 'img/logo-square.svg' : 'img/logo.svg';
  if (!img.src.endsWith(src)) img.src = src;
  $('kb-url').style.fontSize = KIOSK && !square ? '' : `${Math.max(0.7, Math.min(1.5, room / 260))}rem`;
  box.style.maxHeight = beside && brand.offsetHeight ? Math.max(0, area.clientHeight - brand.offsetTop - brand.offsetHeight - 40) + 'px' : '';
  // The dice: on the board's square, in its top-right corner. The cube: by its owner.
  const a = area.getBoundingClientRect(), c = cv.getBoundingClientRect(), d = $('dice-area');
  d.style.left = (c.right - a.left - d.offsetWidth - 22) + 'px';
  d.style.top = (c.top - a.top + 22) + 'px';
  placeBoardCube();
  if ($('cube-offer').classList.contains('cube-modal')) centreOnBoard($('cube-offer'));
}
// The double to answer goes where it hides none of the board: in the widest
// free space beside it (centred vertically), else in a corner of the board's
// square, outside the round board, overlapping as little as possible.
function centreOnBoard(elx) {
  const a = $('board-area').getBoundingClientRect(), r = $('board-canvas').getBoundingClientRect();
  const left = r.left - a.left, right = a.right - r.right, gap = Math.max(left, right);
  elx.style.position = ''; elx.style.maxWidth = '';
  if (gap >= 180) {
    // Beside the board, in the wider gap, shrunk to fit it.
    elx.style.maxWidth = (gap - 16) + 'px';
    elx.style.left = (left >= right ? left / 2 : r.right - a.left + right / 2) + 'px';
    elx.style.top = (r.top - a.top + r.height / 2) + 'px';
  } else {
    // No room beside the board: over the top of the sidebar.
    const sb = $('sidebar').getBoundingClientRect();
    elx.style.position = 'fixed';
    elx.style.maxWidth = (sb.width - 16) + 'px';
    elx.style.left = (sb.left + sb.width / 2) + 'px';
    elx.style.top = (sb.top + 16 + (elx.offsetHeight || 140) / 2) + 'px';
  }
}
// The cube on the board, next to its owner's base and in their colour; centred: at the board's side.
function placeBoardCube() {
  const bc = $('board-cube'), c = gameState?.cube, cv = $('board-canvas');
  if (!bc) return;
  if (!c || !cv.width || !$('screen-game').classList.contains('active')) { bc.style.display = 'none'; return; }
  const a = $('board-area').getBoundingClientRect(), r = cv.getBoundingClientRect(), k = r.width / cv.width;
  let x, y;
  if (c.owner != null) {
    const b3 = getBasePosition(c.owner, 3), b2 = getBasePosition(c.owner, 2);
    if (b3 && b2) { x = b3.x + (b3.x - b2.x) * 1.6; y = b3.y + (b3.y - b2.y) * 1.6; }
  }
  if (x == null) { x = cv.width * 0.06; y = cv.height / 2; }
  bc.style.left = (r.left - a.left + x * k) + 'px';
  bc.style.top = (r.top - a.top + y * k) + 'px';
  bc.textContent = String(c.value);
  const col = c.owner != null ? COLOR_MAP[dc(gameState.players[c.owner]?.color)] : null;
  bc.style.setProperty('--cube-color', col ?? '#c8920a');
  bc.classList.toggle('dead', c.owner != null && cubeDead(c.owner));
  bc.title = c.owner != null ? `Cube at ${c.value}: ${playerName(c.owner)} owns it` : `Cube at ${c.value}, centred`;
  bc.style.display = 'flex';
}
$('kb-url').textContent = new URLSearchParams(location.search).get('site') || location.host;
$('board-area').append($('dice-area'));   // the dice sit on the board (every game)
new ResizeObserver(placeCommentary).observe($('board-area'));
new ResizeObserver(placeCommentary).observe($('board-canvas'));
$('kiosk-brand').querySelector('img').addEventListener('load', placeCommentary);
// Players: off unless they turn it on; watchers: on unless they turned it off.
const commentaryOn = () => settings.commentary ?? true;
$('btn-gear').addEventListener('click', () => { $('opt-commentary').checked = commentaryOn(); });
$('opt-commentary').addEventListener('change', e => { settings.commentary = e.target.checked; saveSettings(); placeCommentary(); });


// The music podcast link: shown once the feed has episodes.
fetch('/podcast.xml', { method: 'HEAD' }).then(r => { if (r.ok && !KIOSK) $('nav-podcast').style.display = ''; }).catch(() => {});

// ---- The live stream link (server setting STREAM_URL) ----
fetch('/site.json').then(r => r.json()).then(({ streamUrl }) => {
  if (!streamUrl || KIOSK) return;
  $('nav-live').href = streamUrl; $('nav-live').style.display = '';
  $('play-live-link').href = streamUrl; $('play-live').style.display = '';
}).catch(() => {});


// ---- Admin → Stream: the stream link, the AI commentator, the YouTube chat ----
on('adminSettings', ({ settings: st, recordKey, providers, knownPrices, status, saved, bad, persisted }) => {
  if (adminTab !== 'stream') return;
  if (saved === true) toastAnywhere('✓ Saved');
  if (bad?.length) toastAnywhere('Not saved (check these): ' + bad.join(', '));
  const field = (id, label, value, opts = {}) => el('label', { class: 'as-field' + (opts.wide ? ' wide' : '') },
    el('span', { class: 'as-label' }, label),
    (() => { const i = el('input', { id, type: opts.type ?? 'text', value: value ?? '', placeholder: opts.placeholder ?? '', autocomplete: 'off', spellcheck: false }); if (opts.list) i.setAttribute('list', opts.list); return i; })(),
    opts.help ? el('span', { class: 'muted as-help' }, opts.help) : '');
  const provSel = el('select', { id: 'as-aiProvider' }, ...Object.entries(providers).map(([k, p]) => el('option', { value: k, textContent: p.label })));
  provSel.value = st.aiProvider;
  const models = el('datalist', { id: 'as-models' }, ...Object.keys(knownPrices).map(m => el('option', { value: m })));
  const on_ = el('input', { type: 'checkbox', id: 'as-aiEnabled' }); on_.checked = st.aiEnabled === '1';
  const ai = status?.ai, yt = status?.youtube;
  const money = x => '$' + (x < 1 ? x.toFixed(3) : x.toFixed(2));
  // Cost estimate: measured per-call averages when there are any, else ~1,500 tokens in, ~400 out.
  const estimate = () => {
    const every = Math.max(6, +$('as-aiEverySec').value || 15), kp = knownPrices[$('as-aiModel').value] ?? [0, 0];
    const pin = $('as-aiPriceIn').value !== '' ? +$('as-aiPriceIn').value : kp[0], pout = $('as-aiPriceOut').value !== '' ? +$('as-aiPriceOut').value : kp[1];
    const inT = ai?.calls ? ai.inTok / ai.calls : 1500, outT = ai?.calls ? ai.outTok / ai.calls : 400;
    const perHour = (3600 / every) * (inT * pin + outT * pout) / 1e6;
    $('as-estimate').textContent = pin || pout ? `≈ ${money(perHour)} an hour at most (${Math.round(3600 / every)} lines an hour; less when nothing happens), ≈ ${money(perHour * 24)} a day if it runs all day.` : 'Enter the model\'s prices to see a cost estimate.';
  };
  const box = el('div', { class: 'admin-stream' },
    persisted ? '' : el('p', { class: 'sev-blunder' }, 'The database is off on this server: settings last only until a restart.'),
    el('h3', {}, 'Streaming to YouTube'),
    el('p', { class: 'muted' }, 'The server streams by itself (no OBS): at each start time it goes live with one match, and stops after "Full time". Only these games count in the league.'),
    field('as-ytStreamKey', 'YouTube stream key', st.ytStreamKey, { type: 'password', placeholder: st.ytStreamKey ? 'saved (type to replace, clear to remove)' : 'YouTube Studio → Go live → Stream → Stream key', help: 'Kept on the server only.' }),
    el('div', { class: 'as-row' },
      field('as-streamTimes', 'Start times (daily)', st.streamTimes, { placeholder: '20:00 or 12:00, 20:00', help: 'Server time, 24-hour. Blank = only by hand.' }),
      field('as-streamMinutes', 'Match length (min)', st.streamMinutes),
      field('as-streamPlayers', 'Teams', st.streamPlayers)),
    (() => {
      const lv = status?.live, b = el('button', { class: lv?.live ? 'secondary' : 'btn-go' }, lv?.live ? '■ Stop now' : '● Go live now');
      b.addEventListener('click', () => send({ action: 'adminStreamNow', on: !lv?.live }));
      return el('div', { class: 'as-status' }, lv?.live ? `● Live since ${fmtTime(lv.since)}  ` : `Off air${lv?.times?.length ? ' · starts daily at ' + lv.times.join(', ') : ''}${lv?.hasKey ? '' : ' · no stream key yet'}  `, b);
    })(),
    recordKey ? el('p', { class: 'muted' }, 'Using OBS instead? Its Browser Source needs this link (keep it private): ',
      el('code', { style: 'user-select:all;word-break:break-all' }, `${location.origin}/?watch=robots&players=6&match=60&record=${recordKey}`)) : '',
    el('h3', {}, 'Stream link'),
    field('as-streamUrl', 'Live stream address', st.streamUrl, { wide: true, placeholder: 'https://www.youtube.com/@yourchannel/live', help: 'Shown as "Live on YouTube" in the side menu and on the Play page. Your channel\'s /live address always points at the current stream.' }),
    el('h3', {}, 'AI commentator'),
    el('label', { class: 'as-check' }, on_, ' On (robot stream rooms, only while someone watches)'),
    el('label', { class: 'as-field' }, el('span', { class: 'as-label' }, 'Provider'), provSel),
    field('as-aiModel', 'Model', st.aiModel, { list: 'as-models', placeholder: 'model id', help: 'Anthropic: claude-opus-5-5 (default), claude-sonnet-5-5, claude-haiku-5-5. Google or OpenAI-compatible: that provider\'s model id.' }), models,
    field('as-aiKey', 'API key', st.aiKey, { type: 'password', placeholder: st.aiKey ? 'saved (type to replace, clear to remove)' : 'paste your API key', help: 'Kept on the server only.' }),
    field('as-aiBaseUrl', 'Base URL (OpenAI-compatible)', st.aiBaseUrl, { placeholder: 'https://api.openai.com/v1', help: 'Only for the OpenAI-compatible provider: any server that speaks the OpenAI chat API.' }),
    el('div', { class: 'as-row' },
      field('as-aiPriceIn', '$ per 1M input tokens', st.aiPriceIn, { placeholder: String(knownPrices[st.aiModel]?.[0] ?? '') }),
      field('as-aiPriceOut', '$ per 1M output tokens', st.aiPriceOut, { placeholder: String(knownPrices[st.aiModel]?.[1] ?? '') })),
    el('div', { class: 'as-row' },
      field('as-aiEverySec', 'At most one line every (s)', st.aiEverySec),
      field('as-aiDailyCalls', 'Daily cap (calls)', st.aiDailyCalls)),
    el('div', { id: 'as-estimate', class: 'muted' }),
    ai ? el('div', { class: 'as-status' }, `Today: ${ai.calls} / ${ai.limit} calls · ${ai.inTok.toLocaleString()} in / ${ai.outTok.toLocaleString()} out tokens · ${money(ai.cost)}`
      + (ai.lastAt ? ` · last ${fmtTime(ai.lastAt)}` : '') + (ai.ready ? '' : ' · not active (off, or missing model / key)'),
      ai.lastError ? el('div', { class: 'sev-blunder' }, `Last error ${fmtTime(ai.lastError.at)}: ${ai.lastError.message}`) : '') : '',
    el('h3', {}, 'YouTube chat'),
    field('as-youtubeKey', 'YouTube Data API key', st.youtubeKey, { type: 'password', placeholder: st.youtubeKey ? 'saved (type to replace, clear to remove)' : 'paste a Google Cloud API key with the YouTube Data API v3 enabled', help: 'Lets the commentator read the stream chat. Kept on the server only.' }),
    field('as-youtubeSource', 'Channel or stream', st.youtubeSource, { wide: true, placeholder: st.streamUrl || '@yourchannel, or the stream\'s URL', help: 'Blank = the stream link above.' }),
    field('as-chatEverySec', 'Read the chat every (s)', st.chatEverySec, { help: 'YouTube allows about 10,000 quota units a day; one read costs 5, so 60 s works around the clock.' }),
    yt ? el('div', { class: 'as-status' }, `Status: ${yt.state}` + (yt.video ? ` · video ${yt.video}` : '') + (yt.lastPoll ? ` · last read ${fmtTime(yt.lastPoll)}` : '') + ` · ${yt.messages} messages · ${yt.quota?.units ?? 0} quota units today`,
      yt.lastError ? el('div', { class: 'sev-blunder' }, `Last error ${fmtTime(yt.lastError.at)}: ${yt.lastError.message}`) : '') : '',
    el('div', { class: 'btn-row' }, (() => {
      const b = el('button', { class: 'btn-go' }, 'Save');
      b.addEventListener('click', () => {
        const v = id => $('as-' + id).value;
        send({ action: 'adminSaveSettings', settings: {
          streamUrl: v('streamUrl'), ytStreamKey: v('ytStreamKey'), streamTimes: v('streamTimes'), streamMinutes: v('streamMinutes'), streamPlayers: v('streamPlayers'), aiEnabled: $('as-aiEnabled').checked ? '1' : '0', aiProvider: v('aiProvider'), aiModel: v('aiModel'),
          aiKey: v('aiKey'), aiBaseUrl: v('aiBaseUrl'), aiPriceIn: v('aiPriceIn'), aiPriceOut: v('aiPriceOut'),
          aiEverySec: v('aiEverySec'), aiDailyCalls: v('aiDailyCalls'), youtubeKey: v('youtubeKey'), youtubeSource: v('youtubeSource'), chatEverySec: v('chatEverySec'),
        } });
      });
      return b;
    })(), (() => { const b = el('button', { class: 'secondary' }, 'Refresh status'); b.addEventListener('click', adminLoad); return b; })()));
  $('admin-content').replaceChildren(box);
  for (const id of ['as-aiEverySec', 'as-aiModel', 'as-aiPriceIn', 'as-aiPriceOut']) $(id).addEventListener('input', estimate);
  const showBase = () => { $('as-aiBaseUrl').closest('label').style.display = provSel.value === 'openai' ? '' : 'none'; };
  provSel.addEventListener('change', showBase); showBase(); estimate();
});

// ---- AI commentary lines and the stream's YouTube chat (watch rooms) ----
let aiLineAt = 0;
on('aiComment', ({ text }) => {
  aiLineAt = Date.now();
  // Names in the line get their colour, like the template commentary.
  const names = (gameState?.players ?? []).map((p, i) => [p.name, i]).filter(([n]) => n).sort((a, b) => b[0].length - a[0].length);
  const parts = [];
  let rest = String(text);
  if (names.length) {
    const re = new RegExp(`(${names.map(([n]) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
    let last = 0;
    for (const m of rest.matchAll(re)) { parts.push(rest.slice(last, m.index)); parts.push({ player: names.find(([n]) => n === m[1])[1] }); last = m.index + m[1].length; }
    parts.push(rest.slice(last));
  } else parts.push(rest);
  commentator.direct(['🎙 ', ...parts.filter(x => x !== '')], 'ai');
});
on('streamChat', ({ messages }) => {
  // Without the AI commentator, greet new chatters now and then.
  if (Date.now() - aiLineAt < 120000) return;
  for (const m of messages) commentator.chatter(m.author);
});


// ---- League (robot stream): notes, state, marble of the game ----
let leagueMvp = null;
let lastMover = {};   // seat → marble id of its last move (who did the bonking)
on('marbleMoved', ({ playerIndex, marbleId }) => { lastMover[playerIndex] = marbleId; });
on('leagueNote', ({ level, parts }) => commentator.league(parts, level));
on('leagueState', st => { if (st.mvp !== undefined) leagueMvp = st.mvp; if (st.mvp === undefined && st.teams) leagueMvp = null; if (st.table) { leagueTable = st.table; leagueMonth = st.season; renderCube(); } if (st.game) leagueGame = st.game; });
let leagueGame = null;
// Team cards: hover a team in the season table (its month and career) or in
// the game's list (this game so far). League rooms only.
const teamCardEl = el('div', { id: 'team-card', style: 'display:none' });
document.body.append(teamCardEl);
function teamCard(color, kind) {
  const t = TEAMS[color]; if (!t) return null;
  const cap = t.marbles[captainOf(color)]?.name;
  const stat = (v, k) => el('div', { class: 'mc-stat' }, el('b', {}, String(v ?? 0)), el('span', {}, k));
  const head = [el('div', { class: 'mc-name' }, el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(color)] ?? '#888'}` }), `${t.emoji} ${t.name}`),
    el('div', { class: 'mc-team' }, `Captain ${cap}`)];
  if (kind === 'game') {
    const g = leagueGame?.[color] ?? {};
    return [...head, el('div', { class: 'mc-where' }, 'This game'),
      el('div', { class: 'mc-stats' }, stat(g.homes, 'home'), stat(g.distance, 'spaces'), stat(g.turns ? (g.pips / g.turns).toFixed(1) : '–', 'pips / turn'), stat(g.bonks, 'bonks'), stat(g.bonked, 'bonked'),
        stat(g.rolls, 'rolls'), stat(g.sixes, 'sixes'), stat(g.doubles, 'doubles'), stat(g.hubTrips, 'hub trips'),
        stat(g.exits, 'left base'), stat(g.starSpaces, 'star hops'), stat(g.hubTurns, 'hub waits'), stat(g.maxDeficit, 'most behind'))];
  }
  loadMarbleStats();
  const s = leagueTable?.find(x => x.color === color) ?? leagueTeams?.[color]?.season ?? {}, c = leagueTeams?.[color]?.career ?? {};
  const pct = (a, b) => (b ? `${Math.round(100 * a / b)}%` : '–');
  return [...head, el('div', { class: 'mc-where' }, `Season · ${leagueMonthName(leagueMonth)}`),
    el('div', { class: 'mc-stats' }, stat(s.games, 'games'), stat(s.wins, 'wins'), stat(`${(s.par ?? 0) >= 0 ? '+' : '−'}${Math.abs(s.par ?? 0).toFixed(1)}`, 'above par'), stat(s.points, 'points')),
    el('div', { class: 'mc-where' }, 'Career'),
    el('div', { class: 'mc-stats' }, stat(c.games, 'games'), stat(c.wins, 'wins'), stat(pct(c.wins ?? 0, c.games ?? 0), 'win %'), stat(c.bestStreak, 'best streak'),
      stat(c.bonks, 'bonks'), stat(c.bonked, 'bonked'), stat(c.comebacks, 'comebacks'), stat(c.turns ? ((c.pips ?? 0) / c.turns).toFixed(1) : '–', 'pips / turn'))];
}
document.addEventListener('mouseover', e => {
  const row = e.target.closest?.('[data-card][data-team]');
  if (!row || !(inLeague() || row.closest('#screen-league'))) { teamCardEl.style.display = 'none'; return; }
  const kids = teamCard(row.dataset.team, row.dataset.card);
  if (!kids) return;
  teamCardEl.replaceChildren(...kids);
  teamCardEl.style.display = 'block';
  const r = row.getBoundingClientRect();
  const onPage = !!row.closest('#screen-league');   // League page: beside the name; in a game: left of the sidebar
  teamCardEl.style.left = `${!onPage && r.left - teamCardEl.offsetWidth - 10 >= 8 ? r.left - teamCardEl.offsetWidth - 10 : Math.min(innerWidth - teamCardEl.offsetWidth - 8, r.right + 12)}px`;
  teamCardEl.style.top = `${Math.min(innerHeight - teamCardEl.offsetHeight - 8, Math.max(8, r.top - 10))}px`;
});
let leagueTable = null, leagueMonth = null;


// ---- The League page (public): /league.json ----
let leagueData = null, leagueTab = 'standings';
function loadLeague() { fetch('/league.json').then(r => r.json()).then(d => { leagueData = d; renderLeague(); }).catch(() => { $('league-content').textContent = 'Could not load the league.'; }); }
for (const b of document.querySelectorAll('#league-tabs .chip')) b.addEventListener('click', () => {
  leagueTab = b.dataset.t; for (const x of document.querySelectorAll('#league-tabs .chip')) x.classList.toggle('on', x === b); renderLeague();
});
const lgDot = c => el('span', { class: 'log-dot', style: `background:${COLOR_MAP[dc(c)] ?? '#888'}` });
const lgPct = (a, b) => (b ? Math.round(100 * (a ?? 0) / b) + '%' : '–');
const lgSgn = x => (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x ?? 0);
// League tables: click any column header to sort by it (again to reverse).
// Numbers sort as numbers ("+3", "−2", "1,234", "45%", "12 pips"), text as text, "–" last.
const lgSorts = {};   // table key → { col, dir }
const lgDate = t => { const x = el('span', {}, fmtTime(t)); x.dataset.v = String(t ?? 0); return x; };
function cellKey(c) {
  if (c?.dataset?.v != null) return Number(c.dataset.v);   // e.g. a date: sorts by time
  const t = (typeof c === 'string' ? c : c?.textContent ?? '').trim();
  if (t === '' || t === '–') return null;
  const n = t.replace(/[−–]/g, '-').replace(/[,+%]|\s*pips?$/g, '').trim();
  return /^-?\d+(\.\d+)?$/.test(n) ? Number(n) : t.toLowerCase();
}
// What each League column means (hover a header).
const LG_HELP = {
  'Played': 'Games played', 'Won': 'Games won', 'Win %': 'Share of games won (an even share: 50% in 2-team games, 17% in 6-team games)',
  'Above par': 'Wins above par: a win in a game of n teams counts 1 − 1/n, a loss −1/n, so every game size counts fairly. The season is ranked by this',
  'Strength': 'How likely the team is to win against the teams it actually faced, all game sizes together (1.00 = average; 1.50 wins half again as often)',
  'Points': 'Money-style points: each loser pays the winner 1, 2 for an aggro (nothing home), 3 for a baggro (all four still in base)',
  'Bonks': 'Opposing marbles sent back to base', 'Bonked': 'Times sent back to base', 'Streak': 'Current winning streak', 'Best': 'Longest winning streak',
  'Comebacks': 'Wins from 30+ pips behind', 'Wire to wire': 'Wins that led from start to finish', "Aggro'd": 'Losses with nothing home (aggro) or all in base (baggro)',
  'Sixes / roll': 'Sixes per roll (two dice: 0.33 is average)', 'Pips / turn': 'Race progress per turn: hub and star-circle shortcuts count in full; bonks and going round again count against',
  'Spaces': 'Squares moved by the dice (shortcuts count as their steps)', 'Left base': 'Marbles brought out of base', 'Star circle': 'Hops along the star circle',
  'Hub escape': 'Share of hub waits that ended with a 1 (getting out)', 'Home line': 'Times going past home and round again', 'Hub hits': 'Bonks in the hub', 'Star hits': 'Bonks on a star',
  'Homes': 'Marbles got home', 'First home': "Games where this marble was the team's first home", '⭐ MVP': 'Marble of the game awards', 'In hub': 'Trips into the hub',
  'Games': 'Games played', 'Holder': 'Who holds it (hover for their card)', 'Set': 'When it was set', 'Rolls': 'Rolls in the game', 'Margin': 'Pips the runner-up still had to go',
};
function lgTable(head, rows, key = head.join('|')) {
  const table = el('table', { class: 'table league-table sortable' });
  const tbody = el('tbody');
  const keyed = rows.map((r, i) => ({ r, i, keys: r.map(cellKey) }));
  const render = () => {
    const st = lgSorts[key];
    const order = st ? [...keyed].sort((a, b) => {
      const x = a.keys[st.col], y = b.keys[st.col];
      if (x === null && y === null) return a.i - b.i;
      if (x === null) return 1;
      if (y === null) return -1;
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return (c || a.i - b.i) * st.dir;
    }) : keyed;
    tbody.replaceChildren(...order.map(({ r }) => el('tr', {}, ...r.map(c => el('td', {}, c)))));
    ths.forEach((th, i) => th.dataset.sort = st?.col === i ? (st.dir > 0 ? 'asc' : 'desc') : '');
  };
  const ths = head.map((h, i) => {
    const th = el('th', { title: (LG_HELP[h] ? LG_HELP[h] + ' · ' : '') + 'click to sort' }, h);
    th.addEventListener('click', () => {
      const st = lgSorts[key];
      // Numbers start high-to-low, text A–Z; a second click reverses.
      const firstDir = typeof keyed.find(k => k.keys[i] !== null)?.keys[i] === 'number' ? -1 : 1;
      lgSorts[key] = st?.col === i ? { col: i, dir: -st.dir } : { col: i, dir: firstDir };
      render();
    });
    return th;
  });
  table.append(el('thead', {}, el('tr', {}, ...ths)), tbody);
  render();
  return table;
}
function renderLeague() {
  const d = leagueData, box = $('league-content');
  if (!d) return;
  // The hover cards use the same numbers.
  leagueTeams = Object.fromEntries(d.teams.map(t => [t.color, t])); marbleStats = Object.fromEntries(d.marbles.map(m => [`${m.color}:${m.mid}`, m])); marbleStatsAt = Date.now();
  const teamCell = t => el('span', { class: 'lg-team', 'data-team': t.color, 'data-card': 'season' }, lgDot(t.color), `${t.emoji ?? ''} ${t.name}`);
  if (leagueTab === 'standings') {
    const season = [...d.teams].sort((a, b) => (b.season.par ?? 0) - (a.season.par ?? 0) || (b.season.points ?? 0) - (a.season.points ?? 0) || (b.season.wins ?? 0) - (a.season.wins ?? 0));
    const parTxt = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v ?? 0).toFixed(1)}`;
    const career = [...d.teams].sort((a, b) => (b.career.wins ?? 0) / Math.max(1, b.career.games ?? 0) - (a.career.wins ?? 0) / Math.max(1, a.career.games ?? 0));
    box.replaceChildren(
      el('h3', {}, `Season ${d.season}`),
      lgTable(['#', 'Team', 'Played', 'Won', 'Above par', 'Strength', 'Points', 'Bonks'], season.map((t, i) => [String(i + 1), teamCell(t), String(t.season.games ?? 0), String(t.season.wins ?? 0), parTxt(t.season.par), (t.strength ?? 1).toFixed(2), lgSgn(t.season.points), String(t.season.bonks ?? 0)])),
      el('p', { class: 'muted', style: 'font-size:0.85rem' }, 'Above par: wins counted fairly across game sizes (a win is worth 1 − 1/n, a loss −1/n, with n teams in the game). Strength: how likely a team is to win against the field it faced (1.00 = average; 1.50 wins half again as often), fitted to every game this month.'),
      el('h3', {}, 'All time'),
      lgTable(['Team', 'Captain', 'Played', 'Won', 'Win %', 'Points', 'Streak', 'Best', 'Comebacks', 'Wire to wire', 'Aggro\'d', 'Sixes / roll', 'Pips / turn', 'Spaces', 'Left base', 'Star circle', 'Hub escape', 'Home line', 'Hub hits', 'Star hits'],
        career.map(t => { const c = t.career; return [teamCell(t), t.captain ?? '', String(c.games ?? 0), String(c.wins ?? 0), lgPct(c.wins, c.games), lgSgn(c.points), String(c.streak ?? 0), String(c.bestStreak ?? 0), String(c.comebacks ?? 0), String(c.wireToWire ?? 0), String((c.aggrosTaken ?? 0) + (c.baggrosTaken ?? 0)), c.rolls ? ((c.sixes ?? 0) / c.rolls).toFixed(2) : '–', c.turns ? ((c.pips ?? 0) / c.turns).toFixed(1) : '–',
          (c.distance ?? 0).toLocaleString(), String(c.exits ?? 0), String(c.starSpaces ?? 0), c.hubWaits ? `${Math.round(100 * (c.hubExits ?? 0) / c.hubWaits)}%` : '–', String(c.goArounds ?? 0), String(c.hubHits ?? 0), String(c.circleHits ?? 0)]; })),
      d.rivals.length ? el('h3', {}, 'Rivalries (bonks between them)') : '',
      d.rivals.length ? lgTable(['Teams', 'Bonks'], d.rivals.map(r => { const [a, b] = r.id.split('|'); return [el('span', {}, lgDot(a), TEAMS[a]?.short, ' vs ', lgDot(b), TEAMS[b]?.short), String(r.bonks)]; })) : '');
  } else if (leagueTab === 'marbles') {
    const ms = [...d.marbles].sort((a, b) => (b.bonks ?? 0) - (a.bonks ?? 0));
    box.replaceChildren(el('p', { class: 'muted' }, 'Click any column to sort.'), lgTable(['Marble', 'Team', 'Games', 'Spaces', 'Left base', 'Star circle', 'Bonks', 'Bonked', 'Homes', 'First home', '⭐ MVP', 'In hub', 'Hub escape', 'Home line', 'Hub hits', 'Star hits'],
      ms.map(m => [el('span', { class: 'lg-marble', title: m.bio ?? '' }, lgDot(m.color), (m.name ?? m.id) + (m.captain ? ' Ⓒ' : '')), m.team, String(m.games ?? 0), (m.distance ?? 0).toLocaleString(), String(m.exits ?? 0), String(m.starSpaces ?? 0), String(m.bonks ?? 0), String(m.bonked ?? 0), String(m.homes ?? 0), String(m.firstHomes ?? 0), String(m.mvps ?? 0), String(m.hubTrips ?? 0),
        m.hubTurns ? `${Math.round(100 * (m.hubExits ?? 0) / m.hubTurns)}%` : '–', String(m.goArounds ?? 0), String(m.hubHits ?? 0), String(m.circleHits ?? 0)])));
  } else if (leagueTab === 'records') {
    const names = { mostDistanceGame: 'Most spaces by a marble in a game', mostBonksMarbleGame: 'Most bonks by a marble in a game', mostBonksGame: 'Most bonks in a game', biggestComeback: 'Biggest comeback (pips behind)', longestGame: 'Longest game (rolls)', closestFinish: 'Closest finish (pips)', bestTurn: 'Monster Turn: most pips in one turn', longestStreak: 'Longest winning streak', mostSixesGame: 'Most sixes in a game' };
    box.replaceChildren(d.records.length ? lgTable(['Record', '', 'Holder', 'Set'], d.records.map(r => [names[r.k] ?? r.k, String(r.v), TEAMS[String(r.holder ?? '').split(':')[0]] ? el('span', { 'data-team': String(r.holder).split(':')[0], 'data-card': 'season', class: 'lg-holder' }, r.detail ?? r.holder) : (r.detail ?? r.holder ?? ''), lgDate(r.at)])) : el('p', { class: 'muted' }, 'No records yet: the robots need to play some games.'));
  } else {
    // Each game opens in the replay + analysis (kept 90 days).
    const replay = id => { if (!id) return ''; const b = el('button', { class: 'secondary small-btn', title: 'Replay and analysis' }, '▶ Replay'); b.addEventListener('click', () => { connect(); send({ action: 'openGame', id }); }); return b; };
    box.replaceChildren(d.recent.length ? lgTable(['When', 'Players', 'Winner', 'Bonks', 'Rolls', 'Margin', '⭐', ''], d.recent.map(g => {
      const s = g.summary ?? {}, [mc, mi] = (s.mvp ?? '').split(':');
      return [lgDate(g.at), String(g.players), el('span', {}, lgDot(g.winner), TEAMS[g.winner]?.name ?? g.winner), String(s.bonks ?? 0), String(s.turns ?? 0), s.margin ? `${s.margin} pips` : '–', mc ? (TEAMS[mc]?.marbles[+mi]?.name ?? '') : '', replay(s.gameId)];
    })) : el('p', { class: 'muted' }, 'No games yet.'));
  }
}

// Full-screen "starts in" card before a timed match.
function kioskCountdown(sec, minutes, done) {
  const n = el('div', { class: 'kc-num' }, String(sec));
  const box = el('div', { id: 'kiosk-countdown' },
    el('img', { src: 'img/logo.svg', alt: 'TurboMarbles' }),
    el('div', { class: 'kc-title' }, minutes ? `${minutes}-minute match` : 'Match'),
    el('div', { class: 'kc-sub' }, 'starts in'), n,
    el('div', { class: 'kc-url' }, new URLSearchParams(location.search).get('site') || location.host));
  document.body.append(box);
  // In OBS: say whether the page may start/stop the stream (needs Page permissions → Advanced access to OBS, level 5).
  try { window.obsstudio?.getControlLevel?.(lv => box.append(el('div', { class: 'kc-obs' }, lv >= 5 ? 'OBS control: on' : `OBS control: off (level ${lv}) · set Page permissions → Advanced access to OBS`))); } catch {}
  const t = setInterval(() => {
    if (--sec > 0) { n.textContent = String(sec); return; }
    clearInterval(t); box.classList.add('gone'); setTimeout(() => box.remove(), 800); done();
  }, 1000);
}

// ---- Analyze live: follow a game played at a table ----
// Set up the board (click a marble, then its place), enter each roll, get the best plays,
// pick the one that was made. The server (src/PositionLab.js) keeps the game and the rules;
// the decisions build up as a report in the analysis panel.
let lab = null;            // the last labState
let labEdit = false;       // moving marbles by hand
let labPick = null;        // editing: { pi, id } of the marble picked up
let labDice = [];          // dice entered so far
let labSel = null;         // the play shown on the board
let labAll = false;        // the whole list of plays, not just the best few
let labWho = 0;            // set-up form: who rolls first
const labForm = { n: 2, names: [], colors: [] };
const LAB_KEY = 'tm_lab';
const labId = () => { try { return localStorage.getItem(LAB_KEY); } catch { return null; } };
const setLabId = id => { try { id ? localStorage.setItem(LAB_KEY, id) : localStorage.removeItem(LAB_KEY); } catch { /* private window */ } };
const labSend = m => { connect(); send({ id: lab?.id, ...m }); };

function openLab() {
  labOn = true; viewingStored = true; storedEndedAt = null;
  lab = null; labEdit = false; labPick = null; labDice = []; labSel = null;
  myPlayerIndex = 0;
  $('ap-title').textContent = 'Live Analysis';
  $('game-layout').classList.add('analysis-mode', 'lab-mode');
  $('analysis-panel').style.display = 'flex';
  $('lab-box').style.display = '';
  $('btn-ap-dice').style.display = 'none';
  $('win-overlay').style.display = 'none';
  show('screen-game'); setMusicActive(false);
  labSetup();
  initBoard($('board-canvas'));
  labShow();
  if (labId()) labSend({ action: 'labResume', id: labId() });   // carry on with the last one
}
function leaveLab() {
  labOn = false; viewingStored = false; lab = null; gameState = null; analysisReport = null;
  $('ap-title').textContent = 'Game Analysis';
  $('game-layout').classList.remove('analysis-mode', 'lab-mode');
  $('analysis-panel').style.display = 'none';
  $('lab-box').style.display = 'none';
  applyColorSwap();
  show('screen-home');
}
// A dropped connection (a phone that slept) or a page switch: pick it up where it was.
onOpen(() => { if (labOn && lab) send({ action: 'labResume', id: lab.id }); });
document.addEventListener('visibilitychange', () => { if (labOn && !document.hidden) connect(); });

on('labGone', () => { if (!labOn) return; setLabId(null); if (lab) toastAnywhere('That game is no longer on the server.'); lab = null; labSetup(); labShow(); });
on('labError', ({ message }) => { toastAnywhere(message); labDice = []; if (lab) { labSync(); labShow(); } });
on('labState', msg => {
  if (!labOn) return;
  const same = lab?.id === msg.id;
  if (!same || msg.rolls) analysisReport = { players: msg.players, rolls: msg.rolls ?? [], cube: [], dice: null };
  if (!same) { $('ap-filter').value = 'all'; $('ap-player').replaceChildren(el('option', { value: 'all', textContent: 'All players' }), ...msg.players.map((p, i) => el('option', { value: String(i), textContent: p.name }))); }
  analysisReport.rolls.length = Math.min(analysisReport.rolls.length, msg.count);
  if (msg.roll) analysisReport.rolls[msg.idx] = msg.roll;
  if (analysisReport.rolls.length < msg.count) { labSend({ action: 'labResume' }); return; }   // missed some
  analysisReport.winner = msg.winner;
  // The same roll with better numbers keeps the play being looked at.
  const keep = same && lab.plays && msg.plays && lab.count === msg.count && lab.plays.length === msg.plays.length;
  lab = msg; setLabId(msg.id);
  if (!keep) { labSel = null; labAll = false; labDice = []; }
  if (msg.plays) labEdit = false;
  labSync();
  if (!keep) { apSel = -1; apCube = null; $('ap-detail').replaceChildren(); }
  labReport();
  if (!keep || apSel < 0) labShow(msg.roll); else labRender();
  if (msg.roll) $('ap-moves').scrollTop = $('ap-moves').scrollHeight;
});
on('labAnalysis', ({ id, idx, analysis, luck }) => {
  const r = lab?.id === id && analysisReport?.rolls[idx];
  if (!labOn || !r) return;
  if (analysis) r.analysis = analysis;
  if (luck != null) r.luck = luck;
  labReport();
  if (analysis && apSel === idx) selectRoll(idx, typeof apOpt === 'number' ? null : apOpt);
});

function labReport() { renderSummary(); renderMoveList(); drawChart(); }
// The board's players and marbles from the lab (or everyone in base while setting up).
function labSync() {
  const base = () => Array.from({ length: 4 }, (_, id) => ({ id, zone: 'base', space: null, slot: null }));
  const players = lab?.players ?? ARM_MAP[labForm.n].map((arm, i) => ({ name: labForm.names[i] || labColorName(labForm.colors[i]), color: labForm.colors[i], arm }));
  gameState = { players: players.map((p, index) => ({ ...p, index, marbles: lab?.marbles[index] ?? base() })),
    turnIndex: lab?.turn ?? labWho, phase: 'GAME_OVER', dice: null, diceUsed: [false, false], cube: null, score: null };
  faceMyArm();
}
// Show where the game stands: the play being looked at, else the position (with the last play's arrows).
function labShow(roll = null) {
  if (!labOn || !gameState) return;
  const p = lab?.plays?.find(x => x.key === labSel);
  if (p) {
    const after = lab.marbles.map(ms => ms.slice());
    for (const [pi, mi, m] of p.changed) after[pi][mi] = m;
    showPosition(after, lab.marbles, lab.turn, p.steps);
  } else if (roll) showPosition(gameState.players.map(q => q.marbles), roll.marbles, roll.pi, roll.steps);
  else showPosition(gameState.players.map(q => q.marbles));
  if (labPick) highlightMarbleAt(gameState.players[labPick.pi].marbles[labPick.id], labPick.pi);
  labRender();
}

const labColorName = c => c[0].toUpperCase() + c.slice(1);
const labEq = v => (v < 0 ? '−' : '') + eqv(Math.abs(v));
const labNow = () => { apSel = -1; $('ap-detail').replaceChildren(); renderMoveList(); drawChart(); labShow(); };   // from an old roll back to the game
const labDot = c => el('span', { class: 'log-dot', style: `background:${colorVar(c)}` });
function labSetup() {
  const seats = ARM_MAP[labForm.n].map(a => ARM_COLORS[a]);
  if (labForm.colors.length !== labForm.n) labForm.colors = seats;
  labWho = Math.min(labWho, labForm.n - 1);
  analysisReport = null; apSel = -1;
  for (const id of ['ap-summary', 'ap-chart', 'ap-moves', 'ap-detail', 'ap-status', 'ap-games']) $(id).replaceChildren();
  labSync();
}
function labBtn(text, fn, cls = 'secondary', title = '') { const b = el('button', { class: cls, title }, text); b.addEventListener('click', fn); return b; }

function labRender() {
  const box = $('lab-box');
  $('game-layout').classList.toggle('lab-empty', !lab);
  if (!lab) {
    const again = () => { labSetup(); labShow(); };
    box.replaceChildren(
      el('p', { class: 'muted' }, 'Follow a game at the table: enter each roll and see the best plays. Players in turn order.'),
      el('div', { class: 'lab-row' }, 'Players ', ...[2, 3, 4, 5, 6].map(n => labBtn(String(n), () => { labForm.n = n; labForm.colors = []; again(); }, 'chip' + (n === labForm.n ? ' on' : '')))),
      ...labForm.colors.map((c, i) => {
        const name = el('input', { type: 'text', maxLength: 20, value: labForm.names[i] ?? '', placeholder: labColorName(c) });
        name.setAttribute('aria-label', `Player ${i + 1} name`);
        name.addEventListener('change', () => { labForm.names[i] = name.value.trim(); labSync(); });
        const sel = el('select', {}, ...ARM_COLORS.map(k => el('option', { value: k, textContent: labColorName(k) })));
        sel.value = c; sel.setAttribute('aria-label', `Player ${i + 1} colour`);
        // Taking another player's colour swaps the two.
        sel.addEventListener('change', () => { const j = labForm.colors.indexOf(sel.value); if (j >= 0) labForm.colors[j] = c; labForm.colors[i] = sel.value; again(); });
        return el('div', { class: 'lab-row' }, labDot(c), name, sel, labBtn('Rolls first', () => { labWho = i; labRender(); }, 'chip' + (i === labWho ? ' on' : '')));
      }),
      el('div', { class: 'lab-row' }, labBtn('Start', () => labSend({ action: 'labStart', players: labForm.n, names: labForm.names.slice(0, labForm.n), colors: labForm.colors, turn: labWho }), 'btn-go')));
    return;
  }
  const over = lab.winner != null, who = lab.players[lab.turn];
  const kids = [
    el('div', { class: 'lab-row' }, ...lab.players.map((p, i) => labBtn('', () => { if (i !== lab.turn) labSend({ action: 'labSet', turn: i }); }, 'chip lab-who' + (i === lab.turn && !over ? ' on' : ''), `Make it ${p.name}'s turn`))),
    el('div', { class: 'lab-row' },
      labBtn(labEdit ? 'Done' : 'Edit board', () => { labEdit = !labEdit; labPick = null; labSel = null; if (labEdit && lab.dice) labSend({ action: 'labUnroll' }); labNow(); }, labEdit ? 'btn-go' : 'secondary', 'Move marbles by hand'),
      ...(labEdit ? [] : [labBtn('Undo play', () => labSend({ action: 'labUndo' }), 'secondary', 'Take the last play back')]),
      labBtn('New game', () => { if (lab.count && !confirm('Start a new game? This one is dropped.')) return; labSend({ action: 'labEnd' }); setLabId(null); lab = null; labEdit = false; labPick = null; labSetup(); labShow(); })),
  ];
  kids[0].querySelectorAll('button').forEach((b, i) => b.append(lab.players[i].name));
  if (apSel >= 0) kids[1].append(labBtn('Back to now', labNow, 'btn-go', 'Show the game as it stands'));
  if (labEdit) kids.push(el('p', {}, labPick ? `Now click where ${lab.players[labPick.pi].name}'s marble goes (its base to take it off the board).` : 'Click a marble to pick it up.'));
  else if (over) kids.push(el('p', {}, el('b', {}, `🏆 ${lab.players[lab.winner].name} wins!`)));
  else if (!lab.plays) {
    kids.push(el('div', { class: 'lab-dice' }, el('span', {}, el('b', {}, who.name), ' rolled'),
      ...[1, 2, 3, 4, 5, 6].map(d => labBtn(String(d), () => labDie(d), 'lab-die')), el('span', { class: 'lab-first' }, labDice.length ? `${labDice[0]} –` : '')));
  } else {
    const only = lab.plays.length === 1, played = lab.plays.some(p => p.n > 0);
    const shown = labAll ? lab.plays : lab.plays.slice(0, 6), best = lab.plays[0].eq;
    kids.push(el('div', { class: 'lab-dice' }, diceEl(lab.dice, who.color), el('span', {}, el('b', {}, who.name), only ? '' : ` · ${lab.plays.length} plays${played ? '' : ' · checking the best…'}`),
      labBtn('Wrong dice', () => labSend({ action: 'labUnroll' }), 'link-btn')));
    kids.push(el('div', { class: 'lab-plays' }, ...shown.map((p, k) => {
      const tags = only ? '' : [k === 0 && 'best', p.robot && 'coach'].filter(Boolean).join(' · ');
      const row = el('div', { class: 'ap-opt lab-play' + (p.key === labSel ? ' sel' : '') + (k === 0 && !only ? ' good' : ''), title: p.n ? `${p.n} games played out` : 'Quick estimate' },
        el('span', {}, p.moves === '--' || !p.moves ? 'No move' : p.moves, el('span', { class: 'tags' }, tags ? ' ' + tags : '')),
        el('span', { class: 'num' + (p.n ? '' : ' est') }, only ? '' : labEq(p.eq)), el('span', { class: 'num' }, only || k === 0 ? '' : (p.eq > best ? '' : '−' + eqv(best - p.eq))));
      row.addEventListener('click', () => { labSel = labSel === p.key ? null : p.key; labNow(); });
      const b = labBtn('Played', e => { e.stopPropagation(); labSend({ action: 'labPlay', key: p.key }); }, 'secondary', 'This is what was played');
      row.append(b);
      return row;
    })));
    if (lab.plays.length > 6) kids.push(labBtn(labAll ? 'Best only' : `All ${lab.plays.length} plays`, () => { labAll = !labAll; labRender(); }, 'link-btn'));
  }
  box.replaceChildren(...kids);
}
function labDie(d) {
  if (!lab || lab.plays || labEdit || lab.winner != null || labDice.length > 1) return;
  labDice.push(d);
  if (labDice.length === 2) labSend({ action: 'labRoll', dice: labDice });
  else labNow();
}
// Keys: 1–6 enter the dice, Backspace takes them back.
document.addEventListener('keydown', e => {
  if (!labOn || !lab || e.ctrlKey || e.metaKey || e.altKey || ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (/^[1-6]$/.test(e.key)) labDie(+e.key);
  else if (e.key === 'Backspace') { if (lab.plays) labSend({ action: 'labUnroll' }); else { labDice = []; labRender(); } }
});
// Editing: click a marble, then its new place. Landing on another player's marble sends that one to base.
function labBoardClick(e) {
  if (!lab || !labEdit) return;
  const cv = e.currentTarget, r = cv.getBoundingClientRect();
  const x = (e.clientX - r.left) * cv.width / r.width, y = (e.clientY - r.top) * cv.height / r.height;
  const hit = marbleAt(x, y);
  if (!labPick || (hit && hit.pi === labPick.pi)) { labPick = hit && !(labPick && hit.id === labPick.id) ? { pi: hit.pi, id: hit.id } : null; labShow(); return; }
  const at = spaceAt(x, y), arm = armOfP(lab.players[labPick.pi]);
  if (!at) return;
  if ((at.kind === 'home' || at.kind === 'base') && at.arm !== arm) { toastAnywhere(`That is another player's ${at.kind}.`); return; }
  const to = at.kind === 'track' ? { zone: 'track', space: at.space } : at.kind === 'home' ? { zone: 'home', slot: at.slot } : { zone: at.kind === 'hub' ? 'center' : 'base' };
  const marbles = lab.marbles.map(ms => ms.map(m => ({ ...m })));
  if (hit) marbles[hit.pi][hit.id] = { zone: 'base' };
  marbles[labPick.pi][labPick.id] = to;
  labPick = null;
  labSend({ action: 'labSet', pos: marbles.map((ms, pi) => ms.map(m => locName(m, armOfP(lab.players[pi]))).join(' ')) });
}
