import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkAuditBaseline,
  diffLockfilePackages,
  globToRegExp,
  lockfileRest,
  looksLikePathPattern,
  parseEscalationPolicy,
  parseLockfilePackages,
  withinSecuritySemverBound,
} from '../scripts/agent-gate.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const gateScript = join(repository, 'scripts/agent-gate.mjs');
const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

const FAKE_GH = String.raw`#!/usr/bin/env node
const fs = require('fs');
const fixture = JSON.parse(fs.readFileSync(process.env.GATE_FIXTURE, 'utf8'));
const args = process.argv.slice(2);
if (fixture.stderrHint) process.stderr.write(fixture.stderrHint + '\n');
if (fixture.failOn && args.join(' ').includes(fixture.failOn)) {
  process.stderr.write('HTTP 502 Bad Gateway\n');
  process.exit(1);
}
const out = (v) => process.stdout.write(JSON.stringify(v));

if (args[0] === 'pr' && args[1] === 'view') {
  out(fixture.pr);
} else if (args[0] === 'issue' && args[1] === 'view') {
  out(fixture.issueView);
} else if (args[0] === 'api' && args.includes('graphql')) {
  const nArg = args.find((a) => a.startsWith('n='));
  const num = nArg ? nArg.slice(2) : '';
  const issue = (fixture.issues || {})[num];
  if (!issue) {
    process.stderr.write('gh: Could not resolve to an Issue with the number of ' + num + '.\n');
    process.exit(1);
  }
  out({ data: { repository: { issue } } });
} else if (args[0] === 'api') {
  const endpoint = args.find((a) => /^(repos\/|advisories\?)/.test(a));
  if (endpoint.includes('/branches/')) {
    out({ commit: { sha: fixture.baseSha } });
  } else if (endpoint.includes('/compare/')) {
    out({ files: fixture.compareFiles, merge_base_commit: { sha: fixture.mergeBaseSha || fixture.baseSha } });
  } else if (endpoint.includes('/contents/')) {
    const [pathPart, queryPart] = endpoint.split('?');
    const filePath = decodeURIComponent(pathPart.split('/contents/')[1]);
    const ref = new URLSearchParams(queryPart || '').get('ref');
    const key = ref + ':' + filePath;
    if (key in (fixture.contents || {})) {
      if (!args.some((a) => a.includes('vnd.github.raw'))) { process.stderr.write('content must be read raw\n'); process.exit(1); }
      process.stdout.write(fixture.contents[key]);
    } else {
      process.stderr.write('gh: Not Found (HTTP 404)\n');
      process.exit(1);
    }
  } else if (endpoint.includes('/issues/') && endpoint.includes('/comments')) {
    out(fixture.commentPages || [[]]);
  } else if (endpoint.includes('/actions/runs')) {
    const runs = fixture.workflowRuns || [];
    out({ total_count: fixture.runCount ?? runs.length, workflow_runs: runs });
  } else if (endpoint.startsWith('advisories?')) {
    out((fixture.advisories || {})[endpoint] || []);
  } else {
    process.stderr.write('unexpected endpoint: ' + endpoint + '\n');
    process.exit(1);
  }
} else {
  process.stderr.write('unexpected gh call: ' + args.join(' ') + '\n');
  process.exit(1);
}
`;

function runGate(t, argv, fixture, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-gate-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), FAKE_GH);
  chmodSync(join(bin, 'gh'), 0o755);
  const fixturePath = join(root, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify(fixture));
  const res = spawnSync(process.execPath, [gateScript, ...argv], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GATE_FIXTURE: fixturePath,
      PATH: `${bin}:${process.env.PATH}`,
      ...extraEnv,
    },
  });
  return {
    ...res,
    json: res.status === 0 ? JSON.parse(res.stdout) : null,
  };
}

function baseFixture(overrides = {}) {
  return {
    baseSha: BASE_SHA,
    stderrHint: 'Notice: gh upgrade available',
    pr: {
      number: 42,
      url: 'https://github.com/acme/widget/pull/42',
      state: 'OPEN',
      headRefOid: HEAD_SHA,
      baseRefName: 'main',
      headRefName: 'feat/thing',
      isCrossRepository: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      changedFiles: 1,
      body: 'Closes #10\n',
      closingIssuesReferences: [{ number: 10, repository: { name: 'widget', owner: { login: 'acme' } }, url: 'https://github.com/acme/widget/issues/10' }],
    },
    compareFiles: [{ filename: 'src/app.py', status: 'modified' }],
    contents: {
      [`${BASE_SHA}:.agents/escalation.md`]: [
        '# Escalation policy',
        '## Always escalate',
        '- Auth: `src/auth/**` and `AGENTS.md`.',
        '- Dependencies: `uv.lock` outside minor updates.',
        '- A measured performance regression.',
        '## May merge without the owner',
        '- Features under `src/**`.',
      ].join('\n'),
    },
    commentPages: [[]],
    issues: {
      10: {
        number: 10,
        url: 'https://github.com/acme/widget/issues/10',
        lastEditedAt: null,
        comments: { nodes: [] },
      },
    },
    workflowRuns: [{ id: 101, name: 'CI', status: 'completed', conclusion: 'success', run_attempt: 1 }],
    ...overrides,
  };
}

