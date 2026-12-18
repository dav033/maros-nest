/**
 * Pure helpers for the bank-reconciliation tools: parsing the QuickBooks
 * GeneralLedger report of one account and matching pasted bank movements
 * against it. No I/O here.
 *
 * Sign convention used everywhere: `amount` is the effect on the account seen
 * as cash. Negative = money out (withdrawal, check, card charge); positive =
 * money in (deposit, payment received, card payment or refund). It is the
 * ledger line's debit - credit, which gives that result for both Bank (asset)
 * and Credit Card (liability) accounts.
 */

export interface LedgerEntry {
  date: string;
  amount: number;
  payee: string;
  memo: string;
  txnType: string;
  txnId: string | null;
  docNumber: string;
  splitAccount: string;
}

interface ReportCol {
  value?: string;
  id?: string;
}
interface ReportRow {
  type?: string;
  ColData?: ReportCol[];
  Rows?: { Row?: ReportRow[] };
}
interface ReportShape {
  Columns?: { Column?: Array<{ ColType?: string; ColTitle?: string }> };
  Rows?: { Row?: ReportRow[] };
}

export function parseMoney(raw: string | undefined): number {
  if (!raw) return 0;
  const negative = /^\(.*\)$/.test(raw.trim());
  const n = Number(raw.replace(/[^0-9.\-]/g, ''));
  if (!Number.isFinite(n)) return 0;
  return negative ? -Math.abs(n) : n;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export const LEDGER_COLUMNS =
  'tx_date,txn_type,doc_num,name,memo,split_acc,debt_amt,credit_amt';

/** Flattens a GeneralLedger report into one entry per posted line. */
export function parseGeneralLedger(report: unknown): LedgerEntry[] {
  const r = report as ReportShape;
  const cols = (r?.Columns?.Column ?? []).map((c) => c.ColType ?? c.ColTitle ?? '');
  const idx = (name: string) => cols.indexOf(name);
  const iDate = idx('tx_date');
  const iType = idx('txn_type');
  const iDoc = idx('doc_num');
  const iName = idx('name');
  const iMemo = idx('memo');
  const iSplit = idx('split_acc');
  const iDebit = idx('debt_amt');
  const iCredit = idx('credit_amt');
  if (iDate < 0 || iDebit < 0 || iCredit < 0) {
    throw new Error(
      'Unexpected GeneralLedger layout from QuickBooks (missing date/debit/credit columns).',
    );
  }
  const out: LedgerEntry[] = [];
  const walk = (rows: ReportRow[] | undefined) => {
    for (const row of rows ?? []) {
      if (row.Rows?.Row) walk(row.Rows.Row);
      const d = row.ColData;
      if (!d) continue;
      const date = d[iDate]?.value ?? '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue; // skips headers, Beginning Balance, totals
      out.push({
        date,
        amount: round2(parseMoney(d[iDebit]?.value) - parseMoney(d[iCredit]?.value)),
        payee: d[iName]?.value ?? '',
        memo: d[iMemo]?.value ?? '',
        txnType: d[iType]?.value ?? '',
        txnId: d[iType]?.id ?? null,
        docNumber: d[iDoc]?.value ?? '',
        splitAccount: d[iSplit]?.value ?? '',
      });
    }
  };
  walk(r?.Rows?.Row);
  return out;
}

export interface BankMovement {
  date: string;
  amount: number;
  description: string;
  account?: string;
}

export interface MatchedMovement {
  index: number;
  movement: BankMovement;
  qbo: LedgerEntry;
  dayDifference: number;
}
export interface UnmatchedMovement {
  index: number;
  movement: BankMovement;
}
export interface AmbiguousMovement {
  index: number;
  movement: BankMovement;
  candidates: LedgerEntry[];
}

const DAY_MS = 86_400_000;
const dayNumber = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const cents = (n: number) => Math.round(n * 100);

const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2),
  );

function textScore(movement: BankMovement, entry: LedgerEntry): number {
  const a = words(movement.description);
  const b = words(`${entry.payee} ${entry.memo}`);
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared;
}

interface Pair {
  mi: number;
  ei: number;
  gap: number;
  score: number;
}

/**
 * One-to-one assignment. A pair is a candidate when the amount is equal to the
 * cent (same sign) and the dates are within the tolerance. Pairs are taken best
 * first (smaller date gap, then more shared description words). A movement is
 * left ambiguous when its best free pair is tied with another free entry and
 * there are more such entries than movements competing for them (so QBO has an
 * extra look-alike we cannot tell apart). Identical movements against identical
 * entries are just paired in order.
 */
export function matchMovements(
  movements: BankMovement[],
  entries: LedgerEntry[],
  toleranceDays: number,
) {
  const pairs: Pair[] = [];
  const entryCents = entries.map((e) => cents(e.amount));
  const entryDays = entries.map((e) => dayNumber(e.date));
  movements.forEach((m, mi) => {
    const mc = cents(m.amount);
    const md = dayNumber(m.date);
    entries.forEach((e, ei) => {
      const gap = Math.abs(entryDays[ei] - md);
      if (entryCents[ei] === mc && gap <= toleranceDays) {
        pairs.push({ mi, ei, gap, score: textScore(m, e) });
      }
    });
  });
  pairs.sort((a, b) => a.gap - b.gap || b.score - a.score || a.mi - b.mi || a.ei - b.ei);

  const usedEntries = new Set<number>();
  const assigned = new Map<number, { ei: number; gap: number }>();
  const ambiguousIdx = new Set<number>();

  for (const p of pairs) {
    if (assigned.has(p.mi) || usedEntries.has(p.ei)) continue;
    const tied = new Set<number>([p.ei]);
    for (const q of pairs) {
      if (q.mi === p.mi && !usedEntries.has(q.ei) && q.gap === p.gap && q.score === p.score) {
        tied.add(q.ei);
      }
    }
    if (tied.size > 1) {
      const competing = new Set<number>();
      for (const q of pairs) {
        if (!assigned.has(q.mi) && tied.has(q.ei)) competing.add(q.mi);
      }
      if (competing.size < tied.size) {
        ambiguousIdx.add(p.mi);
        continue;
      }
    }
    assigned.set(p.mi, { ei: p.ei, gap: p.gap });
    usedEntries.add(p.ei);
  }

  const matched: MatchedMovement[] = [];
  const unmatched: UnmatchedMovement[] = [];
  const ambiguous: AmbiguousMovement[] = [];
  movements.forEach((movement, index) => {
    const a = assigned.get(index);
    if (a) {
      matched.push({ index, movement, qbo: entries[a.ei], dayDifference: a.gap });
    } else if (ambiguousIdx.has(index)) {
      ambiguous.push({
        index,
        movement,
        candidates: pairs
          .filter((q) => q.mi === index && !usedEntries.has(q.ei))
          .map((q) => entries[q.ei]),
      });
    } else {
      unmatched.push({ index, movement });
    }
  });
  return { matched, unmatched, ambiguous };
}
