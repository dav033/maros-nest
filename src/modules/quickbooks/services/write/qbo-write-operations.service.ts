import { Injectable } from '@nestjs/common';
import { QboWriteBankService } from './qbo-write-bank.service';
import { QboWriteBillService } from './qbo-write-bill.service';
import { QboWriteInvoiceService } from './qbo-write-invoice.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { QboWritePartiesService } from './qbo-write-parties.service';
import { QboWritePaymentsService } from './qbo-write-payments.service';
import { QboWriteReclassifyService } from './qbo-write-reclassify.service';

/** One handle for the QuickBooks write operations used by the MCP tools. */
@Injectable()
export class QboWriteOperations {
  constructor(
    readonly bills: QboWriteBillService,
    readonly payments: QboWritePaymentsService,
    readonly parties: QboWritePartiesService,
    readonly invoices: QboWriteInvoiceService,
    readonly reclassify: QboWriteReclassifyService,
    readonly bank: QboWriteBankService,
    readonly lookup: QboWriteLookupService,
  ) {}
}
