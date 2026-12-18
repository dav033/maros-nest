/**
 * Project-code matching. CRM and QuickBooks do not always agree on the month
 * suffix ("064P-0726" in the CRM, "064P-0626" in QuickBooks), so a project can be
 * found by its short code ("064P") as well as by its full number.
 */

export interface ProjectJobRecord {
  Id?: unknown;
  DisplayName?: unknown;
  FullyQualifiedName?: unknown;
}

export interface ProjectCandidate {
  id: string;
  displayName: string;
  code: string;
}

export interface ProjectCodeMatch {
  /** `exact` = the query is the whole project number; `prefix` = only the short code matched. */
  mode: 'exact' | 'prefix' | 'none';
  /** The single resolved job when the match is unambiguous. */
  match?: ProjectCandidate;
  candidates: ProjectCandidate[];
}

const norm = (value: unknown): string => String(value ?? '').trim().toLowerCase();

/** "064P-0726" -> "064p". A bare short code returns itself. */
export function shortProjectCode(value: string): string {
  return norm(value).split(/[-\s,:]/)[0] ?? '';
}

/** The project-number segment of a job name ("Client:064P-0626, CO02" -> "064p-0626"). */
function codeOf(job: ProjectJobRecord): string {
  const parts = norm(job.FullyQualifiedName || job.DisplayName)
    .split(/[:,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    const found = /^\d{1,4}[a-z]*(?:-\d{3,4})?/.exec(part);
    if (found) return found[0];
  }
  return parts[parts.length - 1] ?? '';
}

function toCandidate(job: ProjectJobRecord): ProjectCandidate {
  return {
    id: String(job.Id ?? ''),
    displayName: String(job.DisplayName ?? job.FullyQualifiedName ?? ''),
    code: codeOf(job),
  };
}

/**
 * Matches `query` against QuickBooks job customers. Exact full-number matches win;
 * otherwise the short code before the first "-" decides. Change-order jobs
 * ("..., CO02") never win a prefix match on their own: when the base job and its
 * change orders all share one code, the base job is the answer.
 */
export function matchProjectCode(jobs: ProjectJobRecord[], query: string): ProjectCodeMatch {
  const q = norm(query);
  if (!q) return { mode: 'none', candidates: [] };
  const all = jobs.map(toCandidate).filter((job) => job.id);

  const exact = all.filter((job) => job.code === q);
  const exactBase = exact.filter((job) => !/,/.test(job.displayName));
  if (exact.length > 0) {
    const pool = exactBase.length > 0 ? exactBase : exact;
    return pool.length === 1
      ? { mode: 'exact', match: pool[0], candidates: pool }
      : { mode: 'exact', candidates: pool };
  }

  const short = shortProjectCode(q);
  if (!short) return { mode: 'none', candidates: [] };
  const byPrefix = all.filter((job) => shortProjectCode(job.code) === short);
  const baseJobs = byPrefix.filter((job) => !/,/.test(job.displayName));
  const distinctCodes = new Set(baseJobs.map((job) => job.code));
  if (distinctCodes.size === 1 && baseJobs.length >= 1) {
    return { mode: 'prefix', match: baseJobs[0], candidates: byPrefix };
  }
  return { mode: byPrefix.length ? 'prefix' : 'none', candidates: byPrefix };
}
