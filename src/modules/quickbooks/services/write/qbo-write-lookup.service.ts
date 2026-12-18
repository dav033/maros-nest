import { Injectable } from '@nestjs/common';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { matchProjectCode } from '../core/qbo-project-code.utils';
import { Plan, addDays, cents, norm } from './qbo-write-common';

export interface Named {
  id: string;
  name: string;
  /** false = inactive in QuickBooks (only set by the resolvers, which must see inactive rows). */
  active?: boolean;
}
export interface AccountRow extends Named {
  type: string;
  subType: string | null;
  active: boolean;
}
type Row = Record<string, unknown>;

const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const MAX_CANDIDATES = 8;

/** Name resolution, category proposals, duplicate search and closing-date check for the write tools. */
@Injectable()
export class QboWriteLookupService {
  constructor(private readonly api: QuickbooksApiService) {}

  /** Reads are cached for minutes; a write decision must see the books as they are now. */
  fresh(): void {
    this.api.clearReadCache();
  }

  private rank(rows: Named[], needle: string): Named[] {
    const tokens = norm(needle).split(' ').filter((t) => t.length > 1);
    return rows
      .map((row) => ({ row, hits: tokens.filter((t) => norm(row.name).includes(t)).length }))
      .filter((r) => r.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, MAX_CANDIDATES)
      .map((r) => r.row);
  }

