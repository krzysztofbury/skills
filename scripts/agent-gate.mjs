#!/usr/bin/env node
// Read-only deterministic gate fact-collector for pull requests and deploy
// approvals. Reports objective facts as JSON and never decides APPROVE/clear.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^([A-Za-z0-9.-]+\/)?[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const NUM_RE = /^[1-9][0-9]*$/;
const ISSUE_REF_RE = /^(?:Closes|Refs)\s+#([0-9]{1,7})[ \t\r]*$/gm;
const GHSA_RE = /\bGHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/gi;
const CVE_RE = /\bCVE-[0-9]{4}-[0-9]{4,7}\b/gi;

const DEFAULT_ESCALATION_PATTERNS = [
  '.github/**',
  'Dockerfile*',
  'docker-compose*.yml',
  'compose*.yml',
  'compose*.yaml',
  'pyproject.toml',
  'uv.lock',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'CODEOWNERS',
  '.github/CODEOWNERS',
];

const MANIFEST_FILES = new Set(['pyproject.toml', 'package.json', 'Cargo.toml', 'go.mod']);
const SUPPORTED_LOCKFILES = new Set(['uv.lock', 'Cargo.lock', 'package-lock.json']);
const UNSUPPORTED_LOCKFILES = new Set(['pnpm-lock.yaml', 'yarn.lock', 'poetry.lock', 'go.sum', 'Gemfile.lock', 'composer.lock']);
const CHANGELOG_RE = /(^|\/)CHANGELOG\.md$/i;

const USAGE = `Usage:
  agent-gate pr <PR> [--repo OWNER/NAME] [--head SHA]
  agent-gate deploy <ISSUE> --sha <SHA-OR-VERSION> [--repo OWNER/NAME]

Collects deterministic, read-only facts from GitHub for approver and devops
roles. Outputs a single JSON object on stdout and never decides APPROVE or
"clear". Exits 0 on success, 1 on GitHub or verification failure, 2 on usage
error.

Environment:
  AGENT_GATE_REPO=OWNER/NAME   Pin the repository; any other --repo exits 2.`;

class UsageError extends Error {}
class GateError extends Error {}

export function parseArgs(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    return { help: true };
  }
  const sub = argv[0];
  if (sub !== 'pr' && sub !== 'deploy') {
    throw new UsageError(`unknown subcommand: ${sub}`);
  }
  const opts = { sub, number: null, repo: null, head: null, target: null };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length || !argv[i + 1]) throw new UsageError(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--repo') opts.repo = next();
    else if (arg === '--head' && sub === 'pr') opts.head = next();
    else if (arg === '--sha' && sub === 'deploy') opts.target = next();
    else if (arg === '-h' || arg === '--help') return { help: true };
    else if (!arg.startsWith('-') && opts.number === null) opts.number = arg;
    else throw new UsageError(`unexpected argument: ${arg}`);
  }
  if (!opts.number || !NUM_RE.test(opts.number)) {
    throw new UsageError(`${sub} needs a positive numeric ID`);
  }
  if (opts.repo && !REPO_RE.test(opts.repo)) {
    throw new UsageError(`invalid --repo: ${opts.repo}`);
  }
  if (opts.head && !SHA_RE.test(opts.head)) {
    throw new UsageError('--head needs a full 40-character SHA');
  }
  if (sub === 'deploy' && (!opts.target || !opts.target.trim())) {
    throw new UsageError('deploy needs --sha <SHA-OR-VERSION>');
  }
  return opts;
}

export function resolvePinnedRepo(requested, env = process.env) {
  const pinned = (env.AGENT_GATE_REPO || '').trim();
  if (!pinned) return requested || null;
  if (!REPO_RE.test(pinned)) {
    throw new UsageError(`AGENT_GATE_REPO must be OWNER/NAME or HOST/OWNER/NAME: ${pinned}`);
  }
  if (requested && requested.toLowerCase() !== pinned.toLowerCase()) {
    throw new UsageError(`AGENT_GATE_REPO pins ${pinned}; --repo ${requested} is not allowed`);
  }
  return pinned;
}

