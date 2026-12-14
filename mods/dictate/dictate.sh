#!/bin/sh
# Recording and speech-to-text for the Dictate mod. Everything stays on this Mac:
# ffmpeg records the microphone, whisper.cpp turns it into text.
#
#   dictate.sh <dir> record   record until `stop` (5 minutes at most)
#   dictate.sh <dir> stop     end the recording, keep it
#   dictate.sh <dir> cancel   end the recording, delete it
#   dictate.sh <dir> text     print what was said, then delete the recording
#
# <dir> holds models/, words.txt and the recording while it exists.
# DICTATE_TEST_FILE=<wav> records that file instead of the microphone (for tests).
set -u
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
D=$1
REC="$D/recording.wav"
PID="$D/recording.pid"
MODEL="$D/models/ggml-large-v3-turbo-q5_0.bin"
SETUP="Run $(cd "$(dirname "$0")" && pwd)/setup.sh once in a terminal."

# The pid file names our ffmpeg; check it is still ffmpeg before signalling it.
recorder() {
  [ -f "$PID" ] || return 1
  p=$(cat "$PID" 2>/dev/null)
  case "$(ps -o comm= -p "$p" 2>/dev/null)" in *ffmpeg*) echo "$p" ;; *) return 1 ;; esac
}

end_recording() {
  if p=$(recorder); then
    kill -INT "$p" 2>/dev/null
    i=0; while kill -0 "$p" 2>/dev/null && [ $i -lt 40 ]; do sleep 0.1; i=$((i + 1)); done
    kill -0 "$p" 2>/dev/null && kill -KILL "$p" 2>/dev/null
  fi
  rm -f "$PID"
}

case "${2:-}" in
record)
  command -v ffmpeg >/dev/null || { echo "ffmpeg is missing. $SETUP" >&2; exit 4; }
  mkdir -p "$D"; end_recording; rm -f "$REC"
  if [ -n "${DICTATE_TEST_FILE:-}" ]; then set -- -re -i "$DICTATE_TEST_FILE"
  else set -- -f avfoundation -i ":${DICTATE_MIC:-default}"; fi
  ffmpeg -nostdin -hide_banner -loglevel error "$@" -t 300 -ac 1 -ar 16000 -y "$REC" &
  echo $! > "$PID"
  wait $!; code=$?
  rm -f "$PID"
  # ffmpeg exits 255 when stopped with Ctrl-C (our stop); that recording is fine.
  [ -s "$REC" ] && exit 0
  exit $((code ? code : 5))
  ;;
stop) end_recording ;;
cancel) end_recording; rm -f "$REC" ;;
text)
  [ -s "$REC" ] || { echo "Nothing was recorded." >&2; exit 3; }
  command -v whisper-cli >/dev/null || { rm -f "$REC"; echo "whisper.cpp is missing. $SETUP" >&2; exit 4; }
  [ -f "$MODEL" ] || { rm -f "$REC"; echo "The speech model is missing. $SETUP" >&2; exit 4; }
  # Lines of words.txt without "=>" are words Whisper should expect (names, jargon).
  hint=$(grep -v -e '^[[:space:]]*#' -e '=>' "$D/words.txt" 2>/dev/null | tr '\n' ',' | sed -e 's/,,*/, /g' -e 's/^[ ,]*//' -e 's/[ ,]*$//')
  set -- -m "$MODEL" -f "$REC" -l "${DICTATE_LANG:-auto}" -nt -np
  [ -n "$hint" ] && set -- "$@" --prompt "$hint."
  whisper-cli "$@" 2>"$D/whisper.err"; code=$?
  rm -f "$REC"
  [ $code -eq 0 ] || { tail -n 3 "$D/whisper.err" >&2; exit $code; }
  ;;
*) echo "usage: dictate.sh <dir> record|stop|cancel|text" >&2; exit 2 ;;
esac
