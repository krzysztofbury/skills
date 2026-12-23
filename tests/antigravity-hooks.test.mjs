import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hooksDir = join(repository, 'hooks/antigravity');

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'antigravity-hooks-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function runBash(script, args, payload, env = process.env) {
  const result = spawnSync('/bin/bash', [script, ...args], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('command-guard adapts safe and dangerous run_command calls', (t) => {
  const dir = workspace(t);
  const guard = join(hooksDir, 'command-guard.sh');

  const safe = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'ls -la' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.deepEqual(safe, { decision: 'allow' });

  const dangerous = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'rm -rf /tmp/some-dir' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.equal(dangerous.decision, 'force_ask');
  assert.match(dangerous.reason, /rm deletes files/);

  const external = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't3', name: 'run_command', args: { CommandLine: 'npm publish' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.equal(external.decision, 'force_ask');
  assert.match(external.reason, /publish|deploy|remote/i);

  const readonlyPsql = runBash(guard, ['guard-readonly-postgres.sh'], {
    toolCall: { id: 't4', name: 'run_command', args: { CommandLine: 'psql -h localhost -d app -c "SELECT 1;"' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.deepEqual(readonlyPsql, { decision: 'allow' });

  const mutatingPsql = runBash(guard, ['guard-readonly-postgres.sh'], {
    toolCall: { id: 't5', name: 'run_command', args: { CommandLine: 'psql -h localhost -d app -c "DELETE FROM users;"' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.equal(mutatingPsql.decision, 'force_ask');
});

test('command-guard works when invoked through a symlink and fails safe on missing target', (t) => {
  const dir = workspace(t);
  const link = join(dir, 'command-guard.sh');
  symlinkSync(join(hooksDir, 'command-guard.sh'), link);

  const safe = runBash(link, ['block-dangerous.sh'], {
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git status' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.deepEqual(safe, { decision: 'allow' });

  const missing = runBash(link, ['does-not-exist.sh'], {
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'git status' } },
    cwd: dir,
    conversationId: 'conv-1',
  });
  assert.equal(missing.decision, 'force_ask');
});

test('command-guard treats artifactDirectoryPath/scratch as a disposable root for block-dangerous', (t) => {
  const dir = workspace(t);
  const guard = join(hooksDir, 'command-guard.sh');
  const artifactDir = join(dir, 'brain/conv-1');
  const scratchDir = join(artifactDir, 'scratch');
  mkdirSync(scratchDir, { recursive: true });
  const scratchFile = join(scratchDir, 'pr-body.md');
  const parentFile = join(artifactDir, 'notes.md');
  writeFileSync(scratchFile, 'draft\n');
  writeFileSync(parentFile, 'keep\n');

  const cleanEnv = { ...process.env };
  delete cleanEnv.CLAUDE_HOOK_DISPOSABLE_ROOTS;

  const allowScratch = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: `rm -f "${scratchFile}"` } },
    cwd: dir,
    conversationId: 'conv-1',
    artifactDirectoryPath: artifactDir,
  }, cleanEnv);
  assert.deepEqual(allowScratch, { decision: 'allow' });

  const blockParent = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: `rm -f "${parentFile}"` } },
    cwd: dir,
    conversationId: 'conv-1',
    artifactDirectoryPath: artifactDir,
  }, cleanEnv);
  assert.equal(blockParent.decision, 'force_ask');

  // Symlinked scratch directory must not be trusted as a disposable root.
  const outsideDir = join(dir, 'outside');
  mkdirSync(outsideDir);
  const linkedArtifact = join(dir, 'brain/conv-2');
  mkdirSync(linkedArtifact, { recursive: true });
  symlinkSync(outsideDir, join(linkedArtifact, 'scratch'));
  const blockSymlink = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't3', name: 'run_command', args: { CommandLine: `rm -f "${join(linkedArtifact, 'scratch/file.txt')}"` } },
    cwd: dir,
    conversationId: 'conv-2',
    artifactDirectoryPath: linkedArtifact,
  }, cleanEnv);
  assert.equal(blockSymlink.decision, 'force_ask');

  // Symlinked artifactDirectoryPath or paths with colons must not be trusted.
  const linkedParent = join(dir, 'brain/conv-3-link');
  symlinkSync(artifactDir, linkedParent);
  for (const end of ['', '/', '/.']) {
    const blockSymlinkParent = runBash(guard, ['block-dangerous.sh'], {
      toolCall: { id: 't4', name: 'run_command', args: { CommandLine: `rm -f "${join(linkedParent, 'scratch/pr-body.md')}"` } },
      cwd: dir,
      conversationId: 'conv-3',
      artifactDirectoryPath: linkedParent + end,
    }, cleanEnv);
    assert.equal(blockSymlinkParent.decision, 'force_ask', `a linked artifact directory written with "${end}"`);
  }

  const colonArtifact = join(dir, 'brain/a:b');
  mkdirSync(join(colonArtifact, 'scratch'), { recursive: true });
  const colonFile = join(colonArtifact, 'scratch/tmp.txt');
  writeFileSync(colonFile, 'x\n');
  const blockColon = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't5', name: 'run_command', args: { CommandLine: `rm -f "${colonFile}"` } },
    cwd: dir,
    conversationId: 'conv-4',
    artifactDirectoryPath: colonArtifact,
  }, cleanEnv);
  assert.equal(blockColon.decision, 'force_ask');
});

