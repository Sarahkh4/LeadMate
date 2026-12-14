# Lead Concierge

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
| `bun run check:rls-live` | The same privacy rules, against your real Supabase project |
| `bun run check:sms-rules` | Texting rules: brand prefix, STOP line, quiet hours, STOP/START/HELP, consent, phone numbers |
| `bun run check:screening-core` / `check:screener-eval` / `check:screener-derive` / `check:screener-formula` | The qualification engine copied from Risen (Risen's own tests) |
| `bun run check:intake-rules` | Lead validation, time zones, opening text, send-time rules, retries, receipts, Telnyx signature |
| `bun run check:m3-live` | End to end against Supabase + the running app (`bun run dev` first): leads in, opening text "sent" (simulated), quiet hours, duplicates, two workers, daily cap, rate limit |
| `bun run check` | All of the offline checks above in one go |

## Sending texts

- `POST /api/public/leads` with `x-api-key`: a new lead (FRD FR-L1).
- `POST /api/cron/send-queue` with `x-cron-secret`: sends due texts. Must run every minute once deployed.
- `POST /api/public/webhooks/telnyx`: Telnyx delivery receipts (needs `TELNYX_PUBLIC_KEY`).
- `SMS_MODE=simulate` (default): texts are recorded as `simulated`, never sent, cost nothing.
- Host the app in the same region as the Supabase database (Mumbai, `ap-south-1`): the lead webhook makes two database round trips and must answer in under 500 ms.
| `bun run typecheck` | No type errors |

Copied from Risen (FRD section 12): `src/lib/sms/rules.ts` (extract), `src/lib/screening/`, `src/lib/screeners/`, `src/lib/geo/`, `src/lib/trials/prescreener-logic.ts` (needed by its test).

## Code layout

- `src/routes/` pages and API routes (`app.*` = the staff app, needs sign-in)
- `src/lib/*.functions.ts` server functions called from pages
- `src/lib/*.server.ts` server-only helpers, never imported by a page
- `src/lib/*.ts` pure logic
- `supabase/migrations/` database structure and row-level security
