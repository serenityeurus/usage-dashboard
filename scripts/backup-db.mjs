#!/usr/bin/env node
// Consistent, verified backups of the usage-dashboard history database.
// Safe while the server is running: the copy is made with VACUUM INTO, which
// reads one read transaction's snapshot (WAL readers never block the writer).
//
// Docker Desktop caveat: the DB sits on a bind mount shared between macOS and
// the Linux VM. SQLite's WAL index (-shm, mmap'd) and file locks are not
// coherent across that boundary, so a host process must not open the live DB
// while the container has it open. When the container is running this script
// therefore takes the snapshot *inside* it (docker exec, same kernel as the
// server) and streams the finished file out on stdout.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const RepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BackupNamePattern = /^usage-dashboard-(\d{8})-(\d{6})\.db$/;
const DefaultKeep = 14;
const DefaultContainer = 'usage-dashboard';
const ContainerScriptPath = '/app/scripts/backup-db.mjs';

const HelpText = `usage: node scripts/backup-db.mjs [options]

Writes a consistent, verified copy of the history database to
<dest>/usage-dashboard-YYYYMMDD-HHMMSS.db (UTC) and keeps the newest N.

Options:
  --dest DIR        backup directory (default $USAGE_DASHBOARD_BACKUP_DIR,
                    else ~/backups/usage-dashboard)
  --keep N          backups to keep, >= 1 (default $USAGE_DASHBOARD_BACKUP_KEEP, else ${DefaultKeep})
  --db PATH         database for --direct mode (default $USAGE_DASHBOARD_DB_PATH,
                    else $DATA_DIR/usage-dashboard.db, else ./data/usage-dashboard.db)
  --container NAME  take the snapshot inside this running container
                    (default: "${DefaultContainer}" when it is running, else --direct)
  --direct          snapshot the --db file from this process; only when no other
                    machine/VM has it open (e.g. npm start, or the container stopped)
  --docker PATH     docker binary (default: docker on PATH)
  --json            print the result as JSON
  --help            show this help

Values not set in the environment are also read from the repo's
usage-dashboard.env (DATA_DIR, USAGE_DASHBOARD_DB_PATH, USAGE_DASHBOARD_BACKUP_*).
Exit status is non-zero when the backup or its verification fails; nothing is
rotated away in that case.

Internal: --snapshot-to-stdout (used via docker exec) writes a snapshot of
$USAGE_DASHBOARD_DB_PATH to stdout.
`;

// ---------- helpers ----------
export function parseEnvFile(text) {
  const values = {};
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

function loadEnvironment(environment, repoRoot = RepoRoot) {
  let fileValues = {};
  try {
    fileValues = parseEnvFile(fs.readFileSync(path.join(repoRoot, 'usage-dashboard.env'), 'utf8'));
  } catch { /* optional */ }
  return { ...fileValues, ...environment };
}

const expandHome = (value) => (value?.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);

export function parseArgs(argv, environment = process.env, repoRoot = RepoRoot) {
  const env = loadEnvironment(environment, repoRoot);
  const options = {
    dest: expandHome(env.USAGE_DASHBOARD_BACKUP_DIR) || path.join(os.homedir(), 'backups', 'usage-dashboard'),
    keep: env.USAGE_DASHBOARD_BACKUP_KEEP ? Number(env.USAGE_DASHBOARD_BACKUP_KEEP) : DefaultKeep,
    db: null,
    container: null,
    direct: false,
    docker: 'docker',
    json: false,
    help: false,
    snapshotToStdout: false,
  };
  const dataDir = env.DATA_DIR ? path.resolve(repoRoot, expandHome(env.DATA_DIR)) : path.join(repoRoot, 'data');
  // In the container the env var is the in-container path; on the host the
  // compose value is not set, so DATA_DIR decides.
  options.db = environment.USAGE_DASHBOARD_DB_PATH || env.USAGE_DASHBOARD_DB_PATH || path.join(dataDir, 'usage-dashboard.db');
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next == null || next.startsWith('--')) throw new Error(`${argument} needs a value`);
      index += 1;
      return next;
    };
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--dest') options.dest = path.resolve(expandHome(value()));
    else if (argument === '--keep') options.keep = Number(value());
    else if (argument === '--db') options.db = path.resolve(expandHome(value()));
    else if (argument === '--container') options.container = value();
    else if (argument === '--direct') options.direct = true;
    else if (argument === '--docker') options.docker = value();
    else if (argument === '--json') options.json = true;
    else if (argument === '--snapshot-to-stdout') options.snapshotToStdout = true;
    else throw new Error(`unknown option ${argument} (see --help)`);
  }
  if (!Number.isSafeInteger(options.keep) || options.keep < 1) throw new Error(`--keep must be an integer >= 1, got ${options.keep}`);
  if (options.direct && options.container) throw new Error('--direct and --container are mutually exclusive');
  return options;
}