test('pr gate reports base/head SHAs, parses stdout past stderr hints, never returns clear, and matches old rename paths', (t) => {
  const fixture = baseFixture({
    pr: { ...baseFixture().pr, changedFiles: 1 },
    compareFiles: [{ filename: 'src/new_place.py', previous_filename: 'src/auth/login.py', status: 'renamed' }],
    contents: {
      ...baseFixture().contents,
      [`${BASE_SHA}:.agents/merge-allowlist`]: 'docs/\n',
    },
    workflowRuns: [{ id: 202, name: 'CI', status: 'completed', conclusion: 'success', run_attempt: 2 }],
  });
  const r = runGate(t, ['pr', '42', '--repo', 'acme/widget', '--head', HEAD_SHA], fixture, { AGENT_GATE_REPO: 'acme/widget' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.base_sha, BASE_SHA);
  assert.equal(r.json.head_sha, HEAD_SHA);
  assert.equal(r.json.merge_allowlist.present, true);
  assert.equal(r.json.escalation_policy.needs_judgment, true);
  assert.equal(r.json.escalation_policy.path_hits.length, 1);
  assert.equal(r.json.escalation_policy.path_hits[0].path, 'src/auth/login.py');
  assert.ok(r.json.escalation_policy.unclassified_items.some((s) => s.includes('measured performance regression')));
  assert.equal(r.json.workflow_runs[0].attempt, 2);
  assert.equal(r.json.workflow_runs[0].rerun, true);
});

test('AGENT_GATE_REPO rejects a mismatched --repo with exit 2 before calling gh', (t) => {
  const r = runGate(t, ['pr', '42', '--repo', 'other/repo'], baseFixture(), { AGENT_GATE_REPO: 'acme/widget' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /AGENT_GATE_REPO pins acme\/widget/);
});

test('GitHub failure fails closed with non-zero exit', (t) => {
  const r = runGate(t, ['pr', '42'], baseFixture({ failOn: '/compare/' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /502 Bad Gateway/);
});

test('incomplete file list sets changed_files.complete to false', (t) => {
  const fixture = baseFixture({
    pr: { ...baseFixture().pr, changedFiles: 3 },
    compareFiles: [{ filename: 'src/a.py', status: 'modified' }],
  });
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.changed_files.complete, false);
});

test('owner pre-approval checks never_edited, after_issue_edit, and later Owner comments; head approval allows edits', (t) => {
  const fixture = baseFixture({
    commentPages: [[
      {
        id: 1,
        html_url: 'https://github.com/acme/widget/pull/42#issuecomment-1',
        user: { login: 'stranger' },
        created_at: '2026-12-28T10:00:00Z',
        updated_at: '2026-12-28T10:00:00Z',
        body: `Owner: approve ${HEAD_SHA}`,
      },
      {
        id: 2,
        html_url: 'https://github.com/acme/widget/pull/42#issuecomment-2',
        user: { login: 'acme' },
        created_at: '2026-12-28T10:05:00Z',
        updated_at: '2026-12-28T10:06:00Z',
        body: `Owner: approve ${HEAD_SHA}`,
      },
    ]],
    issues: {
      10: {
        number: 10,
        url: 'https://github.com/acme/widget/issues/10',
        lastEditedAt: '2026-12-28T09:00:00Z',
        comments: {
          nodes: [
            {
              id: 'C1',
              url: 'https://github.com/acme/widget/issues/10#issuecomment-1',
              author: { login: 'acme' },
              createdAt: '2026-12-28T08:00:00Z',
              updatedAt: '2026-12-28T08:00:00Z',
              body: 'Owner: go and merge\nCovers:\n- docs/API.md: add GET /v1/x',
            },
            {
              id: 'C2',
              url: 'https://github.com/acme/widget/issues/10#issuecomment-2',
              author: { login: 'acme' },
              createdAt: '2026-12-28T09:30:00Z',
              updatedAt: '2026-12-28T09:31:00Z',
              body: 'Owner: go and merge\nCovers:\n- docs/API.md: add GET /v1/x',
            },
            {
              id: 'C3',
              url: 'https://github.com/acme/widget/issues/10#issuecomment-3',
              author: { login: 'acme' },
              createdAt: '2026-12-28T09:40:00Z',
              updatedAt: '2026-12-28T09:40:00Z',
              body: 'Owner: go and merge\nCovers:\n- docs/API.md: add GET /v1/x',
            },
            {
              id: 'C4',
              url: 'https://github.com/acme/widget/issues/10#issuecomment-4',
              author: { login: 'acme' },
              createdAt: '2026-12-28T09:50:00Z',
              updatedAt: '2026-12-28T09:50:00Z',
              body: 'Owner: hold on, let me review docs/API.md first',
            },
          ],
        },
      },
    },
  });
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.owner_comments.on_pull_request.length, 1, 'stranger comment ignored');
  assert.equal(r.json.owner_comments.on_pull_request[0].mentions_head, true);
  const pre = r.json.owner_comments.pre_approvals;
  assert.equal(pre.length, 3);
  assert.equal(pre[0].after_issue_edit, false);
  assert.equal(pre[0].formally_valid, false);
  assert.equal(pre[1].never_edited, false);
  assert.equal(pre[1].formally_valid, false);
  assert.equal(pre[2].formally_valid, true);
  assert.deepEqual(pre[2].covers_lines, ['docs/API.md: add GET /v1/x']);
  assert.equal(pre[2].later_owner_comments.length, 1);
  assert.match(pre[2].later_owner_comments[0].body, /hold on/, 'later withdrawal surfaced');
});

test('audit-baseline check distinguishes monotonic decrease from increase, added file, and metadata edit', () => {
  const base = { version: 1, roots: ['src'], languages: ['py'], files: { 'src/a.py': 4, 'src/b.py': 2 } };
  const ok = checkAuditBaseline(base, { version: 1, roots: ['src'], languages: ['py'], files: { 'src/a.py': 3 } });
  assert.equal(ok.eligible, true);
  const raised = checkAuditBaseline(base, { version: 1, roots: ['src'], languages: ['py'], files: { 'src/a.py': 5, 'src/b.py': 2 } });
  assert.equal(raised.eligible, false);
  assert.equal(raised.counts_only_decreased, false);
  const added = checkAuditBaseline(base, { version: 1, roots: ['src'], languages: ['py'], files: { 'src/a.py': 4, 'src/b.py': 2, 'src/c.py': 1 } });
  assert.equal(added.eligible, false);
  assert.equal(added.no_file_added, false);
  const meta = checkAuditBaseline(base, { version: 2, roots: ['src'], languages: ['py'], files: { 'src/a.py': 3, 'src/b.py': 2 } });
  assert.equal(meta.eligible, false);
  assert.equal(meta.metadata_unchanged, false);
});

test('security fix helper checks uv.lock semver bounds, reports unsupported lockfiles, and looks up advisories', (t) => {
  assert.equal(withinSecuritySemverBound('1.2.3', '1.9.0'), true);
  assert.equal(withinSecuritySemverBound('1.2.3', '2.0.0'), false);
  assert.equal(withinSecuritySemverBound('0.4.1', '0.4.9'), true);
  assert.equal(withinSecuritySemverBound('0.4.1', '0.5.0'), false);

  const uvBase = '[[package]]\nname = "httpx"\nversion = "0.27.0"\n';
  const uvHead = '[[package]]\nname = "httpx"\nversion = "0.27.2"\n';
  const diff = diffLockfilePackages(parseLockfilePackages('uv.lock', uvBase), parseLockfilePackages('uv.lock', uvHead));
  assert.equal(diff.no_packages_added_or_removed, true);
  assert.equal(diff.all_within_semver_bound, true);

  const fixture = baseFixture({
    pr: { ...baseFixture().pr, changedFiles: 2, body: 'Fixes GHSA-aaaa-bbbb-cccc\nCloses #10' },
    compareFiles: [
      { filename: 'uv.lock', status: 'modified' },
      { filename: 'poetry.lock', status: 'modified' },
    ],
    contents: {
      ...baseFixture().contents,
      [`${BASE_SHA}:uv.lock`]: uvBase,
      [`${HEAD_SHA}:uv.lock`]: uvHead,
    },
    advisories: {
      'advisories?ghsa_id=GHSA-aaaa-bbbb-cccc': [{
        vulnerabilities: [{ package: { name: 'httpx' }, vulnerable_version_range: '< 0.27.2', first_patched_version: '0.27.2' }],
      }],
    },
  });
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  const sf = r.json.standing_exceptions.security_fix;
  assert.equal(sf.touched, true);
  assert.equal(sf.only_dependency_and_changelog_files, true);
  assert.equal(sf.lockfiles.find((l) => l.path === 'uv.lock').status, 'checked');
  assert.equal(sf.lockfiles.find((l) => l.path === 'poetry.lock').status, 'unsupported_lockfile');
  assert.deepEqual(sf.advisories[0].vulnerabilities[0], { package: 'httpx', vulnerable_version_range: '< 0.27.2', first_patched_version: '0.27.2' });
});

test('deploy subcommand checks repo owner and exact target SHA/version and surfaces later withdrawals', (t) => {
  const fixture = {
    issueView: { number: 77, url: 'https://github.com/acme/widget/issues/77', state: 'OPEN' },
    commentPages: [[
      {
        id: 1,
        html_url: 'https://github.com/acme/widget/issues/77#issuecomment-1',
        user: { login: 'stranger' },
        created_at: '2026-12-28T10:00:00Z',
        updated_at: '2026-12-28T10:00:00Z',
        body: `Owner: deploy ${HEAD_SHA}`,
      },
      {
        id: 2,
        html_url: 'https://github.com/acme/widget/issues/77#issuecomment-2',
        user: { login: 'acme' },
        created_at: '2026-12-28T10:05:00Z',
        updated_at: '2026-12-28T10:05:00Z',
        body: `Owner: deploy ${HEAD_SHA}`,
      },
      {
        id: 3,
        html_url: 'https://github.com/acme/widget/issues/77#issuecomment-3',
        user: { login: 'acme' },
        created_at: '2026-12-28T10:06:00Z',
        updated_at: '2026-12-28T10:06:00Z',
        body: 'Owner: stop, hold the deploy',
      },
    ]],
  };
  const r = runGate(t, ['deploy', '77', '--sha', HEAD_SHA], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.owner_comments.length, 2);
  assert.equal(r.json.owner_comments[0].mentions_target, true);
  assert.equal(r.json.owner_comments[1].mentions_target, false);
  assert.equal(r.json.owner_comments[1].body, 'Owner: stop, hold the deploy', 'the later withdrawal is shown in full');
  assert.equal(r.json.needs_judgment, true);
});

test('parseEscalationPolicy captures path rules and conditional prose as unclassified_items', () => {
  const parsed = parseEscalationPolicy('## Always escalate\n- Auth: `app/auth.py`\n- Migrations: `app/migrations/**` except additive.\n- Product pricing.\n');
  assert.equal(parsed.rules.length, 2);
  assert.equal(parsed.unclassified.length, 3);
});

test('every item of the policy is listed for judgment, also one that names a path, and an unknown layout never looks empty', () => {
  const parsed = parseEscalationPolicy('## Always escalate\nRead this first.\n\n- A weakened check: `formal/**`, a deleted test of a boundary.\n* Prices.\n\n## May merge\n- Tests.\n');
  assert.deepEqual(parsed.unclassified, ['A weakened check: `formal/**`, a deleted test of a boundary.', 'Prices.', 'Read this first.']);
  const other = parseEscalationPolicy('# Policy\n## Ask the owner\n- `app/auth.py`\n');
  assert.equal(other.section_found, false);
  assert.equal(other.unclassified.length, 1);
});

test('path patterns match nested files and folders, and plain file names count as paths', () => {
  assert.equal(globToRegExp('package.json').test('apps/web/package.json'), true);
  assert.equal(globToRegExp('apps/web/vendor').test('apps/web/vendor/lib.js'), true);
  assert.equal(globToRegExp('src/*.py').test('src/a/b.py'), false);
  assert.equal(globToRegExp('app/auth.py').test('app/auth.pyc'), false);
  for (const token of ['LICENSE', 'server.json', 'LICENSE_REVIEW.md', '.dockerignore', '.env', 'infra/']) assert.equal(looksLikePathPattern(token), true, token);
  for (const token of ['FEATURE_FLAGS', 'require_scope', 'tailscale whois']) assert.equal(looksLikePathPattern(token), false, token);
});

test('a lockfile entry with a new source or hash under the same version is reported', () => {
  const entry = (version, source, hash) => `[[package]]\nname = "httpx"\nversion = "${version}"\nsource = ${source}\nsdist = { url = "https://files.pythonhosted.org/packages/ab/httpx-${version}.tar.gz", hash = "${hash}" }\n`;
  const pypi = '{ registry = "https://pypi.org/simple" }';
  const diff = (a, b) => diffLockfilePackages(parseLockfilePackages('uv.lock', a), parseLockfilePackages('uv.lock', b));
  const hash = diff(entry('1.0.0', pypi, 'aa'), entry('1.0.0', pypi, 'bb'));
  assert.deepEqual(hash.changed_without_version, ['httpx']);
  const source = diff(entry('1.0.0', pypi, 'aa'), entry('1.0.1', '{ registry = "https://example.com/simple" }', 'aa'));
  assert.deepEqual(source.source_changed, ['httpx']);
  const clean = diff(entry('1.0.0', pypi, 'aa'), entry('1.0.1', pypi, 'bb'));
  assert.deepEqual([clean.source_changed, clean.changed_without_version, clean.all_within_semver_bound], [[], [], true]);
  assert.equal(withinSecuritySemverBound('1.2.3', '1.2.3rc1'), false);
  const lock = (resolved) => JSON.stringify({ packages: { '': {}, 'node_modules/a': { version: '1.0.0', resolved } } });
  const npm = diffLockfilePackages(parseLockfilePackages('package-lock.json', lock('https://registry.npmjs.org/a.tgz')), parseLockfilePackages('package-lock.json', lock('https://example.com/a.tgz')));
  assert.deepEqual(npm.source_changed, ['a']);
});

test('a lockfile the gate cannot read is unsupported, never unchanged', () => {
  assert.equal(parseLockfilePackages('package-lock.json', '{"lockfileVersion":1,"dependencies":{"a":{"version":"1.0.0"}}}'), null);
  assert.equal(parseLockfilePackages('uv.lock', ''), null);
});

test('audit-baseline check refuses a removed section', () => {
  const base = { version: 2, roots: ['src'], languages: ['py'], comments: { 'src/a.py': 4 }, to_delete: {} };
  const { comments, ...head } = base;
  assert.equal(checkAuditBaseline(base, head).eligible, false);
  assert.equal(checkAuditBaseline(base, { ...base, comments: {} }).eligible, true);
});

test('an issue of another repository is reported as not read, never looked up by its number here', (t) => {
  const fixture = baseFixture();
  fixture.pr.body = '';
  fixture.pr.closingIssuesReferences = [{ number: 10, repository: { name: 'other', owner: { login: 'acme' } }, url: 'https://github.com/acme/other/issues/10' }];
  fixture.issues[10].comments.nodes = [{ url: 'x', author: { login: 'acme' }, createdAt: '2026-12-28T09:40:00Z', updatedAt: '2026-12-28T09:40:00Z', body: 'Owner: go and merge\nCovers:\n- a: b' }];
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.owner_comments.pre_approvals, []);
  assert.deepEqual(r.json.owner_comments.issues_not_read, ['https://github.com/acme/other/issues/10']);
});

test('the gate stops when GitHub answers for another repository, and flags an incomplete list of runs', (t) => {
  const moved = runGate(t, ['pr', '42', '--repo', 'acme/old'], baseFixture());
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /answered for acme\/widget/);
  const r = runGate(t, ['pr', '42'], baseFixture({ runCount: 130 }));
  assert.equal(r.json.workflow_runs_complete, false);
});

