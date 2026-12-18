import { Injectable } from '@nestjs/common';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { Plan, WriteResult, describeQboError, enforceExplicit, guardSyncToken, logWrite, qboRef, round2, toResult } from './qbo-write-common';

type Row = Record<string, unknown>;
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface InvoiceLineInput {
  description?: string;
  amount?: number;
  quantity?: number;
  unitPrice?: number;
  itemId?: string;
  itemName?: string;
}

export interface CreateInvoiceInput {
  customerId?: string;
  customerName?: string;
  project?: string;
  lines: InvoiceLineInput[];
  txnDate: string;
  dueDate?: string;
  docNumber?: string;
  customerMemo?: string;
  privateNote?: string;
  allowDuplicate: boolean;
  confirm: boolean;
}

export interface EditInvoiceInput {
  invoiceId: string;
  /** Multiplies the amount of the selected sales lines by this percentage (65 = 65%). */
  scalePercent?: number;
  /** Line numbers (LineNum as shown in the preview) to scale; all sales lines when omitted. */
  scaleLineNumbers?: number[];
  lines?: Array<{ lineId: string; description?: string; amount?: number; quantity?: number; unitPrice?: number }>;
  txnDate?: string;
  dueDate?: string;
  customerMemo?: string;
  privateNote?: string;
  expectedSyncToken?: string;
  confirm: boolean;
}

const EDITABLE = new Set(['SalesItemLineDetail', 'DescriptionOnly', 'DiscountLineDetail']);

/** Creates and edits (sparse update + SyncToken) invoices. */
@Injectable()
export class QboWriteInvoiceService {
  constructor(
    private readonly api: QuickbooksApiService,
    private readonly lookup: QboWriteLookupService,
  ) {}

  private async topItem(realmId: string, customerId: string): Promise<{ id: string; name: string; uses: number } | null> {
    const found = await this.api.query(realmId, `select Id, Line from Invoice where CustomerRef = '${this.api.escapeQboString(customerId)}' orderby TxnDate desc maxresults 10`).catch(() => null);
    const counts = new Map<string, { name: string; n: number }>();
    for (const inv of this.api.getQueryResponseArray(found, 'Invoice') as Row[]) {
      for (const line of (Array.isArray(inv.Line) ? inv.Line : []) as Row[]) {
        const ref = (line.SalesItemLineDetail as Row | undefined)?.ItemRef as Row | undefined;
        if (ref?.value) counts.set(s(ref.value), { name: s(ref.name), n: (counts.get(s(ref.value))?.n ?? 0) + 1 });
      }
    }
    const best = [...counts.entries()].sort((a, b) => b[1].n - a[1].n)[0];
    return best ? { id: best[0], name: best[1].name, uses: best[1].n } : null;
  }

