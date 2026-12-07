import {
  type EmailContext,
  type EmailFieldRef,
  type EmailMessageConfig,
  type EmailText,
  type FormSchema,
  format,
  getMessages,
  isEmailAddress,
  isLocale,
  type Locale,
  type OpenFormConfig,
  resolveVisibleFields,
} from '../schema/index.ts';
import type { StoredSubmission } from '../storage/index.ts';
import { formatCell } from './export.ts';
import { WEBHOOK_RETRY_DELAYS } from './webhooks.ts';

export type EmailMessage = {
  from: string;
  to: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  /** The same for every retry of one email, so a provider that supports it sends it once. */
  idempotencyKey: string;
};

export type EmailSendResult = { ok: true } | { ok: false; retry: boolean; reason: string };

/** Sends one email. Resend and Cloudflare Email Service are built in; any other provider fits here. */
export type EmailTransport = {
  name: string;
  send(message: EmailMessage): Promise<EmailSendResult>;
};

const TIMEOUT_MS = 10_000;
const RESEND_URL = 'https://api.resend.com/emails';

/** `'Name <a@b.co>'` or `'a@b.co'`. */
export function parseAddress(value: string): { name?: string; address: string } | null {
  const named = /^\s*"?([^"<>]*?)"?\s*<([^<>\s]+)>\s*$/.exec(value);
  const address = named ? named[2] : value.trim();
  if (!address || !isEmailAddress(address)) return null;
  const name = named?.[1]?.trim();
  return name ? { name, address } : { address };
}

async function post(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  errorOf: (status: number, json: unknown) => string,
): Promise<EmailSendResult> {
  let res: Response;
  try {
    res = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const reason =
      err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'unreachable';
    return { ok: false, retry: true, reason };
  }
  if (res.ok) return { ok: true };
  const json = await res.json().catch(() => null);
  return {
    ok: false,
    retry: res.status === 429 || res.status >= 500,
    reason: `HTTP ${res.status}${errorOf(res.status, json)}`,
  };
}

export function resendTransport(opts: { apiKey: string; fetch?: typeof fetch }): EmailTransport {
  const fetcher = opts.fetch ?? fetch;
  return {
    name: 'Resend',
    send: (message) =>
      post(
        fetcher,
        RESEND_URL,
        { authorization: `Bearer ${opts.apiKey}`, 'idempotency-key': message.idempotencyKey },
        {
          from: message.from,
          to: message.to,
          reply_to: message.replyTo,
          subject: message.subject,
          text: message.text,
          html: message.html,
        },
        // Resend's `name` is a fixed code; its message can quote an address.
        (_status, json) => {
          const name = (json as { name?: unknown } | null)?.name;
          return typeof name === 'string' ? ` ${name}` : '';
        },
      ),
  };
}

