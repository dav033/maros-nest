import { z } from 'zod';

/**
 * Bounded results for the QuickBooks job-costing / vendor-transaction tools. They
 * used to return every transaction of a project or vendor (hundreds of KB, past the
 * client's token limit). Now the `transactions` array is paged (`limit` / `offset`),
 * every other long list is capped at `limit`, and the whole payload is shrunk until it
 * fits MAX_BYTES. Totals in `summary` are always computed over the FULL set; the
 * response says it was truncated and how to get the next page.
 */

export const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 5;
export const MAX_BYTES = 60_000;

export const boundParams = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(DEFAULT_LIMIT)
    .describe(
      `Máximo de transacciones por respuesta (por defecto ${DEFAULT_LIMIT}). Los totales del resumen siempre cubren TODAS; si hay más, usa offset o acota con startDate/endDate.`,
    ),
  offset: z.number().int().min(0).default(0).describe('Cuántas transacciones saltar (paginación).'),
};

type Bounds = { limit?: number; offset?: number };
type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function shrink(value: unknown, limit: number, all: Set<unknown>, keep: Set<unknown>, cut: { n: number }, depth: number): unknown {
  if (Array.isArray(value)) {
    let items: unknown[] = value;
    // Per-status / per-vendor groups reference the very same transaction objects.
    if (items.length > 0 && all.has(items[0])) items = items.filter((item) => keep.has(item));
    if (items.length > limit) items = items.slice(0, limit);
    if (items.length < value.length) cut.n += 1;
    return depth > 5 ? items : items.map((item) => shrink(item, limit, all, keep, cut, depth + 1));
  }
  if (isRec(value) && depth <= 5) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, shrink(child, limit, all, keep, cut, depth + 1)]),
    );
  }
  return value;
}

function boundTarget(target: Rec, offset: number, limit: number) {
  const txns = Array.isArray(target.transactions) ? (target.transactions as unknown[]) : [];
  const kept = txns.slice(offset, offset + limit);
  const cut = { n: 0 };
  const all = new Set(txns);
  const keep = new Set(kept);
  const out = Object.fromEntries(
    Object.entries(target).map(([key, child]) => [
      key,
      key === 'transactions' ? kept : shrink(child, limit, all, keep, cut, 0),
    ]),
  );
  return { out, total: txns.length, returned: kept.length, cutOther: cut.n > 0 };
}

export function boundResult<T>(result: T, bounds: Bounds): T {
  if (!isRec(result)) return result;
  const wrapped = isRec(result.details) && isRec(result.summary);
  const target = wrapped ? (result.details as Rec) : result;
  const offset = bounds.offset ?? 0;
  let limit = bounds.limit ?? DEFAULT_LIMIT;

  let bounded = boundTarget(target, offset, limit);
  while (JSON.stringify(bounded.out).length > MAX_BYTES && limit > MIN_LIMIT) {
    limit = Math.max(MIN_LIMIT, Math.floor(limit / 2));
    bounded = boundTarget(target, offset, limit);
  }

  const hasMore = offset + bounded.returned < bounded.total;
  const truncated = hasMore || bounded.cutOther;
  const pagination = {
    total: bounded.total,
    offset,
    limit,
    returned: bounded.returned,
    truncated,
    hasMore,
    nextOffset: hasMore ? offset + bounded.returned : null,
    ...(truncated && {
      hint: 'Resultado acotado. Los totales del resumen incluyen todo. Para ver más usa offset/limit o filtra con startDate/endDate, vendorName o projectNumber.',
    }),
  };

  if (wrapped) {
    return {
      ...result,
      summary: { ...(result.summary as Rec), truncated },
      details: bounded.out,
      coverage: { ...(isRec(result.coverage) ? result.coverage : {}), pagination },
    } as T;
  }
  return { ...bounded.out, pagination } as T;
}
