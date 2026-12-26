// Durable usage history in SQLite (built-in node:sqlite, no dependencies).
//
// Why: Claude Code deletes old transcripts (cleanupPeriodDays), so the live
// sources forget history. This store keeps it, so the dashboard's numbers
// survive source loss and the file can be backed up (scripts/backup-db.mjs).
//
// Model (see README "History database"):
//   - A record ledger is the source of truth for merging: one row per
//     deduplicated usage record (message.id), web_search call (tool_use.id)
//     and rate-limit event, holding only the numbers the dashboard uses (ids,
//     timestamps, model, project dir, token counts, recorded provider). No
//     message content is stored.
//   - Every refresh upserts the live records (idempotent: the primary key is
//     the same id the scanner deduplicates on, so re-ingesting replaces and
//     never double-counts), then hands the providers live ∪ stored-only
//     records. Live wins for every record it still has. Merging at the record
//     level, not per day, matters: a day can be half covered by a long-running
//     session that is still on disk while its short sessions were deleted;
//     "live wins per day" would then drop the deleted half.
//   - daily_usage holds per-provider daily rollups (day in DASHBOARD_TIME_ZONE,
//     model, project/agent) recomputed from the merged records by each
//     provider on every refresh, so they always match what the dashboard
//     shows. They are for querying and reporting outside the dashboard.
//   - quota_snapshots keeps a time series of quota readings (Claude official
//     /usage captures and estimates, Brave probe headers).
//
// Concurrency: one writer (the server). WAL mode; backups use VACUUM INTO,
// which reads one consistent snapshot while the server keeps writing. On
// Docker Desktop the DB lives on a bind mount shared with a VM, where SQLite's
// shared-memory WAL index and file locks are not coherent between the host
// and the container: never open the live file from the host while the
// container runs. scripts/backup-db.mjs runs the snapshot inside the container.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const Migrations = [
  {
    version: 1,
    name: 'initial schema: record ledger, daily rollups, quota snapshots',
    sql: `
      CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE usage_records (
        message_id                 TEXT PRIMARY KEY,
        provider                   TEXT NOT NULL DEFAULT 'claude',
        model                      TEXT NOT NULL,
        timestamp                  TEXT,
        project_dir                TEXT,
        session_id                 TEXT,
        input_tokens               INTEGER NOT NULL DEFAULT 0,
        output_tokens              INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens          INTEGER NOT NULL DEFAULT 0,
        cache_write_5m_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_write_1h_tokens      INTEGER NOT NULL DEFAULT 0,
        server_web_search_requests INTEGER NOT NULL DEFAULT 0,
        first_seen_at              TEXT NOT NULL,
        updated_at                 TEXT NOT NULL
      );
      CREATE INDEX usage_records_timestamp ON usage_records (timestamp);
      CREATE TABLE web_search_calls (
        tool_use_id       TEXT PRIMARY KEY,
        timestamp         TEXT,
        project_dir       TEXT,
        session_id        TEXT,
        recorded_provider TEXT,
        first_seen_at     TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE TABLE rate_limit_events (
        dedupe_key      TEXT PRIMARY KEY,
        timestamp       TEXT NOT NULL,
        session_id      TEXT,
        status          TEXT,
        resets_at       INTEGER NOT NULL,
        rate_limit_type TEXT,
        first_seen_at   TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE TABLE daily_usage (
        provider           TEXT NOT NULL,
        day                TEXT NOT NULL,
        model              TEXT NOT NULL DEFAULT '',
        project            TEXT NOT NULL DEFAULT '',
        time_zone          TEXT NOT NULL,
        messages           INTEGER NOT NULL DEFAULT 0,
        sessions           INTEGER NOT NULL DEFAULT 0,
        input_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
        total_tokens       INTEGER NOT NULL DEFAULT 0,
        searches           INTEGER NOT NULL DEFAULT 0,
        cost_usd           REAL,
        unpriced_messages  INTEGER NOT NULL DEFAULT 0,
        updated_at         TEXT NOT NULL,
        PRIMARY KEY (provider, day, model, project)
      );
      CREATE TABLE quota_snapshots (
        provider     TEXT NOT NULL,
        source       TEXT NOT NULL,
        window       TEXT NOT NULL,
        observed_at  TEXT NOT NULL,
        recorded_at  TEXT NOT NULL,
        used_percent REAL,
        used_usd     REAL,
        used_tokens  INTEGER,
        limit_value  REAL,
        limit_unit   TEXT,
        resets_at    TEXT,
        payload      TEXT,
        PRIMARY KEY (provider, source, window, observed_at)
      );
      CREATE TABLE refresh_runs (
        id                      INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at              TEXT NOT NULL,
        reason                  TEXT,
        duration_ms             INTEGER,
        live_usage_records      INTEGER,
        stored_only_usage_records INTEGER,
        live_search_calls       INTEGER,
        stored_only_search_calls INTEGER,
        rows_written            INTEGER,
        error                   TEXT
      );
    `,
  },
];