export function cloudflareEmailTransport(opts: {
  accountId: string;
  apiToken: string;
  fetch?: typeof fetch;
}): EmailTransport {
  const fetcher = opts.fetch ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(opts.accountId)}/email/sending/send`;
  return {
    name: 'Cloudflare Email Service',
    async send(message) {
      const result = await post(
        fetcher,
        url,
        { authorization: `Bearer ${opts.apiToken}` },
        {
          from: parseAddress(message.from) ?? message.from,
          to: message.to,
          reply_to: message.replyTo,
          subject: message.subject,
          text: message.text,
          html: message.html,
        },
        (_status, json) => {
          const errors = (json as { errors?: Array<{ message?: unknown }> } | null)?.errors;
          const code = errors?.[0]?.message;
          return typeof code === 'string' ? ` ${code}` : '';
        },
      );
      // 409: the domain's setup isn't finished yet; nothing was sent.
      if (!result.ok && result.reason.startsWith('HTTP 409')) return { ...result, retry: true };
      return result;
    },
  };
}

/**
 * The transport the environment configures: `OPEN_FORM_RESEND_API_KEY`, or
 * `OPEN_FORM_CLOUDFLARE_ACCOUNT_ID` with `OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN`.
 */
export function emailTransportFromEnv(
  env: Record<string, string | undefined>,
  fetcher?: typeof fetch,
): EmailTransport | undefined {
  const resendKey = env.OPEN_FORM_RESEND_API_KEY;
  const accountId = env.OPEN_FORM_CLOUDFLARE_ACCOUNT_ID;
  const apiToken = env.OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN;
  if (resendKey && (accountId || apiToken)) {
    throw new Error(
      'Set either OPEN_FORM_RESEND_API_KEY or OPEN_FORM_CLOUDFLARE_ACCOUNT_ID and OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN, not both.',
    );
  }
  if (resendKey) return resendTransport({ apiKey: resendKey, fetch: fetcher });
  if (accountId || apiToken) {
    if (!accountId || !apiToken) {
      throw new Error(
        'Cloudflare Email Service needs both OPEN_FORM_CLOUDFLARE_ACCOUNT_ID and OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN.',
      );
    }
    return cloudflareEmailTransport({ accountId, apiToken, fetch: fetcher });
  }
  return undefined;
}

const isFieldRef = (value: unknown): value is EmailFieldRef =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as EmailFieldRef).field === 'string';

export function emailProblems(email: OpenFormConfig['email']): string[] {
  if (email === undefined) return [];
  const problems: string[] = [];
  const address = (value: unknown, where: string) => {
    if (typeof value !== 'string' || !parseAddress(value)) {
      problems.push(`${where} must be an email address, like 'Name <you@example.com>'.`);
    }
  };
  address(email.from, 'email.from');
  if (email.replyTo !== undefined) address(email.replyTo, 'email.replyTo');
  if (!Array.isArray(email.messages) || email.messages.length === 0) {
    problems.push('email.messages must list at least one message.');
    return problems;
  }
  for (const [index, message] of email.messages.entries()) {
    const where = `email.messages[${index}]`;
    if (isFieldRef(message.to)) {
      if (!message.to.field) problems.push(`${where}.to.field must name an email field.`);
    } else {
      const list = Array.isArray(message.to) ? message.to : [message.to];
      if (list.length === 0) problems.push(`${where}.to must name at least one address.`);
      for (const [i, to] of list.entries()) {
        address(to, Array.isArray(message.to) ? `${where}.to[${i}]` : `${where}.to`);
      }
    }
    if (message.from !== undefined) address(message.from, `${where}.from`);
    if (message.replyTo !== undefined && !isFieldRef(message.replyTo)) {
      address(message.replyTo, `${where}.replyTo`);
    }
    if (message.html !== undefined && typeof message.html !== 'function') {
      problems.push(`${where}.html must be a function of the response.`);
    }
  }
  return problems;
}

/** Each answer as `Label: value`, choices by their labels, in the form's order. */
export function answersText(schema: FormSchema, data: Record<string, unknown>): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  // A name can repeat in exclusive <When> branches: the visible one has the right labels.
  for (const field of resolveVisibleFields(schema, data).fields) {
    if (seen.has(field.name)) continue;
    seen.add(field.name);
    const value = data[field.name];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    const label = (option: unknown) =>
      field.options?.find((o) => o.value === option)?.label ?? formatCell(option);
    const text = Array.isArray(value) ? value.map(label).join(', ') : label(value);
    const name = field.label ?? field.name;
    lines.push(text.includes('\n') ? `${name}:\n${text}` : `${name}: ${text}`);
  }
  return lines.join('\n');
}

const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
// A transport's reason could quote an address or an answer, so the log only
// gets a fixed category, an HTTP status, and a provider code it knows.
const RESEND_CODES = new Set([
  'application_error',
  'concurrent_idempotent_requests',
  'daily_quota_exceeded',
  'internal_server_error',
  'invalid_api_key',
  'invalid_attachment',
  'invalid_from_address',
  'invalid_idempotency_key',
  'invalid_idempotent_request',
  'invalid_parameter',
  'invalid_region',
  'method_not_allowed',
  'missing_api_key',
  'missing_required_field',
  'monthly_quota_exceeded',
  'not_found',
  'rate_limit_exceeded',
  'restricted_api_key',
  'security_error',
  'validation_error',
]);
const CLOUDFLARE_CODES = new Set([
  'email.sending.error.authentication.bad_token_type',
  'email.sending.error.authentication.forbidden',
  'email.sending.error.authentication.not_entitled',
  'email.sending.error.authentication.unauthorized',
  'email.sending.error.authentication.upstream',
  'email.sending.error.email.account_suspended',
  'email.sending.error.email.invalid',
  'email.sending.error.email.no_content_length',
  'email.sending.error.email.recipient_plan_restricted',
  'email.sending.error.email.recipient_suppressed',
  'email.sending.error.email.sender_not_configured',
  'email.sending.error.email.sending_disabled',
  'email.sending.error.email.sending_not_ready',
  'email.sending.error.email.too_big',
  'email.sending.error.internal_server',
  'email.sending.error.invalid_request_schema',
  'email.sending.error.not_found',
  'email.sending.error.not_implemented',
  'email.sending.error.throttled',
]);
function loggable(reason: string): string {
  if (reason === 'timed out' || reason === 'unreachable') return reason;
  const match = /^(HTTP \d{3})(?: (.+))?$/.exec(reason);
  if (!match) return 'failed';
  const [, status, code] = match;
  return code && (RESEND_CODES.has(code) || CLOUDFLARE_CODES.has(code))
    ? `${status} ${code}`
    : (status as string);
}

export type EmailSender = {
  /** Settles once every email has been sent or given up on; never rejects. */
  send(form: { id: string; schema: FormSchema }, submission: StoredSubmission): Promise<void>;
};

export function createEmailSender(opts: {
  email?: OpenFormConfig['email'];
  transport?: EmailTransport;
  locale?: Locale;
  retryDelays?: readonly number[];
}): EmailSender {
  const email = opts.email;
  const problems = emailProblems(email);
  if (problems.length) throw new Error(`Invalid email:\n  - ${problems.join('\n  - ')}`);
  const transport = opts.transport;
  if (email && !transport) {
    console.warn(
      '[open-form] email is configured but no provider is: set OPEN_FORM_RESEND_API_KEY, or OPEN_FORM_CLOUDFLARE_ACCOUNT_ID and OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN. No email is sent.',
    );
  }
  const delays = opts.retryDelays ?? WEBHOOK_RETRY_DELAYS;

  async function deliver(message: EmailMessage, label: string): Promise<void> {
    if (!transport) return;
    for (const [attempt, delay] of delays.entries()) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay * 1000));
      let result: EmailSendResult;
      try {
        result = await transport.send(message);
      } catch {
        result = { ok: false, retry: true, reason: 'failed' };
      }
      if (result.ok) return;
      const next = result.retry ? delays[attempt + 1] : undefined;
      // Never the addresses or the content: both are personal data.
      console.warn(
        `[open-form] ${transport.name} couldn't send ${label} (attempt ${attempt + 1}/${delays.length}): ${loggable(result.reason)}${
          next === undefined ? '; giving up.' : `; retrying in ${next}s.`
        }`,
      );
      if (next === undefined) return;
    }
  }

  function build(
    rule: EmailMessageConfig,
    index: number,
    form: { id: string; schema: FormSchema },
    submission: StoredSubmission,
  ): EmailMessage | null {
    if (!email) return null;
    const label = `email.messages[${index}] for ${form.id} #${submission.number}`;
    const answerAddress = (ref: EmailFieldRef): string | null => {
      const field = form.schema.fields.find((f) => f.name === ref.field);
      if (field?.type !== 'email') {
        console.warn(
          `[open-form] Skipped ${label}: ${ref.field} isn't an email field of the form.`,
        );
        return null;
      }
      const value = submission.data[ref.field];
      return typeof value === 'string' && isEmailAddress(value) ? value : null;
    };

    const toRespondent = isFieldRef(rule.to);
    let to: string[];
    if (isFieldRef(rule.to)) {
      const address = answerAddress(rule.to);
      if (!address) return null;
      to = [address];
    } else {
      to = Array.isArray(rule.to) ? rule.to : [rule.to];
    }
    let replyTo = email.replyTo;
    if (isFieldRef(rule.replyTo)) replyTo = answerAddress(rule.replyTo) ?? replyTo;
    else if (rule.replyTo) replyTo = rule.replyTo;

    const locale: Locale = isLocale(submission.locale) ? submission.locale : (opts.locale ?? 'en');
    const messages = getMessages(locale);
    const title = form.schema.title ?? form.id;
    const ctx: EmailContext = {
      form: { id: form.id, title: form.schema.title },
      submission: {
        id: submission.id,
        number: submission.number,
        createdAt: submission.createdAt,
        locale: submission.locale ?? null,
        data: submission.data,
      },
      answersText: answersText(form.schema, submission.data),
    };
    const write = (text: EmailText | undefined, fallback: string) =>
      text === undefined ? fallback : typeof text === 'function' ? text(ctx) : text;
    const vars = { title, number: submission.number };
    const subject = write(
      rule.subject,
      format(toRespondent ? messages.emailConfirmSubject : messages.emailNotifySubject, vars),
    );
    const text = write(
      rule.text,
      toRespondent ? format(messages.emailConfirmText, vars) : ctx.answersText,
    );
    return {
      from: rule.from ?? email.from,
      to,
      replyTo,
      subject: oneLine(subject),
      text,
      html: rule.html?.(ctx),
      idempotencyKey: `open-form-${submission.id}-${index}`,
    };
  }

  return {
    async send(form, submission) {
      if (!email || !transport) return;
      const jobs = email.messages.map(async (rule, index) => {
        if (rule.forms && !rule.forms.includes(form.id)) return;
        const label = `email.messages[${index}] for ${form.id} #${submission.number}`;
        let message: EmailMessage | null;
        try {
          message = build(rule, index, form, submission);
        } catch (err) {
          console.warn(
            `[open-form] Skipped ${label}: its subject, text or html threw (${err instanceof Error ? err.name : 'error'}).`,
          );
          return;
        }
        if (message) await deliver(message, label);
      });
      await Promise.all(jobs.map((job) => job.catch(() => {})));
    },
  };
}
