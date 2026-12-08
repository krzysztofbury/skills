import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repository, 'scripts/agent-merge.sh');
const realGit = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const MERGE_COMMIT = 'd'.repeat(40);

// A gh stand-in that answers the queries agent-merge makes from a JSON state
// file, records every call, and can print hint noise on stderr.
const STUB_GH = String.raw`
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const statePath = process.env.STUB_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
if (state.noise) process.stderr.write('! A new release of gh is available\nhint: ' + 'f'.repeat(40) + '\n');
const pr = state.pr;
if (state.bare) {
  pr.headRefOid = execFileSync(process.env.REAL_GIT, ['--git-dir', state.bare, 'rev-parse', 'refs/heads/' + pr.headRefName], { encoding: 'utf8' }).trim();
  if (pr.headRefOid !== state.initialHead && pr.mergeStateStatus === 'DIRTY') pr.mergeStateStatus = 'CLEAN';
}
const [group, command] = args;
let status = 0;
if (group === 'pr' && command === 'view') {
  const fields = option('--json').split(',');
  const value = (field) => field === 'mergeCommit' ? (state.mergeCommit ?? '') : String(pr[field]);
  process.stdout.write(fields.map(value).join('\t') + '\n');
} else if (group === 'pr' && command === 'update-branch') {
  pr.headRefOid = state.updatedHead;
  pr.mergeStateStatus = 'CLEAN';
} else if (group === 'run' && command === 'list') {
  const sha = option('--commit');
  const runs = state.runs[sha] ?? (state.runsForPushedHead && sha === pr.headRefOid && sha !== state.initialHead ? state.runsForPushedHead : []);
  process.stdout.write(runs.map((run) => run.id + '\n').join(''));
} else if (group === 'run' && command === 'watch') {
  const run = [...Object.values(state.runs).flat(), ...(state.runsForPushedHead ?? [])].find((r) => String(r.id) === args[2]);
  if (state.moveHeadOnWatch) pr.headRefOid = state.moveHeadOnWatch;
  status = run && run.conclusion === 'success' ? 0 : 1;
} else if (group === 'pr' && command === 'merge') {
  if (option('--match-head-commit') !== pr.headRefOid) {
    process.stderr.write('Head branch was modified. Review and try the merge again.\n');
    status = 1;
  } else {
    pr.state = 'MERGED';
    state.mergeCommit = state.squashCommit;
  }
} else {
  process.stderr.write('stub gh: unexpected call ' + args.join(' ') + '\n');
  status = 64;
}
save();
process.exit(status);
`;

// A git wrapper that records calls and reports the signature status a test
// sets, then runs the real git for everything else.
const STUB_GIT = '#!/bin/bash\n'
  + 'printf "%s\\n" "$*" >>"$STUB_GIT_LOG"\n'
  + 'for arg in "$@"; do [[ "$arg" == "--format=%G?" ]] && { printf "%s\\n" "$STUB_SIGNATURE"; exit 0; }; done\n'
  + 'exec "$REAL_GIT" "$@"\n';

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-merge-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function setup(t, state) {
  const directory = workspace(t);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!' + process.execPath + '\n' + STUB_GH);
  writeFileSync(join(bin, 'git'), STUB_GIT);
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'git'), 0o755);
  const temp = join(directory, 'tmp');
  mkdirSync(temp);
  const statePath = join(directory, 'state.json');
  const full = {
    calls: [], noise: false, runs: {}, squashCommit: MERGE_COMMIT, ...state,
    pr: { headRefOid: SHA_A, mergeStateStatus: 'CLEAN', baseRefName: 'main', headRefName: 'feature',
      state: 'OPEN', isCrossRepository: false, url: 'https://github.com/acme/widgets/pull/7', ...state.pr },
  };
  writeFileSync(statePath, JSON.stringify(full));
  const env = {
    PATH: bin + ':' + process.env.PATH, HOME: directory, TMPDIR: temp,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'gitconfig'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    STUB_STATE: statePath, STUB_GIT_LOG: join(directory, 'git.log'), STUB_SIGNATURE: 'G',
    REAL_GIT: realGit, AGENT_MERGE_POLL_SECONDS: '0',
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, '[init]\n\tdefaultBranch = main\n');
  return {
    directory, env, temp,
    state: () => JSON.parse(readFileSync(statePath, 'utf8')),
    gitLog: () => (existsSync(env.STUB_GIT_LOG) ? readFileSync(env.STUB_GIT_LOG, 'utf8') : ''),
    run: (args, options = {}) => spawnSync('/bin/bash', [script, ...args], {
      env: { ...env, ...options.env }, cwd: options.cwd ?? directory, encoding: 'utf8', timeout: 30000,
    }),
  };
}

const calls = (fixture, group, command) => fixture.state().calls.filter((c) => c[0] === group && c[1] === command);

function assertCleanTemp(fixture) {
  assert.deepEqual(readdirSync(fixture.temp), []);
}

