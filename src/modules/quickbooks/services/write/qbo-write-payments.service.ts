import { Injectable } from '@nestjs/common';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { Plan, WriteResult, describeQboError, enforceExplicit, logWrite, qboRef, round2, toResult } from './qbo-write-common';

type Row = Record<string, unknown>;
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const PAY_METHODS = ['check', 'ach', 'zelle', 'cash', 'credit_card', 'other'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];

export interface PayBillsInput {
  bills: Array<{ billId: string; amount?: number }>;
  bankAccountId?: string;
  bankAccountName?: string;
  method: PayMethod;
  paymentDate: string;
  /** Check number or ACH/Zelle confirmation. */
  reference?: string;
  memo?: string;
  allowDuplicate: boolean;
  confirm: boolean;
}

export interface ReceivePaymentInput {
  invoices: Array<{ invoiceId: string; amount?: number }>;
  depositAccountId?: string;
  depositAccountName?: string;
  method: PayMethod;
  paymentDate: string;
  reference?: string;
  memo?: string;
  allowDuplicate: boolean;
  confirm: boolean;
}

const METHOD_NAMES: Record<PayMethod, string[]> = {
  check: ['Check'],
  ach: ['ACH', 'Bank transfer', 'Direct debit'],
  zelle: ['Zelle'],
  cash: ['Cash'],
  credit_card: ['Credit Card'],
  other: [],
};

/** Bill payments (money out) and customer payments received (money in). */
@Injectable()
export class QboWritePaymentsService {
  constructor(
    private readonly api: QuickbooksApiService,
    private readonly lookup: QboWriteLookupService,
  ) {}

  private async load(realmId: string, type: string, id: string): Promise<Row | null> {
    const response = await this.api.getById(realmId, type, id).catch(() => null);
    const entity = this.api.unwrapQboEntity(response, type);
    return entity.Id ? entity : null;
  }

