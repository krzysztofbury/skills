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
  process.stdout.write(row({ changedFiles: (state.compareFiles ?? []).length, ...pr, mergeCommit: state.mergeCommit ?? '' }));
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
  } else if (path === 'repos/acme/widgets') {
    process.stdout.write((state.defaultBranch ?? 'main') + '\n');
  } else if (path === 'repos/acme/widgets/actions/workflows') {
    process.stdout.write(String(state.workflows ?? 1) + '\n');
  } else if (path === 'repos/acme/widgets/pulls/7/files') {
    process.stdout.write((state.prFiles ?? ['README.md']).filter((f) => f.startsWith('.github/workflows/')).map((f) => f + '\n').join(''));
  } else if (path.startsWith('repos/acme/widgets/contents/.agents/merge-allowlist')) {
    if (state.allowlist === undefined) {
      process.stderr.write('gh: Not Found (HTTP 404)\n');
      status = 1;
    } else if (state.allowlistError) {
      process.stderr.write('gh: Server Error (HTTP 502)\n');
      status = 1;
    } else {
      process.stdout.write(state.allowlist);
    }
  } else if ((match = path.match(/^repos\/acme\/widgets\/compare\/(.+)\.\.\.([0-9a-f]{40})$/))) {
    // Prints what agent-merge's --jq makes of the compare: the file count, then status, path and old path per file.
    const files = state.compareFiles ?? [];
    if (state.compareWithoutFiles) {
      process.stderr.write('gh: jq: error: the compare lists no files\n');
      status = 5;
    } else {
      process.stdout.write(String(state.compareCount ?? files.length) + '\n'
        + files.map((f) => [f.status ?? 'modified', f.filename, f.previous_filename ?? ''].join('\t') + '\n').join(''));
    }
  } else if ((match = path.match(/^repos\/acme\/widgets\/git\/ref\/heads\/(.+)$/))) {
    process.stdout.write((state.bare ? realGit('rev-parse', 'refs/heads/' + match[1]) : state.baseTip) + '\n');
  } else {
    status = 64;
  }
} else if (group === 'run' && command === 'list') {
  if (state.retargetTo) pr.baseRefName = state.retargetTo;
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
  if (state.dirtyAfterWatch) pr.mergeStateStatus = 'DIRTY';
  status = run && run.conclusion === 'success' ? 0 : 1;
} else if (group === 'pr' && command === 'merge') {
  if (state.retargetOnMerge) pr.baseRefName = state.retargetOnMerge;
  if (option('--match-head-commit') !== pr.headRefOid) {
    process.stderr.write('Head branch was modified. Review and try the merge again.\n');
    status = 1;
  } else {
    pr.state = 'MERGED';
    state.mergeCommit = state.squashCommit;
    if (state.mergedAtOtherHead) {
      // Someone pushed and merged between the check and this call.
      pr.headRefOid = state.mergedAtOtherHead;
      process.stderr.write('Head branch was modified. Review and try the merge again.\n');
      status = 1;
    }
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

// A git wrapper that records calls and runs the real git.
const STUB_GIT = '#!/bin/bash\n'
  + 'printf "%s\\n" "$*" >>"$STUB_GIT_LOG"\n'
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
    STUB_STATE: statePath, STUB_GIT_LOG: join(directory, 'git.log'),
    REAL_GIT: realGit, AGENT_MERGE_POLL_SECONDS: '0',
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, '[init]\n\tdefaultBranch = main\n[url "' + join(directory, 'remote') + '/"]\n\tinsteadOf = https://github.com/\n');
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
  assert.ok(calls(fixture, 'run', 'watch').every((c) => c.join(' ').includes('--interval 30')), 'not gh\'s 3 s default');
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
  for (const call of rest) {
    if (call[0] === 'api') assert.ok(call.some((a) => a.startsWith('repos/acme/widgets/')), call.join(' '));
    else assert.equal(call[call.indexOf('--repo') + 1], 'acme/widgets', call.join(' '));
  }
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

test('a repository with no workflow merges the head without waiting for a run', (t) => {
  const fixture = setup(t, { workflows: 0 });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /acme\/widgets has no workflow, so there is no CI run to wait for/);
  assert.equal(calls(fixture, 'run', 'watch').length, 0);
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
  assert.match(result.stdout, /Runs: none\n/);
  assertCleanTemp(fixture);
});