function splitHostSlug(repo) {
  const parts = repo.split('/');
  if (parts.length === 3) return { host: parts[0], slug: `${parts[1]}/${parts[2]}` };
  return { host: null, slug: repo };
}

function createGh(env = process.env) {
  const runEnv = { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  return function gh(args, { allowNotFound = false } = {}) {
    const res = spawnSync('gh', args, { encoding: 'utf8', env: runEnv, maxBuffer: 20 * 1024 * 1024 });
    if (res.error) throw new GateError(`gh failed to run: ${res.error.message}`);
    if (res.status !== 0) {
      const errText = (res.stderr || res.stdout || '').trim();
      if (allowNotFound && /404|Not Found/i.test(errText)) return null;
      throw new GateError(`gh ${args.slice(0, 3).join(' ')} failed (exit ${res.status}): ${errText}`);
    }
    return res.stdout;
  };
}

function ghJson(gh, args, opts = {}) {
  const out = gh(args, opts);
  if (out === null) return null;
  try {
    return JSON.parse(out);
  } catch (err) {
    throw new GateError(`invalid JSON from gh ${args.slice(0, 3).join(' ')}: ${err.message}`);
  }
}

export function globToRegExp(pattern) {
  let clean = pattern.trim();
  if (clean.endsWith('/')) clean += '**';
  let regex = '^';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(regex + '$');
}

export function looksLikePathPattern(token) {
  if (!token || /\s/.test(token)) return false;
  if (token.startsWith('http://') || token.startsWith('https://')) return false;
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(token)) return false;
  if (token.includes('/') || token.includes('*')) return true;
  return /^(AGENTS\.md|CLAUDE\.md|SPEC\.md|README\.md|RELEASE\.md|DISTRIBUTION\.md|SECURITY\.md|PRIVACY\.md|LICENSE|NOTICE\.md|API\.md|MCP_CONTRACT\.md|CODEOWNERS|Dockerfile|compose\.yaml|pyproject\.toml|uv\.lock|package\.json|package-lock\.json|pnpm-lock\.yaml|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|\.pre-commit-config\.yaml|\.secrets\.baseline|\.gitleaks\.toml|\.gitattributes|\.env)$/i.test(token);
}

export function parseEscalationPolicy(markdown) {
  const lines = markdown.split(/\r?\n/);
  let inAlways = false;
  const bullets = [];
  let current = null;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (current) { bullets.push(current.trim()); current = null; }
      inAlways = /^##\s+Always escalate\b/i.test(line);
      continue;
    }
    if (!inAlways) continue;
    if (/^-\s+/.test(line)) {
      if (current) bullets.push(current.trim());
      current = line.replace(/^-\s+/, '');
    } else if (current && /^\s+\S/.test(line)) {
      current += ' ' + line.trim();
    } else if (current && !line.trim()) {
      bullets.push(current.trim());
      current = null;
    }
  }
  if (current) bullets.push(current.trim());

  const rules = [];
  const unclassified = [];
  for (const bullet of bullets) {
    const tokens = [...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter(looksLikePathPattern);
    if (tokens.length > 0) {
      rules.push({ patterns: tokens, excerpt: bullet.slice(0, 200) });
      // Bullets with conditional qualifiers still need semantic judgment.
      if (/\b(except|outside|unless|when|other than|not an additive|raises|regression|trades)\b/i.test(bullet)) {
        unclassified.push(bullet.slice(0, 220));
      }
    } else {
      unclassified.push(bullet.slice(0, 220));
    }
  }
  return { rules, unclassified };
}

export function matchEscalationPaths(files, policyRules) {
  const hits = [];
  const seen = new Set();
  for (const file of files) {
    const candidates = [file.path, file.previous_path].filter(Boolean);
    for (const candidate of candidates) {
      for (const rule of policyRules) {
        for (const pattern of rule.patterns) {
          if (globToRegExp(pattern).test(candidate)) {
            const key = `${candidate}::${pattern}`;
            if (!seen.has(key)) {
              seen.add(key);
              hits.push({ path: candidate, matched_pattern: pattern, rule_excerpt: rule.excerpt });
            }
          }
        }
      }
    }
  }
  return hits;
}

