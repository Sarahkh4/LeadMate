/** Pins src/lib/api-keys.ts and src/lib/mask.ts. Run: bun run check:api-keys */
import { displayPrefix, generateApiKey, hashApiKey, keyFromHeaders, keyRefusal, KEY_PREFIX } from "../src/lib/api-keys";
import { maskPhone, phoneForLog } from "../src/lib/mask";

let failures = 0;
const check = (name: string, ok: boolean) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
};
const h = (o: Record<string, string>) => ({ get: (n: string) => o[n.toLowerCase()] ?? null });

const k1 = generateApiKey();
const k2 = generateApiKey();
check("keys start with lck_", k1.startsWith(KEY_PREFIX));
check("keys are 47 characters", k1.length === 47);
check("two keys are never the same", k1 !== k2);
check("hash is 64 hex characters", /^[0-9a-f]{64}$/.test(await hashApiKey(k1)));
check("hash is stable", (await hashApiKey(k1)) === (await hashApiKey(k1)));
check("different keys hash differently", (await hashApiKey(k1)) !== (await hashApiKey(k2)));
check("display prefix shows only 8 characters", displayPrefix(k1) === k1.slice(0, 8));
check("reads x-api-key", keyFromHeaders(h({ "x-api-key": k1 })) === k1);
check("reads Authorization: Bearer", keyFromHeaders(h({ authorization: `Bearer ${k1}` })) === k1);
check("trims spaces", keyFromHeaders(h({ "x-api-key": ` ${k1} ` })) === k1);
check("rejects a missing key", keyFromHeaders(h({})) === null);
check("rejects a foreign key", keyFromHeaders(h({ "x-api-key": "sk_live_" + "a".repeat(40) })) === null);
check("rejects a truncated key", keyFromHeaders(h({ "x-api-key": k1.slice(0, 30) })) === null);
check("rejects odd characters", keyFromHeaders(h({ "x-api-key": k1.slice(0, -1) + "!" })) === null);
check("unknown key refused", keyRefusal(null) === "unknown");
check("revoked key refused", keyRefusal({ id: "1", org_id: "o", revoked_at: "2026-01-01" }) === "revoked");
check("live key accepted", keyRefusal({ id: "1", org_id: "o", revoked_at: null }) === null);
check("mask shows last 4 only", maskPhone("+15125551234") === "(•••) •••-1234");
check("mask copes with nothing", maskPhone(null) === "(•••) •••-••••");
check("log form shows last 4 only", phoneForLog("+15125551234") === "…1234");

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
