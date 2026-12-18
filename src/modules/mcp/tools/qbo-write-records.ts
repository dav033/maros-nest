import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { McpToolDeps } from './shared';
import { realmIdParam, resolveRealmId } from './qbo-tool-utils';
import { registerMcpTool } from './tool-registration';
import { allowDuplicate, confirm, expectedSyncToken, isoDate, money, projectArg, qboId } from './qbo-write-zod';

type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

const createInvoiceShape = {
  customerId: qboId.optional(),
  customerName: z.string().trim().optional(),
  project: projectArg.describe('Proyecto al que se factura (job). Si se pasa, no hace falta cliente. Id, número completo o código corto.'),
  lines: z
    .array(
      z.object({
        description: z.string().max(1000).optional(),
        amount: money.optional().describe('Importe de la línea; o usa quantity x unitPrice'),
        quantity: z.number().positive().optional(),
        unitPrice: z.number().positive().optional(),
        itemId: qboId.optional().describe('Producto/servicio de QuickBooks'),
        itemName: z.string().optional(),
      }),
    )
    .min(1)
    .max(50),
  txnDate: isoDate,
  dueDate: isoDate.optional(),
  docNumber: z.string().max(21).optional().describe('Número de invoice; si se omite QuickBooks asigna el siguiente'),
  customerMemo: z.string().max(1000).optional().describe('Mensaje visible para el cliente'),
  privateNote: z.string().max(1000).optional(),
  allowDuplicate,
  confirm,
  realmId: realmIdParam,
};

const editInvoiceShape = {
  invoiceId: qboId,
  scalePercent: z.number().positive().max(1000).optional().describe('Multiplica el importe de las líneas de venta por este porcentaje (65 = 65 %)'),
  scaleLineNumbers: z.array(z.number().int().positive()).optional().describe('LineNum de las líneas a escalar; todas si se omite'),
  lines: z
    .array(z.object({ lineId: z.string().regex(/^\d+$/), description: z.string().max(1000).optional(), amount: money.optional(), quantity: z.number().positive().optional(), unitPrice: z.number().positive().optional() }))
    .max(50)
    .optional()
    .describe('Cambios línea por línea (lineId como aparece en la invoice)'),
  txnDate: isoDate.optional(),
  dueDate: isoDate.optional(),
  customerMemo: z.string().max(1000).optional(),
  privateNote: z.string().max(1000).optional(),
  expectedSyncToken,
  confirm,
  realmId: realmIdParam,
};

const reclassifyShape = {
  entityType: z.enum(['Bill', 'Purchase', 'VendorCredit', 'Deposit']),
  entityId: qboId,
  accountId: qboId.optional().describe('Nueva cuenta/categoría'),
  accountName: z.string().optional(),
  project: projectArg.describe('Nuevo proyecto de las líneas (no aplica a Deposit)'),
  lineIds: z.array(z.string().regex(/^\d+$/)).optional().describe('Líneas a cambiar; todas las de cuenta si se omite'),
  expectedSyncToken,
  confirm,
  realmId: realmIdParam,
};

const bankShape = {
  kind: z.enum(['expense', 'deposit', 'transfer']).describe('expense = salida de dinero (Purchase), deposit = entrada (Deposit), transfer = entre cuentas'),
  accountId: qboId.optional().describe('Cuenta bancaria/tarjeta donde ocurrió el movimiento (qbo_list_bank_accounts)'),
  accountName: z.string().optional(),
  date: isoDate,
  amount: money.describe('Siempre positivo; el sentido lo da kind (y transferDirection)'),
  description: z.string().max(500).optional(),
  reference: z.string().max(21).optional().describe('Número de cheque o referencia'),
  vendorId: qboId.optional().describe('expense: proveedor/beneficiario'),
  vendorName: z.string().optional(),
  customerId: qboId.optional().describe('deposit: quién pagó'),
  customerName: z.string().optional(),
  categoryAccountId: qboId.optional().describe('expense: categoría de gasto; deposit: cuenta de origen del ingreso'),
  categoryAccountName: z.string().optional(),
  project: projectArg,
  otherAccountId: qboId.optional().describe('transfer: la otra cuenta'),
  otherAccountName: z.string().optional(),
  transferDirection: z.enum(['out', 'in']).optional().describe('transfer: out = sale de accountId hacia la otra cuenta; in = entra a accountId'),
  allowDuplicate,
  confirm,
  realmId: realmIdParam,
};

