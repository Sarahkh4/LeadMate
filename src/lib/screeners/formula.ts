/**
 * Calculated screener questions (CG-7476, Bill 2026-11-10): a value worked out
 * on the fly from earlier answers, then scored like any number. Examples:
 *
 *   maximum lifetime BMI   bmi(height, max_weight)
 *   smoking pack-years     cigs_per_day / 20 * years_smoked
 *
 * A small arithmetic language, parsed here and never handed to `eval` or
 * `Function`: numbers, + - * / ^, brackets, earlier questions by id, and the
 * functions below. Anything else is a parse error the editor shows and that
 * blocks a publish (authoring.ts).
 *
 * A missing, blank or non-numeric answer, a division by zero or any non-finite
 * result makes the value null, never 0: a null calculated value is
 * "unanswered", which is honest, while 0 would quietly pass a "max" rule.
 *
 * Pure and dependency-free so the editor, the public page and the server all
 * run the same code.
 */
import { computeBmi } from "./derive";

export type FormulaNode =
  | { kind: "num"; value: number }
  | { kind: "ref"; id: string }
  | { kind: "neg"; arg: FormulaNode }
  | { kind: "bin"; op: "+" | "-" | "*" | "/" | "^"; left: FormulaNode; right: FormulaNode }
  | { kind: "call"; fn: FormulaFn; args: FormulaNode[] };

/** The functions a formula may call, with how many arguments each takes. */
export const FORMULA_FUNCTIONS = {
  /** BMI from height in inches and weight in pounds, as the standard BMI is worked out. */
  bmi: { min: 2, max: 2, help: "bmi(height, weight): BMI from inches and pounds" },
  min: { min: 2, max: 10, help: "min(a, b, ...): the smallest" },
  max: { min: 2, max: 10, help: "max(a, b, ...): the largest" },
  round: { min: 1, max: 2, help: "round(x) or round(x, decimals)" },
  abs: { min: 1, max: 1, help: "abs(x): without its sign" },
} as const;
export type FormulaFn = keyof typeof FORMULA_FUNCTIONS;

export const FORMULA_MAX_LENGTH = 300;

type Token =
  | { t: "num"; v: number; at: number }
  | { t: "id"; v: string; at: number }
  | { t: "op"; v: "+" | "-" | "*" | "/" | "^" | "(" | ")" | ","; at: number };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:\d+\.?\d*|\.\d+)/.exec(src.slice(i));
      if (!m) throw new FormulaError(`"${c}" is not a number`, i);
      out.push({ t: "num", v: Number(m[0]), at: i });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ t: "id", v: m[0], at: i });
      i += m[0].length;
      continue;
    }
    if ("+-*/^(),".includes(c)) {
      out.push({ t: "op", v: c as "+", at: i });
      i += 1;
      continue;
    }
    if (c === "×") {
      out.push({ t: "op", v: "*", at: i });
      i += 1;
      continue;
    }
    throw new FormulaError(`"${c}" cannot be used in a formula`, i);
  }
  return out;
}

export class FormulaError extends Error {
  constructor(
    message: string,
    readonly at: number | null = null,
  ) {
    super(message);
  }
}

/** Parse a formula. Throws a FormulaError that says what is wrong in plain words. */
export function parseFormula(src: string): FormulaNode {
  const text = src.trim();
  if (!text) throw new FormulaError("The formula is empty.");
  if (text.length > FORMULA_MAX_LENGTH) throw new FormulaError(`A formula is at most ${FORMULA_MAX_LENGTH} characters.`);
  const toks = tokenize(text);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === "op" && peek()!.v === v;

  // expr := term (("+"|"-") term)*
  const expr = (): FormulaNode => {
    let left = term();
    while (isOp("+") || isOp("-")) {
      const op = toks[p++]!.v as "+" | "-";
      left = { kind: "bin", op, left, right: term() };
    }
    return left;
  };
  // term := power (("*"|"/") power)*
  const term = (): FormulaNode => {
    let left = power();
    while (isOp("*") || isOp("/")) {
      const op = toks[p++]!.v as "*" | "/";
      left = { kind: "bin", op, left, right: power() };
    }
    return left;
  };
  // power := unary ("^" power)?   (right-associative)
  const power = (): FormulaNode => {
    const base = unary();
    if (isOp("^")) {
      p += 1;
      return { kind: "bin", op: "^", left: base, right: power() };
    }
    return base;
  };
  const unary = (): FormulaNode => {
    if (isOp("-")) {
      p += 1;
      return { kind: "neg", arg: unary() };
    }
    if (isOp("+")) {
      p += 1;
      return unary();
    }
    return atom();
  };
  const atom = (): FormulaNode => {
    const tok = peek();
    if (!tok) throw new FormulaError("The formula ends too early.");
    if (tok.t === "num") {
      p += 1;
      return { kind: "num", value: tok.v };
    }
    if (tok.t === "id") {
      p += 1;
      if (isOp("(")) {
        const name = tok.v.toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(FORMULA_FUNCTIONS, name)) {
          throw new FormulaError(
            `"${tok.v}" is not a function. Use one of: ${Object.keys(FORMULA_FUNCTIONS).join(", ")}.`,
            tok.at,
          );
        }
        p += 1;
        const args: FormulaNode[] = [];
        if (!isOp(")")) {
          args.push(expr());
          while (isOp(",")) {
            p += 1;
            args.push(expr());
          }
        }
        if (!isOp(")")) throw new FormulaError(`A bracket is not closed after ${tok.v}(.`, tok.at);
        p += 1;
        const spec = FORMULA_FUNCTIONS[name as FormulaFn];
        if (args.length < spec.min || args.length > spec.max) {
          throw new FormulaError(`${spec.help}. It got ${args.length} value${args.length === 1 ? "" : "s"}.`, tok.at);
        }
        return { kind: "call", fn: name as FormulaFn, args };
      }
      return { kind: "ref", id: tok.v };
    }
    if (tok.v === "(") {
      p += 1;
      const inner = expr();
      if (!isOp(")")) throw new FormulaError("A bracket is not closed.", tok.at);
      p += 1;
      return inner;
    }
    throw new FormulaError(`"${tok.v}" is in the wrong place.`, tok.at);
  };

  const node = expr();
  if (p < toks.length) throw new FormulaError(`"${String(toks[p]!.v)}" is in the wrong place.`, toks[p]!.at);
  return node;
}

