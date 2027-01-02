"""Local speech recognition with TinyASR: word timestamps, no cloud, no GPU.

usage: python3 tinyasr.py --setup [language ...]
       python3 tinyasr.py <language> <out.json> <media> [--terms "name, name"]

--setup builds the library (needs git and Rust's cargo) and fetches the models
of the given languages; it does nothing for what is already there. A language
without a model on disk is fetched on first use. Library and models come from
one pinned commit of https://github.com/dkaraush/tinyasr (Apache-2.0), so git
verifies both. They live in $XDG_DATA_HOME/video-edit/tinyasr/<commit>
(default ~/.local/share); delete that directory to uninstall.

The JSON has {"language", "engine", "segments": [{"start", "end", "text",
"words": [{"start", "end", "word"}]}]}, times in seconds. TinyASR gives no
confidence per word. --terms names words to expect (products, technical terms).
"""
import argparse
import contextlib
import ctypes
import fcntl
import gzip
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = "https://github.com/dkaraush/tinyasr"
COMMIT = "1aeee83863b9fd795a8b994965d379735dfdab67"
RATE = 16000
CHUNK = RATE * 4 * 30  # bytes: 30 seconds of mono 32-bit float
HELPERS = {"tinylid", "tinypar", "silero-vad"}
LIBRARY = "libtinyasr.dylib" if sys.platform == "darwin" else "libtinyasr.so"


def home():
    data = os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share"
    return Path(data) / "video-edit" / "tinyasr" / COMMIT


def run(args, **kw):
    return subprocess.run([str(a) for a in args], check=True, **kw)


@contextlib.contextmanager
def setup_lock(root):
    """One setup at a time: a second first run waits and then finds everything there."""
    try:
        root.mkdir(parents=True, exist_ok=True)
        lock = open(root / ".lock", "w")
    except OSError:  # read-only, as in a sandbox: what is installed still works
        lock = contextlib.nullcontext()
    with lock as f:
        if f:
            fcntl.flock(f, fcntl.LOCK_EX)
        yield


def checkout(root):
    """Source and model list at COMMIT; model files stay on the server until asked for."""
    repo = root / "repo"
    if (repo / "models.json").is_file():
        return repo
    tmp = Path(tempfile.mkdtemp(prefix="repo.", dir=root))
    try:
        run(["git", "init", "-q", tmp])
        run(["git", "-C", tmp, "remote", "add", "origin", REPO])
        run(["git", "-C", tmp, "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", COMMIT])
        run(["git", "-C", tmp, "checkout", "-q", COMMIT, "--", "src", "include", ".cargo", "Cargo.toml", "LICENSE",
             "models.json"])
        tmp.rename(repo)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return repo


def build(root):
    lib = root / LIBRARY
    if lib.is_file():
        return lib
    for tool, hint in (("git", "install git"), ("cargo", "install Rust: https://rustup.rs")):
        if not shutil.which(tool):
            sys.exit(f"missing {tool}: {hint}")
    repo = checkout(root)
    print("building TinyASR (once)", file=sys.stderr)
    # Offline: TinyASR has no crate dependencies, and a new COMMIT must not add one unseen.
    run(["cargo", "rustc", "-q", "--offline", "--release", "--lib", "--features", "c-api", "--crate-type", "cdylib",
         "--target-dir", repo / "target"], cwd=repo,
        env={k: v for k, v in os.environ.items() if k != "CARGO_BUILD_TARGET"})
    part = lib.with_suffix(".part")
    shutil.copy2(repo / "target" / "release" / LIBRARY, part)
    part.replace(lib)
    shutil.rmtree(repo / "target", ignore_errors=True)
    return lib


def pick(entries, language, version):
    """The models.json path for a language or helper, by upstream's version rule (INTEGRATION.md)."""
    want = language.lower()
    best = None
    for e in entries:
        codes = [c.lower() for c in e["languages"]]
        same = [c for c in codes if c == want or (c not in HELPERS and c.split("-")[0] == want)]
        rank = (e["version"], len(same))
        if same and e["version"] <= version and (best is None or rank > best[0]):
            best = (rank, "models/" + e["model"].rsplit("/", 1)[1])
    return best and best[1]


