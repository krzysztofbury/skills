import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function skillFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return skillFiles(path);
    return entry.name === 'SKILL.md' ? [path] : [];
  });
}

function frontmatter(text) {
  const lines = text.split('\n');
  assert.equal(lines[0], '---', 'the file starts with a --- line');
  const end = lines.indexOf('---', 1);
  assert.ok(end > 0, 'the frontmatter closes with a --- line');
  return lines.slice(1, end);
}

// Why: Claude Code reads these lines leniently, but the skills CLI parses
// strict YAML and silently drops a skill whose plain value holds ": " or " #".
function unsafePlainScalars(lines) {
  return lines.filter((line) => {
    const match = /^([a-z][a-z0-9_-]*):[ ]+(.*)$/.exec(line);
    if (!match) return false;
    const value = match[2];
    if (/^["'|>]/.test(value)) return false;
    return value.includes(': ') || value.includes(' #') || value.endsWith(':');
  });
}

const files = skillFiles(join(repository, 'skills'));

test('every skill is found', () => {
  assert.ok(files.length > 0);
});

for (const file of files) {
  const name = relative(repository, file);

  test(`${name}: top-level values parse as strict YAML`, () => {
    assert.deepEqual(unsafePlainScalars(frontmatter(readFileSync(file, 'utf8'))), []);
  });

  test(`${name}: name matches its folder`, () => {
    const line = frontmatter(readFileSync(file, 'utf8')).find((entry) => entry.startsWith('name: '));
    assert.ok(line, 'has a name line');
    const value = line.slice('name: '.length);
    assert.match(value, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.equal(value, basename(dirname(file)));
  });
}

test('the check flags a plain value with ": " and passes a quoted one', () => {
  assert.deepEqual(unsafePlainScalars(['description: report STATUS: READY']), ['description: report STATUS: READY']);
  assert.deepEqual(unsafePlainScalars(['description: "report STATUS: READY"']), []);
  assert.deepEqual(unsafePlainScalars(['description: a plain - value']), []);
});
