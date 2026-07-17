import { createHash } from 'node:crypto';

/**
 * Key-order-independent stringify, so reformatting a spec (whitespace, key
 * order) does not count as drift against reviewed tests.
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** e.g. "sha256:9c2e41ab3f01" — 12 hex chars is plenty for drift detection. */
export function specHashOf(doc: unknown): string {
  const digest = createHash('sha256').update(stableStringify(doc)).digest('hex');
  return `sha256:${digest.slice(0, 12)}`;
}
