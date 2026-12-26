// Claude provider adapter: local transcripts (API-equivalent cost) + optional
// Anthropic Admin API (real org usage/cost).
import { aggregateClaudeUsage } from './aggregate.js';
import { fetchAdminUsage } from './admin-api.js';
import { loadPricingTable, priceUsageRecord } from './pricing.js';
import { estimateClaudeQuota } from './quota.js';
import { applyOfficialQuota, currentBlock, readStatuslineState } from './official-quota.js';
import { loadClaudeQuotaConfig } from '../../config.js';

// Per-message quota inputs. Synthetic (unpriced) messages are not API calls and
// never count; unknown models count their tokens but have no USD (usd: null).
export function quotaEntries(usageRecords, pricingTable) {
  const entries = [];
  for (const usageRecord of usageRecords) {
    const priced = priceUsageRecord(pricingTable, usageRecord);
    if (priced.status === 'unpriced') continue;
    entries.push({
      timestamp: usageRecord.timestamp,
      tokens: usageRecord.inputTokens + usageRecord.outputTokens + usageRecord.cacheWrite5mTokens
        + usageRecord.cacheWrite1hTokens + usageRecord.cacheReadTokens,
      usd: priced.status === 'priced' ? priced.costUsd : null,
    });
  }
  return entries;
}

// Latest real API response time; a rate-limit block older than this is over.
export function lastResponseAt(usageRecords) {
  let latestMs = null;
  for (const usageRecord of usageRecords) {
    if (usageRecord.model === '<synthetic>') continue;
    const atMs = Date.parse(usageRecord.timestamp);
    if (Number.isFinite(atMs) && (latestMs == null || atMs > latestMs)) latestMs = atMs;
  }
  return latestMs == null ? null : new Date(latestMs).toISOString();
}

// Quota readings for the history database (quota_snapshots). Official windows
// are keyed by the capture time, so re-reading the same capture adds nothing;
// estimates are keyed by the refresh time and skipped by the store when unchanged.
export function quotaHistorySnapshots(quota, now) {
  const snapshots = [];
  const official = quota?.official;
  if (official?.status === 'ok' && official.capturedAt) {
    for (const [windowKey, window] of Object.entries(official.windows || {})) {
      snapshots.push({
        provider: 'claude',
        source: 'official',
        window: windowKey,
        observedAt: official.capturedAt,
        usedPercent: window.usedPercent,
        usedUsd: window.usedUsd ?? null,
        limitValue: window.limitUsd ?? null,
        limitUnit: window.limitUsd != null ? 'usd' : null,
        resetsAt: window.resetsAt,
      });
    }
  }
  for (const windowName of ['session', 'weekly']) {
    const window = quota?.[windowName];
    if (!window?.used) continue;
    snapshots.push({
      provider: 'claude',
      source: 'estimate',
      window: windowName,
      observedAt: now.toISOString(),
      usedPercent: window.percent ?? null,
      usedUsd: window.used.usd ?? null,
      usedTokens: window.used.tokens ?? null,
      limitValue: window.limit ?? null,
      limitUnit: window.limit != null ? quota.metric : null,
      resetsAt: window.resetAt ?? window.nextDropAt ?? null,
      payload: { metric: quota.metric, messages: window.used.messages, startAt: window.startAt ?? null, active: window.active ?? null },
    });
  }
  return snapshots;
}

export function createClaudeProvider({
  pricingFilePath, adminKey, timeZone, fetchImpl, quotaConfig = loadClaudeQuotaConfig({}), fileSystem,
}) {
  let cachedAdminUsage = { configured: Boolean(adminKey), pending: true };

  return {
    id: 'claude',
    name: 'Claude',
    async collect(context) {
      const pricingTable = await loadPricingTable(pricingFilePath); // re-read so edits apply on refresh
      const transcripts = await context.getTranscripts();
      const { byDayUnroundedCostUsd, dailyRollups, ...aggregate } = aggregateClaudeUsage(transcripts.usageRecords, { pricingTable, timeZone, now: context.now });
      const estimated = estimateClaudeQuota(quotaEntries(transcripts.usageRecords, pricingTable), {
        quotaConfig, now: context.now, timeZone,
      });
      // Official /usage percentages from the status line capture, per window.
      const stateResult = await readStatuslineState(quotaConfig.statuslineStateFile, fileSystem);
      const block = currentBlock(transcripts.rateLimitEvents, { now: context.now, lastResponseAt: lastResponseAt(transcripts.usageRecords) });
      const quota = applyOfficialQuota(estimated, stateResult, {
        now: context.now, maxAgeSeconds: quotaConfig.statuslineMaxAgeSeconds, block,
      });
      const { recentBlocks, ...quotaSummary } = quota;

      if (!adminKey) cachedAdminUsage = { configured: false };
      else if (context.reason !== 'page-load') {
        cachedAdminUsage = await fetchAdminUsage({ adminKey, fetchImpl, now: context.now });
      }

      const summary = {
        id: 'claude',
        name: 'Claude',
        costKind: 'api-equivalent',
        costLabel: 'API-equivalent cost (subscription)',
        costUsd: aggregate.totals.costUsd,
        primaryMetric: { label: 'Total tokens', value: aggregate.totals.totalTokens },
        secondaryMetrics: [
          { label: 'Messages', value: aggregate.totals.messageCount },
          { label: 'Sessions', value: aggregate.sessionCount },
          { label: `Cost ${aggregate.monthToDate.month}`, value: aggregate.monthToDate.costUsd, unit: 'usd' },
        ],
        warnings: aggregate.unknownModels.length
          ? [`Unpriced models: ${aggregate.unknownModels.map((row) => row.model).join(', ')}`]
          : [],
        // Estimated plan-limit usage; see quota.js. Detail adds recent session blocks.
        quota: quotaSummary,
      };
      if (block) {
        summary.warnings.push(`Claude is rate-limited${block.rateLimitType ? ` (${block.rateLimitType.replace(/_/g, ' ')} limit)` : ''} until ${block.until}.`);
      }
      if ((quota.session.source === 'estimate' && quota.session.overLimit) || (quota.weekly.source === 'estimate' && quota.weekly.overLimit)) {
        summary.warnings.push('Estimated Claude usage is over a configured limit; recalibrate against /usage if Claude is not limiting you.');
      }
      if (cachedAdminUsage.configured && cachedAdminUsage.ok) {
        summary.secondaryMetrics.push({
          label: `Org billed, last ${cachedAdminUsage.lookbackDays}d`, value: cachedAdminUsage.cost.totalCostUsd, unit: 'usd',
        });
      }

      return {
        summary,
        history: { rollups: dailyRollups, quotaSnapshots: quotaHistorySnapshots(quota, context.now) },
        timeSeries: {
          metrics: ['costUsd', 'tokens', 'messages'],
          byDay: aggregate.byDay.map((row) => ({
            day: row.day, costUsd: byDayUnroundedCostUsd[row.day], tokens: row.totalTokens, messages: row.messageCount,
          })),
        },
        detail: {
          costLabel: 'API-equivalent cost (subscription)',
          costNote: 'Computed from local Claude Code transcript token counts × the editable pricing table '
            + `(${pricingTable.source}, as of ${pricingTable.asOf}). This is what the same tokens would cost on the API; `
            + 'it is not your subscription bill.',
          ...aggregate,
          quota: { ...quotaSummary, recentBlocks },
          scan: transcripts.stats,
          adminApi: cachedAdminUsage,
        },
      };
    },
  };
}
