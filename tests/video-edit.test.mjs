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

  // A later python3 on PATH has it: that one is asked to write the file.
  const other = join(dir, 'other');
  mkdirSync(other);
  const log = join(dir, 'other.log');
  writeFileSync(join(other, 'python3'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>'${log}'\n`);
  chmodSync(join(other, 'python3'), 0o755);
  const withOther = spawnSync(python, [renderPy, edlPath], {
    env: { ...env, PATH: `${env.PATH}:${other}` }, encoding: 'utf8',
  });
  assert.equal(withOther.status, 0, withOther.stderr);
  assert.doesNotMatch(withOther.stdout, /skipped final\.otio/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    '-c import opentimelineio',
    `${renderPy} ${edlPath} --otio-only`,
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
