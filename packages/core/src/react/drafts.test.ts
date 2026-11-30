import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FormSchema } from '../schema/index.ts';
import {
  clearDraft,
  draftLifetime,
  draftVersion,
  keepAnswers,
  readDraft,
  readResumeLink,
  resumeLink,
  sweepDrafts,
  withoutResume,
  writeDraft,
} from './drafts.ts';

const schema: FormSchema = {
  id: 'rsvp',
  pages: [
    { index: 0, when: [] },
    { index: 1, title: 'Talks', when: [] },
  ],
  fields: [
    { name: 'name', type: 'text', label: 'Name', page: 0, when: [] },
    {
      name: 'topics',
      type: 'checkbox-group',
      page: 1,
      when: [],
      options: [
        { value: 'ai', label: 'AI' },
        { value: 'web', label: 'Web' },
      ],
    },
    {
      name: 'size',
      type: 'radio',
      page: 1,
      when: [],
      options: [
        { value: 's', label: 'S' },
        { value: 'm', label: 'M' },
      ],
    },
    { name: 'seat', type: 'custom', page: 1, when: [] },
  ],
};

const memory = new Map<string, string>();

beforeEach(() => {
  memory.clear();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
      key: (i: number) => [...memory.keys()][i] ?? null,
      get length() {
        return memory.size;
      },
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('drafts', () => {
  it('are off unless the form opts in', () => {
    expect(draftLifetime(undefined)).toBeNull();
    expect(draftLifetime(false)).toBeNull();
    expect(draftLifetime(true)).toBe(7 * 86_400_000);
    expect(draftLifetime({ expires: '2h' })).toBe(7_200_000);
  });

  it('round-trip answers and the step, then clear', () => {
    writeDraft('rsvp', { values: { name: 'Amy', tags: ['a'] }, step: 2 }, 60_000);
    expect(readDraft('rsvp', 60_000)).toEqual({ values: { name: 'Amy', tags: ['a'] }, step: 2 });
    clearDraft('rsvp');
    expect(readDraft('rsvp', 60_000)).toBeNull();
  });

  it("sweep every form's expired drafts, not only the open one", () => {
    writeDraft('old', { values: { name: 'Amy' }, step: 0 }, 60_000);
    writeDraft('fresh', { values: { name: 'Ben' }, step: 0 }, 3_600_000);
    memory.set('open-form:draft:broken', '{');
    memory.set('unrelated', 'kept');
    sweepDrafts(Date.now() + 120_000);
    expect([...memory.keys()].sort()).toEqual(['open-form:draft:fresh', 'unrelated']);
  });

  it('drop drafts that expired or look wrong', () => {
    writeDraft('rsvp', { values: { name: 'Amy' }, step: 0 }, 60_000);
    expect(readDraft('rsvp', 60_000, Date.now() + 61_000)).toBeNull();
    expect(memory.size).toBe(0);
    memory.set('open-form:draft:rsvp', JSON.stringify({ savedAt: Date.now(), values: [1] }));
    expect(readDraft('rsvp', 60_000)).toBeNull();
    memory.set('open-form:draft:rsvp', '{not json');
    expect(readDraft('rsvp', 60_000)).toBeNull();
  });

  it('survive blocked storage', () => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    expect(() => writeDraft('rsvp', { values: {}, step: 0 }, 60_000)).not.toThrow();
    expect(readDraft('rsvp', 60_000)).toBeNull();
  });

  it('round-trip the form version, and read drafts saved before it was kept', () => {
    writeDraft('rsvp', { values: { name: 'Amy' }, step: 1, version: 'abc' }, 60_000);
    expect(readDraft('rsvp', 60_000)?.version).toBe('abc');
    memory.set(
      'open-form:draft:rsvp',
      JSON.stringify({ savedAt: Date.now(), values: { name: 'Amy' }, step: 1 }),
    );
    expect(readDraft('rsvp', 60_000)).toEqual({ values: { name: 'Amy' }, step: 1 });
  });
});

describe('draftVersion', () => {
  it('ignores wording but not steps, fields, types or choices', () => {
    const base = draftVersion(schema);
    const reworded: FormSchema = {
      ...schema,
      title: 'RSVP',
      pages: schema.pages.map((p) => ({ ...p, title: 'Renamed' })),
      fields: schema.fields.map((f) => ({ ...f, label: 'Renamed', description: 'More' })),
    };
    expect(draftVersion(reworded)).toBe(base);
    const moved = { ...schema, fields: schema.fields.map((f) => ({ ...f, page: 0 })) };
    expect(draftVersion(moved)).not.toBe(base);
    const retyped = {
      ...schema,
      fields: schema.fields.map((f) => (f.name === 'name' ? { ...f, type: 'email' as const } : f)),
    };
    expect(draftVersion(retyped)).not.toBe(base);
    const rechoiced = {
      ...schema,
      fields: schema.fields.map((f) =>
        f.name === 'size' ? { ...f, options: [{ value: 'l', label: 'L' }] } : f,
      ),
    };
    expect(draftVersion(rechoiced)).not.toBe(base);
  });
});

describe('keepAnswers', () => {
  it('drops fields the form no longer has and choices it no longer offers', () => {
    expect(
      keepAnswers(schema, {
        name: ' Amy ',
        gone: 'x',
        topics: ['ai', 'crypto'],
        size: 'xl',
        seat: { row: 2 },
      }),
    ).toEqual({ name: ' Amy ', topics: ['ai'], seat: { row: 2 } });
  });
});

describe('resume links', () => {
  const draft = { values: { name: '林小美 🎉', topics: ['ai'] }, step: 1, version: 'v1' };

  it('carry the draft in the fragment, unicode included, and keep the query', () => {
    const link = resumeLink('https://x.test/f/rsvp?lang=ja', draft) ?? '';
    const url = new URL(link);
    expect(url.search).toBe('?lang=ja');
    expect(url.hash).toMatch(/^#of-resume=[\w-]+$/);
    expect(readResumeLink(link)).toEqual(draft);
  });

  it('come out of the address bar once read', () => {
    const link = resumeLink('https://x.test/f/rsvp?lang=ja', draft) ?? '';
    expect(withoutResume(link)).toBe('https://x.test/f/rsvp?lang=ja');
    expect(withoutResume('https://x.test/f/rsvp#top')).toBeNull();
  });

  it('are not made when the answers would not fit', () => {
    const long = { values: { story: 'x'.repeat(160_000) }, step: 0 };
    expect(resumeLink('https://x.test/f/rsvp', long)).toBeNull();
  });

  it('ignore a broken or oversized link', () => {
    expect(readResumeLink('https://x.test/f/rsvp#of-resume=%%%')).toBeNull();
    expect(readResumeLink('https://x.test/f/rsvp#of-resume=WzFd')).toBeNull();
    expect(readResumeLink(`https://x.test/f/rsvp#of-resume=${'a'.repeat(200_001)}`)).toBeNull();
    expect(readResumeLink('https://x.test/f/rsvp')).toBeNull();
  });
});
