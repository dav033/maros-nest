import { z } from 'zod';

export const qboId = z.string().regex(/^\d{1,20}$/, 'El id de QuickBooks debe ser numérico');
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa YYYY-MM-DD');
export const money = z.number().positive().max(100_000_000);

export const confirm = z
  .boolean()
  .default(false)
  .describe('false (por defecto) solo muestra la vista previa; true lo ejecuta de verdad. Úsalo solo después de que Luis haya visto y aprobado la vista previa.');
export const allowDuplicate = z
  .boolean()
  .default(false)
  .describe('Solo true si Luis confirma que NO es un duplicado de lo que la vista previa detectó.');
export const projectArg = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe('Proyecto (job de QuickBooks): id, número completo o código corto como "064P". Si es ambiguo la vista previa lista candidatos.');
export const expectedSyncToken = z
  .string()
  .regex(/^\d{1,10}$/)
  .optional()
  .describe('SyncToken que devolvió la vista previa. Obligatorio con confirm: true; si la transacción cambió en QuickBooks se rechaza.');

export const payMethod = z.enum(['check', 'ach', 'zelle', 'cash', 'credit_card', 'other']);