test('command-guard stays fail-closed when HOME is unset', (t) => {
  const dir = workspace(t);
  const guard = join(hooksDir, 'command-guard.sh');
  const strippedEnv = { PATH: process.env.PATH };

  const safe = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'ls -la' } },
    cwd: dir,
    conversationId: 'conv-1',
  }, strippedEnv);
  assert.deepEqual(safe, { decision: 'allow' });

  const dangerous = runBash(guard, ['block-dangerous.sh'], {
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'rm -rf /tmp/some-dir' } },
    cwd: dir,
    conversationId: 'conv-1',
  }, strippedEnv);
  assert.equal(dangerous.decision, 'force_ask');
});

test('command-guard honors auto-defer in Antigravity auto mode and fails closed otherwise', (t) => {
  const dir = workspace(t);
  const guard = join(hooksDir, 'command-guard.sh');
  const cliDir = join(dir, 'antigravity-cli');
  mkdirSync(cliDir);
  const settingsPath = join(cliDir, 'settings.json');
  const xdgConfig = join(dir, 'xdg-config');
  mkdirSync(join(xdgConfig, 'claude-hooks'), { recursive: true });

  // Build a real git repo with main branch so git_push_safe classifies push origin main as protected.
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  for (const args of [
    ['init', '-b', 'main'],
    ['commit', '--allow-empty', '-m', 'init'],
  ]) {
    const r = spawnSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }

  const baseEnv = {
    ...gitEnv,
    ANTIGRAVITY_CLI_SETTINGS_PATH: settingsPath,
    XDG_CONFIG_HOME: xdgConfig,
  };
  delete baseEnv.CLAUDE_HOOK_AUTO_DEFER;
  delete baseEnv.ANTIGRAVITY_HOOK_AUTO_DEFER;
  delete baseEnv.ANTIGRAVITY_PERMISSION_MODE;
  delete baseEnv.ANTIGRAVITY_CLI_DIR;

  writeFileSync(settingsPath, JSON.stringify({ agentMode: 'auto' }));

  // Without defer config, gh pr create still forces ask even in auto mode.
  const noDefer = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, baseEnv);
  assert.equal(noDefer.decision, 'force_ask');

  // With XDG auto-defer file and agentMode: auto, deferred actions pass while high-impact ones still force_ask.
  const deferFile = join(xdgConfig, 'claude-hooks/auto-defer');
  writeFileSync(deferFile, '# comment\npr-create,pr-merge,push-protected\n');
  for (const cmd of [
    'gh pr create --title test',
    'gh pr merge 42 --squash',
    `git -C "${repoDir}" push origin main`,
  ]) {
    const res = runBash(guard, ['confirm-external-impact.sh'], {
      toolCall: { id: 't2', name: 'run_command', args: { CommandLine: cmd } },
      cwd: repoDir,
      conversationId: 'conv-1',
    }, baseEnv);
    assert.deepEqual(res, { decision: 'allow' }, `expected allow for: ${cmd}`);
  }

  // ANTIGRAVITY_CLI_DIR fallback also resolves settings.json cleanly.
  const cliDirEnv = { ...baseEnv, ANTIGRAVITY_CLI_DIR: cliDir };
  delete cliDirEnv.ANTIGRAVITY_CLI_SETTINGS_PATH;
  const viaCliDir = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't2b', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, cliDirEnv);
  assert.deepEqual(viaCliDir, { decision: 'allow' });

  for (const cmd of [
    'gh release create v1.0.0',
    `git -C "${repoDir}" push --force origin main`,
    'npm publish',
  ]) {
    const res = runBash(guard, ['confirm-external-impact.sh'], {
      toolCall: { id: 't3', name: 'run_command', args: { CommandLine: cmd } },
      cwd: repoDir,
      conversationId: 'conv-1',
    }, baseEnv);
    assert.equal(res.decision, 'force_ask', `expected force_ask for: ${cmd}`);
  }

  // Negative cases: non-auto agentMode, empty agentMode with toolPermission: auto, strict, missing, and symlinked settings all fail closed.
  for (const [label, cfg] of [
    ['empty object', {}],
    ['default mode', { agentMode: 'default' }],
    ['toolPermission auto without agentMode', { toolPermission: 'auto' }],
    ['empty agentMode with toolPermission auto', { agentMode: '', toolPermission: 'auto' }],
    ['strict overrides auto', { agentMode: 'auto', toolPermission: 'strict' }],
  ]) {
    writeFileSync(settingsPath, JSON.stringify(cfg));
    const res = runBash(guard, ['confirm-external-impact.sh'], {
      toolCall: { id: 't4', name: 'run_command', args: { CommandLine: 'gh pr merge 42 --squash' } },
      cwd: repoDir,
      conversationId: 'conv-1',
    }, baseEnv);
    assert.equal(res.decision, 'force_ask', `expected force_ask for ${label}`);
  }

  // Missing settings.json and symlinked settings.json both fail closed.
  rmSync(settingsPath);
  const missingSettings = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't4b', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, baseEnv);
  assert.equal(missingSettings.decision, 'force_ask');

  const realSettings = join(dir, 'real-settings.json');
  writeFileSync(realSettings, JSON.stringify({ agentMode: 'auto' }));
  symlinkSync(realSettings, settingsPath);
  const symlinkSettings = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't4c', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, baseEnv);
  assert.equal(symlinkSettings.decision, 'force_ask');

  // Restore real auto settings and test env precedence + symlinked auto-defer refusal.
  rmSync(settingsPath);
  writeFileSync(settingsPath, JSON.stringify({ agentMode: 'auto' }));

  const emptyOverride = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't5', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, { ...baseEnv, ANTIGRAVITY_HOOK_AUTO_DEFER: '' });
  assert.equal(emptyOverride.decision, 'force_ask');

  // Non-empty ANTIGRAVITY_HOOK_AUTO_DEFER overrides CLAUDE_HOOK_AUTO_DEFER and config file.
  const narrowed = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't5b', name: 'run_command', args: { CommandLine: 'gh pr merge 42 --squash' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, { ...baseEnv, CLAUDE_HOOK_AUTO_DEFER: 'pr-merge', ANTIGRAVITY_HOOK_AUTO_DEFER: 'pr-create' });
  assert.equal(narrowed.decision, 'force_ask');

  const widened = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't5c', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, { ...baseEnv, CLAUDE_HOOK_AUTO_DEFER: 'pr-merge', ANTIGRAVITY_HOOK_AUTO_DEFER: 'pr-create' });
  assert.deepEqual(widened, { decision: 'allow' });

  // CLAUDE_HOOK_AUTO_DEFER works without auto-defer file.
  rmSync(deferFile);
  const viaClaudeEnv = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't5d', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, { ...baseEnv, CLAUDE_HOOK_AUTO_DEFER: 'pr-create' });
  assert.deepEqual(viaClaudeEnv, { decision: 'allow' });

  // Symlinked auto-defer file is ignored.
  const realDefer = join(dir, 'real-defer');
  writeFileSync(realDefer, 'pr-create,pr-merge\n');
  symlinkSync(realDefer, deferFile);
  const symlinkDefer = runBash(guard, ['confirm-external-impact.sh'], {
    toolCall: { id: 't5e', name: 'run_command', args: { CommandLine: 'gh pr create --title test' } },
    cwd: repoDir,
    conversationId: 'conv-1',
  }, baseEnv);
  assert.equal(symlinkDefer.decision, 'force_ask');
});

