'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const vm = require('node:vm');

const {
  discoverOmarchyUsageRecords,
  harnessTag,
  normalizeOmarchyQuota,
  omarchyConfig,
  readOmarchyUsageRecord,
  renderOmarchyQuota,
  renderOmarchyQuotaWatch,
  renderPulse,
  renderSession,
  summarizeOmarchyActivity,
} = require('../plugin');

function decodeSvg(dataUri) {
  return Buffer.from(dataUri.split(',')[1], 'base64').toString('utf8');
}

const NOW = Date.parse('2026-12-08T12:00:00Z');
const FUTURE = '2026-12-08T15:00:00Z';

function agyRecord(overrides = {}) {
  return {
    id: 'agy',
    name: 'Gemini',
    updatedAt: '2026-12-08T11:55:00Z',
    limitsFetchedAt: NOW - 5 * 60_000,
    limitsStale: false,
    limits: [
      { label: 'Session (5-hour)', title: 'Session', percent: 0.12, resetsAt: FUTURE },
      { label: 'Weekly (7-day)', title: 'Weekly', percent: 0.06, resetsAt: '2026-12-14T08:00:00Z' },
      { label: 'Claude', title: 'Claude', percent: 0.5, resetsAt: FUTURE },
    ],
    todayTotalTokens: 1_200_000,
    todaySessions: 4,
    recentDays: [
      { date: '2026-12-07', messageCount: 2_000_000 },
      { date: '2026-12-08', messageCount: 1_200_000 },
    ],
    ...overrides,
  };
}

function grokRecord(overrides = {}) {
  return {
    id: 'grok',
    name: 'Grok',
    updatedAt: '2026-12-08T11:50:00Z',
    limits: [
      { label: 'Monthly', percent: 0.22, resetsAt: '2027-01-01T00:00:00Z' },
    ],
    todayTotalTokens: 500_000,
    todaySessions: 2,
    recentDays: [
      { date: '2026-12-07', messageCount: 300_000 },
      { date: '2026-12-08', messageCount: 500_000 },
    ],
    ...overrides,
  };
}

function claudeRecord(overrides = {}) {
  return {
    id: 'claude',
    name: 'Claude',
    updatedAt: '2026-12-08T11:56:00Z',
    limits: [
      { label: 'Session (5-hour)', percent: 0.41, resetsAt: FUTURE },
      { label: 'Weekly (7-day)', percent: 0.06, resetsAt: '2026-12-14T08:00:00Z' },
    ],
    todayTotalTokens: 3_000_000,
    todaySessions: 6,
    recentDays: [
      { date: '2026-12-07', messageCount: 1_000_000 },
      { date: '2026-12-08', messageCount: 3_000_000 },
    ],
    ...overrides,
  };
}

test('normalizes Gemini (agy) and Grok limits from Omarchy records', () => {
  const agy = normalizeOmarchyQuota(agyRecord(), NOW);
  assert.deepEqual(agy.windows.map((w) => [w.label, w.remainingPercent]), [['5H', 88], ['7D', 94]]);
  assert.match(decodeSvg(renderOmarchyQuota('agy', agyRecord(), undefined, NOW)), /GEMINI LEFT[\s\S]*88% \| 94%[\s\S]*5H \| 7D \| 5M/);

  const grok = normalizeOmarchyQuota(grokRecord(), NOW);
  assert.deepEqual(grok.windows.map((w) => [w.label, w.remainingPercent]), [['MO', 78]]);
  assert.match(decodeSvg(renderOmarchyQuota('grok', grokRecord(), undefined, NOW)), /GROK LEFT[\s\S]*78%[\s\S]*MO \| 10M/);

  const grokWeekly = grokRecord({ limits: [{ label: 'Weekly', percent: 0.35, resetsAt: FUTURE }] });
  assert.match(decodeSvg(renderOmarchyQuota('grok', grokWeekly, undefined, NOW)), /GROK LEFT[\s\S]*65%[\s\S]*WK/);
});

test('marks a provider stale when Omarchy sets limitsStale', () => {
  const svg = decodeSvg(renderOmarchyQuota('agy', agyRecord({ limitsStale: true }), undefined, NOW));
  assert.match(svg, /GEMINI STALE/);
});