export function checkAuditBaseline(baseJson, headJson) {
  const violations = [];
  const metaKeys = ['version', 'roots', 'languages'];
  const metadataUnchanged = metaKeys.every(
    (k) => JSON.stringify(baseJson?.[k]) === JSON.stringify(headJson?.[k])
  );
  if (!metadataUnchanged) violations.push('metadata key (version, roots, or languages) changed');

  const otherKeys = new Set([...Object.keys(baseJson || {}), ...Object.keys(headJson || {})]);
  for (const k of metaKeys) otherKeys.delete(k);

  let noFileAdded = true;
  let countsOnlyDecreased = true;

  function compareCounts(baseObj, headObj, prefix) {
    const baseEntries = baseObj && typeof baseObj === 'object' ? baseObj : {};
    const headEntries = headObj && typeof headObj === 'object' ? headObj : {};
    for (const [key, headVal] of Object.entries(headEntries)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!(key in baseEntries)) {
        noFileAdded = false;
        violations.push(`added entry: ${path}`);
        continue;
      }
      const baseVal = baseEntries[key];
      if (typeof headVal === 'number' && typeof baseVal === 'number') {
        if (headVal > baseVal) {
          countsOnlyDecreased = false;
          violations.push(`count increased at ${path}: ${baseVal} -> ${headVal}`);
        }
      } else if (headVal && typeof headVal === 'object' && baseVal && typeof baseVal === 'object' && !Array.isArray(headVal) && !Array.isArray(baseVal)) {
        compareCounts(baseVal, headVal, path);
      } else if (JSON.stringify(baseVal) !== JSON.stringify(headVal)) {
        countsOnlyDecreased = false;
        violations.push(`non-numeric change at ${path}`);
      }
    }
  }

  for (const k of otherKeys) {
    if (!(k in (baseJson || {}))) {
      noFileAdded = false;
      violations.push(`added top-level key: ${k}`);
    } else if (k in (headJson || {})) {
      compareCounts(baseJson[k], headJson[k], k);
    }
  }

  return {
    touched: true,
    eligible: metadataUnchanged && noFileAdded && countsOnlyDecreased && violations.length === 0,
    metadata_unchanged: metadataUnchanged,
    no_file_added: noFileAdded,
    counts_only_decreased: countsOnlyDecreased,
    violations,
  };
}

export function parseSemver(ver) {
  const m = /^v?([0-9]+)\.([0-9]+)(?:\.([0-9]+))?/.exec(String(ver || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function withinSecuritySemverBound(oldVer, newVer) {
  const a = parseSemver(oldVer);
  const b = parseSemver(newVer);
  if (!a || !b) return false;
  if (a[0] === 0) return b[0] === 0 && b[1] === a[1] && compareSemver(oldVer, newVer) <= 0;
  return b[0] === a[0] && compareSemver(oldVer, newVer) <= 0;
}

export function parseLockfilePackages(filename, content) {
  const base = filename.split('/').pop();
  if (base === 'uv.lock' || base === 'Cargo.lock') {
    const pkgs = new Map();
    const blocks = content.split(/^\[\[package\]\]\s*$/m).slice(1);
    for (const block of blocks) {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
      const version = /^version\s*=\s*"([^"]+)"/m.exec(block)?.[1];
      if (name && version) {
        if (!pkgs.has(name)) pkgs.set(name, new Set());
        pkgs.get(name).add(version);
      }
    }
    return pkgs;
  }
  if (base === 'package-lock.json') {
    const parsed = JSON.parse(content);
    const pkgs = new Map();
    if (parsed.packages && typeof parsed.packages === 'object') {
      for (const [k, v] of Object.entries(parsed.packages)) {
        if (!k || !v?.version) continue;
        const name = k.replace(/^.*node_modules\//, '');
        if (!pkgs.has(name)) pkgs.set(name, new Set());
        pkgs.get(name).add(v.version);
      }
    }
    return pkgs;
  }
  return null;
}

export function diffLockfilePackages(basePkgs, headPkgs) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const name of headPkgs.keys()) {
    if (!basePkgs.has(name)) added.push(name);
  }
  for (const name of basePkgs.keys()) {
    if (!headPkgs.has(name)) removed.push(name);
  }
  for (const [name, baseVers] of basePkgs.entries()) {
    if (!headPkgs.has(name)) continue;
    const headVers = headPkgs.get(name);
    const bList = [...baseVers].sort();
    const hList = [...headVers].sort();
    if (JSON.stringify(bList) !== JSON.stringify(hList)) {
      const within = bList.length === 1 && hList.length === 1
        ? withinSecuritySemverBound(bList[0], hList[0])
        : false;
      changed.push({ name, from: bList, to: hList, within_semver_bound: within });
    }
  }
  return {
    added,
    removed,
    changed,
    no_packages_added_or_removed: added.length === 0 && removed.length === 0,
    all_within_semver_bound: changed.every((c) => c.within_semver_bound),
  };
}

