---
name: video-edit
description: Use when editing recorded video footage - cutting or trimming talking-head or screen recordings, joining takes, removing retakes or pauses, adding subtitles or captions, bleeping words, adding title or end cards, fixing loudness for YouTube, cutting a Short from a longer recording, or handing a rough cut to Kdenlive or DaVinci Resolve.
---

# Video edit

Edit by reading, not watching. Footage becomes a word-level transcript; cuts
are decided from words and pauses; frames are pulled only where a decision
needs eyes; every render is checked by numbers and by a contact sheet. A human
makes the final pass by eye in an editor. Method adapted from
[video-use](https://github.com/browser-use/video-use) ([MIT](LICENSE.upstream)),
with local transcription instead of a paid API.

Defaults and checks follow published standards where they exist (Netflix and
BBC subtitle guides, EBU R128, ITU-R BS.1770, YouTube upload specs, Murch on
cutting); [references/standards.md](references/standards.md) lists each one
with its source, marks what is only convention, and says where the skill
applies it. Read it before changing a default.

Scripts live in `scripts/`; run them with `bash` and `python3`. `final.otio`
needs `opentimelineio` in any `python3` on `PATH` (the render finds it); without
it the render skips that file, and `render.py <project>/edl.json --otio-only`
writes it later.

## Workflow

1. **Project.** One directory per edit, for example `~/Videos/Edits/<name>/`.
   Never modify sources.
2. **Transcribe.** `bash scripts/transcribe.sh <lang> <project>/transcripts <videos...>`.
   Always pass the language; ask the user if unsure. One recording is
   recognized in one language. Put the names and technical terms you expect in
   `VIDEO_EDIT_TERMS="Postgres, vacuum"`; it fixes some of them, not all. The
   script also measures the audio pauses (`<stem>.pauses`).
3. **Read.** `python3 scripts/pack_transcript.py <project>/transcripts`. Each
   pause shows its `cut` time (the middle of the silence): use those as segment
   starts and ends. Add `--gap 0.25` for the tighter pace of a short. The
   transcript does not say which words are uncertain: read every name, number,
   code and technical term in context, and give the user the doubtful ones with
   their times (older Whisper transcripts mark them `(?)`). `<REF>` marks a
   line that points elsewhere ("previous video"), `<REPEAT>` a stutter or
   invented speech. Use `scripts/timeline_view.py` at decision points only.
4. **Plan, then ask.** Propose the cut in plain words: what stays, what goes
   and why, cards, bleeps, subtitles, length. Wait for approval before
   rendering.
5. **EDL.** Write `<project>/edl.json` (format below).
6. **Preview.** `python3 scripts/render.py <project>/edl.json --preview` writes
   `work/preview.png` in seconds: the first and last frame of every planned
   segment through the real layout (crops, panels, the caption band on a
   short). Fix crops, scrolled screens and stale panels here, not after a render.
7. **Render.** `python3 scripts/render.py <project>/edl.json`. Pass
   `--clean-work` to delete the large near-lossless intermediates (`work/seg_*.mkv`,
   `work/concat.txt`, `work/program_raw.mkv`) once the render finishes instead
   of chaining `rm` in the shell (note that `--subs-only` needs
   `work/program_raw.mkv`, so leave `--clean-work` off while iterating on
   subtitles and run `python3 scripts/render.py <project>/edl.json --prune-work`
   once the final pass is verified). After subtitle-only `corrections` edits,
   pass `--subs-only` to rebuild `final.srt` and re-burn `final_subs.mp4` from
   `work/program_raw.mkv` without re-rendering `final.mp4`.
8. **Verify.** `python3 scripts/verify.py <project>/edl.json`, then look at
   `work/review.png` and play every `LISTEN` cut (too little quiet kept around
   it in the source, so a word or breath may be clipped). `NOTE` lines compare
   subtitle cues with the reading-speed and duration limits. Fix and
   re-render, at most 3 passes; then report what is left.
9. **Hand over.** `final.mp4` + `final.srt` (upload the SRT separately),
   `final_subs.mp4` (subtitles burned in, for social), `final.otio` (Kdenlive or
   Resolve for the pass by eye). Record decisions in `<project>/project.md`.

## EDL

```json
{
  "name": "launch-demo", "language": "en", "fps": 30, "width": 1920, "height": 1080,
  "brand": "brand.json",
  "sources": {"a": "/abs/take1.mp4", "b": "/abs/take2.mp4"},
  "segments": [
    {"card": "title", "duration": 2.5, "vars": {"title": "Launch Demo", "subtitle": "Behind the scenes", "header": "Episode 4"}},
    {"source": "a", "start": 0.0, "end": 12.4, "quote": "Today we ship...", "reason": "clean intro take"},
    {"source": "b", "start": 3.1, "end": 41.0, "quote": "Here is how...", "reason": "take 1 stumbled here"},
    {"card": "endcard", "duration": 2.5}
  ],
  "bleeps": [{"source": "b", "start": 20.06, "end": 20.41, "mask": "****"}]
}
```

Times are source seconds from the transcript; render snaps them to whole
frames. `fps` is the target rate (sources are converted). Cards are
`templates/title` (`title`, `subtitle`, `header`) and `templates/endcard`
(`url`), rendered with HyperFrames.

Optional keys (full reference in the `render.py` docstring):

- Multi-track recordings (for example separate synced `cam` and `screen` tracks
  from OBS): a source entry may be `{"file": "/abs/cam.mp4", "transcript": "main"}`
  so all tracks share one transcript without symlinks.
- `corrections`: `[{"source", "start", "end", "text"}]` replaces the words in
  the window with `text` in the subtitles (a misheard name); `""`
  drops them (stutters). The audio is untouched.
- `jumpcut`: `{"min_pause": 0.3, "keep": 0.1, "punch": 1.12}` splits every
  media segment at pauses, keeping `keep` seconds of air on each side; `punch`
  zooms every other piece to hide the jump (panels marked `"punch": true`).

## Vertical shorts

`"format": "short"` renders 1080x1920 from 16:9 footage. Cards are not
allowed; open cold on the hook.

```json
{
  "format": "short", "fps": 25,
  "short": {"title": "DON'T START WITH DISTINCT", "subtitle": "Check the data model first",
            "highlight": ["distinct", "data model"], "caption_y": 1460},
  "views": {
    "face": [{"crop": [452, 0, 576, 720], "at": [16, 322], "width": 1040, "border": "accent", "punch": true}],
    "code": [{"crop": [40, 28, 640, 382], "at": [16, 322], "width": 1040, "border": "accent"},
             {"crop": [1060, 505, 220, 220], "at": [350, 1180], "width": 380, "shape": "circle"}]
  },
  "jumpcut": {"min_pause": 0.3, "keep": 0.1, "punch": 1.12},
  "segments": [{"source": "a", "start": 1725.86, "end": 1730.81, "view": "face"}]
}
```

- A view is a list of panels: a source `crop` (x, y, w, h in source pixels)
  placed `at` a canvas position, scaled to `width`; `rect` or `circle` (a
  webcam bubble), with an optional `border`. Measure crops on a full-size
  frame; screen recordings scroll, so check `review.png` for every segment.
- The canvas is drawn once: brand `canvas` colour and a header at
  `header_y` (default 140, below the player's mute button). With a brand
  `mark` the header is one row, the mark on the left and `title` over
  `subtitle` beside it (about 150 px tall, so panels can start at y 320);
  without one, the logo sits on a light pill above a centred title. Segments
  may override `title`, `subtitle` and `caption_y`.
- Captions are chunks of one to three words in the brand font (Black weight,
  fetched from Google Fonts into `~/.cache/video-edit/fonts`), `highlight`
  phrases in the accent colour. A chunk never spans a cut. `final.srt` keeps
  the standard cues for upload.
- The Shorts player draws over three areas of the 1080x1920 frame (measured
  on the mobile site at phone size): mute/play at the top left (about
  200x130), like/comment/share on the right (x > 960 from y 1480 down), and
  channel, Subscribe and title at the bottom (y > 1760). `verify.py` outlines
  them in red on `review.png`; keep text and code out of them. To check an
  upload as a phone sees it, open the unlisted link in headless Chromium
  (Puppeteer) with a phone viewport and user agent and screenshot it; the
  extension-driven browser cannot switch to device mode.

### Picking moments from long recordings

Picking 45 s worth keeping out of 30 min and cutting it cleanly are two jobs;
do them one after the other, the pick first. The same steps fit highlights,
trailers and clips for a 16:9 edit.

1. Transcribe every source first (CPU large-v3-turbo runs at about 0.4x
   real time; run the batch in the background, one video after another).
2. Map each source on a contact sheet: `fps=1/20,tile` works on 720p/1080p,
   while 4K HEVC is much faster sampled via a `-ss` seek loop (sequential decode
   decodes every frame). Note where the face is full frame (intro, outro), where
   slides or an IDE run, and where the webcam sits.
3. List candidates with source window, estimated length, the one learning and
   the hook. A good one stands alone (no `<REF>` lines), has one idea, and
   opens at `0.0 s` on a claim, a question, a concrete gotcha or a surprising
   number (never chronological setup). 25-60 s after jump cuts; cut out setup
   fluff and never cut to an empty terminal before its output prints.
4. Rank by layout risk, not only by content. Face-only parts are safe; every
   new screen layout (slides, IDE, webcam position) needs one prototype
   rendered and checked before more shorts use it. Say plainly when a video
   has few standalone moments.
5. Drop a candidate that needs more than about five pieces: it is stitched,
   not found, and rarely holds a single thread. Two or three clean excerpts
   far apart in the source are fine. Say so instead of forcing it.
6. Before each EDL: pull a full-size frame in the window to place crops, and
   check word timings at every cut.

The best source for a short is a recording made for it. When planning new
recordings, suggest tight takes for the moments meant to become shorts: a
short script read straight through cuts cleaner than any excerpt.

### Layout recipes (16:9 sources, 720p to 4K)

| Source layout | View |
|---|---|
| Talking head | Full-height portrait crop around the face (`~9:13` to `4:5`, for example `1580x2160` from 4K or `576x720` from 720p), width `1040`, filling `y ~ 290..1700`, `punch` on |
| IDE + small round webcam | Only when two data panels stack (code top + result grid middle) with the `circle` bubble tucked below; never leave a blank lower half under a floating bubble |
| IDE / terminal + large webcam | Full-width split screen: code/terminal crop on top (`width 1040`), full-width rectangular webcam directly below (`width 1040`, filling down to `y ~ 1700`), captions over the presenter's chest |
| Slide + large webcam | Slide crop on top (stop above any slide text the webcam hides), full-width webcam panel below |

- Check vertical fill on `preview.png`: panels should fill the safe area from
  below the header (`y ~ 290`) down toward the bottom UI zone (`y ~ 1700`) so
  half the frame is never blank canvas.

- Crop a few pixels inside a webcam frame and outside it on the slide side,
  or a strip of the other panel shows.
- When the key value sits in a far-right column of a wide table, show narrow
  slices side by side (for example the name column and the flag column) at
  2-3x instead of the whole table at 1x.
- Screen recordings scroll and switch panels (an output log instead of the
  result grid); check `review.png` across every segment, not one frame.
- While a result grid still shows the previous query, give those segments a
  view without the grid (bigger code and face) and bring the grid back once
  the new result is on screen.

### Publishing

- Burned-in `final_subs.mp4` is the upload file for Shorts. Browser uploads
  through the automation extension cap a file at 10 MB; re-encode a copy with
  `-crf 21` when needed.
- YouTube rejects `<` and `>` in descriptions.
- Let YouTube finish its checks before publishing; publishing earlier only
  warns, but a clean check avoids restrictions.
- In YouTube Studio the content list reorders after each publish and its rows
  carry hover actions such as Promote; reload the list and look before every
  click. For more than a few shorts, note each video ID from the upload
  dialog's video link and publish through `studio.youtube.com/video/<id>/edit`
  (Edit draft, Visibility, Public, Publish): it does not depend on list order
  or paging.
- With the browser extension, element references from `find` are valid only
  on the page load that produced them; run `find` again after every navigation.

### Many videos at once

Transcribe every source first, map layouts, list candidates, then cut per
source video in parallel (one worker per video with the candidate rows,
measured crops, template EDLs and the rules above). Review every
`review.png` yourself before upload; that review is not delegable.

## Brand profile

`brand.json` (path in the EDL, else `$VIDEO_EDIT_BRAND`, else
`~/.config/video-edit/brand.json`, else a neutral default) sets `accent`,
`text`, `background` (hex), `font` (a Google Fonts family), `logo` (path
relative to the profile), `header_html` (markup before the header topic, `<b>`
uses the accent), `url` (end card), `languages` (allowed codes), `terms` (words
to expect in every recording), `canvas` (background of a vertical short) and
`mark` (the logo without words, in colours that read on `canvas`, for the header
row of a short). See `brand.example.json`.

Nothing from the brand is baked in by hand, so a rebrand is a loop: change
`brand.json`, then re-render and verify every EDL of the series.

## Cutting rules

- Cut only at word boundaries, inside pauses; ≥ 0.4 s is clean, under 0.15 s is not.
  When two words run together, measure the level in 20 ms steps (`astats`); a
  dip below -55 dB is a usable cut.
- Keep the laugh or reaction after a punchline; never cut on the punchline.
- Every segment gets 30 ms audio fades (render does it).
- Bleep from word timestamps; the subtitle mask must match. End the bleep at the
  next word or pause, since a word's own end can come too early, and listen for
  swear words the transcript missed.

## Defaults

Subtitles: sentence cues, at most two lines of 42 characters, at least 20
frames on screen, 2 frames between cues and shorter gaps closed (Netflix), white
bold on a semi-transparent box, burned last. Loudness -14 LUFS (convention:
YouTube publishes no target and turns loud uploads down), true peak aimed at
-1.5 dBTP, never above -1 (EBU R128).

## Verification lessons

| Symptom | Cause and check |
|---|---|
| Bleep plays at the clip start | ffmpeg `adelay` needs milliseconds; verify flags any tone outside planned windows |
| Subtitles unreadable on slides | white text on a light slide; the box style fixes it, look at `review.png` |
| One-word subtitle lines | cues must follow sentences, not character counts |
| Choppy motion | mixed 30/60 fps sources; render converts to the EDL `fps` |
| Wrong word in subtitles | a misheard name, number or code ("H40" for K40); list doubtful ones for the user, fix with `corrections` |
| No pauses in the transcript, cues that never end | words run together without punctuation, mostly in older Whisper transcripts; `.pauses` from transcribe.sh trims the word timings, cues also break at pauses and length |
| Duration off by a few frames per cut | segments not on whole frames; render snaps them, verify flags drift |
| A word from the next sentence in the last caption | it starts inside the cut window; end the segment a frame earlier |
| Repeated "thank you" at the end of a transcript | speech invented over silence or music; `<REPEAT>` flags it, never cut past the last real word |
| Misheard domain words ("joints" for joins, "region" for right join) | common for technical terms of one language inside speech in another; add them to `VIDEO_EDIT_TERMS`, read them in context, fix the rest with `corrections` |
| "no stray bleep" FAIL with no bleeps in the EDL | a voice harmonic or ringing after a hard cut; verify now skips the check when no bleeps are planned |
| Later videos skipped in a batch loop | ffmpeg reads stdin; scripts use `-nostdin`, add it to your own loops too |
| A still from a layout shows only the canvas | the overlay's first output frame comes before the panels' first frame; grab three frames and keep the last (`--preview` does) |
| Level checks on the final cannot tell air from speech | normalising quiet footage to -14 LUFS lifts room tone near speech level; measure cut points on the source, as `verify.py` does |
| Subtitle `TAIL` bleeds onto a Title or End card | `build_srt` now clamps cue ends before card boundaries (`hard_stops`); check cut boundaries in `final.srt` before burning |
| `no flash frame` FAIL on static screen recordings | `signalstats` prints tiny deltas in scientific notation (`7.3e-05`), fixed in `verify.py`; 2-frame mouse-wheel scroll ticks on a completely static terminal can still spike `YAVG` - inspect consecutive frames before re-rendering |

Speech recognition tends to drop fillers ("um", "uh"), so filler removal from
the transcript alone is unreliable; look for short gaps and check them with
`timeline_view.py`.

## Requirements

ffmpeg, ImageMagick, Noto Sans, Node 22+ (for `npx hyperframes@0.8.168`, which
uses headless Chrome), `jq`, and for speech recognition git and
[Rust](https://rustup.rs) 1.85 or newer: `python3 scripts/tinyasr.py --setup en
pl` builds [TinyASR](https://github.com/dkaraush/tinyasr) (Apache-2.0) from a
pinned commit and fetches the models of the languages you name, about 30 to 40
MB each. The first transcription does the same when you skip this step. It runs
on the processor, offline once set up. The pin fixes which code is built and run
with your rights; it does not vouch for that code. Optional: `opentimelineio`
for the editor timeline.
