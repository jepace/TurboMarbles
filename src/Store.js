// Store.js — persistent players, devices, games and stats (SQLite, node:sqlite).
//
// Identity without passwords: registering a name gives the browser a secret
// device key (256-bit random). The server stores only its SHA-256 hash; the
// key is the login. A player can have several keys (one per device), added
// with a short single-use link code from a device that is already signed in.
// The key can also be shown as a "recovery key" for safekeeping.
//
// Names are unique (case-insensitive), so nobody can play as someone else.
//
// Games: every finished game is stored with its seats, result and roll
// records (positions before/after each roll, gzipped), so it can be replayed
// and analysed later. Per-seat numbers (points, aggro, cube actions, error
// rate once analysed) make the stats simple queries. Games against robots are
// flagged so stats keep them separate.
//
// If node:sqlite is unavailable (Node too old), the store is disabled: games
// still work, and identity/stats actions answer STATS_UNAVAILABLE.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { gzipSync, gunzipSync } from 'zlib';

let db = null;
let disabledReason = null;

// Default: data/ next to src/ (the rc.d script sets DATA_DIR=/var/db/turbomarbles).
// The live server's folder when it exists (rc.d default), so every tool finds the real database with no setup.
const DEFAULT_DIR = existsSync('/var/db/turbomarbles') ? '/var/db/turbomarbles' : new URL('../data/', import.meta.url).pathname;
export function openStore(dir = process.env.DATA_DIR || DEFAULT_DIR, file = 'turbomarbles.sqlite') {
  if (db) return true;
  let DatabaseSync;
  try {
    // Loaded lazily so an older Node just runs without stats.
    ({ DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {});
    if (!DatabaseSync) throw new Error('node:sqlite not available (needs Node 22.13+)');
  } catch (err) {
    disabledReason = String(err.message ?? err);
    console.error(`[store] disabled: ${disabledReason}`);
    return false;
  }
  try {
    if (dir !== ':memory:') mkdirSync(dir, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(dir === ':memory:' ? ':memory:' : join(dir, file));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;');
    migrate();
    return true;
  } catch (err) {
    disabledReason = String(err.message ?? err);
    console.error(`[store] disabled: ${disabledReason}`);
    db = null;
    return false;
  }
}
export const storeEnabled = () => !!db;
export const storeDisabledReason = () => disabledReason;
export function closeStore() { if (db) { db.close(); db = null; } }

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS players (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      name_key   TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      key_hash   TEXT PRIMARY KEY,
      player_id  TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      last_used  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS devices_player ON devices(player_id);
    CREATE TABLE IF NOT EXISTS link_codes (
      code_hash  TEXT PRIMARY KEY,
      player_id  TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS games (
      id          TEXT PRIMARY KEY,
      ended_at    INTEGER NOT NULL,
      n_players   INTEGER NOT NULL,
      vs_robot    INTEGER NOT NULL,         -- any robot seat
      cube        INTEGER NOT NULL,
      winner_seat INTEGER,
      rolls_gz    BLOB,                     -- the game's roll records (replay/analysis)
      report_gz   BLOB                      -- the analysis report, once analysed
    );
    CREATE INDEX IF NOT EXISTS games_ended ON games(ended_at);
    CREATE TABLE IF NOT EXISTS seats (
      game_id    TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      seat       INTEGER NOT NULL,
      player_id  TEXT REFERENCES players(id) ON DELETE SET NULL,
      name       TEXT NOT NULL,
      color      TEXT NOT NULL,
      is_robot   INTEGER NOT NULL,
      won        INTEGER NOT NULL,
      points     INTEGER NOT NULL,          -- money points (two-player rooms), else 0
      aggro      INTEGER NOT NULL,          -- won or lost by an aggro
      doubles    INTEGER NOT NULL DEFAULT 0,
      takes      INTEGER NOT NULL DEFAULT 0,
      drops      INTEGER NOT NULL DEFAULT 0,
      choices    INTEGER,                   -- from the analysis: real choices,
      errors     INTEGER,                   --   errors, blunders and equity lost
      blunders   INTEGER,
      eq_lost    REAL,
      PRIMARY KEY (game_id, seat)
    );
    CREATE INDEX IF NOT EXISTS seats_player ON seats(player_id);
  `);
  // Added later: cube-decision numbers per seat.
  const cols = new Set(db.prepare('PRAGMA table_info(seats)').all().map(c => c.name));
  for (const [c, t] of [['cube_decisions', 'INTEGER'], ['cube_errors', 'INTEGER'], ['cube_blunders', 'INTEGER'], ['cube_eq_lost', 'REAL'], ['rating_after', 'REAL'], ['luck', 'REAL'], ['arm', 'INTEGER']]) {
    if (!cols.has(c)) db.exec(`ALTER TABLE seats ADD COLUMN ${c} ${t}`);
  }
  const pcols = new Set(db.prepare('PRAGMA table_info(players)').all().map(c => c.name));
  if (!pcols.has('prefs')) db.exec('ALTER TABLE players ADD COLUMN prefs TEXT');
  const gcols = new Set(db.prepare('PRAGMA table_info(games)').all().map(c => c.name));
  if (!gcols.has('dice_seed')) db.exec('ALTER TABLE games ADD COLUMN dice_seed TEXT');   // revealed after the game
  if (!gcols.has('league')) db.exec('ALTER TABLE games ADD COLUMN league INTEGER NOT NULL DEFAULT 0');   // robot league game (anyone may open it)
  if (!pcols.has('is_admin')) db.exec('ALTER TABLE players ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  if (!pcols.has('banned_at')) db.exec('ALTER TABLE players ADD COLUMN banned_at INTEGER');
  if (!pcols.has('ban_reason')) db.exec('ALTER TABLE players ADD COLUMN ban_reason TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter TEXT REFERENCES players(id) ON DELETE SET NULL,
      target   TEXT REFERENCES players(id) ON DELETE CASCADE,
      context  TEXT,                -- where: 'game', 'chat', 'message', 'name'
      body     TEXT,                -- what the reporter wrote
      created_at INTEGER NOT NULL,
      resolved_at INTEGER, resolved_by TEXT, note TEXT
    );
    CREATE INDEX IF NOT EXISTS reports_open ON reports(resolved_at, created_at);`);
  // Other ways in: a linked Google account, and passkeys (WebAuthn).
  db.exec(`CREATE TABLE IF NOT EXISTS identities (
      provider   TEXT NOT NULL,               -- 'google'
      subject    TEXT NOT NULL,               -- the provider's stable user id
      player_id  TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      email      TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, subject));
    CREATE TABLE IF NOT EXISTS passkeys (
      id         TEXT PRIMARY KEY,            -- credential id (base64url)
      player_id  TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      public_key BLOB NOT NULL,
      counter    INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      label      TEXT,
      created_at INTEGER NOT NULL,
      last_used  INTEGER);
    CREATE INDEX IF NOT EXISTS passkeys_player ON passkeys(player_id);`);
  if (!pcols.has('pw_hash')) db.exec('ALTER TABLE players ADD COLUMN pw_hash TEXT');
  if (!pcols.has('email')) db.exec('ALTER TABLE players ADD COLUMN email TEXT');            // verified only
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS players_email ON players(email) WHERE email IS NOT NULL;
    CREATE TABLE IF NOT EXISTS mail_tokens (
      token_hash TEXT PRIMARY KEY,
      player_id  TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      kind       TEXT NOT NULL,                -- 'verify' (email to confirm) | 'reset'
      email      TEXT,
      expires_at INTEGER NOT NULL
    );`);
  if (!pcols.has('rating')) db.exec('ALTER TABLE players ADD COLUMN rating REAL NOT NULL DEFAULT 1400');
  if (!pcols.has('rated_games')) db.exec('ALTER TABLE players ADD COLUMN rated_games INTEGER NOT NULL DEFAULT 0');
  // Everyone starts at 1400 (players not yet rated, from when it was 1500).
  db.exec('UPDATE players SET rating = 1400 WHERE rated_games = 0 AND rating = 1500');

  // Social: friends (one row per pair, a < b), blocks, direct messages.
  db.exec(`
    CREATE TABLE IF NOT EXISTS friends (
      a TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      b TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      requester TEXT NOT NULL,
      accepted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (a, b)
    );
    CREATE TABLE IF NOT EXISTS blocks (
      blocker TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      blocked TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      PRIMARY KEY (blocker, blocked)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      to_id   TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      body    TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      read    INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS messages_to ON messages(to_id, read);
    CREATE INDEX IF NOT EXISTS messages_pair ON messages(from_id, to_id, sent_at);
    CREATE TABLE IF NOT EXISTS rating_history (
      player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      at        INTEGER NOT NULL,
      rating    REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rating_history_player ON rating_history(player_id, at);
    -- The robot league: career numbers by scope (team, marble, coach, rivalry, season…),
    -- all-time records, and a log of league games.
    CREATE TABLE IF NOT EXISTS league_stats (scope TEXT NOT NULL, id TEXT NOT NULL, k TEXT NOT NULL, v REAL NOT NULL, PRIMARY KEY (scope, id, k));
    CREATE TABLE IF NOT EXISTS league_records (k TEXT PRIMARY KEY, v REAL NOT NULL, holder TEXT, detail TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS league_games (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, players INTEGER, winner TEXT, coach TEXT, summary TEXT);
  `);
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema', '2')").run();
}

const now = () => Date.now();
const sha = s => createHash('sha256').update(s).digest('hex');
const nameKey = n => n.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const newId = () => randomBytes(12).toString('base64url');

// ---- Identity -------------------------------------------------------------------

// Register a new player under `name`. Returns { player, key } (the key is only
// ever returned here and from link codes) or { error: 'NAME_TAKEN' }.
export function register(name) {
  if (!db) return { error: 'STATS_UNAVAILABLE' };
  const key = randomBytes(32).toString('base64url');
  const id = newId();
  try {
    db.prepare('INSERT INTO players (id, name, name_key, created_at, rating) VALUES (?, ?, ?, ?, ?)').run(id, name, nameKey(name), now(), RATING_START);
  } catch {
    return { error: 'NAME_TAKEN' };
  }
  db.prepare('INSERT INTO devices (key_hash, player_id, created_at, last_used) VALUES (?, ?, ?, ?)').run(sha(key), id, now(), now());
  return { player: { id, name }, key };
}

// The player a device key belongs to, or null.
export function authenticate(key) {
  if (!db || typeof key !== 'string' || key.length < 20 || key.length > 100) return null;
  const row = db.prepare('SELECT p.id, p.name, p.banned_at FROM devices d JOIN players p ON p.id = d.player_id WHERE d.key_hash = ?').get(sha(key));
  if (!row || row.banned_at) return null;
  db.prepare('UPDATE devices SET last_used = ? WHERE key_hash = ?').run(now(), sha(key));
  return { id: row.id, name: row.name };
}

// ---- Preferences ---------------------------------------------------------------
// Only known keys with known values are kept.
const PREFS = { apFilter: ['errors', 'inacc', 'all'], apPlayer: ['me', 'all'], myColor: ['blue', 'pink', 'orange', 'yellow', 'green', 'white'],
  boardTrack: ['muted', 'solid', 'deep', 'outline'], boardMarbles: ['socket', 'classic', 'dark', 'white'],
  boardTheme: ['midnight', 'daylight', 'wood', 'neon', 'felt', 'stone'], boardFinish: ['glossy', 'glass', 'swirl', 'matte', 'metal', 'pearl'],
  appTheme: ['dark', 'light', 'auto'],
  // Six colours, one per arm: "#rrggbb,#rrggbb,…".
  palette: v => typeof v === 'string' && /^#[0-9a-f]{6}(,#[0-9a-f]{6}){5}$/i.test(v) };
export function cleanPrefs(p) {
  const out = {};
  if (p && typeof p === 'object') for (const [k, ok] of Object.entries(PREFS)) if (typeof ok === 'function' ? ok(p[k]) : ok.includes(p[k])) out[k] = p[k];
  return out;
}
export function getPrefs(id) {
  if (!db) return {};
  try { return cleanPrefs(JSON.parse(db.prepare('SELECT prefs FROM players WHERE id = ?').get(id)?.prefs ?? '{}')); } catch { return {}; }
}
export function setPrefs(id, prefs) {
  if (!db) return {};
  const p = cleanPrefs(prefs);
  db.prepare('UPDATE players SET prefs = ? WHERE id = ?').run(JSON.stringify(p), id);
  return p;
}

export function isNameTaken(name, exceptId = null) {
  if (!db) return false;
  const row = db.prepare('SELECT id FROM players WHERE name_key = ?').get(nameKey(name));
  return !!row && row.id !== exceptId;
}

export function rename(playerId, name) {
  if (!db) return { error: 'STATS_UNAVAILABLE' };
  if (isNameTaken(name, playerId)) return { error: 'NAME_TAKEN' };
  db.prepare('UPDATE players SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey(name), playerId);
  return { ok: true };
}

// A short single-use code (10 minutes) to sign another device in.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I
export function createLinkCode(playerId) {
  if (!db) return { error: 'STATS_UNAVAILABLE' };
  db.prepare('DELETE FROM link_codes WHERE expires_at < ? OR player_id = ?').run(now(), playerId);
  const bytes = randomBytes(10);
  const code = [...bytes].map(b => CODE_CHARS[b % CODE_CHARS.length]).join('');
  db.prepare('INSERT INTO link_codes VALUES (?, ?, ?)').run(sha(code), playerId, now() + 10 * 60 * 1000);
  return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresInMin: 10 };
}

// Use a link code: a new device key for that player (the code is used up).
// ---- Passwords (salted scrypt) and email --------------------------------------------
//
// Stored as 'scrypt$N$r$p$salt$hash' (base64url). Compared in constant time.
const SCRYPT = { N: 16384, r: 8, p: 1, len: 64 };
export const PASSWORD_MIN = 8, PASSWORD_MAX = 200;
export function hashPassword(pw) {
  const salt = randomBytes(16);
  const h = scryptSync(pw.normalize('NFKC'), salt, SCRYPT.len, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${h.toString('base64url')}`;
}
function checkHash(pw, stored) {
  const [alg, N, r, p, salt, hash] = String(stored ?? '').split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64url');
  const got = scryptSync(pw.normalize('NFKC'), Buffer.from(salt, 'base64url'), want.length, { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
  return got.length === want.length && timingSafeEqual(got, want);
}
const DUMMY_HASH = hashPassword('not-a-real-password');
export const validPassword = pw => typeof pw === 'string' && pw.length >= PASSWORD_MIN && pw.length <= PASSWORD_MAX;
function newSession(playerId) {
  const key = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO devices (key_hash, player_id, created_at, last_used) VALUES (?, ?, ?, ?)').run(sha(key), playerId, now(), now());
  return key;
}
// ---- Google and passkeys -----------------------------------------------------------
const playerRow = id => db.prepare('SELECT id, name, banned_at, ban_reason FROM players WHERE id = ?').get(id);
const signIn = row => (row.banned_at ? { banned: true, reason: row.ban_reason } : { player: { id: row.id, name: row.name }, key: newSession(row.id) });
export function identityPlayer(provider, subject) {
  const r = db?.prepare('SELECT player_id FROM identities WHERE provider = ? AND subject = ?').get(provider, String(subject));
  return r ? playerRow(r.player_id) : null;
}
export function linkIdentity(playerId, provider, subject, email = null) {
  db.prepare('INSERT OR REPLACE INTO identities (provider, subject, player_id, email, created_at) VALUES (?, ?, ?, ?, ?)').run(provider, String(subject), playerId, email, now());
}
export function unlinkIdentity(playerId, provider) { db?.prepare('DELETE FROM identities WHERE player_id = ? AND provider = ?').run(playerId, provider); }
export function identitiesOf(playerId) { return db ? db.prepare('SELECT provider, email FROM identities WHERE player_id = ?').all(playerId) : []; }
// Sign in through a linked identity or passkey → { player, key } | { banned } | null.
export function signInIdentity(provider, subject) { const row = identityPlayer(provider, subject); return row ? signIn(row) : null; }
// A new account for someone arriving through Google: their name, made unique.
export function registerFromIdentity(baseName, provider, subject, email) {
  const base = String(baseName || 'Player').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 18) || 'Player';
  for (let k = 0; k < 50; k++) {
    const r = register(k ? `${base} ${k + 1}` : base);
    if (r.error) continue;
    linkIdentity(r.player.id, provider, subject, email);
    if (email) { try { db.prepare('UPDATE players SET email = ? WHERE id = ? AND email IS NULL').run(email, r.player.id); } catch { /* email used by another account */ } }
    return r;
  }
  return { error: 'NAME_TAKEN' };
}
export function addPasskey(playerId, { id, publicKey, counter, transports, label }) {
  db.prepare('INSERT INTO passkeys (id, player_id, public_key, counter, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, playerId, Buffer.from(publicKey), counter ?? 0, JSON.stringify(transports ?? []), label ?? null, now());
}
export function passkeysOf(playerId) {
  return db ? db.prepare('SELECT id, label, created_at, last_used, transports FROM passkeys WHERE player_id = ? ORDER BY created_at').all(playerId)
    .map(r => ({ ...r, transports: JSON.parse(r.transports || '[]') })) : [];
}
export function passkeyById(id) {
  const r = db?.prepare('SELECT * FROM passkeys WHERE id = ?').get(String(id));
  return r ? { ...r, publicKey: new Uint8Array(r.public_key), transports: JSON.parse(r.transports || '[]') } : null;
}
export function removePasskey(playerId, id) { db?.prepare('DELETE FROM passkeys WHERE player_id = ? AND id = ?').run(playerId, String(id)); }
// A passkey sign-in: bump its counter, open a session.
export function signInPasskey(id, counter) {
  const r = passkeyById(id); if (!r) return null;
  db.prepare('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?').run(counter ?? r.counter, now(), r.id);
  return signIn(playerRow(r.player_id));
}
export function hasPassword(id) { return !!db?.prepare('SELECT pw_hash FROM players WHERE id = ?').get(id)?.pw_hash; }
export function setPassword(id, pw) { db.prepare('UPDATE players SET pw_hash = ? WHERE id = ?').run(hashPassword(pw), id); }
// Log in by name and password → { player, key } (a new session) or null.
// A missing account costs the same time as a wrong password.
export function login(name, pw) {
  if (!db || typeof pw !== 'string' || pw.length > PASSWORD_MAX) return null;
  const row = db.prepare('SELECT id, name, pw_hash, banned_at, ban_reason FROM players WHERE name_key = ?').get(nameKey(String(name ?? '')));
  const ok = checkHash(pw, row?.pw_hash ?? DUMMY_HASH) && !!row?.pw_hash;
  if (!ok) return null;
  if (row.banned_at) return { banned: true, reason: row.ban_reason };
  return { player: { id: row.id, name: row.name }, key: newSession(row.id) };
}
export function checkPassword(id, pw) {
  const row = db?.prepare('SELECT pw_hash FROM players WHERE id = ?').get(id);
  return !!row?.pw_hash && typeof pw === 'string' && checkHash(pw, row.pw_hash);
}
export function revokeSession(key) { if (db && typeof key === 'string') db.prepare('DELETE FROM devices WHERE key_hash = ?').run(sha(key)); }
export const cleanEmail = e => { const x = String(e ?? '').trim().toLowerCase(); return x.length <= 200 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x) ? x : null; };
export function emailOf(id) { return db?.prepare('SELECT email FROM players WHERE id = ?').get(id)?.email ?? null; }
export function clearEmail(id) { db?.prepare('UPDATE players SET email = NULL WHERE id = ?').run(id); }
// A one-time emailed token (24 h to verify an email, 1 h to reset a password).
export function createMailToken(id, kind, email = null) {
  const token = randomBytes(24).toString('base64url');
  db.prepare('DELETE FROM mail_tokens WHERE expires_at < ? OR (player_id = ? AND kind = ?)').run(now(), id, kind);
  db.prepare('INSERT INTO mail_tokens VALUES (?, ?, ?, ?, ?)').run(sha(token), id, kind, email, now() + (kind === 'reset' ? 3600e3 : 24 * 3600e3));
  return token;
}
function takeMailToken(token, kind) {
  if (!db || typeof token !== 'string' || token.length > 100) return null;
  const row = db.prepare('SELECT player_id, kind, email, expires_at FROM mail_tokens WHERE token_hash = ?').get(sha(token));
  if (!row || row.kind !== kind || row.expires_at < now()) return null;
  db.prepare('DELETE FROM mail_tokens WHERE token_hash = ?').run(sha(token));
  return row;
}
// Confirm an email: it becomes the account's (unless another account has it meanwhile).
export function verifyEmail(token) {
  const row = takeMailToken(token, 'verify');
  if (!row) return null;
  try { db.prepare('UPDATE players SET email = ? WHERE id = ?').run(row.email, row.player_id); } catch { return { error: 'EMAIL_TAKEN' }; }
  return { id: row.player_id, email: row.email };
}
// The account for a reset request (by name or verified email), with its email.
export function resetTarget(nameOrEmail) {
  const e = cleanEmail(nameOrEmail);
  const row = e ? db?.prepare('SELECT id, name, email FROM players WHERE email = ?').get(e)
    : db?.prepare('SELECT id, name, email FROM players WHERE name_key = ?').get(nameKey(String(nameOrEmail ?? '')));
  return row?.email ? row : null;
}
// Reset with an emailed token: new password, every old session signed out, a new one here.
export function resetPassword(token, pw) {
  if (!validPassword(pw)) return { error: 'BAD_PASSWORD' };
  const row = takeMailToken(token, 'reset');
  if (!row) return { error: 'BAD_TOKEN' };
  setPassword(row.player_id, pw);
  db.prepare('DELETE FROM devices WHERE player_id = ?').run(row.player_id);
  const p = db.prepare('SELECT id, name FROM players WHERE id = ?').get(row.player_id);
  return { player: p, key: newSession(p.id) };
}

export function redeemLinkCode(code) {
  if (!db || typeof code !== 'string') return null;
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length !== 10) return null;
  const row = db.prepare('SELECT player_id, expires_at FROM link_codes WHERE code_hash = ?').get(sha(clean));
  db.prepare('DELETE FROM link_codes WHERE code_hash = ? OR expires_at < ?').run(sha(clean), now());
  if (!row || row.expires_at < now()) return null;
  const key = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO devices (key_hash, player_id, created_at, last_used) VALUES (?, ?, ?, ?)').run(sha(key), row.player_id, now(), now());
  const p = db.prepare('SELECT id, name FROM players WHERE id = ?').get(row.player_id);
  return { player: { id: p.id, name: p.name }, key };
}

export function deviceCount(playerId) {
  return db ? db.prepare('SELECT COUNT(*) n FROM devices WHERE player_id = ?').get(playerId).n : 0;
}

// Sign out every other device (keeps the one whose key is given).
export function revokeOtherDevices(playerId, keepKey) {
  if (!db) return 0;
  return Number(db.prepare('DELETE FROM devices WHERE player_id = ? AND key_hash != ?').run(playerId, sha(keepKey)).changes);
}

// Delete the account: the player and their devices go; their seats in past
// games stay (other players' history) but lose the link and the name.
// ---- Admin ----------------------------------------------------------------------
export function isAdmin(id) { return !!db?.prepare('SELECT is_admin FROM players WHERE id = ?').get(id)?.is_admin; }
// ---- League (robot stream): stats, records, game log ----
// Without a database these live in memory (lost on restart).
const mem = { stats: new Map(), records: new Map(), games: [] };
const skey = (scope, id) => scope + '\u0000' + id;
export function leagueAdd(scope, id, deltas) {
  for (const [k, d] of Object.entries(deltas)) {
    if (!d) continue;
    if (db) db.prepare('INSERT INTO league_stats (scope, id, k, v) VALUES (?, ?, ?, ?) ON CONFLICT(scope, id, k) DO UPDATE SET v = v + excluded.v').run(scope, String(id), k, d);
    else { const o = mem.stats.get(skey(scope, id)) ?? {}; o[k] = (o[k] ?? 0) + d; mem.stats.set(skey(scope, id), o); }
  }
}
export function leagueSet(scope, id, values) {
  for (const [k, v] of Object.entries(values)) {
    if (db) db.prepare('INSERT INTO league_stats (scope, id, k, v) VALUES (?, ?, ?, ?) ON CONFLICT(scope, id, k) DO UPDATE SET v = excluded.v').run(scope, String(id), k, v);
    else { const o = mem.stats.get(skey(scope, id)) ?? {}; o[k] = v; mem.stats.set(skey(scope, id), o); }
  }
}
export function leagueGet(scope, id) {
  if (db) return Object.fromEntries(db.prepare('SELECT k, v FROM league_stats WHERE scope = ? AND id = ?').all(scope, String(id)).map(r => [r.k, r.v]));
  return { ...(mem.stats.get(skey(scope, id)) ?? {}) };
}
// Every id in a scope with its numbers: [{ id, ...stats }].
export function leagueAll(scope) {
  if (db) {
    const out = new Map();
    for (const r of db.prepare('SELECT id, k, v FROM league_stats WHERE scope = ?').all(scope)) (out.get(r.id) ?? out.set(r.id, { id: r.id }).get(r.id))[r.k] = r.v;
    return [...out.values()];
  }
  return [...mem.stats.entries()].filter(([k]) => k.startsWith(scope + '\u0000')).map(([k, o]) => ({ id: k.slice(scope.length + 1), ...o }));
}
// Records: higher is better (pass lowerIsBetter for e.g. the closest finish).
export function leagueRecord(k, v, holder, detail, { lowerIsBetter = false } = {}) {
  const cur = db ? db.prepare('SELECT v FROM league_records WHERE k = ?').get(k) : mem.records.get(k);
  if (cur && (lowerIsBetter ? v >= cur.v : v <= cur.v)) return false;
  const row = { k, v, holder, detail, at: Date.now() };
  if (db) db.prepare('INSERT INTO league_records (k, v, holder, detail, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, holder = excluded.holder, detail = excluded.detail, at = excluded.at').run(k, v, holder, detail, row.at);
  else mem.records.set(k, row);
  return cur ? { previous: cur.v } : { first: true };
}
export function leagueRecords() {
  return db ? db.prepare('SELECT * FROM league_records ORDER BY k').all() : [...mem.records.values()];
}
export function leagueLogGame(row) {
  if (db) db.prepare('INSERT INTO league_games (at, players, winner, coach, summary) VALUES (?, ?, ?, ?, ?)').run(Date.now(), row.players, row.winner, row.coach, JSON.stringify(row.summary ?? {}));
  else { mem.games.push({ at: Date.now(), ...row }); if (mem.games.length > 200) mem.games.shift(); }
}
export function leagueRecentGames(limit = 20) {
  if (db) return db.prepare('SELECT * FROM league_games ORDER BY id DESC LIMIT ?').all(limit).map(r => ({ ...r, summary: JSON.parse(r.summary || '{}') }));
  return mem.games.slice(-limit).reverse();
}

// Site settings (key → string), kept in the meta table as 'set.<key>'.
export function getSettings() {
  if (!db) return {};
  return Object.fromEntries(db.prepare("SELECT k, v FROM meta WHERE k LIKE 'set.%'").all().map(r => [r.k.slice(4), r.v]));
}
export function setSetting(key, value) {
  if (!db) return false;
  if (value == null || value === '') db.prepare('DELETE FROM meta WHERE k = ?').run('set.' + key);
  else db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('set.' + key, String(value));
  return true;
}

export function setAdmin(name, on) {
  const r = db?.prepare('UPDATE players SET is_admin = ? WHERE name_key = ?').run(on ? 1 : 0, nameKey(name));
  return !!r?.changes;
}
// Players by name (substring), newest first, with what an admin needs to see.
export function adminSearch(q, limit = 50) {
  if (!db) return [];
  const like = `%${String(q ?? '').toLowerCase().replace(/[%_]/g, '')}%`;
  return db.prepare(`SELECT p.id, p.name, p.created_at, p.rating, p.rated_games, p.is_admin, p.banned_at, p.ban_reason, p.email,
      (SELECT COUNT(*) FROM seats s WHERE s.player_id = p.id) games,
      (SELECT MAX(last_used) FROM devices d WHERE d.player_id = p.id) last_seen,
      (SELECT COUNT(*) FROM reports r WHERE r.target = p.id) reports
    FROM players p WHERE p.name_key LIKE ? ORDER BY p.created_at DESC LIMIT ?`).all(like, limit)
    .map(r => ({ id: r.id, name: r.name, createdAt: r.created_at, rating: Math.round(r.rating), ratedGames: r.rated_games, admin: !!r.is_admin,
      bannedAt: r.banned_at, banReason: r.ban_reason, email: r.email, games: r.games, lastSeen: r.last_seen, reports: r.reports }));
}
// Ban: blocks sign-in and ends every session. Unban lifts it.
export function ban(id, reason) {
  db.prepare('UPDATE players SET banned_at = ?, ban_reason = ? WHERE id = ?').run(now(), String(reason ?? '').slice(0, 200) || null, id);
  db.prepare('DELETE FROM devices WHERE player_id = ?').run(id);
}
export function unban(id) { db.prepare('UPDATE players SET banned_at = NULL, ban_reason = NULL WHERE id = ?').run(id); }
export function resetRating(id) {
  db.prepare('UPDATE players SET rating = ?, rated_games = 0 WHERE id = ?').run(RATING_START, id);
  db.prepare('DELETE FROM rating_history WHERE player_id = ?').run(id);
}
export function playerName(id) { return db?.prepare('SELECT name FROM players WHERE id = ?').get(id)?.name ?? null; }
export function adminCounts() {
  if (!db) return {};
  const one = sql => db.prepare(sql).get().n;
  return { players: one('SELECT COUNT(*) n FROM players'), games: one('SELECT COUNT(*) n FROM games'),
    gamesToday: one(`SELECT COUNT(*) n FROM games WHERE ended_at > ${now() - 864e5}`),
    unanalysed: one('SELECT COUNT(*) n FROM games WHERE report_gz IS NULL'), openReports: one('SELECT COUNT(*) n FROM reports WHERE resolved_at IS NULL'),
    banned: one('SELECT COUNT(*) n FROM players WHERE banned_at IS NOT NULL') };
}
// Admin: the latest games people played (robot league games left out): when, who, who won.
export function adminRecentGames(limit = 40) {
  if (!db) return [];
  const games = db.prepare('SELECT id, ended_at, n_players FROM games WHERE league = 0 ORDER BY ended_at DESC LIMIT ?').all(limit);
  const q = db.prepare('SELECT s.name, s.is_robot, s.won, p.name AS account FROM seats s LEFT JOIN players p ON p.id = s.player_id WHERE s.game_id = ? ORDER BY s.seat');
  return games.map(g => ({ id: g.id, at: g.ended_at, seats: q.all(g.id).map(r => ({ name: r.account ?? r.name, robot: !!r.is_robot, guest: !r.is_robot && !r.account, won: !!r.won })) }));
}
// ---- Reports --------------------------------------------------------------------
export function addReport(reporter, target, context, body) {
  if (!db || !target || reporter === target) return false;
  db.prepare('INSERT INTO reports (reporter, target, context, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(reporter, target, String(context ?? '').slice(0, 20), String(body ?? '').slice(0, 1000), now());
  return true;
}
export function reportsList({ open = true, limit = 100 } = {}) {
  if (!db) return [];
  return db.prepare(`SELECT r.*, a.name reporter_name, t.name target_name, t.banned_at target_banned, b.name resolver_name
    FROM reports r LEFT JOIN players a ON a.id = r.reporter LEFT JOIN players t ON t.id = r.target LEFT JOIN players b ON b.id = r.resolved_by
    WHERE ${open ? 'r.resolved_at IS NULL' : '1'} ORDER BY r.created_at DESC LIMIT ?`).all(limit)
    .map(r => ({ id: r.id, reporter: r.reporter_name, target: r.target, targetName: r.target_name, targetBanned: !!r.target_banned,
      context: r.context, body: r.body, createdAt: r.created_at, resolvedAt: r.resolved_at, resolvedBy: r.resolver_name, note: r.note }));
}
export function resolveReport(id, by, note) {
  db.prepare('UPDATE reports SET resolved_at = ?, resolved_by = ?, note = ? WHERE id = ?').run(now(), by, String(note ?? '').slice(0, 300) || null, id);
}

export function deletePlayer(playerId) {
  if (!db) return false;
  db.prepare("UPDATE seats SET name = 'deleted player' WHERE player_id = ?").run(playerId);
  db.prepare('DELETE FROM players WHERE id = ?').run(playerId);
  return true;
}

// ---- Rating (Elo, games against people; everyone starts at 1400) ------------------
//
// Only seats with an account, and only games with no robot seat, are rated.
// The winner scores 1 against each loser (and each loser 0 against the
// winner); with several losers K is shared out, so a 6-player win isn't worth
// five 2-player wins. K = 32 for a player's first 30 rated games, then 20.
// Played better too: once the game's quick analysis shows the winner had the
// lower error rate than a loser, that pair's exchange counts twice
// (applyRatingBonus).
export const RATING_START = 1400;
export function rateGame(seats, winnerSeat, gameId = null) {
  if (!db || winnerSeat == null || seats.some(s => s.isRobot)) return null;
  const ids = seats.map(s => s.playerId);
  if (!ids[winnerSeat] || ids.filter(Boolean).length < 2) return null;
  const get = db.prepare('SELECT rating, rated_games FROM players WHERE id = ?');
  const cur = ids.map(id => id ? get.get(id) : null);
  if (!cur[winnerSeat]) return null;
  const losers = ids.map((id, i) => i).filter(i => i !== winnerSeat && cur[i]);
  if (!losers.length) return null;
  const K = i => (cur[i].rated_games < 30 ? 32 : 20) / losers.length;
  const delta = new Array(seats.length).fill(0);
  const w = winnerSeat;
  for (const l of losers) {
    const ew = 1 / (1 + 10 ** ((cur[l].rating - cur[w].rating) / 400));
    delta[w] += K(w) * (1 - ew);
    delta[l] += (cur[l].rated_games < 30 ? 32 : 20) * (0 - (1 - ew));
  }
  const up = db.prepare('UPDATE players SET rating = rating + ?, rated_games = rated_games + 1 WHERE id = ?');
  const out = {};
  const hist = db.prepare('INSERT INTO rating_history (player_id, at, rating) VALUES (?, ?, ?)');
  const seatR = db.prepare('UPDATE seats SET rating_after = ? WHERE game_id = ? AND seat = ?');
  for (const i of [w, ...losers]) {
    up.run(delta[i], ids[i]); hist.run(ids[i], now(), cur[i].rating + delta[i]);
    if (gameId) seatR.run(cur[i].rating + delta[i], gameId, i);
    out[ids[i]] = { rating: Math.round(cur[i].rating + delta[i]), change: Math.round(delta[i]) };
  }
  // Each pair's exchange, for the played-better bonus.
  const pairs = losers.map(l => {
    const ew = 1 / (1 + 10 ** ((cur[l].rating - cur[w].rating) / 400));
    return { gameId, winSeat: w, loseSeat: l, winId: ids[w], loseId: ids[l], dw: K(w) * (1 - ew), dl: -(cur[l].rated_games < 30 ? 32 : 20) * (1 - ew) };
  });
  Object.defineProperty(out, 'pairs', { value: pairs });
  return out;
}
// The winner outplayed this loser: their exchange counts again (×2 in all).
export function applyRatingBonus(pair) {
  if (!db) return null;
  const up = db.prepare('UPDATE players SET rating = rating + ? WHERE id = ?');
  up.run(pair.dw, pair.winId); up.run(pair.dl, pair.loseId);
  // The bonus belongs to the same game: adjust each player's latest history point.
  const fix = db.prepare(`UPDATE rating_history SET rating = rating + ? WHERE rowid =
    (SELECT rowid FROM rating_history WHERE player_id = ? ORDER BY at DESC, rowid DESC LIMIT 1)`);
  fix.run(pair.dw, pair.winId); fix.run(pair.dl, pair.loseId);
  if (pair.gameId) {
    const seatR = db.prepare('UPDATE seats SET rating_after = rating_after + ? WHERE game_id = ? AND seat = ?');
    seatR.run(pair.dw, pair.gameId, pair.winSeat); seatR.run(pair.dl, pair.gameId, pair.loseSeat);
  }
  return { [pair.winId]: ratingOf(pair.winId), [pair.loseId]: ratingOf(pair.loseId) };
}
export function leaderboard({ limit = 50, minGames = 1 } = {}) {
  if (!db) return [];
  return db.prepare(`SELECT id, name, rating, rated_games FROM players WHERE rated_games >= ? ORDER BY rating DESC LIMIT ?`)
    .all(minGames, limit).map((r, i) => ({ rank: i + 1, id: r.id, name: r.name, rating: Math.round(r.rating), games: r.rated_games }));
}
// Rating after each rated game, oldest first (starting from 1400).
export function ratingHistory(id, limit = 300) {
  if (!db) return [];
  return db.prepare('SELECT at, rating FROM rating_history WHERE player_id = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(id, limit)
    .reverse().map(r => ({ at: r.at, rating: Math.round(r.rating) }));
}
export function ratingOf(id) {
  const r = db?.prepare('SELECT rating, rated_games FROM players WHERE id = ?').get(id);
  return r ? { rating: Math.round(r.rating), games: r.rated_games } : null;
}

// ---- Friends, blocks, messages ------------------------------------------------------
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
export function findPlayerByName(name) {
  return db?.prepare('SELECT id, name FROM players WHERE name_key = ?').get(nameKey(String(name ?? ''))) ?? null;
}
export function isBlocked(blocker, blocked) {
  return !!db?.prepare('SELECT 1 FROM blocks WHERE blocker = ? AND blocked = ?').get(blocker, blocked);
}
// Ask to be friends (or accept, if they already asked). Returns 'requested' | 'accepted' | 'already' | error.
export function friendRequest(me, other) {
  if (!db || me === other) return 'SELF';
  if (isBlocked(other, me) || isBlocked(me, other)) return 'BLOCKED';
  const [a, b] = pair(me, other);
  const row = db.prepare('SELECT requester, accepted FROM friends WHERE a = ? AND b = ?').get(a, b);
  if (!row) { db.prepare('INSERT INTO friends (a, b, requester, accepted, created_at) VALUES (?, ?, ?, 0, ?)').run(a, b, me, now()); return 'requested'; }
  if (row.accepted) return 'already';
  if (row.requester === me) return 'requested';
  db.prepare('UPDATE friends SET accepted = 1 WHERE a = ? AND b = ?').run(a, b);
  return 'accepted';
}
export function friendRemove(me, other) {
  const [a, b] = pair(me, other);
  db?.prepare('DELETE FROM friends WHERE a = ? AND b = ?').run(a, b);
}
export function areFriends(x, y) {
  const [a, b] = pair(x, y);
  return !!db?.prepare('SELECT 1 FROM friends WHERE a = ? AND b = ? AND accepted = 1').get(a, b);
}
// { friends: [{id,name}], incoming: [{id,name}], outgoing: [{id,name}] }
export function friendList(me) {
  if (!db) return { friends: [], incoming: [], outgoing: [] };
  const rows = db.prepare(`SELECT f.requester, f.accepted, p.id, p.name, p.rating FROM friends f
    JOIN players p ON p.id = CASE WHEN f.a = ? THEN f.b ELSE f.a END WHERE f.a = ? OR f.b = ? ORDER BY p.name`).all(me, me, me);
  const pick = r => ({ id: r.id, name: r.name, rating: Math.round(r.rating) });
  return { friends: rows.filter(r => r.accepted).map(pick),
    incoming: rows.filter(r => !r.accepted && r.requester !== me).map(pick),
    outgoing: rows.filter(r => !r.accepted && r.requester === me).map(pick) };
}
export function block(me, other) {
  if (!db || me === other) return;
  db.prepare('INSERT OR IGNORE INTO blocks (blocker, blocked) VALUES (?, ?)').run(me, other);
  friendRemove(me, other);
}
export function unblock(me, other) { db?.prepare('DELETE FROM blocks WHERE blocker = ? AND blocked = ?').run(me, other); }
export function blockList(me) {
  return db?.prepare('SELECT p.id, p.name FROM blocks b JOIN players p ON p.id = b.blocked WHERE b.blocker = ? ORDER BY p.name').all(me) ?? [];
}
export const MESSAGE_MAX = 500;
export function sendMessage(from, to, body) {
  const text = String(body ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, MESSAGE_MAX);
  if (!db || !text) return null;
  const r = db.prepare('INSERT INTO messages (from_id, to_id, body, sent_at) VALUES (?, ?, ?, ?)').run(from, to, text, now());
  return { id: Number(r.lastInsertRowid), from, to, body: text, sentAt: now() };
}
export function conversation(me, other, { limit = 50, before = Infinity } = {}) {
  if (!db) return [];
  const rows = db.prepare(`SELECT id, from_id, to_id, body, sent_at FROM messages
    WHERE ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)) AND id < ? ORDER BY id DESC LIMIT ?`)
    .all(me, other, other, me, Number.isFinite(before) ? before : 2 ** 53, limit);
  db.prepare('UPDATE messages SET read = 1 WHERE to_id = ? AND from_id = ? AND read = 0').run(me, other);
  return rows.reverse().map(r => ({ id: r.id, from: r.from_id, to: r.to_id, body: r.body, sentAt: r.sent_at }));
}
export function unreadCounts(me) {
  if (!db) return {};
  return Object.fromEntries(db.prepare('SELECT from_id, COUNT(*) n FROM messages WHERE to_id = ? AND read = 0 GROUP BY from_id').all(me).map(r => [r.from_id, r.n]));
}

// ---- Games ------------------------------------------------------------------------

// Store a finished game. seats: [{ playerId|null, name, color, isRobot, won,
// points, aggro, doubles, takes, drops }]; rolls: the roll records.
export function recordGame({ id = newId(), endedAt = now(), cube, winnerSeat, seats, rolls, diceSeed = null, league = false }) {
  if (!db) return null;
  const vsRobot = seats.some(s => s.isRobot) ? 1 : 0;
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO games (id, ended_at, n_players, vs_robot, cube, winner_seat, rolls_gz, dice_seed, league) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, endedAt, seats.length, vsRobot, cube ? 1 : 0, winnerSeat ?? null, rolls ? gzipSync(JSON.stringify(rolls)) : null, diceSeed, league ? 1 : 0);
    const ins = db.prepare(`INSERT INTO seats (game_id, seat, player_id, name, color, arm, is_robot, won, points, aggro, doubles, takes, drops)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    seats.forEach((s, i) => ins.run(id, i, s.playerId ?? null, s.name, s.color, Number.isInteger(s.arm) ? s.arm : null, s.isRobot ? 1 : 0, s.won ? 1 : 0,
      s.points | 0, s.aggro ? 1 : 0, s.doubles | 0, s.takes | 0, s.drops | 0));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return id;
}

// Save (or replace) a game's analysis report, and the per-seat error numbers
// from it.
// The most recent stored game with no analysis yet (and its roll records),
// for the idle-time background analysis. Skips ids in `skip`.
export function nextUnanalysed(skip = new Set()) {
  if (!db) return null;
  // People's games first; robot league games after them.
  const rows = db.prepare('SELECT id, league FROM games WHERE report_gz IS NULL AND rolls_gz IS NOT NULL ORDER BY league, ended_at DESC LIMIT 20').all();
  const row = rows.find(r => !skip.has(r.id));
  return row ? { ...getGame(row.id), league: !!row.league } : null;
}
export function saveAnalysis(gameId, report, perSeat) {
  if (!db || !gameId) return;
  db.prepare('UPDATE games SET report_gz = ? WHERE id = ?').run(gzipSync(JSON.stringify(report)), gameId);
  const up = db.prepare(`UPDATE seats SET choices = ?, errors = ?, blunders = ?, eq_lost = ?,
    cube_decisions = ?, cube_errors = ?, cube_blunders = ?, cube_eq_lost = ?, luck = ? WHERE game_id = ? AND seat = ?`);
  perSeat.forEach((s, seat) => up.run(s.choices, s.errors, s.blunders, s.eqLost,
    s.cubeDecisions ?? null, s.cubeErrors ?? null, s.cubeBlunders ?? null, s.cubeEqLost ?? null, s.luck ?? null, gameId, seat));
}

// A seat's arm (board position). Games stored before teams were free of seats
// have none: their colour was their arm's.
const ARM_COLORS6 = ['blue', 'pink', 'orange', 'yellow', 'green', 'white'];
const seatArm = s => (Number.isInteger(s.arm) ? s.arm : ARM_COLORS6.indexOf(s.color));

export function getGame(gameId) {
  if (!db) return null;
  const g = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  if (!g) return null;
  const seats = db.prepare('SELECT * FROM seats WHERE game_id = ? ORDER BY seat').all(gameId);
  return {
    id: g.id, endedAt: g.ended_at, cube: !!g.cube, vsRobot: !!g.vs_robot, winnerSeat: g.winner_seat, diceSeed: g.dice_seed ?? null,
    seats: seats.map(s => ({ playerId: s.player_id, name: s.name, color: s.color, arm: seatArm(s), isRobot: !!s.is_robot, won: !!s.won, points: s.points })),
    rolls: g.rolls_gz ? JSON.parse(gunzipSync(g.rolls_gz)) : null,
    report: g.report_gz ? JSON.parse(gunzipSync(g.report_gz)) : null,
  };
}

// ---- Stats --------------------------------------------------------------------------

// A player's stats, split into games against people and against robots.
// A player's stats, filtered: players 'all' | '2' | '3+'; robots 'any' (games
// with a robot seat count too) | 'none' (people only).
export function playerStats(playerId, { players = 'all', robots = 'any' } = {}) {
  if (!db) return null;
  const where = ['s.player_id = ?'];
  if (players === '2') where.push('g.n_players = 2');
  if (players === '3+') where.push('g.n_players >= 3');
  if (robots === 'none') where.push('g.vs_robot = 0');
  if (robots === 'only') where.push('g.vs_robot = 1');
  const W = where.join(' AND ');
  const totals = db.prepare(`
    SELECT COUNT(*) games, COALESCE(SUM(s.won),0) wins, COALESCE(SUM(s.points),0) points,
           COALESCE(AVG(1.0 / g.n_players),0) expected,
           COALESCE(SUM(CASE WHEN s.aggro AND s.won THEN 1 ELSE 0 END),0) aggro_wins,
           COALESCE(SUM(CASE WHEN s.aggro AND NOT s.won THEN 1 ELSE 0 END),0) aggro_losses,
           COALESCE(SUM(s.choices),0) choices, COALESCE(SUM(s.eq_lost),0) eq_lost,
           COALESCE(SUM(CASE WHEN s.choices IS NOT NULL THEN 1 ELSE 0 END),0) analysed,
           COALESCE(SUM(s.cube_decisions),0) cube_decisions, COALESCE(SUM(s.cube_eq_lost),0) cube_eq_lost,
           SUM(s.luck) luck, COUNT(s.luck) luck_games
    FROM seats s JOIN games g ON g.id = s.game_id WHERE ${W}`).get(playerId);
  const h2h = db.prepare(`
    SELECT o.player_id id, MAX(o.name) name, COUNT(*) games, SUM(s.won) wins, SUM(s.points) points
    FROM seats s JOIN seats o ON o.game_id = s.game_id AND o.seat != s.seat JOIN games g ON g.id = s.game_id
    WHERE ${W} AND o.is_robot = 0 AND o.player_id IS NOT NULL
    GROUP BY o.player_id ORDER BY games DESC LIMIT 50`).all(playerId);
  // The robots, as one opponent: games with a robot seat.
  const bots = db.prepare(`SELECT COUNT(*) games, COALESCE(SUM(s.won),0) wins, COALESCE(SUM(s.points),0) points
    FROM seats s JOIN games g ON g.id = s.game_id WHERE ${W} AND g.vs_robot = 1`).get(playerId);
  if (bots?.games) h2h.unshift({ id: null, name: '🤖 Robots', games: bots.games, wins: bots.wins, points: bots.points, robots: true });
  const trend = db.prepare(`
    SELECT g.id, g.n_players, g.vs_robot, s.won, g.ended_at t, s.choices, s.eq_lost, COALESCE(s.cube_decisions,0) cube_decisions, COALESCE(s.cube_eq_lost,0) cube_eq_lost
    FROM seats s JOIN games g ON g.id = s.game_id
    WHERE ${W} AND s.choices > 0 ORDER BY g.ended_at DESC LIMIT 200`).all(playerId).reverse();
  return { totals, headToHead: h2h, trend };
}

// The player's games, newest first (for the history list).
export function playerGames(playerId, { limit = 50, before = Infinity, players = 'all', robots = 'any' } = {}) {
  if (!db) return [];
  const rows = db.prepare(`
    SELECT g.id, g.ended_at, g.n_players, g.vs_robot, g.cube, g.report_gz IS NOT NULL analysed, g.rolls_gz,
           me.seat, me.won, me.points, me.aggro
    FROM seats me JOIN games g ON g.id = me.game_id
    WHERE me.player_id = ? AND g.ended_at < ?${players === '2' ? ' AND g.n_players = 2' : players === '3+' ? ' AND g.n_players >= 3' : ''}${robots === 'none' ? ' AND g.vs_robot = 0' : robots === 'only' ? ' AND g.vs_robot = 1' : ''}
    ORDER BY g.ended_at DESC LIMIT ?`).all(playerId, Number.isFinite(before) ? before : 9e15, Math.min(limit, 200));
  const seatsQ = db.prepare(`SELECT s.seat, s.name, s.color, s.arm, s.is_robot, s.won, s.points, s.aggro, s.player_id, s.rating_after,
    s.choices, s.eq_lost, s.cube_decisions, s.cube_eq_lost FROM seats s WHERE s.game_id = ? ORDER BY s.seat`);
  // PR (performance rating, as in XG): 500 × equity lost per decision.
  const prOf = x => { const n = (x.choices ?? 0) + (x.cube_decisions ?? 0); return n ? Math.round(500 * (2 * (x.eq_lost ?? 0) + (x.cube_eq_lost ?? 0)) / n * 10) / 10 : null; };
  // The final position (for the preview): the last roll's position after it was played.
  const finalOf = gz => {
    try { const rolls = JSON.parse(gunzipSync(gz)); const r = rolls.at(-1); const st = r?.after ?? r?.before; return st ? st.players.map(p => p.marbles) : null; }
    catch { return null; }
  };
  return rows.map(r => ({
    id: r.id, endedAt: r.ended_at, players: r.n_players, vsRobot: !!r.vs_robot, cube: !!r.cube, analysed: !!r.analysed,
    seat: r.seat, won: !!r.won, points: r.points, aggro: !!r.aggro,
    seats: seatsQ.all(r.id).map(x => ({ name: x.name, color: x.color, arm: seatArm(x), isRobot: !!x.is_robot, won: !!x.won, points: x.points,
      aggro: !!x.aggro, rating: x.rating_after != null ? Math.round(x.rating_after) : null, pr: prOf(x) })),
    final: r.rolls_gz ? finalOf(r.rolls_gz) : null,
  }));
}

// May this player see this game? (They played in it.)
// A robot league game: anyone may open it.
export function isLeagueGame(gameId) {
  if (!db) return false;
  return !!db.prepare('SELECT 1 FROM games WHERE id = ? AND league = 1').get(gameId);
}
// League games older than `days` go (their summaries stay in the league tables).
export function pruneLeagueGames(days = 90) {
  if (!db) return 0;
  const cut = now() - days * 86400000;
  const ids = db.prepare('SELECT id FROM games WHERE league = 1 AND ended_at < ?').all(cut).map(r => r.id);
  const delS = db.prepare('DELETE FROM seats WHERE game_id = ?'), delG = db.prepare('DELETE FROM games WHERE id = ?');
  db.exec('BEGIN');
  try { for (const id of ids) { delS.run(id); delG.run(id); } db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  return ids.length;
}
export function playedIn(playerId, gameId) {
  if (!db) return false;
  return !!db.prepare('SELECT 1 FROM seats WHERE game_id = ? AND player_id = ?').get(gameId, playerId);
}
