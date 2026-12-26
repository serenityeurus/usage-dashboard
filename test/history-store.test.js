// History database (src/history-store.js): migrations, idempotent ingestion,
// live ∪ stored merging through the real providers, rollups, quota snapshots
// and failure handling. Every test uses a fresh file under the OS temp dir.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DefaultHistoryDbPath, historyDbPathFromEnv } from '../src/config.js';
import { createDashboardState } from '../src/dashboard-state.js';
import { mergeRecords, migrate, Migrations, openHistoryStore, SchemaVersion } from '../src/history-store.js';
import { createBraveProvider } from '../src/providers/brave/index.js';
import { createClaudeProvider } from '../src/providers/claude/index.js';
import { createSearxngProvider } from '../src/providers/searxng/index.js';

const TestDir = path.dirname(fileURLToPath(import.meta.url));
const PricingPath = path.join(TestDir, '..', 'config', 'pricing.json');
const silentLogger = { log() {}, error() {} };
const temporaryDirs = [];

function temporaryDbPath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-dashboard-history-'));
  temporaryDirs.push(directory);
  return path.join(directory, 'nested', 'usage-dashboard.db'); // parent is created on open
}

afterEach(() => {
  while (temporaryDirs.length) fs.rmSync(temporaryDirs.pop(), { recursive: true, force: true });
});

// claude-opus-5-5 output is $20 per million tokens: 1M output tokens = $20.
function usageRecord(messageId, timestamp, overrides = {}) {
  return {
    messageId,
    model: 'claude-opus-5-5',
    timestamp,
    projectDir: '-Users-testuser--openclaw-workspace-droid',
    sessionId: 'session-a',
    inputTokens: 0,
    outputTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    serverWebSearchRequests: 0,
    ...overrides,
  };
}

function searchCall(toolUseId, timestamp, recordedProvider = 'searxng', overrides = {}) {
  return {
    toolUseId, timestamp, projectDir: '-Users-testuser--openclaw-workspace-droid', sessionId: 'session-a', recordedProvider, ...overrides,
  };
}

function liveScan({ usageRecords = [], webSearchCalls = [], rateLimitEvents = [] } = {}) {
  return { usageRecords, webSearchCalls, rateLimitEvents, stats: { fileCount: 1 } };
}

// A scanner whose result the test swaps between refreshes (transcripts deleted, changed, ...).
function mutableScanner(initial) {
  const scanner = { current: initial, scan: async () => scanner.current };
  return scanner;
}

const Now = new Date('2026-12-26T18:00:00Z'); // 13:00 in America/Detroit
const TimeZone = 'America/Detroit';

function buildState({ scanner, historyStore, clock = () => Now }) {
  const providers = [
    createClaudeProvider({ pricingFilePath: PricingPath, adminKey: '', timeZone: TimeZone }),
    createBraveProvider({ apiKey: '', costPer1k: 5, monthlyCreditUsd: 5, timeZone: TimeZone, quotaProbeMode: 'false', webSearchProvider: 'searxng' }),
    createSearxngProvider({ baseUrl: '', timeZone: TimeZone, webSearchProvider: 'searxng' }),
  ];
  return createDashboardState({ providers, transcriptScanner: scanner, timeZone: TimeZone, clock, historyStore, logger: silentLogger });
}

const claudeWindows = (snapshot) => snapshot.providers.claude.summary.windows;
const tableCount = (store, table) => store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

