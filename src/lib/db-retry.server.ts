/**
 * Retry a Supabase write that must not be lost to a dropped connection, such
 * as recording that a text WAS sent. supabase-js reports network failures in
 * `error` (it doesn't throw), so this retries on `error` with a short backoff.
 */
export async function persist<T extends { error: { message: string } | null }>(
  label: string,
  write: () => PromiseLike<T>,
  tries = 4,
): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < tries; i++) {
    last = await write();
    if (!last.error) return last;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 250 * 2 ** i));
  }
  console.error(`[db] ${label} failed after ${tries} tries: ${last!.error!.message}`);
  return last!;
}
