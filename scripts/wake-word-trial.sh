#!/usr/bin/env bash
# Puts openWakeWord's "hey mycroft" on a TEST box, to try the wake phrase
# (Settings -> Voice -> Calls). Nothing in ClawBox runs this: the release's
# models are CC BY-NC-SA 4.0, non-commercial, so they are never committed,
# bundled or downloaded for a customer.
#
#   bash scripts/wake-word-trial.sh            fetch them into data/wake-word (git-ignored)
#   bash scripts/wake-word-trial.sh --remove   take them away again, recordings included
#
# Another phrase: put its .onnx file, named after the phrase, into
# data/wake-word/word/ instead of this one.
set -euo pipefail

DEST="${CLAWBOX_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}/data/wake-word"
RELEASE="https://github.com/dscripka/openWakeWord/releases/download/v0.5.1"

if [[ "${1:-}" = "--remove" ]]; then
  rm -rf -- "$DEST"
  echo "The wake phrase is gone from this box."
  exit 0
fi

fetch() { # <file in the release> <sha256> <place>
  local file="$1" sum="$2" target="$DEST/$3"
  mkdir -p "$(dirname "$target")"
  curl -fsSL --proto '=https' --retry 3 -o "$target.part" "$RELEASE/$file"
  if ! echo "$sum  $target.part" | sha256sum -c --quiet -; then
    rm -f -- "$target.part"
    echo "$file is not the file it was pinned to; nothing was installed." >&2
    exit 1
  fi
  mv -f -- "$target.part" "$target"
}

fetch melspectrogram.onnx ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f melspectrogram.onnx
fetch embedding_model.onnx 70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f embedding_model.onnx
fetch hey_mycroft_v0.1.onnx c2a311e8fa1338de89c31b3b46dc4dffd4af2f9a8d6ddead48893c2d301b1f18 word/hey_mycroft_v0.1.onnx
echo "Ready. With CLAWBOX_WAKE_WORD_ENABLED=1 in .env, restart ClawBox, then Settings -> Voice -> Calls -> Wake phrase."
