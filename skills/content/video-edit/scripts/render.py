"""Render an edit decision list (edl.json) into finished files.

usage: python3 render.py <project>/edl.json [--preview | --subs-only | --otio-only | --prune-work] [--clean-work]

--preview    writes only work/preview.png: the first and last frame of every planned
             segment through the real layout, in seconds, to check before rendering.
--subs-only  rebuilds final.srt and re-burns final_subs.mp4 from work/program_raw.mkv
             and work/render.json after editing corrections, without re-rendering final.mp4.
--otio-only  rewrites only final.otio from work/render.json.
--clean-work removes intermediate work/ files (seg_*.mkv, concat.txt, program_raw.mkv)
             after a full render completes, keeping render.json, bleep.wav and review sheets.
--prune-work removes those same intermediate work/ files without rendering (useful after
             a --subs-only pass is done).

Writes next to the EDL:
  final.mp4        clean cut, loudness -14 LUFS, for YouTube with final.srt
  final_subs.mp4   the same with subtitles burned in (box style)
  final.srt        subtitles on the output timeline, bleeped words masked
  final.otio       editable timeline for Kdenlive or Resolve (only when this
                   Python or another python3 on PATH has opentimelineio)
  work/render.json offsets, cut points and bleep windows, read by verify.py

EDL fields (times in seconds, source time unless noted):
  name, language (Whisper code such as en or pl), fps, width, height
  brand:     optional path to a brand profile (see brand.example.json)
  sources:   {"key": "/absolute/path.mp4" | {"file": "/abs/path.mp4", "transcript": "key_or_stem"}, ...}
  segments:  [{"source": key, "start": s, "end": e, "quote": "...", "reason": "..."}
              | {"card": "title" | "endcard", "duration": d, "vars": {...}}]
  bleeps:    [{"source": key, "start": s, "end": e, "mask": "K***a"}]
  corrections: [{"source": key, "start": s, "end": e, "text": "ctid"}]  words in the
             window become one word with this text (names Whisper got wrong);
             "text": "" drops them from the subtitles only (stutters, fillers)
  jumpcut:   {"min_pause": 0.3, "keep": 0.1, "punch": 1.12}  split media segments at
             pauses of min_pause or more, keeping keep seconds each side; punch zooms
             every other piece (panels marked "punch") to hide the jump
  subtitles: true | false   (default true)

Vertical shorts ("format": "short", 1080x1920 by default, no cards):
  short:     {"title": "...", "subtitle": "...", "highlight": ["distinct", ...],
              "caption_y": 1500, "caption_size": 92, "header_y": 140}
  views:     {"name": [panel, ...]}, panels as documented in shorts.py
  segments:  media segments name their "view" (default: the first view) and may
             override "title" / "subtitle" / "caption_y"

The brand profile is read from the EDL "brand" path, else $VIDEO_EDIT_BRAND,
else ~/.config/video-edit/brand.json, else neutral defaults.

Each media segment is extracted on its own with 30 ms audio fades, normalised
to fps, size and 48 kHz stereo, encoded fast at near-lossless quality, then
joined without re-encoding. Loudness is set in two
passes on the joined program. Subtitles are burned last.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True  # keep the installed skill directory clean
sys.path.insert(0, str(Path(__file__).resolve().parent))
import shorts  # noqa: E402
import subtitles  # noqa: E402
from words import load_words  # noqa: E402

SKILL = Path(__file__).resolve().parent.parent
HYPERFRAMES = "hyperframes@0.8.168"
FADE = 0.03            # audio fade at every segment boundary, seconds
BLEEP_PAD = 0.04       # widen each bleep window a little, seconds
BLEEP_HZ = 1000
BLEEP_DB = -20         # RMS of the tone in the finished video, where speech is at -14 LUFS
OTIO_CHILD = "VIDEO_EDIT_OTIO_CHILD"  # set for the Python that is asked to write final.otio
# Segments are temporary and encoded again, so spend bits on them, not CPU time.
SEGMENT_ENC = ["-c:v", "libx264", "-crf", "8", "-preset", "superfast", "-c:a", "pcm_s16le"]
FINAL_ENC = ["-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart"]
TARGET_LUFS = -14
LOUDNESS = f"I={TARGET_LUFS}:TP=-1.5:LRA=11"
DEFAULT_BRAND = {
    "accent": "#2563eb", "text": "#334155", "background": "#ffffff", "font": "Inter",
    "logo": None, "mark": None, "header_html": "", "url": "", "languages": None,
}
SUB_STYLE = ("FontName=Noto Sans,Bold=1,FontSize=15,PrimaryColour=&H00FFFFFF,"
             "BackColour=&H66000000,OutlineColour=&H66000000,BorderStyle=3,"
             "Outline=0.8,Shadow=0,MarginV=20")


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        sys.exit(f"command failed: {' '.join(map(str, cmd))}\n{r.stderr[-2000:]}")
    return r


def probe(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type:format=duration",
               "-of", "json", str(path)]).stdout
    data = json.loads(out)
    return float(data["format"]["duration"]), any(s["codec_type"] == "audio" for s in data["streams"])


def load_brand(edl, edl_dir):
    candidates = [edl_dir / edl["brand"]] if edl.get("brand") else []
    if os.environ.get("VIDEO_EDIT_BRAND"):
        candidates.append(Path(os.environ["VIDEO_EDIT_BRAND"]).expanduser())
    candidates.append(Path.home() / ".config/video-edit/brand.json")
    for c in candidates:
        if c.is_file():
            brand = dict(DEFAULT_BRAND, **json.loads(c.read_text()))
            for k in ("logo", "mark"):
                if brand.get(k):
                    brand[k] = str((c.parent / Path(brand[k]).expanduser()).resolve())
            brand["_path"] = str(c)
            return brand
    return dict(DEFAULT_BRAND, _path="defaults")


COLOR = re.compile(r"^#[0-9a-fA-F]{3,8}$")


def fill_template(html, brand, duration):
    for key in ("accent", "text", "background"):
        if not COLOR.match(str(brand[key])):
            sys.exit(f"brand {key} must be a hex colour, got {brand[key]!r}")
    font = re.sub(r"[^A-Za-z0-9 ]", "", brand["font"]) or "Inter"
    has_logo = bool(brand.get("logo")) and Path(brand["logo"]).is_file()
    if not has_logo:  # drop the element so the renderer does not wait for a missing asset
        html = re.sub(r"\s*<img id=\"logo\"[^>]*/>", "", html)
    values = {
        "__FONT_URL__": "https://fonts.googleapis.com/css2?family="
                        f"{font.replace(' ', '+')}:wght@400;700;900&display=block",
        "__FONT__": font, "__ACCENT__": brand["accent"], "__TEXT__": brand["text"],
        "__BACKGROUND__": brand["background"], "__LOGO_DISPLAY__": "block",
        "__URL_TOP__": "650" if has_logo else "480", "__DURATION__": str(duration),
        # JSON keeps the brand's markup a valid JS string; it is the brand owner's own HTML.
        '"__HEADER_HTML__"': json.dumps(brand.get("header_html") or ""),
    }
    for k, v in values.items():
        html = html.replace(k, v)
    return html, has_logo


def render_card(seg, fps, work, brand):
    template = SKILL / "templates" / seg["card"]
    if not template.is_dir():
        sys.exit(f"unknown card template: {seg['card']}")
    variables = dict(seg.get("vars", {}))
    if seg["card"] == "endcard":
        variables.setdefault("url", brand.get("url") or "")
    brand_key = {k: v for k, v in brand.items() if k != "_path"}
    key = hashlib.sha1(json.dumps([seg["card"], variables, fps, seg["duration"], brand_key],
                                  sort_keys=True).encode()).hexdigest()[:10]
    out = work / f"card_{seg['card']}_{key}.mp4"
    if out.exists():
        return out
    proj = work / f"card_{seg['card']}_{key}"
    shutil.rmtree(proj, ignore_errors=True)
    shutil.copytree(template, proj)
    html, has_logo = fill_template((proj / "index.html").read_text(), brand, seg["duration"])
    (proj / "index.html").write_text(html)
    if has_logo:
        (proj / "assets").mkdir(exist_ok=True)
        shutil.copy(brand["logo"], proj / "assets" / "logo.png")
    run(["npx", "-y", HYPERFRAMES, "render", str(proj), "--fps", str(fps), "--quality", "delivery",
         "--variables", json.dumps(variables), "-o", str(out), "--quiet"],
        env={**os.environ, "HYPERFRAMES_SKIP_SKILLS": "1"})
    return out


def video_chain(fps, w, h):
    return (f"fps={fps},scale={w}:{h}:force_original_aspect_ratio=decrease,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p")


def extract(src, start, dur, has_audio, bleeps, fps, w, h, out, fade=True, layout=None):
    """One normalised segment; bleeps are (start, end) relative to the segment and only muted
    here: add_bleeps puts the tone in after the loudness pass.
    layout: (extra inputs, graph from [0:v] to [v]) from shorts.view_graph, else scale and pad."""
    inputs = ["-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src)]
    if layout:
        inputs += layout[0]
    if has_audio:
        mute = "".join(f",volume=0:enable='between(t,{a:.3f},{b:.3f})'" for a, b in bleeps)
        fades = f",afade=t=in:d={FADE},afade=t=out:st={max(dur - FADE, 0):.3f}:d={FADE}" if fade else ""
        audio = f"[0:a]aresample=48000,aformat=channel_layouts=stereo{mute}{fades}[a]"
    else:
        audio = f"anullsrc=r=48000:cl=stereo,atrim=0:{dur:.3f}[a]"
    video = layout[1] if layout else f"[0:v]{video_chain(fps, w, h)}[v]"
    graph = f"{video};{audio}"
    run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", graph, "-map", "[v]", "-map", "[a]",
         *SEGMENT_ENC, "-t", f"{dur:.3f}", str(out)])


def words_for(transcripts_dir, src_path, corrections=()):
    """(start, end, text) per word, timings trimmed by measured pauses, corrections applied."""
    f = transcripts_dir / f"{Path(src_path).stem}.json"
    if not f.exists():
        return []
    out = [(w["start"], w["end"], w["word"].strip()) for w in load_words(f)]
    for c in corrections:
        hit = [w for w in out if c["start"] <= (w[0] + w[1]) / 2 <= c["end"]]
        if hit:
            out = [w for w in out if w not in hit]
            if c["text"]:  # empty text drops the words from the subtitles (stutters, fillers)
                out.append((hit[0][0], hit[-1][1], c["text"]))
    return sorted(out)


def resolve_sources(edl):
    """Return (video_paths, transcript_paths) keyed by EDL source key.
    A source value may be a path string or {"file": path, "transcript": source_key_or_stem}
    so synced multi-track recordings (for example OBS cam/screen tracks) share one transcript."""
    raw = edl["sources"]
    sources = {k: Path(v["file"] if isinstance(v, dict) else v) for k, v in raw.items()}
    transcript_src = {}
    for k, v in raw.items():
        if isinstance(v, dict) and v.get("transcript"):
            t = v["transcript"]
            transcript_src[k] = sources[t] if t in sources else Path(t)
        else:
            transcript_src[k] = sources[k]
    return sources, transcript_src


def jumpcut(segments, transcript_src, transcripts, cfg):
    """Split media segments at pauses of cfg min_pause or more, keeping cfg keep each side."""
    min_pause, keep = cfg.get("min_pause", 0.3), cfg.get("keep", 0.1)
    if keep * 2 >= min_pause:
        sys.exit("jumpcut keep must be under half of min_pause, or the pieces overlap and repeat audio")
    out = []
    for seg in segments:
        if "card" in seg:
            out.append(seg)
            continue
        # Uncorrected words: a subtitle-only drop must not turn into a cut in the audio.
        ws = [w for w in words_for(transcripts, transcript_src[seg["source"]]) if seg["start"] <= w[0] < seg["end"]]
        a = seg["start"]
        for w1, w2 in zip(ws, ws[1:]):
            if w2[0] - w1[1] >= min_pause:
                out.append(dict(seg, start=a, end=w1[1] + keep))
                a = w2[0] - keep
        out.append(dict(seg, start=a))
    return out


def short_layout(seg, edl, brand, cfg, fps, w, h, dur, work, zoom=1.0):
    views = edl.get("views") or {"full": [{"crop": [0, 0, 1280, 720], "at": [0, 656], "width": w}]}
    view = views[seg.get("view") or next(iter(views))]
    png = shorts.chrome(brand, seg.get("title", cfg.get("title", "")),
                        seg.get("subtitle", cfg.get("subtitle", "")), w, h, work, cfg.get("header_y", 140))
    return shorts.view_graph(view, brand, png, fps, dur, work, zoom)


def preview(segments, edl, brand, sources, cfg, short, fps, w, h, work):
    """work/preview.png: the first and last frame of every planned segment through the real
    layout, before jump cuts, with no audio, captions or encode. Seconds instead of a render,
    so crops, scrolled screens and stale panels are caught while the plan is still cheap."""
    tile_w = 270 if short else 480
    tmp = work / "preview"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir()
    args = []
    for i, seg in enumerate(segments):
        if "card" in seg:
            f = tmp / f"{i:03}_card.png"
            run(["magick", "-size", f"{w}x{h}", "xc:#333", "-fill", "white", "-pointsize", str(w // 12),
                 "-gravity", "center", "-annotate", "+0+0", f"{seg['card']} card\n{seg['duration']}s",
                 "-resize", f"{tile_w}x", str(f)])
            args += ["-label", f"#{i} {seg['card']} card", str(f)] * 2  # two tiles keep segments paired
            continue
        src = sources[seg["source"]]
        # The layout's first output frame can be the bare canvas (the panels' first frame is
        # not there yet), so grab three frames and keep the last; seek those two back at the end.
        times = (round(seg["start"] * fps) / fps, round(seg["end"] * fps) / fps - 3.5 / fps)
        for k, t in enumerate(times):
            f = tmp / f"{i:03}_{k}.png"
            band = ""
            if short:  # mark where the captions sit
                y = seg.get("caption_y", cfg.get("caption_y", 1500))
                size = cfg.get("caption_size", 92)
                band = f";[v]drawbox=x=0:y={y - size}:w=iw:h={2 * size}:color=yellow@0.25:t=fill[v]"
                inputs, graph = short_layout(seg, edl, brand, cfg, fps, w, h, 1.0, work)
            else:
                inputs, graph = [], f"[0:v]{video_chain(fps, w, h)}[v]"
            run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", str(src), *inputs,
                 "-filter_complex", graph + band + f";[v]scale={tile_w}:-2[out]", "-map", "[out]",
                 "-frames:v", "3", "-update", "1", str(f)])
            view = f" {seg.get('view') or ''}" if short else ""
            shown = t + 2 / fps
            args += ["-label", f"#{i} {seg['source']}@{shown:.1f}s{view} {'start' if k == 0 else 'end'}", str(f)]
    out = work / "preview.png"
    run(["magick", "montage", *args, "-tile", f"{8 if short else 4}x", "-geometry", "+4+4",
         "-background", "#222", "-fill", "white", "-pointsize", "14", str(out)])
    shutil.rmtree(tmp, ignore_errors=True)
    print(f"LOOK  preview: {out} (first and last frame of {len(segments)} planned segments)")


def filter_path(p):
    return str(p).replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")


def mask_word(text, mask):
    core = text.strip(",.?!;:")
    return text.replace(core, mask) if core else text


def collect_words(timeline, transcripts, transcript_src, corrections, bleeps):
    """Build output-timeline (start, end, text) tuples from rendered media timeline entries."""
    words_out = []
    for t in timeline:
        if t["kind"] != "media":
            continue
        start, end, cursor = t["in"], t["out"], t["out_start"]
        key = t["source"]
        t_path = transcript_src.get(key, Path(t["file"]))
        for ws, we, text in words_for(transcripts, t_path, corrections.get(key, [])):
            if start - 0.05 <= ws < end - 0.02:  # a word belongs where it starts
                we = min(we, end)
                for b in bleeps:
                    if b["source"] == key and ws < b["end"] and we > b["start"] and b.get("mask"):
                        text = mask_word(text, b["mask"])
                words_out.append((cursor + max(ws - start, 0), cursor + we - start, text))
    return words_out


def measure_loudnorm(program):
    meas = run(["ffmpeg", "-hide_banner", "-i", str(program), "-vn", "-af",
                f"loudnorm={LOUDNESS}:print_format=json", "-f", "null", "-"]).stderr
    m = json.loads(meas[meas.rindex("{"):meas.rindex("}") + 1])
    norm = (f"loudnorm={LOUDNESS}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:"
            f"measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}:"
            f"offset={m['target_offset']}:linear=true,aresample=48000")
    return m, norm


def tone(db):
    """ffmpeg expression for the bleep tone at this RMS level."""
    return f"{10 ** (db / 20) * 2 ** 0.5:.6f}*sin(2*PI*{BLEEP_HZ}*t)"


def add_bleeps(norm, windows):
    """The loudness filter, then the tone in each muted window. Mixed in before the loudness pass,
    the tone would be raised or lowered with the speech: too quiet in an already loud recording."""
    wave = tone(BLEEP_DB)
    if windows:  # loudnorm can send its last 3 s as one frame, and enable is checked once per frame
        norm += ",asetnsamples=n=1024:p=0"
    for a, b in windows:
        # enable works per audio frame, so it opens early and the expression sets the exact edges
        norm += (f",aeval=exprs='if(between(t,{a:.3f},{b:.3f}),{wave},val(ch))':c=same:"
                 f"enable='between(t,{a - 0.1:.3f},{b:.3f})'")
    return norm


def write_and_burn_subs(d, edl, brand, cfg, short, w, h, program, norm, enc, timeline, words_out, caption_y):
    hard_stops = [t["out_start"] for t in timeline if t["kind"] == "card"]
    srt = d / "final.srt"
    srt.write_text(subtitles.build_srt(words_out, hard_stops))
    if edl.get("subtitles", True) and words_out:
        if short:
            ass = d / "final.ass"
            y_at = lambda t: next(y for s, y in reversed(caption_y) if s <= t + 1e-6)  # noqa: E731
            cuts = [t["out_start"] for t in timeline[1:]]
            ass.write_text(shorts.build_ass(words_out, brand, cfg, w, h, y_at, cuts))
            vf = f"subtitles={filter_path(ass)}:fontsdir={filter_path(shorts.FONT_CACHE)}"
        else:
            vf = f"subtitles={filter_path(srt)}:force_style='{SUB_STYLE}'"
        run(["ffmpeg", "-v", "error", "-y", "-i", str(program), "-vf", vf, "-af", norm, *enc,
             str(d / "final_subs.mp4")])


def clean_work(work):
    """Remove large near-lossless render intermediates while keeping render.json, bleep.wav and sheets."""
    removed = 0
    if work.is_symlink() or not work.is_dir():
        return 0
    targets = list(work.glob("seg_*.mkv")) + [work / "concat.txt", work / "program_raw.mkv"]
    for path in targets:
        if path.is_file() or path.is_symlink():
            path.unlink()
            removed += 1
    return removed


def main():
    positional = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(positional) != 1:
        sys.exit("usage: python3 render.py <project>/edl.json [--preview | --subs-only | --otio-only | --prune-work] [--clean-work]")
    edl_path = Path(positional[0]).resolve()
    if not edl_path.is_file():
        sys.exit(f"EDL file not found: {edl_path}")
    d = edl_path.parent
    work = d / "work"
    if "--prune-work" in sys.argv:
        n = clean_work(work)
        print(f"pruned {n} intermediate file(s) from {work}")
        return
    edl = json.loads(edl_path.read_text())
    if "--otio-only" in sys.argv:
        r_path = work / "render.json"
        if not r_path.is_file():
            sys.exit(f"missing {r_path}; run a full render first")
        summary = json.loads(r_path.read_text())
        if os.environ.get(OTIO_CHILD):  # started by write_otio_anywhere: never search again
            write_otio(d, edl, summary)
        elif not write_otio_anywhere(edl_path, d, edl, summary):
            sys.exit(1)
        return
    brand = load_brand(edl, d)
    lang = edl.get("language")
    if not lang or (brand.get("languages") and lang not in brand["languages"]):
        sys.exit(f"language {lang!r} not allowed; brand allows {brand.get('languages') or 'any, but set one'}")
    print(f"brand: {brand['_path']}")
    work.mkdir(exist_ok=True)
    short = edl.get("format") == "short"
    fps = edl.get("fps", 25)
    w, h = edl.get("width", 1080 if short else 1920), edl.get("height", 1920 if short else 1080)
    sources, transcript_src = resolve_sources(edl)
    transcripts = d / edl.get("transcripts", "transcripts")
    corrections = {}
    for c in edl.get("corrections", []):
        corrections.setdefault(c["source"], []).append(c)
    segments = edl["segments"]
    if short and any("card" in s for s in segments):
        sys.exit("cards are 16:9 templates; leave them out of a short (open cold on the hook)")
    cfg = edl.get("short", {})
    if "--preview" in sys.argv:
        preview(segments, edl, brand, sources, cfg, short, fps, w, h, work)
        return
    enc = FINAL_ENC
    if "--subs-only" in sys.argv:
        r_path, program = work / "render.json", work / "program_raw.mkv"
        if not r_path.is_file():
            sys.exit(f"missing {r_path}; run a full render first")
        summary = json.loads(r_path.read_text())
        timeline = summary["timeline"]
        caption_y = summary.get("caption_y") or [(0.0, cfg.get("caption_y", 1500))]
        words_out = collect_words(timeline, transcripts, transcript_src, corrections, edl.get("bleeps", []))
        hard_stops = [t["out_start"] for t in timeline if t["kind"] == "card"]
        (d / "final.srt").write_text(subtitles.build_srt(words_out, hard_stops))
        summary["cue_midpoints"] = subtitles.cue_midpoints(words_out)
        r_path.write_text(json.dumps(summary, indent=2))
        if edl.get("subtitles", True) and words_out:
            if not program.is_file():
                sys.exit(f"updated final.srt, but {program} is missing; run a full render to re-burn final_subs.mp4")
            _, norm = measure_loudnorm(program)
            if "bleep_db" in summary:  # older renders have the tone in program_raw.mkv already
                norm = add_bleeps(norm, summary["bleeps_out"])
            write_and_burn_subs(d, edl, brand, cfg, short, w, h, program, norm, enc, timeline, words_out, caption_y)
        if "--clean-work" in sys.argv:
            n = clean_work(work)
            print(f"cleaned {n} intermediate file(s) from {work}")
        print(f"updated subtitles: {d / 'final.srt'}")
        return
    if edl.get("jumpcut"):
        segments = jumpcut(segments, transcript_src, transcripts, edl["jumpcut"])
    caption_y = []  # (output start, y) per segment, for the short captions

    parts, timeline, cursor = [], [], 0.0
    for i, seg in enumerate(segments):
        part = work / f"seg_{i:03}.mkv"
        if "card" in seg:
            card = render_card(seg, fps, work, brand)
            extract(card, 0, seg["duration"], False, [], fps, w, h, part, fade=False)
            timeline.append({"kind": "card", "card": seg["card"], "file": str(card),
                             "out_start": cursor, "duration": seg["duration"]})
            cursor += seg["duration"]
            parts.append(part)
            continue
        src = sources[seg["source"]]
        dur_src, has_audio = probe(src)
        # Whole frames only, or every joined part adds up to a frame of drift.
        start = round(seg["start"] * fps) / fps
        end = min(round(seg["end"] * fps) / fps, int(dur_src * fps) / fps)
        dur = end - start
        local = []
        for b in edl.get("bleeps", []):
            if b["source"] == seg["source"] and b["end"] > start and b["start"] < end:
                a = max(b["start"] - BLEEP_PAD, start) - start
                z = min(b["end"] + BLEEP_PAD, end) - start
                local.append((a, z))
        layout = None
        if short:
            zoom = edl.get("jumpcut", {}).get("punch", 1.0) if i % 2 else 1.0
            layout = short_layout(seg, edl, brand, cfg, fps, w, h, dur, work, zoom)
            caption_y.append((cursor, seg.get("caption_y", cfg.get("caption_y", 1500))))
        extract(src, start, dur, has_audio, local, fps, w, h, part, layout=layout)
        timeline.append({"kind": "media", "source": seg["source"], "file": str(src), "in": start,
                         "out": end, "out_start": cursor, "duration": dur, "quote": seg.get("quote", ""),
                         "bleeps_out": [(cursor + a, cursor + z) for a, z in local]})
        cursor += dur
        parts.append(part)

    # Join without re-encoding: every part shares codec, fps, size and audio format.
    concat = work / "concat.txt"
    concat.write_text("".join(f"file '{p}'\n" for p in parts))
    program = work / "program_raw.mkv"
    run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(concat), "-c", "copy",
         str(program)])

    # Two-pass loudness on the joined program.
    m, norm = measure_loudnorm(program)
    bleeps_out = [b for t in timeline for b in t.get("bleeps_out", [])]
    norm = add_bleeps(norm, bleeps_out)
    run(["ffmpeg", "-v", "error", "-y", "-i", str(program), "-af", norm, *enc, str(d / "final.mp4")])

    words_out = collect_words(timeline, transcripts, transcript_src, corrections, edl.get("bleeps", []))
    write_and_burn_subs(d, edl, brand, cfg, short, w, h, program, norm, enc, timeline, words_out, caption_y)

    # The editor timeline uses the recordings at their own level, so its tone is set against that.
    raw_db = min(BLEEP_DB + float(m["input_i"]) - TARGET_LUFS, -3)
    bleep_wav = work / "bleep.wav"
    run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"aevalsrc='{tone(raw_db)}|{tone(raw_db)}':s=48000:d=2",
         str(bleep_wav)])
    summary = {"duration": cursor, "fps": fps, "timeline": timeline,
               "cuts": [t["out_start"] for t in timeline[1:]],
               "bleeps_out": bleeps_out, "bleep_db": BLEEP_DB,
               "cue_midpoints": subtitles.cue_midpoints(words_out), "caption_y": caption_y,
               "bleep_wav": str(bleep_wav), "loudness_in": m["input_i"]}
    (work / "render.json").write_text(json.dumps(summary, indent=2))
    write_otio_anywhere(edl_path, d, edl, summary)
    if "--clean-work" in sys.argv:
        n = clean_work(work)
        print(f"cleaned {n} intermediate file(s) from {work}")
    print(f"rendered {cursor:.2f}s: {d / 'final.mp4'}")


def has_otio():
    try:
        import opentimelineio  # noqa: F401
    except ImportError:
        return False
    return True


def write_otio_anywhere(edl_path, d, edl, summary):
    """Write final.otio with this Python or another python3 on PATH, and say whether it worked.
    A version manager's Python often comes first and hides the system one that the
    distribution installs opentimelineio for."""
    if has_otio():
        write_otio(d, edl, summary)
        return True
    for folder in os.get_exec_path():
        python = Path(folder) / "python3"
        if not (python.is_file() and os.access(python, os.X_OK)):
            continue
        if subprocess.run([str(python), "-c", "import opentimelineio"], capture_output=True).returncode != 0:
            continue
        res = subprocess.run([str(python), str(Path(__file__).resolve()), str(edl_path), "--otio-only"],
                             env={**os.environ, OTIO_CHILD: "1"}, capture_output=True, text=True)
        if res.returncode == 0:
            return True
        print(f"{python} could not write final.otio: {res.stderr.strip()[-300:]}")
    print("skipped final.otio: no python3 on PATH with a working opentimelineio (install it for one of them)")
    return False


def write_otio(d, edl, summary):
    try:
        import opentimelineio as otio
    except ImportError:
        sys.exit("opentimelineio is not installed for this Python")
    fps = summary["fps"]
    rt = lambda s: otio.opentime.RationalTime(round(s * fps), fps)  # noqa: E731
    rng = lambda a, n: otio.opentime.TimeRange(rt(a), rt(n))  # noqa: E731

    def clip(name, path, start, dur):
        full, _ = probe(path)
        ref = otio.schema.ExternalReference(target_url=Path(path).resolve().as_uri(),
                                            available_range=rng(0, full))
        return otio.schema.Clip(name=name, media_reference=ref, source_range=rng(start, dur))

    tl = otio.schema.Timeline(name=edl.get("name", "edit"), global_start_time=rt(0))
    v = otio.schema.Track(name="V1", kind=otio.schema.TrackKind.Video)
    a = otio.schema.Track(name="A1 dialogue", kind=otio.schema.TrackKind.Audio)
    b = otio.schema.Track(name="A2 bleep", kind=otio.schema.TrackKind.Audio)
    bleep_cursor = 0.0
    for t in summary["timeline"]:
        if t["kind"] == "card":
            v.append(clip(t["card"], t["file"], 0, t["duration"]))
            a.append(otio.schema.Gap(source_range=rng(0, t["duration"])))
            continue
        v.append(clip(t["source"], t["file"], t["in"], t["duration"]))
        pos = t["out_start"]
        for x, y in t["bleeps_out"]:  # dialogue split around each bleep, tone on its own track
            a.append(clip(t["source"], t["file"], t["in"] + pos - t["out_start"], x - pos))
            a.append(otio.schema.Gap(source_range=rng(0, y - x)))
            b.append(otio.schema.Gap(source_range=rng(0, x - bleep_cursor)))
            b.append(clip("bleep", summary["bleep_wav"], 0, y - x))
            bleep_cursor, pos = y, y
        end = t["out_start"] + t["duration"]
        a.append(clip(t["source"], t["file"], t["in"] + pos - t["out_start"], end - pos))
    for track in (v, a, b):
        tl.tracks.append(track)
    otio.adapters.write_to_file(tl, str(d / "final.otio"))


if __name__ == "__main__":
    main()
