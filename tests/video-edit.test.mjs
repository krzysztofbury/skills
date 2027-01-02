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

test('video-edit words.py moves a word start out of the silence it lies in and keeps words clear of measured pauses', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-words-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const word = (start, end) => ({ start, end, word: ' word' });
  const transcript = join(dir, 'a.json');
  writeFileSync(transcript, JSON.stringify({ segments: [{ words: [
    word(1.0, 2.0), word(2.0, 3.0), word(3.0, 4.0), word(5.0, 5.6), word(6.0, 6.1), word(7.6, 8.9),
  ] }] }));
  writeFileSync(join(dir, 'a.pauses'), '1.5 2.4\n3.8 4.5\n5.9 6.5\n7.0 8.0\n8.12 8.35\n');
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); import words; print(json.dumps([[w["start"], w["end"]] for w in words.load_words(sys.argv[2])]))';
  const res = spawnSync('python3', ['-B', '-c', code, dirname(renderPy), transcript], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), [
    [1.0, 1.5], // ends where the silence begins
    [2.4, 3.0], // starts well inside the silence, so it starts after it
    [3.0, 3.8],
    [5.0, 5.6], // no silence near it
    [6.0, 6.1], // wholly inside a silence: left alone
    [8.0, 8.9], // the short sound between two silences stays in the word
  ]);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('video-edit render.py gives every bleep the same level in quiet, loud and peaky recordings, up to the end', { skip: !hasFfmpeg && 'needs ffmpeg' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'video-edit-bleep-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ffmpeg = (...args) => spawnSync('ffmpeg', ['-nostdin', '-hide_banner', ...args], { encoding: 'utf8' });
  const level = (file, from, band = 'bandpass=f=1000:w=50,') => Number(ffmpeg('-ss', from, '-t', '0.6', '-i', file, '-af', `${band}astats`, '-f', 'null', '-')
    .stderr.match(/Overall[\s\S]*?RMS level dB: (-?[\d.]+|-inf)/)[1].replace('inf', 'Infinity'));
  const noise = (amplitude) => `anoisesrc=a=${amplitude}:c=pink:r=48000:seed=1`;
  // Short loud clicks over quiet noise: too much peak for a plain gain, so loudnorm works dynamically.
  const sounds = { quiet: noise(0.02), loud: noise(0.5), peaky: `${noise(0.02)},aeval='if(lt(mod(t,1),0.002),0.9,val(0))'` };
  for (const [name, sound] of Object.entries(sounds)) {
    const proj = join(dir, name);
    mkdirSync(proj);
    const src = join(proj, 'take.mkv');
    const made = ffmpeg('-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=25', '-f', 'lavfi', '-i', sound, '-t', '8', '-c:a', 'pcm_s16le', src);
    assert.equal(made.status, 0, made.stderr);
    const edl = join(proj, 'edl.json');
    writeFileSync(edl, JSON.stringify({
      name: 'demo', language: 'en', fps: 25, width: 64, height: 64, subtitles: false, sources: { a: src },
      segments: [{ source: 'a', start: 0, end: 8 }],
      bleeps: [{ source: 'a', start: 2, end: 3 }, { source: 'a', start: 6.8, end: 7.8 }],
    }));
    const res = spawnSync('python3', ['-B', renderPy, edl], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    for (const from of ['2.2', '7.0']) {
      const db = level(join(proj, 'final.mp4'), from);
      assert.ok(Math.abs(db + 20) < 2, `${name}: bleep at ${from} s has ${db} dB, not near -20`);
    }
    // In the editor the recording keeps its own level, and the tone keeps its distance to it.
    const { loudness_in: loudness } = JSON.parse(readFileSync(join(proj, 'work/render.json'), 'utf8'));
    const wav = level(join(proj, 'work/bleep.wav'), '0', '');
    assert.ok(Math.abs(wav - Math.min(Number(loudness) - 6, -3)) < 0.5, `${name}: bleep.wav has ${wav} dB for a recording at ${loudness} LUFS`);
  }
});

test('video-edit verify.py measures the pieces of a bleep that a cut split as one window', () => {
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); import verify; print(json.dumps(verify.merged([[5.0, 5.5], [1.0, 1.1], [1.1, 1.3], [5.2, 5.4]])))';
  const res = spawnSync('python3', ['-B', '-c', code, dirname(renderPy)], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), [[1.0, 1.3], [5.0, 5.5]]);
});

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
