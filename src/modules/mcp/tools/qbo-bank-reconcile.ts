import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { McpToolDeps } from './shared';
import { realmIdParam, resolveRealmId } from './qbo-tool-utils';
import { registerMcpTool } from './tool-registration';
import {
  LEDGER_COLUMNS,
  LedgerEntry,
  matchMovements,
  parseGeneralLedger,
} from './qbo-bank-ledger';

/**
 * Read-only tools to compare bank/card movements against what QuickBooks has
 * posted. They only call the Query endpoint and the GeneralLedger report: no
 * QuickBooks write exists on this path.
 */

const MAX_MOVEMENTS = 500;
const MAX_RANGE_DAYS = 400;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

interface QboAccount {
  Id: string;
  Name: string;
  FullyQualifiedName?: string;
  AccountType: string;
  AccountSubType?: string;
  CurrentBalance?: number;
  Active?: boolean;
}

const accountSelector = {
  account: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Bank or Credit Card account: QBO account id (numeric) or its name (case-insensitive; a unique partial name also works). Use qbo_list_bank_accounts to see them.',
    ),
};

const rangeSelector = {
  startDate: isoDate.describe('First day, YYYY-MM-DD'),
  endDate: isoDate.describe('Last day, YYYY-MM-DD'),
};

function assertRange(start: string, end: string) {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(s) || Number.isNaN(e)) throw new Error('Invalid date.');
  if (e < s) throw new Error('endDate is before startDate.');
  if ((e - s) / 86_400_000 > MAX_RANGE_DAYS) {
    throw new Error(`Range too long: use at most ${MAX_RANGE_DAYS} days per call.`);
  }
}