/** Every question id a formula reads, in order of first use. */
export function formulaRefs(node: FormulaNode): string[] {
  const seen: string[] = [];
  const walk = (n: FormulaNode) => {
    if (n.kind === "ref") {
      if (!seen.includes(n.id)) seen.push(n.id);
    } else if (n.kind === "neg") walk(n.arg);
    else if (n.kind === "bin") {
      walk(n.left);
      walk(n.right);
    } else if (n.kind === "call") n.args.forEach(walk);
  };
  walk(node);
  return seen;
}

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** The value of a parsed formula over these answers, or null when it cannot be worked out. */
export function evalFormulaNode(node: FormulaNode, answers: Record<string, unknown>): number | null {
  const ev = (n: FormulaNode): number | null => {
    switch (n.kind) {
      case "num":
        return n.value;
      case "ref":
        return num(answers[n.id]);
      case "neg": {
        const v = ev(n.arg);
        return v === null ? null : -v;
      }
      case "bin": {
        const a = ev(n.left);
        const b = ev(n.right);
        if (a === null || b === null) return null;
        if (n.op === "+") return a + b;
        if (n.op === "-") return a - b;
        if (n.op === "*") return a * b;
        if (n.op === "/") return b === 0 ? null : a / b;
        return a ** b;
      }
      case "call": {
        const vals = n.args.map(ev);
        if (vals.some((v) => v === null)) return null;
        const v = vals as number[];
        if (n.fn === "bmi") return computeBmi(v[0], v[1]);
        if (n.fn === "min") return Math.min(...v);
        if (n.fn === "max") return Math.max(...v);
        if (n.fn === "abs") return Math.abs(v[0]!);
        const d = Math.max(0, Math.min(6, Math.trunc(v[1] ?? 0)));
        return Math.round(v[0]! * 10 ** d) / 10 ** d;
      }
    }
  };
  const out = ev(node);
  if (out === null || !Number.isFinite(out)) return null;
  // Two decimals: enough for any cutoff, and free of floating-point noise
  // (0.1 + 0.2) that would move a borderline answer across a bound.
  return Math.round(out * 100) / 100;
}

/** Parse and evaluate in one go; a formula that does not parse evaluates to null. */
export function evalFormula(src: string, answers: Record<string, unknown>): number | null {
  try {
    return evalFormulaNode(parseFormula(src), answers);
  } catch {
    return null;
  }
}

/**
 * What stops a formula from working on this screener, in plain words. Each id
 * it reads must be a question asked BEFORE it (or the standard height, weight,
 * age or BMI), and a number, a calculated value, or a choice whose options are
 * all numbers. Empty means it is fine.
 */
export function formulaProblems(
  src: string,
  questionId: string,
  earlier: ReadonlyArray<{ id: string; type: string; options?: ReadonlyArray<{ value: string }> }>,
  standard: ReadonlyArray<string> = ["height", "weight", "age", "bmi"],
): string[] {
  let node: FormulaNode;
  try {
    node = parseFormula(src);
  } catch (e) {
    return [e instanceof Error ? e.message : String(e)];
  }
  const problems: string[] = [];
  const refs = formulaRefs(node);
  if (refs.length === 0) problems.push("The formula uses no answers, so it is the same for everybody.");
  for (const id of refs) {
    if (id === questionId) {
      problems.push(`The formula reads its own answer (${id}).`);
      continue;
    }
    const q = earlier.find((x) => x.id === id);
    if (!q) {
      if (!standard.includes(id)) problems.push(`"${id}" is not a question before this one.`);
      continue;
    }
    const numericChoice =
      (q.type === "single" || q.type === "multi") &&
      (q.options ?? []).length > 0 &&
      (q.options ?? []).every((o) => num(o.value) !== null);
    if (!(q.type === "number" || q.type === "derived" || (q.type === "single" && numericChoice))) {
      problems.push(
        q.type === "single"
          ? `"${id}" is a choice whose answers are not numbers. Give each option a number as its value.`
          : `"${id}" is a ${q.type} question, not a number.`,
      );
    }
  }
  return problems;
}
