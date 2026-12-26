// Holds the latest snapshot of every provider and coordinates refreshes.
//
// Provider adapter contract (add new providers by implementing this):
//   { id: string, name: string, collect(context) -> Promise<{ summary, detail, timeSeries? }> }
//   context.getTranscripts() -> memoized transcript scan shared by all
//     providers within one refresh (each file is read at most once).
//   context.now    -> Date of this refresh
//   context.reason -> 'startup' | 'refresh' | 'auto' (AUTO_REFRESH_SECONDS timer;
//     adapters must not spend money on 'auto', see decideQuotaProbe)
//   context.probes -> Set of explicitly requested paid probes (e.g. 'brave')
// summary: { id, name, costUsd, costLabel, costKind ('actual'|'api-equivalent'|'estimated'),
//            active?, activeProvider?{id,source,at}, hidden? (omit the tile, keep it in the total),
//            primaryMetric{label,value}, secondaryMetrics[{label,value,unit?}], warnings[] }
// timeSeries: { metrics: ['costUsd','tokens','searches','messages'], byDay: [{ day, ...metrics }] }
//   When present, summary.windows (today / last7Days / allTime) is computed
//   here and the provider is included in the "All platforms" total.
//
// Windows and the total are derived on every read (getSnapshot), not stored:
// "today" depends on the clock, so values computed at refresh time go stale at
// local midnight, and a failed provider's reused data would otherwise carry
// windows computed against an old "now". The stored snapshot keeps only the
// raw summaries and time series; the derivation is a few hundred additions.
// detail:  provider-specific breakdown rendered by the provider's UI view.
// history (optional): { rollups: [daily_usage rows], quotaSnapshots: [...] }
//   persisted by the history store (src/history-store.js) when one is
//   configured. With a store, context.getTranscripts() returns live records
//   merged with stored ones the live sources no longer have, so every
//   provider's numbers include history without knowing about the database.
import { computeTotal } from './total.js';
import { computeWindows } from './windows.js';

export function createDashboardState({
  providers, transcriptScanner, clock = () => new Date(), timeZone = 'UTC', historyStore = null, historyError = null, logger = console,
}) {
  let snapshot = { refreshedAt: null, durationMs: null, providers: {} };
  let refreshInFlight = null;

  async function runRefresh(reason, probes) {
    const startedAt = Date.now();
    const now = clock();
    let transcriptsPromise = null;
    const context = {
      now,
      reason,
      probes,
      getTranscripts: () => {
        transcriptsPromise ||= transcriptScanner.scan()
          .then((live) => {
            if (!historyStore) return live;
            try {
              return historyStore.ingestTranscripts(live);
            } catch (error) {
              // Defensive: history must never take the live numbers down with it.
              logger.error?.('history merge failed; showing live data only', error);
              return live;
            }
          });
        return transcriptsPromise;
      },
    };

    const results = await Promise.all(providers.map(async (provider) => {
      try {
        const { summary, detail, timeSeries = null, history = null } = await provider.collect(context);
        return [provider.id, { ok: true, summary, detail, timeSeries, history }];
      } catch (error) {
        // One broken provider must not take down the dashboard.
        const previous = snapshot.providers[provider.id];
        return [provider.id, {
          ok: false,
          error: error.message,
          summary: previous?.summary ?? { id: provider.id, name: provider.name, warnings: [] },
          detail: previous?.detail ?? null,
          timeSeries: previous?.timeSeries ?? null,
          stale: Boolean(previous?.summary),
        }];
      }
    }));

    if (historyStore) {
      try {
        await persistHistory(results, { now, reason, startedAt, transcriptsPromise });
      } catch (error) {
        logger.error?.('history persistence failed', error); // the store records its own errors; this is a bug guard
      }
    }

    snapshot = {
      refreshedAt: now.toISOString(),
      refreshReason: reason,
      durationMs: Date.now() - startedAt,
      timeZone,
      // The history payload (rollup rows) is only needed for persistence.
      providers: Object.fromEntries(results.map(([providerId, { history, ...entry }]) => [providerId, entry])),
    };
    return currentView();
  }

  // Writes each successful provider's rollups and quota snapshots. A failed
  // provider keeps its stored rows: stale data must not replace history.
  async function persistHistory(results, { now, reason, startedAt, transcriptsPromise }) {
    let rowsWritten = 0;
    for (const [providerId, entry] of results) {
      if (!entry.ok || !entry.history) continue;
      if (Array.isArray(entry.history.rollups)) rowsWritten += historyStore.writeRollups(providerId, entry.history.rollups, { timeZone });
      if (Array.isArray(entry.history.quotaSnapshots)) rowsWritten += historyStore.recordQuotaSnapshots(entry.history.quotaSnapshots);
    }
    const transcripts = transcriptsPromise ? await transcriptsPromise.catch(() => null) : null;
    const history = transcripts?.stats?.history;
    historyStore.recordRefreshRun({
      startedAt: now.toISOString(),
      reason,
      durationMs: Date.now() - startedAt,
      history,
      rowsWritten: rowsWritten + (history?.rowsWritten || 0),
      error: historyStore.status().lastError,
    });
  }

  function historyStatus() {
    if (historyStore) return historyStore.status();
    return { enabled: false, ok: !historyError, lastError: historyError };
  }

  // The snapshot as of now: windows and total recomputed against clock().
  function currentView() {
    const now = clock();
    const range = computeWindows(null, { now, timeZone }).range;
    const providerEntries = Object.fromEntries(Object.entries(snapshot.providers).map(([providerId, entry]) => {
      if (!entry.timeSeries) return [providerId, entry];
      const windows = computeWindows(entry.timeSeries, { now, timeZone });
      return [providerId, { ...entry, summary: { ...entry.summary, windows } }];
    }));
    let total = null;
    if (snapshot.refreshedAt) {
      total = computeTotal(Object.values(providerEntries));
      total.summary.range = range;
    }
    return {
      ...snapshot, timeZone, range, providers: providerEntries, total, history: historyStatus(),
    };
  }

  return {
    // Concurrent refresh requests share one in-flight run instead of stacking.
    // A request that asks for probes the in-flight run lacks waits for it, then
    // starts its own run, so an explicit probe request is never silently dropped.
    // Likewise a startup/manual request never joins an 'auto' run: auto runs
    // skip work (the Brave probe) that a manual Refresh may perform.
    async refresh(reason = 'refresh', { probes = [] } = {}) {
      const requestedProbes = new Set(probes);
      while (refreshInFlight) {
        const inFlight = refreshInFlight;
        const coversReason = inFlight.reason !== 'auto' || reason === 'auto';
        if (coversReason && [...requestedProbes].every((probe) => inFlight.probes.has(probe))) return inFlight.promise;
        await inFlight.promise.catch(() => null);
      }
      const promise = runRefresh(reason, requestedProbes).finally(() => { refreshInFlight = null; });
      refreshInFlight = { promise, probes: requestedProbes, reason };
      return promise;
    },
    getSnapshot: currentView,
    getRefreshedAt: () => snapshot.refreshedAt, // cheap: /healthz does not need windows
    getHistoryStatus: historyStatus,
    isRefreshing: () => Boolean(refreshInFlight),
    providerIds: () => providers.map((provider) => provider.id),
  };
}