  async payBills(realmId: string, input: PayBillsInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    if (!DATE.test(input.paymentDate)) plan.blocker('paymentDate (YYYY-MM-DD) is required.');
    const seen = new Set<string>();
    const byVendor = new Map<string, { vendor: Named2; lines: Array<{ bill: Row; pay: number }> }>();
    for (const item of input.bills) {
      if (seen.has(item.billId)) {
        plan.blocker(`Bill ${item.billId} is listed twice.`);
        continue;
      }
      seen.add(item.billId);
      const bill = await this.load(realmId, 'Bill', item.billId);
      if (!bill) {
        plan.blocker(`Bill ${item.billId} does not exist in QuickBooks.`);
        continue;
      }
      const balance = Number(bill.Balance ?? 0);
      const pay = round2(item.amount ?? balance);
      if (balance <= 0) plan.blocker(`Bill ${item.billId}${bill.DocNumber ? ` (${s(bill.DocNumber)})` : ''} has no open balance (already paid).`);
      else if (!(pay > 0) || pay > balance + 0.005) plan.blocker(`Bill ${item.billId}: amount ${pay} must be between 0 and its open balance ${balance}.`);
      else {
        const v = bill.VendorRef as Row;
        const group = byVendor.get(s(v.value)) ?? { vendor: { id: s(v.value), name: s(v.name) }, lines: [] };
        group.lines.push({ bill, pay });
        byVendor.set(s(v.value), group);
      }
    }

    const wantsCard = input.method === 'credit_card';
    const account = await this.lookup.resolveAccount(
      realmId,
      plan,
      { id: input.bankAccountId, name: input.bankAccountName },
      'Paying account',
      wantsCard ? ['Credit Card'] : ['Bank'],
      'bankAccountId',
    );
    if (!account && !input.bankAccountId && !input.bankAccountName) {
      plan.blocker('Pick the paying account (bankAccountId / bankAccountName): a bank account for check/ACH/Zelle, a credit card for credit_card. Use qbo_list_bank_accounts.');
    }
    if (DATE.test(input.paymentDate)) await this.lookup.checkPeriod(realmId, plan, input.paymentDate);

    const methodNote = `Paid via ${input.method.toUpperCase()}${input.reference ? ` ref ${input.reference}` : ''}${input.memo ? ` - ${input.memo}` : ''}`.slice(0, 4000);
    const payloads: Array<Record<string, unknown>> = [];
    const previewPayments: Array<Record<string, unknown>> = [];
    for (const { vendor, lines } of byVendor.values()) {
      const total = round2(lines.reduce((t, l) => t + l.pay, 0));
      if (DATE.test(input.paymentDate)) {
        const dupes = await this.lookup.findDuplicates(realmId, { plan, entity: 'BillPayment', partyField: 'VendorRef', partyId: vendor.id, amount: total, date: input.paymentDate });
        if (dupes.length > 0) {
          const msg = `Possible duplicate: BillPayment ${dupes.map((d) => `#${d.id} ${d.date ?? ''}`).join(', ')} for ${vendor.name} with the same amount within 3 days.`;
          if (input.allowDuplicate) plan.warn(`${msg} Paying anyway because allowDuplicate=true.`);
          else plan.blocker(`${msg} Pass allowDuplicate=true only if it is a different payment.`, { key: 'duplicates', items: dupes });
        }
      }
      payloads.push({
        VendorRef: qboRef(vendor.id, vendor.name),
        PayType: wantsCard ? 'CreditCard' : 'Check',
        ...(account && (wantsCard ? { CreditCardPayment: { CCAccountRef: qboRef(account.id, account.name) } } : { CheckPayment: { BankAccountRef: qboRef(account.id, account.name), PrintStatus: 'NotSet' } })),
        TotalAmt: total,
        TxnDate: input.paymentDate,
        ...(input.reference && { DocNumber: input.reference.slice(0, 21) }),
        PrivateNote: methodNote,
        Line: lines.map((l) => ({ Amount: l.pay, LinkedTxn: [{ TxnId: s(l.bill.Id), TxnType: 'Bill' }] })),
      });
      previewPayments.push({
        vendor: vendor.name,
        total,
        bills: lines.map((l) => ({ billId: s(l.bill.Id), docNumber: l.bill.DocNumber ?? null, billTotal: l.bill.TotalAmt, openBalance: l.bill.Balance, paying: l.pay })),
      });
    }
    plan.warn('Recording a payment here does not move money: it only records it. If the same bank movement is in Banking > For Review, accept the match there instead of adding it again.');

    const preview = { entity: 'BillPayment', paymentCount: payloads.length, method: input.method, from: account?.name ?? null, date: input.paymentDate, reference: input.reference ?? null, grandTotal: round2(previewPayments.reduce((t, p) => t + (p.total as number), 0)), payments: previewPayments };
    enforceExplicit(plan, input.confirm);
    const result = toResult('pay_bills', plan, preview, payloads.length ? { payments: payloads } : null);
    if (!input.confirm || !result.ready || payloads.length === 0) return result;

    const created: NonNullable<WriteResult['created']> = [];
    for (const body of payloads) {
      try {
        const bp = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, 'BillPayment', body), 'BillPayment');
        logWrite('qbo_pay_bills', 'BillPayment', s(bp.Id), 'executed');
        created.push({ type: 'BillPayment', id: s(bp.Id), docNumber: bp.DocNumber ? s(bp.DocNumber) : null, total: Number(bp.TotalAmt ?? 0) });
      } catch (error) {
        logWrite('qbo_pay_bills', 'BillPayment', null, 'failed');
        return { ...result, executed: created.length > 0, created, warnings: [...result.warnings, `STOPPED after ${created.length} of ${payloads.length} payments: ${describeQboError(error)}. The remaining payments were NOT made.`] };
      }
    }
    return { ...result, executed: true, created };
  }

  async receivePayment(realmId: string, input: ReceivePaymentInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    if (!DATE.test(input.paymentDate)) plan.blocker('paymentDate (YYYY-MM-DD) is required.');
    let customer: { id: string; name: string } | null = null;
    const seen = new Set<string>();
    const lines: Array<{ invoice: Row; pay: number }> = [];
    for (const item of input.invoices) {
      if (seen.has(item.invoiceId)) {
        plan.blocker(`Invoice ${item.invoiceId} is listed twice.`);
        continue;
      }
      seen.add(item.invoiceId);
      const invoice = await this.load(realmId, 'Invoice', item.invoiceId);
      if (!invoice) {
        plan.blocker(`Invoice ${item.invoiceId} does not exist in QuickBooks.`);
        continue;
      }
      const balance = Number(invoice.Balance ?? 0);
      const pay = round2(item.amount ?? balance);
      if (balance <= 0) plan.blocker(`Invoice ${item.invoiceId} has no open balance.`);
      else if (!(pay > 0) || pay > balance + 0.005) plan.blocker(`Invoice ${item.invoiceId}: amount ${pay} must be between 0 and its balance ${balance}.`);
      else lines.push({ invoice, pay });
      const c = invoice.CustomerRef as Row;
      if (!customer) customer = { id: s(c.value), name: s(c.name) };
      else if (customer.id !== s(c.value)) plan.blocker('All invoices in one payment must belong to the same customer/project. Record one payment per customer.');
    }

    const deposit = input.depositAccountId || input.depositAccountName
      ? await this.lookup.resolveAccount(realmId, plan, { id: input.depositAccountId, name: input.depositAccountName }, 'Deposit account', ['Bank', 'Other Current Asset'], 'depositAccountId')
      : null;
    if (!deposit) plan.warn('No depositAccount given: QuickBooks will put it in Undeposited Funds until it is deposited.');
    const methodRow = input.method === 'other' ? null : await this.findMethod(realmId, input.method);
    if (input.method !== 'other' && !methodRow) plan.warn(`QuickBooks has no payment method named like "${input.method}"; it is recorded in the memo only.`);
    const total = round2(lines.reduce((t, l) => t + l.pay, 0));
    if (customer && total > 0 && DATE.test(input.paymentDate)) {
      await this.lookup.checkPeriod(realmId, plan, input.paymentDate);
      const dupes = await this.lookup.findDuplicates(realmId, { plan, entity: 'Payment', partyField: 'CustomerRef', partyId: customer.id, amount: total, date: input.paymentDate });
      if (dupes.length > 0) {
        const msg = `Possible duplicate: Payment ${dupes.map((d) => `#${d.id} ${d.date ?? ''}`).join(', ')} from this customer with the same amount within 3 days.`;
        if (input.allowDuplicate) plan.warn(`${msg} Recorded anyway because allowDuplicate=true.`);
        else plan.blocker(`${msg} Pass allowDuplicate=true only if it is a different payment.`, { key: 'duplicates', items: dupes });
      }
    }
    plan.warn('If this deposit is also in Banking > For Review, accept the match there instead of adding it again.');

    const payload = {
      CustomerRef: customer ? qboRef(customer.id, customer.name) : undefined,
      TotalAmt: total,
      TxnDate: input.paymentDate,
      ...(input.reference && { PaymentRefNum: input.reference.slice(0, 21) }),
      ...(methodRow && { PaymentMethodRef: qboRef(methodRow.id, methodRow.name) }),
      ...(deposit && { DepositToAccountRef: qboRef(deposit.id, deposit.name) }),
      PrivateNote: `Received via ${input.method.toUpperCase()}${input.reference ? ` ref ${input.reference}` : ''}${input.memo ? ` - ${input.memo}` : ''}`.slice(0, 4000),
      Line: lines.map((l) => ({ Amount: l.pay, LinkedTxn: [{ TxnId: s(l.invoice.Id), TxnType: 'Invoice' }] })),
    };
    const preview = {
      entity: 'Payment',
      customer: customer?.name ?? null,
      total,
      date: input.paymentDate,
      method: methodRow?.name ?? input.method,
      reference: input.reference ?? null,
      depositTo: deposit?.name ?? 'Undeposited Funds',
      invoices: lines.map((l) => ({ invoiceId: s(l.invoice.Id), docNumber: l.invoice.DocNumber ?? null, invoiceTotal: l.invoice.TotalAmt, balanceBefore: l.invoice.Balance, applying: l.pay, balanceAfter: round2(Number(l.invoice.Balance) - l.pay) })),
    };
    enforceExplicit(plan, input.confirm);
    const result = toResult('receive_customer_payment', plan, preview, payload);
    if (!input.confirm || !result.ready || lines.length === 0) return result;
    try {
      const p = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, 'Payment', payload), 'Payment');
      logWrite('qbo_receive_customer_payment', 'Payment', s(p.Id), 'executed');
      return { ...result, executed: true, created: [{ type: 'Payment', id: s(p.Id), total: Number(p.TotalAmt ?? total), syncToken: s(p.SyncToken) }] };
    } catch (error) {
      logWrite('qbo_receive_customer_payment', 'Payment', null, 'failed');
      throw new Error(describeQboError(error));
    }
  }

  private async findMethod(realmId: string, method: PayMethod) {
    for (const name of METHOD_NAMES[method]) {
      const hit = await this.lookup.findPaymentMethod(realmId, name);
      if (hit) return hit;
    }
    return null;
  }
}

interface Named2 {
  id: string;
  name: string;
}