describe('history database: migrations', () => {
  it('creates the schema on an empty database and records the version', () => {
    const dbPath = temporaryDbPath();
    const store = openHistoryStore({ dbPath, logger: silentLogger });
    const tables = store.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
    for (const table of ['daily_usage', 'meta', 'quota_snapshots', 'rate_limit_events', 'refresh_runs', 'schema_migrations', 'usage_records', 'web_search_calls']) {
      assert.ok(tables.includes(table), `missing ${table}`);
    }
    assert.deepEqual(store.database.prepare('SELECT version FROM schema_migrations').all().map((row) => row.version), [SchemaVersion]);
    assert.equal(store.database.prepare('PRAGMA user_version').get().user_version, SchemaVersion);
    assert.equal(store.database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(store.status().counts.usageRecords, 0);
    assert.equal(store.status().backfilledAt, null);
    store.close();
  });

  it('is a no-op on an up-to-date database and keeps the data', () => {
    const dbPath = temporaryDbPath();
    const first = openHistoryStore({ dbPath, logger: silentLogger });
    first.ingestTranscripts(liveScan({ usageRecords: [usageRecord('m1', '2026-12-20T15:00:00Z')] }));
    first.close();
    const second = openHistoryStore({ dbPath, logger: silentLogger });
    assert.equal(second.database.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 1);
    assert.equal(second.status().counts.usageRecords, 1);
    second.close();
  });

  it('applies only pending migrations, each recorded once', () => {
    const database = new DatabaseSync(':memory:');
    const migrations = [
      { version: 1, name: 'one', sql: 'CREATE TABLE a (x INTEGER)' },
      { version: 2, name: 'two', sql: 'CREATE TABLE b (y INTEGER)' },
    ];
    assert.deepEqual(migrate(database, migrations.slice(0, 1)).applied, [1]);
    assert.deepEqual(migrate(database, migrations).applied, [2]);
    assert.deepEqual(migrate(database, migrations).applied, []);
    database.close();
  });

  it('rolls back a failing migration and refuses a newer schema', () => {
    const database = new DatabaseSync(':memory:');
    assert.throws(() => migrate(database, [{ version: 1, name: 'bad', sql: 'CREATE TABLE ok (x); NOT SQL' }]), /migration v1 failed/);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ok'").get().n, 0);
    migrate(database, [...Migrations, { version: SchemaVersion + 1, name: 'future', sql: 'CREATE TABLE future (x)' }]);
    assert.throws(() => migrate(database, Migrations), /newer than this dashboard understands/);
    database.close();
  });
});

describe('history database: idempotent ingestion', () => {
  it('re-ingesting the same records replaces and never double-counts', async () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    const scanner = mutableScanner(liveScan({
      usageRecords: [usageRecord('m1', '2026-12-20T15:00:00Z'), usageRecord('m2', '2026-12-26T15:00:00Z')],
      webSearchCalls: [searchCall('t1', '2026-12-26T15:00:00Z')],
    }));
    const state = buildState({ scanner, historyStore: store });
    const first = await state.refresh('startup');
    assert.equal(first.providers.claude.detail.scan.history.rowsWritten, 3);
    assert.ok(store.status().backfilledAt, 'first ingestion is the backfill');
    const dailyAfterFirst = store.database.prepare('SELECT * FROM daily_usage ORDER BY provider, day').all();

    const second = await state.refresh('refresh');
    const third = await state.refresh('refresh');
    assert.equal(second.providers.claude.detail.scan.history.rowsWritten, 0, 'unchanged records are not rewritten');
    assert.equal(tableCount(store, 'usage_records'), 2);
    assert.equal(tableCount(store, 'web_search_calls'), 1);
    assert.deepEqual(claudeWindows(third).allTime, claudeWindows(first).allTime);
    assert.equal(claudeWindows(third).allTime.costUsd, 40);
    assert.deepEqual(store.database.prepare('SELECT * FROM daily_usage ORDER BY provider, day').all(), dailyAfterFirst);

    // A record that changes under the same id replaces the stored copy.
    scanner.current = liveScan({
      usageRecords: [usageRecord('m1', '2026-12-20T15:00:00Z', { outputTokens: 2_000_000 }), usageRecord('m2', '2026-12-26T15:00:00Z')],
      webSearchCalls: [searchCall('t1', '2026-12-26T15:00:00Z')],
    });
    const changed = await state.refresh('refresh');
    assert.equal(changed.providers.claude.detail.scan.history.rowsWritten, 1);
    assert.equal(tableCount(store, 'usage_records'), 2);
    assert.equal(claudeWindows(changed).allTime.costUsd, 60);
    assert.equal(store.database.prepare("SELECT output_tokens FROM usage_records WHERE message_id = 'm1'").get().output_tokens, 2_000_000);
    store.close();
  });

  it('survives a restart: the reopened store merges without rewriting', () => {
    const dbPath = temporaryDbPath();
    const live = liveScan({ usageRecords: [usageRecord('m1', '2026-12-20T15:00:00Z')] });
    const first = openHistoryStore({ dbPath, logger: silentLogger });
    first.ingestTranscripts(live);
    first.close();
    const reopened = openHistoryStore({ dbPath, logger: silentLogger });
    const merged = reopened.ingestTranscripts(live);
    assert.equal(merged.stats.history.rowsWritten, 0);
    assert.equal(merged.usageRecords.length, 1);
    reopened.close();
  });
});