  async createInvoice(realmId: string, input: CreateInvoiceInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    if (!DATE.test(input.txnDate)) plan.blocker('txnDate (YYYY-MM-DD) is required.');
    // The project (job) is what an invoice is billed to; a plain customer works too.
    const target = input.project
      ? await this.lookup.resolveProject(realmId, plan, input.project)
      : await this.lookup.resolveCustomer(realmId, plan, { id: input.customerId, name: input.customerName });
    if (!input.lines.length) plan.blocker('At least one line is required.');

    let proposal: { id: string; name: string; uses: number } | null = null;
    if (target && input.lines.some((l) => !l.itemId && !l.itemName)) {
      proposal = await this.topItem(realmId, target.id);
      if (proposal) plan.propose({ arg: 'itemId', value: proposal.id, label: 'Item/Service', reason: `${proposal.name} is the item most used on this customer's last invoices (${proposal.uses} lines)` });
    }
    const lines: Array<Record<string, unknown>> = [];
    const previewLines: Array<Record<string, unknown>> = [];
    for (const [i, l] of input.lines.entries()) {
      const qty = l.quantity ?? 1;
      const amount = l.amount ?? (l.unitPrice !== undefined ? round2(qty * l.unitPrice) : undefined);
      if (amount === undefined || !(amount > 0)) {
        plan.blocker(`Line ${i + 1}: a positive amount (or quantity x unitPrice) is required.`);
        continue;
      }
      if (l.amount !== undefined && l.unitPrice !== undefined && Math.abs(round2(qty * l.unitPrice) - l.amount) > 0.01) {
        plan.blocker(`Line ${i + 1}: amount ${l.amount} does not equal quantity x unitPrice (${round2(qty * l.unitPrice)}).`);
        continue;
      }
      const item = await this.lookup.resolveItem(realmId, plan, { id: l.itemId ?? (l.itemName ? undefined : proposal?.id), name: l.itemName });
      if (!item) continue;
      lines.push({
        DetailType: 'SalesItemLineDetail',
        Amount: round2(amount),
        ...(l.description && { Description: l.description.slice(0, 4000) }),
        SalesItemLineDetail: { ItemRef: qboRef(item.id, item.name), Qty: qty, UnitPrice: round2(amount / qty) },
      });
      previewLines.push({ item: item.name, description: l.description ?? null, quantity: qty, amount: round2(amount) });
    }
    const total = round2(lines.reduce((t, l) => t + (l.Amount as number), 0));
    if (target && DATE.test(input.txnDate) && total > 0) {
      const dupes = await this.lookup.findDuplicates(realmId, { plan, entity: 'Invoice', partyField: 'CustomerRef', partyId: target.id, docNumber: input.docNumber, amount: total, date: input.txnDate });
      if (dupes.length > 0) {
        const msg = `Possible duplicate: Invoice ${dupes.map((d) => `#${d.id}${d.docNumber ? ` (${d.docNumber})` : ''} ${d.date ?? ''}`).join('; ')}.`;
        if (input.allowDuplicate) plan.warn(`${msg} Created anyway because allowDuplicate=true.`);
        else plan.blocker(`${msg} Pass allowDuplicate=true only if it is a different invoice.`, { key: 'duplicates', items: dupes });
      }
      await this.lookup.checkPeriod(realmId, plan, input.txnDate);
    }
    plan.warn('Sales tax follows the customer/QuickBooks defaults; check the total after creating.');
    const payload = {
      CustomerRef: target ? qboRef(target.id, target.name) : undefined,
      TxnDate: input.txnDate,
      ...(input.dueDate && { DueDate: input.dueDate }),
      ...(input.docNumber && { DocNumber: input.docNumber.slice(0, 21) }),
      ...(input.customerMemo && { CustomerMemo: { value: input.customerMemo.slice(0, 1000) } }),
      ...(input.privateNote && { PrivateNote: input.privateNote.slice(0, 4000) }),
      Line: lines,
    };
    const preview = { entity: 'Invoice', billedTo: target?.name ?? null, txnDate: input.txnDate, dueDate: input.dueDate ?? null, docNumber: input.docNumber ?? '(QuickBooks assigns)', total, lines: previewLines };
    enforceExplicit(plan, input.confirm);
    const result = toResult('create_invoice', plan, preview, payload);
    if (!input.confirm || !result.ready) return result;
    try {
      const inv = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, 'Invoice', payload), 'Invoice');
      logWrite('qbo_create_invoice', 'Invoice', s(inv.Id), 'executed');
      return { ...result, executed: true, created: [{ type: 'Invoice', id: s(inv.Id), docNumber: inv.DocNumber ? s(inv.DocNumber) : null, syncToken: s(inv.SyncToken), total: Number(inv.TotalAmt ?? total) }] };
    } catch (error) {
      logWrite('qbo_create_invoice', 'Invoice', null, 'failed');
      throw new Error(describeQboError(error));
    }
  }

  async editInvoice(realmId: string, input: EditInvoiceInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    const response = await this.api.getById(realmId, 'Invoice', input.invoiceId).catch(() => null);
    const inv = this.api.unwrapQboEntity(response, 'Invoice');
    if (!inv.Id) {
      plan.blocker(`Invoice ${input.invoiceId} does not exist in QuickBooks.`);
      return toResult('edit_invoice', plan, { entity: 'Invoice', invoiceId: input.invoiceId }, null);
    }
    const syncToken = s(inv.SyncToken ?? '0');
    guardSyncToken(plan, syncToken, input.expectedSyncToken, input.confirm);

    const allLines = (Array.isArray(inv.Line) ? inv.Line : []) as Row[];
    // A sparse update replaces the whole Line array, so any line we would not re-send is lost.
    const foreign = [...new Set(allLines.filter((l) => !EDITABLE.has(s(l.DetailType))).map((l) => s(l.DetailType) || '(sin tipo)'))];
    if (foreign.length > 0) {
      plan.blocker(`La factura tiene líneas que esta herramienta no puede reenviar sin perderlas (${foreign.join(', ')}: grupos, subtotales u otras). Edítala directamente en QuickBooks.`);
    }
    const before = allLines.filter((l) => EDITABLE.has(s(l.DetailType)));
    const after: Row[] = before.map((l) => JSON.parse(JSON.stringify(l)) as Row);
    const byId = new Map(after.map((l) => [s(l.Id), l]));
    const setAmount = (line: Row, amount: number, qty?: number, unit?: number) => {
      line.Amount = round2(amount);
      const detail = line.SalesItemLineDetail as Row | undefined;
      if (detail) {
        const q = qty ?? Number(detail.Qty ?? 1) ?? 1;
        detail.Qty = q;
        detail.UnitPrice = unit ?? (q ? round2(amount / q) : round2(amount));
      }
    };
    if (input.scalePercent !== undefined) {
      if (!(input.scalePercent > 0 && input.scalePercent <= 1000)) plan.blocker('scalePercent must be greater than 0 (65 means 65%).');
      const wanted = input.scaleLineNumbers ? new Set(input.scaleLineNumbers) : null;
      for (const l of after) {
        if (s(l.DetailType) !== 'SalesItemLineDetail') continue;
        if (wanted && !wanted.has(Number(l.LineNum))) continue;
        setAmount(l, (Number(l.Amount) * input.scalePercent) / 100);
      }
    }
    for (const edit of input.lines ?? []) {
      const line = byId.get(edit.lineId);
      if (!line) {
        plan.blocker(`Line ${edit.lineId} is not an editable line of invoice ${input.invoiceId}.`);
        continue;
      }
      if (edit.description !== undefined) line.Description = edit.description.slice(0, 4000);
      if (edit.amount !== undefined || edit.unitPrice !== undefined || edit.quantity !== undefined) {
        const qty = edit.quantity ?? Number((line.SalesItemLineDetail as Row | undefined)?.Qty ?? 1);
        const amount = edit.amount ?? (edit.unitPrice !== undefined ? round2(qty * edit.unitPrice) : Number(line.Amount));
        setAmount(line, amount, edit.quantity, edit.unitPrice);
      }
    }

    const percentDiscount = after.some((l) => s(l.DetailType) === 'DiscountLineDetail' && (l.DiscountLineDetail as Row | undefined)?.PercentBased === true);
    if (percentDiscount && after.some((l, i) => Number(l.Amount) !== Number(before[i].Amount) && s(l.DetailType) !== 'DiscountLineDetail')) {
      plan.blocker('La factura tiene un descuento en porcentaje y cambiar importes no lo recalcula; edita esta factura directamente en QuickBooks.');
    }

    const sum = (rows: Row[]) => round2(rows.filter((l) => s(l.DetailType) !== 'DiscountLineDetail').reduce((t, l) => t + Number(l.Amount ?? 0), 0));
    const tax = Number((inv.TxnTaxDetail as Row | undefined)?.TotalTax ?? 0);
    const paid = round2(Number(inv.TotalAmt ?? 0) - Number(inv.Balance ?? 0));
    const newLinesTotal = sum(after);
    if (paid > 0) {
      plan.warn(`This invoice already has ${paid} applied in payments.`);
      if (newLinesTotal + tax < paid - 0.005) plan.blocker(`The new total (${round2(newLinesTotal + tax)}) would be below what was already paid (${paid}).`);
    }
    const dateChanged = input.txnDate && input.txnDate !== inv.TxnDate;
    if (input.txnDate && !DATE.test(input.txnDate)) plan.blocker('txnDate must be YYYY-MM-DD.');
    await this.lookup.checkPeriod(realmId, plan, s(inv.TxnDate));
    if (dateChanged && DATE.test(input.txnDate as string)) await this.lookup.checkPeriod(realmId, plan, input.txnDate as string);

    const diff = after
      .map((a, i) => ({ lineId: s(a.Id), lineNum: a.LineNum ?? null, item: ((a.SalesItemLineDetail as Row | undefined)?.ItemRef as Row | undefined)?.name ?? null, descriptionBefore: before[i].Description ?? null, descriptionAfter: a.Description ?? null, amountBefore: Number(before[i].Amount), amountAfter: Number(a.Amount) }))
      .filter((d) => d.amountBefore !== d.amountAfter || d.descriptionBefore !== d.descriptionAfter);
    const headerDiff: Record<string, unknown> = {};
    if (dateChanged) headerDiff.txnDate = { before: inv.TxnDate, after: input.txnDate };
    if (input.dueDate && input.dueDate !== inv.DueDate) headerDiff.dueDate = { before: inv.DueDate ?? null, after: input.dueDate };
    if (input.customerMemo !== undefined) headerDiff.customerMemo = { before: (inv.CustomerMemo as Row | undefined)?.value ?? null, after: input.customerMemo };
    if (input.privateNote !== undefined) headerDiff.privateNote = { before: inv.PrivateNote ?? null, after: input.privateNote };
    if (diff.length === 0 && Object.keys(headerDiff).length === 0) plan.blocker('Nothing would change.');
    plan.warn('Tax is recalculated by QuickBooks if the invoice has automatic sales tax; the final total can differ from linesTotal.');

    const payload = {
      Id: s(inv.Id),
      SyncToken: syncToken,
      sparse: true,
      Line: after,
      ...(dateChanged && { TxnDate: input.txnDate }),
      ...(input.dueDate && { DueDate: input.dueDate }),
      ...(input.customerMemo !== undefined && { CustomerMemo: { value: input.customerMemo.slice(0, 1000) } }),
      ...(input.privateNote !== undefined && { PrivateNote: input.privateNote.slice(0, 4000) }),
    };
    const preview = { entity: 'Invoice', invoiceId: s(inv.Id), docNumber: inv.DocNumber ?? null, customer: (inv.CustomerRef as Row | undefined)?.name ?? null, syncToken, linesTotalBefore: sum(before), linesTotalAfter: newLinesTotal, tax, lineChanges: diff, headerChanges: headerDiff };
    const result = toResult('edit_invoice', plan, preview, payload, `Pass expectedSyncToken="${syncToken}" together with confirm=true.`);
    if (!input.confirm || !result.ready) return result;
    try {
      const updated = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, 'Invoice', payload), 'Invoice');
      logWrite('qbo_edit_invoice', 'Invoice', s(inv.Id), 'executed');
      return { ...result, executed: true, created: [{ type: 'Invoice', id: s(inv.Id), docNumber: inv.DocNumber ? s(inv.DocNumber) : null, syncToken: s(updated.SyncToken), total: Number(updated.TotalAmt ?? 0) }] };
    } catch (error) {
      logWrite('qbo_edit_invoice', 'Invoice', s(inv.Id), 'failed');
      throw new Error(describeQboError(error));
    }
  }
}
