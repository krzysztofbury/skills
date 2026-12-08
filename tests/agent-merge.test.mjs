import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const BASE_TIP = 'e'.repeat(40);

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
const realGit = (...a) => execFileSync(process.env.REAL_GIT, ['--git-dir', state.bare, ...a], { encoding: 'utf8' }).trim();
if (state.bare) {
  pr.headRefOid = realGit('rev-parse', 'refs/heads/' + pr.headRefName);
  if (pr.headRefOid !== state.initialHead && ['DIRTY', 'BEHIND'].includes(pr.mergeStateStatus)) pr.mergeStateStatus = 'CLEAN';
}
const [group, command] = args;
const findRun = (id) => [...Object.values(state.runs).flat(), ...(state.runsForPushedHead ?? [])].find((r) => String(r.id) === id);
const fields = (option('--json') ?? '').split(',');
const row = (object) => fields.map((field) => String(object[field] ?? '')).join('\t') + '\n';
let status = 0;
if (group === 'pr' && command === 'view') {
  process.stdout.write(row({ ...pr, mergeCommit: state.mergeCommit ?? '' }));
} else if (group === 'pr' && command === 'update-branch' && !state.bare) {
  pr.headRefOid = state.updatedHead;
  pr.mergeStateStatus = 'CLEAN';
} else if (group === 'pr' && command === 'update-branch') {
  // Writes the head the test asks for into the local "GitHub" remote.
  const old = pr.headRefOid;
  const tip = realGit('rev-parse', 'refs/heads/' + pr.baseRefName);
  const mergeTree = realGit('merge-tree', '--write-tree', old, tip).split('\n')[0];
  const commit = (tree, ...parents) => realGit('commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'Merge main into feature');
  const mode = state.update ?? 'github';
  let head = mode === 'uptodate' ? old : commit(mergeTree, old, tip);
  if (mode === 'tampered') head = commit(realGit('rev-parse', tip + '^{tree}'), old, tip);
  if (mode === 'stacked') head = commit(mergeTree, head);
  if (mode === 'raced' || mode === 'uptodate') process.stderr.write('! PR branch already up-to-date\n');
  realGit('update-ref', 'refs/heads/' + pr.headRefName, head);
  pr.headRefOid = head;
  pr.mergeStateStatus = 'CLEAN';
} else if (group === 'api') {
  const path = args.find((a) => a.startsWith('repos/'));
  let match;
  if ((match = path.match(/^repos\/acme\/widgets\/commits\/([0-9a-f]{40})$/)) && args.join(' ').includes('parents')) {
    const parents = state.bare ? realGit('rev-list', '--parents', '-n', '1', match[1]).split(' ').slice(1) : state.parents[match[1]] ?? [];
    process.stdout.write(parents.map((p) => p + '\n').join(''));
  } else if (match) {
    process.stdout.write((state.committerLogin ?? 'web-flow') + '\t' + String(state.verified ?? true) + '\n');
  } else if ((match = path.match(/^repos\/acme\/widgets\/git\/ref\/heads\/(.+)$/))) {
    process.stdout.write((state.bare ? realGit('rev-parse', 'refs/heads/' + match[1]) : state.baseTip) + '\n');
  } else {
    status = 64;
  }
} else if (group === 'run' && command === 'list') {
  const sha = option('--commit');
  const runs = state.runs[sha] ?? (state.runsForPushedHead && sha === pr.headRefOid && sha !== state.initialHead ? state.runsForPushedHead : []);
  process.stdout.write(runs.map((run) => row({ databaseId: run.id, status: run.status ?? 'completed', conclusion: run.status ? '' : run.conclusion })).join(''));
} else if (group === 'run' && command === 'view') {
  const run = findRun(args[2]);
  process.stdout.write(row({ status: 'completed', conclusion: run ? run.conclusion : '' }));
} else if (group === 'run' && command === 'watch') {
  const run = findRun(args[2]);
  if (state.moveHeadOnWatch) pr.headRefOid = state.moveHeadOnWatch;
  if (state.behindAfterWatch) pr.mergeStateStatus = 'BEHIND';
  status = run && run.conclusion === 'success' ? 0 : 1;
} else if (group === 'pr' && command === 'merge') {
  if (option('--match-head-commit') !== pr.headRefOid) {
    process.stderr.write('Head branch was modified. Review and try the merge again.\n');
    status = 1;
  } else {
    pr.state = 'MERGED';
    state.mergeCommit = state.squashCommit;
    if (state.localBranchDeleteFails) {
      process.stderr.write("failed to delete local branch feature: error: cannot delete branch 'feature' used by worktree\n");
      status = 1;
    }
  }
} else {
  process.stderr.write('stub gh: unexpected call ' + args.join(' ') + '\n');
  status = 64;
}
save();
process.exit(status);
`;

// A git wrapper that records calls, reports the signature status a test sets,
// can make removing a worktree fail, and runs the real git for the rest.
const STUB_GIT = '#!/bin/bash\n'
  + 'printf "%s\\n" "$*" >>"$STUB_GIT_LOG"\n'
  + 'for arg in "$@"; do [[ "$arg" == "--format=%G?" ]] && { printf "%s\\n" "$STUB_SIGNATURE"; exit 0; }; done\n'
  + 'if [[ -n "$STUB_FAIL_WORKTREE_REMOVE" && " $* " == *" worktree remove "* ]]; then exit 1; fi\n'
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
    calls: [], noise: false, runs: {}, parents: {}, baseTip: BASE_TIP, squashCommit: MERGE_COMMIT, ...state,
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
const mergedAt = (fixture) => calls(fixture, 'pr', 'merge').map((c) => c[c.indexOf('--match-head-commit') + 1]);

function assertCleanTemp(fixture) {
  assert.deepEqual(readdirSync(fixture.temp), []);
}

test('an up-to-date pull request merges at the head it waited on', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 11, conclusion: 'success' }, { id: 12, conclusion: 'success' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(fixture, 'run', 'watch').map((c) => c[2]), ['11', '12']);
  assert.ok(calls(fixture, 'run', 'watch').every((c) => c.includes('--exit-status')));
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
  assert.ok(calls(fixture, 'pr', 'merge')[0].includes('--squash') && calls(fixture, 'pr', 'merge')[0].includes('--delete-branch'));
  assert.equal(calls(fixture, 'pr', 'checks').length, 0);
  assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
  assert.match(result.stdout, new RegExp('Head: ' + SHA_A));
  assert.match(result.stdout, /Runs: 11 12/);
  assert.match(result.stdout, new RegExp('Merge commit: ' + MERGE_COMMIT));
  assertCleanTemp(fixture);
});

test('every gh call after the first read names the repository, so gh leaves the local checkout alone', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 13, conclusion: 'success' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 0, result.stderr);
  const [first, ...rest] = fixture.state().calls;
  assert.equal(first.includes('--repo'), false);
  assert.ok(rest.length > 0);
  for (const call of rest) assert.equal(call[call.indexOf('--repo') + 1], 'acme/widgets', call.join(' '));
});

test('gh hint noise on stderr does not reach the parsed head or run IDs', (t) => {
  const fixture = setup(t, { noise: true, runs: { [SHA_A]: [{ id: 21, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--repo', 'acme/widgets']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
  assert.match(result.stdout, /Runs: 21\n/);
});

test('--head stops a branch that is behind with UPDATE instead of updating it', (t) => {
  const fixture = setup(t, {
    pr: { mergeStateStatus: 'BEHIND' }, updatedHead: SHA_B, parents: { [SHA_B]: [SHA_A, BASE_TIP] },
    runs: { [SHA_B]: [{ id: 34, conclusion: 'success' }] },
  });
  for (const args of [['7', '--head', SHA_A], ['7', '--head', SHA_A, '--dry-run']]) {
    const result = fixture.run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /UPDATE: #7 is behind main/);
  }
  assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
});

test('--head stops with UPDATE when the base moves while checks run', (t) => {
  const fixture = setup(t, { behindAfterWatch: true, runs: { [SHA_A]: [{ id: 35, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /UPDATE: #7 is behind main/);
  assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
});

test('--head with --update merges exactly the update merge of the approved head', (t) => {
  const fixture = behindRepository(t);
  const result = fixture.run(['7', '--head', fixture.initialHead, '--update'], { cwd: fixture.clone });
  assert.equal(result.status, 0, result.stderr);
  const head = fixture.remoteHead();
  assert.equal(fixture.remote('rev-parse', head + '^1'), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), [head]);
});

test('a pull request from a fork is refused on every path', (t) => {
  for (const mergeStateStatus of ['CLEAN', 'BEHIND']) {
    const fixture = setup(t, {
      pr: { mergeStateStatus, isCrossRepository: true }, updatedHead: SHA_B, parents: { [SHA_B]: [SHA_A, BASE_TIP] },
      runs: { [SHA_A]: [{ id: 37, conclusion: 'success' }], [SHA_B]: [{ id: 38, conclusion: 'success' }] },
    });
    const result = fixture.run(['7']);
    assert.equal(result.status, 1, mergeStateStatus);
    assert.match(result.stderr, /comes from a fork/);
    assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
    assert.deepEqual(mergedAt(fixture), []);
  }
});

test('a failing check stops before the merge', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 41, conclusion: 'success' }, { id: 42, conclusion: 'failure' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checks failed on a{40}: run 42; not merged/);
  assert.deepEqual(mergedAt(fixture), []);
  assertCleanTemp(fixture);
});

test('a head that moves while checks run stops before the merge', (t) => {
  const fixture = setup(t, { moveHeadOnWatch: SHA_C, runs: { [SHA_A]: [{ id: 51, conclusion: 'success' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /head moved from a{40} to c{40}/);
  assert.deepEqual(mergedAt(fixture), []);
});

test('--head refuses a pull request whose head is not the approved one', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 61, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_B]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not the expected b{40}/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
});

test('a merge that gh reports as failed after the pull request merged is read back as merged', (t) => {
  const fixture = setup(t, { localBranchDeleteFails: true, runs: { [SHA_A]: [{ id: 62, conclusion: 'success' }] } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp('Merge commit: ' + MERGE_COMMIT));
  assert.match(result.stderr, /gh pr merge exited non-zero, but #7 is MERGED/);
});

test('--dry-run reports the merge it would make and changes nothing', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 71, conclusion: 'success' }, { id: 72, status: 'in_progress' }] } });
  const result = fixture.run(['7', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would merge #7 at a{40} after runs 71 72/);
  assert.match(result.stdout, /Still running: 72/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
  const behind = setup(t, { pr: { mergeStateStatus: 'BEHIND' }, updatedHead: SHA_B });
  const plan = behind.run(['7', '--dry-run']);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /Would run gh pr update-branch 7/);
  assert.equal(calls(behind, 'pr', 'update-branch').length, 0);
});

test('--dry-run exits 1 when a run on the head failed', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 73, conclusion: 'success' }, { id: 74, conclusion: 'failure' }] } });
  const result = fixture.run(['7', '--dry-run']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checks failed on a{40}: run 74/);
  assert.doesNotMatch(result.stdout, /Would merge/);
});

test('a skipped or neutral run passes the same way in a dry run and a real run', (t) => {
  const runs = { [SHA_A]: [{ id: 75, conclusion: 'skipped' }, { id: 76, conclusion: 'neutral' }, { id: 77, conclusion: 'success' }] };
  const dry = setup(t, { runs });
  const plan = dry.run(['7', '--dry-run']);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /Would merge #7 at a{40} after runs 75 76 77/);
  const real = setup(t, { runs });
  const result = real.run(['7']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(real), [SHA_A]);
  const failed = setup(t, { runs: { [SHA_A]: [{ id: 78, conclusion: 'cancelled' }] } });
  assert.equal(failed.run(['7', '--dry-run']).status, 1);
  assert.equal(failed.run(['7']).status, 1);
  assert.deepEqual(mergedAt(failed), []);
});

function git(env, cwd, ...args) {
  const result = spawnSync(realGit, args, { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
  return result.stdout.trim();
}

// Builds a local "GitHub" remote whose feature branch conflicts with main.
function conflictingRepository(t, { alsoConflict = false, featureAttributes = null, featureAttributesPath = '.gitattributes', appPath = 'app.txt', mainAttributes = null } = {}) {
  const fixture = setup(t, {});
  const { directory, env } = fixture;
  const bare = join(directory, 'remote/acme/widgets.git');
  const clone = join(directory, 'clone');
  git(env, directory, 'init', '--quiet', '--bare', bare);
  git(env, directory, 'clone', '--quiet', bare, clone);
  const changelog = (entry) => '# Changelog\n\n' + entry + '## [1.0.0]\n\n- First release.\n';
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog(''));
  mkdirSync(dirname(join(clone, appPath)), { recursive: true });
  writeFileSync(join(clone, appPath), 'version one\n');
  git(env, clone, 'add', 'CHANGELOG.md', appPath);
  git(env, clone, 'commit', '--quiet', '-m', 'Start');
  git(env, clone, 'push', '--quiet', 'origin', 'HEAD:main');
  git(env, clone, 'switch', '--quiet', '-c', 'feature');
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog('## [1.2.0]\n\n- Feature entry.\n\n'));
  if (alsoConflict) writeFileSync(join(clone, appPath), 'feature version\n');
  if (featureAttributes) {
    writeFileSync(join(clone, featureAttributesPath), featureAttributes);
    git(env, clone, 'add', featureAttributesPath);
  }
  git(env, clone, 'commit', '--quiet', '-am', 'Add feature');
  git(env, clone, 'push', '--quiet', 'origin', 'feature');
  git(env, clone, 'switch', '--quiet', 'main');
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog('## [1.1.0]\n\n- Main entry.\n\n'));
  if (alsoConflict) writeFileSync(join(clone, appPath), 'main version\n');
  if (mainAttributes) {
    writeFileSync(join(clone, '.gitattributes'), mainAttributes);
    git(env, clone, 'add', '.gitattributes');
  }
  git(env, clone, 'commit', '--quiet', '-am', 'Add main change');
  git(env, clone, 'push', '--quiet', 'origin', 'main');
  if (mainAttributes) {
    git(env, clone, 'switch', '--quiet', 'feature');
    git(env, clone, 'merge', '--quiet', '--no-edit', '-X', 'ours', 'main');
    writeFileSync(join(clone, 'app.txt'), 'feature version\n');
    git(env, clone, 'commit', '--quiet', '-am', 'Change app on feature');
    git(env, clone, 'push', '--quiet', 'origin', 'feature');
    git(env, clone, 'switch', '--quiet', 'main');
    writeFileSync(join(clone, 'app.txt'), 'main version again\n');
    git(env, clone, 'commit', '--quiet', '-am', 'Change app on main');
    git(env, clone, 'push', '--quiet', 'origin', 'main');
  }
  const initialHead = git(env, clone, 'rev-parse', 'feature');
  const state = JSON.parse(readFileSync(env.STUB_STATE, 'utf8'));
  Object.assign(state, { bare, initialHead, runsForPushedHead: [{ id: 81, conclusion: 'success' }] });
  state.pr.mergeStateStatus = 'DIRTY';
  writeFileSync(env.STUB_STATE, JSON.stringify(state));
  const remoteHead = () => git(env, directory, '--git-dir', bare, 'rev-parse', 'refs/heads/feature');
  return { ...fixture, bare, clone, initialHead, remoteHead };
}

// Builds a local "GitHub" remote whose feature branch is behind main, without a conflict.
function behindRepository(t, state = {}) {
  const fixture = setup(t, {});
  const { directory, env } = fixture;
  const bare = join(directory, 'remote/acme/widgets.git');
  const clone = join(directory, 'clone');
  git(env, directory, 'init', '--quiet', '--bare', bare);
  git(env, directory, 'clone', '--quiet', bare, clone);
  writeFileSync(join(clone, 'app.txt'), 'version one\n');
  git(env, clone, 'add', 'app.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Start');
  git(env, clone, 'push', '--quiet', 'origin', 'HEAD:main');
  git(env, clone, 'switch', '--quiet', '-c', 'feature');
  writeFileSync(join(clone, 'feature.txt'), 'feature\n');
  git(env, clone, 'add', 'feature.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Add feature');
  git(env, clone, 'push', '--quiet', 'origin', 'feature');
  git(env, clone, 'switch', '--quiet', 'main');
  writeFileSync(join(clone, 'other.txt'), 'main\n');
  git(env, clone, 'add', 'other.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Add main change');
  git(env, clone, 'push', '--quiet', 'origin', 'main');
  const initialHead = git(env, clone, 'rev-parse', 'feature');
  const current = JSON.parse(readFileSync(env.STUB_STATE, 'utf8'));
  Object.assign(current, { bare, initialHead, runsForPushedHead: [{ id: 91, conclusion: 'success' }] }, state);
  current.pr.mergeStateStatus = 'BEHIND';
  writeFileSync(env.STUB_STATE, JSON.stringify(current));
  const remote = (...args) => git(env, directory, '--git-dir', bare, ...args);
  return { ...fixture, bare, clone, initialHead, remote, remoteHead: () => remote('rev-parse', 'refs/heads/feature') };
}

test('a branch that is only behind is updated by GitHub, then merged at its new head', (t) => {
  const fixture = behindRepository(t);
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 0, result.stderr);
  const head = fixture.remoteHead();
  assert.equal(fixture.remote('rev-list', '--parents', '-n', '1', head), [head, fixture.initialHead, fixture.remote('rev-parse', 'main')].join(' '));
  assert.equal(calls(fixture, 'pr', 'update-branch').length, 1);
  assert.deepEqual(calls(fixture, 'run', 'watch').map((c) => c[2]), ['91']);
  assert.deepEqual(mergedAt(fixture), [head]);
  assert.doesNotMatch(fixture.gitLog(), /push|rebase/);
});

test('a head after update-branch that is not the update merge itself stops before the merge', (t) => {
  const fixture = behindRepository(t, { update: 'stacked' });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not the update merge of [0-9a-f]{40} and main at [0-9a-f]{40}/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
});

test('an update merge whose content is not the plain merge of its parents stops before the merge', (t) => {
  const fixture = behindRepository(t, { update: 'tampered' });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not hold the plain merge of [0-9a-f]{40} and [0-9a-f]{40}/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
});

test('an update merge that GitHub did not commit and sign stops before the merge', (t) => {
  for (const state of [{ committerLogin: 'someone' }, { verified: false }]) {
    const fixture = behindRepository(t, state);
    const result = fixture.run(['7'], { cwd: fixture.clone });
    assert.equal(result.status, 1, JSON.stringify(state));
    assert.match(result.stderr, /was not committed and signed by GitHub/);
    assert.equal(calls(fixture, 'run', 'watch').length, 0);
    assert.deepEqual(mergedAt(fixture), []);
  }
});

test('a head pushed while gh pr update-branch reports the branch up to date stops before the merge', (t) => {
  const fixture = behindRepository(t, { update: 'raced' });
  const result = fixture.run(['7', '--head', fixture.initialHead, '--update'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /head moved from [0-9a-f]{40} to [0-9a-f]{40} before GitHub could update it/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.deepEqual(mergedAt(fixture), []);
});

test('an update-branch that finds the branch up to date merges the unchanged head', (t) => {
  const fixture = behindRepository(t, { update: 'uptodate' });
  const state = fixture.state();
  state.runs = { [fixture.initialHead]: [{ id: 92, conclusion: 'success' }] };
  writeFileSync(fixture.env.STUB_STATE, JSON.stringify(state));
  const result = fixture.run(['7', '--head', fixture.initialHead, '--update'], { cwd: fixture.clone });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), [fixture.initialHead]);
});

test('a CHANGELOG-only conflict is merged by keeping both sides, signed, pushed and merged', (t) => {
  const fixture = conflictingRepository(t);
  const first = fixture.run(['7', '--dry-run'], { cwd: fixture.clone });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Would push merge commit [0-9a-f]{40} of main into feature \(union-resolved: CHANGELOG.md\)/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);

  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 0, result.stderr);
  const head = fixture.remoteHead();
  assert.notEqual(head, fixture.initialHead);
  assert.equal(git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-list', '--parents', '-n', '1', head).split(' ').length, 3);
  const merged = git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'show', head + ':CHANGELOG.md');
  const order = ['## [1.2.0]', '- Feature entry.', '## [1.1.0]', '- Main entry.', '## [1.0.0]'].map((line) => merged.indexOf(line));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), merged);
  assert.doesNotMatch(merged, /^(<<<<<<<|=======|>>>>>>>)/m);
  assert.deepEqual(mergedAt(fixture), [head]);
  assert.match(result.stdout, /Runs: 81/);
  const gitCalls = fixture.gitLog().split('\n').map((line) => line.replace(/^-C \S+ /, ''));
  assert.deepEqual(gitCalls.filter((line) => line.startsWith('push')), ['push --quiet origin HEAD:refs/heads/feature']);
  assert.equal(gitCalls.filter((line) => line.startsWith('rebase')).length, 0);
  assert.match(result.stderr, /union-resolved CHANGELOG.md/);
  assert.equal(git(fixture.env, fixture.clone, 'worktree', 'list').split('\n').length, 1);
  assertCleanTemp(fixture);
});

test('--head refuses a conflicted pull request with UPDATE unless --update is given', (t) => {
  const fixture = conflictingRepository(t);
  const refused = fixture.run(['7', '--head', fixture.initialHead], { cwd: fixture.clone });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /UPDATE: #7 conflicts with main/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  const updated = fixture.run(['7', '--head', fixture.initialHead, '--update'], { cwd: fixture.clone });
  assert.equal(updated.status, 0, updated.stderr);
  const head = fixture.remoteHead();
  assert.equal(git(fixture.env, fixture.directory, '--git-dir', fixture.bare, 'rev-parse', head + '^1'), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), [head]);
});

test('a conflict outside the union files aborts, names the files and pushes nothing', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /conflicts outside the union files: app.txt;/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), []);
  assert.doesNotMatch(fixture.gitLog(), /push|rebase/);
  assert.equal(git(fixture.env, fixture.clone, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(fixture.env, fixture.clone, 'status', '--porcelain'), '');
  assertCleanTemp(fixture);
});

test('a .gitattributes merge driver added by the pull request cannot turn a conflict into a clean merge', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true, featureAttributes: '* merge=union\n' });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /#7 changes \.gitattributes/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), []);
  assertCleanTemp(fixture);
});

test('a .gitattributes file under a non-ASCII directory cannot slip past the check', (t) => {
  const fixture = conflictingRepository(t, {
    alsoConflict: true, appPath: 'dé/app.txt', featureAttributes: '* merge=union\n', featureAttributesPath: 'dé/.gitattributes',
  });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /#7 changes \.gitattributes \(dé\/\.gitattributes\)/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), []);
});

test('a conflict in a non-ASCII path is named as it is', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true, appPath: 'dé/app.txt' });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /conflicts outside the union files: dé\/app\.txt;/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
});

test('a merge attribute on a path both sides changed stops unless the tool resolves it itself', (t) => {
  const fixture = conflictingRepository(t, { mainAttributes: 'app.txt merge=union\n' });
  const result = fixture.run(['7'], { cwd: fixture.clone });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /merge attributes on paths both sides changed: app.txt/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), []);
});

test('an unsigned merge commit is never pushed', (t) => {
  const fixture = conflictingRepository(t);
  const result = fixture.run(['7'], { cwd: fixture.clone, env: { STUB_SIGNATURE: 'N' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not signed with a trusted key \(%G\? printed 'N'\); pushed nothing/);
  assert.equal(fixture.remoteHead(), fixture.initialHead);
  assert.deepEqual(mergedAt(fixture), []);
  assertCleanTemp(fixture);
});

test('cleanup removes only its own worktree and reports one it cannot remove', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true });
  const other = join(fixture.directory, 'other-worktree');
  git(fixture.env, fixture.clone, 'worktree', 'add', '--quiet', '--detach', other, 'main');
  renameSync(other, other + '-moved');
  const result = fixture.run(['7'], { cwd: fixture.clone, env: { STUB_FAIL_WORKTREE_REMOVE: '1' } });
  assert.match(git(fixture.env, fixture.clone, 'worktree', 'list', '--porcelain'), new RegExp('worktree ' + other + '\n'));
  assert.doesNotMatch(fixture.gitLog(), /worktree prune/);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Worktree retained, remove it with: git worktree remove --force /);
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
  for (const args of [[], ['seven'], ['7', '--union'], ['7', '--head', 'abc123'], ['7', '8'], ['7', '--update']]) {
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
