#!/bin/sh
# snapclient-launch.sh -- start snapclient on a physical ALSA port.
#
# ExecStart of snapclient instances that Snapcast Manager binds to a port
# under /dev/snd/by-path. ALSA card numbers and IDs (A, A_1, ...) depend on
# detection order, so the port is resolved to hw:<card>,<dev> on every
# start. A missing or wrong port never falls back to another card.
#
# Environment (from the instance's EnvironmentFile):
#   SNAPCLIENT_OUTPUT_PATH  link name under /dev/snd/by-path
#   SNAPCLIENT_OUTPUT_DEV   PCM device number
#   SNAPCLIENT_OPTS         snapclient options without -s
#   SNAPCLIENT_OUTPUT_MODE  stereo (default), mono or balanced; the last two
#                           play through snapmgr_<mode> from
#                           /etc/alsa/conf.d/60-snapcast-manager.conf
#   RUNTIME_DIRECTORY       set by systemd (RuntimeDirectory=); state file
# Test-only: SNAPCLIENT_LAUNCH_ROOT, SNAPCLIENT_BIN, SNAPCLIENT_LAUNCH_WAIT,
#   SNAPCLIENT_LAUNCH_POLL.
#
# --resolve: print hw:<card>,<dev> and exit; no wait, no state file. Used
#   by Snapcast Manager's test tone so it plays where snapclient would. The
#   output mode is not applied; the state file also keeps hw:<card>,<dev>.
#
# Exit codes: 2 invalid input, 3 link is not a controlC device, 4 PCM
# missing or not playback, 5 port missing after the wait, 6 port moved
# while running, 143 stopped by a signal. Otherwise snapclient's own code.
set -u

ROOT="${SNAPCLIENT_LAUNCH_ROOT:-}"
BYPATH_DIR="$ROOT/dev/snd/by-path"
ASOUND_DIR="$ROOT/proc/asound"
SNAPCLIENT_BIN="${SNAPCLIENT_BIN:-/usr/bin/snapclient}"
WAIT="${SNAPCLIENT_LAUNCH_WAIT:-30}"
POLL="${SNAPCLIENT_LAUNCH_POLL:-2}"
OUTPUT_PATH="${SNAPCLIENT_OUTPUT_PATH:-}"
OUTPUT_DEV="${SNAPCLIENT_OUTPUT_DEV:-}"
OPTS="${SNAPCLIENT_OPTS:-}"
OUTPUT_MODE="${SNAPCLIENT_OUTPUT_MODE:-stereo}"
STATE_FILE=""
if [ -n "${RUNTIME_DIRECTORY:-}" ]; then
  STATE_FILE="${RUNTIME_DIRECTORY%%:*}/state"
fi
MODE="launch"
if [ "${1:-}" = "--resolve" ]; then
  MODE="resolve"
  STATE_FILE=""
fi

write_state() {
  [ -n "$STATE_FILE" ] || return 0
  tmp="$STATE_FILE.tmp"
  {
    printf 'status=%s\n' "$1"
    printf 'path=%s\n' "$OUTPUT_PATH"
    printf 'dev=%s\n' "$OUTPUT_DEV"
    printf 'pcm=%s\n' "${2:-}"
    printf 'at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$tmp" && mv "$tmp" "$STATE_FILE"
}

fail() {
  echo "snapclient-launch: $3" >&2
  write_state "$2" ""
  exit "$1"
}

case "$OUTPUT_PATH" in
  ''|*/*|.*|*..*) fail 2 invalid "invalid output path '$OUTPUT_PATH'" ;;
esac
case "$OUTPUT_DEV" in
  ''|*[!0-9]*) fail 2 invalid "invalid PCM device number '$OUTPUT_DEV'" ;;
esac
case "$OUTPUT_MODE" in
  stereo|mono|balanced) ;;
  *) fail 2 invalid "invalid output mode '$OUTPUT_MODE'" ;;
esac

# udev creates two names for the same USB port (-usb- and -usbv2-).
twin() {
  case "$1" in
    *-usbv2-*) printf '%s\n' "$1" | sed 's/-usbv2-/-usb-/' ;;
    *-usb-*) printf '%s\n' "$1" | sed 's/-usb-/-usbv2-/' ;;
  esac
}

find_link() {
  for name in "$OUTPUT_PATH" "$(twin "$OUTPUT_PATH")"; do
    [ -n "$name" ] || continue
    if [ -L "$BYPATH_DIR/$name" ]; then
      printf '%s\n' "$BYPATH_DIR/$name"
      return 0
    fi
  done
  return 1
}

# Returns 2 when the link vanished between find_link and readlink (unplug
# or udev re-link), 1 when it does not point at a controlC<N>.
card_of() {
  target=$(readlink "$1") || return 2
  base=${target##*/}
  case "$base" in
    controlC*) n=${base#controlC} ;;
    *) return 1 ;;
  esac
  case "$n" in
    ''|*[!0-9]*) return 1 ;;
  esac
  printf '%s\n' "$n"
}

