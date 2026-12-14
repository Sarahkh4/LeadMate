/**
 * The Telnyx REST call every SMS provisioning path uses: per-brand setup
 * (brand-sms.functions.ts) and the brand's extra numbers (numbers.functions.ts).
 * Throws with Telnyx's own error details, which are what an operator needs.
 */
export const TELNYX_API = "https://api.telnyx.com/v2";

export async function telnyx<T>(key: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${TELNYX_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const detail =
      (json as { errors?: Array<{ detail?: string; title?: string }> })?.errors
        ?.map((e) => e.detail || e.title)
        .filter(Boolean)
        .join("; ") ||
      text ||
      res.statusText;
    throw new Error(`Telnyx ${method} ${path} → ${res.status}: ${detail}`);
  }
  return json as T;
}