describe('history database: merge (stored-only past days + live days)', () => {
  it('keeps days the live sources lost and lets live win for records it still has', async () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    const scanner = mutableScanner(liveScan({
      usageRecords: [
        usageRecord('old-1', '2026-11-10T15:00:00Z', { sessionId: 'old-session' }),
        usageRecord('old-2', '2026-11-11T15:00:00Z', { sessionId: 'old-session', model: 'claude-sonnet-5-5' }),
        usageRecord('now-1', '2026-12-26T15:00:00Z', { sessionId: 'new-session' }),
      ],
      webSearchCalls: [searchCall('old-search', '2026-11-10T15:00:00Z', 'brave'), searchCall('new-search', '2026-12-26T15:00:00Z', 'searxng')],
    }));
    const state = buildState({ scanner, historyStore: store });
    const before = await state.refresh('startup');

    // Claude Code deleted the old session's transcript; today's record grew.
    scanner.current = liveScan({
      usageRecords: [
        usageRecord('now-1', '2026-12-26T15:00:00Z', { sessionId: 'new-session', outputTokens: 3_000_000 }),
        usageRecord('now-2', '2026-12-26T16:00:00Z', { sessionId: 'new-session' }),
      ],
      webSearchCalls: [searchCall('new-search', '2026-12-26T15:00:00Z', 'searxng')],
    });
    const after = await state.refresh('refresh');
    const history = after.providers.claude.detail.scan.history;
    assert.equal(history.storedOnlyUsageRecords, 2);
    assert.equal(history.storedOnlySearchCalls, 1);

    const claudeDays = Object.fromEntries(after.providers.claude.detail.byDay.map((row) => [row.day, row.costUsd]));
    assert.equal(claudeDays['2026-11-10'], 20, 'stored-only day kept');
    assert.ok(claudeDays['2026-11-11'] > 0, 'stored-only day kept (other model)');
    assert.equal(claudeDays['2026-12-26'], 80, 'live wins for today: 3M + 1M output tokens, not the stored 1M');
    assert.equal(claudeWindows(after).today.costUsd, 80);
    assert.equal(claudeWindows(after).allTime.costUsd, Math.round((claudeWindows(before).allTime.costUsd + 60) * 1e6) / 1e6);
    assert.equal(after.providers.claude.detail.sessionCount, 2, 'the deleted session still counts');
    assert.deepEqual(after.providers.claude.detail.byModel.map((row) => row.model).sort(), ['claude-opus-5-5', 'claude-sonnet-5-5']);
    assert.equal(after.providers.brave.summary.windows.allTime.searches, 1, 'stored-only Brave search kept');
    assert.equal(after.providers.searxng.summary.windows.allTime.searches, 1);
    assert.equal(after.total.summary.windows.allTime.searches, 2);
    store.close();
  });

  it('merges per record, so a day half-covered by a surviving session keeps the deleted half', async () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    const day = '2026-12-01T15:00:00Z';
    const scanner = mutableScanner(liveScan({
      usageRecords: [usageRecord('long-1', day, { sessionId: 'long-lived' }), usageRecord('short-1', day, { sessionId: 'short' })],
    }));
    const state = buildState({ scanner, historyStore: store });
    await state.refresh('startup');
    scanner.current = liveScan({ usageRecords: [usageRecord('long-1', day, { sessionId: 'long-lived' })] }); // short session deleted
    const after = await state.refresh('refresh');
    assert.equal(after.providers.claude.detail.byDay.find((row) => row.day === '2026-12-01').costUsd, 40);
    store.close();
  });

  it('a stored recorded provider survives a live copy that lost its result', () => {
    const { merged, storedOnly } = mergeRecords(
      [searchCall('t1', '2026-12-26T15:00:00Z', null)],
      [searchCall('t1', '2026-12-26T15:00:00Z', 'searxng'), searchCall('t0', '2026-12-25T15:00:00Z', 'brave')],
      (call) => call.toolUseId,
      (live, stored) => (!live.recordedProvider && stored.recordedProvider ? { ...live, recordedProvider: stored.recordedProvider } : live),
    );
    assert.equal(storedOnly, 1);
    assert.deepEqual(merged.map((call) => [call.toolUseId, call.recordedProvider]), [['t1', 'searxng'], ['t0', 'brave']]);
  });

  it('without a store the dashboard is unchanged and reports history as off', async () => {
    const scanner = mutableScanner(liveScan({ usageRecords: [usageRecord('m1', '2026-12-26T15:00:00Z')] }));
    const snapshot = await buildState({ scanner, historyStore: null }).refresh('startup');
    assert.equal(claudeWindows(snapshot).allTime.costUsd, 20);
    assert.deepEqual(snapshot.history, { enabled: false, ok: true, lastError: null });
  });
});

