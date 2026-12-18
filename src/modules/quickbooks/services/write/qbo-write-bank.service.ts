import { Injectable } from '@nestjs/common';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { EXPENSE_ACCOUNT_TYPES } from './qbo-write-bill.service';
import { Plan, WriteResult, addDays, cents, describeQboError, enforceExplicit, logWrite, qboRef, round2, toResult } from './qbo-write-common';

type Row = Record<string, unknown>;
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const BANK_MOVEMENT_KINDS = ['expense', 'deposit', 'transfer'] as const;
export type BankMovementKind = (typeof BANK_MOVEMENT_KINDS)[number];

export interface BankMovementInput {
  kind: BankMovementKind;
  /** The bank / credit card account where the movement happened. */
  accountId?: string;
  accountName?: string;
  date: string;
  /** Always positive: the direction comes from `kind` (and transferDirection). */
  amount: number;
  description?: string;
  reference?: string;
  /** expense: payee (optional). */
  vendorId?: string;
  vendorName?: string;
  /** deposit: who paid (optional). For payments against invoices use qbo_receive_customer_payment. */
  customerId?: string;
  customerName?: string;
  /** expense: expense category; deposit: income/source account. */
  categoryAccountId?: string;
  categoryAccountName?: string;
  project?: string;
  /** transfer: the other account, and whether money went out of or into `account`. */
  otherAccountId?: string;
  otherAccountName?: string;
  transferDirection?: 'out' | 'in';
  allowDuplicate: boolean;
  confirm: boolean;
}

/** Records an unmatched bank/card movement as an Expense (Purchase), a Deposit or a Transfer. */
@Injectable()
export class QboWriteBankService {
  constructor(
    private readonly api: QuickbooksApiService,
    private readonly lookup: QboWriteLookupService,
  ) {}

