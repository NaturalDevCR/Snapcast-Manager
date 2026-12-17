#!/bin/sh
# camilladsp-run.sh -- start CamillaDSP on a resolved physical ALSA port.
#
# The DSP unit of a physical-port instance runs snapclient-launch.sh with
# this script as its SNAPCLIENT_BIN, so the port is resolved, waited for and
# watched exactly as for snapclient. The launcher calls it as
# `camilladsp-run.sh -s <pcm>`, the port's hw:<card>,<dev> or, with an
# output mode, snapmgr_<mode>:CARD=<card>,DEV=<dev>. It fills that PCM into
# a copy of the config (whose playback device is @OUTPUT_PCM@) in the
# unit's runtime directory and execs CamillaDSP on the copy.
#
# Environment (from the DSP unit):
#   CAMILLA_BIN       CamillaDSP binary
#   CAMILLA_TEMPLATE  config with @OUTPUT_PCM@ as the playback device
#   CAMILLA_OPTS      CamillaDSP options before the config path
#   RUNTIME_DIRECTORY set by systemd (RuntimeDirectory=)
set -u

die() {
  echo "camilladsp-run: $1" >&2
  exit 1
}

[ "$#" -eq 2 ] && [ "$1" = "-s" ] || die "usage: camilladsp-run.sh -s <pcm>"
PCM=$2
# hw:<card>,<dev>, or snapmgr_<mode>:CARD=<card>,DEV=<dev> for an output
# mode (snapclient-launch.sh builds both from numbers it checked).
case "$PCM" in
  hw:*) NUMS=${PCM#hw:} ;;
  snapmgr_mono:CARD=*,DEV=*|snapmgr_balanced:CARD=*,DEV=*)
    NUMS=${PCM#*:CARD=}
    NUMS="${NUMS%%,DEV=*},${NUMS#*,DEV=}" ;;
  *) die "unexpected PCM '$PCM'" ;;
esac
case "$NUMS" in
  *[!0-9,]*|,*|*,|*,*,*) die "unexpected PCM '$PCM'" ;;
esac

BIN="${CAMILLA_BIN:-}"
TEMPLATE="${CAMILLA_TEMPLATE:-}"
DIR="${RUNTIME_DIRECTORY:-}"
DIR="${DIR%%:*}"
[ -n "$BIN" ] || die "CAMILLA_BIN is not set"
[ -f "$TEMPLATE" ] || die "config $TEMPLATE not found"
[ -n "$DIR" ] && [ -d "$DIR" ] || die "no runtime directory"

CONFIG="$DIR/config.yml"
if ! sed "s/@OUTPUT_PCM@/$PCM/g" "$TEMPLATE" > "$CONFIG.tmp" || ! mv "$CONFIG.tmp" "$CONFIG"; then
  die "could not write $CONFIG"
fi

# CAMILLA_OPTS is split on spaces on purpose; globs stay off.
set -f
# shellcheck disable=SC2086
exec "$BIN" ${CAMILLA_OPTS:-} "$CONFIG"