resolve() {
  waited=0
  while ! link=$(find_link); do
    if [ "$waited" -ge "$1" ]; then
      fail 5 missing "output port $OUTPUT_PATH is not connected"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  CARD=$(card_of "$link")
  case $? in
    0) ;;
    2) fail 5 missing "output port $OUTPUT_PATH disappeared while resolving" ;;
    *) fail 3 invalid "$link does not point at an ALSA control device" ;;
  esac
  info="$ASOUND_DIR/card$CARD/pcm${OUTPUT_DEV}p/info"
  if [ ! -f "$info" ] || ! grep -q '^stream: PLAYBACK' "$info"; then
    fail 4 not-playback "card $CARD has no playback PCM $OUTPUT_DEV"
  fi
  PCM="hw:$CARD,$OUTPUT_DEV"
}

if [ "$MODE" = "resolve" ]; then
  resolve 0
  printf '%s\n' "$PCM"
  exit 0
fi

resolve "$WAIT"
write_state running "$PCM"
PLAY_PCM="$PCM"
if [ "$OUTPUT_MODE" != stereo ]; then
  PLAY_PCM="snapmgr_$OUTPUT_MODE:CARD=$CARD,DEV=$OUTPUT_DEV"
fi
echo "snapclient-launch: $OUTPUT_PATH -> $PLAY_PCM" >&2

# OPTS is split on spaces on purpose, like systemd's $SNAPCLIENT_OPTS, but
# systemd does not expand globs, so turn them off for this expansion.
# shellcheck disable=SC2086
set -f
"$SNAPCLIENT_BIN" $OPTS -s "$PLAY_PCM" &
child=$!
set +f
sleeper=""

stop() {
  [ -n "$sleeper" ] && kill "$sleeper" 2>/dev/null
  kill -TERM "$child" 2>/dev/null
  wait "$child" 2>/dev/null
  exit 143
}
trap stop TERM INT

# Watch the port. If a DAC is unplugged, another one can take its card
# number, and snapclient would reopen hw:N,D on the wrong DAC.
while kill -0 "$child" 2>/dev/null; do
  sleep "$POLL" &
  sleeper=$!
  wait "$sleeper"
  sleeper=""
  kill -0 "$child" 2>/dev/null || break
  now=""
  if link=$(find_link); then
    now=$(card_of "$link") || now=""
  fi
  if [ "$now" != "$CARD" ]; then
    echo "snapclient-launch: $OUTPUT_PATH no longer points at card $CARD; stopping snapclient" >&2
    kill -TERM "$child" 2>/dev/null
    wait "$child" 2>/dev/null
    write_state lost "$PCM"
    exit 6
  fi
done

wait "$child"
rc=$?
write_state exited "$PCM"
# The unit uses RestartPreventExitStatus=2 3 and SuccessExitStatus=143 for
# the launcher's own codes; snapclient's own 2, 3 or 143 must still restart.
case "$rc" in
  2|3|143) rc=1 ;;
esac
exit "$rc"