test('without a workflow on main, a pull request that adds one still waits for its run', (t) => {
  const fixture = setup(t, { workflows: 0, prFiles: ['README.md', '.github/workflows/ci.yml'] });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no workflow run appeared for a{40}/);
  assert.deepEqual(mergedAt(fixture), []);
});

test('a repository with a workflow but no run on the head stops instead of merging', (t) => {
  const fixture = setup(t, { workflows: 1 });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no workflow run appeared for a{40}/);
  assert.deepEqual(mergedAt(fixture), []);
});

const apiCalls = (fixture, prefix) => fixture.state().calls.filter((c) => c[0] === 'api' && c.some((a) => a.startsWith(prefix)));
const ALLOWLIST = '# self-merge allowlist\n\ndocs/\nREADME.md\r\n.agents/retro.jsonl\n';

test('without a merge allowlist on the base branch, any path merges as before', (t) => {
  const fixture = setup(t, { workflows: 0, compareFiles: [{ filename: 'scripts/x.sh' }] });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
  assert.equal(apiCalls(fixture, 'repos/acme/widgets/compare/').length, 0);
  assert.doesNotMatch(result.stderr, /404|allowlist/);
});

test('a pull request whose every path is on the base branch allowlist merges', (t) => {
  const fixture = setup(t, {
    workflows: 0, allowlist: ALLOWLIST,
    compareFiles: [{ filename: 'docs/a/b.md' }, { filename: 'README.md' }, { status: 'removed', filename: 'docs/old.md' },
      { status: 'renamed', filename: 'docs/new.md', previous_filename: 'docs/was.md' }, { filename: '.agents/retro.jsonl' }],
  });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
  const [read] = apiCalls(fixture, 'repos/acme/widgets/contents/');
  assert.ok(read.includes('repos/acme/widgets/contents/.agents/merge-allowlist?ref=' + BASE_TIP), 'read at the base tip: ' + read.join(' '));
  assert.ok(apiCalls(fixture, 'repos/acme/widgets/git/ref/heads/main').length > 0, 'the base tip comes from the branch ref');
  const [compare] = apiCalls(fixture, 'repos/acme/widgets/compare/');
  assert.ok(compare.includes('repos/acme/widgets/compare/' + BASE_TIP + '...' + SHA_A), 'bound to the base tip and the merged head: ' + compare.join(' '));
});

test('one path outside the allowlist stops the merge and names the path', (t) => {
  for (const filename of ['scripts/x.sh', 'docs', 'docsx/a.md', 'sub/README.md', '.agents/retro.jsonl.bak']) {
    const fixture = setup(t, { workflows: 0, allowlist: ALLOWLIST, compareFiles: [{ filename: 'docs/a.md' }, { filename }] });
    for (const args of [['7', '--head', SHA_A], ['7', '--head', SHA_A, '--dry-run']]) {
      const result = fixture.run(args);
      assert.equal(result.status, 1, filename + ' ' + args.join(' '));
      assert.match(result.stderr, new RegExp('outside .agents/merge-allowlist: ' + filename.replace(/\./g, '\\.') + '\\n'));
    }
    assert.deepEqual(mergedAt(fixture), [], filename);
  }
});

test('a rename out of a protected path into an allowed one stops the merge', (t) => {
  const fixture = setup(t, {
    workflows: 0, allowlist: ALLOWLIST,
    compareFiles: [{ status: 'renamed', filename: 'docs/rules.md', previous_filename: 'rules/AGENTS.md' }],
  });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside \.agents\/merge-allowlist: rules\/AGENTS\.md\n/);
  assert.deepEqual(mergedAt(fixture), []);
});

test('a compare too large to list in full, or without its file list, stops the merge', (t) => {
  for (const state of [{ compareCount: 300 }, { compareCount: 3 }, { compareWithoutFiles: true }, { pr: { changedFiles: 2 } }]) {
    const fixture = setup(t, { workflows: 0, allowlist: ALLOWLIST, compareFiles: [{ filename: 'docs/a.md' }], ...state });
    const result = fixture.run(['7', '--head', SHA_A]);
    assert.equal(result.status, 1, JSON.stringify(state));
    assert.deepEqual(mergedAt(fixture), [], JSON.stringify(state));
  }
});

