"""Word timings from a transcript, corrected with measured pauses.

Word times can cover a pause before or after the word; transcripts made with
Whisper, which earlier versions used, often do. When transcribe.sh wrote
<stem>.pauses next to the transcript, each word is trimmed so that it no longer
covers a silence at its start or end. TinyASR gives some words almost no
length, which would look like a pause after them, so such a word is stretched
to a plausible length, at most up to the next word or silence. Used by
pack_transcript.py and render.py.
"""
import bisect
import json
from pathlib import Path

EDGE = 0.15  # a silence this close to a word edge belongs outside the word
PACE = 0.07  # seconds a spoken letter takes at least; a digit counts as four letters


def load_pauses(transcript):
    p = Path(transcript).with_suffix(".pauses")
    if not p.is_file():
        return None
    return [tuple(map(float, line.split())) for line in p.read_text().splitlines() if line.strip()]


def stretch(words, pauses):
    """Give a word with too little time for its letters a plausible end."""
    ends = [p[1] for p in pauses]
    for i, w in enumerate(words):
        letters = sum(4 if c.isdigit() else c.isalpha() for c in w["word"])
        end = w["start"] + PACE * letters
        if end <= w["end"]:
            continue
        if i + 1 < len(words):
            end = min(end, words[i + 1]["start"])
        # A silence that ends just after the word's start lies before the word; the next one is the limit.
        quiet = bisect.bisect_right(ends, w["start"] + EDGE)
        if quiet < len(pauses):
            end = min(end, pauses[quiet][0])
        w["end"] = max(w["end"], end)


def load_words(transcript):
    """[{"start", "end", "word"}, ...] in order, trimmed by pauses when known.
    Older Whisper transcripts also carry "probability"."""
    words = [dict(w) for s in json.loads(Path(transcript).read_text())["segments"] for w in s.get("words", [])]
    pauses = load_pauses(transcript)
    stretch(words, pauses or [])
    if not pauses:
        return words
    ends = [p[1] for p in pauses]
    for w in words:
        i = bisect.bisect_right(ends, w["start"])
        while i < len(pauses) and pauses[i][0] < w["end"]:
            s, e = pauses[i]
            if s - w["start"] <= EDGE and e < w["end"]:
                w["start"] = e  # silence at the start of the word
            elif w["end"] - e <= EDGE and s > w["start"]:
                w["end"] = s    # silence at the end of the word
            i += 1
    return words
