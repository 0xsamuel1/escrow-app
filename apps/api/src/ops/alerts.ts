import { createHash } from 'node:crypto';
import { DisputeStatus } from '@prisma/client';
import type { Db } from '../db.js';
import { DISPUTE_REVIEW_HOURS } from '../disputes.js';
import { GAVE_UP_PREFIX } from '../payouts/payout.js';

export interface AlertInputs {
  db: Db;
  now?: () => Date;
  relayerBalanceXlm?: number;
  minRelayerXlm: number;
  /** latest ledger on the network, to measure indexer lag */
  latestLedger?: number;
  /** A SUBMITTED payout older than this many minutes is alerted (#87). Default 10. */
  submittedStaleMinutes?: number;
  /** #314: called with the relayer balance on every pass, so the metrics gauge tracks it. Best effort. */
  recordRelayerBalance?: (xlm: number) => Promise<void>;
}

const HOUR_MS = 3600e3;

const RUNBOOK_URL = 'docs/RUNBOOK.md';

/** Pure-ish check: returns the human-readable alerts that apply right now. */
export async function collectAlerts(a: AlertInputs): Promise<string[]> {
  const now = (a.now ?? (() => new Date()))();
  const out: string[] = [];
  if (a.relayerBalanceXlm !== undefined && a.recordRelayerBalance) {
    await a.recordRelayerBalance(a.relayerBalanceXlm).catch(() => { /* metrics are best effort */ });
  }
  if (a.relayerBalanceXlm !== undefined && a.relayerBalanceXlm < a.minRelayerXlm) {
    out.push(`Relayer balance low: ${a.relayerBalanceXlm.toFixed(2)} XLM (alert below ${a.minRelayerXlm}) — see ${RUNBOOK_URL}#alert-relayer-balance-low`);
  }
  const failed = await a.db.payout.count({ where: { status: 'FAILED' } });
  if (failed > 0) out.push(`${failed} payout(s) FAILED and need attention — see ${RUNBOOK_URL}#alert-payouts-failed`);

  // #313: payouts the relayer stopped retrying after PAYOUT_MAX_ATTEMPTS, each with its last error
  const gaveUp = await a.db.payout.findMany({
    where: { status: 'FAILED', lastError: { startsWith: GAVE_UP_PREFIX } },
    select: { bountyId: true, lastError: true },
    orderBy: { updatedAt: 'desc' },
    take: 20,
  });
  for (const p of gaveUp) {
    out.push(`Payout for bounty ${p.bountyId} stopped retrying: ${p.lastError} — see ${RUNBOOK_URL}#alert-payout-gave-up`);
  }

  const cursor = await a.db.indexerCursor.findUnique({ where: { id: 'bounty_escrow' } });
  if (a.latestLedger !== undefined && cursor && a.latestLedger - cursor.ledger > 60) {
    // 60 ledgers is about 5 minutes
    out.push(`Indexer is ${a.latestLedger - cursor.ledger} ledgers behind — see ${RUNBOOK_URL}#alert-indexer-lag`);
  }
  const stale = await a.db.dispute.count({ where: { status: { in: [DisputeStatus.REQUESTED, DisputeStatus.OPENED_ONCHAIN] }, createdAt: { lt: new Date(now.getTime() - DISPUTE_REVIEW_HOURS * HOUR_MS) } } });
  if (stale > 0) out.push(`${stale} dispute(s) older than ${DISPUTE_REVIEW_HOURS} h — see ${RUNBOOK_URL}#alert-disputes-overdue`);

  // Payouts submitted to the network that never settled: the tx is probably stuck or dropped (#87).
  const staleMinutes = a.submittedStaleMinutes ?? 10;
  const stuck = await a.db.payout.findMany({
    where: { status: 'SUBMITTED', updatedAt: { lt: new Date(now.getTime() - staleMinutes * 60_000) } },
    select: { bountyId: true, txHash: true },
    orderBy: { updatedAt: 'asc' },
  });
  for (const p of stuck) {
    out.push(`Payout for bounty ${p.bountyId} has been SUBMITTED for over ${staleMinutes} min without settling (tx ${p.txHash ?? 'unknown'}) — see ${RUNBOOK_URL}#alert-payouts-stuck-submitted`);
  }

  // merged-but-unpaid PRs whose refund window opens within 72 h: the arbiter may need to act
  const risky = await a.db.payout.findMany({
    where: { status: { in: ['PENDING_WALLET', 'AWAITING_MAINTAINER', 'FAILED'] }, bounty: { status: 'OPEN', deadline: { lt: new Date(now.getTime() + 72 * HOUR_MS) } } },
    include: { bounty: { select: { id: true, deadline: true } } },
  });
  for (const p of risky) out.push(`Bounty ${p.bounty.id} has a merged PR (${p.status}) and its refund window is near — see ${RUNBOOK_URL}#alert-refund-window-near`);
  return out;
}

