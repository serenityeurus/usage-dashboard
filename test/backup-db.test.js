// scripts/backup-db.mjs: the copy opens, passes integrity_check, has rows, is
// self-contained (not WAL), is consistent while a writer is mid-transaction,
// and rotation keeps the newest N.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  backupFileName, BackupNamePattern, parseArgs, parseEnvFile, rotateBackups, runBackup, snapshotDatabase, verifyBackup,
} from '../scripts/backup-db.mjs';
import { createDashboardState } from '../src/dashboard-state.js';
import { openHistoryStore } from '../src/history-store.js';

const ScriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'backup-db.mjs');
const silentLogger = { log() {}, error() {} };
const temporaryDirs = [];
const makeTemporaryDir = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-dashboard-backup-'));
  temporaryDirs.push(directory);
  return directory;
};
afterEach(() => {
  while (temporaryDirs.length) fs.rmSync(temporaryDirs.pop(), { recursive: true, force: true });
});

function seededStore(directory) {
  const dbPath = path.join(directory, 'data', 'usage-dashboard.db');
  const store = openHistoryStore({ dbPath, logger: silentLogger });
  store.ingestTranscripts({
    usageRecords: [1, 2, 3].map((index) => ({
      messageId: `m${index}`, model: 'claude-opus-5-5', timestamp: `2026-12-2${index}T15:00:00Z`, projectDir: '-p', sessionId: 's',
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWrite5mTokens: 4, cacheWrite1hTokens: 0, serverWebSearchRequests: 0,
    })),
    webSearchCalls: [{ toolUseId: 't1', timestamp: '2026-12-21T15:00:00Z', projectDir: '-p', sessionId: 's', recordedProvider: 'searxng' }],
    rateLimitEvents: [],
  });
  store.writeRollups('claude', [{ day: '2026-12-21', model: 'claude-opus-5-5', project: 'p', messages: 1 }], { timeZone: 'UTC' });
  return { store, dbPath };
}

describe('backup-db: snapshot and verification', () => {
  it('writes a self-contained copy that opens and has the rows', async () => {
    const directory = makeTemporaryDir();
    const { store, dbPath } = seededStore(directory);
    const dest = path.join(directory, 'backups');
    const result = await runBackup({ direct: true, db: dbPath, dest, keep: 3 }, { now: new Date('2026-12-26T20:10:03Z') });
    assert.equal(result.mode, 'direct');
    assert.equal(result.path, path.join(dest, 'usage-dashboard-20261226-201003.db'));
    assert.ok(result.bytes > 0);
    assert.deepEqual({ ...result.counts }, {
      usage_records: 3, web_search_calls: 1, rate_limit_events: 0, daily_usage: 1, quota_snapshots: 0, refresh_runs: 0,
    });
    assert.equal(result.schemaVersion, 1);
    assert.deepEqual(fs.readdirSync(dest), ['usage-dashboard-20261226-201003.db'], 'no -wal/-shm/.partial left behind');
    assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
    const copy = new DatabaseSync(result.path, { readOnly: true });
    assert.equal(copy.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.equal(copy.prepare('SELECT SUM(output_tokens) AS n FROM usage_records').get().n, 6);
    copy.close();
    store.close();
  });

  it('is consistent while the server has an open write transaction', () => {
    const directory = makeTemporaryDir();
    const { store, dbPath } = seededStore(directory);
    store.database.exec('BEGIN IMMEDIATE');
    store.database.exec("INSERT INTO meta (key, value) VALUES ('uncommitted', 'x')");
    const outputPath = path.join(directory, 'copy.db');
    snapshotDatabase(dbPath, outputPath); // must not block on, or include, the open transaction
    store.database.exec('COMMIT');
    const copy = new DatabaseSync(outputPath, { readOnly: true });
    assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'uncommitted'").get().n, 0);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM usage_records').get().n, 3);
    copy.close();
    store.close();
  });

  it('rejects a file that is not a history database and leaves nothing behind', async () => {
    const directory = makeTemporaryDir();
    const bogus = path.join(directory, 'bogus.db');
    const database = new DatabaseSync(bogus);
    database.exec('CREATE TABLE x (y)');
    database.close();
    const dest = path.join(directory, 'backups');
    await assert.rejects(runBackup({ direct: true, db: bogus, dest, keep: 3 }), /no such table: schema_migrations/);
    assert.deepEqual(fs.readdirSync(dest), []);
    await assert.rejects(runBackup({ direct: true, db: path.join(directory, 'missing.db'), dest, keep: 3 }), /database not found/);
    assert.throws(() => verifyBackup(bogus), /schema_migrations/);
  });
});

describe('backup-db: rotation and naming', () => {
  it('keeps the newest N backups and ignores unrelated files', async () => {
    const directory = makeTemporaryDir();
    const { store, dbPath } = seededStore(directory);
    const dest = path.join(directory, 'backups');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'notes.txt'), 'keep me');
    for (const minute of ['01', '02', '03', '04']) {
      const result = await runBackup({ direct: true, db: dbPath, dest, keep: 2 }, { now: new Date(`2026-12-26T20:${minute}:00Z`) });
      assert.ok(result.ok);
    }
    assert.deepEqual(fs.readdirSync(dest).sort(), ['notes.txt', 'usage-dashboard-20261226-200300.db', 'usage-dashboard-20261226-200400.db']);
    assert.deepEqual(rotateBackups(dest, 1).removed, ['usage-dashboard-20261226-200300.db']);
    await assert.rejects(
      runBackup({ direct: true, db: dbPath, dest, keep: 2 }, { now: new Date('2026-12-26T20:04:00Z') }),
      /already exists/,
    );
    store.close();
  });

  it('names files in UTC with a matching pattern', () => {
    const name = backupFileName(new Date('2026-01-02T03:04:05.678Z'));
    assert.equal(name, 'usage-dashboard-20260102-030405.db');
    assert.match(name, BackupNamePattern);
  });
});

