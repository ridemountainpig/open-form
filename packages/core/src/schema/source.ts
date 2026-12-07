/** Longest `?source=` kept, so a link can't stuff a paragraph into every response. */
export const MAX_SOURCE_LENGTH = 64;

// Combining marks after the first character: lowercasing `İ` gives `i` and a dot above.
const SOURCE_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]*$/u;

/**
 * Where a response came from (`?source=poster-1f`), as stored: trimmed and
 * lowercased so `IG` and `ig` count as one channel. Anything else, such as
 * spaces, punctuation or a value over 64 characters, is no source at all.
 */
export function normalizeSource(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (!value || [...value].length > MAX_SOURCE_LENGTH || !SOURCE_RE.test(value)) return null;
  return value;
}

/** The source a link names: `source`, or `utm_source` for links built for other analytics. */
export function readLinkSource(search: string, hash = ''): string | null {
  for (const params of [new URLSearchParams(search), new URLSearchParams(hash.replace(/^#/, ''))]) {
    for (const key of ['source', 'utm_source']) {
      const value = normalizeSource(params.get(key));
      if (value) return value;
    }
  }
  return null;
}
