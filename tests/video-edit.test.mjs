import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const renderPy = join(repository, 'skills/content/video-edit/scripts/render.py');

test('video-edit render.py --prune-work deletes render intermediates and preserves artifacts', (t) => {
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

  const res = spawnSync('python3', [renderPy, edlPath, '--prune-work'], { encoding: 'utf8' });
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
});