describe('backup-db: CLI', () => {
  it('--help prints usage and exits 0', () => {
    const result = spawnSync(process.execPath, [ScriptPath, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /usage: node scripts\/backup-db\.mjs/);
    assert.match(result.stdout, /--dest DIR/);
    assert.match(result.stdout, /--keep N/);
  });

  it('runs end to end with --direct --json and fails cleanly on bad input', () => {
    const directory = makeTemporaryDir();
    const { store, dbPath } = seededStore(directory);
    const dest = path.join(directory, 'out');
    const result = spawnSync(process.execPath, [ScriptPath, '--direct', '--db', dbPath, '--dest', dest, '--keep', '5', '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.counts.usage_records, 3);
    assert.ok(fs.existsSync(parsed.path));
    const bad = spawnSync(process.execPath, [ScriptPath, '--keep', '0'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--keep must be an integer >= 1/);
    store.close();
  });

  it('parses options, env and the repo env file', () => {
    const repoRoot = makeTemporaryDir();
    fs.writeFileSync(path.join(repoRoot, 'usage-dashboard.env'), 'DATA_DIR=./state\nUSAGE_DASHBOARD_BACKUP_KEEP=7\n# comment\nUSAGE_DASHBOARD_DB_PATH=\n');
    const fromFile = parseArgs([], {}, repoRoot);
    assert.equal(fromFile.keep, 7);
    assert.equal(fromFile.db, path.join(repoRoot, 'state', 'usage-dashboard.db'));
    assert.equal(fromFile.dest, path.join(os.homedir(), 'backups', 'usage-dashboard'));
    const fromEnv = parseArgs([], { USAGE_DASHBOARD_DB_PATH: '/data/history/usage-dashboard.db', USAGE_DASHBOARD_BACKUP_KEEP: '3' }, repoRoot);
    assert.equal(fromEnv.db, '/data/history/usage-dashboard.db');
    assert.equal(fromEnv.keep, 3);
    const explicit = parseArgs(['--dest', '/tmp/x', '--keep', '2', '--container', 'c1'], {}, repoRoot);
    assert.deepEqual([explicit.dest, explicit.keep, explicit.container], ['/tmp/x', 2, 'c1']);
    assert.throws(() => parseArgs(['--direct', '--container', 'c'], {}, repoRoot), /mutually exclusive/);
    assert.throws(() => parseArgs(['--dest'], {}, repoRoot), /needs a value/);
    assert.throws(() => parseArgs(['--bogus'], {}, repoRoot), /unknown option/);
    assert.deepEqual(parseEnvFile('A=1\nB="two"\n  C = x \n#D=4'), { A: '1', B: 'two', C: 'x' });
  });
});

describe('history persistence through the dashboard', () => {
  it('a failing provider keeps its stored rollups', async () => {
    const directory = makeTemporaryDir();
    const store = openHistoryStore({ dbPath: path.join(directory, 'h.db'), logger: silentLogger });
    let fail = false;
    const provider = {
      id: 'flaky',
      name: 'Flaky',
      async collect() {
        if (fail) throw new Error('source down');
        return {
          summary: { id: 'flaky', name: 'Flaky' },
          detail: null,
          history: { rollups: [{ day: '2026-12-25', searches: 4 }] },
        };
      },
    };
    const state = createDashboardState({
      providers: [provider], transcriptScanner: { scan: async () => ({ usageRecords: [], webSearchCalls: [], rateLimitEvents: [], stats: {} }) },
      historyStore: store, logger: silentLogger,
    });
    await state.refresh('startup');
    fail = true;
    const snapshot = await state.refresh('refresh');
    assert.equal(snapshot.providers.flaky.ok, false);
    assert.equal(snapshot.providers.flaky.history, undefined, 'rollup payload is not kept in the snapshot');
    assert.equal(store.database.prepare("SELECT searches FROM daily_usage WHERE provider = 'flaky'").get().searches, 4);
    store.close();
  });
});
