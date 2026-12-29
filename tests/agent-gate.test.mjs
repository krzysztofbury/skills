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
  out({ data: { repository: { issue: (fixture.issues || {})[num] || null } } });
} else if (args[0] === 'api') {
  const endpoint = args.find((a) => !a.startsWith('-') && a !== 'api');
  if (endpoint.includes('/branches/')) {
    out({ commit: { sha: fixture.baseSha } });
  } else if (endpoint.includes('/compare/')) {
    out({ files: fixture.compareFiles });
  } else if (endpoint.includes('/contents/')) {
    const [pathPart, queryPart] = endpoint.split('?');
    const filePath = decodeURIComponent(pathPart.split('/contents/')[1]);
    const ref = new URLSearchParams(queryPart || '').get('ref');
    const key = ref + ':' + filePath;
    if (key in (fixture.contents || {})) {
      out({ type: 'file', content: Buffer.from(fixture.contents[key]).toString('base64') });
    } else {
      process.stderr.write('gh: Not Found (HTTP 404)\n');
      process.exit(1);
    }
  } else if (endpoint.includes('/issues/') && endpoint.includes('/comments')) {
    out(fixture.commentPages || [[]]);
  } else if (endpoint.includes('/actions/runs')) {
    out({ workflow_runs: fixture.workflowRuns || [] });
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
      closingIssuesReferences: [{ number: 10, repository: { nameWithOwner: 'acme/widget' } }],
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
  assert.equal(r.json.ci_runs[0].attempt, 2);
  assert.equal(r.json.ci_runs[0].rerun, true);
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
  assert.equal(r.json.owner_comments.head_approvals.length, 1, 'stranger comment ignored');
  assert.equal(r.json.owner_comments.head_approvals[0].matches_head, true);
  const pre = r.json.owner_comments.pre_approvals;
  assert.equal(pre.length, 3);
  assert.equal(pre[0].after_issue_edit, false);
  assert.equal(pre[0].formally_valid, false);
  assert.equal(pre[1].never_edited, false);
  assert.equal(pre[1].formally_valid, false);
  assert.equal(pre[2].formally_valid, true);
  assert.deepEqual(pre[2].covers_lines, ['docs/API.md: add GET /v1/x']);
  assert.equal(pre[2].later_owner_comments.length, 1, 'later withdrawal surfaced');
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
        vulnerabilities: [{ package: { name: 'httpx' }, first_patched_version: '0.27.2' }],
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
  assert.equal(sf.advisories[0].vulnerabilities[0].first_patched_version, '0.27.2');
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
  assert.equal(r.json.owner_comments[0].matches_target, true);
  assert.equal(r.json.latest_owner_comment_matches_target, false, 'later Owner withdrawal overrides earlier deploy');
});

test('parseEscalationPolicy captures path rules and conditional prose as unclassified_items', () => {
  const parsed = parseEscalationPolicy('## Always escalate\n- Auth: `app/auth.py`\n- Migrations: `app/migrations/**` except additive.\n- Product pricing.\n');
  assert.equal(parsed.rules.length, 2);
  assert.equal(parsed.unclassified.length, 2);
});
