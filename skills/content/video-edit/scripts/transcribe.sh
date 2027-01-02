#!/bin/bash
# Transcribe sources locally with TinyASR (tinyasr.py), word timestamps, cached.
#
# usage: bash transcribe.sh <language> <out_dir> <video> [video ...]
#
# <language> is a code such as en or pl, always given explicitly: TinyASR
# recognizes one language per recording and does not guess it. A brand profile
# ($VIDEO_EDIT_BRAND or ~/.config/video-edit/brand.json) may restrict the
# allowed codes with "languages": ["en", "pl"] and list words that come up in
# every video with "terms": ["Postgres", "vacuum"]. VIDEO_EDIT_TERMS="name, name"
# adds the words of this project. Both only help recognition; check them anyway.
# Writes <out_dir>/<video stem>.json and skips sources already transcribed;
# delete the file to transcribe again, for example with other terms. A source that
# fails is named, the others are still done, and the exit code is 1.
# Also writes <out_dir>/<video stem>.pauses: silences measured from the audio,
# one "start end" line each, which pack_transcript.py shows as cut points.
set -euo pipefail

lang=${1:?usage: transcribe.sh <language> <out_dir> <video>...}
out=${2:?out_dir}
shift 2
[[ $lang =~ ^[a-z]{2,3}$ ]] || { echo "language must be a code such as en or pl, got: $lang" >&2; exit 2; }
terms=${VIDEO_EDIT_TERMS:-}
brand=${VIDEO_EDIT_BRAND:-$HOME/.config/video-edit/brand.json}
if [[ -f $brand ]] && command -v jq >/dev/null; then
  allowed=$(jq -r '(.languages // []) | join(" ")' "$brand")
  if [[ -n $allowed && " $allowed " != *" $lang "* ]]; then
    echo "language $lang not allowed by $brand (allowed: $allowed)" >&2
    exit 2
  fi
  always=$(jq -r '(.terms // []) | join(", ")' "$brand")
  terms=$terms${always:+${terms:+, }$always}
fi
mkdir -p "$out"

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
failed=0
for v in "$@"; do
  stem=$(basename "${v%.*}")
  if [[ -s $out/$stem.json ]]; then
    echo "cached: $stem"
  elif ! python3 -B "$here/tinyasr.py" --terms="$terms" -- "$lang" "$out/$stem.json" "$v"; then
    echo "transcription failed: $v" >&2
    failed=1
    continue
  fi
  # Word times can still cover a short silence, so measure the pauses from the
  # same audio track as well.
  p=$out/$stem.pauses
  [[ -s $p ]] && continue
  ffmpeg -nostdin -hide_banner -nostats -i "$v" -map 0:a:0 -af silencedetect=noise=-38dB:d=0.18 -f null - 2>&1 |
    awk '/silence_start/ {s = $NF} /silence_end/ {print s, $5}' > "$p"
done
exit "$failed"
