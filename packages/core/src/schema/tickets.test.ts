import { describe, expect, it } from 'vitest';
import { encodeQr, qrPath } from './qr.ts';
import { checkInUrl, parseTicket, ticketConfigProblem, ticketNameField } from './tickets.ts';
import type { FieldSchema } from './types.ts';

const field = (name: string, type: FieldSchema['type'] = 'text'): FieldSchema => ({
  name,
  type,
  page: 0,
  when: [],
});

const ID = '0b9f3a1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const TICKET = `${ID}.AbCdEfGhIjKlMnOpQrSt_-`;

describe('tickets', () => {
  it('names the holder by the configured field, else a name-like text field', () => {
    const fields = [field('email', 'email'), field('company'), field('fullName')];
    expect(ticketNameField(undefined, { fields })).toBeUndefined();
    expect(ticketNameField({ tickets: true }, { fields })).toBe('fullName');
    expect(ticketNameField({ tickets: true }, { fields: fields.slice(0, 2) })).toBeUndefined();
    expect(ticketNameField({ tickets: { name: 'email' } }, { fields })).toBe('email');
    expect(ticketConfigProblem({ tickets: { name: 'nope' } }, { fields })).toMatch(/not a field/);
  });

  it('reads a ticket alone or inside its check-in link', () => {
    expect(parseTicket(TICKET)).toEqual({ id: ID, signature: 'AbCdEfGhIjKlMnOpQrSt_-' });
    const link = checkInUrl('https://forms.example.com', 'meetup', TICKET);
    expect(link).toBe(`https://forms.example.com/studio/meetup/check-in#ticket=${TICKET}`);
    expect(parseTicket(link)?.id).toBe(ID);
    expect(parseTicket(ID)).toBeNull();
    expect(parseTicket('https://example.com')).toBeNull();
  });

  it('encodes a check-in link in a small QR code', () => {
    const qr = encodeQr(checkInUrl('https://forms.example.com', 'meetup', TICKET));
    expect(qr.size).toBe(45);
    expect(qr.modules).toHaveLength(45);
    // Finder pattern corners are dark, the separator next to them light.
    expect(qr.modules[0]?.[0]).toBe(true);
    expect(qr.modules[7]?.[7]).toBe(false);
    expect(qrPath(encodeQr('a'), 4)).toMatch(/^M4 4h1v1h-1z/);
  });
});