export function registerQboBankReconcileTools(server: McpServer, deps: McpToolDeps) {
  async function loadAccounts(realmId: string): Promise<QboAccount[]> {
    const rows = (await deps.qboApi.queryAll(realmId, 'Account', {
      where: "AccountType IN ('Bank','Credit Card')",
      orderBy: 'Name',
      cacheKey: 'bank-card-accounts',
    })) as QboAccount[];
    return rows;
  }

  async function resolveAccount(realmId: string, ref: string): Promise<QboAccount> {
    const accounts = await loadAccounts(realmId);
    const needle = ref.toLowerCase();
    const exact = accounts.filter(
      (a) =>
        a.Id === ref ||
        a.Name.toLowerCase() === needle ||
        (a.FullyQualifiedName ?? '').toLowerCase() === needle,
    );
    const pool =
      exact.length > 0
        ? exact
        : accounts.filter(
            (a) =>
              a.Name.toLowerCase().includes(needle) ||
              (a.FullyQualifiedName ?? '').toLowerCase().includes(needle),
          );
    if (pool.length === 1) return pool[0];
    if (pool.length === 0) {
      throw new Error(
        `No Bank or Credit Card account matches "${ref}". Available: ${accounts
          .map((a) => `${a.Name} (${a.Id})`)
          .join('; ')}`,
      );
    }
    throw new Error(
      `"${ref}" is ambiguous: ${pool.map((a) => `${a.Name} (${a.Id})`).join('; ')}. Use the id.`,
    );
  }

  async function ledgerFor(
    realmId: string,
    account: QboAccount,
    startDate: string,
    endDate: string,
  ): Promise<LedgerEntry[]> {
    const report = await deps.qboApi.report(realmId, 'GeneralLedger', {
      account: account.Id,
      start_date: startDate,
      end_date: endDate,
      accounting_method: 'Accrual',
      columns: LEDGER_COLUMNS,
      sort_by: 'tx_date',
      sort_order: 'ascend',
    });
    return parseGeneralLedger(report);
  }

  registerMcpTool(
    server,
    'qbo_list_bank_accounts',
    'READ-ONLY. Lists the QuickBooks Bank and Credit Card accounts (id, name, type, current QBO balance, active) so you can pass one to qbo_list_account_transactions or qbo_find_unrecorded_bank_movements.',
    { includeInactive: z.boolean().default(false), realmId: realmIdParam },
    async ({ includeInactive, realmId }: { includeInactive?: boolean; realmId?: string }) => {
      const rid = await resolveRealmId(deps, realmId);
      const accounts = (await loadAccounts(rid)).filter(
        (a) => includeInactive || a.Active !== false,
      );
      return {
        count: accounts.length,
        accounts: accounts.map((a) => ({
          id: a.Id,
          name: a.Name,
          type: a.AccountType,
          subType: a.AccountSubType ?? null,
          currentBalance: a.CurrentBalance ?? null,
          active: a.Active !== false,
        })),
      };
    },
  );

  registerMcpTool(
    server,
    'qbo_list_account_transactions',
    'READ-ONLY. Lists everything QuickBooks has POSTED to one Bank or Credit Card account between two dates, from the GeneralLedger report filtered by that account (so it covers every transaction type: expenses, checks, deposits, transfers, bill payments, payments received, journal entries, credit-card charges and payments...). Each row: date, signed amount, payee, memo, txnType, txnId, docNumber, splitAccount. Amount sign: negative = money out of the account (withdrawal, card charge), positive = money in (deposit, card payment/refund). Limits: max 400 days per call; the report is the Accrual view of posted lines, so un-posted items (e.g. banking feed items still in For Review) do not appear.',
    { ...accountSelector, ...rangeSelector, realmId: realmIdParam },
    async ({
      account,
      startDate,
      endDate,
      realmId,
    }: {
      account: string;
      startDate: string;
      endDate: string;
      realmId?: string;
    }) => {
      assertRange(startDate, endDate);
      const rid = await resolveRealmId(deps, realmId);
      const acc = await resolveAccount(rid, account);
      const entries = await ledgerFor(rid, acc, startDate, endDate);
      return {
        account: { id: acc.Id, name: acc.Name, type: acc.AccountType },
        startDate,
        endDate,
        count: entries.length,
        totalIn: Math.round(entries.filter((e) => e.amount > 0).reduce((s, e) => s + e.amount, 0) * 100) / 100,
        totalOut: Math.round(entries.filter((e) => e.amount < 0).reduce((s, e) => s + e.amount, 0) * 100) / 100,
        transactions: entries.map((e) => ({
          date: e.date,
          amount: e.amount,
          payee: e.payee,
          memo: e.memo,
          txnType: e.txnType,
          txnId: e.txnId,
          docNumber: e.docNumber,
          splitAccount: e.splitAccount,
        })),
      };
    },
  );

  registerMcpTool(
    server,
    'qbo_find_unrecorded_bank_movements',
    `READ-ONLY (never writes to QuickBooks). Compares bank/card movements you provide (for example pasted from a bank CSV) with what QuickBooks has posted to one Bank or Credit Card account, and returns: unmatched (movement with no QBO transaction = APPROXIMATION of Banking > For Review), matched (with the QBO txnId) and ambiguous (several equally good QBO candidates). Matching: same account, equal amount to the cent with the same direction (negative = money out, positive = money in, as the bank shows it for this account), date within toleranceDays (default 3), one-to-one. This approximates For Review and is NOT equal to it: bank rules that auto-add, manual entries, date lag, and split or combined deposits (one deposit in QBO for several bank lines, or the reverse) cause false "unmatched". Pass startDate/endDate covering the movements (QBO is read with toleranceDays of margin). Max ${MAX_MOVEMENTS} movements.`,
    {
      ...accountSelector,
      ...rangeSelector,
      movements: z
        .array(
          z.object({
            date: isoDate,
            amount: z
              .number()
              .describe('Signed: negative = money out of the account, positive = money in'),
            description: z.string().max(500).default(''),
            account: z.string().optional().describe('Optional label from the bank file; informational only'),
          }),
        )
        .min(1)
        .max(MAX_MOVEMENTS),
      toleranceDays: z.number().int().min(0).max(30).default(3),
      realmId: realmIdParam,
    },
    async ({
      account,
      startDate,
      endDate,
      movements,
      toleranceDays,
      realmId,
    }: {
      account: string;
      startDate: string;
      endDate: string;
      movements: Array<{ date: string; amount: number; description: string; account?: string }>;
      toleranceDays?: number;
      realmId?: string;
    }) => {
      assertRange(startDate, endDate);
      const tol = toleranceDays ?? 3;
      const rid = await resolveRealmId(deps, realmId);
      const acc = await resolveAccount(rid, account);
      const shift = (iso: string, days: number) =>
        new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
      const entries = await ledgerFor(rid, acc, shift(startDate, -tol), shift(endDate, tol));
      const result = matchMovements(
        movements.map((m) => ({ ...m, description: m.description ?? '' })),
        entries,
        tol,
      );
      const outside = movements.filter((m) => m.date < startDate || m.date > endDate).length;
      return {
        account: { id: acc.Id, name: acc.Name, type: acc.AccountType },
        startDate,
        endDate,
        toleranceDays: tol,
        note: 'Approximation of Banking > For Review, not equal to it (bank rules, manual entries, date lag, split/combined deposits).',
        warnings:
          outside > 0
            ? [`${outside} movement(s) fall outside startDate/endDate; matches near the edges may be missing.`]
            : [],
        summary: {
          movements: movements.length,
          unmatched: result.unmatched.length,
          matched: result.matched.length,
          ambiguous: result.ambiguous.length,
          qboEntriesRead: entries.length,
        },
        unmatched: result.unmatched,
        matched: result.matched.map((m) => ({
          index: m.index,
          movement: m.movement,
          dayDifference: m.dayDifference,
          qbo: m.qbo,
        })),
        ambiguous: result.ambiguous,
      };
    },
  );
}
