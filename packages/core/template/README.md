# Forms

Built with Open Form — your agent writes the questions and logic, Open Form handles the runtime, validation, submissions, storage and responses.

```bash
pnpm dev        # Studio at http://localhost:3000/studio
pnpm build      # production build
pnpm start      # serve forms + API + SQLite
```

- Forms live in `forms/<id>/index.tsx` and are served at `/f/<id>`.
- Responses are stored in `.open-form/open-form.db` (SQLite, gitignored), or in Postgres when `OPEN_FORM_DATABASE_URL` is set.
- Export: `pnpm exec open-form responses export <id> -o responses.xlsx` (or `.csv`, `.json`).
- Each form owns its look in `forms/<id>/theme/`: its tokens, plus the CSS and components it needs. `pnpm exec open-form create <id>` starts it with the default look; your agent writes the rest, and Studio's preview has **Adjust** for colors, fonts and shape. No other form changes.
- `themes/` holds your reference themes for new forms — browse them in Studio → Themes. Ask your agent for one (`create-theme`) when a look should carry over to more forms. Forms never import them, so changing a theme there never changes a form.

## Deploying

`open-form start` needs a persistent disk for `.open-form/` (VPS, Docker, Railway / Fly.io with a volume), or responses in [Postgres](https://open-form.build/docs/deploy/postgres) (`OPEN_FORM_DATABASE_URL`, plus the `pg` package). Step-by-step guides: [Docker](https://open-form.build/docs/deploy/docker), [Railway](https://open-form.build/docs/deploy/railway). On [Vercel](https://open-form.build/docs/deploy/vercel) the project runs as a function instead of `open-form start`, with responses in Postgres. It reads these variables from the environment, or from a `.env` file in this folder (the environment wins).

| Variable | Purpose |
| --- | --- |
| `PORT` | Port to listen on (default: `port` in `open-form.config.ts`, else 3000) |
| `HOST` | Address to bind (default `0.0.0.0`) |
| `OPEN_FORM_ADMIN_PASSWORD` | Enables Studio in production; a password you choose and sign in with. At least 16 characters with at least 8 different ones, not one word or pattern repeated — a passphrase of a few words works |
| `OPEN_FORM_DATABASE_URL` | Postgres connection string; responses go there instead of SQLite. Keep it in `.env` or your host's settings, never in `open-form.config.ts` |
| `OPEN_FORM_DB` | SQLite file path (default: `storage.path` in `open-form.config.ts`, else `.open-form/open-form.db`) |
| `OPEN_FORM_SECRET` | Signs form tokens and Studio sessions; at least 16 characters (default: generated into a `secret` file next to the database) |
| `OPEN_FORM_WEBHOOK_SECRET` | Signs `webhooks` deliveries ([Standard Webhooks](https://www.standardwebhooks.com)); base64, optionally prefixed `whsec_` |
| `OPEN_FORM_RESEND_API_KEY` | Sends `email` (confirmations, organizer notices) through Resend |
| `OPEN_FORM_CLOUDFLARE_ACCOUNT_ID`, `OPEN_FORM_CLOUDFLARE_EMAIL_TOKEN` | Send `email` through Cloudflare Email Service instead; set both |
| `OPEN_FORM_TURNSTILE_SECRET` | Verifies Cloudflare Turnstile tokens for forms with `protection.turnstile`; without it those forms refuse responses |
| `OPEN_FORM_TURNSTILE_SITE_KEY` | The Turnstile site key for `turnstile: true` and Studio's Turnstile switch |
| `OPEN_FORM_TRUST_PROXY` | Number of reverse proxies in front of the server (usually `1`), or `true` for one, so rate limits and sign-in attempts count each visitor. `trustProxy` in `open-form.config.ts` wins over it |
| `OPEN_FORM_SECURE_COOKIES` | With a trusted proxy, cookies are always marked `Secure`; `0` marks them `Secure` only for requests made over HTTPS |

Put the server behind HTTPS (a reverse proxy or your platform's TLS). Forms and Studio work behind a proxy that ends TLS without any setting, and cookies are marked `Secure` whenever the browser is on HTTPS. Still set `OPEN_FORM_TRUST_PROXY` to the number of proxies: without it every visitor shares the proxy's address, so one person can use up a form's rate limit or lock everyone out of Studio sign-in. Never set it higher than the real number of proxies, or clients can pick their own IP (the server warns once if requests carry `X-Forwarded-For` without it). Changing `OPEN_FORM_ADMIN_PASSWORD` signs everyone out of Studio.