describe('history database: daily rollups and quota snapshots', () => {
  it('stores per-provider daily rollups by model and project in the dashboard time zone', async () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    const scanner = mutableScanner(liveScan({
      usageRecords: [
        // 03:00Z on the 26th is still the 25th in Detroit.
        usageRecord('m1', '2026-12-26T03:00:00Z', { sessionId: 's1' }),
        usageRecord('m2', '2026-12-26T15:00:00Z', { sessionId: 's1' }),
        usageRecord('m3', '2026-12-26T16:00:00Z', { sessionId: 's2' }),
        usageRecord('m4', '2026-12-26T16:30:00Z', { sessionId: 's3', projectDir: '-Users-testuser-repos', inputTokens: 10, cacheReadTokens: 5 }),
      ],
      webSearchCalls: [searchCall('b1', '2026-12-26T15:00:00Z', 'brave'), searchCall('b2', '2026-12-26T15:05:00Z', 'brave')],
    }));
    const state = buildState({ scanner, historyStore: store });
    await state.refresh('startup');
    const rows = store.database.prepare('SELECT provider, day, model, project, time_zone, messages, sessions, total_tokens, searches, cost_usd FROM daily_usage ORDER BY provider, day, project').all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      { provider: 'brave', day: '2026-12-26', model: '', project: 'droid', time_zone: TimeZone, messages: 0, sessions: 1, total_tokens: 0, searches: 2, cost_usd: 0.01 },
      { provider: 'claude', day: '2026-12-25', model: 'claude-opus-5-5', project: 'droid', time_zone: TimeZone, messages: 1, sessions: 1, total_tokens: 1_000_000, searches: 0, cost_usd: 20 },
      { provider: 'claude', day: '2026-12-26', model: 'claude-opus-5-5', project: 'droid', time_zone: TimeZone, messages: 2, sessions: 2, total_tokens: 2_000_000, searches: 0, cost_usd: 40 },
      { provider: 'claude', day: '2026-12-26', model: 'claude-opus-5-5', project: 'repos', time_zone: TimeZone, messages: 1, sessions: 1, total_tokens: 1_000_015, searches: 0, cost_usd: 20.000041 },
    ]);
    store.close();
  });

  it('rewrites rollups when the time zone changes and leaves a failed provider alone', () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    store.writeRollups('claude', [{ day: '2026-12-25', model: 'm', project: 'p', messages: 1, cost_usd: 1 }], { timeZone: 'America/Detroit' });
    store.writeRollups('brave', [{ day: '2026-12-25', project: 'p', searches: 3, cost_usd: 0.015 }], { timeZone: 'America/Detroit' });
    assert.equal(store.writeRollups('claude', [{ day: '2026-12-25', model: 'm', project: 'p', messages: 1, cost_usd: 1 }], { timeZone: 'America/Detroit' }), 0);
    assert.equal(store.writeRollups('claude', [{ day: '2026-12-26', model: 'm', project: 'p', messages: 1, cost_usd: 1 }], { timeZone: 'UTC' }), 2);
    const rows = store.database.prepare('SELECT provider, day, time_zone FROM daily_usage ORDER BY provider').all().map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      { provider: 'brave', day: '2026-12-25', time_zone: 'America/Detroit' },
      { provider: 'claude', day: '2026-12-26', time_zone: 'UTC' },
    ]);
    store.close();
  });

  it('records quota snapshots once per observation', async () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    const snapshot = {
      provider: 'claude', source: 'official', window: 'five_hour', observedAt: '2026-12-26T17:00:00.000Z', usedPercent: 34, resetsAt: '2026-12-26T21:00:00.000Z',
    };
    assert.equal(store.recordQuotaSnapshots([snapshot]), 1);
    assert.equal(store.recordQuotaSnapshots([snapshot]), 0, 're-read capture');
    assert.equal(store.recordQuotaSnapshots([{ ...snapshot, observedAt: '2026-12-26T17:05:00.000Z' }]), 0, 'unchanged values are skipped');
    assert.equal(store.recordQuotaSnapshots([{ ...snapshot, observedAt: '2026-12-26T17:10:00.000Z', usedPercent: 40 }]), 1);
    assert.equal(store.recordQuotaSnapshots([{ provider: 'claude' }]), 0, 'incomplete snapshots are ignored');
    assert.equal(tableCount(store, 'quota_snapshots'), 2);

    // Through the dashboard: the Claude estimate is captured on refresh.
    const scanner = mutableScanner(liveScan({ usageRecords: [usageRecord('m1', '2026-12-26T17:30:00Z')] }));
    const state = buildState({ scanner, historyStore: store });
    await state.refresh('startup');
    await state.refresh('refresh');
    const estimates = store.database.prepare("SELECT window, used_usd FROM quota_snapshots WHERE source = 'estimate' ORDER BY window").all().map((row) => ({ ...row }));
    assert.deepEqual(estimates, [{ window: 'session', used_usd: 20 }, { window: 'weekly', used_usd: 20 }]);
    assert.equal(tableCount(store, 'refresh_runs'), 2);
    store.close();
  });
});

