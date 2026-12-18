import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InvoiceScan } from '../../entities/invoice-scan.entity';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { QuickbooksWriteService } from './quickbooks-write.service';
import { Plan, WriteResult, describeQboError, enforceExplicit, logWrite, qboRef, round2, toResult } from './qbo-write-common';

export const EXPENSE_ACCOUNT_TYPES = ['Expense', 'Cost of Goods Sold', 'Other Expense', 'Other Current Asset', 'Fixed Asset'];

export interface BillLineInput {
  amount: number;
  description?: string;
  accountId?: string;
  accountName?: string;
  /** Project (QuickBooks job): id, full number or short code like "064P". */
  project?: string;
}

export interface CreateBillInput {
  invoiceScanId?: string;
  vendorId?: string;
  vendorName?: string;
  txnDate?: string;
  dueDate?: string;
  docNumber?: string;
  privateNote?: string;
  lines?: BillLineInput[];
  /** Defaults applied to lines without their own account / project. */
  accountId?: string;
  accountName?: string;
  project?: string;
  attachScan: boolean;
  allowDuplicate: boolean;
  confirm: boolean;
}

/** Creates a Bill (optionally from an invoice scan, with its document attached). */
@Injectable()
export class QboWriteBillService {
  constructor(
    private readonly api: QuickbooksApiService,
    private readonly lookup: QboWriteLookupService,
    private readonly basic: QuickbooksWriteService,
    @InjectRepository(InvoiceScan) private readonly scans: Repository<InvoiceScan>,
  ) {}