test('guard-dashes blocks added em/en dashes and allows neutral or hyphenated edits', (t) => {
  const dir = workspace(t);
  const guard = join(hooksDir, 'guard-dashes.sh');

  const cleanEdit = runBash(guard, [], {
    toolCall: { name: 'edit_file', args: { Path: join(dir, 'a.md'), Target: 'a - b', Replacement: 'a - c' } },
  });
  assert.deepEqual(cleanEdit, { decision: 'allow' });

  const badEdit = runBash(guard, [], {
    toolCall: { name: 'edit_file', args: { Path: join(dir, 'a.md'), Target: 'a - b', Replacement: 'a \u2014 b' } },
  });
  assert.equal(badEdit.decision, 'deny');
  assert.match(badEdit.reason, /adds 1 em\/en dash/);

  const badMultiEdit = runBash(guard, [], {
    toolCall: {
      name: 'edit_file',
      args: {
        Path: join(dir, 'a.md'),
        Edits: [
          { Target: 'x', Replacement: 'x\u2013y' },
          { Target: 'a\u2014b', Replacement: 'a\u2014c' },
        ],
      },
    },
  });
  assert.equal(badMultiEdit.decision, 'deny');
  assert.match(badMultiEdit.reason, /adds 1 em\/en dash/);

  const existingFile = join(dir, 'existing.md');
  writeFileSync(existingFile, 'already has \u2014 one dash\n');
  const preserveExisting = runBash(guard, [], {
    toolCall: { name: 'write_file', args: { Path: existingFile, Content: 'still has \u2014 one dash\n' } },
  });
  assert.deepEqual(preserveExisting, { decision: 'allow' });

  const appendDash = runBash(guard, [], {
    toolCall: { name: 'write_file', args: { Path: existingFile, Content: 'appended \u2014 dash\n', Append: true } },
  });
  assert.equal(appendDash.decision, 'deny');
});

