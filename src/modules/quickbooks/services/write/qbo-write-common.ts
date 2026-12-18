import { Logger } from '@nestjs/common';

/**
 * Shared shapes and pure helpers for the QuickBooks write tools. Every write tool
 * returns a `WriteResult`: what it WOULD write (preview), what blocks it, what was
 * only proposed, and, only after `confirm: true` and with no blockers, what it created.
 */

export interface Proposal {
  /** The tool argument to pass explicitly to accept the proposal. */
  arg: string;
  value: string;
  label: string;
  reason: string;
}

export interface WriteResult {
  executed: boolean;
  action: string;
  ready: boolean;
  blockers: string[];
  warnings: string[];
  /** Values the tool suggested; they must be passed explicitly to confirm. */
  proposed: Proposal[];
  candidates?: Record<string, unknown[]>;
  /** Human-readable summary of what will be written. */
  preview: Record<string, unknown>;
  /** Exactly what is sent to QuickBooks (never sent without confirm). */
  payload: Record<string, unknown> | null;
  created?: Array<{ type: string; id: string; docNumber?: string | null; syncToken?: string | null; total?: number | null }>;
  note?: string;
}

/** Accumulates blockers, warnings, proposals and candidates while a plan is built. */
export class Plan {
  blockers: string[] = [];
  warnings: string[] = [];
  proposed: Proposal[] = [];
  candidates: Record<string, unknown[]> = {};
  blocker(message: string, candidates?: { key: string; items: unknown[] }): void {
    this.blockers.push(message);
    if (candidates && candidates.items.length > 0) this.candidates[candidates.key] = candidates.items;
  }
  warn(message: string): void {
    this.warnings.push(message);
  }
  propose(p: Proposal): void {
    this.proposed.push(p);
  }
}

export function toResult(
  action: string,
  plan: Plan,
  preview: Record<string, unknown>,
  payload: Record<string, unknown> | null,
  note?: string,
): WriteResult {
  return {
    executed: false,
    action,
    ready: plan.blockers.length === 0,
    blockers: plan.blockers,
    warnings: plan.warnings,
    proposed: plan.proposed,
    ...(Object.keys(plan.candidates).length > 0 && { candidates: plan.candidates }),
    preview,
    payload: plan.blockers.length === 0 ? payload : null,
    ...(note && { note }),
  };
}

/**
 * Turns the plan into the answer for a `confirm: true` call: a proposal that was not
 * passed explicitly is a blocker (Luis must have seen the exact value), so a proposal
 * can never be written by accident.
 */
export function enforceExplicit(plan: Plan, confirm: boolean): void {
  if (!confirm) return;
  for (const p of plan.proposed) {
    plan.blockers.push(
      `"${p.label}" was only proposed (${p.value}). Pass ${p.arg}="${p.value}" explicitly once Luis has confirmed it.`,
    );
  }
}

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
export const cents = (n: unknown): number => Math.round(Number(n) * 100);
export const norm = (s: unknown): string => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

const logger = new Logger('QboWrite');

/** One structured line per executed write: tool, entity, id and outcome; no amounts or personal data. */
export function logWrite(tool: string, entityType: string, id: string | null, outcome: 'executed' | 'failed', detail?: string): void {
  logger.log(JSON.stringify({ event: 'qbo_write', tool, entityType, id, outcome, ...(detail && { detail }) }));
}

/** Makes QuickBooks' validation errors (closed period, stale object...) readable for Luis. */
export function describeQboError(error: unknown): string {
  const anyErr = error as { response?: { data?: unknown }; message?: string };
  const data = anyErr?.response?.data as
    | { Fault?: { Error?: Array<{ Message?: string; Detail?: string; code?: string }> } }
    | undefined;
  const first = data?.Fault?.Error?.[0];
  const text = [first?.Message, first?.Detail].filter(Boolean).join(' - ') || anyErr?.message || String(error);
  if (/stale object|synctoken/i.test(text)) {
    return `QuickBooks says the transaction changed since the preview (stale SyncToken): reload and preview again. (${text})`;
  }
  if (/clos(ed|ing)|period/i.test(text) && /books?|period|date/i.test(text)) {
    return `QuickBooks rejected it because the date is in a closed accounting period (closing date). Nothing was written. (${text})`;
  }
  return `QuickBooks rejected the write: ${text}`;
}

export const qboRef = (value: string, name?: string) => ({ value, ...(name ? { name } : {}) });

/**
 * Edits are two-step: the preview returns the transaction's SyncToken, and the
 * confirmed call must send that same token back. If the transaction changed in
 * between (or no token was sent), the edit is refused: reload and preview again.
 */
export function guardSyncToken(plan: Plan, current: string, expected: string | undefined, confirm: boolean): void {
  if (!confirm) return;
  if (!expected) plan.blockers.push(`Pass expectedSyncToken="${current}" from the preview to confirm an edit.`);
  else if (expected !== current) {
    plan.blockers.push(`The transaction changed since the preview (SyncToken ${expected} -> ${current}). Nothing was written: preview again.`);
  }
}
