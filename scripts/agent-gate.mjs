#!/usr/bin/env node
// Read-only deterministic gate fact-collector for pull requests and deploy
// approvals. Reports objective facts as JSON and never decides APPROVE/clear.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^([A-Za-z0-9.-]+\/)?[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
// Why: a withdrawal typed as "owner:" must not go unseen; the exact form is checked where an approval is judged.
const OWNER_RE = /^[\s*_#`>~]*owner[\s*_`~]*:/i;
const NUM_RE = /^[1-9][0-9]*$/;
const VERSION_RE = /^[A-Za-z@/_-]*[0-9]+(\.[0-9A-Za-z_+-]+)+$/;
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
"clear": a path hit, a mentioned SHA or version, or their absence settles
nothing, and the caller reads the comments and the policy itself. Exits 0 on success, 1 on GitHub or verification failure, 2 on usage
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
  // Why: a branch name or a short SHA names no exact target, so no approval can match it.
  if (sub === 'deploy' && (!opts.target || !(SHA_RE.test(opts.target) || VERSION_RE.test(opts.target)))) {
    throw new UsageError('deploy needs --sha with a full 40-character SHA or a version such as v1.2.3');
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

function requireRepo(requested, slug) {
  if (requested && requested.split('/').slice(-2).join('/').toLowerCase() !== slug.toLowerCase()) {
    throw new GateError(`GitHub answered for ${slug}, not ${requested}`);
  }
}

const NOT_FOUND = /\bHTTP 404\b|Could not resolve to an Issue\b/;

function createGh(env = process.env) {
  const runEnv = { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  return function gh(args, { allowNotFound = false } = {}) {
    const res = spawnSync('gh', args, { encoding: 'utf8', env: runEnv, maxBuffer: 20 * 1024 * 1024 });
    if (res.error) throw new GateError(`gh failed to run: ${res.error.message}`);
    if (res.status !== 0) {
      const errText = (res.stderr || res.stdout || '').trim();
      if (allowNotFound && NOT_FOUND.test(errText)) return null;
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

// A name without a slash matches in every folder, and any pattern also matches what lies under it.
export function globToRegExp(pattern) {
  let clean = pattern.trim().replace(/^\.?\//, '');
  if (clean.endsWith('/')) clean += '**';
  let regex = clean.includes('/') ? '^' : '^(?:.*/)?';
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
  return new RegExp(regex + '(?:/.*)?$');
}

export function looksLikePathPattern(token) {
  if (!token || /\s/.test(token) || /^https?:\/\//.test(token)) return false;
  if (token.includes('/') || token.includes('*')) return true;
  return /^(LICENSE|NOTICE|CODEOWNERS|Dockerfile|Makefile)$/i.test(token) || /^\.?[\w-]+(\.[\w-]+)*\.[A-Za-z][\w-]*$/.test(token) || /^\.[\w-]+$/.test(token);
}

export function parseEscalationPolicy(markdown) {
  const lines = markdown.split(/\r?\n/);
  let inAlways = false;
  let sectionFound = false;
  const loose = [];
  const bullets = [];
  let current = null;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (current) { bullets.push(current.trim()); current = null; }
      inAlways = /^##\s+Always escalate\b/i.test(line);
      sectionFound ||= inAlways;
      continue;
    }
    if (!inAlways) continue;
    if (/^[-*+]\s+/.test(line)) {
      if (current) bullets.push(current.trim());
      current = line.replace(/^[-*+]\s+/, '');
    } else if (current && /^\s+\S/.test(line)) {
      current += ' ' + line.trim();
    } else if (current && !line.trim()) {
      bullets.push(current.trim());
      current = null;
    } else if (line.trim()) {
      loose.push(line.trim());
    }
  }
  if (current) bullets.push(current.trim());
  // Why: a policy with another layout must never look like one without rules.
  if (!sectionFound) return { rules: [], unclassified: ['no "## Always escalate" section: read the whole policy'], section_found: false };

  const rules = [];
  // Why: nearly every item that names a path also reserves something no path shows, so each one still needs reading.
  const unclassified = [...bullets, ...loose];
  for (const bullet of bullets) {
    const tokens = [...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter(looksLikePathPattern);
    if (tokens.length > 0) {
      rules.push({ patterns: tokens, excerpt: bullet.slice(0, 200) });
    }
  }
  return { rules, unclassified, section_found: true };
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
      if (!Object.hasOwn(baseEntries, key)) {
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
    if (!Object.hasOwn(baseJson || {}, k)) {
      noFileAdded = false;
      violations.push(`added top-level key: ${k}`);
    } else if (!Object.hasOwn(headJson || {}, k)) {
      countsOnlyDecreased = false;
      violations.push(`removed top-level key: ${k}`);
    } else if (typeof baseJson[k] !== 'object' || typeof headJson[k] !== 'object' || !baseJson[k] || !headJson[k]) {
      if (JSON.stringify(baseJson[k]) !== JSON.stringify(headJson[k])) {
        countsOnlyDecreased = false;
        violations.push(`changed top-level key: ${k}`);
      }
    } else {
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

// Why: a pre-release or build suffix has an order of its own, so such a version is never called within bounds.
export function parseSemver(ver) {
  const m = /^v?([0-9]+)\.([0-9]+)(?:\.([0-9]+))?$/.exec(String(ver || '').trim());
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

// Why: compared part by part, since a project called good-1.0.1-evil also starts with "good-1.0.1-".
function isPythonArtifact(url, name, version) {
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._~+/%-]+$/.test(url)) return false;
  const plain = (text) => text.toLowerCase().replace(/[-_.]+/g, '-');
  const fileName = url.split('/').pop().replace(/%2B/gi, '+');
  if (fileName.endsWith('.whl')) {
    const parts = fileName.slice(0, -4).split('-');
    return (parts.length === 5 || parts.length === 6) && plain(parts[0]) === plain(name) && parts[1] === version;
  }
  const sdist = /^(.+)-([^-]+)\.(?:tar\.gz|tar\.bz2|tgz|zip)$/.exec(fileName);
  return Boolean(sdist) && plain(sdist[1]) === plain(name) && sdist[2] === version;
}

// Why: TOML can write one value in many ways, and a pattern that misses one lets a swapped download pass.
// So every line must be one that uv or Cargo writes, in its own section; any other file is not judged.
const STR = '"[ !#-\\[\\]-~]*"';
const STRS = `\\[${STR}(?:, ${STR})*\\]`;
const INT = '(?:0|[1-9][0-9]*)';
const KEY = '[A-Za-z0-9_-]+';
const DOWNLOAD = `\\{ url = ${STR}, hash = ${STR}(?:, size = ${INT})?(?:, upload-time = ${STR})? \\}`;
const NEEDS = `\\{ name = ${STR}(?:, version = ${STR})?(?:, source = \\{ registry = ${STR} \\})?(?:, extra = ${STRS})?(?:, marker = ${STR})? \\}`;
const ASKS = `\\{ name = ${STR}(?:, extras = ${STRS})?(?:, marker = ${STR})?(?:, specifier = ${STR})? \\}`;
const UV_NOTE = ' # This has no effect and is included for backwards compatibility when using relative exclude-newer values\\.';
// Section -> lines it may hold; a second pattern is the item of the list that line opens.
const LOCK_LAYOUT = {
  'uv.lock': {
    '': [[`(?:version|revision) = ${INT}`], [`requires-python = ${STR}`], ['resolution-markers = \\[', `    ${STR},`]],
    '[options]': [[`exclude-newer = ${STR}(?:${UV_NOTE})?`], [`${KEY} = ${STR}`]],
    '[options.exclude-newer-package]': [[`${KEY} = (?:${STR}|false)`]],
    '[[package]]': [
      [`(?:name|version) = ${STR}`], [`source = \\{ (?:registry|editable|virtual) = ${STR} \\}`], [`sdist = ${DOWNLOAD}`],
      ['resolution-markers = \\[', `    ${STR},`], ['dependencies = \\[', `    ${NEEDS},`], ['wheels = \\[', `    ${DOWNLOAD},`],
    ],
    '[package.optional-dependencies]': [[`${KEY} = \\[`, `    ${NEEDS},`]],
    '[package.dev-dependencies]': [[`${KEY} = \\[`, `    ${NEEDS},`]],
    '[package.metadata]': [[`provides-extras = ${STRS}`], [`requires-dist = \\[${ASKS}\\]`], ['requires-dist = \\[', `    ${ASKS},`]],
    '[package.metadata.requires-dev]': [[`${KEY} = \\[${ASKS}\\]`], [`${KEY} = \\[`, `    ${ASKS},`]],
  },
  'Cargo.lock': {
    '': [['# This file is automatically @generated by Cargo\\.'], ['# It is not intended for manual editing\\.'], [`version = ${INT}`]],
    '[[package]]': [[`(?:name|version|source|checksum) = ${STR}`], ['dependencies = \\[', ` ${STR},`]],
  },
};
for (const sections of Object.values(LOCK_LAYOUT)) {
  for (const [header, lines] of Object.entries(sections)) sections[header] = lines.map((line) => line.map((pattern) => new RegExp(`^${pattern}$`)));
}

// The packages of a uv.lock or Cargo.lock as { name, version, source, urls, entry }, or null for any other layout.
function readTomlLock(layout, content) {
  const packages = [];
  let section = '';
  let item = null;
  let seen = new Set();
  for (const line of content.split('\n')) {
    const pkg = packages.at(-1);
    if (item) {
      if (line === ']') item = null;
      else if (!item.test(line)) return null;
    } else if (line.startsWith('[')) {
      const ownSection = line.startsWith('[[package]]') || line.startsWith('[package.') === Boolean(pkg);
      if (!Object.hasOwn(layout, line) || !ownSection) return null;
      if (line === '[[package]]') {
        packages.push({ name: '', version: '', source: '', urls: [], entry: '' });
        seen = new Set();
      }
      if (seen.has(line)) return null;
      seen.add(line);
      section = line;
    } else if (line !== '') {
      const allowed = layout[section].find(([pattern]) => pattern.test(line));
      const id = `${section} ${line.startsWith('#') ? line : line.split(' = ')[0]}`;
      if (!allowed || seen.has(id)) return null;
      seen.add(id);
      item = allowed[1] || null;
      const own = section === '[[package]]' && /^(name|version|source) = (.*)$/.exec(line);
      if (own) pkg[own[1]] = own[1] === 'source' ? own[2] : own[2].slice(1, -1);
    }
    const current = packages.at(-1);
    if (!current) continue;
    current.entry += `${line}\n`;
    const url = section === '[[package]]' && /\{ url = "([^"]*)"/.exec(line);
    if (url) current.urls.push(url[1]);
  }
  return item || !packages.length || packages.some((p) => !p.name) ? null : packages;
}

// Name -> versions, where each came from, and the whole entries, so a swapped
// source or hash under an unchanged version still shows, and so does a download
// whose file name is not that package at that version.
export function parseLockfilePackages(filename, content) {
  const base = filename.split('/').pop();
  const pkgs = new Map();
  const add = (name, version, source, entry, artifactsMatch) => {
    if (!pkgs.has(name)) pkgs.set(name, { versions: new Set(), sources: new Set(), entries: [], artifactsMatch: true });
    const pkg = pkgs.get(name);
    pkg.versions.add(version);
    pkg.sources.add(source);
    pkg.entries.push(entry);
    pkg.artifactsMatch &&= artifactsMatch;
  };
  if (Object.hasOwn(LOCK_LAYOUT, base)) {
    const packages = readTomlLock(LOCK_LAYOUT[base], content);
    for (const { name, version, source, urls, entry } of packages || []) {
      const hosts = [...new Set(urls.map((url) => url.split('/').slice(0, 3).join('/')))].sort();
      add(name, version, [source, ...hosts].join(' '), entry.trim(), urls.every((url) => isPythonArtifact(url, name, version)));
    }
    return packages && pkgs;
  }
  if (base === 'package-lock.json') {
    const parsed = JSON.parse(content);
    // Why: version 2 also holds an older list that only old npm versions install from.
    if (!parsed.packages || typeof parsed.packages !== 'object' || parsed.dependencies) return null;
    for (const [k, v] of Object.entries(parsed.packages)) {
      if (!k) continue;
      const name = k.replace(/^.*node_modules\//, '');
      let source = v?.link ? 'link' : '';
      let artifactsMatch = !v?.name || v.name === name;
      if (v?.resolved && !v.link) {
        const remote = /^https?:/.test(v.resolved);
        source = remote ? new URL(v.resolved).origin : v.resolved;
        artifactsMatch &&= remote && decodeURIComponent(new URL(v.resolved).pathname) === `/${name}/-/${name.split('/').pop()}-${v.version}.tgz`;
      }
      add(name, v?.version || '', source, JSON.stringify([k, v]), artifactsMatch);
    }
    return pkgs;
  }
  return null;
}

// What a lockfile holds besides its packages: the header, options, the project's own npm entry.
export function lockfileRest(filename, content) {
  if (filename.split('/').pop() !== 'package-lock.json') return content.split(/^\[\[package\]\]$/m)[0].trim();
  const { packages, ...rest } = JSON.parse(content);
  return JSON.stringify([rest, packages?.['']]);
}

export function diffLockfilePackages(basePkgs, headPkgs) {
  const added = [...headPkgs.keys()].filter((name) => !basePkgs.has(name));
  const removed = [...basePkgs.keys()].filter((name) => !headPkgs.has(name));
  const changed = [];
  const sourceChanged = [];
  const changedWithoutVersion = [];
  const artifactMismatch = [];
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  for (const [name, before] of basePkgs) {
    const after = headPkgs.get(name);
    if (!after) continue;
    if (!same(before.sources, after.sources)) sourceChanged.push(name);
    if (!after.artifactsMatch && !same(before.entries, after.entries)) artifactMismatch.push(name);
    if (!same(before.versions, after.versions)) {
      const from = [...before.versions].sort();
      const to = [...after.versions].sort();
      const within = from.length === 1 && to.length === 1 && withinSecuritySemverBound(from[0], to[0]);
      changed.push({ name, from, to, within_semver_bound: within });
    } else if (!same(before.entries, after.entries)) {
      changedWithoutVersion.push(name);
    }
  }
  return {
    added,
    removed,
    changed,
    source_changed: sourceChanged,
    artifact_name_mismatch: artifactMismatch,
    changed_without_version: changedWithoutVersion,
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
    } else if (covers.length > 0 && /^\s+\S/.test(line)) {
      covers[covers.length - 1] += ` ${line.trim()}`;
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

// Why: the JSON form of the contents API returns an empty string for a file over 1 MB, which would read as a lockfile without packages.
function fetchFileAtRef(gh, apiArgs, slug, path, ref) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return gh(['api', ...apiArgs, '-H', 'Accept: application/vnd.github.raw+json', `repos/${slug}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`], { allowNotFound: true });
}

function inspectPr(opts, gh, env) {
  const pinnedRepo = resolvePinnedRepo(opts.repo, env);
  const repoArgs = pinnedRepo ? ['--repo', pinnedRepo] : [];

  const pr = ghJson(gh, [
    'pr', 'view', opts.number, ...repoArgs,
    '--json', 'number,url,state,headRefOid,baseRefName,headRefName,isCrossRepository,mergeable,mergeStateStatus,changedFiles,body,closingIssuesReferences,statusCheckRollup',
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
  requireRepo(pinnedRepo, slug);
  const repoOwner = slug.split('/')[0];
  const apiArgs = host === 'github.com' ? [] : ['--hostname', host];

  const baseBranch = ghJson(gh, ['api', ...apiArgs, `repos/${slug}/branches/${encodeURIComponent(pr.baseRefName)}`]);
  const baseSha = baseBranch?.commit?.sha;
  if (!SHA_RE.test(baseSha || '')) {
    throw new GateError(`cannot resolve base SHA for ${pr.baseRefName}`);
  }

  const compare = ghJson(gh, ['api', ...apiArgs, `repos/${slug}/compare/${baseSha}...${pr.headRefOid}`]);
  // Why: main moves on under an open branch, so what the branch itself changed shows only against the commit it left.
  const mergeBaseSha = compare?.merge_base_commit?.sha;
  if (!SHA_RE.test(mergeBaseSha || '')) throw new GateError(`cannot resolve the merge base of #${opts.number}`);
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
      unclassified: ['money, auth, sessions, permissions, secrets, DB migrations, email, production writes, deploy, release, CI or hosting configuration and the build scripts it runs, skills/agent instructions, product/business decisions'],
      section_found: null,
    };
  const pathHits = matchEscalationPaths(files, parsedPolicy.rules);

  // Linked issues (closingIssuesReferences + whole-line Closes/Refs #N).
  const linkedIssueNums = new Set();
  const issuesNotRead = [];
  for (const ref of pr.closingIssuesReferences || []) {
    if (!ref?.number) continue;
    const issueRepo = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\//.exec(ref.url || '')?.[1];
    // Why: the same number in this repository is another issue, and its approval is not this one's.
    if (issueRepo?.toLowerCase() === slug.toLowerCase()) linkedIssueNums.add(Number(ref.number));
    else issuesNotRead.push(ref.url || `#${ref.number} in an unknown repository`);
  }
  for (const match of String(pr.body || '').matchAll(ISSUE_REF_RE)) {
    linkedIssueNums.add(Number(match[1]));
  }

  // Why: "Refs #12." or a list links nothing, yet an owner's word may stand there.
  const otherReferences = [...new Set([...String(pr.body || '').matchAll(/(?<![\w&])(?:[\w.-]+\/[\w.-]+)?#[0-9]{1,7}\b|https?:\/\/[^\s)>\]]+\/(?:issues|pull)\/[0-9]+/g)].map((match) => match[0]))]
    .filter((ref) => !(/^#/.test(ref) && (linkedIssueNums.has(Number(ref.slice(1))) || ref === `#${opts.number}`)));

  // PR comments by repo_owner starting with Owner:.
  const prCommentPages = ghJson(gh, ['api', ...apiArgs, '--paginate', '--slurp', `repos/${slug}/issues/${opts.number}/comments?per_page=100`]);
  const prComments = Array.isArray(prCommentPages) ? prCommentPages.flat() : [];
  const ownerHeadComments = (Array.isArray(prComments) ? prComments : [])
    .filter((c) => (c.user?.login || '').toLowerCase() === repoOwner.toLowerCase() && OWNER_RE.test(c.body || ''))
    .map((c) => {
      const shas = extractFullShas(c.body);
      return {
        id: c.id,
        url: c.html_url || null,
        created_at: c.created_at,
        updated_at: c.updated_at,
        body: String(c.body || '').trim(),
        full_shas_mentioned: shas,
        mentions_head: shas.includes(pr.headRefOid),
      };
    });

  // Pre-approvals on linked issues via GraphQL (gets lastEditedAt + comment timestamps).
  const preApprovals = [];
  const onLinkedIssues = [];
  const [ownerName, repoName] = slug.split('/');
  for (const issueNum of [...linkedIssueNums].sort((a, b) => a - b)) {
    const gql = ghJson(gh, [
      'api', ...apiArgs, 'graphql',
      '-f', 'query=query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){number url lastEditedAt comments(last:100){pageInfo{hasPreviousPage} nodes{id url author{login} createdAt updatedAt body}}}}}',
      '-f', `o=${ownerName}`, '-f', `r=${repoName}`, '-F', `n=${issueNum}`,
    ], { allowNotFound: true });
    const issue = gql?.data?.repository?.issue;
    if (!issue) {
      issuesNotRead.push(`https://${host}/${slug}/issues/${issueNum}`);
      continue;
    }
    if (issue.comments?.pageInfo?.hasPreviousPage) issuesNotRead.push(`${issue.url}: only the newest 100 comments were read`);
    const ownerIssueComments = (issue.comments?.nodes || [])
      .filter((c) => (c.author?.login || '').toLowerCase() === repoOwner.toLowerCase() && OWNER_RE.test(c.body || ''));
    onLinkedIssues.push(...ownerIssueComments.map((c) => ({ issue: issueNum, url: c.url, created_at: c.createdAt, updated_at: c.updatedAt, body: String(c.body || '').trim() })));
    for (let idx = 0; idx < ownerIssueComments.length; idx++) {
      const c = ownerIssueComments[idx];
      const firstLine = String(c.body || '').trim().split(/\r?\n/)[0];
      if (!/^Owner:\s*go and merge\b/i.test(firstLine)) continue;
      // Why: "go and merge once I tested it" is a condition, not the agreed form.
      const exactForm = /^Owner:\s*go and merge\.?$/.test(firstLine.trim());
      const neverEdited = c.updatedAt === c.createdAt;
      const afterIssueEdit = !issue.lastEditedAt || c.createdAt > issue.lastEditedAt;
      const laterOwnerComments = ownerIssueComments.slice(idx + 1).map((l) => ({
        url: l.url,
        created_at: l.createdAt,
        body: String(l.body || '').trim(),
      }));
      preApprovals.push({
        issue: issueNum,
        comment_url: c.url,
        created_at: c.createdAt,
        updated_at: c.updatedAt,
        issue_last_edited_at: issue.lastEditedAt,
        body: String(c.body || '').trim(),
        exact_form: exactForm,
        never_edited: neverEdited,
        after_issue_edit: afterIssueEdit,
        formally_valid: exactForm && neverEdited && afterIssueEdit,
        covers_lines: parseCoversLines(c.body),
        later_owner_comments: laterOwnerComments,
      });
    }
  }

  // Standing exception 1: .agents/audit-baseline.json.
  let auditBaseline = { touched: false };
  if (files.some((f) => f.path === '.agents/audit-baseline.json' || f.previous_path === '.agents/audit-baseline.json')) {
    const baseText = fetchFileAtRef(gh, apiArgs, slug, '.agents/audit-baseline.json', mergeBaseSha);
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
    const onlyDepAndChangelog = filesComplete && files.every((f) => [f.path, f.previous_path].filter(Boolean).every((path) => {
      const base = path.split('/').pop();
      return MANIFEST_FILES.has(base) || SUPPORTED_LOCKFILES.has(base) || UNSUPPORTED_LOCKFILES.has(base) || CHANGELOG_RE.test(path);
    }));
    const lockfiles = [];
    for (const f of depFiles) {
      const base = f.path.split('/').pop();
      if (UNSUPPORTED_LOCKFILES.has(base)) {
        lockfiles.push({ path: f.path, status: 'unsupported_lockfile' });
      } else if (SUPPORTED_LOCKFILES.has(base)) {
        const baseLock = fetchFileAtRef(gh, apiArgs, slug, f.path, mergeBaseSha);
        const headLock = fetchFileAtRef(gh, apiArgs, slug, f.path, pr.headRefOid);
        if (baseLock === null || headLock === null) {
          lockfiles.push({ path: f.path, status: 'missing_on_base_or_head' });
        } else {
          const basePkgs = parseLockfilePackages(f.path, baseLock);
          const headPkgs = parseLockfilePackages(f.path, headLock);
          lockfiles.push(basePkgs && headPkgs
            ? { path: f.path, status: 'checked', ...diffLockfilePackages(basePkgs, headPkgs), changed_outside_packages: lockfileRest(f.path, baseLock) !== lockfileRest(f.path, headLock) }
            : { path: f.path, status: 'unsupported_lockfile' });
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
          vulnerable_version_range: v.vulnerable_version_range || null,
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
          vulnerable_version_range: v.vulnerable_version_range || null,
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
  const ciRunsComplete = Number(runsRes?.total_count) === (runsRes?.workflow_runs || []).length;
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
    merge_base_sha: mergeBaseSha,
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
      section_found: parsedPolicy.section_found,
      base_sha: baseSha,
      path_hits: pathHits,
      unclassified_items: parsedPolicy.unclassified,
      needs_judgment: true,
    },
    owner_comments: {
      repo_owner: repoOwner,
      on_pull_request: ownerHeadComments,
      on_linked_issues: onLinkedIssues,
      pre_approvals: preApprovals,
      issues_not_read: issuesNotRead,
      other_references: otherReferences,
    },
    standing_exceptions: {
      audit_baseline: auditBaseline,
      security_fix: securityFix,
    },
    status_checks: (pr.statusCheckRollup || []).map((c) => ({ name: c.name || c.context || null, status: c.status || null, conclusion: c.conclusion || c.state || null })),
    workflow_runs_complete: ciRunsComplete,
    workflow_runs: ciRuns,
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
  requireRepo(pinnedRepo, slug);
  const repoOwner = slug.split('/')[0];
  const apiArgs = host === 'github.com' ? [] : ['--hostname', host];

  const commentPages = ghJson(gh, ['api', ...apiArgs, '--paginate', '--slurp', `repos/${slug}/issues/${opts.number}/comments?per_page=100`]);
  const comments = Array.isArray(commentPages) ? commentPages.flat() : [];
  // Why: a release is called both 1.2.3 and v1.2.3.
  const targetEsc = opts.target.replace(/^v(?=[0-9])/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/^(?=[0-9]+\\\.)/, 'v?');
  const targetRe = new RegExp(`(?<![0-9A-Za-z._/@+-])${targetEsc}(?![0-9A-Za-z_/@+-]|\\.[0-9A-Za-z])`);
  const ownerComments = (Array.isArray(comments) ? comments : [])
    .filter((c) => (c.user?.login || '').toLowerCase() === repoOwner.toLowerCase() && OWNER_RE.test(c.body || ''))
    .map((c) => {
      const body = String(c.body || '');
      return {
        id: c.id,
        url: c.html_url || null,
        created_at: c.created_at,
        updated_at: c.updated_at,
        never_edited: c.updated_at === c.created_at,
        body: body.trim(),
        mentions_target: targetRe.test(body),
      };
    });

  return {
    kind: 'deploy',
    repo: slug,
    issue: Number(issue.number),
    url: issue.url,
    state: issue.state,
    target: opts.target,
    repo_owner: repoOwner,
    owner_comments: ownerComments,
    any_owner_comment_mentions_target: ownerComments.some((c) => c.mentions_target),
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
