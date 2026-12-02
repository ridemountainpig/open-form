import { describe, expect, it } from 'vitest';
import { normalizeSource, readLinkSource } from './source.ts';

describe('normalizeSource', () => {
  it('trims and lowercases a channel name', () => {
    expect(normalizeSource('  Poster-1F ')).toBe('poster-1f');
    expect(normalizeSource('line_group.2')).toBe('line_group.2');
    expect(normalizeSource('一樓海報')).toBe('一樓海報');
    expect(normalizeSource('İstanbul')).toBe('i̇stanbul');
  });

  it('drops values that are not a channel name', () => {
    for (const raw of ['', '   ', 'two words', '<script>', '-poster', 'a'.repeat(65), 42, null]) {
      expect(normalizeSource(raw)).toBeNull();
    }
    expect(normalizeSource('a'.repeat(64))).toBe('a'.repeat(64));
    expect(normalizeSource('𠀀'.repeat(64))).toBe('𠀀'.repeat(64));
    expect(normalizeSource('𠀀'.repeat(65))).toBeNull();
  });
});

describe('readLinkSource', () => {
  it('reads source, then utm_source, from the query or fragment', () => {
    expect(readLinkSource('?source=poster')).toBe('poster');
    expect(readLinkSource('?utm_source=Instagram&utm_medium=story')).toBe('instagram');
    expect(readLinkSource('?source=poster&utm_source=ig')).toBe('poster');
    expect(readLinkSource('', '#name=Ada&source=table-card')).toBe('table-card');
    expect(readLinkSource('?source=bad value', '#source=ok')).toBe('ok');
    expect(readLinkSource('?lang=ja')).toBeNull();
  });
});