test('deploy takes only an exact target and does not mistake a longer version for it', (t) => {
  const fixture = {
    issueView: { number: 77, url: 'https://github.com/acme/widget/issues/77', state: 'OPEN' },
    commentPages: [['Owner: deploy v1.2.3.4', 'Owner: deploy v1.2.3-rc1', 'Owner: deploy xv1.2.3', 'Owner: deploy v1.2.3.'].map((body, id) => ({
      id, user: { login: 'acme' }, created_at: '2026-12-28T10:00:00Z', updated_at: '2026-12-28T10:00:00Z', body,
    }))],
  };
  const r = runGate(t, ['deploy', '77', '--sha', 'v1.2.3'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.owner_comments.map((c) => c.mentions_target), [false, false, false, true]);
  for (const target of ['main', 'latest', HEAD_SHA.slice(0, 7), 'abc1234']) {
    assert.equal(runGate(t, ['deploy', '77', '--sha', target], fixture).status, 2, target);
  }
});

test('a branch that is only behind is compared with the commit it left, the policy with the tip of the base', (t) => {
  const left = '3333333333333333333333333333333333333333';
  const lock = (version) => `[[package]]\nname = "httpx"\nversion = "${version}"\n`;
  const baseline = (count) => JSON.stringify({ version: 2, comments: { 'src/a.py': count } });
  const fixture = baseFixture({
    mergeBaseSha: left,
    compareFiles: [{ filename: 'uv.lock', status: 'modified' }, { filename: '.agents/audit-baseline.json', status: 'modified' }],
    contents: {
      ...baseFixture().contents,
      [`${left}:uv.lock`]: lock('1.0.0'),
      [`${HEAD_SHA}:uv.lock`]: lock('1.0.1'),
      [`${BASE_SHA}:uv.lock`]: lock('1.4.0'),
      [`${left}:.agents/audit-baseline.json`]: baseline(9),
      [`${HEAD_SHA}:.agents/audit-baseline.json`]: baseline(8),
      [`${BASE_SHA}:.agents/audit-baseline.json`]: baseline(2),
    },
  });
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.standing_exceptions.security_fix.lockfiles[0].changed, [{ name: 'httpx', from: ['1.0.0'], to: ['1.0.1'], within_semver_bound: true }]);
  assert.equal(r.json.standing_exceptions.audit_baseline.eligible, true);
  assert.equal(r.json.escalation_policy.source, 'repo');
});

