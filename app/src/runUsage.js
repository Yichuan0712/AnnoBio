/**
 * A Generate's token usage, as GET /api/run/result returns it (`usage`: calls, prompt / completion / total
 * tokens, cached tokens when the provider reports them). Kept on the node as runUsage for its latest results:
 * a resumed run adds its usage to the earlier part's, a new run replaces it.
 */

const KEYS = ['calls', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'cached_tokens'];

/** The usage worth keeping, or null when there is none. */
export function cleanUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  for (const key of KEYS) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value >= 0) out[key] = Math.round(value);
  }
  return out.calls ? out : null;
}

/** `earlier` plus `next` (resume), key by key. */
export function addUsage(earlier, next) {
  const a = cleanUsage(earlier);
  const b = cleanUsage(next);
  if (!a || !b) return a || b;
  const out = {};
  for (const key of KEYS) {
    if (a[key] != null || b[key] != null) out[key] = (a[key] || 0) + (b[key] || 0);
  }
  return out;
}

export function readUsage(raw) {
  try { return cleanUsage(typeof raw === 'string' ? JSON.parse(raw || 'null') : raw); } catch (_) { return null; }
}

/** "12,345 tokens (10,000 in · 2,345 out) · 20 calls", or ''. */
export function usageLabel(usage) {
  const u = cleanUsage(usage);
  if (!u) return '';
  const n = (value) => Number(value || 0).toLocaleString('en-US');
  const parts = [`${n(u.total_tokens)} tokens (${n(u.prompt_tokens)} in · ${n(u.completion_tokens)} out${u.cached_tokens ? ` · ${n(u.cached_tokens)} cached` : ''})`];
  parts.push(`${n(u.calls)} call${u.calls === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