export function registerQboWriteRecordTools(server: McpServer, deps: McpToolDeps) {
  const ops = deps.qboWriteOps;

  registerMcpTool(
    server,
    'qbo_create_invoice',
    'CREA una invoice a un cliente o proyecto en QuickBooks. SIEMPRE requiere confirm: true; sin confirm muestra a quién se factura, fechas, número, líneas (producto/servicio, cantidad, importe) y total. El producto/servicio se PROPONE con el más usado en las últimas invoices de ese cliente (en `proposed`; se pasa explícito con itemId para confirmar); cliente, proyecto o producto sin resolver = bloqueo con candidatos. Bloquea duplicados (mismo cliente + número, o mismo cliente/importe ±3 días) salvo allowDuplicate. Para crear primero al cliente usa qbo_create_customer.',
    createInvoiceShape,
    async ({ realmId, ...input }: Args<typeof createInvoiceShape>) =>
      ops.invoices.createInvoice(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_edit_invoice',
    'EDITA una invoice existente (actualización parcial con SyncToken): escalar líneas a un porcentaje (p. ej. 65 %), cambiar importe/descripción de líneas, fechas o memos. Primero llámala SIN confirm: devuelve el antes/después por línea, el total y el `syncToken`. Para ejecutar llámala con confirm: true y expectedSyncToken igual al de la vista previa; si la invoice cambió entre tanto se rechaza (hay que recargar y previsualizar de nuevo). Bloquea que el total quede por debajo de lo ya cobrado y periodos cerrados. No borra ni anula.',
    editInvoiceShape,
    async ({ realmId, ...input }: Args<typeof editInvoiceShape>) =>
      ops.invoices.editInvoice(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_reclassify_transaction',
    'CAMBIA la cuenta/categoría y/o el proyecto de las líneas de una transacción existente (Bill, Purchase, VendorCredit, Deposit) con actualización parcial y SyncToken. Primero SIN confirm: muestra por línea cuenta y proyecto antes/después y el `syncToken`. Para ejecutar: confirm: true + expectedSyncToken de la vista previa; si cambió entre tanto se rechaza. No toca importes, proveedor ni fechas; no borra ni anula; bloquea periodos cerrados (si QuickBooks lo rechaza, se muestra el motivo).',
    reclassifyShape,
    async ({ realmId, ...input }: Args<typeof reclassifyShape>) =>
      ops.reclassify.reclassify(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );

  registerMcpTool(
    server,
    'qbo_record_bank_movement',
    'REGISTRA en QuickBooks un movimiento bancario sin emparejar (el que devuelve qbo_find_unrecorded_bank_movements) como gasto (Purchase, salida), depósito (Deposit, entrada) o transferencia entre cuentas. SIEMPRE requiere confirm: true; sin confirm muestra cuenta, fecha, importe, beneficiario, categoría y proyecto. En gastos la categoría se PROPONE con la más usada por ese proveedor (en `proposed`; se pasa explícita en categoryAccountId para confirmar); en depósitos la cuenta de origen nunca se adivina. Bloquea duplicados (mismo importe en esa cuenta ±3 días). Si el depósito paga una invoice, usa qbo_receive_customer_payment. Si el movimiento sigue en Banking > For Review, acéptalo allí en vez de duplicarlo.',
    bankShape,
    async ({ realmId, ...input }: Args<typeof bankShape>) =>
      ops.bank.record(await resolveRealmId(deps, realmId), { ...input, confirm: input.confirm === true }),
  );
}