test('discovers Omarchy usage records in order.json order and rejects invalid ids', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opendeck-omarchy-discover-'));
  const usageDir = path.join(root, 'usage');
  fs.mkdirSync(usageDir);
  try {
    fs.writeFileSync(path.join(usageDir, 'claude.json'), JSON.stringify(claudeRecord()));
    fs.writeFileSync(path.join(usageDir, 'agy.json'), JSON.stringify(agyRecord()));
    fs.writeFileSync(path.join(usageDir, 'grok.json'), JSON.stringify(grokRecord()));
    fs.writeFileSync(path.join(usageDir, 'bad.json'), '{broken');
    fs.writeFileSync(path.join(usageDir, 'wrong.json'), JSON.stringify({ id: 'other' }));
    fs.writeFileSync(path.join(root, 'order.json'), JSON.stringify(['agy', 'grok/work@example.com', 'claude']));

    const records = discoverOmarchyUsageRecords(usageDir, path.join(root, 'order.json'));
    assert.deepEqual(records.map((r) => r.id), ['agy', 'grok', 'claude']);
    assert.throws(() => readOmarchyUsageRecord('../escape', usageDir), /invalid provider id/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Quota Watch mirrors Omarchy alarming state and keeps the tightest provider visible', () => {
  const healthy = decodeSvg(renderOmarchyQuotaWatch([claudeRecord(), agyRecord(), grokRecord(), { id: 'local', limits: [] }], NOW));
  assert.match(healthy, />QUOTAS</);
  assert.match(healthy, />CLD<[\s\S]*>59%</);
  assert.match(healthy, />GEM<[\s\S]*>88%</);
  assert.match(healthy, />GRK<[\s\S]*>78%</);
  assert.doesNotMatch(healthy, /LOC/);

  const alarming = decodeSvg(renderOmarchyQuotaWatch([
    claudeRecord(),
    agyRecord(),
    grokRecord(),
    { id: 'codex', name: 'Codex', updatedAt: '2026-12-08T11:55:00Z', limits: [{ label: 'Session (5-hour)', percent: 0.94, resetsAt: FUTURE }] },
  ], NOW));
  assert.match(alarming, /#ef4444/);
  assert.match(alarming, />LOW CODEX</);
  assert.match(alarming, />CDX<[\s\S]*>6%</);

  const empty = decodeSvg(renderOmarchyQuotaWatch([{ id: 'local', limits: [] }], NOW));
  assert.match(empty, /NO DATA/);
});

test('combines Omarchy activity across multiple providers', () => {
  const today = summarizeOmarchyActivity([claudeRecord(), agyRecord(), grokRecord()], 24, 'AGENTS');
  assert.deepEqual(today, { title: 'AGENTS TODAY', tokens: 4_700_000, footer: '12 sessions' });
  const week = summarizeOmarchyActivity([claudeRecord(), agyRecord(), grokRecord()], 168, 'AGENTS');
  assert.deepEqual(week, { title: 'AGENTS 2D', tokens: 8_000_000, footer: '2 active days' });
});

test('renders harness badges on session cards and attention target on pulse', () => {
  assert.equal(harnessTag('claude-code'), 'CLD');
  assert.equal(harnessTag('agy'), 'AGY');
  assert.equal(harnessTag('grok'), 'GRK');
  assert.equal(harnessTag('codex'), 'CDX');
  assert.equal(harnessTag('opencode'), 'OC');

  const sessionSvg = decodeSvg(renderSession({
    address: 't2',
    agent: 'agy',
    agent_status: 'working',
    space: 'DEV',
    displayLabel: 'statusline',
  }, true));
  assert.match(sessionSvg, />AGY</);
  assert.match(sessionSvg, /DEV \| t2/);

  const pulseSvg = decodeSvg(renderPulse([
    { address: 't1', agent: 'claude', agent_status: 'working', space: 'DEV', displayLabel: 'api', status_ms: 2 },
    { address: 't2', agent: 'agy', agent_status: 'blocked', space: 'SETUP', displayLabel: 'deck', status_ms: 1 },
  ], true));
  assert.match(pulseSvg, /1 BLOCKED/);
  assert.match(pulseSvg, /AGY deck \| 2 live/);
});

test('omarchyConfig maps legacy source claude and generic source omarchy settings', () => {
  assert.deepEqual(omarchyConfig({ settings: { source: 'claude' } }), { provider: 'claude', providers: null });
  assert.deepEqual(omarchyConfig({ settings: { source: 'omarchy', provider: 'agy' } }), { provider: 'agy', providers: null });
  assert.deepEqual(omarchyConfig({ settings: { source: 'omarchy' } }), { provider: 'all', providers: null });
  assert.deepEqual(omarchyConfig({ settings: { source: 'omarchy', providers: ['claude', 'agy'] } }), { provider: 'all', providers: ['claude', 'agy'] });
  assert.equal(omarchyConfig({ settings: {} }), null);
});

test('runtime: source omarchy renders per-provider and watch keys and refreshes on press', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opendeck-omarchy-runtime-'));
  const usageDir = path.join(root, 'usage');
  fs.mkdirSync(usageDir);
  const argsFile = path.join(root, 'args');
  const collector = path.join(root, 'collector');
  fs.writeFileSync(collector, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${argsFile}"\n`, { mode: 0o755 });
  const fresh = new Date().toISOString();
  const future = new Date(Date.now() + 60 * 60_000).toISOString();
  fs.writeFileSync(path.join(usageDir, 'claude.json'), JSON.stringify(claudeRecord({ updatedAt: fresh, limits: [{ label: 'Session (5-hour)', percent: 0.4, resetsAt: future }] })));
  fs.writeFileSync(path.join(usageDir, 'agy.json'), JSON.stringify(agyRecord({ updatedAt: fresh, limitsFetchedAt: Date.now(), limits: [{ label: 'Session (5-hour)', percent: 0.1, resetsAt: future }] })));
  fs.writeFileSync(path.join(usageDir, 'grok.json'), JSON.stringify(grokRecord({ updatedAt: fresh, limits: [{ label: 'Monthly', percent: 0.25, resetsAt: future }] })));
  fs.writeFileSync(path.join(root, 'order.json'), JSON.stringify(['claude', 'agy', 'grok']));

  const messages = [];
  let socket;
  class DeckSocket {
    static OPEN = 1;
    readyState = 1;
    listeners = new Map();
    constructor() { socket = this; }
    addEventListener(event, callback) { this.listeners.set(event, callback); }
    send(raw) { messages.push(JSON.parse(raw)); }
    emit(event, data) { this.listeners.get(event)({ data }); }
  }
  const runtimeModule = { exports: {} };
  const runtimeRequire = (name) => require(name);
  runtimeRequire.main = runtimeModule;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../plugin.js'), 'utf8'), {
    require: runtimeRequire, module: runtimeModule, Buffer, Date, WebSocket: DeckSocket, setTimeout, clearTimeout,
    setInterval: () => {}, console: { error: () => {} },
    process: {
      argv: ['node', 'plugin.js', '-port', '1', '-pluginUUID', 'fixture', '-registerEvent', 'registerPlugin'],
      env: { ...process.env, OMARCHY_AGENTS_USAGE_DIR: usageDir, OMARCHY_AGENT_USAGE_UPDATE: collector },
    },
  }, { filename: 'plugin.js' });
  socket.emit('open');
  const event = (name, action, context, settings) => socket.emit('message', JSON.stringify({ event: name, action, context, payload: { settings } }));
  const image = (context) => {
    const message = messages.findLast((item) => item.event === 'setImage' && item.context === context);
    return message ? decodeSvg(message.payload.image) : '';
  };
  try {
    event('willAppear', 'dev.krzysztof.agents.quota', 'gem', { source: 'omarchy', provider: 'agy' });
    event('willAppear', 'dev.krzysztof.agents.quota', 'watch', { source: 'omarchy', provider: 'all' });
    assert.match(image('gem'), /GEMINI LEFT[\s\S]*90%/);
    assert.match(image('watch'), /CLD[\s\S]*60%[\s\S]*GEM[\s\S]*90%[\s\S]*GRK[\s\S]*75%/);

    event('keyDown', 'dev.krzysztof.agents.quota', 'gem', { source: 'omarchy', provider: 'agy' });
    event('keyDown', 'dev.krzysztof.agents.quota', 'watch', { source: 'omarchy', provider: 'all' });
    const deadline = Date.now() + 5000;
    while (messages.filter((item) => item.event === 'showOk').length < 2) {
      assert.ok(Date.now() < deadline, 'presses did not complete');
      await delay(10);
    }
    const calls = fs.readFileSync(argsFile, 'utf8').trim().split('\n').sort();
    assert.deepEqual(calls, ['--limits-only', '--limits-only agy']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