test('an up-to-date pull request merges at the head it waited on', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 11, conclusion: 'success' }, { id: 12, conclusion: 'success' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(fixture, 'run', 'watch').map((c) => c.slice(2)), [['11', '--exit-status'], ['12', '--exit-status']]);
  assert.deepEqual(calls(fixture, 'pr', 'merge')[0].slice(2), ['7', '--squash', '--match-head-commit', SHA_A, '--delete-branch']);
  assert.equal(calls(fixture, 'pr', 'checks').length, 0);
  assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
  assert.match(result.stdout, new RegExp('Head: ' + SHA_A));
  assert.match(result.stdout, /Runs: 11 12/);
  assert.match(result.stdout, new RegExp('Merge commit: ' + MERGE_COMMIT));
  assertCleanTemp(fixture);
});

test('gh hint noise on stderr does not reach the parsed head or run IDs', (t) => {
  const fixture = setup(t, { noise: true, runs: { [SHA_A]: [{ id: 21, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--repo', 'acme/widgets']);
  assert.equal(result.status, 0, result.stderr);
  const merge = calls(fixture, 'pr', 'merge');
  assert.equal(merge.length, 1);
  assert.equal(merge[0][merge[0].indexOf('--match-head-commit') + 1], SHA_A);
  assert.ok(fixture.state().calls.every((c) => c.includes('--repo') && c[c.indexOf('--repo') + 1] === 'acme/widgets'));
  assert.match(result.stdout, /Runs: 21\n/);
});

test('a branch that is only behind is updated by GitHub, then merged at its new head', (t) => {
  const fixture = setup(t, {
    pr: { mergeStateStatus: 'BEHIND' }, updatedHead: SHA_B,
    runs: { [SHA_A]: [{ id: 31, conclusion: 'success' }], [SHA_B]: [{ id: 32, conclusion: 'success' }] },
  });
  const result = fixture.run(['7']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(fixture, 'pr', 'update-branch').length, 1);
  assert.deepEqual(calls(fixture, 'run', 'watch').map((c) => c[2]), ['32']);
  assert.equal(calls(fixture, 'pr', 'merge')[0][calls(fixture, 'pr', 'merge')[0].indexOf('--match-head-commit') + 1], SHA_B);
  assert.equal(fixture.gitLog(), '');
});

test('a failing check stops before the merge', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 41, conclusion: 'success' }, { id: 42, conclusion: 'failure' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checks failed on a{40}: run 42; not merged/);
  assert.equal(calls(fixture, 'pr', 'merge').length, 0);
  assertCleanTemp(fixture);
});

test('a head that moves while checks run stops before the merge', (t) => {
  const fixture = setup(t, { moveHeadOnWatch: SHA_C, runs: { [SHA_A]: [{ id: 51, conclusion: 'success' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /head moved from a{40} to c{40}/);
  assert.equal(calls(fixture, 'pr', 'merge').length, 0);
});

test('--head refuses a pull request whose head is not the approved one', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 61, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_B]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not the expected b{40}/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.equal(calls(fixture, 'pr', 'merge').length, 0);
});

test('--dry-run reports the merge it would make and changes nothing', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 71, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would merge #7 at a{40} after runs 71/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.equal(calls(fixture, 'pr', 'merge').length, 0);
  const behind = setup(t, { pr: { mergeStateStatus: 'BEHIND' }, updatedHead: SHA_B });
  const plan = behind.run(['7', '--dry-run']);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /Would run gh pr update-branch 7/);
  assert.equal(calls(behind, 'pr', 'update-branch').length, 0);
});

function git(env, cwd, ...args) {
  const result = spawnSync(realGit, args, { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
  return result.stdout.trim();
}

// Builds a local "GitHub" remote whose feature branch conflicts with main.
function conflictingRepository(t, { alsoConflict = false } = {}) {
  const fixture = setup(t, {});
  const { directory, env } = fixture;
  const bare = join(directory, 'remote/acme/widgets.git');
  const clone = join(directory, 'clone');
  git(env, directory, 'init', '--quiet', '--bare', bare);
  git(env, directory, 'clone', '--quiet', bare, clone);
  const changelog = (entry) => '# Changelog\n\n' + entry + '## [1.0.0]\n\n- First release.\n';
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog(''));
  writeFileSync(join(clone, 'app.txt'), 'version one\n');
  git(env, clone, 'add', 'CHANGELOG.md', 'app.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Start');
  git(env, clone, 'push', '--quiet', 'origin', 'HEAD:main');
  git(env, clone, 'switch', '--quiet', '-c', 'feature');
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog('## [1.2.0]\n\n- Feature entry.\n\n'));
  if (alsoConflict) writeFileSync(join(clone, 'app.txt'), 'feature version\n');
  git(env, clone, 'commit', '--quiet', '-am', 'Add feature');
  git(env, clone, 'push', '--quiet', 'origin', 'feature');
  git(env, clone, 'switch', '--quiet', 'main');
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog('## [1.1.0]\n\n- Main entry.\n\n'));
  if (alsoConflict) writeFileSync(join(clone, 'app.txt'), 'main version\n');
  git(env, clone, 'commit', '--quiet', '-am', 'Add main change');
  git(env, clone, 'push', '--quiet', 'origin', 'main');
  const initialHead = git(env, clone, 'rev-parse', 'feature');
  const state = JSON.parse(readFileSync(env.STUB_STATE, 'utf8'));
  Object.assign(state, { bare, initialHead });
  state.pr.mergeStateStatus = 'DIRTY';
  writeFileSync(env.STUB_STATE, JSON.stringify(state));
  return { ...fixture, bare, clone, initialHead };
}

test('a CHANGELOG-only conflict is merged by keeping both sides, signed, pushed and merged', (t) => {
  const fixture = conflictingRepository(t);
  const first = fixture.run(['7', '--dry-run'], { cwd: fixture.clone });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Would push merge commit [0-9a-f]{40} of main into feature \(union-resolved: CHANGELOG.md\)/);
  assert.equal(git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature'), fixture.initialHead);

  const state = fixture.state();
  state.runsForPushedHead = [{ id: 81, conclusion: 'success' }];
  writeFileSync(fixture.env.STUB_STATE, JSON.stringify(state));
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 0, result.stderr);
  const head = git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature');
  assert.notEqual(head, fixture.initialHead);
  assert.equal(git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-list', '--parents', '-n', '1', head).split(' ').length, 3);
  const merged = git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'show', head + ':CHANGELOG.md');
  const order = ['## [1.2.0]', '- Feature entry.', '## [1.1.0]', '- Main entry.', '## [1.0.0]'].map((line) => merged.indexOf(line));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), merged);
  assert.doesNotMatch(merged, /^(<<<<<<<|=======|>>>>>>>)/m);
  const merge = calls(fixture, 'pr', 'merge');
  assert.equal(merge[0][merge[0].indexOf('--match-head-commit') + 1], head);
  assert.match(result.stdout, /Runs: 81/);
  const gitCalls = fixture.gitLog().split('\n').map((line) => line.replace(/^-C \S+ /, ''));
  assert.deepEqual(gitCalls.filter((line) => line.startsWith('push')), ['push --quiet origin HEAD:refs/heads/feature']);
  assert.equal(gitCalls.filter((line) => line.startsWith('rebase')).length, 0);
  assert.match(result.stderr, /union-resolved CHANGELOG.md/);
  assert.equal(git(fixture.env, fixture.clone, 'worktree', 'list').split('\n').length, 1);
  assertCleanTemp(fixture);
});