export const SchemaVersion = Migrations.at(-1).version;

// Pragmas for every connection. temp_store=MEMORY because the container's
// root filesystem is read-only and SQLite would otherwise look for /tmp.
export function configureConnection(database, { wal = true } = {}) {
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec('PRAGMA temp_store = MEMORY');
  if (wal) {
    database.exec('PRAGMA journal_mode = WAL');
    database.exec('PRAGMA synchronous = NORMAL');
  }
}

// Applies pending migrations, each in its own transaction. Refuses a database
// written by a newer version rather than guessing at its schema.
export function migrate(database, migrations = Migrations, clock = () => new Date()) {
  database.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const current = database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get().version;
  const latest = migrations.at(-1)?.version ?? 0;
  if (current > latest) {
    throw new Error(`history database schema v${current} is newer than this dashboard understands (v${latest}); upgrade the dashboard`);
  }
  const applied = [];
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(migration.sql);
      database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, clock().toISOString());
      database.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw new Error(`history database migration v${migration.version} failed: ${error.message}`);
    }
    applied.push(migration.version);
  }
  return { from: current, to: Math.max(current, latest), applied };
}

// ---------- record <-> row mapping ----------
const usageFingerprint = (record) => [
  record.model, record.timestamp, record.projectDir, record.sessionId, record.inputTokens, record.outputTokens,
  record.cacheReadTokens, record.cacheWrite5mTokens, record.cacheWrite1hTokens, record.serverWebSearchRequests || 0,
].join('\u001f');
const searchFingerprint = (call) => [call.timestamp, call.projectDir, call.sessionId, call.recordedProvider].join('\u001f');
const rateLimitFingerprint = (event) => [event.timestamp, event.sessionId, event.status, event.resetsAt, event.rateLimitType].join('\u001f');

const usageFromRow = (row) => ({
  messageId: row.message_id,
  model: row.model,
  timestamp: row.timestamp,
  projectDir: row.project_dir,
  sessionId: row.session_id,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  cacheReadTokens: row.cache_read_tokens,
  cacheWrite5mTokens: row.cache_write_5m_tokens,
  cacheWrite1hTokens: row.cache_write_1h_tokens,
  serverWebSearchRequests: row.server_web_search_requests,
});
const searchFromRow = (row) => ({
  toolUseId: row.tool_use_id, timestamp: row.timestamp, projectDir: row.project_dir, sessionId: row.session_id, recordedProvider: row.recorded_provider,
});
const rateLimitFromRow = (row) => ({
  dedupeKey: row.dedupe_key, timestamp: row.timestamp, sessionId: row.session_id, status: row.status, resetsAt: row.resets_at, rateLimitType: row.rate_limit_type,
});

const orNull = (value) => (value === undefined ? null : value);
const toInt = (value) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0);

