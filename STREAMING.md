# Stream page: URL options

## Streaming from the server (no OBS)

`deploy.sh` installs and starts the headless streamer in the jail (Xvfb + Chromium + PulseAudio + ffmpeg;
service `turbomarbles_stream`, log `/var/log/turbomarbles-stream.log`). It idles until a start time. Everything
is set on the site's **Admin → Stream**: the YouTube stream key, daily start times (server time), match length,
teams, and a "Go live now" / "Stop now" button. Each start is one match: countdown, the match, "Full time",
then the stream stops (one YouTube video per match). Only these games (and an OBS page carrying the
`record=` key shown there) count in the league.

## The page

The stream page is the game's kiosk view: robots play non-stop, with no sign-in, menus or buttons. Point an OBS
Browser Source (1920×1080) at it (the headless streamer builds its own address). Options go on the end of the address, joined with `&`:

```
https://marbles.pacehouse.com/?watch=robots&players=6&match=60&lite=1
```

The Play page's **Stream it** fold-out builds this address for you. Options are per URL; they never change your
own browser's settings.

| Option | Values | Default | What it does |
|---|---|---|---|
| `watch=robots` | — | (required) | Makes it the stream page. |
| `players` | 2–6 | 6 | Teams per game. |
| `speed` | `slow`, `normal`, `fast` | `normal` | How fast the robots play. |
| `match` | minutes | (endless) | A timed match: when time is up the game in progress finishes, the team with most wins is champion (points break ties; a full tie plays a tie-breaker game), a champion card shows for 30 s, then the stream stops (see `after`). |
| `after` | `next` | (stop) | With `match`: the stream stops after the champion: the card stays with "Full time", the music fades, and (with `record`) the headless streamer stops sending until its service is started again. In OBS, the stream stops itself 20 s after "Full time" if the Browser Source has Page permissions → "Advanced access to OBS"; Refresh then starts streaming again (a new YouTube video). `after=next` instead starts a new match after 30 s (use with `break` for one YouTube video per match). |
| `countdown` | seconds | 10 | With `match`: a "starts in" card before the first roll (the match clock starts after it). `0` = none. |
| `break` | seconds | (none) | With `match` and `record`: after each match the headless streamer stops sending for this long, so YouTube ends that video and the next match starts a new one. |
| `record` | your `RECORD_KEY` | — | Needed for `break`. (Music recording for the podcast works without it.) |
| `music` | `0` | on | `music=0` turns the music off. |
| `sound` | `1` | off | `sound=1` turns the sound effects on (bonk, chimes). |
| `commentary` | `0` | on | `commentary=0` hides the commentary column. |
| `log` | `0` | on | `log=0` hides the move log. |
| `players_list` | `0` | on | `players_list=0` hides the game's team list. |
| `numbers` | `1` | off | `numbers=1` shows square numbers on the board. |
| `lite` | `1` | off | Cheaper drawing for a machine without a graphics card (no glow, at most 30 redraws a second). Use it with the headless streamer. |
| `theme` | `midnight`, `daylight`, `wood`, `neon`, `felt`, `stone` | `midnight` | The board's look. |
| `finish` | `glossy`, `glass`, `swirl`, `matte`, `metal`, `pearl` | `glossy` | The marbles' look. |
| `palette` | `classic`, `rainbow`, `safe`, `pastel`, `earthy`, `jewel`, `neon`, or six colours `ff0000,00ff00,…` | `classic` | The six team colours. |

## Examples

Endless 6-team league, headless:
```
https://marbles.pacehouse.com/?watch=robots&players=6&lite=1
```

One-hour matches, one YouTube video each (headless streamer):
```
https://marbles.pacehouse.com/?watch=robots&players=6&lite=1&match=60&break=60&record=YOUR_RECORD_KEY
```

One one-hour match, then the stream stops (headless streamer):
```
https://marbles.pacehouse.com/?watch=robots&players=6&lite=1&match=60&record=YOUR_RECORD_KEY
```

Head-to-head duels on a wooden board, no log:
```
https://marbles.pacehouse.com/?watch=robots&players=2&theme=wood&log=0
```
