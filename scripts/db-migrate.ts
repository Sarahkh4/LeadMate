/**
 * Applies supabase/migrations/*.sql to the Supabase database, in order, each
 * once. Run: bun run db:migrate   (needs SUPABASE_DB_URL in .env)
 *
 * Each file runs in one transaction: it either applies fully or not at all.
 * Applied files are recorded in lc_private.migrations.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("SUPABASE_DB_URL is missing from .env (Supabase: Connect -> Session pooler).");
  process.exit(1);
}

/**
 * Split the address by hand instead of URL-parsing it: Supabase shows the
 * password raw, and a password containing # / ? % or : breaks URL parsing.
 * The password is everything between the user's ':' and the LAST '@'.
 */
function parseDbUrl(raw: string) {
  const m = raw.trim().match(/^postgres(?:ql)?:\/\/([^:]+):(.*)@([^@:/]+):(\d+)\/([^?]+)/);
  if (!m) throw new Error("SUPABASE_DB_URL doesn't look like postgresql://user:password@host:port/db");
  const [, user, password, host, port, database] = m;
  let pw = password;
  try {
    // Already percent-encoded (e.g. %40 for @)? Decode it; otherwise keep it as typed.
    if (/%[0-9A-Fa-f]{2}/.test(password)) pw = decodeURIComponent(password);
  } catch {
    pw = password;
  }
  return { user, password: pw, host, port: Number(port), database };
}

const client = new pg.Client({ ...parseDbUrl(url), ssl: { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query(`
    create schema if not exists lc_private;
    revoke all on schema lc_private from public;
    create table if not exists lc_private.migrations (name text primary key, applied_at timestamptz not null default now());
  `);
  const done = new Set((await client.query<{ name: string }>("select name from lc_private.migrations")).rows.map((r) => r.name));
  const dir = join(import.meta.dirname, "..", "supabase", "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  let applied = 0;
  for (const f of files) {
    if (done.has(f)) {
      console.log(`skip   ${f} (already applied)`);
      continue;
    }
    await client.query("begin");
    try {
      await client.query(readFileSync(join(dir, f), "utf8"));
      await client.query("insert into lc_private.migrations (name) values ($1)", [f]);
      await client.query("commit");
      console.log(`apply  ${f}`);
      applied++;
    } catch (err) {
      await client.query("rollback");
      console.error(`FAILED ${f}: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  console.log(applied ? `\n${applied} migration(s) applied.` : "\nDatabase already up to date.");
} finally {
  await client.end();
}
