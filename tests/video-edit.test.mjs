import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const renderPy = join(repository, 'skills/content/video-edit/scripts/render.py');

function installFfmpegStubs(binDir) {
  mkdirSync(binDir, { recursive: true });
  const ffprobe = join(binDir, 'ffprobe');
  writeFileSync(ffprobe, [
    '#!/usr/bin/env bash',
    'printf \'%s\\n\' \'{"format":{"duration":"10.0"},"streams":[{"codec_type":"audio"}]}\'',
  ].join('\n') + '\n');
  chmodSync(ffprobe, 0o755);

  const ffmpeg = join(binDir, 'ffmpeg');
  writeFileSync(ffmpeg, [
    '#!/usr/bin/env bash',
    'for arg in "$@"; do',
    '  if [[ "$arg" == *print_format=json* ]]; then',
    '    printf \'%s\\n\' \'{"input_i":"-16.0","input_tp":"-2.0","input_lra":"7.0","input_thresh":"-26.0","target_offset":"0.5"}\' >&2',
    '    exit 0',
    '  fi',
    'done',
    'out="${@: -1}"',
    'if [[ "$out" != "-" ]]; then',
    '  : >"$out"',
    'fi',
  ].join('\n') + '\n');
  chmodSync(ffmpeg, 0o755);
}

test('video-edit render.py --prune-work deletes intermediates, keeps artifacts, and refuses symlinks or bad args', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const edlPath = join(dir, 'edl.json');
  const workDir = join(dir, 'work');
  mkdirSync(workDir);
  writeFileSync(edlPath, '{}');

  const removedFiles = ['seg_000.mkv', 'seg_001.mkv', 'concat.txt', 'program_raw.mkv'];
  const keptFiles = ['render.json', 'bleep.wav', 'preview.png', 'review.png', 'card_title_abc.mp4'];
  for (const name of [...removedFiles, ...keptFiles]) {
    writeFileSync(join(workDir, name), 'dummy');
  }

  // Flag order should not matter when positional EDL path is present.
  const res = spawnSync('python3', [renderPy, '--prune-work', edlPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pruned 4 intermediate file/);

  for (const name of removedFiles) {
    assert.equal(existsSync(join(workDir, name)), false, `${name} should be removed`);
  }
  for (const name of keptFiles) {
    assert.equal(existsSync(join(workDir, name)), true, `${name} should be kept`);
  }

  // Running again on already-clean work/ is a safe no-op.
  const second = spawnSync('python3', [renderPy, edlPath, '--prune-work'], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /pruned 0 intermediate file/);

  // Symlinked work/ directory is never traversed.
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  const victim = join(outside, 'program_raw.mkv');
  writeFileSync(victim, 'keep');
  const proj2 = join(dir, 'proj2');
  mkdirSync(proj2);
  writeFileSync(join(proj2, 'edl.json'), '{}');
  symlinkSync(outside, join(proj2, 'work'));
  const symRes = spawnSync('python3', [renderPy, join(proj2, 'edl.json'), '--prune-work'], { encoding: 'utf8' });
  assert.equal(symRes.status, 0, symRes.stderr);
  assert.equal(existsSync(victim), true);

  // Missing or directory EDL path is refused.
  const badArg = spawnSync('python3', [renderPy, '--prune-work', dir], { encoding: 'utf8' });
  assert.notEqual(badArg.status, 0);
});

