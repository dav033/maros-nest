import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { McpToolDeps } from './shared';
import { realmIdParam, resolveRealmId } from './qbo-tool-utils';
import { registerMcpTool } from './tool-registration';
import { allowDuplicate, confirm, isoDate, money, payMethod, projectArg, qboId } from './qbo-write-zod';

type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

const billLine = z.object({
  amount: money,
  description: z.string().max(1000).optional(),
  accountId: qboId.optional().describe('Id de la cuenta de gasto de esta línea'),
  accountName: z.string().optional().describe('Nombre de la cuenta si no tienes el id'),
  project: projectArg,
});

const createBillShape = {
  invoiceScanId: z.string().uuid().optional().describe('ID del document scan (factura recibida por correo/PDF) del que sale el Bill'),
  vendorId: qboId.optional(),
  vendorName: z.string().trim().optional().describe('Nombre del proveedor; si no se pasa se usa el del scan'),
  txnDate: isoDate.optional().describe('Fecha de la factura; por defecto la del scan'),
  dueDate: isoDate.optional(),
  docNumber: z.string().max(21).optional().describe('Número de factura del proveedor'),
  privateNote: z.string().max(1000).optional(),
  lines: z.array(billLine).max(50).optional().describe('Líneas; si se omiten y hay scan, se usa el total/líneas del scan'),
  accountId: qboId.optional().describe('Cuenta de gasto por defecto para las líneas sin cuenta propia'),
  accountName: z.string().optional(),
  project: projectArg,
  attachScan: z.boolean().default(true).describe('Adjuntar el documento original del scan al Bill (por defecto sí)'),
  allowDuplicate,
  confirm,
  realmId: realmIdParam,
};

const payBillsShape = {
  bills: z.array(z.object({ billId: qboId, amount: money.optional().describe('Importe a pagar; por defecto el saldo abierto completo') })).min(1).max(25),
  bankAccountId: qboId.optional().describe('Cuenta desde la que se paga (banco, o tarjeta si method=credit_card)'),
  bankAccountName: z.string().optional(),
  method: payMethod.describe('check, ach, zelle, cash, credit_card u other. Se anota en el memo; QuickBooks solo distingue cheque/tarjeta.'),
  paymentDate: isoDate.describe('Fecha real del pago (puede ser pasada si ya se pagó fuera de QuickBooks)'),
  reference: z.string().max(21).optional().describe('Número de cheque o confirmación de ACH/Zelle'),
  memo: z.string().max(500).optional(),
  allowDuplicate,
  confirm,
  realmId: realmIdParam,
};

const receiveShape = {
  invoices: z.array(z.object({ invoiceId: qboId, amount: money.optional().describe('Importe aplicado; por defecto el saldo completo') })).min(1).max(25),
  depositAccountId: qboId.optional().describe('Cuenta donde entró el dinero; si se omite queda en Undeposited Funds'),
  depositAccountName: z.string().optional(),
  method: payMethod,
  paymentDate: isoDate,
  reference: z.string().max(21).optional().describe('Número de cheque o confirmación'),
  memo: z.string().max(500).optional(),
  allowDuplicate,
  confirm,
  realmId: realmIdParam,
};

const partyShape = {
  displayName: z.string().trim().min(2).max(100).describe('Nombre tal como debe aparecer en QuickBooks'),
  companyName: z.string().max(100).optional(),
  givenName: z.string().max(25).optional(),
  familyName: z.string().max(25).optional(),
  email: z.string().email().optional(),
  phone: z.string().max(30).optional(),
  notes: z.string().max(1000).optional(),
  allowDuplicate,
  confirm,
  realmId: realmIdParam,
};