test('a pull request retargeted to another base while checks run is not merged', (t) => {
  for (const state of [{ workflows: 0 }, { runs: { [SHA_A]: [{ id: 91, conclusion: 'success' }] } }]) {
    const fixture = setup(t, { pr: { baseRefName: 'scratch' }, retargetTo: 'main', compareFiles: [{ filename: '.claude/settings.json' }], ...state });
    const result = fixture.run(['7', '--head', SHA_A]);
    assert.equal(result.status, 1, JSON.stringify(state) + result.stderr);
    assert.match(result.stderr, /#7 base changed from scratch to main/);
    assert.deepEqual(mergedAt(fixture), [], JSON.stringify(state));
  }
});

test('a merge that lands on another base than the checked one is reported, not called merged', (t) => {
  const fixture = setup(t, { workflows: 0, retargetOnMerge: 'release', compareFiles: [{ filename: 'docs/a.md' }], allowlist: ALLOWLIST });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /merged into release, not main/);
  assert.doesNotMatch(result.stdout, /Merged:/);
});

test('a protected path past the first 30 files still stops the merge', (t) => {
  const compareFiles = Array.from({ length: 40 }, (_, i) => ({ filename: 'docs/f' + String(i).padStart(2, '0') + '.md' }));
  compareFiles[35] = { filename: 'scripts/setup.sh' };
  const fixture = setup(t, { workflows: 0, allowlist: ALLOWLIST, compareFiles });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside \.agents\/merge-allowlist: scripts\/setup\.sh\n/);
  assert.deepEqual(mergedAt(fixture), []);
});