// Live wins per key; stored records the live scan no longer has are appended.
// For web_search calls a stored recordedProvider survives a live copy that has
// none (same rule as the scanner's cross-file merge: a replay may lack the result).
export function mergeRecords(liveRecords, storedRecords, keyOf, combine = (live) => live) {
  const storedByKey = new Map(storedRecords.map((record) => [keyOf(record), record]));
  const merged = [];
  const liveKeys = new Set();
  for (const live of liveRecords) {
    const key = keyOf(live);
    liveKeys.add(key);
    const stored = storedByKey.get(key);
    merged.push(stored ? combine(live, stored) : live);
  }
  let storedOnly = 0;
  for (const stored of storedRecords) {
    if (liveKeys.has(keyOf(stored))) continue;
    merged.push(stored);
    storedOnly += 1;
  }
  return { merged, storedOnly };
}

export const combineSearchCall = (live, stored) => (
  !live.recordedProvider && stored.recordedProvider ? { ...live, recordedProvider: stored.recordedProvider } : live
);

const LedgerKinds = {
  usageRecords: { keyOf: (record) => record.messageId, fingerprint: usageFingerprint },
  webSearchCalls: { keyOf: (call) => call.toolUseId, fingerprint: searchFingerprint, combine: combineSearchCall },
  rateLimitEvents: { keyOf: (event) => event.dedupeKey, fingerprint: rateLimitFingerprint },
};

// ---------- rollups and snapshots ----------
export const RollupColumns = [
  'messages', 'sessions', 'input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens', 'total_tokens', 'searches', 'cost_usd', 'unpriced_messages',
];
const rollupKey = (providerId, row) => [providerId, row.day, row.model || '', row.project || ''].join('\u001f');
const rollupFingerprint = (row, timeZone) => [timeZone, ...RollupColumns.map((column) => row[column] ?? null)].join('\u001f');

function normalizeRollup(row) {
  const normalized = { day: String(row.day), model: row.model || '', project: row.project || '' };
  for (const column of RollupColumns) {
    normalized[column] = column === 'cost_usd' ? (row.cost_usd == null ? null : Number(row.cost_usd)) : toInt(row[column]);
  }
  return normalized;
}

const SnapshotFields = ['used_percent', 'used_usd', 'used_tokens', 'limit_value', 'limit_unit', 'resets_at'];
const snapshotFingerprint = (snapshot) => SnapshotFields.map((field) => snapshot[field] ?? null).join('\u001f');