export function registerQboWriteBillingTools(server: McpServer, deps: McpToolDeps) {
  const ops = deps.qboWriteOps;

  registerMcpTool(
    server,
    'qbo_create_bill',
    'CREA un Bill (factura de proveedor por pagar) en QuickBooks, normalmente desde un invoice scan (PDF/foto de la factura recibida) con su documento adjunto y proyecto. SIEMPRE requiere confirm: true; sin confirm solo devuelve la vista previa (proveedor, fechas, número, líneas con cuenta y proyecto, total, adjunto) y los bloqueos. La cuenta de gasto se PROPONE con la más usada por ese proveedor y el proyecto con el del scan, marcados en `proposed`: Luis los confirma y se pasan explícitos (accountId, project) para confirmar. Proveedor o cuenta sin resolver = bloqueo con candidatos; nunca se inventan. Bloquea duplicados (mismo proveedor + número, o mismo proveedor/importe ±3 días) salvo allowDuplicate: true. Para pagarlo después usa qbo_pay_bills.',
    createBillShape,
    async ({ realmId, ...input }: Args<typeof createBillShape>) =>
      ops.bills.createBill(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_pay_bills',
    'PAGA uno o varios Bills (BillPayment) desde una cuenta bancaria o tarjeta, con método cheque/ACH/Zelle, o REGISTRA un pago ya hecho fuera de QuickBooks (pon la fecha real). SIEMPRE requiere confirm: true; sin confirm devuelve la vista previa: por proveedor, qué bills se pagan, saldo abierto, importe, cuenta, fecha y referencia. Agrupa un pago por proveedor. Bloquea bills ya pagados, importes mayores al saldo, cuenta sin elegir y posibles duplicados (mismo proveedor/importe ±3 días) salvo allowDuplicate. No mueve dinero real: si el movimiento está en Banking > For Review, acéptalo allí en lugar de duplicarlo.',
    payBillsShape,
    async ({ realmId, ...input }: Args<typeof payBillsShape>) =>
      ops.payments.payBills(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_receive_customer_payment',
    'REGISTRA un pago recibido de un cliente (cheque/ACH/Zelle/efectivo) aplicado a una o varias invoices (cobro de cartera). SIEMPRE requiere confirm: true; sin confirm muestra cliente, importe, método, cuenta de depósito y el saldo antes/después de cada invoice. Todas las invoices deben ser del mismo cliente/proyecto. Bloquea invoices sin saldo, importes mayores al saldo y duplicados (mismo cliente/importe ±3 días) salvo allowDuplicate.',
    receiveShape,
    async ({ realmId, ...input }: Args<typeof receiveShape>) =>
      ops.payments.receivePayment(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_create_vendor',
    'CREA un proveedor/contratista en QuickBooks. SIEMPRE requiere confirm: true; sin confirm muestra lo que se crearía y bloquea si ya existe un proveedor/cliente con ese nombre exacto o uno parecido (se muestran como candidatos; allowDuplicate solo para parecidos). Úsalo solo cuando qbo_create_bill / qbo_pay_bills no encuentran al proveedor.',
    { ...partyShape, vendor1099: z.boolean().optional().describe('Marcar como contratista 1099') },
    async ({ realmId, ...input }: Args<typeof partyShape> & { vendor1099?: boolean }) =>
      ops.parties.createVendor(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_create_customer',
    'CREA un cliente en QuickBooks. SIEMPRE requiere confirm: true; sin confirm muestra lo que se crearía y bloquea si ya existe un cliente/proveedor con ese nombre exacto o uno parecido. Después puedes facturarle con qbo_create_invoice.',
    partyShape,
    async ({ realmId, ...input }: Args<typeof partyShape>) =>
      ops.parties.createCustomer(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_find_projects',
    'SOLO LECTURA. Busca proyectos (jobs de QuickBooks) por número completo, por código corto ("064P" encuentra "064P-0626" aunque el CRM diga "064P-0726") o por parte del nombre. Devuelve el proyecto resuelto si es único y, si es ambiguo, la lista de candidatos con su id. Úsala antes de crear/editar transacciones de un proyecto.',
    { query: z.string().trim().min(1).describe('Código corto, número completo o parte del nombre'), realmId: realmIdParam },
    async ({ query, realmId }: { query: string; realmId?: string }) => {
      const found = await ops.lookup.findProjects(await resolveRealmId(deps, realmId), query);
      return {
        query,
        resolved: found.match ?? null,
        matchedBy: found.match ? found.mode : null,
        ambiguous: !found.match && found.candidates.length > 1,
        candidates: found.candidates.slice(0, 25),
      };
    },
  );
}