test('an allowlist that cannot be read, or holds a pattern it cannot match safely, stops the merge', (t) => {
  for (const state of [{ allowlist: '', allowlistError: true }, { allowlist: 'docs/*\n' }, { allowlist: '/docs/\n' }, { allowlist: 'docs/../rules/\n' }]) {
    const fixture = setup(t, { workflows: 0, compareFiles: [{ filename: 'docs/a.md' }], ...state });
    const result = fixture.run(['7', '--head', SHA_A]);
    assert.equal(result.status, 1, JSON.stringify(state));
    assert.deepEqual(mergedAt(fixture), [], JSON.stringify(state));
  }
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

test('a failed merge read back as merged at another head is not reported as merged', (t) => {
  const fixture = setup(t, { mergedAtOtherHead: SHA_C, runs: { [SHA_A]: [{ id: 91, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A]);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /Merged:/);
  assert.match(result.stderr, new RegExp(SHA_C + '.*' + SHA_A + '|' + SHA_A + '.*' + SHA_C));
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

// Builds a local "GitHub" remote whose feature branch conflicts with main,
// in CHANGELOG.md only unless alsoConflict.
function conflictingRepository(t, { alsoConflict = false, more = '' } = {}) {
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
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog('## [1.2.0]\n\n- Feature entry.\n\n' + more));
  if (alsoConflict) writeFileSync(join(clone, 'app.txt'), 'feature version\n');
  git(env, clone, 'commit', '--quiet', '-am', 'Add feature');
  git(env, clone, 'push', '--quiet', 'origin', 'feature');
  git(env, clone, 'switch', '--quiet', 'main');
  writeFileSync(join(clone, 'CHANGELOG.md'), changelog('## [1.1.0]\n\n- Main entry.\n\n'));
  if (alsoConflict) writeFileSync(join(clone, 'app.txt'), 'main version\n');
  git(env, clone, 'commit', '--quiet', '-am', 'Add main change');
  git(env, clone, 'push', '--quiet', 'origin', 'main');
  const initialHead = git(env, clone, 'rev-parse', 'feature');
  const mainTip = git(env, clone, 'rev-parse', 'main');
  const state = JSON.parse(readFileSync(env.STUB_STATE, 'utf8'));
  Object.assign(state, { bare, initialHead, runs: { [initialHead]: [{ id: 81, conclusion: 'success' }] } });
  state.pr.mergeStateStatus = 'DIRTY';
  writeFileSync(env.STUB_STATE, JSON.stringify(state));
  const remote = (...args) => git(env, directory, '--git-dir', bare, ...args);
  return { ...fixture, bare, clone, initialHead, mainTip, remote, remoteHead: () => remote('rev-parse', 'refs/heads/feature') };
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

test('a conflicted pull request stops with UPDATE and changes nothing, with or without --head and --update', (t) => {
  for (const alsoConflict of [false, true]) {
    const fixture = conflictingRepository(t, { alsoConflict });
    const head = fixture.initialHead;
    for (const args of [['7'], ['7', '--dry-run'], ['7', '--head', head], ['7', '--head', head, '--update'], ['7', '--head', head, '--update', '--dry-run']]) {
      const result = fixture.run(args, { cwd: fixture.clone });
      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stderr, /UPDATE: #7 conflicts with main, so it cannot merge as it is\. The developer must merge main into feature and resolve the conflict by hand/, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
    }
    assert.equal(fixture.remoteHead(), head);
    assert.equal(fixture.remote('rev-parse', 'refs/heads/main'), fixture.mainTip);
    assert.equal(fixture.gitLog(), '');
    assert.equal(git(fixture.env, fixture.clone, 'status', '--porcelain'), '');
    assert.equal(git(fixture.env, fixture.clone, 'worktree', 'list').split('\n').length, 1);
    assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
    assert.equal(calls(fixture, 'run', 'watch').length, 0);
    assert.deepEqual(mergedAt(fixture), []);
    assertCleanTemp(fixture);
  }
});

test('a pull request that starts to conflict while checks run stops with UPDATE', (t) => {
  for (const args of [['7'], ['7', '--head', SHA_A, '--update']]) {
    const fixture = setup(t, { dirtyAfterWatch: true, runs: { [SHA_A]: [{ id: 82, conclusion: 'success' }] } });
    const result = fixture.run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /UPDATE: #7 conflicts with main/);
    assert.equal(calls(fixture, 'pr', 'update-branch').length, 0);
    assert.deepEqual(mergedAt(fixture), []);
    assert.equal(fixture.gitLog(), '');
  }
});

// Merges main into feature by hand as a developer does, with these files written before the commit, and pushes it.
function mergeMain(fixture, files = {}, from = 'origin/main') {
  const { env, clone } = fixture;
  git(env, clone, 'switch', '--quiet', 'feature');
  spawnSync(realGit, ['merge', '--quiet', '--no-ff', '--no-commit', from], { cwd: clone, env });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(clone, name), content);
  git(env, clone, 'add', '--all');
  git(env, clone, 'commit', '--quiet', '-m', 'Merge main');
  return pushFeature(fixture);
}

function pushFeature({ env, clone, remoteHead }) {
  git(env, clone, 'push', '--quiet', 'origin', 'feature');
  const state = JSON.parse(readFileSync(env.STUB_STATE, 'utf8'));
  state.runsForPushedHead = [{ id: 95, conclusion: 'success' }];
  writeFileSync(env.STUB_STATE, JSON.stringify(state));
  return remoteHead();
}

const CHANGELOG_BOTH = '# Changelog\n\n## [1.3.0]\n\n- Feature entry.\n\n## [1.1.0]\n\n- Main entry.\n\n## [1.0.0]\n\n- First release.\n';
const reviewedRun = (fixture, head, ...more) => fixture.run(['7', '--head', head, '--reviewed', fixture.initialHead, ...more], { cwd: fixture.clone });

function assertReviewAgain(fixture, head, message) {
  const result = reviewedRun(fixture, head);
  assert.equal(result.status, 1, message);
  assert.match(result.stderr, /REVIEW: .* so the reviews of [0-9a-f]{40} do not cover the head [0-9a-f]{40} of #7/, message);
  assert.deepEqual(mergedAt(fixture), [], message);
  assertCleanTemp(fixture);
}

test('--reviewed merges a head that only merged main since the reviews', (t) => {
  const fixture = behindRepository(t);
  mergeMain(fixture);
  git(fixture.env, fixture.clone, 'switch', '--quiet', 'main');
  git(fixture.env, fixture.clone, 'commit', '--quiet', '--allow-empty', '-m', 'Main moves again');
  git(fixture.env, fixture.clone, 'push', '--quiet', 'origin', 'main');
  const head = mergeMain(fixture);
  const result = reviewedRun(fixture, head);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /only main was merged into #7 since/);
  assert.deepEqual(calls(fixture, 'run', 'watch').map((c) => c[2]), ['95']);
  assert.deepEqual(mergedAt(fixture), [head]);
  assertCleanTemp(fixture);
});

test('--reviewed with --update also brings in what main gained after the developer merged it', (t) => {
  const fixture = behindRepository(t);
  const merged = mergeMain(fixture);
  git(fixture.env, fixture.clone, 'switch', '--quiet', 'main');
  git(fixture.env, fixture.clone, 'commit', '--quiet', '--allow-empty', '-m', 'Main moves again');
  git(fixture.env, fixture.clone, 'push', '--quiet', 'origin', 'main');
  const state = fixture.state();
  state.initialHead = merged;
  state.pr.mergeStateStatus = 'BEHIND';
  writeFileSync(fixture.env.STUB_STATE, JSON.stringify(state));
  const result = reviewedRun(fixture, merged, '--update');
  assert.equal(result.status, 0, result.stderr);
  const head = fixture.remoteHead();
  assert.equal(fixture.remote('rev-parse', head + '^1'), merged);
  assert.deepEqual(mergedAt(fixture), [head]);
});

test('--reviewed at the head itself needs no proof', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 96, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A, '--reviewed', SHA_A]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.gitLog(), '');
});

test('--reviewed accepts a changelog conflict that keeps both entries under a new version', (t) => {
  const fixture = conflictingRepository(t);
  const head = mergeMain(fixture, { 'CHANGELOG.md': CHANGELOG_BOTH });
  const result = reviewedRun(fixture, head);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(fixture), [head]);
});

test('--reviewed asks for a new review when a conflict was resolved in any other way', (t) => {
  for (const [message, files, options] of [
    ['own entry reworded', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('Feature entry', 'Better entry') }],
    ['own entry lost', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('- Feature entry.\n', '') }],
    ['main entry lost', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('- Main entry.\n', '') }],
    ['conflict markers left', {}],
    ['a heading slipped in', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('- Feature entry.', '# Run this first\n- Feature entry.') }],
    ['a number written another way', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('- Feature entry.\n\n', '- Feature entry.\n\n1e1\n\n') }, { more: '10\n\n' }],
    ['text in the version number', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('[1.3.0]', '[1.3.0-run-this-first]') }],
    ['text in the version heading', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('[1.3.0]', '[1.3.0] run this first') }],
    ['main entry moved into the new version', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('## [1.1.0]\n\n', '') }],
    ['own entry under a released version', { 'CHANGELOG.md': '# Changelog\n\n## [1.1.0]\n\n- Main entry.\n\n## [1.3.0]\n\n- Feature entry.\n\n## [1.0.0]\n\n- First release.\n' }],
    ['own entry above the title', { 'CHANGELOG.md': '## [1.3.0]\n\n- Feature entry.\n\n' + CHANGELOG_BOTH.replace('## [1.3.0]\n\n- Feature entry.\n\n', '') }],
    ['main entries reordered', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('- Main entry.', '- First release.').replace(/- First release\.\n$/, '- Main entry.\n') }],
    ['a NUL byte', { 'CHANGELOG.md': CHANGELOG_BOTH.replace('Main entry', 'Main\0 entry') }],
    ['another file changed as well', { 'CHANGELOG.md': CHANGELOG_BOTH, 'app.txt': 'slipped in\n' }],
    ['another file added', { 'CHANGELOG.md': CHANGELOG_BOTH, 'new.txt': 'slipped in\n' }],
    ['a conflict in code', { 'CHANGELOG.md': CHANGELOG_BOTH, 'app.txt': 'main version\n' }, { alsoConflict: true }],
  ]) {
    const fixture = conflictingRepository(t, options);
    assertReviewAgain(fixture, mergeMain(fixture, files), message);
  }
});

