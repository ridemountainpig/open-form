import type { FormConfig } from './config.ts';
import type { FormSchema, FormValues } from './types.ts';

/** `defineForm({ tickets })`: an entry ticket on the thank-you screen, scanned at the door. */
export type TicketConfig = {
  /** The field whose answer names the ticket holder. Default: the first text field named like a name. */
  name?: string;
};

const TICKET_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{22})/;

export function ticketsEnabled(config: FormConfig | undefined): boolean {
  return Boolean(config?.tickets);
}

/** The field that names who a ticket belongs to, on the ticket and at the door. */
export function ticketNameField(
  config: FormConfig | undefined,
  schema: Pick<FormSchema, 'fields'>,
): string | undefined {
  const tickets = config?.tickets;
  if (!tickets) return undefined;
  if (typeof tickets === 'object' && tickets.name) return tickets.name;
  // Only a field named like a name: any other text answer (an ID number) would end up printed on the ticket.
  return schema.fields.find(
    (field) => field.type === 'text' && /name|姓名|名字|名前/i.test(field.name),
  )?.name;
}

export function ticketHolder(values: FormValues, field: string | undefined): string | undefined {
  const value = field === undefined ? undefined : values[field];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** `ticketNameField`'s problem, for `open-form check`. */
export function ticketConfigProblem(
  config: FormConfig | undefined,
  schema: Pick<FormSchema, 'fields'>,
): string | undefined {
  const tickets = config?.tickets;
  if (typeof tickets !== 'object' || !tickets.name) return undefined;
  return schema.fields.some((field) => field.name === tickets.name)
    ? undefined
    : `tickets.name "${tickets.name}" is not a field of this form.`;
}

/** The ticket in scanned text: a bare ticket, or a check-in link that carries one. */
export function parseTicket(text: string): { id: string; signature: string } | null {
  const match = TICKET_RE.exec(text.trim());
  return match ? { id: match[1] as string, signature: match[2] as string } : null;
}

/** What a ticket's QR code holds: Studio's check-in page for the form, with the ticket. */
export function checkInUrl(origin: string, formId: string, ticket: string): string {
  return `${origin}/studio/${encodeURIComponent(formId)}/check-in#ticket=${ticket}`;
}
