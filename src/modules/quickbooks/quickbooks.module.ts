import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { CacheModule } from '@nestjs/cache-manager';
import { TypeOrmModule } from '@nestjs/typeorm';
import { QboConnection } from './entities/qbo-connection.entity';
import { Company } from '../../entities/company.entity';
import { Lead } from '../../entities/lead.entity';
import { TokenCryptoService } from './services/core/token-crypto.service';
import { QuickbooksAuthService } from './services/core/quickbooks-auth.service';
import { QuickbooksConnectionStatusService } from './services/core/quickbooks-connection-status.service';
import { QuickbooksApiService } from './services/core/quickbooks-api.service';
import { QuickbooksFinancialsService } from './services/financials/quickbooks-financials.service';
import { QuickbooksFinancialsContextService } from './services/financials/quickbooks-financials-context.service';
import { QuickbooksFinancialsAttachmentsService } from './services/financials/quickbooks-financials-attachments.service';
import { QuickbooksFinancialsProjectsService } from './services/financials/quickbooks-financials-projects.service';
import { QuickbooksFinancialsProfitLossService } from './services/financials/quickbooks-financials-profit-loss.service';
import { QuickbooksFinancialsProfileService } from './services/financials/quickbooks-financials-profile.service';
import { QuickbooksEstimateWriteService } from './services/financials/quickbooks-estimate-write.service';
import { QuickbooksPaymentScheduleService } from './services/financials/quickbooks-payment-schedule.service';
import { QuickbooksReportsService } from './services/reports/quickbooks-reports.service';
import { QuickbooksReportsContextService } from './services/reports/quickbooks-reports.context.service';
import { QuickbooksReportsOperationalService } from './services/reports/quickbooks-reports-operational.service';
import { QuickbooksReportsFinancialService } from './services/reports/quickbooks-reports-financial.service';
import { QuickbooksReportsBundleService } from './services/reports/quickbooks-reports-bundle.service';
import { QuickbooksTokenRefreshCron } from './cron/quickbooks-token-refresh.cron';
import { QuickbooksNormalizerService } from './services/core/quickbooks-normalizer.service';
import { QuickbooksJobCostingService } from './services/job-costing/quickbooks-job-costing.service';
import { QuickbooksJobCostingProjectProfileService } from './services/job-costing/quickbooks-job-costing-profile.service';
import { QuickbooksAttachmentsService } from './services/attachments/quickbooks-attachments.service';
import { QuickbooksVendorMatchingService } from './services/vendor/quickbooks-vendor-matching.service';
import { ProjectQboEnrichmentService } from './services/crm-bridge/project-qbo-enrichment.service';
import { QuickbooksController } from './quickbooks.controller';
import { InvoiceScan } from './entities/invoice-scan.entity';
import { InvoiceScansController } from './invoice-scans.controller';
import { InvoiceScansService } from './services/invoice-scans.service';
import { S3Module } from '../s3/s3.module';
import { MailModule } from '../mail/mail.module';
import { InvoiceCounterpartyWriteService } from './services/invoice-scans/invoice-counterparty-write.service';
import { InvoiceScanNotificationsService } from './services/invoice-scans/invoice-scan-notifications.service';
import { InvoiceSearchService } from './services/invoice-scans/invoice-search.service';
import { InvoiceLocationService } from './services/invoice-scans/invoice-location.service';
import { QuickbooksWriteService } from './services/write/quickbooks-write.service';
import { QboWriteLookupService } from './services/write/qbo-write-lookup.service';
import { QboWriteBillService } from './services/write/qbo-write-bill.service';
import { QboWritePaymentsService } from './services/write/qbo-write-payments.service';
import { QboWritePartiesService } from './services/write/qbo-write-parties.service';
import { QboWriteInvoiceService } from './services/write/qbo-write-invoice.service';
import { QboWriteReclassifyService } from './services/write/qbo-write-reclassify.service';
import { QboWriteBankService } from './services/write/qbo-write-bank.service';
import { QboWriteOperations } from './services/write/qbo-write-operations.service';
import { InvoiceDocumentLocation } from './entities/invoice-document-location.entity';
import { InvoiceDocumentEvent } from './entities/invoice-document-event.entity';
import { InvoiceScanReminderCron } from './cron/invoice-scan-reminder.cron';
import { Project } from '../../entities/project.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([QboConnection, Company, Lead, InvoiceScan, Project, InvoiceDocumentLocation, InvoiceDocumentEvent]),
    S3Module,
    MailModule,
    HttpModule,
    CacheModule.register({
      ttl: 300_000,
      max: 500,
    }),
  ],
  controllers: [QuickbooksController, InvoiceScansController],
  providers: [
    TokenCryptoService,
    QuickbooksAuthService,
    QuickbooksConnectionStatusService,
    QuickbooksApiService,
    QuickbooksFinancialsService,
    QuickbooksFinancialsContextService,
    QuickbooksFinancialsAttachmentsService,
    QuickbooksFinancialsProjectsService,
    QuickbooksFinancialsProfitLossService,
    QuickbooksFinancialsProfileService,
    QuickbooksEstimateWriteService,
    QuickbooksPaymentScheduleService,
    QuickbooksReportsService,
    QuickbooksReportsContextService,
    QuickbooksReportsOperationalService,
    QuickbooksReportsFinancialService,
    QuickbooksReportsBundleService,
    QuickbooksNormalizerService,
    QuickbooksAttachmentsService,
    QuickbooksVendorMatchingService,
    QuickbooksJobCostingProjectProfileService,
    QuickbooksJobCostingService,
    QuickbooksTokenRefreshCron,
    ProjectQboEnrichmentService,
    InvoiceScansService,
    InvoiceCounterpartyWriteService,
    InvoiceScanNotificationsService,
    InvoiceSearchService,
    InvoiceLocationService,
    QuickbooksWriteService,
    QboWriteLookupService,
    QboWriteBillService,
    QboWritePaymentsService,
    QboWritePartiesService,
    QboWriteInvoiceService,
    QboWriteReclassifyService,
    QboWriteBankService,
    QboWriteOperations,
    InvoiceScanReminderCron,
  ],
  exports: [
    TokenCryptoService,
    QuickbooksConnectionStatusService,
    InvoiceScansService,
    InvoiceSearchService,
    InvoiceLocationService,
    QuickbooksWriteService,
    QboWriteOperations,
    QuickbooksAuthService,
    QuickbooksApiService,
    QuickbooksFinancialsService,
    QuickbooksReportsService,
    QuickbooksNormalizerService,
    QuickbooksAttachmentsService,
    QuickbooksVendorMatchingService,
    QuickbooksJobCostingService,
    ProjectQboEnrichmentService,
  ],
})
export class QuickbooksModule {}
