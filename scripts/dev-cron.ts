/**
 * Runs the timed jobs while the app runs on this computer (a host does this
 * once deployed): send-queue every minute, nudges every 10, retention daily.
 * Run next to `bun run dev`:  bun run dev:cron
 */
const app = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
const secret = process.env.CRON_SECRET;
if (!secret) {
  console.error("CRON_SECRET is missing from .env.");
  process.exit(1);
}
async function run(job: string) {
  try {
    const res = await fetch(`${app}/api/cron/${job}`, { method: "POST", headers: { "x-cron-secret": secret! } });
    console.log(new Date().toLocaleTimeString(), job, res.status, await res.text());
  } catch (e) {
    console.log(new Date().toLocaleTimeString(), job, "app not reachable:", (e as Error).message);
  }
}
const every = (job: string, ms: number) => {
  void run(job);
  setInterval(() => void run(job), ms);
};
every("send-queue", 60_000);
every("nudges", 10 * 60_000);
every("retention", 24 * 3_600_000);
