#!/bin/sh
# turbomarbles-stream.sh — the headless YouTube streamer, run in the game's jail by the
# turbomarbles_stream service (deploy.sh installs and enables it). No settings here:
# everything (stream key, daily start times, match length) is on the site's Admin → Stream.
#
# It asks the server (loopback) every 10 s whether to be live. When live: a virtual screen
# (Xvfb), a null audio sink (PulseAudio), Chromium showing the official stream page, and
# ffmpeg sending it to YouTube. When the match is over the server says so; everything stops
# (YouTube ends the video) and it waits for the next start time.
#
# Optional overrides (environment or /usr/local/etc/turbomarbles-stream.conf, KEY=value):
#   STREAM_SIZE 1280x720 · STREAM_FPS 30 · STREAM_VBITRATE 2500k · STREAM_PRESET veryfast
#   STREAM_RTMP rtmp://a.rtmp.youtube.com/live2 · TM_PORT 8080 · TM_DATA /var/db/turbomarbles

set -u
CONF="${STREAM_CONFIG:-/usr/local/etc/turbomarbles-stream.conf}"
if [ -r "$CONF" ]; then
  while IFS='=' read -r k v; do
    case "$k" in ''|\#*) continue ;; esac
    v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
    eval "[ -n \"\${$k+x}\" ]" || export "$k=$v"
  done < "$CONF"
fi
# The server's port: its config file if it sets one, else 8080.
if [ -z "${TM_PORT:-}" ] && [ -r /usr/local/etc/turbomarbles.conf ]; then
  TM_PORT="$(sed -n 's/^PORT=//p' /usr/local/etc/turbomarbles.conf | tr -d '"'"'"' ' | tail -1)"
fi
PORT="${TM_PORT:-8080}"
DATA="${TM_DATA:-/var/db/turbomarbles}"
RTMP="${STREAM_RTMP:-rtmp://a.rtmp.youtube.com/live2}"
SIZE="${STREAM_SIZE:-1280x720}"
FPS="${STREAM_FPS:-30}"
VBITRATE="${STREAM_VBITRATE:-2500k}"
PRESET="${STREAM_PRESET:-veryfast}"
CHROME="${CHROME:-$(command -v chrome || command -v chromium)}"
DISP=":${STREAM_DISPLAY:-99}"
W="${SIZE%x*}"; H="${SIZE#*x}"
SCALE="$(echo "scale=4; $W / 1920" | bc)"

control() {
  tok="$(cat "$DATA/stream-control.token" 2>/dev/null)"
  fetch -qo - --header "X-Stream-Token: $tok" "http://127.0.0.1:$PORT/stream-control.json" 2>/dev/null \
    || curl -fsS -H "X-Stream-Token: $tok" "http://127.0.0.1:$PORT/stream-control.json" 2>/dev/null
}
field() { sed -n "s/.*\"$1\":\"\\([^\"]*\\)\".*/\\1/p"; }
is_live() { control | grep -q '"live":true'; }

WORK=""; PIDS=""
stop_all() {
  for p in $PIDS; do kill "$p" 2>/dev/null; done
  pulseaudio --kill 2>/dev/null
  sleep 1; [ -n "$WORK" ] && rm -rf "$WORK"
  WORK=""; PIDS=""
}
trap 'stop_all; exit 0' INT TERM

echo "stream: waiting for a start time (Admin → Stream)"
while :; do
  C="$(control)"
  if ! echo "$C" | grep -q '"live":true'; then sleep 10; continue; fi
  KEY="$(echo "$C" | field key)"; PAGE="$(echo "$C" | field page)"
  [ -n "$KEY" ] || { echo "stream: live but no stream key" >&2; sleep 30; continue; }
  echo "stream: live → $PAGE at ${SIZE}@${FPS}"

  WORK="$(mktemp -d /tmp/tm-stream.XXXXXX)"
  export XDG_RUNTIME_DIR="$WORK/run"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
  export DISPLAY="$DISP" HOME="$WORK"
  Xvfb "$DISP" -screen 0 "${W}x${H}x24" -nolisten tcp >"$WORK/xvfb.log" 2>&1 &
  XVFB=$!; PIDS="$PIDS $XVFB"
  sleep 2
  pulseaudio --daemonize=yes --exit-idle-time=-1 --disallow-exit
  sleep 1
  pactl load-module module-null-sink sink_name=tm >/dev/null
  pactl set-default-sink tm
  # ffmpeg first, so the countdown card on the page is the start of the video.
  ffmpeg -hide_banner -loglevel warning \
    -thread_queue_size 512 -f x11grab -draw_mouse 0 -framerate "$FPS" -video_size "${W}x${H}" -i "$DISP" \
    -thread_queue_size 512 -f pulse -i tm.monitor \
    -c:v libx264 -preset "$PRESET" -tune zerolatency -b:v "$VBITRATE" -maxrate "$VBITRATE" -bufsize "$(( ${VBITRATE%k} * 2 ))k" \
    -pix_fmt yuv420p -g "$(( FPS * 2 ))" -c:a aac -b:a 160k -ar 44100 \
    -f flv "$RTMP/$KEY" >"$WORK/ffmpeg.log" 2>&1 &
  FF=$!; PIDS="$PIDS $FF"
  sleep 3
  "$CHROME" --user-data-dir="$WORK/chrome" --kiosk --no-first-run --noerrdialogs --disable-infobars \
    --hide-scrollbars --disable-translate --disable-features=Translate,MediaRouter --no-sandbox \
    --autoplay-policy=no-user-gesture-required --force-device-scale-factor="$SCALE" \
    --window-position=0,0 --window-size="$W,$H" "$PAGE" >"$WORK/chrome.log" 2>&1 &
  CHR=$!; PIDS="$PIDS $CHR"

  # Live until the server says the match is over (or something dies: then start again).
  while is_live; do
    sleep 10
    if ! kill -0 "$FF" 2>/dev/null; then echo "stream: ffmpeg stopped: $(tail -3 "$WORK/ffmpeg.log")" >&2; break; fi
    if ! kill -0 "$CHR" 2>/dev/null || ! kill -0 "$XVFB" 2>/dev/null; then echo "stream: browser or screen died" >&2; break; fi
  done
  echo "stream: off air"
  stop_all
  sleep 5
done
