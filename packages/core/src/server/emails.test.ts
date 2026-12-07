import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FormSchema, type OpenFormConfig, schemaVersion } from '../schema/index.ts';
import { createMemoryStorage, type StoredSubmission } from '../storage/index.ts';
import {
  answersText,
  cloudflareEmailTransport,
  createEmailSender,
  type EmailMessage,
  type EmailTransport,
  emailProblems,
  emailTransportFromEnv,
  parseAddress,
  resendTransport,
} from './emails.ts';
import { createOpenFormHandler } from './handler.ts';

const ORIGIN = 'http://localhost:3000';

const schema: FormSchema = {
  id: 'rsvp',
  title: 'RSVP',
  pages: [{ index: 0, when: [] }],
  fields: [
    { name: 'name', type: 'text', label: 'Name', page: 0, when: [] },
    { name: 'email', type: 'email', label: 'Email', page: 0, when: [], required: true },
    {
      name: 'diet',
      type: 'checkbox-group',
      label: 'Diet',
      page: 0,
      when: [],
      options: [
        { value: 'vegan', label: 'Vegan' },
        { value: 'nuts', label: 'No nuts' },
      ],
    },
    { name: 'note', type: 'textarea', label: 'Note', page: 0, when: [] },
  ],
};

function outbox() {
  const sent: EmailMessage[] = [];
  const transport: EmailTransport = {
    name: 'Test',
    send: async (message) => {
      sent.push(message);
      return { ok: true };
    },
  };
  return { sent, transport };
}

