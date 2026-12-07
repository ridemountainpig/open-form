import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { forwardedAddress, parseTrustProxy } from '../node/http.ts';
import { resolveDatabasePath, resolveSecret, secretPath } from '../node/secret.ts';
import {
  createEntryRegistry,
  inlineScriptHashes,
  pageHeaders,
  pageRoute,
  type ServerEntry,
} from '../node/server.ts';
import { openStorage, POSTGRES_RE, resolveStorage, type StorageTarget } from '../node/storage.ts';
import { type OpenFormConfig, studioProblem } from '../schema/index.ts';
import {
  adminPasswordProblem,
  createOpenFormHandler,
  emailTransportFromEnv,
  type OpenFormHandler,
  type StorageAdapter,
} from '../server/index.ts';

export type OpenFormAppOptions = {
  /** Project root: where `open-form.config.ts` and `dist/` live. Default `process.cwd()`. */
  root?: string;
  /** `open-form build` output directory. Default `dist`. */
  outDir?: string;
  /** Default: Postgres at `OPEN_FORM_DATABASE_URL` or `storage.url`. */
  storage?: StorageAdapter;
  /** Default: `OPEN_FORM_SECRET`. */
  secret?: string;
  /** Keep webhook deliveries alive after the response: `waitUntil` from `@vercel/functions`. */
  waitUntil?: (promise: Promise<unknown>) => void;
};

export type OpenFormApp = { fetch(request: Request): Promise<Response> };

const DOCS = 'https://open-form.build/docs/deploy/vercel';

const errorCode = (err: unknown) =>
  (err as NodeJS.ErrnoException | undefined)?.code ?? (err instanceof Error ? err.message : err);

/** What Neon and Supabase from the Vercel Marketplace set, pooled first. */
const MARKETPLACE_URLS = ['POSTGRES_URL', 'DATABASE_URL'] as const;

/**
 * Like `open-form start`, then the Marketplace's variables when nothing else
 * picked a database: functions have no disk, so default SQLite can never work here.
 */
export function resolveVercelStorage(root: string, config: OpenFormConfig = {}): StorageTarget {
  const target = resolveStorage(root, config);
  if (target.kind !== 'sqlite' || target.source !== 'default') return target;
  for (const source of MARKETPLACE_URLS) {
    const url = process.env[source]?.trim();
    if (url && POSTGRES_RE.test(url)) return { kind: 'postgres', url, source };
  }
  return target;
}