/** Shared cooldown contract used by in-memory and Redis alert stores. */
export interface AlertCooldownStore {
  claim(message: string, now: number, cooldownMs: number): Promise<boolean>;
}
export const ALERT_COOLDOWN_MS = HOUR_MS;
export function memoryCooldown(): AlertCooldownStore {
  const sent = new Map<string, number>();
  return {
    async claim(message, now, cooldownMs) {
      const last = sent.get(message);
      if (last !== undefined && last + cooldownMs > now) return false;
      sent.set(message, now);
      return true;
    },
  };
}

/** Minimal slice of ioredis we need (keeps the alert code easy to fake in tests). */
export interface RedisCooldownClient {
  set(key: string, value: string, mode: 'EX', ttlSeconds: number, condition: 'NX'): Promise<string | null>;
}

/**
 * Persists the last-sent timestamp in Redis under a per-message key with a TTL equal to the
 * cooldown. SET .. NX makes the claim atomic, so two workers cannot both send the same alert.
 * The key is hashed so arbitrary alert text cannot produce an invalid/oversized Redis key.
 */
export function redisCooldown(redis: RedisCooldownClient): AlertCooldownStore {
  return {
    async claim(message, now, cooldownMs) {
      const key = `alerts:cooldown:${createHash('sha256').update(message).digest('hex')}`;
      const ttlSeconds = Math.max(1, Math.ceil(cooldownMs / 1000));
      const res = await redis.set(key, String(now), 'EX', ttlSeconds, 'NX');
      return res === 'OK';
    },
  };
}

/** Payload shape posted to ALERT_WEBHOOK_URL (#90). */
export const ALERT_WEBHOOK_FORMATS = ['slack', 'discord', 'generic'] as const;
export type AlertWebhookFormat = (typeof ALERT_WEBHOOK_FORMATS)[number];

/** Discord rejects `content` longer than this. */
const DISCORD_CONTENT_MAX = 2000;

/**
 * The JSON body for one alert in the receiver's format:
 * - slack: an incoming-webhook message, `{ text }`.
 * - discord: a webhook message, `{ content, username, allowed_mentions }`. Mentions are disabled so
 *   alert text (which can echo user input) can never ping @everyone or a role.
 * - generic: `{ text, message, source }`. `text` keeps the payload the API sent before #90.
 */
export function alertPayload(format: AlertWebhookFormat, message: string): Record<string, unknown> {
  const text = `SkillEscrow: ${message}`;
  switch (format) {
    case 'slack':
      return { text };
    case 'discord':
      return {
        content: text.length > DISCORD_CONTENT_MAX ? `${text.slice(0, DISCORD_CONTENT_MAX - 1)}…` : text,
        username: 'SkillEscrow',
        allowed_mentions: { parse: [] },
      };
    case 'generic':
      return { text, message, source: 'skillescrow' };
  }
}

/** Sends alerts to the webhook, at most once per message per cooldown. */
export function alertSender(
  url: string | undefined,
  log: (m: string, x?: unknown) => void,
  cooldownMs = ALERT_COOLDOWN_MS,
  fetchImpl: typeof fetch = fetch,
  store: AlertCooldownStore = memoryCooldown(),
  format: AlertWebhookFormat = 'generic',
) {
  return async (messages: string[], now = Date.now()) => {
    for (const m of messages) {
      if (!await store.claim(m, now, cooldownMs)) continue;
      log('ALERT', m);
      if (url) await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(alertPayload(format, m)) }).catch(() => {});
    }
  };
}
