import {
  CHOICE_TYPES,
  type FormConfig,
  type FormSchema,
  type FormValues,
  hashString,
  ownValue,
  parseDuration,
  stableStringify,
} from '../schema/index.ts';

// Unfinished answers, kept in this browser only (never sent anywhere) when a
// form opts in with `drafts`.

/** `version` is the `draftVersion` of the form the answers were given to. */
export type Draft = { values: FormValues; step: number; version?: string };

const PREFIX = 'open-form:draft:';
const DEFAULT_LIFETIME_MS = parseDuration('7d');

/** How long a draft lives, or null when the form doesn't keep drafts. */
export function draftLifetime(setting: FormConfig['drafts']): number | null {
  if (!setting) return null;
  const expires = setting === true ? undefined : setting.expires;
  return expires ? parseDuration(expires) : DEFAULT_LIFETIME_MS;
}

export function readDraft(formId: string, lifetimeMs: number, now = Date.now()): Draft | null {
  try {
    const raw = localStorage.getItem(PREFIX + formId);
    if (!raw) return null;
    const draft = JSON.parse(raw) as { savedAt?: unknown };
    const parsed = typeof draft.savedAt === 'number' && now - draft.savedAt <= lifetimeMs;
    const valid = parsed ? toDraft(draft) : null;
    if (!valid) localStorage.removeItem(PREFIX + formId);
    return valid;
  } catch {
    return null;
  }
}

function toDraft(raw: unknown): Draft | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { values, step, version } = raw as { values?: unknown; step?: unknown; version?: unknown };
  if (typeof values !== 'object' || values === null || Array.isArray(values)) return null;
  return {
    values: values as FormValues,
    step: typeof step === 'number' && step >= 0 ? Math.floor(step) : 0,
    ...(typeof version === 'string' ? { version } : {}),
  };
}

/**
 * Changes whenever a saved step or answer could land somewhere else: steps,
 * fields, their types, choices and conditions. Wording and translations don't
 * count, so fixing a typo keeps everyone's place.
 */
export function draftVersion(schema: FormSchema): string {
  return hashString(
    stableStringify({
      pages: schema.pages.map((page) => page.when),
      fields: schema.fields.map((f) => [
        f.name,
        f.type,
        f.page,
        f.when,
        f.options?.map((o) => o.value),
      ]),
    }),
  );
}

/** The answers that still fit the form: fields it has, and choices it still offers. */
export function keepAnswers(schema: FormSchema, values: FormValues): FormValues {
  const out: FormValues = {};
  for (const name of new Set(schema.fields.map((f) => f.name))) {
    const value = ownValue(values, name);
    if (value === undefined) continue;
    const fields = schema.fields.filter((f) => f.name === name);
    if (!fields.some((f) => CHOICE_TYPES.has(f.type))) {
      out[name] = value;
      continue;
    }
    const offered = new Set(fields.flatMap((f) => f.options?.map((o) => o.value) ?? []));
    if (Array.isArray(value)) {
      const kept = value.filter((v) => offered.has(String(v)));
      if (kept.length) out[name] = kept;
    } else if (offered.has(String(value))) {
      out[name] = value;
    }
  }
  return out;
}

// A resume link carries the draft in the fragment (`/f/meetup#of-resume=…`):
// browsers never send it to a server, and the form takes it out of the address
// bar once read. It's only as private as the place it's pasted.
const RESUME_PARAM = 'of-resume';
/** The longest `#of-resume=` value a form reads; longer links aren't offered. */
export const MAX_RESUME_LENGTH = 200_000;

function toBase64Url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): string {
  const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
}

/** This page's address with the draft in its fragment, or null when the draft is too long for one. */
export function resumeLink(href: string, draft: Draft): string | null {
  const encoded = toBase64Url(JSON.stringify(draft));
  if (encoded.length > MAX_RESUME_LENGTH) return null;
  const url = new URL(href);
  url.hash = `${RESUME_PARAM}=${encoded}`;
  return url.href;
}

/** The draft a resume link carries, or null when it carries none (or a broken one). */
export function readResumeLink(href: string): Draft | null {
  try {
    const encoded = new URLSearchParams(new URL(href).hash.replace(/^#/, '')).get(RESUME_PARAM);
    if (!encoded || encoded.length > MAX_RESUME_LENGTH) return null;
    return toDraft(JSON.parse(fromBase64Url(encoded)));
  } catch {
    return null;
  }
}

/** The link without its draft, or null when it carried none. */
export function withoutResume(href: string): string | null {
  const url = new URL(href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
  if (!hash.has(RESUME_PARAM)) return null;
  hash.delete(RESUME_PARAM);
  url.hash = hash.toString();
  return url.href;
}

export function writeDraft(formId: string, draft: Draft, lifetimeMs: number): void {
  try {
    const savedAt = Date.now();
    localStorage.setItem(
      PREFIX + formId,
      JSON.stringify({ savedAt, expiresAt: savedAt + lifetimeMs, ...draft }),
    );
  } catch {}
}

/**
 * Drop every form's expired drafts, not just this one's: a draft for a form the
 * respondent never reopens would otherwise stay in the browser for good.
 */
export function sweepDrafts(now = Date.now()): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      let expiresAt: unknown;
      try {
        const draft = JSON.parse(localStorage.getItem(key) ?? '') as {
          savedAt?: unknown;
          expiresAt?: unknown;
        };
        expiresAt =
          draft.expiresAt ??
          (typeof draft.savedAt === 'number' ? draft.savedAt + DEFAULT_LIFETIME_MS : undefined);
      } catch {}
      if (typeof expiresAt !== 'number' || expiresAt <= now) localStorage.removeItem(key);
    }
  } catch {}
}

export function clearDraft(formId: string): void {
  try {
    localStorage.removeItem(PREFIX + formId);
  } catch {}
}