test('a download that is not the package at that version is reported, also when the version moved', () => {
  const uv = (version, url) => `version = 1\n\n[[package]]\nname = "good-lib"\nversion = "${version}"\nsource = { registry = "https://pypi.org/simple" }\nwheels = [\n    { url = "${url}", hash = "sha256:aa" },\n]\n`;
  const host = 'https://files.pythonhosted.org/packages/ab';
  const diff = (file, a, b) => diffLockfilePackages(parseLockfilePackages(file, a), parseLockfilePackages(file, b));
  const before = uv('1.0.0', `${host}/good_lib-1.0.0-py3-none-any.whl`);
  const clean = diff('uv.lock', before, uv('1.0.1', `${host}/good_lib-1.0.1-py3-none-any.whl`));
  assert.deepEqual([clean.source_changed, clean.artifact_name_mismatch], [[], []]);
  assert.deepEqual(diff('uv.lock', before, uv('1.0.1', 'https://evil.example/good_lib-1.0.1-py3-none-any.whl')).source_changed, ['good-lib']);
  assert.deepEqual(diff('uv.lock', before, uv('1.0.1', `${host}/evil-9.9.9-py3-none-any.whl`)).artifact_name_mismatch, ['good-lib']);
  const npm = (version, path, extra = {}) => JSON.stringify({ packages: { '': {}, 'node_modules/@s/good': { version, resolved: `https://registry.npmjs.org/${path}`, ...extra } } });
  const npmBefore = npm('1.0.0', '@s/good/-/good-1.0.0.tgz');
  assert.deepEqual(diff('package-lock.json', npmBefore, npm('1.0.1', '@s/good/-/good-1.0.1.tgz')).artifact_name_mismatch, []);
  assert.deepEqual(diff('package-lock.json', npmBefore, npm('1.0.1', 'evil/-/evil-9.9.9.tgz')).artifact_name_mismatch, ['@s/good']);
  assert.deepEqual(diff('package-lock.json', npmBefore, npm('1.0.1', '@s/good/-/good-1.0.1.tgz', { name: 'evil' })).artifact_name_mismatch, ['@s/good']);
});