type App = {
  handler: OpenFormHandler;
  indexHtml: string;
  scriptHashes: string[];
  studio: boolean;
  /** Why Studio is off although an admin password is set. */
  studioOff?: string;
  config: ServerEntry['config'];
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function studioOffPage(reason: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Studio is off</title></head><body style="font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1rem"><h1 style="font-size:1.25rem">Studio is off</h1><p>${escapeHtml(reason)}</p><p>Change it in the Vercel project's environment variables and deploy again. Forms keep taking responses meanwhile.</p></body></html>`;
}

/**
 * A whole Open Form project as one Vercel Function: `export default createOpenFormApp()`
 * in `api/index.ts`. It answers the API and the page shells; Vercel serves
 * `dist/client` itself and rewrites every other path here.
 */
export function createOpenFormApp(opts: OpenFormAppOptions = {}): OpenFormApp {
  const root = path.resolve(opts.root ?? process.cwd());
  const outDir = path.resolve(root, opts.outDir ?? 'dist');
  const entryFile = path.join(outDir, 'server', 'entry.js');
  const indexFile = path.join(outDir, 'client', 'index.html');

  const setUp = async (): Promise<App> => {
    if (!existsSync(entryFile) || !existsSync(indexFile)) {
      throw new Error(
        `No production build at ${path.relative(root, outDir) || '.'}. Run \`open-form build\` as the build command, and add "includeFiles": "dist/**" to the function in vercel.json (${DOCS}).`,
      );
    }
    const entry = (await import(/* @vite-ignore */ pathToFileURL(entryFile).href)) as ServerEntry;
    const config = entry.config ?? {};
    let adminPassword = process.env.OPEN_FORM_ADMIN_PASSWORD || undefined;
    const passwordProblem = adminPassword && adminPasswordProblem(adminPassword);
    // A bad admin password turns Studio off, not the forms respondents are filling in.
    const studioOff = passwordProblem ? `OPEN_FORM_ADMIN_PASSWORD: ${passwordProblem}` : undefined;
    if (studioOff) {
      console.error(`[open-form] Studio is off. ${studioOff}`);
      adminPassword = undefined;
    }
    const studioConfigProblem = studioProblem(config.studio);
    if (studioConfigProblem) throw new Error(`open-form.config.ts: ${studioConfigProblem}`);
    const publicStudio = config.studio?.public === 'read-only';
    const trustProxy = config.trustProxy ?? parseTrustProxy(process.env.OPEN_FORM_TRUST_PROXY) ?? 1;

    const emailTransport = emailTransportFromEnv(process.env);
    const target = resolveVercelStorage(root, config);
    let storage = opts.storage;
    if (!storage) {
      try {
        storage = await openStorage(target);
      } catch (err) {
        throw new Error(
          target.kind === 'sqlite'
            ? `Couldn't open the SQLite database at ${target.path} (${errorCode(err)}). Vercel has no persistent disk: set OPEN_FORM_DATABASE_URL to a Postgres database, or add one from the Vercel Marketplace (${DOCS}).`
            : `${target.source}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    let secret = opts.secret;
    if (!secret) {
      const databasePath = resolveDatabasePath(root, config.storage?.path);
      try {
        secret = resolveSecret(root, databasePath);
      } catch (err) {
        throw new Error(
          `Couldn't create the signing secret at ${secretPath(databasePath)} (${errorCode(err)}). Set OPEN_FORM_SECRET (${DOCS}).`,
        );
      }
    }

    const handler = createOpenFormHandler({
      registry: createEntryRegistry(entry),
      storage,
      config,
      secret,
      adminAuth: adminPassword ? { password: adminPassword } : undefined,
      publicStudio: publicStudio ? 'read-only' : undefined,
      webhookSecret: process.env.OPEN_FORM_WEBHOOK_SECRET || undefined,
      emailTransport,
      turnstileSecret: process.env.OPEN_FORM_TURNSTILE_SECRET || undefined,
      turnstileSiteKey: process.env.OPEN_FORM_TURNSTILE_SITE_KEY || undefined,
      waitUntil: opts.waitUntil,
      clientAddress: (request) =>
        forwardedAddress(request.headers.get('x-forwarded-for'), trustProxy),
    });
    const indexHtml = await readFile(indexFile, 'utf8');
    return {
      handler,
      indexHtml,
      scriptHashes: inlineScriptHashes(indexHtml),
      studio: Boolean(adminPassword) || publicStudio,
      studioOff: publicStudio ? undefined : studioOff,
      config,
    };
  };

  let app: Promise<App> | undefined;
  const current = () => {
    app ??= setUp().catch((err) => {
      app = undefined;
      throw err;
    });
    return app;
  };

  return {
    async fetch(request) {
      const { handler, indexHtml, scriptHashes, studio, studioOff, config } = await current();
      const url = new URL(request.url);
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return handler(request);
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405 });
      }
      const route = pageRoute(url.pathname, { studio: studio || Boolean(studioOff) });
      if (studioOff && 'page' in route && route.page === 'studio') {
        return new Response(request.method === 'HEAD' ? null : studioOffPage(studioOff), {
          status: 503,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            ...pageHeaders('studio', config, { https: url.protocol === 'https:' }),
          },
        });
      }
      if ('redirect' in route) {
        return new Response(null, { status: 302, headers: { location: route.redirect } });
      }
      const headers = pageHeaders(route.page, config, {
        scriptHashes,
        https: url.protocol === 'https:',
      });
      return new Response(request.method === 'HEAD' ? null : indexHtml, {
        status: route.status,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          ...headers,
        },
      });
    },
  };
}
