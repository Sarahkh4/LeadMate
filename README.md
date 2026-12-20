# LeadMate

Texts new leads within 60 seconds, qualifies them over SMS with AI, and hands them to a person.
Spec: `D:\Frontend\projects\ai-project-specs\lead-concierge-FRD.md`.

Stack (same as Risen): TanStack Start + React 19, Tailwind v4, Supabase, Bun.

## Setup

1. `bun install`
2. Copy `.env.example` to `.env` and fill in the Supabase values.
3. `bun run db:migrate` creates the tables in your Supabase project.
4. `bun run dev` and open http://localhost:3000

`SMS_MODE=simulate` (the default) means no real texts are ever sent.

## Checks

| Command | What it proves |
|---|---|
| `bun run check:rls` | The database rules keep each organisation's data private (runs offline, no Supabase needed) |
| `bun run check:api-keys` | API keys and phone masking behave |
| `bun run seed:test` | Makes test logins + two test orgs in Supabase |
| `bun run seed:demo [your@email]` | Makes the demo clinic "Bright Smile Dental (demo)": a campaign, an API key and 3 sample leads. Safe to run again; the login and key go in `.demo.json` |
| `bun run check:form-rules` | The public lead form: consent words, field messages, unique form keys, the per-visitor limit |
| `bun run check:rls-live` | The same privacy rules, against your real Supabase project |
| `bun run check:sms-rules` | Texting rules: brand prefix, STOP line, quiet hours, STOP/START/HELP, consent, phone numbers |
| `bun run check:screening-core` / `check:screener-eval` / `check:screener-derive` / `check:screener-formula` | The qualification engine copied from Risen (Risen's own tests) |
| `bun run check:intake-rules` | Lead validation, time zones, opening text, send-time rules, retries, receipts, Telnyx signature |
| `bun run check:m3-live` | End to end against Supabase + the running app (`bun run dev` first): leads in, opening text "sent" (simulated), quiet hours, duplicates, two workers, daily cap, rate limit |
| `bun run check:convo-rules` | The AI reply contract and its checks (links, length, prices, promises, phone numbers), answer types, qualification by code, the prompt's safety rules, STOP/START/HELP texts |
| `bun run check:campaign-editor` | The question editor: validation, translation to the screening engine, script versions |
| `bun run check:m6-rules` | Nudges and closing, dashboard figures, AI spend total, data retention, CSV in and out (runs the real SQL with a pretend clock) |
| `bun run check` | All of the offline checks above in one go |
| `bun run test:e2e` | Browser tests with Playwright (`tests/e2e/`): sign-in, org privacy, roles, team, API keys, the lead webhook, the send queue, rate limit, Telnyx receipts, and the conversation (FRD 14 tests 4-12, 15) against a pretend AI (`tests/e2e/mock-ai.ts`). Starts its own copy of the app on port 3100, always in simulate mode, and cleans up after itself. Report: `bunx playwright show-report` |
| `bun run build` then `E2E_BUILT=1 bunx playwright test` | The same browser tests against the finished build: far less memory than the dev server |
| `bun run test:e2e:real-ai` | Three short conversations with the real AI from `.env` (uses a few free-tier calls) |
| `bun run typecheck` | No type errors |

## Who sees what

The database enforces this, not only the screens (`supabase/migrations/0007_tighten_reads.sql`, tested by `check:rls`):

- Viewers never get a full phone number. `messages.to_e164` is hidden from signed-in users; a new column on `messages` stays hidden until it is granted.
- Agents see only conversations assigned to them or to nobody, with their messages, notes and leads.
- Conversations change only through the server, which checks the role and writes the audit log.

## The AI

- Any OpenAI-compatible provider: `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, `AI_FALLBACK_MODEL`. Set up with Groq (`openai/gpt-oss-120b`, backup `openai/gpt-oss-20b`).
- Every reply is checked by code before it is sent (`src/lib/convo/reply-contract.ts`). A reply that breaks a rule is dropped and the conversation goes to a person.
- Code decides pass / fail / review with the engine copied from Risen; the AI only words the texts and reads the answers.
- Question ids `age`, `bmi` and `state` are reserved (the engine computes them): use e.g. `age_years`.
- Monthly spend cap per org (`orgs.ai_monthly_cap_cents`): over it, or unable to check, conversations go to a person and the AI is not called.

## Sending texts

- `POST /api/public/leads` with `x-api-key`: a new lead (FRD FR-L1).
- Timed jobs, all with `x-cron-secret`. A host must call them once deployed; on this computer run `bun run dev:cron` next to `bun run dev`. Settings shows when each last ran.
  - `POST /api/cron/send-queue` every minute: sends due texts.
  - `POST /api/cron/nudges` every 10 minutes: nudge after 2 h and 24 h without a reply, then close as "no response".
  - `POST /api/cron/retention` daily: deletes leads with no activity for longer than the organisation's retention period. Opt-outs are kept.
- `POST /api/public/webhooks/telnyx`: lead replies (STOP/START/HELP handled by code, then the AI) and delivery receipts. Needs `TELNYX_PUBLIC_KEY`.
- `SMS_MODE=simulate` (default): texts are recorded as `simulated`, never sent, cost nothing.
- Host the app in the same region as the Supabase database (Mumbai, `ap-south-1`): the lead webhook makes two database round trips and must answer in under 500 ms.

Copied or adapted from Risen (FRD section 12): `src/lib/sms/rules.ts` (extract), `src/lib/screening/`, `src/lib/screeners/`, `src/lib/geo/`, `src/lib/trials/prescreener-logic.ts` (needed by its test), `src/lib/sms/receipts.ts`, `src/lib/sms/telnyx-api.server.ts`, `src/lib/sms/telnyx-webhook.server.ts` (adapted), `src/lib/ai/pricing.ts`, `src/lib/ai/ai.server.ts` (adapted from `callOpenRouter`).

## Code layout

- `src/routes/` pages and API routes (`app.*` = the staff app, needs sign-in)
- `src/lib/*.functions.ts` server functions called from pages
- `src/lib/*.server.ts` server-only helpers, never imported by a page
- `src/lib/*.ts` pure logic
- `supabase/migrations/` database structure and row-level security

## Public lead form (M7)

Turn on **"Public lead form page"** in a campaign to get a page at `/f/<campaign key>` that anyone can fill in, with no sign-in and no API key. It sends leads through the same checks as `POST /api/public/leads`. The consent words shown are the ones stored with the lead. Each visitor (IP address) can send 5 times per 10 minutes, and a hidden field catches bots. A form's key must be unique across all organisations. The demo clinic's form is `/f/new-patient-enquiries`.