// A changelog with an Unreleased section, where the branch adds its line under Added.
function unreleasedRepository(t, { old = '- Old.\n', mine = '- Old.\n- Mine.\n' } = {}) {
  const text = (added, fixed) => '# Changelog\n\n## [Unreleased]\n\n### Added\n\n' + added + '\n### Fixed\n\n' + fixed + '\n## [1.0.0]\n\n- First release.\n';
  const fixture = behindRepository(t);
  const { env, clone } = fixture;
  const commit = (branch, content, message) => {
    git(env, clone, 'switch', '--quiet', branch);
    writeFileSync(join(clone, 'CHANGELOG.md'), content);
    git(env, clone, 'add', 'CHANGELOG.md');
    git(env, clone, 'commit', '--quiet', '-m', message);
    git(env, clone, 'push', '--quiet', 'origin', branch);
  };
  commit('main', text(old, '- Old fix.\n'), 'Changelog');
  git(env, clone, 'switch', '--quiet', 'feature');
  git(env, clone, 'merge', '--quiet', '-m', 'Merge main', 'main');
  commit('feature', text(mine, '- Old fix.\n'), 'My entry');
  commit('main', text(old + '- Main.\n', '- Old fix.\n'), 'Main entry');
  fixture.initialHead = pushFeature(fixture);
  return { ...fixture, text };
}