describe('history database: failures', () => {
  it('a write failure keeps live numbers, marks history degraded and recovers', async () => {
    const store = openHistoryStore({ dbPath: temporaryDbPath(), logger: silentLogger });
    const scanner = mutableScanner(liveScan({ usageRecords: [usageRecord('m1', '2026-12-26T15:00:00Z')] }));
    const state = buildState({ scanner, historyStore: store });
    await state.refresh('startup');
    store.database.exec('ALTER TABLE usage_records RENAME TO usage_records_gone');
    scanner.current = liveScan({ usageRecords: [usageRecord('m1', '2026-12-26T15:00:00Z'), usageRecord('m2', '2026-12-26T16:00:00Z')] });
    const degraded = await state.refresh('refresh');
    assert.equal(claudeWindows(degraded).allTime.costUsd, 40, 'live data still shown');
    assert.equal(degraded.history.ok, false);
    assert.match(degraded.history.lastError, /ingest/);
    store.database.exec('ALTER TABLE usage_records_gone RENAME TO usage_records');
    const recovered = await state.refresh('refresh');
    assert.equal(recovered.history.ok, true);
    assert.equal(recovered.providers.claude.detail.scan.history.rowsWritten, 1, 'the unwritten record is retried');
    store.close();
  });

  it('refuses to open a path it cannot create', () => {
    const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-dashboard-history-')), 'file');
    temporaryDirs.push(path.dirname(blocker));
    fs.writeFileSync(blocker, 'not a directory');
    assert.throws(() => openHistoryStore({ dbPath: path.join(blocker, 'db.sqlite'), logger: silentLogger }));
  });
});

describe('USAGE_DASHBOARD_DB_PATH', () => {
  it('defaults to data/usage-dashboard.db, resolves paths and can be turned off', () => {
    assert.equal(historyDbPathFromEnv({}), DefaultHistoryDbPath);
    assert.equal(historyDbPathFromEnv({ USAGE_DASHBOARD_DB_PATH: '  ' }), DefaultHistoryDbPath);
    assert.ok(DefaultHistoryDbPath.endsWith(path.join('data', 'usage-dashboard.db')));
    assert.equal(historyDbPathFromEnv({ USAGE_DASHBOARD_DB_PATH: '/data/history/x.db' }), '/data/history/x.db');
    for (const off of ['off', 'none', 'FALSE', '0']) assert.equal(historyDbPathFromEnv({ USAGE_DASHBOARD_DB_PATH: off }), null, off);
  });
});