  /**
   * Picks one row by id or name; anything unresolved becomes a blocker with candidates. Never guesses:
   * only an exact (case/space-insensitive) name on an ACTIVE row resolves silently. A unique partial
   * match is only proposed (pass `idArg` explicitly to confirm); an inactive exact match is a blocker.
   */
  private pick(plan: Plan, rows: Named[], ref: { id?: string; name?: string }, label: string, key: string, idArg = 'id'): Named | null {
    if (ref.id) {
      const hit = rows.find((r) => r.id === ref.id);
      if (hit && hit.active === false) {
        plan.blocker(`${label} id ${ref.id} ("${hit.name}") is inactive in QuickBooks.`);
        return null;
      }
      if (hit) return hit;
      plan.blocker(`${label} id ${ref.id} does not exist in QuickBooks.`);
      return null;
    }
    const needle = norm(ref.name);
    if (!needle) {
      plan.blocker(`${label} is required (pass the id or the name).`);
      return null;
    }
    const active = rows.filter((r) => r.active !== false);
    const exact = active.filter((r) => norm(r.name) === needle);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      plan.blocker(`${label} "${ref.name}" is ambiguous: pick one id from the candidates.`, { key, items: exact.slice(0, MAX_CANDIDATES) });
      return null;
    }
    const inactive = rows.filter((r) => r.active === false && norm(r.name) === needle);
    if (inactive.length > 0) {
      plan.blocker(`${label} "${ref.name}" exists but is inactive in QuickBooks; reactivate it or choose another.`, { key, items: inactive.slice(0, MAX_CANDIDATES) });
      return null;
    }
    const partial = active.filter((r) => norm(r.name).includes(needle));
    if (partial.length === 1) {
      plan.propose({
        arg: idArg,
        value: partial[0].id,
        label,
        reason: `"${ref.name}" is not an exact name; the only partial match is "${partial[0].name}" (id ${partial[0].id})`,
      });
      return partial[0];
    }
    const list = partial.length > 1 ? partial.slice(0, MAX_CANDIDATES) : this.rank(active, needle);
    plan.blocker(
      partial.length > 1
        ? `${label} "${ref.name}" is ambiguous: pick one id from the candidates.`
        : `${label} "${ref.name}" was not found in QuickBooks.${list.length ? ' Similar ones are listed as candidates.' : ''}`,
      { key, items: list },
    );
    return null;
  }

  async vendors(realmId: string): Promise<Named[]> {
    const rows = (await this.api.queryAll(realmId, 'Vendor', { select: 'Id, DisplayName, Active', where: 'Active = true' })) as Row[];
    return rows.map((r) => ({ id: s(r.Id), name: s(r.DisplayName) }));
  }

  async customers(realmId: string): Promise<Array<Named & { job: boolean }>> {
    const rows = (await this.api.queryAll(realmId, 'Customer', {
      select: 'Id, DisplayName, FullyQualifiedName, Job, Active',
      where: 'Active = true',
    })) as Row[];
    return rows.map((r) => ({ id: s(r.Id), name: s(r.FullyQualifiedName || r.DisplayName), job: r.Job === true }));
  }

  async resolveVendor(realmId: string, plan: Plan, ref: { id?: string; name?: string }): Promise<Named | null> {
    const rows = (await this.api.queryAll(realmId, 'Vendor', { select: 'Id, DisplayName, Active', where: 'Active IN (true, false)' })) as Row[];
    const named = rows.map((r) => ({ id: s(r.Id), name: s(r.DisplayName), active: r.Active !== false }));
    return this.pick(plan, named, ref, 'Vendor', 'vendor', 'vendorId');
  }

  async resolveCustomer(realmId: string, plan: Plan, ref: { id?: string; name?: string }): Promise<Named | null> {
    const rows = (await this.api.queryAll(realmId, 'Customer', {
      select: 'Id, DisplayName, FullyQualifiedName, Job, Active',
      where: 'Active IN (true, false)',
    })) as Row[];
    const named = rows.map((r) => ({ id: s(r.Id), name: s(r.FullyQualifiedName || r.DisplayName), active: r.Active !== false }));
    return this.pick(plan, named, ref, 'Customer', 'customer', 'customerId');
  }

  /**
   * A project is a QuickBooks job customer. Only the full project number ("064P-0626") or an explicit
   * "id:123" resolves directly; a short code ("064P") is only PROPOSED (pass the returned value to
   * confirm) naming the real project. Several matches become a blocker with candidates.
   */
  async resolveProject(realmId: string, plan: Plan, query: string): Promise<Named | null> {
    const jobs = (await this.api.queryAll(realmId, 'Customer', {
      select: 'Id, DisplayName, FullyQualifiedName, Job, Active',
      where: 'Job = true and Active = true',
    })) as Row[];
    const idOnly = /^id:\s*(\d+)$/i.exec(query.trim());
    const byId = (id: string) => jobs.find((j) => s(j.Id) === id);
    if (idOnly) {
      const hit = byId(idOnly[1]);
      if (hit) return { id: s(hit.Id), name: s(hit.FullyQualifiedName || hit.DisplayName) };
      plan.blocker(`Project id ${idOnly[1]} was not found among active QuickBooks jobs.`);
      return null;
    }
    const found = matchProjectCode(jobs, query.trim());
    if (found.match && found.mode === 'exact') return { id: found.match.id, name: found.match.displayName };
    if (found.match) {
      plan.propose({ arg: 'project', value: `id:${found.match.id}`, label: 'Project', reason: `"${query}" is only a short code; it matches the real project "${found.match.displayName}" (id ${found.match.id})` });
      plan.warn(`Project "${query}" is a short code, not a full number: it points to "${found.match.displayName}". Confirm it explicitly.`);
      return { id: found.match.id, name: found.match.displayName };
    }
    if (/^\d+$/.test(query.trim()) && found.candidates.length === 0) {
      const hit = byId(query.trim());
      if (hit) {
        plan.propose({ arg: 'project', value: `id:${s(hit.Id)}`, label: 'Project', reason: `"${query}" is not a project code; it is the QuickBooks id of "${s(hit.FullyQualifiedName || hit.DisplayName)}"` });
        return { id: s(hit.Id), name: s(hit.FullyQualifiedName || hit.DisplayName) };
      }
    }
    plan.blocker(
      found.candidates.length > 0
        ? `Project "${query}" is ambiguous: several QuickBooks jobs share it. Pass the exact project (full number or "id:<id>").`
        : `Project "${query}" was not found among active QuickBooks jobs.`,
      { key: 'project', items: found.candidates.slice(0, MAX_CANDIDATES * 2) },
    );
    return null;
  }

  /** Read-only project search: exact number, short code ("064P") or part of the name. */
  async findProjects(realmId: string, query: string) {
    const jobs = (await this.api.queryAll(realmId, 'Customer', {
      select: 'Id, DisplayName, FullyQualifiedName, Job, Active',
      where: 'Job = true',
    })) as Row[];
    const found = matchProjectCode(jobs, query);
    if (found.candidates.length > 0) return found;
    const needle = norm(query);
    const byName = jobs
      .filter((j) => j.Active !== false)
      .filter((j) => norm(j.FullyQualifiedName || j.DisplayName).includes(needle))
      .slice(0, 20)
      .map((j) => ({ id: s(j.Id), displayName: s(j.FullyQualifiedName || j.DisplayName), code: '' }));
    return { mode: byName.length ? ('prefix' as const) : ('none' as const), candidates: byName, match: undefined };
  }

  async accounts(realmId: string, types?: string[], includeInactive = false): Promise<AccountRow[]> {
    const rows = (await this.api.queryAll(realmId, 'Account', {
      select: 'Id, Name, FullyQualifiedName, AccountType, AccountSubType, Active',
      where: [types ? `AccountType IN (${types.map((t) => `'${t}'`).join(',')})` : '', includeInactive ? 'Active IN (true, false)' : ''].filter(Boolean).join(' and ') || undefined,
    })) as Row[];
    return rows
      .filter((r) => includeInactive || r.Active !== false)
      .map((r) => ({
        id: s(r.Id),
        name: s(r.FullyQualifiedName || r.Name),
        type: s(r.AccountType),
        subType: r.AccountSubType ? s(r.AccountSubType) : null,
        active: r.Active !== false,
      }));
  }

  async resolveAccount(realmId: string, plan: Plan, ref: { id?: string; name?: string }, label: string, types?: string[], idArg = 'accountId'): Promise<AccountRow | null> {
    const rows = await this.accounts(realmId, types, true);
    const hit = this.pick(plan, rows, ref, label, label.toLowerCase().replace(/\W+/g, '_'), idArg);
    return hit ? (rows.find((r) => r.id === hit.id) ?? null) : null;
  }

  async resolveItem(realmId: string, plan: Plan, ref: { id?: string; name?: string }): Promise<Named | null> {
    const rows = (await this.api.queryAll(realmId, 'Item', { select: 'Id, Name, FullyQualifiedName, Type, Active', where: 'Active IN (true, false)' })) as Row[];
    const items = rows.filter((r) => s(r.Type) !== 'Category').map((r) => ({ id: s(r.Id), name: s(r.FullyQualifiedName || r.Name), active: r.Active !== false }));
    return this.pick(plan, items, ref, 'Item/Service', 'item', 'itemId');
  }

  /** Optional payment method by name ("Check", "ACH"...); null when QuickBooks has none by that name. */
  async findPaymentMethod(realmId: string, method: string): Promise<Named | null> {
    const rows = (await this.api.queryAll(realmId, 'PaymentMethod', { select: 'Id, Name' })) as Row[];
    const needle = norm(method);
    const hit = rows.find((r) => norm(r.Name) === needle) ?? rows.find((r) => norm(r.Name).includes(needle));
    return hit ? { id: s(hit.Id), name: s(hit.Name) } : null;
  }

  /**
   * The expense account this vendor was most often posted to in its last bills and
   * purchases. Only a proposal: the tool never writes it unless it is passed explicitly.
   */
  async proposeExpenseAccount(realmId: string, vendorId: string): Promise<{ id: string; name: string; uses: number; sample: number } | null> {
    const counts = new Map<string, { name: string; n: number }>();
    let sample = 0;
    const scan = async (entity: string, field: string) => {
      const found = await this.api
        .query(realmId, `select Id, Line from ${entity} where ${field} = '${this.api.escapeQboString(vendorId)}' orderby TxnDate desc maxresults 25`)
        .catch(() => null);
      for (const txn of this.api.getQueryResponseArray(found, entity) as Row[]) {
        sample += 1;
        for (const line of (Array.isArray(txn.Line) ? txn.Line : []) as Row[]) {
          const ref = (line.AccountBasedExpenseLineDetail as Row | undefined)?.AccountRef as Row | undefined;
          if (!ref?.value) continue;
          const cur = counts.get(s(ref.value)) ?? { name: s(ref.name), n: 0 };
          counts.set(s(ref.value), { name: cur.name || s(ref.name), n: cur.n + 1 });
        }
      }
    };
    await scan('Bill', 'VendorRef');
    await scan('Purchase', 'EntityRef');
    const best = [...counts.entries()].sort((a, b) => b[1].n - a[1].n)[0];
    return best ? { id: best[0], name: best[1].name, uses: best[1].n, sample } : null;
  }

  /**
   * Transactions that look like the one about to be created: same party + document
   * number, or same party and amount within +-3 days (`partyId` omitted = amount/date only).
   */
  async findDuplicates(
    realmId: string,
    spec: { plan: Plan; entity: string; partyField?: string; partyId?: string; accountField?: string; accountId?: string; docNumber?: string; amount: number; date: string; days?: number },
  ): Promise<Array<{ id: string; docNumber: string | null; date: string | null; total: number | null }>> {
    const cols = ['Id', 'DocNumber', 'TxnDate', 'TotalAmt', ...(spec.partyField ? [spec.partyField] : []), ...(spec.accountField ? [spec.accountField] : [])].join(', ');
    const hits = new Map<string, { id: string; docNumber: string | null; date: string | null; total: number | null }>();
    const take = (rows: unknown[]) => {
      for (const r of rows as Row[]) {
        const party = spec.partyField ? s((r[spec.partyField] as Row | undefined)?.value) : '';
        if (spec.partyId && party !== spec.partyId) continue;
        if (spec.accountField && spec.accountId && s((r[spec.accountField] as Row | undefined)?.value) !== spec.accountId) continue;
        hits.set(s(r.Id), { id: s(r.Id), docNumber: r.DocNumber ? s(r.DocNumber) : null, date: r.TxnDate ? s(r.TxnDate) : null, total: typeof r.TotalAmt === 'number' ? r.TotalAmt : null });
      }
    };
    const window = spec.days ?? 3;
    try {
    if (spec.docNumber && spec.partyId) {
      const found = await this.api.query(realmId, `select ${cols} from ${spec.entity} where DocNumber = '${this.api.escapeQboString(spec.docNumber)}' maxresults 1000`);
      take(this.api.getQueryResponseArray(found, spec.entity));
    }
    const rows = (await this.api.queryAll(realmId, spec.entity, {
      select: cols,
      where: `TxnDate >= '${addDays(spec.date, -window)}' and TxnDate <= '${addDays(spec.date, window)}'`,
    })) as Row[];
    take(rows.filter((r) => cents(r.TotalAmt) === cents(spec.amount)));
    return [...hits.values()];
    } catch {
      // Fail closed: an unverified duplicate check must not let the write proceed.
      spec.plan.blocker('No pude comprobar duplicados en QuickBooks (la consulta falló); reintenta antes de escribir.');
      return [];
    }
  }

  /** Books closing date when QuickBooks exposes it; null when unknown (QuickBooks still enforces it on write). */
  async closingDate(realmId: string): Promise<string | null> {
    const found = await this.api.query(realmId, 'select * from Preferences').catch(() => null);
    const prefs = (this.api.getQueryResponseArray(found, 'Preferences')[0] ?? {}) as Row;
    const date = (prefs.AccountingInfoPrefs as Row | undefined)?.BookCloseDate;
    return typeof date === 'string' && date ? date : null;
  }

  /** Adds a blocker when `date` falls on or before the books' closing date. */
  async checkPeriod(realmId: string, plan: Plan, date: string): Promise<void> {
    const closing = await this.closingDate(realmId);
    if (closing && date <= closing) plan.blocker(`${date} is in a closed period (books closed through ${closing}). QuickBooks would reject it.`);
  }
}