  async record(realmId: string, input: BankMovementInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    const amount = round2(input.amount);
    if (!(amount > 0)) plan.blocker('amount must be positive (the direction comes from kind).');
    if (!DATE.test(input.date)) plan.blocker('date (YYYY-MM-DD) is required.');
    const bank = await this.lookup.resolveAccount(realmId, plan, { id: input.accountId, name: input.accountName }, 'Bank/card account', ['Bank', 'Credit Card']);
    if (DATE.test(input.date)) await this.lookup.checkPeriod(realmId, plan, input.date);

    const built =
      input.kind === 'transfer' ? await this.transfer(realmId, plan, input, bank, amount) : input.kind === 'expense' ? await this.expense(realmId, plan, input, bank, amount) : await this.deposit(realmId, plan, input, bank, amount);
    plan.warn('Recording this does not touch the bank. If the movement is also in Banking > For Review, accept the suggested match there instead of adding it again.');
    enforceExplicit(plan, input.confirm);
    const result = toResult(`record_bank_${input.kind}`, plan, { account: bank?.name ?? null, date: input.date, amount, ...built.preview }, built.payload);
    if (!input.confirm || !result.ready || !built.payload) return result;
    try {
      const row = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, built.entity, built.payload), built.entity);
      logWrite('qbo_record_bank_movement', built.entity, s(row.Id), 'executed');
      return { ...result, executed: true, created: [{ type: built.entity, id: s(row.Id), syncToken: s(row.SyncToken), total: amount }] };
    } catch (error) {
      logWrite('qbo_record_bank_movement', built.entity, null, 'failed');
      throw new Error(describeQboError(error));
    }
  }

  private async expense(realmId: string, plan: Plan, input: BankMovementInput, bank: { id: string; name: string; type: string } | null, amount: number) {
    const vendor = input.vendorId || input.vendorName ? await this.lookup.resolveVendor(realmId, plan, { id: input.vendorId, name: input.vendorName }) : null;
    if (!vendor) plan.warn('No vendor/payee: the expense will be recorded without one.');
    let categoryId = input.categoryAccountId;
    if (!categoryId && !input.categoryAccountName && vendor) {
      const p = await this.lookup.proposeExpenseAccount(realmId, vendor.id);
      if (p) {
        categoryId = p.id;
        plan.propose({ arg: 'categoryAccountId', value: p.id, label: 'Expense category', reason: `${p.name} is the account most used for ${vendor.name} (${p.uses} lines in its last ${p.sample} bills/purchases)` });
      }
    }
    const category = await this.lookup.resolveAccount(realmId, plan, { id: categoryId, name: input.categoryAccountName }, 'Expense category', EXPENSE_ACCOUNT_TYPES, 'categoryAccountId');
    const project = input.project ? await this.lookup.resolveProject(realmId, plan, input.project) : null;
    if (bank && DATE.test(input.date) && amount > 0) await this.dupCheck(realmId, plan, input, { entity: 'Purchase', accountField: 'AccountRef', accountId: bank.id, amount });
    const payload = bank && category
      ? {
          AccountRef: qboRef(bank.id, bank.name),
          PaymentType: bank.type === 'Credit Card' ? 'CreditCard' : 'Check',
          TxnDate: input.date,
          ...(vendor && { EntityRef: { ...qboRef(vendor.id, vendor.name), type: 'Vendor' } }),
          ...(input.reference && { DocNumber: input.reference.slice(0, 21) }),
          ...(input.description && { PrivateNote: input.description.slice(0, 4000) }),
          Line: [
            {
              DetailType: 'AccountBasedExpenseLineDetail',
              Amount: amount,
              ...(input.description && { Description: input.description.slice(0, 4000) }),
              AccountBasedExpenseLineDetail: { AccountRef: qboRef(category.id, category.name), ...(project && { CustomerRef: qboRef(project.id, project.name) }) },
            },
          ],
        }
      : null;
    return { entity: 'Purchase', payload, preview: { entity: 'Purchase (expense, money out)', payee: vendor?.name ?? null, category: category?.name ?? null, project: project?.name ?? null, description: input.description ?? null, reference: input.reference ?? null } };
  }

  private async deposit(realmId: string, plan: Plan, input: BankMovementInput, bank: { id: string; name: string } | null, amount: number) {
    const customer = input.customerId || input.customerName ? await this.lookup.resolveCustomer(realmId, plan, { id: input.customerId, name: input.customerName }) : null;
    if (customer) plan.warn('If this deposit pays an open invoice, use qbo_receive_customer_payment instead so the invoice is closed.');
    if (!input.categoryAccountId && !input.categoryAccountName) {
      plan.blocker('Pick where the money comes from (categoryAccountId / categoryAccountName): an income account, or for money that is not income the right asset/liability account. It is never guessed.', {
        key: 'accounts',
        items: (await this.lookup.accounts(realmId, ['Income', 'Other Income'])).slice(0, 15),
      });
    }
    const category = input.categoryAccountId || input.categoryAccountName ? await this.lookup.resolveAccount(realmId, plan, { id: input.categoryAccountId, name: input.categoryAccountName }, 'Source account', undefined, 'categoryAccountId') : null;
    if (bank && DATE.test(input.date) && amount > 0) await this.dupCheck(realmId, plan, input, { entity: 'Deposit', accountField: 'DepositToAccountRef', accountId: bank.id, amount });
    const payload = bank && category
      ? {
          DepositToAccountRef: qboRef(bank.id, bank.name),
          TxnDate: input.date,
          ...(input.description && { PrivateNote: input.description.slice(0, 4000) }),
          Line: [
            {
              DetailType: 'DepositLineDetail',
              Amount: amount,
              ...(input.description && { Description: input.description.slice(0, 4000) }),
              DepositLineDetail: { AccountRef: qboRef(category.id, category.name), ...(customer && { Entity: { ...qboRef(customer.id, customer.name), type: 'Customer' } }) },
            },
          ],
        }
      : null;
    return { entity: 'Deposit', payload, preview: { entity: 'Deposit (money in)', from: customer?.name ?? null, sourceAccount: category?.name ?? null, description: input.description ?? null } };
  }

  private async transfer(realmId: string, plan: Plan, input: BankMovementInput, bank: { id: string; name: string } | null, amount: number) {
    if (!input.transferDirection) plan.blocker('transferDirection ("out" of this account or "in" to it) is required for a transfer.');
    const other = await this.lookup.resolveAccount(realmId, plan, { id: input.otherAccountId, name: input.otherAccountName }, 'Other account of the transfer', ['Bank', 'Credit Card', 'Other Current Asset', 'Other Current Liability', 'Long Term Liability'], 'otherAccountId');
    if (bank && other && bank.id === other.id) plan.blocker('The two accounts of a transfer must be different.');
    if (bank && DATE.test(input.date) && amount > 0) {
      const found = await this.api.query(realmId, `select Id, TxnDate, Amount, FromAccountRef, ToAccountRef from Transfer where TxnDate >= '${addDays(input.date, -3)}' and TxnDate <= '${addDays(input.date, 3)}'`).catch(() => null);
      const dupes = (this.api.getQueryResponseArray(found, 'Transfer') as Row[]).filter(
        (r) => cents(r.Amount) === cents(amount) && [s((r.FromAccountRef as Row)?.value), s((r.ToAccountRef as Row)?.value)].includes(bank.id) && (!other || [s((r.FromAccountRef as Row)?.value), s((r.ToAccountRef as Row)?.value)].includes(other.id)),
      );
      this.reportDupes(plan, input.allowDuplicate, 'Transfer', dupes.map((r) => ({ id: s(r.Id), date: s(r.TxnDate) })));
    }
    const out = input.transferDirection === 'out';
    const payload = bank && other && input.transferDirection
      ? {
          FromAccountRef: qboRef(out ? bank.id : other.id, out ? bank.name : other.name),
          ToAccountRef: qboRef(out ? other.id : bank.id, out ? other.name : bank.name),
          Amount: amount,
          TxnDate: input.date,
          ...(input.description && { PrivateNote: input.description.slice(0, 4000) }),
        }
      : null;
    return { entity: 'Transfer', payload, preview: { entity: 'Transfer', from: out ? bank?.name : other?.name, to: out ? other?.name : bank?.name, description: input.description ?? null } };
  }

  private async dupCheck(realmId: string, plan: Plan, input: BankMovementInput, spec: { entity: string; accountField: string; accountId: string; amount: number }) {
    const dupes = await this.lookup.findDuplicates(realmId, { plan, entity: spec.entity, accountField: spec.accountField, accountId: spec.accountId, amount: spec.amount, date: input.date });
    this.reportDupes(plan, input.allowDuplicate, spec.entity, dupes.map((d) => ({ id: d.id, date: d.date ?? '' })));
  }

  private reportDupes(plan: Plan, allow: boolean, entity: string, dupes: Array<{ id: string; date: string }>): void {
    if (dupes.length === 0) return;
    const msg = `Possible duplicate: ${entity} ${dupes.map((d) => `#${d.id} ${d.date}`).join(', ')} with the same amount in this account within 3 days.`;
    if (allow) plan.warn(`${msg} Recorded anyway because allowDuplicate=true.`);
    else plan.blocker(`${msg} Pass allowDuplicate=true only if it is a different movement.`, { key: 'duplicates', items: dupes });
  }
}