  async createBill(realmId: string, input: CreateBillInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    const scan = input.invoiceScanId ? await this.scans.findOneBy({ id: input.invoiceScanId }) : null;
    if (input.invoiceScanId && !scan) throw new NotFoundException(`No existe el document scan ${input.invoiceScanId}.`);
    const data = scan?.extractedData ?? null;
    if (scan) {
      if (scan.enteredAt) plan.blocker('The scan is already marked as entered in QuickBooks.');
      if (!data) plan.blocker('The scan has no extracted data yet.');
      else if (data.direction === 'outgoing') plan.blocker('The scan is an outgoing invoice (money owed TO Maros); a Bill is money Maros owes.');
    }

    // Vendor: explicit arguments first, then what the scan matched. Never invented.
    const scanVendorId = data?.counterpartyType === 'Vendor' ? (data.counterpartyId ?? undefined) : undefined;
    const vendor = await this.lookup.resolveVendor(realmId, plan, {
      id: input.vendorId ?? (input.vendorName ? undefined : scanVendorId),
      name: input.vendorName ?? (scanVendorId ? undefined : (data?.counterpartyName ?? undefined)),
    });

    const txnDate = input.txnDate ?? data?.issueDate ?? undefined;
    const dueDate = input.dueDate ?? data?.dueDate ?? undefined;
    const docNumber = (input.docNumber ?? data?.invoiceNumber ?? undefined)?.slice(0, 21);
    if (!txnDate || !/^\d{4}-\d{2}-\d{2}$/.test(txnDate)) plan.blocker('txnDate (YYYY-MM-DD) is required.');

    let lines = input.lines;
    if (!lines?.length && data) {
      const items = (data.lineItems ?? []).filter((l) => typeof l.amount === 'number' && (l.amount as number) > 0);
      const sum = round2(items.reduce((t, l) => t + (l.amount as number), 0));
      lines =
        items.length > 1 && data.total && Math.abs(sum - data.total) < 0.015
          ? items.map((l) => ({ amount: l.amount as number, description: l.description }))
          : data.total && data.total > 0
            ? [{ amount: data.total, description: [`Invoice ${data.invoiceNumber ?? ''}`.trim(), data.counterpartyName].filter(Boolean).join(' - ') }]
            : [];
    }
    if (!lines?.length) plan.blocker('No lines: pass lines [{amount, description, accountId, project}] or a scan with a total.');
    if (lines?.some((l) => !(l.amount > 0))) plan.blocker('Every line amount must be positive.');
    if (data?.total && lines?.length && Math.abs(round2(lines.reduce((t, l) => t + l.amount, 0)) - data.total) > 0.015) {
      plan.warn(`Line total ${round2(lines.reduce((t, l) => t + l.amount, 0))} differs from the scan total ${data.total}.`);
    }

    // Account: explicit > proposed from this vendor's history. Project: explicit > the scan's project (proposed).
    let proposal: Awaited<ReturnType<QboWriteLookupService['proposeExpenseAccount']>> = null;
    const needsProposal = (lines ?? []).some((l) => !l.accountId && !l.accountName) && !input.accountId && !input.accountName;
    if (needsProposal && vendor) proposal = await this.lookup.proposeExpenseAccount(realmId, vendor.id);
    const scanProject = !input.project && (lines ?? []).some((l) => !l.project) ? (scan?.projectNumber ?? undefined) : undefined;
    const projectCache = new Map<string, Awaited<ReturnType<QboWriteLookupService['resolveProject']>>>();
    const projectFor = async (query: string | undefined) => {
      if (!query) return null;
      if (!projectCache.has(query)) projectCache.set(query, await this.lookup.resolveProject(realmId, plan, query));
      return projectCache.get(query) ?? null;
    };
    if (scanProject) {
      const p = await projectFor(scanProject);
      if (p) plan.propose({ arg: 'project', value: p.id, label: 'Project', reason: `taken from the scan's project number ${scanProject} (${p.name})` });
    }
    if (proposal) {
      plan.propose({
        arg: 'accountId',
        value: proposal.id,
        label: 'Expense account',
        reason: `${proposal.name} is the account most used for this vendor (${proposal.uses} lines in its last ${proposal.sample} bills/purchases)`,
      });
    }

    const qboLines: Array<Record<string, unknown>> = [];
    const previewLines: Array<Record<string, unknown>> = [];
    for (const [i, line] of (lines ?? []).entries()) {
      const acc = await this.lookup.resolveAccount(
        realmId,
        plan,
        { id: line.accountId ?? input.accountId ?? proposal?.id, name: line.accountName ?? input.accountName },
        `Expense account (line ${i + 1})`,
        EXPENSE_ACCOUNT_TYPES,
      );
      const projectQuery = line.project ?? input.project ?? scanProject;
      const project = await projectFor(projectQuery);
      if (acc) {
        qboLines.push({
          DetailType: 'AccountBasedExpenseLineDetail',
          Amount: round2(line.amount),
          ...(line.description && { Description: line.description.slice(0, 4000) }),
          AccountBasedExpenseLineDetail: {
            AccountRef: qboRef(acc.id, acc.name),
            ...(project && { CustomerRef: qboRef(project.id, project.name) }),
          },
        });
      }
      previewLines.push({ amount: round2(line.amount), description: line.description ?? null, account: acc?.name ?? null, project: project?.name ?? null });
    }

    if (vendor && txnDate && /^\d{4}-\d{2}-\d{2}$/.test(txnDate) && lines?.length) {
      const total = round2(lines.reduce((t, l) => t + l.amount, 0));
      const dupes = await this.lookup.findDuplicates(realmId, { plan, entity: 'Bill', partyField: 'VendorRef', partyId: vendor.id, docNumber, amount: total, date: txnDate });
      if (dupes.length > 0) {
        const msg = `Possible duplicate: Bill ${dupes.map((d) => `#${d.id}${d.docNumber ? ` (${d.docNumber})` : ''} ${d.date ?? ''} ${d.total ?? ''}`).join('; ')} for this vendor.`;
        if (input.allowDuplicate) plan.warn(`${msg} Created anyway because allowDuplicate=true.`);
        else plan.blocker(`${msg} Pass allowDuplicate=true only if it really is a different bill.`, { key: 'duplicates', items: dupes });
      }
      await this.lookup.checkPeriod(realmId, plan, txnDate);
    }
    if (scan && input.attachScan && !scan.fileKey) plan.warn('The scan has no stored document, so nothing will be attached.');

    const total = round2((lines ?? []).reduce((t, l) => t + (l.amount || 0), 0));
    const payload = {
      VendorRef: vendor ? qboRef(vendor.id, vendor.name) : undefined,
      TxnDate: txnDate,
      ...(dueDate && { DueDate: dueDate }),
      ...(docNumber && { DocNumber: docNumber }),
      PrivateNote: [input.privateNote, scan ? `Maros invoice scan ${scan.id}` : null].filter(Boolean).join(' | ').slice(0, 4000) || undefined,
      Line: qboLines,
    };
    const preview = {
      entity: 'Bill',
      vendor: vendor?.name ?? null,
      txnDate: txnDate ?? null,
      dueDate: dueDate ?? null,
      docNumber: docNumber ?? null,
      total,
      lines: previewLines,
      attachment: scan?.fileKey && input.attachScan ? scan.fileName : null,
      scanId: scan?.id ?? null,
    };
    enforceExplicit(plan, input.confirm);
    const result = toResult('create_bill', plan, preview, payload);
    if (!input.confirm || !result.ready) return result;

    try {
      const response = await this.api.mutateEntity(realmId, 'Bill', payload);
      const bill = this.api.unwrapQboEntity(response, 'Bill');
      const id = String(bill.Id ?? '');
      logWrite('qbo_create_bill', 'Bill', id, 'executed');
      const notes: string[] = [];
      if (scan && input.attachScan && scan.fileKey && id) {
        try {
          await this.basic.attachScanFile(realmId, { invoiceScanId: scan.id, entityType: 'Bill', entityId: id, confirm: true });
        } catch (error) {
          notes.push(`The bill was created but the document could not be attached: ${describeQboError(error)}. Use qbo_attach_invoice_scan_file with Bill ${id}.`);
        }
      }
      if (scan) await this.scans.update({ id: scan.id }, { enteredAt: new Date() });
      return {
        ...result,
        executed: true,
        warnings: [...result.warnings, ...notes],
        created: [{ type: 'Bill', id, docNumber: (bill.DocNumber as string) ?? null, syncToken: (bill.SyncToken as string) ?? null, total: typeof bill.TotalAmt === 'number' ? bill.TotalAmt : total }],
        note: 'If the bank feed also shows this payment, it is a separate step: pay the bill with qbo_pay_bills.',
      };
    } catch (error) {
      logWrite('qbo_create_bill', 'Bill', null, 'failed');
      throw new Error(describeQboError(error));
    }
  }
}
