#!/usr/bin/env node
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const [sourcePath, targetPath] = process.argv.slice(2);
if (!sourcePath || !targetPath) throw new Error('Usage: node antigravity/install-hooks.mjs SOURCE TARGET');

let targetStat;
try { targetStat = lstatSync(targetPath); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
if (targetStat?.isSymbolicLink()) {
  throw new Error(`Conflict: ${targetPath} is a symlink; review its owner before merging hooks.`);
}

const addition = JSON.parse(readFileSync(sourcePath, 'utf8'));
const rawExisting = existsSync(targetPath) ? readFileSync(targetPath, 'utf8').trim() : '';
const existing = rawExisting ? JSON.parse(rawExisting) : {};
if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
  throw new Error('Invalid Antigravity hooks config.');
}

let changed = false;
for (const [name, spec] of Object.entries(addition)) {
  if (Object.hasOwn(existing, name)) {
    if (!isDeepStrictEqual(existing[name], spec)) {
      throw new Error(`Conflict: existing Antigravity hook "${name}" differs; it was not replaced.`);
    }
    continue;
  }
  existing[name] = spec;
  changed = true;
}

if (changed) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const suffix = `${Date.now()}-${process.pid}`;
  if (existsSync(targetPath)) {
    const backupPath = `${targetPath}.backup-${suffix}`;
    copyFileSync(targetPath, backupPath);
    console.log(`Antigravity hooks backup: ${backupPath}`);
  }
  const temporaryPath = resolve(`${targetPath}.tmp-${suffix}`);
  writeFileSync(temporaryPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temporaryPath, targetPath);
  console.log('Antigravity hooks merged.');
} else {
  console.log('Antigravity hooks already configured.');
}
