import { Injectable } from '@nestjs/common';
import { QuickbooksApiService } from '../core/quickbooks-api.service';
import { QboWriteLookupService } from './qbo-write-lookup.service';
import { Plan, WriteResult, describeQboError, logWrite, norm, toResult } from './qbo-write-common';

export interface CreatePartyInput {
  displayName: string;
  companyName?: string;
  givenName?: string;
  familyName?: string;
  email?: string;
  phone?: string;
  /** Vendors only: flag as a 1099 contractor. */
  vendor1099?: boolean;
  notes?: string;
  allowDuplicate: boolean;
  confirm: boolean;
}

/** Creates vendors (contractors) and customers after checking nothing similar exists. */
@Injectable()
export class QboWritePartiesService {
  constructor(
    private readonly api: QuickbooksApiService,
    private readonly lookup: QboWriteLookupService,
  ) {}

  createVendor(realmId: string, input: CreatePartyInput): Promise<WriteResult> {
    return this.create(realmId, 'Vendor', input);
  }

  createCustomer(realmId: string, input: CreatePartyInput): Promise<WriteResult> {
    return this.create(realmId, 'Customer', input);
  }

  private async create(realmId: string, type: 'Vendor' | 'Customer', input: CreatePartyInput): Promise<WriteResult> {
    this.lookup.fresh();
    const plan = new Plan();
    const name = input.displayName.trim().replace(/\s+/g, ' ');
    const needle = norm(name);
    // QuickBooks keeps display names unique across vendors AND customers: look in both.
    const [vendors, customers] = await Promise.all([this.lookup.vendors(realmId), this.lookup.customers(realmId)]);
    const all = [...vendors.map((v) => ({ ...v, kind: 'Vendor' })), ...customers.map((c) => ({ id: c.id, name: c.name, kind: c.job ? 'Customer/Project' : 'Customer' }))];
    const same = all.filter((r) => norm(r.name) === needle);
    const similar = all.filter((r) => norm(r.name) !== needle && needle.length >= 4 && (norm(r.name).includes(needle) || needle.includes(norm(r.name))) && norm(r.name).length >= 4);
    if (same.length > 0) {
      plan.blocker(`A ${same[0].kind} named exactly "${same[0].name}" already exists (id ${same[0].id}); QuickBooks does not allow repeated names. Use it instead.`, { key: 'existing', items: same });
    } else if (similar.length > 0) {
      const msg = `Similar existing names: ${similar.slice(0, 5).map((r) => `${r.name} (${r.kind} ${r.id})`).join('; ')}.`;
      if (input.allowDuplicate) plan.warn(`${msg} Created anyway because allowDuplicate=true.`);
      else plan.blocker(`${msg} Use one of them, or pass allowDuplicate=true if this is a different one.`, { key: 'similar', items: similar.slice(0, 8) });
    }

    const payload = {
      DisplayName: name.slice(0, 500),
      ...(input.companyName && { CompanyName: input.companyName }),
      ...(input.givenName && { GivenName: input.givenName }),
      ...(input.familyName && { FamilyName: input.familyName }),
      ...(input.email && { PrimaryEmailAddr: { Address: input.email } }),
      ...(input.phone && { PrimaryPhone: { FreeFormNumber: input.phone } }),
      ...(type === 'Vendor' && input.vendor1099 !== undefined && { Vendor1099: input.vendor1099 }),
      ...(input.notes && { Notes: input.notes.slice(0, 2000) }),
    };
    const preview = { entity: type, ...payload };
    const result = toResult(`create_${type.toLowerCase()}`, plan, preview, payload);
    if (!input.confirm || !result.ready) return result;
    try {
      const row = this.api.unwrapQboEntity(await this.api.mutateEntity(realmId, type, payload), type);
      logWrite(`qbo_create_${type.toLowerCase()}`, type, String(row.Id ?? ''), 'executed');
      return { ...result, executed: true, created: [{ type, id: String(row.Id ?? ''), syncToken: String(row.SyncToken ?? '') }] };
    } catch (error) {
      logWrite(`qbo_create_${type.toLowerCase()}`, type, null, 'failed');
      throw new Error(describeQboError(error));
    }
  }
}