// ---------- the store ----------
export function openHistoryStore({ dbPath, clock = () => new Date(), logger = console } = {}) {
  if (!dbPath) throw new Error('openHistoryStore needs dbPath');
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const database = new DatabaseSync(dbPath);
  try {
    configureConnection(database, { wal: dbPath !== ':memory:' });
    const migration = migrate(database, Migrations, clock);
    if (migration.applied.length) logger.log?.(`history db ${dbPath}: migrated schema v${migration.from} -> v${migration.to}`);
  } catch (error) {
    database.close();
    throw error;
  }

  const statements = {
    upsertUsage: database.prepare(`INSERT INTO usage_records (message_id, provider, model, timestamp, project_dir, session_id,
        input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, server_web_search_requests, first_seen_at, updated_at)
      VALUES (?, 'claude', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (message_id) DO UPDATE SET model = excluded.model, timestamp = excluded.timestamp, project_dir = excluded.project_dir,
        session_id = excluded.session_id, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens, cache_write_5m_tokens = excluded.cache_write_5m_tokens,
        cache_write_1h_tokens = excluded.cache_write_1h_tokens, server_web_search_requests = excluded.server_web_search_requests,
        updated_at = excluded.updated_at`),
    upsertSearch: database.prepare(`INSERT INTO web_search_calls (tool_use_id, timestamp, project_dir, session_id, recorded_provider, first_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tool_use_id) DO UPDATE SET timestamp = excluded.timestamp, project_dir = excluded.project_dir,
        session_id = excluded.session_id, recorded_provider = excluded.recorded_provider, updated_at = excluded.updated_at`),
    upsertRateLimit: database.prepare(`INSERT INTO rate_limit_events (dedupe_key, timestamp, session_id, status, resets_at, rate_limit_type, first_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (dedupe_key) DO UPDATE SET timestamp = excluded.timestamp, session_id = excluded.session_id, status = excluded.status,
        resets_at = excluded.resets_at, rate_limit_type = excluded.rate_limit_type, updated_at = excluded.updated_at`),
    upsertRollup: database.prepare(`INSERT INTO daily_usage (provider, day, model, project, time_zone, ${RollupColumns.join(', ')}, updated_at)
      VALUES (?, ?, ?, ?, ?, ${RollupColumns.map(() => '?').join(', ')}, ?)
      ON CONFLICT (provider, day, model, project) DO UPDATE SET time_zone = excluded.time_zone,
        ${RollupColumns.map((column) => `${column} = excluded.${column}`).join(', ')}, updated_at = excluded.updated_at`),
    deleteRollup: database.prepare('DELETE FROM daily_usage WHERE provider = ? AND day = ? AND model = ? AND project = ?'),
    insertSnapshot: database.prepare(`INSERT OR IGNORE INTO quota_snapshots (provider, source, window, observed_at, recorded_at,
        used_percent, used_usd, used_tokens, limit_value, limit_unit, resets_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insertRun: database.prepare(`INSERT INTO refresh_runs (started_at, reason, duration_ms, live_usage_records, stored_only_usage_records,
        live_search_calls, stored_only_search_calls, rows_written, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getMeta: database.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: database.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
  };

  // In-memory mirror of the ledger (key -> { record, fingerprint }), loaded
  // once: merging reads memory, and a refresh writes only new/changed rows
  // (about 43k records here; a few ms to diff, versus a full rewrite).
  const ledger = {
    usageRecords: new Map(database.prepare('SELECT * FROM usage_records').all()
      .map((row) => usageFromRow(row)).map((record) => [record.messageId, { record, fingerprint: usageFingerprint(record) }])),
    webSearchCalls: new Map(database.prepare('SELECT * FROM web_search_calls').all()
      .map((row) => searchFromRow(row)).map((call) => [call.toolUseId, { record: call, fingerprint: searchFingerprint(call) }])),
    rateLimitEvents: new Map(database.prepare('SELECT * FROM rate_limit_events').all()
      .map((row) => rateLimitFromRow(row)).map((event) => [event.dedupeKey, { record: event, fingerprint: rateLimitFingerprint(event) }])),
  };
  const rollups = new Map(database.prepare('SELECT * FROM daily_usage').all()
    .map((row) => [rollupKey(row.provider, row), { provider: row.provider, row, fingerprint: rollupFingerprint(row, row.time_zone) }]));
  const lastSnapshots = new Map();
  for (const row of database.prepare(`SELECT * FROM quota_snapshots q WHERE observed_at = (SELECT MAX(observed_at) FROM quota_snapshots
      WHERE provider = q.provider AND source = q.source AND window = q.window)`).all()) {
    lastSnapshots.set([row.provider, row.source, row.window].join('\u001f'), snapshotFingerprint(row));
  }

  const status = {
    enabled: true,
    ok: true,
    path: dbPath,
    schemaVersion: SchemaVersion,
    backfilledAt: statements.getMeta.get('backfill_completed_at')?.value ?? null,
    lastWriteAt: null,
    lastError: null,
  };

  function transaction(work) {
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  // Errors are tracked per write area, so a later successful write of another
  // kind (rollups) cannot hide a failing one (ledger ingest).
  const errorsByArea = new Map();
  function refreshErrorStatus() {
    status.ok = errorsByArea.size === 0;
    status.lastError = errorsByArea.size ? [...errorsByArea.entries()].map(([area, message]) => `${area}: ${message}`).join('; ') : null;
  }

  function noteError(area, error) {
    errorsByArea.set(area, error.message);
    refreshErrorStatus();
    logger.error?.(`history db ${area} failed`, error);
  }

  function noteWrite(area) {
    errorsByArea.delete(area);
    refreshErrorStatus();
    status.lastWriteAt = clock().toISOString();
  }

  function writeLedgerRow(kind, record, nowIso) {
    if (kind === 'usageRecords') {
      statements.upsertUsage.run(record.messageId, record.model ?? 'unknown', orNull(record.timestamp), orNull(record.projectDir), orNull(record.sessionId),
        toInt(record.inputTokens), toInt(record.outputTokens), toInt(record.cacheReadTokens), toInt(record.cacheWrite5mTokens),
        toInt(record.cacheWrite1hTokens), toInt(record.serverWebSearchRequests), nowIso, nowIso);
    } else if (kind === 'webSearchCalls') {
      statements.upsertSearch.run(record.toolUseId, orNull(record.timestamp), orNull(record.projectDir), orNull(record.sessionId),
        orNull(record.recordedProvider), nowIso, nowIso);
    } else {
      statements.upsertRateLimit.run(record.dedupeKey, record.timestamp, orNull(record.sessionId), orNull(record.status),
        toInt(record.resetsAt), orNull(record.rateLimitType), nowIso, nowIso);
    }
  }

  return {
    status: () => ({
      ...status,
      counts: {
        usageRecords: ledger.usageRecords.size,
        webSearchCalls: ledger.webSearchCalls.size,
        rateLimitEvents: ledger.rateLimitEvents.size,
        dailyRows: rollups.size,
      },
    }),

    // Upserts the live scan into the ledger and returns live ∪ stored-only
    // records in the scanner's shape. Never throws: on a write failure the
    // merge still uses what was loaded, and status.ok turns false.
    ingestTranscripts(live) {
      const startedAt = Date.now();
      const nowIso = clock().toISOString();
      const pending = [];
      const mergedByKind = {};
      const storedOnly = {};
      for (const [kind, { keyOf, fingerprint, combine }] of Object.entries(LedgerKinds)) {
        const stored = [...ledger[kind].values()].map((entry) => entry.record);
        const { merged, storedOnly: storedOnlyCount } = mergeRecords(live[kind] || [], stored, keyOf, combine);
        mergedByKind[kind] = merged;
        storedOnly[kind] = storedOnlyCount;
        for (const record of merged.slice(0, (live[kind] || []).length)) {
          const recordFingerprint = fingerprint(record);
          if (ledger[kind].get(keyOf(record))?.fingerprint !== recordFingerprint) pending.push({ kind, record, fingerprint: recordFingerprint });
        }
      }
      let rowsWritten = 0;
      let error = null;
      if (pending.length) {
        try {
          transaction(() => {
            for (const { kind, record } of pending) writeLedgerRow(kind, record, nowIso);
            if (!status.backfilledAt) statements.setMeta.run('backfill_completed_at', nowIso);
          });
          for (const { kind, record, fingerprint } of pending) ledger[kind].set(LedgerKinds[kind].keyOf(record), { record, fingerprint });
          rowsWritten = pending.length;
          if (!status.backfilledAt) {
            status.backfilledAt = nowIso;
            logger.log?.(`history db: backfilled ${rowsWritten} records from the current sources`);
          }
          noteWrite('ingest');
        } catch (writeError) {
          error = writeError;
          noteError('ingest', writeError);
        }
      }
      const history = {
        enabled: true,
        liveUsageRecords: (live.usageRecords || []).length,
        liveSearchCalls: (live.webSearchCalls || []).length,
        storedOnlyUsageRecords: storedOnly.usageRecords,
        storedOnlySearchCalls: storedOnly.webSearchCalls,
        storedOnlyRateLimitEvents: storedOnly.rateLimitEvents,
        rowsWritten,
        durationMs: Date.now() - startedAt,
        error: error ? error.message : null,
      };
      return {
        ...live,
        usageRecords: mergedByKind.usageRecords,
        webSearchCalls: mergedByKind.webSearchCalls,
        rateLimitEvents: mergedByKind.rateLimitEvents,
        stats: { ...(live.stats || {}), history },
      };
    },

    // Replaces the provider's daily rollups with `rows` (computed from merged
    // records, so they cover every stored day). Only changed rows are written;
    // rows that vanished (e.g. after a time zone change) are deleted.
    writeRollups(providerId, rows, { timeZone }) {
      const nowIso = clock().toISOString();
      const next = new Map();
      for (const rawRow of rows) {
        const row = normalizeRollup(rawRow);
        next.set(rollupKey(providerId, row), { provider: providerId, row, fingerprint: rollupFingerprint(row, timeZone) });
      }
      const upserts = [...next.entries()].filter(([key, entry]) => rollups.get(key)?.fingerprint !== entry.fingerprint);
      const deletes = [...rollups.entries()].filter(([key, entry]) => entry.provider === providerId && !next.has(key));
      if (!upserts.length && !deletes.length) return 0;
      try {
        transaction(() => {
          for (const [, { row }] of upserts) {
            statements.upsertRollup.run(providerId, row.day, row.model, row.project, timeZone, ...RollupColumns.map((column) => row[column]), nowIso);
          }
          for (const [, { row }] of deletes) statements.deleteRollup.run(providerId, row.day, row.model, row.project);
        });
        for (const [key, entry] of upserts) rollups.set(key, entry);
        for (const [key] of deletes) rollups.delete(key);
        noteWrite('rollups');
        return upserts.length + deletes.length;
      } catch (error) {
        noteError('rollups', error);
        return 0;
      }
    },

    // snapshots: [{ provider, source, window, observedAt, usedPercent?, usedUsd?, usedTokens?,
    // limitValue?, limitUnit?, resetsAt?, payload? }]. A snapshot equal to the latest one for its
    // (provider, source, window) is skipped, and (…, observedAt) is unique, so a re-read capture
    // or an unchanged estimate is never stored twice.
    recordQuotaSnapshots(snapshots) {
      const nowIso = clock().toISOString();
      const fresh = [];
      for (const snapshot of snapshots || []) {
        if (!snapshot?.provider || !snapshot.source || !snapshot.window || !snapshot.observedAt) continue;
        const row = {
          used_percent: snapshot.usedPercent ?? null,
          used_usd: snapshot.usedUsd ?? null,
          used_tokens: snapshot.usedTokens == null ? null : toInt(snapshot.usedTokens),
          limit_value: snapshot.limitValue ?? null,
          limit_unit: snapshot.limitUnit ?? null,
          resets_at: snapshot.resetsAt ?? null,
        };
        const key = [snapshot.provider, snapshot.source, snapshot.window].join('\u001f');
        const fingerprint = snapshotFingerprint(row);
        if (lastSnapshots.get(key) === fingerprint) continue;
        fresh.push({ snapshot, row, key, fingerprint });
      }
      if (!fresh.length) return 0;
      try {
        let inserted = 0;
        transaction(() => {
          for (const { snapshot, row } of fresh) {
            inserted += Number(statements.insertSnapshot.run(snapshot.provider, snapshot.source, snapshot.window, snapshot.observedAt, nowIso,
              row.used_percent, row.used_usd, row.used_tokens, row.limit_value, row.limit_unit, row.resets_at,
              snapshot.payload == null ? null : JSON.stringify(snapshot.payload)).changes);
          }
        });
        for (const { key, fingerprint } of fresh) lastSnapshots.set(key, fingerprint);
        noteWrite('quota snapshots');
        return inserted;
      } catch (error) {
        noteError('quota snapshots', error);
        return 0;
      }
    },

    recordRefreshRun({ startedAt, reason, durationMs, history, rowsWritten = 0, error = null }) {
      try {
        statements.insertRun.run(startedAt, reason ?? null, durationMs ?? null, history?.liveUsageRecords ?? null,
          history?.storedOnlyUsageRecords ?? null, history?.liveSearchCalls ?? null, history?.storedOnlySearchCalls ?? null, rowsWritten, error);
      } catch (runError) {
        noteError('refresh log', runError);
      }
    },

    database, // for tests and the backup script's verification helpers
    close() {
      try { database.close(); } catch { /* already closed */ }
    },
  };
}
