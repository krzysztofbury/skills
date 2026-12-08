import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../integrations/antigravity/statusline-command.sh', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'antigravity-statusline-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

let configDirs = 0;
function newConfigDir() {
  const dir = join(scratch, `config-${configDirs++}`);
  mkdirSync(dir);
  return dir;
}

function render(input, configDir = newConfigDir()) {
  const env = { ...process.env, ANTIGRAVITY_CONFIG_DIR: configDir };
  const result = spawnSync('/bin/bash', [script], { input, encoding: 'utf8', timeout: 5000, env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
}

const inOneHourIso = new Date(Date.now() + 3600 * 1000).toISOString();
const inTwoHoursIso = new Date(Date.now() + 7200 * 1000).toISOString();
const longAgoIso = new Date(Date.now() - 60 * 1000).toISOString();

test('status line renders model, context, tokens, cost, branch, mode, tasks, and quotas', () => {
  const output = render(JSON.stringify({
    model: { id: 'gemini-4', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
    workspace: { current_dir: '/tmp/example-repo' },
    vcs: { type: 'git', branch: 'feat/statusline', dirty: true },
    context_window: {
      used_percentage: 14.24,
      total_input_tokens: 88244,
      total_output_tokens: 61074,
    },
    cost: { total_usd: 0.4213, estimated: false },
    cycle_mode: 'plan',
    task_count: 2,
    quota: {
      'gemini-weekly': { remaining_fraction: 0.9378, reset_time: inTwoHoursIso },
      'gemini-5h': { remaining_fraction: 0.49, reset_in_seconds: 3600 },
      'disabled-bucket': { remaining_fraction: 0.1, reset_in_seconds: 3600, disabled: true },
    },
  }));
  const lines = output.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    'Gemini 4 Neon (High) | 14% | 88k in / 61k out | $0.42 | example-repo (feat/statusline*) | mode plan | 2 tasks',
  );
  assert.match(lines[1], /^gemini 5h .+ 51% resets .+ \| gemini weekly .+ 6% resets .+$/);
  assert.doesNotMatch(lines[1], /disabled/);
});

test('effort is shown when not already part of the model display name', () => {
  const output = render(JSON.stringify({
    model: { display_name: 'Gemini 4 Pro', effort: 'xhigh' },
    context_window: { total_input_tokens: 1500, total_output_tokens: 1250000, used_percentage: 5 },
    cost: { total_usd: 0.002, estimated: true },
    task_count: 1,
  }));
  assert.equal(output, 'Gemini 4 Pro | 5% | 1.5k in / 1.3M out | ~<$0.01 | effort xhigh | 1 task\n');
});

test('malformed fields still render the session row', () => {
  const output = render(JSON.stringify({
    model: { display_name: 'Gemini' },
    context_window: { used_percentage: 'bad', total_input_tokens: 'nope' },
    cost: 'bad',
    quota: 'bad',
    task_count: 'bad',
  }));
  assert.equal(output, 'Gemini | 0%\n');
});

test('text fields cannot shift into arithmetic and run commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-statusline-sec-'));
  const marker = join(dir, 'pwned');
  try {
    const output = render(JSON.stringify({
      model: { display_name: `Gemini\x1f\x1fa[$(touch ${marker})]` },
      workspace: { current_dir: '/x/y\nz' },
      vcs: { branch: `main\x1f$(touch ${marker})` },
      quota: { [`bucket\n$(touch ${marker})`]: { remaining_fraction: 0.5 } },
    }));
    assert.equal(existsSync(marker), false);
    const lines = output.trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^Gemini  a\[.*\] \| 0% \| y z \(main .*\)$/);
    assert.match(lines[1], /^bucket .* 50%$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing optional fields stay omitted rather than invented', () => {
  assert.equal(render('{}'), 'Antigravity | 0%\n');
  assert.equal(render('invalid'), 'Antigravity\n');
});

const session = (quota) => JSON.stringify({ model: { display_name: 'Gemini' }, quota });

test('a session with no quota data shows what another session reported', () => {
  const configDir = newConfigDir();
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: inOneHourIso } }), configDir);
  assert.match(render(session(undefined), configDir), /^gemini 5h .+ 40%/m);
});

test('quotas are not shared across Antigravity config directories', () => {
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: inOneHourIso } }));
  assert.doesNotMatch(render(session(undefined)), /gemini 5h/);
});

test('an idle session cannot lower the current window', () => {
  const configDir = newConfigDir();
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: inOneHourIso } }), configDir);
  const idle = render(session({ 'gemini-5h': { remaining_fraction: 0.7, reset_time: inOneHourIso } }), configDir);
  assert.match(idle, /^gemini 5h .+ 40%/m);
  assert.match(render(session(undefined), configDir), /^gemini 5h .+ 40%/m);
});

test('a new window replaces a fuller previous one', () => {
  const configDir = newConfigDir();
  render(session({ 'gemini-5h': { remaining_fraction: 0.1, reset_time: inOneHourIso } }), configDir);
  assert.match(render(session({ 'gemini-5h': { remaining_fraction: 0.95, reset_time: inTwoHoursIso } }), configDir), /^gemini 5h .+ 5%/m);
  assert.match(render(session(undefined), configDir), /^gemini 5h .+ 5%/m);
});

test('a reported window that has reset is not shown again', () => {
  const configDir = newConfigDir();
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: longAgoIso } }), configDir);
  assert.doesNotMatch(render(session(undefined), configDir), /gemini 5h/);
});

test('a damaged quota store still renders and heals', () => {
  const configDir = newConfigDir();
  mkdirSync(join(configDir, 'cache'));
  const store = join(configDir, 'cache', 'statusline-quotas.json');
  for (const damaged of ['{not json', '"text"', '{"gemini-5h":{"used_percentage":"$(id)","resets_at":"x"}}']) {
    writeFileSync(store, damaged);
    assert.equal(render(session(undefined), configDir), 'Gemini | 0%\n');
  }
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: inOneHourIso } }), configDir);
  assert.match(render(session(undefined), configDir), /^gemini 5h .+ 40%/m);
});

test('falls back to git branch when vcs.branch is absent and clears disabled cached buckets', () => {
  const repoDir = mkdtempSync(join(scratch, 'git-repo-'));
  const git = (...args) => spawnSync('git', ['-C', repoDir, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
  });
  assert.equal(git('init', '--quiet', '-b', 'demo-branch').status, 0);

  const configDir = newConfigDir();
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: inOneHourIso } }), configDir);
  const output = render(JSON.stringify({
    model: { display_name: 'Gemini' },
    workspace: { current_dir: repoDir },
    vcs: { type: 'git' },
    quota: { 'gemini-5h': { remaining_fraction: 0.6, disabled: true } },
  }), configDir);
  assert.match(output, /\(demo-branch\)\n$/);
  assert.doesNotMatch(output, /gemini 5h/);
});

test('the quota store is private to the user', () => {
  const configDir = newConfigDir();
  render(session({ 'gemini-5h': { remaining_fraction: 0.6, reset_time: inOneHourIso } }), configDir);
  const store = join(configDir, 'cache', 'statusline-quotas.json');
  assert.equal(statSync(store).mode & 0o777, 0o600);
});