test('video-edit render.py --clean-work cleans intermediates after full render and --subs-only', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-clean-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binDir = join(dir, 'bin');
  installFfmpegStubs(binDir);
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };

  const proj = join(dir, 'project');
  mkdirSync(proj);
  const src = join(proj, 'take1.mp4');
  writeFileSync(src, 'fake-mp4');
  const edlPath = join(proj, 'edl.json');
  writeFileSync(edlPath, JSON.stringify({
    name: 'demo',
    language: 'en',
    fps: 25,
    subtitles: false,
    sources: { a: src },
    segments: [{ source: 'a', start: 0.0, end: 2.0 }],
  }));

  const full = spawnSync('python3', [renderPy, edlPath, '--clean-work'], { env, encoding: 'utf8' });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /cleaned 3 intermediate file/);
  assert.equal(existsSync(join(proj, 'final.mp4')), true);
  assert.equal(existsSync(join(proj, 'work/render.json')), true);
  assert.equal(existsSync(join(proj, 'work/bleep.wav')), true);
  assert.equal(existsSync(join(proj, 'work/seg_000.mkv')), false);
  assert.equal(existsSync(join(proj, 'work/concat.txt')), false);
  assert.equal(existsSync(join(proj, 'work/program_raw.mkv')), false);

  // --subs-only --clean-work also cleans intermediates after rebuilding subtitles.
  writeFileSync(join(proj, 'work/program_raw.mkv'), 'dummy');
  writeFileSync(join(proj, 'work/seg_000.mkv'), 'dummy');
  const subs = spawnSync('python3', [renderPy, edlPath, '--subs-only', '--clean-work'], { env, encoding: 'utf8' });
  assert.equal(subs.status, 0, subs.stderr);
  assert.match(subs.stdout, /cleaned 2 intermediate file/);
  assert.equal(existsSync(join(proj, 'work/program_raw.mkv')), false);
  assert.equal(existsSync(join(proj, 'work/seg_000.mkv')), false);
  assert.equal(existsSync(join(proj, 'work/render.json')), true);
});

test('video-edit render.py writes final.otio with another python3 on PATH when its own lacks opentimelineio', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-otio-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binDir = join(dir, 'bin');
  installFfmpegStubs(binDir);
  // Hides opentimelineio from the Python that runs the render, whatever is installed.
  const blocked = join(dir, 'blocked');
  mkdirSync(blocked);
  writeFileSync(join(blocked, 'opentimelineio.py'), 'raise ImportError("hidden by the test")\n');
  const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();

  const proj = join(dir, 'project');
  mkdirSync(proj);
  const src = join(proj, 'take1.mp4');
  writeFileSync(src, 'fake-mp4');
  const edlPath = join(proj, 'edl.json');
  writeFileSync(edlPath, JSON.stringify({
    name: 'demo', language: 'en', fps: 25, subtitles: false,
    sources: { a: src }, segments: [{ source: 'a', start: 0.0, end: 2.0 }],
  }));
  const env = { ...process.env, PYTHONPATH: blocked, PATH: `${binDir}:${process.env.PATH}` };

  // No Python has it: the render still succeeds and says so.
  const without = spawnSync(python, [renderPy, edlPath], { env, encoding: 'utf8' });
  assert.equal(without.status, 0, without.stderr);
  assert.match(without.stdout, /skipped final\.otio/);
  assert.equal(existsSync(join(proj, 'final.otio')), false);

  const otioOnlyWithout = spawnSync(python, [renderPy, edlPath, '--otio-only'], { env, encoding: 'utf8' });
  assert.notEqual(otioOnlyWithout.status, 0);
  assert.match(otioOnlyWithout.stdout, /skipped final\.otio/);

  // One python3 has it but fails to write, a later one works: the render carries on to that one.
  const fakeLib = join(dir, 'fake-lib');
  mkdirSync(fakeLib);
  writeFileSync(join(fakeLib, 'opentimelineio.py'), [
    'from unittest.mock import MagicMock',
    'opentime = schema = MagicMock()',
    'class adapters:',
    '    write_to_file = staticmethod(lambda timeline, path: open(path, "w").write("otio"))',
  ].join('\n') + '\n');
  const broken = join(dir, 'broken');
  const working = join(dir, 'working');
  mkdirSync(broken);
  mkdirSync(working);
  writeFileSync(join(broken, 'python3'), '#!/usr/bin/env bash\n[[ "$1" == -c ]] || { echo "broken library" >&2; exit 1; }\n');
  writeFileSync(join(working, 'python3'), `#!/usr/bin/env bash\nPYTHONPATH='${fakeLib}' exec '${python}' "$@"\n`);
  chmodSync(join(broken, 'python3'), 0o755);
  chmodSync(join(working, 'python3'), 0o755);
  const otio = join(proj, 'final.otio');

  const onlyBroken = spawnSync(python, [renderPy, edlPath, '--clean-work'], {
    env: { ...env, PATH: `${env.PATH}:${broken}` }, encoding: 'utf8',
  });
  assert.equal(onlyBroken.status, 0, onlyBroken.stderr);
  assert.match(onlyBroken.stdout, /broken library[^]*skipped final\.otio[^]*cleaned 3[^]*rendered/);

  const envOther = { ...env, PATH: `${env.PATH}:${broken}:${working}` };
  const withOther = spawnSync(python, [renderPy, edlPath], { env: envOther, encoding: 'utf8' });
  assert.equal(withOther.status, 0, withOther.stderr);
  assert.doesNotMatch(withOther.stdout, /skipped final\.otio/);
  assert.equal(readFileSync(otio, 'utf8'), 'otio');

  // --otio-only finds that Python too, and writes nothing but the timeline.
  rmSync(otio);
  rmSync(join(proj, 'final.mp4'));
  const otioOnly = spawnSync(python, [renderPy, edlPath, '--otio-only'], { env: envOther, encoding: 'utf8' });
  assert.equal(otioOnly.status, 0, otioOnly.stderr);
  assert.equal(readFileSync(otio, 'utf8'), 'otio');
  assert.equal(existsSync(join(proj, 'final.mp4')), false);

  // Without a finished render there is nothing to write from.
  rmSync(join(proj, 'work/render.json'));
  const noRender = spawnSync(python, [renderPy, edlPath, '--otio-only'], { env: envOther, encoding: 'utf8' });
  assert.notEqual(noRender.status, 0);
  assert.match(noRender.stderr, /missing .*render\.json; run a full render first/);
});