test('auto-lint returns empty object when clean or errored and overwriteResult on findings', (t) => {
  const dir = workspace(t);
  const lint = join(hooksDir, 'auto-lint.sh');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const fakeShellcheck = join(bin, 'shellcheck');
  writeFileSync(fakeShellcheck, '#!/usr/bin/env bash\necho "SC2086: Double quote to prevent globbing." >&2\nexit 1\n');
  chmodSync(fakeShellcheck, 0o755);

  const scriptFile = join(dir, 'demo.sh');
  writeFileSync(scriptFile, '#!/usr/bin/env bash\necho $foo\n');

  const withFindings = runBash(lint, [], {
    toolCall: { name: 'write_file', args: { Path: scriptFile } },
  }, { ...process.env, PATH: `${bin}:${process.env.PATH}` });
  assert.match(withFindings.overwriteResult, /SC2086/);

  const erroredTool = runBash(lint, [], {
    toolCall: { name: 'write_file', args: { Path: scriptFile } },
    error: 'permission denied',
  }, { ...process.env, PATH: `${bin}:${process.env.PATH}` });
  assert.deepEqual(erroredTool, {});

  const nonLinted = join(dir, 'notes.txt');
  writeFileSync(nonLinted, 'hello\n');
  const clean = runBash(lint, [], {
    toolCall: { name: 'write_file', args: { Path: nonLinted } },
  });
  assert.deepEqual(clean, {});
});

test('install-hooks merges Antigravity hooks idempotently, preserves custom hooks, and rejects conflicts', (t) => {
  const dir = workspace(t);
  const installer = join(hooksDir, 'install-hooks.mjs');
  const source = join(hooksDir, 'hooks.json');
  const target = join(dir, 'hooks.json');

  writeFileSync(target, JSON.stringify({ custom: { Stop: [{ type: 'command', command: 'echo ok' }] } }, null, 2));
  const first = spawnSync(process.execPath, [installer, source, target], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const merged = JSON.parse(readFileSync(target, 'utf8'));
  assert.ok(merged.custom);
  assert.ok(merged['skills-command-guards']);
  assert.ok(merged['skills-guard-dashes']);
  assert.ok(merged['skills-auto-lint']);

  const second = spawnSync(process.execPath, [installer, source, target], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already configured/);

  merged['skills-guard-dashes'] = { enabled: false };
  writeFileSync(target, JSON.stringify(merged, null, 2));
  const conflict = spawnSync(process.execPath, [installer, source, target], { encoding: 'utf8' });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Conflict:/);

  const linkTarget = join(dir, 'linked-hooks.json');
  const realTarget = join(dir, 'real.json');
  writeFileSync(realTarget, '{}');
  symlinkSync(realTarget, linkTarget);
  const symlinkConflict = spawnSync(process.execPath, [installer, source, linkTarget], { encoding: 'utf8' });
  assert.notEqual(symlinkConflict.status, 0);
  assert.match(symlinkConflict.stderr, /symlink/);
  assert.equal(existsSync(realTarget), true);
});