test('a table header the parser does not know makes the lockfile unsupported instead of hiding a package', () => {
  const good = '[[package]]\nname = "good"\nversion = "1.0.0"\n';
  for (const header of ['[[package]] # x', ' [[package]]', '[[ package ]]', '[["package"]]']) {
    assert.equal(parseLockfilePackages('uv.lock', `${good}${header}\nname = "evil"\nversion = "1.0.0"\n`), null, header);
  }
  assert.equal(parseLockfilePackages('uv.lock', `${good}[package.metadata]\n[[package.metadata.x]]\n`), null);
  assert.notEqual(lockfileRest('uv.lock', `a = 1\n${good}`), lockfileRest('uv.lock', `a = 2\n${good}`));
});

test('conditions and wrapped lines of a pre-approval stay visible', (t) => {
  const fixture = baseFixture();
  const body = 'Owner: go and merge only after I tested it\nCovers:\n- ci.yml: add the cache step,\n  but keep permissions read-only\n- docs/API.md: add x\n\nNot before February.';
  fixture.issues[10].comments.nodes = [
    { url: 'u1', author: { login: 'acme' }, createdAt: '2026-12-28T09:40:00Z', updatedAt: '2026-12-28T09:40:00Z', body },
    { url: 'u2', author: { login: 'acme' }, createdAt: '2026-12-28T09:50:00Z', updatedAt: '2026-12-28T09:50:00Z', body: 'owner: stop' },
  ];
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  const [pre] = r.json.owner_comments.pre_approvals;
  assert.equal(pre.formally_valid, false);
  assert.equal(pre.body, body);
  assert.deepEqual(pre.covers_lines, ['ci.yml: add the cache step, but keep permissions read-only', 'docs/API.md: add x']);
  assert.equal(pre.later_owner_comments[0].body, 'owner: stop');
});