test('video-edit tinyasr.py picks models by the upstream version rule and glues joined words', () => {
  const code = [
    'import json, sys; sys.path.insert(0, sys.argv[1]); import tinyasr',
    'entry = lambda codes, name, version: {"languages": codes, "model": "https://host/resolve/main/models/" + name, "version": version}',
    'entries = [entry(["en", "ru"], "en-ru.gz", 10), entry(["en-US", "en-GB"], "en.gz", 11),',
    '           entry(["ru"], "ru-new.gz", 12), entry(["silero-vad"], "vad.gz", 10)]',
    'picks = [tinyasr.pick(entries, l, v) for l, v in (("en", 10), ("en", 11), ("ru", 11), ("silero-vad", 11), ("silero", 11), ("pl", 11))]',
    'words = [{"text": "ICD", "start": 1.0, "end": 1.2}, {"text": "-9", "start": 1.2, "end": 1.5, "join": True}, {"text": "next", "start": 2.0, "end": 2.4}]',
    'print(json.dumps([picks, tinyasr.segment(words), tinyasr.segment([])]))',
  ].join('\n');
  const res = spawnSync('python3', ['-B', '-c', code, dirname(renderPy)], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const [picks, segment, empty] = JSON.parse(res.stdout);
  assert.deepEqual(picks, ['models/en-ru.gz', 'models/en.gz', 'models/en-ru.gz', 'models/vad.gz', null, null]);
  assert.deepEqual(segment, {
    start: 1.0, end: 2.4, text: ' ICD-9 next',
    words: [{ start: 1.0, end: 1.5, word: ' ICD-9' }, { start: 2.0, end: 2.4, word: ' next' }],
  });
  assert.equal(empty, null);
});

test('video-edit transcribe.sh passes the project and brand terms, keeps finished transcripts and goes on after a failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-transcribe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  installFfmpegStubs(binDir);
  const calls = join(dir, 'calls');
  // Stands in for tinyasr.py: notes its arguments, writes the transcript, fails for bad.mp4.
  writeFileSync(join(binDir, 'python3'), [
    '#!/usr/bin/env bash',
    `printf '%s|' "\${@:3}" >>'${calls}'; echo >>'${calls}'`,
    '[[ "${@: -1}" != *bad.mp4 ]] || exit 1',
    'echo "{}" >"${@: -2:1}"',
  ].join('\n') + '\n');
  chmodSync(join(binDir, 'python3'), 0o755);
  const brand = join(dir, 'brand.json');
  writeFileSync(brand, '{"languages": ["en"], "terms": ["Postgres", "index scan"]}');
  const transcribe = (env, ...args) => spawnSync('bash', [join(dirname(renderPy), 'transcribe.sh'), ...args], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, VIDEO_EDIT_BRAND: brand, VIDEO_EDIT_TERMS: '', ...env }, encoding: 'utf8',
  });
  const out = join(dir, 'transcripts');

  const first = transcribe({ VIDEO_EDIT_TERMS: 'vacuum' }, 'en', out, '/v/one take.mp4');
  assert.equal(first.status, 0, first.stderr);
  const again = transcribe({}, 'en', out, '/v/one take.mp4', '/v/two.mp4');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /cached: one take/);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [
    `--terms=vacuum, Postgres, index scan|--|en|${out}/one take.json|/v/one take.mp4|`,
    `--terms=Postgres, index scan|--|en|${out}/two.json|/v/two.mp4|`,
  ]);

  const failed = transcribe({}, 'en', out, '/v/two.mp4', '/v/bad.mp4', '/v/last.mp4');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /transcription failed: \/v\/bad\.mp4/);
  assert.deepEqual(['last.json', 'last.pauses', 'bad.json', 'bad.pauses'].map((f) => existsSync(join(out, f))), [true, true, false, false]);
  const language = transcribe({}, 'pl', out, '/v/three.mp4');
  assert.equal(language.status, 2);
  assert.match(language.stderr, /language pl not allowed/);
});