export function parseCoversLines(body) {
  const lines = String(body || '').split(/\r?\n/);
  const covers = [];
  let inCovers = false;
  for (const line of lines) {
    if (/^Covers:\s*$/i.test(line.trim())) {
      inCovers = true;
      continue;
    }
    if (!inCovers) continue;
    if (/^\s*-\s+/.test(line)) {
      covers.push(line.replace(/^\s*-\s+/, '').trim());
    } else if (line.trim() === '') {
      if (covers.length > 0) break;
    } else {
      break;
    }
  }
  return covers;
}

export function extractFullShas(text) {
  return [...new Set([...String(text || '').matchAll(/\b[0-9a-f]{40}\b/g)].map((m) => m[0]))];
}

function fetchFileAtRef(gh, apiArgs, slug, path, ref) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const res = ghJson(gh, ['api', ...apiArgs, `repos/${slug}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`], { allowNotFound: true });
  if (!res || res.type !== 'file' || typeof res.content !== 'string') return null;
  return Buffer.from(res.content.replace(/\n/g, ''), 'base64').toString('utf8');
}

function inspectPr(opts, gh, env) {
  const pinnedRepo = resolvePinnedRepo(opts.repo, env);
  const repoArgs = pinnedRepo ? ['--repo', pinnedRepo] : [];

  const pr = ghJson(gh, [
    'pr', 'view', opts.number, ...repoArgs,
    '--json', 'number,url,state,headRefOid,baseRefName,headRefName,isCrossRepository,mergeable,mergeStateStatus,changedFiles,body,closingIssuesReferences',
  ]);
  if (!pr?.url || !SHA_RE.test(pr.headRefOid || '')) {
    throw new GateError(`cannot read pull request #${opts.number}`);
  }
  if (opts.head && pr.headRefOid !== opts.head) {
    throw new GateError(`PR #${opts.number} head is ${pr.headRefOid}, expected ${opts.head}`);
  }

  const m = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\//.exec(pr.url);
  if (!m) throw new GateError(`cannot parse repository from ${pr.url}`);
  const host = m[1];
  const slug = m[2];
  const repoOwner = slug.split('/')[0];
  const apiArgs = host === 'github.com' ? [] : ['--hostname', host];

  const baseBranch = ghJson(gh, ['api', ...apiArgs, `repos/${slug}/branches/${encodeURIComponent(pr.baseRefName)}`]);
  const baseSha = baseBranch?.commit?.sha;
  if (!SHA_RE.test(baseSha || '')) {
    throw new GateError(`cannot resolve base SHA for ${pr.baseRefName}`);
  }

  const compare = ghJson(gh, ['api', ...apiArgs, `repos/${slug}/compare/${baseSha}...${pr.headRefOid}`]);
  const rawFiles = Array.isArray(compare?.files) ? compare.files : [];
  const files = rawFiles.map((f) => ({
    path: f.filename,
    previous_path: f.previous_filename || null,
    status: f.status || 'modified',
  })).sort((a, b) => a.path.localeCompare(b.path));
  const filesComplete = rawFiles.length < 300 && files.length === Number(pr.changedFiles);

  // Merge allowlist presence on base branch (avoids gh api*merge* deny rule in agent shells).
  const allowlistContent = fetchFileAtRef(gh, apiArgs, slug, '.agents/merge-allowlist', baseSha);

  // Escalation policy from base branch.
  const policyText = fetchFileAtRef(gh, apiArgs, slug, '.agents/escalation.md', baseSha);
  const policySource = policyText !== null ? 'repo' : 'default';
  const parsedPolicy = policyText !== null
    ? parseEscalationPolicy(policyText)
    : {
      rules: DEFAULT_ESCALATION_PATTERNS.map((p) => ({ patterns: [p], excerpt: `default escalation pattern ${p}` })),
      unclassified: ['money, auth, sessions, permissions, secrets, DB migrations, email, production writes, skills/agent instructions, product/business decisions'],
    };
  const pathHits = matchEscalationPaths(files, parsedPolicy.rules);

  // Linked issues (closingIssuesReferences + whole-line Closes/Refs #N).
  const linkedIssueNums = new Set();
  for (const ref of pr.closingIssuesReferences || []) {
    if (ref?.number && (!ref.repository?.nameWithOwner || ref.repository.nameWithOwner.toLowerCase() === slug.toLowerCase())) {
      linkedIssueNums.add(Number(ref.number));
    }
  }
  for (const match of String(pr.body || '').matchAll(ISSUE_REF_RE)) {
    linkedIssueNums.add(Number(match[1]));
  }

  // PR comments by repo_owner starting with Owner:.
  const prCommentPages = ghJson(gh, ['api', ...apiArgs, '--paginate', '--slurp', `repos/${slug}/issues/${opts.number}/comments?per_page=100`]);
  const prComments = Array.isArray(prCommentPages) ? prCommentPages.flat() : [];
  const ownerHeadComments = (Array.isArray(prComments) ? prComments : [])
    .filter((c) => (c.user?.login || '').toLowerCase() === repoOwner.toLowerCase() && String(c.body || '').trimStart().startsWith('Owner:'))
    .map((c) => {
      const shas = extractFullShas(c.body);
      return {
        id: c.id,
        url: c.html_url || null,
        created_at: c.created_at,
        updated_at: c.updated_at,
        first_line: String(c.body || '').trim().split(/\r?\n/)[0].slice(0, 200),
        full_shas_mentioned: shas,
        matches_head: shas.includes(pr.headRefOid),
      };
    });

  // Pre-approvals on linked issues via GraphQL (gets lastEditedAt + comment timestamps).
  const preApprovals = [];
  const [ownerName, repoName] = slug.split('/');
  for (const issueNum of [...linkedIssueNums].sort((a, b) => a - b)) {
    const gql = ghJson(gh, [
      'api', ...apiArgs, 'graphql',
      '-f', 'query=query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){number url lastEditedAt comments(last:100){nodes{id url author{login} createdAt updatedAt body}}}}}',
      '-f', `o=${ownerName}`, '-f', `r=${repoName}`, '-F', `n=${issueNum}`,
    ]);
    const issue = gql?.data?.repository?.issue;
    if (!issue) continue;
    const ownerIssueComments = (issue.comments?.nodes || [])
      .filter((c) => (c.author?.login || '').toLowerCase() === repoOwner.toLowerCase() && String(c.body || '').trimStart().startsWith('Owner:'));
    for (let idx = 0; idx < ownerIssueComments.length; idx++) {
      const c = ownerIssueComments[idx];
      const firstLine = String(c.body || '').trim().split(/\r?\n/)[0];
      if (!/^Owner:\s*go and merge\b/i.test(firstLine)) continue;
      const neverEdited = c.updatedAt === c.createdAt;
      const afterIssueEdit = !issue.lastEditedAt || c.createdAt > issue.lastEditedAt;
      const laterOwnerComments = ownerIssueComments.slice(idx + 1).map((l) => ({
        url: l.url,
        created_at: l.createdAt,
        first_line: String(l.body || '').trim().split(/\r?\n/)[0].slice(0, 200),
      }));
      preApprovals.push({
        issue: issueNum,
        comment_url: c.url,
        created_at: c.createdAt,
        updated_at: c.updatedAt,
        issue_last_edited_at: issue.lastEditedAt,
        never_edited: neverEdited,
        after_issue_edit: afterIssueEdit,
        formally_valid: neverEdited && afterIssueEdit,
        covers_lines: parseCoversLines(c.body),
        later_owner_comments: laterOwnerComments,
      });
    }
  }

  // Standing exception 1: .agents/audit-baseline.json.
  let auditBaseline = { touched: false };
  if (files.some((f) => f.path === '.agents/audit-baseline.json' || f.previous_path === '.agents/audit-baseline.json')) {
    const baseText = fetchFileAtRef(gh, apiArgs, slug, '.agents/audit-baseline.json', baseSha);
    const headText = fetchFileAtRef(gh, apiArgs, slug, '.agents/audit-baseline.json', pr.headRefOid);
    if (baseText === null || headText === null) {
      auditBaseline = { touched: true, eligible: false, violations: ['audit-baseline.json missing on base or head'] };
    } else {
      auditBaseline = checkAuditBaseline(JSON.parse(baseText), JSON.parse(headText));
    }
  }

  // Standing exception 2: security fixes (dependency manifests + lockfiles + optional CHANGELOG).
  const depFiles = files.filter((f) => {
    const base = f.path.split('/').pop();
    return MANIFEST_FILES.has(base) || SUPPORTED_LOCKFILES.has(base) || UNSUPPORTED_LOCKFILES.has(base);
  });
  let securityFix = { touched: false };
  if (depFiles.length > 0) {
    const onlyDepAndChangelog = filesComplete && files.every((f) => {
      const base = f.path.split('/').pop();
      return MANIFEST_FILES.has(base) || SUPPORTED_LOCKFILES.has(base) || UNSUPPORTED_LOCKFILES.has(base) || CHANGELOG_RE.test(f.path);
    });
    const lockfiles = [];
    for (const f of depFiles) {
      const base = f.path.split('/').pop();
      if (UNSUPPORTED_LOCKFILES.has(base)) {
        lockfiles.push({ path: f.path, status: 'unsupported_lockfile' });
      } else if (SUPPORTED_LOCKFILES.has(base)) {
        const baseLock = fetchFileAtRef(gh, apiArgs, slug, f.path, baseSha);
        const headLock = fetchFileAtRef(gh, apiArgs, slug, f.path, pr.headRefOid);
        if (baseLock === null || headLock === null) {
          lockfiles.push({ path: f.path, status: 'missing_on_base_or_head' });
        } else {
          const diff = diffLockfilePackages(
            parseLockfilePackages(f.path, baseLock),
            parseLockfilePackages(f.path, headLock),
          );
          lockfiles.push({ path: f.path, status: 'checked', ...diff });
        }
      }
    }
    const ghsaIds = [...new Set([...String(pr.body || '').matchAll(GHSA_RE)].map((m) => m[0]))];
    const cveIds = [...new Set([...String(pr.body || '').matchAll(CVE_RE)].map((m) => m[0].toUpperCase()))];
    const advisories = [];
    for (const id of ghsaIds) {
      const data = ghJson(gh, ['api', ...apiArgs, `advisories?ghsa_id=${encodeURIComponent(id)}`], { allowNotFound: true });
      const first = Array.isArray(data) ? data[0] : null;
      advisories.push({
        id,
        found: Boolean(first),
        vulnerabilities: (first?.vulnerabilities || []).map((v) => ({
          package: v.package?.name || null,
          first_patched_version: v.first_patched_version || null,
        })),
      });
    }
    for (const id of cveIds) {
      const data = ghJson(gh, ['api', ...apiArgs, `advisories?cve_id=${encodeURIComponent(id)}`], { allowNotFound: true });
      const first = Array.isArray(data) ? data[0] : null;
      advisories.push({
        id,
        found: Boolean(first),
        vulnerabilities: (first?.vulnerabilities || []).map((v) => ({
          package: v.package?.name || null,
          first_patched_version: v.first_patched_version || null,
        })),
      });
    }
    securityFix = {
      touched: true,
      only_dependency_and_changelog_files: onlyDepAndChangelog,
      lockfiles,
      advisories,
    };
  }

  // Workflow runs on head SHA (report attempt > 1 as a fact, not "flaky").
  const runsRes = ghJson(gh, ['api', ...apiArgs, `repos/${slug}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`]);
  const ciRuns = (runsRes?.workflow_runs || []).map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
    attempt: Number(r.run_attempt || 1),
    rerun: Number(r.run_attempt || 1) > 1,
  }));

  return {
    kind: 'pr',
    repo: slug,
    pr: Number(pr.number),
    url: pr.url,
    state: pr.state,
    base_ref: pr.baseRefName,
    base_sha: baseSha,
    head_ref: pr.headRefName,
    head_sha: pr.headRefOid,
    is_cross_repository: Boolean(pr.isCrossRepository),
    mergeable: pr.mergeable,
    merge_state_status: pr.mergeStateStatus,
    changed_files: {
      complete: filesComplete,
      count: files.length,
      reported_count: Number(pr.changedFiles),
      paths: files,
    },
    merge_allowlist: {
      present: allowlistContent !== null,
      base_sha: baseSha,
    },
    escalation_policy: {
      source: policySource,
      base_sha: baseSha,
      path_hits: pathHits,
      unclassified_items: parsedPolicy.unclassified,
      needs_judgment: true,
    },
    owner_comments: {
      repo_owner: repoOwner,
      head_approvals: ownerHeadComments,
      pre_approvals: preApprovals,
    },
    standing_exceptions: {
      audit_baseline: auditBaseline,
      security_fix: securityFix,
    },
    ci_runs: ciRuns,
  };
}

