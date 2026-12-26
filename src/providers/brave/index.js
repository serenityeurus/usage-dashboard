// Brave Search provider adapter: live quota headers + transcript-derived history.
import { activeProviderMetrics, resolveActiveWebSearchProvider, selectCallsForProvider } from '../../web-search-attribution.js';
import { aggregateWebSearchCalls, searchDailyRollups, searchTimeSeries } from '../../web-search-history.js';
import { createQuotaProbe } from './quota.js';

// Each quota probe is a billable Brave query, so decide carefully:
//   BRAVE_QUOTA_PROBE=false -> never probe
//   BRAVE_QUOTA_PROBE=true  -> probe on every refresh (startup per BRAVE_PROBE_ON_STARTUP)
//   BRAVE_QUOTA_PROBE=auto  -> like true while WEB_SEARCH_PROVIDER=brave; otherwise
//                              (another provider, or the variable unset so the
//                              active one is only inferred) only when explicitly
//                              requested (POST /api/refresh?probe=brave, the
//                              "Probe quota" button)
// Timer-driven refreshes (reason 'auto', AUTO_REFRESH_SECONDS) never probe,
// whatever the mode: at the 300 s default, BRAVE_QUOTA_PROBE=true would
// otherwise spend ~288 paid queries a day on an idle dashboard.
export function decideQuotaProbe({ mode, active, activeSource = 'configured', probeOnStartup, reason, explicitlyRequested }) {
  if (reason === 'auto') return { probe: false, why: 'auto refreshes never probe; press Refresh or Probe quota' };
  if (mode === 'false') return { probe: false, why: 'disabled by BRAVE_QUOTA_PROBE=false' };
  if (explicitlyRequested) return { probe: true, why: 'explicitly requested' };
  if (mode === 'auto' && activeSource !== 'configured') {
    return { probe: false, why: 'WEB_SEARCH_PROVIDER is unset, so the active provider is unconfirmed; probe on request only' };
  }
  if (mode === 'auto' && !active) return { probe: false, why: 'Brave is not the active web_search provider; probe on request only' };
  if (reason === 'startup' && !probeOnStartup) return { probe: false, why: 'skipped at startup (BRAVE_PROBE_ON_STARTUP=false)' };
  return { probe: true, why: reason };
}

// A probe result for quota_snapshots, keyed by probedAt (so the cached result
// re-reported on later refreshes is stored once).
export function braveQuotaSnapshots(quotaResult) {
  if (!quotaResult?.probed || !quotaResult.probedAt) return [];
  const monthly = quotaResult.quota?.monthly;
  return [{
    provider: 'brave',
    source: 'probe',
    window: 'monthly',
    observedAt: quotaResult.probedAt,
    usedTokens: null,
    usedPercent: monthly && !monthly.unlimited && monthly.limit && quotaResult.quota.monthlyUsed != null ? Math.round((quotaResult.quota.monthlyUsed / monthly.limit) * 1000) / 10 : null,
    limitValue: monthly ? monthly.limit : null,
    limitUnit: monthly ? 'requests' : null,
    resetsAt: monthly?.resetAt ?? null,
    payload: {
      ok: quotaResult.ok, httpStatus: quotaResult.httpStatus ?? null, error: quotaResult.error ?? null,
      unlimited: monthly?.unlimited ?? null, remaining: monthly?.remaining ?? null, used: quotaResult.quota?.monthlyUsed ?? null,
    },
  }];
}

export function createBraveProvider({
  apiKey, costPer1k, monthlyCreditUsd, timeZone, fetchImpl, quotaMinIntervalSeconds, probeOnStartup = true,
  quotaProbeMode = 'auto', webSearchProvider = null, attributionOptions = {},
}) {
  const quotaProbe = createQuotaProbe({ apiKey, fetchImpl, minIntervalSeconds: quotaMinIntervalSeconds });

  return {
    id: 'brave',
    name: 'Brave Search',
    async collect(context) {
      const transcripts = await context.getTranscripts();
      // Only calls attributed to Brave: SearXNG-served searches must not be billed here.
      const { calls, attribution } = selectCallsForProvider(transcripts.webSearchCalls, 'brave', attributionOptions);
      const activeProvider = resolveActiveWebSearchProvider(webSearchProvider, transcripts.webSearchCalls);
      const active = activeProvider.id === 'brave';
      const history = aggregateWebSearchCalls(calls, {
        timeZone, costPer1k, monthlyCreditUsd, now: context.now,
      });
      const probeDecision = decideQuotaProbe({
        mode: quotaProbeMode,
        active,
        activeSource: activeProvider.source,
        probeOnStartup,
        reason: context.reason,
        explicitlyRequested: Boolean(context.probes?.has('brave')),
      });
      const quotaResult = probeDecision.probe ? await quotaProbe.probe(context.now) : quotaProbe.getLast();
      const monthly = quotaResult.quota?.monthly;

      const secondaryMetrics = [
        { label: `Searches ${history.monthToDate.month}`, value: history.monthToDate.count },
        { label: `Est. billed ${history.monthToDate.month} (after credit)`, value: history.monthToDate.netUsd, unit: 'usd' },
      ];
      if (monthly && !monthly.unlimited && monthly.remaining != null) {
        secondaryMetrics.push({ label: 'Quota remaining (Brave)', value: `${monthly.remaining} / ${monthly.limit}` });
      } else if (monthly?.unlimited) {
        secondaryMetrics.push({ label: 'Monthly quota (Brave)', value: 'unlimited (pay as you go)' });
      }
      secondaryMetrics.push(...activeProviderMetrics(activeProvider));

      const warnings = [];
      if (!quotaResult.configured) warnings.push('BRAVE_API_KEY not set: live quota unavailable');
      else if (quotaResult.probed && !quotaResult.ok) warnings.push(`Quota probe failed: ${quotaResult.error}`);

      return {
        summary: {
          id: 'brave',
          name: 'Brave Search',
          active,
          activeProvider,
          costKind: 'estimated',
          costLabel: 'Estimated spend (all-time, before credit)',
          costUsd: history.totalGrossUsd,
          primaryMetric: { label: 'Searches (from transcripts)', value: history.totalCount },
          secondaryMetrics,
          warnings,
        },
        timeSeries: searchTimeSeries(history),
        history: { rollups: searchDailyRollups(calls, { timeZone, costPer1k }), quotaSnapshots: braveQuotaSnapshots(quotaResult) },
        detail: {
          costLabel: 'Estimated spend',
          costNote: `Search count × $${costPer1k} per 1,000 requests, minus a $${monthlyCreditUsd} monthly credit `
            + '(https://api-dashboard.search.brave.com/documentation/pricing). Counts are web_search tool calls '
            + 'found in local Claude Code transcripts that Brave served (searches answered by SearXNG are excluded); '
            + 'searches made outside those transcripts are not counted. The quota probe itself uses one query.',
          pricing: { costPer1k, monthlyCreditUsd },
          active,
          activeProvider,
          attribution,
          ...history,
          quota: quotaResult,
          quotaProbe: { mode: quotaProbeMode, ranThisRefresh: probeDecision.probe, reason: probeDecision.why },
          scan: transcripts.stats,
        },
      };
    },
  };
}
