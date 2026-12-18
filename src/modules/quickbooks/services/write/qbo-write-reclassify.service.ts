import { Injectable } from '@nestjs/common';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { Plan, WriteResult, describeQboError, guardSyncToken, logWrite, qboRef, toResult } from './qbo-write-common';
import { EXPENSE_ACCOUNT_TYPES } from './qbo-write-bill.service';

type Row = Record<string, unknown>;
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

export const RECLASSIFY_TYPES = ['Bill', 'Purchase', 'VendorCredit', 'Deposit'] as const;
export type ReclassifyType = (typeof RECLASSIFY_TYPES)[number];

export interface ReclassifyInput {
  entityType: ReclassifyType;
  entityId: string;
  accountId?: string;
  accountName?: string;
  /** Project (job): id, full number or short code. */
  project?: string;
  /** Line ids to change; every account-based line when omitted. */
  lineIds?: string[];
  expectedSyncToken?: string;
  confirm: boolean;
}

/** Changes the category (account) and/or project of lines on an existing transaction. */
@Injectable()
export class QboWriteReclassifyService {
  constructor(
    private readonly api: QuickbooksApiService,
    private readonly lookup: QboWriteLookupService,
  ) {}

  async reclassify(realmId: string, input: ReclassifyInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    const txn = this.api.unwrapQboEntity(await this.api.getById(realmId, input.entityType, input.entityId).catch(() => null), input.entityType);
    if (!txn.Id) {
      plan.blocker(`${input.entityType} ${input.entityId} does not exist in QuickBooks.`);
      return toResult('reclassify_transaction', plan, { entity: input.entityType, id: input.entityId }, null);
    }
    const syncToken = s(txn.SyncToken ?? '0');
    guardSyncToken(plan, syncToken, input.expectedSyncToken, input.confirm);

    const detailKey = input.entityType === 'Deposit' ? 'DepositLineDetail' : 'AccountBasedExpenseLineDetail';
    const wantsAccount = Boolean(input.accountId || input.accountName);
    if (!wantsAccount && !input.project) plan.blocker('Nothing to change: pass the new account (accountId/accountName) and/or project.');
    const account = wantsAccount
      ? await this.lookup.resolveAccount(
          realmId,
          plan,
          { id: input.accountId, name: input.accountName },
          'New account',
          input.entityType === 'Deposit' ? undefined : EXPENSE_ACCOUNT_TYPES,
        )
      : null;
    const project = input.project ? await this.lookup.resolveProject(realmId, plan, input.project) : null;
    if (project && input.entityType === 'Deposit') plan.blocker('A project cannot be set on deposit lines; change only the account.');

    const lines = (Array.isArray(txn.Line) ? txn.Line : []) as Row[];
    const after: Row[] = lines.map((l) => JSON.parse(JSON.stringify(l)) as Row);
    // Deposit lines linked to received payments / Undeposited Funds must not be reclassified.
    const linked = (l: Row) => input.entityType === 'Deposit' && Array.isArray(l.LinkedTxn) && l.LinkedTxn.length > 0;
    const targets = after.filter((l) => l[detailKey] && !linked(l) && (!input.lineIds || input.lineIds.includes(s(l.Id))));
    for (const id of input.lineIds ?? []) {
      const line = after.find((l) => s(l.Id) === id && l[detailKey]);
      if (!line) plan.blocker(`Line ${id} is not an account-based line of this ${input.entityType}.`);
      else if (linked(line)) plan.blocker(`Line ${id} is linked to a received payment (Undeposited Funds); it cannot be reclassified.`);
    }
    const skipped = after.filter((l) => l[detailKey] && linked(l)).length;
    if (skipped > 0 && !input.lineIds) plan.warn(`${skipped} deposit line(s) linked to received payments were left out.`);
    if (targets.length === 0) plan.blocker(`This ${input.entityType} has no account-based lines to change (item-based lines are not touched).`);
    if (!input.lineIds && targets.length > 1) plan.warn(`All ${targets.length} account lines will change. Pass lineIds to change only some.`);
    const diff: Array<Record<string, unknown>> = [];
    for (const line of targets) {
      const detail = line[detailKey] as Row;
      const beforeAcc = (detail.AccountRef as Row | undefined)?.name ?? (detail.AccountRef as Row | undefined)?.value ?? null;
      const beforeProj = (detail.CustomerRef as Row | undefined)?.name ?? null;
      if (account) detail.AccountRef = qboRef(account.id, account.name);
      if (project) detail.CustomerRef = qboRef(project.id, project.name);
      diff.push({ lineId: s(line.Id), amount: line.Amount, description: line.Description ?? null, accountBefore: beforeAcc, accountAfter: account?.name ?? beforeAcc, projectBefore: beforeProj, projectAfter: project?.name ?? beforeProj });
    }
    await this.lookup.checkPeriod(realmId, plan, s(txn.TxnDate));

    const payload = { Id: s(txn.Id), SyncToken: syncToken, sparse: true, Line: after };
    const preview = { entity: input.entityType, id: s(txn.Id), docNumber: txn.DocNumber ?? null, date: txn.TxnDate ?? null, total: txn.TotalAmt ?? null, syncToken, lineChanges: diff };
    const result = toResult('reclassify_transaction', plan, preview, payload, `Pass expectedSyncToken="${syncToken}" together with confirm=true.`);
    if (!input.confirm || !result.ready) return result;
    try {
      const updated = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, input.entityType, payload), input.entityType);
      logWrite('qbo_reclassify_transaction', input.entityType, s(txn.Id), 'executed');
      return { ...result, executed: true, created: [{ type: input.entityType, id: s(txn.Id), syncToken: s(updated.SyncToken) }] };
    } catch (error) {
      logWrite('qbo_reclassify_transaction', input.entityType, s(txn.Id), 'failed');
      throw new Error(describeQboError(error));
    }
  }
}