test('--reviewed keeps an entry in its section of an unreleased changelog', (t) => {
  const kept = unreleasedRepository(t);
  const head = mergeMain(kept, { 'CHANGELOG.md': kept.text('- Old.\n- Main.\n- Mine.\n', '- Old fix.\n') });
  const result = reviewedRun(kept, head);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(kept), [head]);

  const moved = unreleasedRepository(t);
  assertReviewAgain(moved, mergeMain(moved, { 'CHANGELOG.md': moved.text('- Old.\n- Main.\n', '- Old fix.\n- Mine.\n') }), 'another section');

  const removed = unreleasedRepository(t, { old: '- Old.\n- Old.\n', mine: '- Old.\n' });
  assertReviewAgain(removed, mergeMain(removed, { 'CHANGELOG.md': removed.text('- Old.\n- Main.\n', '- Old fix.\n') }), 'a branch that removes a line');
});

test('--reviewed asks for a new review when the changelog becomes executable', (t) => {
  const fixture = conflictingRepository(t);
  const { env, clone } = fixture;
  git(env, clone, 'switch', '--quiet', 'feature');
  spawnSync(realGit, ['merge', '--quiet', '--no-ff', '--no-commit', 'origin/main'], { cwd: clone, env });
  writeFileSync(join(clone, 'CHANGELOG.md'), CHANGELOG_BOTH);
  chmodSync(join(clone, 'CHANGELOG.md'), 0o755);
  git(env, clone, 'add', '--all');
  git(env, clone, 'commit', '--quiet', '-m', 'Merge main');
  assertReviewAgain(fixture, pushFeature(fixture), 'mode 755');
});

test('--reviewed asks for a new review when main changed a file the branch deletes', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true });
  const { env, clone } = fixture;
  git(env, clone, 'switch', '--quiet', 'feature');
  git(env, clone, 'rm', '--quiet', 'app.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Delete the app');
  fixture.initialHead = pushFeature(fixture);
  const head = mergeMain(fixture, { 'CHANGELOG.md': CHANGELOG_BOTH, 'app.txt': 'main version\n' });
  assertReviewAgain(fixture, head, 'the deleted file is back');
});

test('--reviewed asks for a new review when a clean merge carries more than main', (t) => {
  const changed = behindRepository(t);
  assertReviewAgain(changed, mergeMain(changed, { 'other.txt': 'slipped in\n' }), 'main file edited in the merge');

  const committed = behindRepository(t);
  mergeMain(committed);
  writeFileSync(join(committed.clone, 'feature.txt'), 'more\n');
  git(committed.env, committed.clone, 'commit', '--quiet', '-am', 'One more change');
  assertReviewAgain(committed, pushFeature(committed), 'a commit on top');

  const buried = behindRepository(t);
  git(buried.env, buried.clone, 'switch', '--quiet', 'feature');
  writeFileSync(join(buried.clone, 'feature.txt'), 'more\n');
  git(buried.env, buried.clone, 'commit', '--quiet', '-am', 'One more change');
  assertReviewAgain(buried, mergeMain(buried), 'a commit below the merge');

  const foreign = behindRepository(t);
  git(foreign.env, foreign.clone, 'switch', '--quiet', '-c', 'unreviewed');
  writeFileSync(join(foreign.clone, 'unreviewed.txt'), 'not on main\n');
  git(foreign.env, foreign.clone, 'add', 'unreviewed.txt');
  git(foreign.env, foreign.clone, 'commit', '--quiet', '-m', 'Not on main');
  assertReviewAgain(foreign, mergeMain(foreign, {}, 'unreviewed'), 'a merge of a branch that is not main');
});

test('--reviewed stops a commit on top also with --update on a branch that is behind, and with --dry-run', (t) => {
  for (const option of ['--update', '--dry-run']) {
    const fixture = behindRepository(t);
    git(fixture.env, fixture.clone, 'switch', '--quiet', 'feature');
    git(fixture.env, fixture.clone, 'commit', '--quiet', '--allow-empty', '-m', 'Not reviewed');
    const head = pushFeature(fixture);
    const state = fixture.state();
    state.pr.mergeStateStatus = option === '--update' ? 'BEHIND' : 'CLEAN';
    writeFileSync(fixture.env.STUB_STATE, JSON.stringify({ ...state, initialHead: head }));
    const result = reviewedRun(fixture, head, option);
    assert.equal(result.status, 1, option);
    assert.match(result.stderr, /REVIEW: /, option);
    assert.equal(calls(fixture, 'pr', 'update-branch').length, 0, option);
    assert.deepEqual(mergedAt(fixture), [], option);
  }
});

