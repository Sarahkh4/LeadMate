/** An error as a person should read it. Input errors arrive as a JSON list of zod issues. */
export function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (m.trimStart().startsWith("[")) {
    try {
      const issues = JSON.parse(m) as Array<{ message?: string }>;
      const text = issues.map((i) => i.message).filter(Boolean).join(" ");
      if (text) return text;
    } catch {
      /* not JSON after all */
    }
  }
  return m || "Something went wrong.";
}