export function backupFileName(date = new Date()) {
  const iso = date.toISOString(); // 2026-12-26T20:10:03.225Z
  return `usage-dashboard-${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}.db`;
}

const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`;

// VACUUM INTO a new file, then switch it out of WAL so the copy is a single
// self-contained file (no -wal/-shm needed to open it).
export function snapshotDatabase(dbPath, outputPath) {
  if (!fs.existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 10000');
    source.exec('PRAGMA temp_store = MEMORY');
    source.exec(`VACUUM INTO ${sqlString(outputPath)}`);
  } finally {
    source.close();
  }
  const output = new DatabaseSync(outputPath);
  try {
    output.exec('PRAGMA journal_mode = DELETE');
  } finally {
    output.close();
  }
  fs.chmodSync(outputPath, 0o600);
}

const CountedTables = ['usage_records', 'web_search_calls', 'rate_limit_events', 'daily_usage', 'quota_snapshots', 'refresh_runs'];

// Opens the copy read-only and checks it: integrity, schema version, row counts.
export function verifyBackup(filePath) {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').all().map((row) => Object.values(row)[0]);
    if (integrity.length !== 1 || integrity[0] !== 'ok') throw new Error(`integrity_check failed: ${integrity.slice(0, 5).join('; ')}`);
    const schemaVersion = database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version;
    const counts = {};
    for (const table of CountedTables) counts[table] = database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    const range = database.prepare("SELECT MIN(day) AS first, MAX(day) AS last FROM daily_usage WHERE day <> 'unknown'").get();
    return { schemaVersion, counts, firstDay: range.first, lastDay: range.last };
  } finally {
    database.close();
  }
}

export function rotateBackups(destDir, keep) {
  const backups = fs.readdirSync(destDir).filter((name) => BackupNamePattern.test(name)).sort().reverse();
  const removed = [];
  for (const name of backups.slice(keep)) {
    fs.rmSync(path.join(destDir, name), { force: true });
    removed.push(name);
  }
  return { kept: backups.slice(0, keep), removed };
}

function isContainerRunning(docker, container) {
  const result = spawnSync(docker, ['inspect', '-f', '{{.State.Running}}', container], { encoding: 'utf8' });
  if (result.error) return { running: false, reason: `docker unavailable (${result.error.code || result.error.message})` };
  if (result.status !== 0) return { running: false, reason: (result.stderr || '').trim() || `docker inspect exited ${result.status}` };
  return { running: result.stdout.trim() === 'true', reason: `container state running=${result.stdout.trim()}` };
}

function streamFromContainer({ docker, container, outputPath }) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputPath, { flags: 'wx', mode: 0o600 });
    const child = spawn(docker, ['exec', container, 'node', ContainerScriptPath, '--snapshot-to-stdout'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.pipe(output);
    child.on('error', reject);
    let exitCode = null;
    let outputClosed = false;
    const settle = () => {
      if (exitCode == null || !outputClosed) return;
      if (exitCode === 0) resolve();
      else reject(new Error(`in-container snapshot failed (exit ${exitCode}): ${stderr.trim()}`));
    };
    output.on('close', () => { outputClosed = true; settle(); });
    output.on('error', reject);
    child.on('close', (code) => { exitCode = code; settle(); });
  });
}

// Runs inside the container: snapshot next to the DB (the only writable
// mount), stream it to stdout, delete it.
async function snapshotToStdout(dbPath) {
  const directory = path.dirname(dbPath);
  for (const name of fs.readdirSync(directory)) {
    // Leftovers of an interrupted run are older than any live one.
    if (/^\.backup-.*\.db$/.test(name) && Date.now() - fs.statSync(path.join(directory, name)).mtimeMs > 3_600_000) {
      fs.rmSync(path.join(directory, name), { force: true });
    }
  }
  const temporaryPath = path.join(directory, `.backup-${process.pid}-${Date.now()}.db`);
  try {
    snapshotDatabase(dbPath, temporaryPath);
    await new Promise((resolve, reject) => {
      const input = fs.createReadStream(temporaryPath);
      input.on('error', reject);
      process.stdout.on('error', reject);
      input.pipe(process.stdout, { end: false });
      input.on('end', resolve);
    });
  } finally {
    fs.rmSync(temporaryPath, { force: true });
    fs.rmSync(`${temporaryPath}-journal`, { force: true });
  }
}

export async function runBackup(options, { now = new Date(), log = () => {} } = {}) {
  const startedAt = Date.now();
  let mode = 'direct';
  let container = options.container;
  if (!options.direct) {
    const probe = isContainerRunning(options.docker, container || DefaultContainer);
    if (probe.running) {
      container ||= DefaultContainer;
      mode = 'container';
    } else if (container) {
      throw new Error(`container ${container} is not running (${probe.reason}); use --direct only if nothing else has the DB open`);
    } else {
      log(`container ${DefaultContainer} not running (${probe.reason}); snapshotting ${options.db} directly`);
    }
  }
  fs.mkdirSync(options.dest, { recursive: true, mode: 0o700 });
  const finalPath = path.join(options.dest, backupFileName(now));
  if (fs.existsSync(finalPath)) throw new Error(`backup already exists: ${finalPath}`);
  const partialPath = `${finalPath}.partial`;
  try {
    if (mode === 'container') await streamFromContainer({ docker: options.docker, container, outputPath: partialPath });
    else snapshotDatabase(options.db, partialPath);
    const verification = verifyBackup(partialPath);
    fs.renameSync(partialPath, finalPath);
    const rotation = rotateBackups(options.dest, options.keep);
    return {
      ok: true,
      mode,
      container: mode === 'container' ? container : null,
      source: mode === 'container' ? `${container}:$USAGE_DASHBOARD_DB_PATH` : options.db,
      path: finalPath,
      bytes: fs.statSync(finalPath).size,
      durationMs: Date.now() - startedAt,
      ...verification,
      kept: rotation.kept.length,
      removed: rotation.removed,
    };
  } catch (error) {
    fs.rmSync(partialPath, { force: true });
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HelpText);
    return;
  }
  if (options.snapshotToStdout) {
    await snapshotToStdout(options.db);
    return;
  }
  const result = await runBackup(options, { log: (line) => process.stderr.write(`${line}\n`) });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const counts = Object.entries(result.counts).map(([table, count]) => `${table}=${count}`).join(' ');
  process.stdout.write(`backup ok: ${result.path} (${(result.bytes / 1e6).toFixed(1)} MB, ${result.mode}${result.container ? ` ${result.container}` : ''}, `
    + `${result.durationMs} ms)\n  schema v${result.schemaVersion}, days ${result.firstDay ?? '-'}..${result.lastDay ?? '-'}, ${counts}\n`
    + `  kept ${result.kept}${result.removed.length ? `, removed ${result.removed.join(', ')}` : ''}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`backup failed: ${error.message}\n`);
    process.exit(1);
  });
}