function inspectDeploy(opts, gh, env) {
  const pinnedRepo = resolvePinnedRepo(opts.repo, env);
  const repoArgs = pinnedRepo ? ['--repo', pinnedRepo] : [];
  const issue = ghJson(gh, ['issue', 'view', opts.number, ...repoArgs, '--json', 'number,url,state']);
  if (!issue?.url) throw new GateError(`cannot read issue #${opts.number}`);
  const m = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/issues\//.exec(issue.url);
  if (!m) throw new GateError(`cannot parse repository from ${issue.url}`);
  const host = m[1];
  const slug = m[2];
  const repoOwner = slug.split('/')[0];
  const apiArgs = host === 'github.com' ? [] : ['--hostname', host];

  const commentPages = ghJson(gh, ['api', ...apiArgs, '--paginate', '--slurp', `repos/${slug}/issues/${opts.number}/comments?per_page=100`]);
  const comments = Array.isArray(commentPages) ? commentPages.flat() : [];
  const targetEsc = opts.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetRe = new RegExp(`(^|[\\s\`"'(])${targetEsc}($|[\\s\`"').,;:])`);
  const ownerComments = (Array.isArray(comments) ? comments : [])
    .filter((c) => (c.user?.login || '').toLowerCase() === repoOwner.toLowerCase() && String(c.body || '').trimStart().startsWith('Owner:'))
    .map((c) => {
      const body = String(c.body || '');
      const firstLine = body.trim().split(/\r?\n/)[0].slice(0, 200);
      return {
        id: c.id,
        url: c.html_url || null,
        created_at: c.created_at,
        updated_at: c.updated_at,
        first_line: firstLine,
        matches_target: targetRe.test(body),
      };
    });

  const latest = ownerComments[ownerComments.length - 1] || null;
  return {
    kind: 'deploy',
    repo: slug,
    issue: Number(issue.number),
    url: issue.url,
    state: issue.state,
    target: opts.target,
    repo_owner: repoOwner,
    owner_comments: ownerComments,
    latest_owner_comment_matches_target: Boolean(latest?.matches_target),
    needs_judgment: true,
  };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`agent-gate: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const gh = createGh(env);
  try {
    const result = opts.sub === 'pr' ? inspectPr(opts, gh, env) : inspectDeploy(opts, gh, env);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`agent-gate: ${err.message}`);
      return 2;
    }
    console.error(`agent-gate: ${err.message}`);
    return 1;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = main();
}