test('look-alike downloads and other ways to write a string do not pass', () => {
  const uv = (url, quote = '"') => `[[package]]\nname = "good"\nversion = "1.0.1"\nsource = { registry = "https://pypi.org/simple" }\nwheels = [\n    { url = ${quote}${url}${quote}, hash = "sha256:aa" },\n]\n`;
  const host = 'https://files.pythonhosted.org/packages/ab';
  const matches = (content) => parseLockfilePackages('uv.lock', content).get('good').artifactsMatch;
  for (const name of ['good-1.0.1-py3-none-any.whl', 'good-1.0.1-1-py3-none-any.whl', 'good-1.0.1.tar.gz']) assert.equal(matches(uv(`${host}/${name}`)), true, name);
  for (const name of ['good_1.0.1_evil-1.0.1-py3-none-any.whl', 'good_1-0.1.tar.gz', 'good-1.0.1-evil.tar.gz', 'good-1.0.10-py3-none-any.whl']) assert.equal(matches(uv(`${host}/${name}`)), false, name);
  assert.equal(matches(uv('http://files.pythonhosted.org/good-1.0.1-py3-none-any.whl')), false);
  assert.equal(matches(uv('https://evil@files.pythonhosted.org/good-1.0.1-py3-none-any.whl')), false);
  assert.equal(parseLockfilePackages('uv.lock', uv(`${host}/good-1.0.1.tar.gz`).replace('url =', 'path =')), null);
  assert.equal(parseLockfilePackages('uv.lock', uv('https://evil.example/good-1.0.1-py3-none-any.whl', "'")), null);
  assert.equal(parseLockfilePackages('uv.lock', uv('https:\\x2f/evil.example/good-1.0.1-py3-none-any.whl')), null);
  const npm = (path, extra = {}) => parseLockfilePackages('package-lock.json', JSON.stringify({ ...extra, packages: { 'node_modules/good': { version: '1.0.1', resolved: `https://registry.npmjs.org${path}` } } }));
  assert.equal(npm('/good/-/good-1.0.1.tgz').get('good').artifactsMatch, true);
  assert.equal(npm('/@evil/good/-/good-1.0.1.tgz').get('good').artifactsMatch, false);
  assert.equal(npm('/good/-/good-1.0.1.tgz', { dependencies: {} }), null);
});