test('a conflict outside the union files aborts, names the files and pushes nothing', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /conflicts outside the union files: app.txt;/);
  assert.doesNotMatch(result.stderr, /union files: .*CHANGELOG/);
  assert.equal(git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature'), fixture.initialHead);
  assert.equal(calls(fixture, 'pr', 'merge').length, 0);
  assert.doesNotMatch(fixture.gitLog(), /push|rebase/);
  assert.equal(git(fixture.env, fixture.clone, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(fixture.env, fixture.clone, 'status', '--porcelain'), '');
  assertCleanTemp(fixture);
});

test('an unsigned merge commit is never pushed', (t) => {
  const fixture = conflictingRepository(t);
  const result = fixture.run(['7'], { cwd: fixture.clone, env: { STUB_SIGNATURE: 'N' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not signed with a trusted key \(%G\? printed 'N'\); pushed nothing/);
  assert.equal(git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-parse', 'refs/heads/feature'), fixture.initialHead);
  assert.equal(calls(fixture, 'pr', 'merge').length, 0);
  assertCleanTemp(fixture);
});

test('a pull request that is no longer open stops at the first read', (t) => {
  const fixture = setup(t, { pr: { state: 'MERGED', mergeStateStatus: 'UNKNOWN' } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /#7 is MERGED, not OPEN/);
  assert.equal(calls(fixture, 'pr', 'view').length, 1);
});

test('usage errors exit 2 and --help exits 0', (t) => {
  const fixture = setup(t, {});
  for (const args of [[], ['seven'], ['7', '--union'], ['7', '--head', 'abc123'], ['7', '8']]) {
    assert.equal(fixture.run(args).status, 2, args.join(' '));
  }
  const help = fixture.run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--match-head-commit/);
  assert.equal(fixture.state().calls.length, 0);
});

test('the installer links agent-merge next to agent-scratch', (t) => {
  const home = workspace(t);
  const result = spawnSync('/bin/bash', [join(repository, 'scripts/install.sh'), '--agents'], {
    env: { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex') }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const target = join(home, '.local/bin/agent-merge');
  assert.equal(statSync(target).mode & 0o111, 0o111);
  assert.equal(spawnSync(target, ['--help'], { encoding: 'utf8' }).status, 0);
});
