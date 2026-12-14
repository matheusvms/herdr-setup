#!/bin/sh
# One-time setup for Dictate: ffmpeg and whisper.cpp from Homebrew, the Whisper large-v3-turbo
# model (574 MB, checksum verified) and a starter word list. Safe to run again.
set -eu
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
D="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/dictate"
MODEL="$D/models/ggml-large-v3-turbo-q5_0.bin"
URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin"
SHA256="394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"

for tool in ffmpeg:ffmpeg whisper-cli:whisper-cpp; do
  command -v "${tool%%:*}" >/dev/null || brew install "${tool#*:}"
done

mkdir -p "$D/models"
if [ ! -f "$MODEL" ] || [ "$(shasum -a 256 "$MODEL" | cut -d' ' -f1)" != "$SHA256" ]; then
  echo "Downloading the speech model (574 MB)…"
  curl -fL --retry 3 -o "$MODEL.part" "$URL"
  [ "$(shasum -a 256 "$MODEL.part" | cut -d' ' -f1)" = "$SHA256" ] || { rm -f "$MODEL.part"; echo "Checksum mismatch." >&2; exit 1; }
  mv "$MODEL.part" "$MODEL"
fi

[ -f "$D/words.txt" ] || cat > "$D/words.txt" <<'EOF'
# Dictate word list. Edit freely; it is read every time you dictate.
#
# Plain lines: words Whisper should expect (names, jargon). They nudge it, not force it.
# "heard => meant" lines: always replace what it wrote on the left with the right side
# (whole words, any capitalization).

Herdr
Codex
Claude

her door => Herdr
EOF

echo "Dictate is ready: press Cmd-Shift-M in Herdr. The first time, allow the microphone."