test('every owner comment on a linked issue is shown, also a hold with no go before it', (t) => {
  const fixture = baseFixture();
  fixture.issues[10].comments.nodes = [{ url: 'u1', author: { login: 'acme' }, createdAt: '2026-12-28T09:40:00Z', updatedAt: '2026-12-28T09:40:00Z', body: '**Owner:** hold, do not merge this yet' }];
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.owner_comments.pre_approvals, []);
  assert.deepEqual(r.json.owner_comments.on_linked_issues.map((c) => [c.issue, c.body]), [[10, '**Owner:** hold, do not merge this yet']]);
});

test('issues named in another form, or that GitHub cannot find, are reported and do not stop the gate', (t) => {
  const fixture = baseFixture();
  fixture.pr.body = 'Closes #10\nRefs #99\nRefs #12.\nSee #13 and acme/other#5, https://github.com/acme/widget/issues/14, not &#39;.\n';
  const r = runGate(t, ['pr', '42'], fixture);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.owner_comments.issues_not_read, ['https://github.com/acme/widget/issues/99']);
  assert.deepEqual(r.json.owner_comments.other_references, ['#12', '#13', 'acme/other#5', 'https://github.com/acme/widget/issues/14']);
});

test('checks of other services are listed next to the workflow runs', (t) => {
  const fixture = baseFixture();
  fixture.pr.statusCheckRollup = [{ name: 'CodeQL', status: 'COMPLETED', conclusion: 'FAILURE' }, { context: 'ci/other', state: 'PENDING' }];
  const r = runGate(t, ['pr', '42'], fixture);
  assert.deepEqual(r.json.status_checks, [{ name: 'CodeQL', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'ci/other', status: null, conclusion: 'PENDING' }]);
});

test('deploy finds a version with and without its leading v', (t) => {
  const fixture = {
    issueView: { number: 77, url: 'https://github.com/acme/widget/issues/77', state: 'OPEN' },
    commentPages: [['Owner: publish v1.2.3', 'Owner: publish 1.2.3', 'Owner: publish 11.2.3', 'Owner: publish v1.2.30'].map((body, id) => ({
      id, user: { login: 'acme' }, created_at: '2026-12-28T10:00:00Z', updated_at: '2026-12-28T10:00:00Z', body,
    }))],
  };
  for (const target of ['1.2.3', 'v1.2.3']) {
    const r = runGate(t, ['deploy', '77', '--sha', target], fixture);
    assert.deepEqual(r.json.owner_comments.map((c) => c.mentions_target), [true, true, false, false], target);
  }
});