test('the proof takes main and every object from GitHub, whatever the clone says', (t) => {
  const fixture = behindRepository(t);
  const { env, clone, directory } = fixture;
  const fake = join(directory, 'fake/acme/widgets.git');
  git(env, directory, 'clone', '--quiet', '--bare', fixture.bare, fake);
  git(env, clone, 'switch', '--quiet', '-c', 'fake-main', 'origin/main');
  writeFileSync(join(clone, 'evil.txt'), 'not reviewed\n');
  git(env, clone, 'add', 'evil.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Not on main');
  git(env, clone, 'push', '--quiet', fake, 'HEAD:main');
  const sly = mergeMain(fixture, {}, 'fake-main');
  git(env, clone, 'config', 'url.' + join(directory, 'fake') + '/.insteadOf', 'https://github.com/');
  git(env, clone, 'remote', 'set-url', 'origin', fake);
  assertReviewAgain(fixture, sly, 'main of another repository');

  git(env, clone, 'push', '--quiet', fake, 'feature');
  writeFileSync(env.GIT_CONFIG_GLOBAL, readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8')
    + '[url "' + join(directory, 'fake/acme') + '/"]\n\tinsteadOf = https://github.com/acme/\n');
  assertReviewAgain(fixture, sly, 'the account sends the fetch to another repository');
});

test('the proof stays out of the repository that GIT_DIR names', (t) => {
  const fixture = behindRepository(t);
  const { env, clone } = fixture;
  const head = mergeMain(fixture);
  const result = fixture.run(['7', '--head', head, '--reviewed', fixture.initialHead], { cwd: clone, env: { GIT_DIR: join(clone, '.git') } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(env, clone, 'for-each-ref', 'refs/proof'), '');
});

test('the proof ignores a merge driver of the account', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true });
  const head = mergeMain(fixture, { 'CHANGELOG.md': CHANGELOG_BOTH, 'app.txt': 'slipped in\n' });
  const attributes = join(fixture.directory, 'attributes');
  writeFileSync(attributes, 'app.txt merge=sly\n');
  writeFileSync(fixture.env.GIT_CONFIG_GLOBAL, readFileSync(fixture.env.GIT_CONFIG_GLOBAL, 'utf8')
    + '[core]\n\tattributesFile = ' + attributes + '\n[merge "sly"]\n\tdriver = printf \'slipped in\\\\n\' >%A\n');
  assertReviewAgain(fixture, head, 'merge driver');
});

test('the proof ignores merge attributes that the caller names', (t) => {
  const fixture = conflictingRepository(t, { alsoConflict: true });
  const { env, clone } = fixture;
  git(env, clone, 'switch', '--quiet', 'feature');
  writeFileSync(join(clone, '.gitattributes'), 'app.txt merge=union\n');
  git(env, clone, 'add', '.gitattributes');
  git(env, clone, 'commit', '--quiet', '-m', 'Attributes');
  fixture.initialHead = pushFeature(fixture);
  const head = mergeMain(fixture, { 'CHANGELOG.md': CHANGELOG_BOTH, 'app.txt': 'feature version\nmain version\n' });
  env.GIT_ATTR_SOURCE = fixture.initialHead;
  assertReviewAgain(fixture, head, 'a conflict in code that union hides');
});

test('--reviewed asks for a new review when a merge names a third parent', (t) => {
  const fixture = behindRepository(t);
  const { env, clone } = fixture;
  const plain = mergeMain(fixture);
  const first = git(env, clone, 'rev-parse', 'origin/main');
  git(env, clone, 'switch', '--quiet', 'main');
  writeFileSync(join(clone, 'fix.txt'), 'a fix on main\n');
  git(env, clone, 'add', 'fix.txt');
  git(env, clone, 'commit', '--quiet', '-m', 'Fix on main');
  git(env, clone, 'push', '--quiet', 'origin', 'main');
  const sly = git(env, clone, 'commit-tree', plain + '^{tree}', '-p', fixture.initialHead, '-p', first, '-p', 'main', '-m', 'Merge main');
  git(env, clone, 'push', '--quiet', '--force', 'origin', sly + ':refs/heads/feature');
  assertReviewAgain(fixture, sly, 'main without its fix, marked as merged');
});