function handlerWith(email: OpenFormConfig['email'], transport: EmailTransport) {
  const pending: Promise<unknown>[] = [];
  const handle = createOpenFormHandler({
    registry: {
      list: async () => ['rsvp'],
      load: async (id) =>
        id === 'rsvp'
          ? { id, schema, version: schemaVersion(schema), config: {}, validators: new Map() }
          : null,
    },
    storage: createMemoryStorage(),
    secret: 'test-secret-0123456789abcdef',
    config: { email, protection: { minimumCompletionTime: false, rateLimit: false } },
    emailTransport: transport,
    waitUntil: (promise) => pending.push(promise),
  });
  const submit = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    handle(
      new Request(`${ORIGIN}/api/forms/rsvp/submissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ data, locale: 'en', ...extra }),
      }),
    );
  return { submit, settled: () => Promise.all(pending) };
}

const submission = (data: Record<string, unknown>): StoredSubmission =>
  ({
    id: 'sub_1',
    formId: 'rsvp',
    number: 7,
    createdAt: '2026-12-07T08:00:00.000Z',
    locale: 'en',
    data,
  }) as StoredSubmission;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

describe('email config', () => {
  it('accepts named and bare addresses', () => {
    expect(parseAddress('Meetup <rsvp@example.com>')).toEqual({
      name: 'Meetup',
      address: 'rsvp@example.com',
    });
    expect(parseAddress('"Meetup Team" <rsvp@example.com>')?.name).toBe('Meetup Team');
    expect(parseAddress('rsvp@example.com')).toEqual({ address: 'rsvp@example.com' });
    expect(parseAddress('Meetup')).toBeNull();
  });

  it('names every problem', () => {
    expect(
      emailProblems({
        from: 'nobody',
        messages: [
          { to: [] },
          { to: 'not-an-address' },
          { to: { field: '' } },
          { to: 'a@b.co', replyTo: 'nope', html: 'x' as never },
        ],
      }),
    ).toEqual([
      "email.from must be an email address, like 'Name <you@example.com>'.",
      'email.messages[0].to must name at least one address.',
      "email.messages[1].to must be an email address, like 'Name <you@example.com>'.",
      'email.messages[2].to.field must name an email field.',
      "email.messages[3].replyTo must be an email address, like 'Name <you@example.com>'.",
      'email.messages[3].html must be a function of the response.',
    ]);
    expect(emailProblems({ from: 'a@b.co', messages: [] })).toEqual([
      'email.messages must list at least one message.',
    ]);
    expect(() => createEmailSender({ email: { from: 'x', messages: [{ to: 'a@b.co' }] } })).toThrow(
      /Invalid email/,
    );
  });

  it('picks the provider from the environment', () => {
    expect(emailTransportFromEnv({})).toBeUndefined();
    expect(emailTransportFromEnv({ OPEN_FORM_RESEND_API_KEY: 're_1' })?.name).toBe('Resend');
    expect(
      emailTransportFromEnv({
        OPEN_FORM_CLOUDFLARE_ACCOUNT_ID: 'acc',
        OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN: 'tok',
      })?.name,
    ).toBe('Cloudflare Email Service');
    expect(() => emailTransportFromEnv({ OPEN_FORM_CLOUDFLARE_ACCOUNT_ID: 'acc' })).toThrow(
      /needs both/,
    );
    expect(() =>
      emailTransportFromEnv({
        OPEN_FORM_RESEND_API_KEY: 're_1',
        OPEN_FORM_CLOUDFLARE_ACCOUNT_ID: 'acc',
      }),
    ).toThrow(/not both/);
  });

  it('warns when email is configured without a provider', () => {
    createEmailSender({ email: { from: 'a@b.co', messages: [{ to: 'c@d.co' }] } });
    expect(warn.mock.calls.flat().join(' ')).toContain('OPEN_FORM_RESEND_API_KEY');
  });
});

describe('providers', () => {
  const message: EmailMessage = {
    from: 'Meetup <rsvp@example.com>',
    to: ['amy@example.com'],
    replyTo: 'host@example.com',
    subject: 'Hi',
    text: 'Body',
    idempotencyKey: 'open-form-sub_1-0',
  };

  function recorder(response: () => Response) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return response();
    }) as unknown as typeof fetch;
    return { calls, fetch: fetchMock };
  }

  it('posts to Resend with an idempotency key', async () => {
    const { calls, fetch } = recorder(() => Response.json({ id: 'e_1' }));
    const result = await resendTransport({ apiKey: 're_key', fetch }).send(message);
    expect(result).toEqual({ ok: true });
    const { url, init } = calls[0] as (typeof calls)[number];
    expect(url).toBe('https://api.resend.com/emails');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer re_key');
    expect(headers['idempotency-key']).toBe('open-form-sub_1-0');
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'Meetup <rsvp@example.com>',
      to: ['amy@example.com'],
      reply_to: 'host@example.com',
      subject: 'Hi',
      text: 'Body',
    });
  });

  it('retries Resend rate limits but not rejected requests', async () => {
    const limited = recorder(() =>
      Response.json({ name: 'rate_limit_exceeded', message: 'x' }, { status: 429 }),
    );
    expect(await resendTransport({ apiKey: 'k', fetch: limited.fetch }).send(message)).toEqual({
      ok: false,
      retry: true,
      reason: 'HTTP 429 rate_limit_exceeded',
    });
    const invalid = recorder(() =>
      Response.json({ name: 'validation_error', message: 'amy@example.com' }, { status: 422 }),
    );
    const result = await resendTransport({ apiKey: 'k', fetch: invalid.fetch }).send(message);
    expect(result).toEqual({ ok: false, retry: false, reason: 'HTTP 422 validation_error' });
  });

  it('posts to Cloudflare Email Service with the sender split into name and address', async () => {
    const { calls, fetch } = recorder(() =>
      Response.json({ success: true, result: { message_id: '<m@x>' } }),
    );
    const transport = cloudflareEmailTransport({ accountId: 'acc_1', apiToken: 'cf_tok', fetch });
    expect(await transport.send(message)).toEqual({ ok: true });
    const { url, init } = calls[0] as (typeof calls)[number];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc_1/email/sending/send');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer cf_tok');
    expect(JSON.parse(init.body as string)).toMatchObject({
      from: { name: 'Meetup', address: 'rsvp@example.com' },
      to: ['amy@example.com'],
      reply_to: 'host@example.com',
    });
  });

  it('retries Cloudflare while the domain is still being set up', async () => {
    const { fetch } = recorder(() =>
      Response.json(
        {
          success: false,
          errors: [{ code: 10206, message: 'email.sending.error.email.sending_not_ready' }],
        },
        { status: 409 },
      ),
    );
    const result = await cloudflareEmailTransport({ accountId: 'a', apiToken: 't', fetch }).send(
      message,
    );
    expect(result).toEqual({
      ok: false,
      retry: true,
      reason: 'HTTP 409 email.sending.error.email.sending_not_ready',
    });
  });
});

describe('emails for new responses', () => {
  const data = {
    name: 'Amy',
    email: 'amy@example.com',
    diet: ['vegan', 'nuts'],
    note: 'Line one\nLine two',
  };

  it('lists answers by label, choices by their labels', () => {
    expect(answersText(schema, data)).toBe(
      'Name: Amy\nEmail: amy@example.com\nDiet: Vegan, No nuts\nNote:\nLine one\nLine two',
    );
  });

  it('labels a repeated name by the branch that was shown', () => {
    const plan = (when: unknown[], label: string) => ({
      name: 'plan',
      type: 'radio' as const,
      label: 'Plan',
      page: 0,
      when: when as never,
      options: [{ value: 'a', label }],
    });
    const branched: FormSchema = {
      ...schema,
      fields: [
        { name: 'tier', type: 'text', page: 0, when: [] },
        plan([{ field: 'tier', equals: 'basic' }], 'Basic'),
        plan([{ field: 'tier', equals: 'gold' }], 'Gold'),
      ],
    };
    expect(answersText(branched, { tier: 'gold', plan: 'a' })).toBe('tier: gold\nPlan: Gold');
  });

  it.each([
    'Recipient amy@example.com was rejected',
    'Diagnosis cancer',
    'HTTP 400 Diagnosis cancer',
    'HTTP 400 cancer',
    'HTTP 400 email.sending.error.cancer',
  ])("keeps a custom transport's free-text reason out of the log: %s", async (reason) => {
    const send = vi.fn(async () => ({ ok: false as const, retry: false, reason }));
    const sender = createEmailSender({
      transport: { name: 'Test', send },
      email: { from: 'rsvp@example.com', messages: [{ to: { field: 'email' } }] },
    });
    await sender.send({ id: 'rsvp', schema }, submission(data));
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toMatch(/\(attempt 1\/5\): (failed|HTTP 400); giving up\./);
    expect(logged).not.toContain(reason.replace(/^HTTP 400 /, ''));
  });

  it.each([
    'HTTP 422 validation_error',
    'HTTP 403 email.sending.error.email.sender_not_configured',
  ])('keeps a known provider code in the log: %s', async (reason) => {
    const send = vi.fn(async () => ({ ok: false as const, retry: false, reason }));
    const sender = createEmailSender({
      transport: { name: 'Test', send },
      email: { from: 'rsvp@example.com', messages: [{ to: 'host@example.com' }] },
    });
    await sender.send({ id: 'rsvp', schema }, submission(data));
    expect(warn.mock.calls.flat().join(' ')).toContain(`(attempt 1/5): ${reason}; giving up.`);
  });

  it('notifies the organizer and confirms to the respondent', async () => {
    const { sent, transport } = outbox();
    const { submit, settled } = handlerWith(
      {
        from: 'Meetup <rsvp@example.com>',
        messages: [
          { to: 'host@example.com', replyTo: { field: 'email' } },
          { to: { field: 'email' } },
        ],
      },
      transport,
    );
    expect((await submit(data)).status).toBe(201);
    await settled();

    expect(sent).toHaveLength(2);
    const [notice, confirmation] = sent as [EmailMessage, EmailMessage];
    expect(notice).toMatchObject({
      from: 'Meetup <rsvp@example.com>',
      to: ['host@example.com'],
      replyTo: 'amy@example.com',
      subject: 'New response #1: RSVP',
    });
    expect(notice.text).toContain('Diet: Vegan, No nuts');
    expect(confirmation).toMatchObject({
      to: ['amy@example.com'],
      subject: 'We received your response: RSVP',
      text: 'Thanks! We received your response to RSVP.',
    });
    expect(confirmation.text).not.toContain('Line one');
    expect(notice.idempotencyKey).not.toBe(confirmation.idempotencyKey);
  });

  it('writes in the language the respondent used', async () => {
    const { sent, transport } = outbox();
    const sender = createEmailSender({
      transport,
      email: { from: 'rsvp@example.com', messages: [{ to: { field: 'email' } }] },
    });
    await sender.send({ id: 'rsvp', schema }, { ...submission(data), locale: 'zh-TW' });
    expect(sent[0]?.subject).toBe('已收到你的回覆：RSVP');
  });

  it('only sends for the forms a message lists', async () => {
    const { sent, transport } = outbox();
    const { submit, settled } = handlerWith(
      {
        from: 'rsvp@example.com',
        messages: [
          { to: 'a@example.com', forms: ['other'] },
          { to: 'b@example.com', forms: ['rsvp'] },
        ],
      },
      transport,
    );
    await submit(data);
    await settled();
    expect(sent.map((m) => m.to)).toEqual([['b@example.com']]);
  });

  it('sends nothing for a honeypot submission', async () => {
    const { sent, transport } = outbox();
    const { submit, settled } = handlerWith(
      { from: 'rsvp@example.com', messages: [{ to: 'host@example.com' }] },
      transport,
    );
    expect((await submit(data, { hp: 'bot' })).status).toBe(201);
    await settled();
    expect(sent).toHaveLength(0);
  });

  it('uses custom subjects and bodies, on one line for the subject', async () => {
    const { sent, transport } = outbox();
    const sender = createEmailSender({
      transport,
      email: {
        from: 'rsvp@example.com',
        messages: [
          {
            to: { field: 'email' },
            subject: ({ submission }) => `See you, ${submission.data.name}\r\nBcc: x@y.z`,
            text: ({ answersText: answers }) => `Your answers:\n${answers}`,
            html: ({ form }) => `<p>${form.title}</p>`,
          },
        ],
      },
    });
    await sender.send({ id: 'rsvp', schema }, submission(data));
    expect(sent[0]).toMatchObject({
      subject: 'See you, Amy Bcc: x@y.z',
      html: '<p>RSVP</p>',
      idempotencyKey: 'open-form-sub_1-0',
    });
    expect(sent[0]?.text).toMatch(/^Your answers:\nName: Amy/);
  });

  it('skips a respondent email when the field is not an email field', async () => {
    const { sent, transport } = outbox();
    const sender = createEmailSender({
      transport,
      email: { from: 'rsvp@example.com', messages: [{ to: { field: 'name' } }] },
    });
    await sender.send({ id: 'rsvp', schema }, submission(data));
    expect(sent).toHaveLength(0);
    expect(warn.mock.calls.flat().join(' ')).toContain("name isn't an email field");
  });

  it('retries a failed send and logs no personal data', async () => {
    const results = [
      { ok: false, retry: true, reason: 'HTTP 500' } as const,
      { ok: true } as const,
    ];
    const send = vi.fn(async () => results.shift() ?? { ok: true as const });
    const sender = createEmailSender({
      transport: { name: 'Test', send },
      retryDelays: [0, 0.01, 0.01],
      email: { from: 'rsvp@example.com', messages: [{ to: { field: 'email' } }] },
    });
    await sender.send({ id: 'rsvp', schema }, submission(data));
    expect(send).toHaveBeenCalledTimes(2);
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain("Test couldn't send email.messages[0] for rsvp #7 (attempt 1/3)");
    expect(logged).not.toContain('amy@example.com');
  });

  it('gives up at once on a send the provider rejects', async () => {
    const send = vi.fn(async () => ({ ok: false as const, retry: false, reason: 'HTTP 403' }));
    const sender = createEmailSender({
      transport: { name: 'Test', send },
      retryDelays: [0, 0.01],
      email: { from: 'rsvp@example.com', messages: [{ to: 'host@example.com' }] },
    });
    await sender.send({ id: 'rsvp', schema }, submission(data));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