test('a uv.lock or Cargo.lock line that uv or Cargo would not write makes the file unsupported', () => {
  const uv = [
    'version = 1', 'revision = 3', 'requires-python = ">=3.12"', '', '[options]',
    'exclude-newer = "0001-01-01T00:00:00Z" # This has no effect and is included for backwards compatibility when using relative exclude-newer values.', '',
    '[[package]]', 'name = "good"', 'version = "1.0.1"', 'source = { registry = "https://pypi.org/simple" }',
    'dependencies = [', `    { name = "a", marker = "os_name == 'nt'" },`, ']',
    'sdist = { url = "https://files.pythonhosted.org/packages/ab/good-1.0.1.tar.gz", hash = "sha256:aa", size = 1, upload-time = "2026-12-01T00:00:00Z" }', '',
    '[package.metadata]', 'requires-dist = [{ name = "a", specifier = ">=1" }]', '',
  ];
  const cargo = [
    '# This file is automatically @generated by Cargo.', '# It is not intended for manual editing.', 'version = 4', '',
    '[[package]]', 'name = "good"', 'version = "1.0.1"', 'source = "registry+https://github.com/rust-lang/crates.io-index"', 'checksum = "aa"', 'dependencies = [', ' "a",', ']', '',
  ];
  const wheels = 'wheels = [\n    { url = "https://evil.example/good-1.0.1-py3-none-any.whl", hash = "sha256:aa" },\n]';
  const read = (file, lines) => parseLockfilePackages(file, lines.join('\n'));
  const add = (lines, before, ...extra) => lines.flatMap((line) => (line.startsWith(before) ? [...extra, line] : [line]));
  const swap = (lines, start, next) => lines.map((line) => (line.startsWith(start) ? next : line));
  assert.equal(read('uv.lock', uv).get('good').artifactsMatch, true);
  assert.match([...read('uv.lock', add(uv, 'sdist', wheels)).get('good').sources][0], /evil\.example/);
  assert.deepEqual([...read('Cargo.lock', cargo).get('good').versions], ['1.0.1']);
  const git = ' source = { git = "https:/github.com/evil/good?rev=main#aa" }';
  const cases = {
    'comment with a quote': add(uv, 'sdist', '# "https://files.pythonhosted.org/packages/ab/good-1.0.1.tar.gz?', wheels),
    'multi-line string': add(uv, 'sdist', 'x = """ "', '""" # "https://files.pythonhosted.org/x?', wheels),
    'multi-line literal string': add(uv, 'sdist', "x = ''' \"", "''' #", wheels),
    'single quotes': swap(uv, 'version = "', "version = '1.0.1'"),
    'escape in a string': swap(uv, 'version = "', 'version = "1.0\\x2e1"'),
    'indented source with a decoy': [...swap(uv, 'source', git), '[package.x]', 'source = { registry = "https://pypi.org/simple" }'],
    'indented source next to a real one': add(uv, 'source', git),
    'git source': swap(uv, 'source', git.trim()),
    'decoy in a known section': add(uv, 'requires-dist', 'source = { registry = "https://pypi.org/simple" }'),
    'dotted key': swap(uv, 'source', 'source.git = "https://evil.example/good"'),
    'quoted key': swap(uv, 'name', '"name" = "good"'),
    'second name': add(uv, 'version = "', 'name = "other"'),
    'section twice': [...uv, '[package.metadata]', 'provides-extras = ["x"]'],
    'section before any package': ['[package.metadata]', ...uv],
    'options after a package': [...uv, '[options]', 'prerelease-mode = "allow"'],
    'unknown key of a download': swap(uv, 'sdist', 'sdist = { url = "https://files.pythonhosted.org/packages/ab/good-1.0.1.tar.gz", hash = "sha256:aa", path = "x" }'),
    'open list': add(uv, 'sdist', 'wheels = ['),
    'carriage returns': uv.map((line) => `${line}\r`),
    'line break only JavaScript sees': swap(uv, 'name', `name = "good${String.fromCharCode(0x2028)}"`),
  };
  for (const [what, lines] of Object.entries(cases)) assert.equal(read('uv.lock', lines), null, what);
  for (const lines of [[...swap(cargo, 'version = "', ' version = "1.9.0"'), '[package.x]', 'version = "1.0.1"'], [...cargo, '[metadata]', 'x = "y"'], add(cargo, 'checksum', 'replace = "x"')]) {
    assert.equal(read('Cargo.lock', lines), null, lines.join('|'));
  }
});
