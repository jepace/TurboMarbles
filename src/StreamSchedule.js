// StreamSchedule.js — when the headless streamer (rc.d/turbomarbles-stream.sh, in the jail) goes live.
// Set on Admin → Stream: the YouTube stream key, daily start times (server local time) and the match
// length. At a start time the stream goes live; the stream page ends it after "Full time"
// (/stream-break?stop=1), or a safety cut-off does (match + 45 min). Admin can start / stop it by hand.
// The streamer asks /stream-control.json (loopback only) every few seconds.
import { setting, recordKey } from './SiteSettings.js';
import { randomBytes, timingSafeEqual } from 'crypto';
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';

// A token for the streamer, in a file only the service account can read.
const DIR = process.env.DATA_DIR || (existsSync('/var/db/turbomarbles') ? '/var/db/turbomarbles' : new URL('../data/', import.meta.url).pathname);
let TOKEN = '';
try { TOKEN = randomBytes(24).toString('hex'); mkdirSync(DIR, { recursive: true }); writeFileSync(join(DIR, 'stream-control.token'), TOKEN + '\n', { mode: 0o600 }); }
catch (err) { TOKEN = ''; console.error('[stream] no control token:', err.message); }
export function controlTokenOk(t) {
  if (!TOKEN || typeof t !== 'string' || t.length !== TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
}

let liveSince = 0, lastSlot = '';

const times = () => String(setting('streamTimes') || '').split(/[\s,]+/).filter(t => /^\d{1,2}:\d{2}$/.test(t));
const minutes = () => Math.max(5, Math.min(600, Number(setting('streamMinutes')) || 60));

export function streamLive() {
  const now = new Date();
  const hhmm = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
  const slot = now.toDateString() + ' ' + hhmm;
  if (setting('ytStreamKey') && slot !== lastSlot && times().some(t => t.replace(/^0/, '') === hhmm)) { lastSlot = slot; liveSince = Date.now(); console.log('[stream] scheduled start', hhmm); }
  if (liveSince && Date.now() - liveSince > (minutes() + 45) * 60000) { liveSince = 0; console.log('[stream] safety cut-off'); }
  return !!liveSince;
}
export function streamStart() { liveSince = Date.now(); console.log('[stream] started by hand'); }
export function streamStop(why = 'match over') { if (liveSince) console.log('[stream] stop:', why); liveSince = 0; }

// What the streamer needs: live or not, the key, the page to show.
export function streamControl(port) {
  const live = streamLive();
  // The address viewers see on screen (the page itself loads over loopback).
  const site = (process.env.PUBLIC_URL || process.env.ORIGIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const page = `http://127.0.0.1:${port}/?watch=robots&players=${Number(setting('streamPlayers')) || 6}&match=${minutes()}&record=${recordKey()}&lite=1${site ? '&site=' + encodeURIComponent(site) : ''}`;
  return { live, key: live ? setting('ytStreamKey') : '', page, since: liveSince || null };
}
export const streamInfo = () => ({ live: streamLive(), since: liveSince || null, times: times(), minutes: minutes(), hasKey: !!setting('ytStreamKey') });