test('video-edit words.py stretches a word without length up to the next word or silence, so jumpcut sees no false pause', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-words-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const word = (start, end, text) => ({ start, end, word: ` ${text}` });
  const transcript = join(dir, 'a.json');
  writeFileSync(transcript, JSON.stringify({ segments: [{ words: [
    word(1.0, 1.04, 'jest'), word(1.2, 1.9, 'next'), word(2.0, 2.04, 'programme'), word(3.0, 3.04, '72'), word(5.0, 5.6, 'end'),
    word(6.0, 6.6, '2024'), word(7.1, 7.5, 'we'), word(8.0, 8.04, 'after'), word(9.0, 9.04, 'inside'),
  ] }] }));
  writeFileSync(join(dir, 'a.pauses'), '2.3 2.95\n6.55 6.9\n7.7 8.02\n8.9 9.5\n');
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); import words; print(json.dumps([[w["start"], round(w["end"], 2)] for w in words.load_words(sys.argv[2])]))';
  const res = spawnSync('python3', ['-B', '-c', code, dirname(renderPy), transcript], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), [
    [1.0, 1.2], // up to the next word
    [1.2, 1.9], // long enough already
    [2.0, 2.3], // up to the silence
    [3.0, 3.56], // by its digits
    [5.0, 5.6],
    [6.0, 6.55], // a silence that starts inside the word still ends it
    [7.1, 7.5],
    [8.02, 8.35], // starts as the silence before it ends
    [9.0, 9.04], // starts well inside a silence: left alone
  ]);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('video-edit verify.py reads a steady tone as steady when the window is not a whole number of steps', { skip: !hasFfmpeg && 'needs ffmpeg' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-rms-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wav = join(dir, 'tone.wav');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=1000:r=48000:d=1', wav], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); import verify; print(json.dumps(verify.rms_steps(sys.argv[2], 0.1, 0.32, "anull")))';
  const res = spawnSync('python3', ['-B', '-c', code, dirname(renderPy), wav], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const levels = JSON.parse(res.stdout);
  assert.equal(levels.length, 4);
  assert.ok(Math.max(...levels) - Math.min(...levels) < 0.5, res.stdout);
});