def model(root, language, version):
    repo = checkout(root)
    path = pick(json.loads((repo / "models.json").read_text()), language, version)
    if not path:
        sys.exit(f"TinyASR has no model for language {language}")
    out = root / path.removesuffix(".gz")
    if not out.is_file():
        print(f"fetching {path}", file=sys.stderr)
        packed = run(["git", "-C", repo, "cat-file", "blob", f"{COMMIT}:{path}"], stdout=subprocess.PIPE).stdout
        out.parent.mkdir(exist_ok=True)
        part = out.with_name(out.name + ".part")
        part.write_bytes(gzip.decompress(packed))
        part.replace(out)
    return out


def load(root):
    lib = ctypes.CDLL(str(build(root)))
    ptr, text, size = ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t
    for name, result, args in (
        ("tinyasr_version", ctypes.c_uint32, []),
        ("tinyasr_load_file", ptr, [text, text, text, size]),
        ("tinyasr_set_threads", None, [ptr, ctypes.c_uint32]),
        ("tinyasr_free", None, [ptr]),
        ("tinyasr_file_new", ptr, [ptr, text, ctypes.c_uint32, text, size]),
        ("tinyasr_file_set_context", None, [ptr, text, text, text, ctypes.c_float]),
        ("tinyasr_file_push", None, [ptr, text, size]),
        ("tinyasr_file_finish", None, [ptr]),
        ("tinyasr_file_next", text, [ptr]),
        ("tinyasr_file_free", None, [ptr]),
    ):
        f = getattr(lib, name)
        f.restype, f.argtypes = result, args
    return lib


def ready(*names):
    """The library and the model files of these languages, built and fetched when missing."""
    root = home()
    with setup_lock(root):
        lib = load(root)
        version = lib.tinyasr_version()
        return lib, [model(root, name, version) for name in names]


def segment(piece):
    """One recognized piece as a segment; a "join" word belongs to the word before it."""
    words = []
    for w in piece:
        if w.get("join") and words:
            words[-1]["word"] += w["text"].strip()
            words[-1]["end"] = w["end"]
        elif w["text"].strip():
            words.append({"start": w["start"], "end": w["end"], "word": " " + w["text"].strip()})
    if not words:
        return None
    return {"start": words[0]["start"], "end": words[-1]["end"], "text": "".join(w["word"] for w in words),
            "words": words}


def transcribe(language, media, terms=""):
    lib, (speech, voice) = ready(language, "silero-vad")
    err = ctypes.create_string_buffer(512)
    models = lib.tinyasr_load_file(os.fsencode(speech), os.fsencode(voice), err, len(err))
    if not models:
        sys.exit(f"TinyASR could not load its model: {err.value.decode()}")
    lib.tinyasr_set_threads(models, min(4, os.cpu_count() or 1))
    f = lib.tinyasr_file_new(models, language.encode(), 0, err, len(err))
    if not f:
        sys.exit(f"TinyASR: {err.value.decode()}")
    if terms:
        lib.tinyasr_file_set_context(f, terms.encode(), None, None, 0)
    segments = []

    def drain():
        while (piece := lib.tinyasr_file_next(f)) is not None:
            segments.append(segment(json.loads(piece)))

    # The first audio track, which is the one render.py uses.
    audio = subprocess.Popen(["ffmpeg", "-nostdin", "-v", "error", "-i", str(media), "-map", "0:a:0",
                              "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"], stdout=subprocess.PIPE)
    while chunk := audio.stdout.read(CHUNK):
        lib.tinyasr_file_push(f, chunk, len(chunk) // 4)
        drain()
    if audio.wait():
        sys.exit(f"ffmpeg could not read the audio of {media}")
    lib.tinyasr_file_finish(f)
    drain()
    lib.tinyasr_file_free(f)
    lib.tinyasr_free(models)
    return {"language": language, "engine": f"tinyasr {COMMIT[:12]}", "segments": [s for s in segments if s]}


def main():
    ap = argparse.ArgumentParser(usage=__doc__.split("\n\n")[1])
    ap.add_argument("--setup", action="store_true")
    ap.add_argument("--terms", default="")
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()
    if a.setup:
        ready("silero-vad", *a.args)
        print(f"TinyASR ready: {home()}")
        return
    if len(a.args) != 3:
        ap.error("expected <language> <out.json> <media>")
    language, out, media = a.args
    result = transcribe(language, media, a.terms)
    if not result["segments"]:
        print(f"no speech found in {media}: empty transcript", file=sys.stderr)
    part = Path(out + ".part")
    part.write_text(json.dumps(result, ensure_ascii=False, indent=1))
    part.replace(out)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as e:
        sys.exit(f"failed: {' '.join(e.cmd)}")
    except OSError as e:
        sys.exit(f"failed: {e}")