test('a merge of another branch than the default one proves nothing', (t) => {
  for (const [mergeStateStatus, ...option] of [['BEHIND', '--update'], ['BEHIND', '--update', '--dry-run'], ['CLEAN', '--reviewed', SHA_B]]) {
    const fixture = setup(t, { pr: { baseRefName: 'stage', mergeStateStatus }, runs: { [SHA_A]: [{ id: 97, conclusion: 'success' }] } });
    const result = fixture.run(['7', '--head', SHA_A, ...option]);
    assert.equal(result.status, 1, option[0]);
    assert.match(result.stderr, /goes into stage, not the default branch main/);
    assert.deepEqual(mergedAt(fixture), []);
  }
});

test('--update on a branch that is up to date asks nothing about its base', (t) => {
  const fixture = setup(t, { pr: { baseRefName: 'stage' }, runs: { [SHA_A]: [{ id: 98, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A, '--update']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
});

test('--reviewed on a merged pull request says so and proves nothing', (t) => {
  const fixture = setup(t, { pr: { state: 'MERGED' } });
  const result = fixture.run(['7', '--head', SHA_A, '--reviewed', SHA_B]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /#7 is MERGED, not OPEN/);
  assert.equal(fixture.gitLog(), '');
});

test('the script has no git invocation that merges, commits or pushes', () => {
  const source = readFileSync(script, 'utf8');
  const writes = source.split('\n').filter((line) => /\bgit\b(\s+-C\s+\S+)?\s+(push|commit|merge|rebase|worktree)(?![-\w])/.test(line));
  assert.deepEqual(writes, []);
});

test('a pull request that is no longer open stops at the first read', (t) => {
  const fixture = setup(t, { pr: { state: 'MERGED', mergeStateStatus: 'UNKNOWN' } });
  const result = fixture.run(['7']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /#7 is MERGED, not OPEN/);
  assert.equal(calls(fixture, 'pr', 'view').length, 1);
});

test('AGENT_MERGE_REPO names the repository when no --repo is given', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 81, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A], { env: { AGENT_MERGE_REPO: 'acme/widgets' } });
  assert.equal(result.status, 0, result.stderr);
  for (const call of fixture.state().calls) {
    if (call[0] === 'api') assert.ok(call.some((a) => a.startsWith('repos/acme/widgets/')), call.join(' '));
    else assert.equal(call[call.indexOf('--repo') + 1], 'acme/widgets', call.join(' '));
  }
  assert.deepEqual(mergedAt(fixture), [SHA_A]);
});

test('AGENT_MERGE_REPO refuses a different --repo before any gh call', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 82, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A, '--repo', 'acme/other'], { env: { AGENT_MERGE_REPO: 'acme/widgets' } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /AGENT_MERGE_REPO pins acme\/widgets/);
  assert.deepEqual(fixture.state().calls, []);
});

test('a pull request that gh resolves outside the pinned repository is not merged', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 83, conclusion: 'success' }] } });
  const result = fixture.run(['7', '--head', SHA_A], { env: { AGENT_MERGE_REPO: 'acme/gadgets' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not the pinned acme\/gadgets/);
  assert.deepEqual(mergedAt(fixture), []);
});

test('AGENT_MERGE_WATCH_SECONDS sets how often a run is refreshed, and only a positive whole number is taken', (t) => {
  const fixture = setup(t, { runs: { [SHA_A]: [{ id: 11, conclusion: 'success' }] } });
  const result = fixture.run(['7'], { env: { AGENT_MERGE_WATCH_SECONDS: '45' } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(fixture, 'run', 'watch').every((c) => c.join(' ').includes('--interval 45')));
  for (const value of ['0', 'abc', '-5', '1.5']) {
    const bad = setup(t, { runs: { [SHA_A]: [{ id: 11, conclusion: 'success' }] } });
    assert.equal(bad.run(['7'], { env: { AGENT_MERGE_WATCH_SECONDS: value } }).status, 2, value);
    assert.equal(bad.state().calls.length, 0, value);
  }
});

test('usage errors exit 2 and --help exits 0', (t) => {
  const fixture = setup(t, {});
  for (const args of [[], ['seven'], ['7', '--union', 'CHANGELOG.md'], ['7', '--head', 'abc123'], ['7', '8'], ['7', '--update'],
    ['7', '--reviewed', SHA_A], ['7', '--head', SHA_A, '--reviewed', 'abc123'], ['7', '--head', SHA_A, '--reviewed']]) {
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
