/**
 * The campaign editor's question model (FR-S2), its translation to Risen's
 * screener model, and versioning (FR-S4). Run: bun run check:campaign-editor
 */
import { progressOf, scriptFromVersion } from "../src/lib/convo/script";
import {
  blankQuestion, editorProblems, fromScreenerQuestion, isTimeZone, scriptChanged, suggestId, toScreenerQuestion, type EditorQuestion,
} from "../src/lib/campaigns/question-editor";

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? "  " + detail : ""}`);
};
const q = (over: Partial<EditorQuestion>): EditorQuestion => ({ id: "q_one", type: "text", prompt: "Anything else?", disqualifyOn: null, options: [], min: null, max: null, unit: null, ...over });

console.log("=== Validation: plain-English problems ===");
check("a good question has no problems", editorProblems([q({})]).length === 0);
check("empty wording is caught", editorProblems([q({ prompt: "" })]).some((p) => /no wording/.test(p)));
check("a bad id is caught", editorProblems([q({ id: "Bad Id" })]).some((p) => /must start with a letter/.test(p)));
check("reserved ids are caught", editorProblems([q({ id: "age" })]).some((p) => /reserved/.test(p)) && editorProblems([q({ id: "state" })]).some((p) => /reserved/.test(p)));
check("duplicate ids are caught", editorProblems([q({}), q({})]).some((p) => /used twice/.test(p)));
check("a choice needs 2 options", editorProblems([q({ type: "choice", options: [{ value: "a", label: "A", disqualifies: false }] })]).some((p) => /at least 2/.test(p)));
check("duplicate choice values are caught", editorProblems([q({ type: "choice", options: [{ value: "a", label: "A", disqualifies: false }, { value: "a", label: "B", disqualifies: false }] })]).some((p) => /same value/.test(p)));
check("all choices disqualifying is caught", editorProblems([q({ type: "choice", options: [{ value: "a", label: "A", disqualifies: true }, { value: "b", label: "B", disqualifies: true }] })]).some((p) => /nobody could pass/.test(p)));
check("min above max is caught", editorProblems([q({ type: "number", min: 80, max: 18 })]).some((p) => /above/.test(p)));

console.log("\n=== Ids the editor suggests ===");
check("from the wording", suggestId("Do you have knee pain?", []) === "do_you_have_knee_pain");
check("never a reserved id", suggestId("Age", []) === "age_answer");
check("never a taken id", suggestId("Smoker?", ["smoker"]) === "smoker_2");
check("starts with a letter", /^[a-z]/.test(suggestId("2 knees?", [])));
check("blank questions get unique ids", (() => { const a = blankQuestion("yes_no", []); const b = blankQuestion("yes_no", [a.id]); return a.id !== b.id; })());

console.log("\n=== Round trip to Risen's model and back ===");
const qs: EditorQuestion[] = [
  q({ id: "pain", type: "yes_no", prompt: "Knee pain most days?", disqualifyOn: "no" }),
  q({ id: "age_years", type: "number", prompt: "How old are you?", min: 18, max: 75, unit: "years" }),
  q({ id: "surgery", type: "choice", prompt: "Surgery in 6 months?", options: [{ value: "yes", label: "Yes", disqualifies: true }, { value: "no", label: "No", disqualifies: false }] }),
  q({ id: "sides", type: "multi_choice", prompt: "Which knee?", options: [{ value: "left", label: "Left", disqualifies: false }, { value: "right", label: "Right", disqualifies: false }] }),
  q({ id: "zip_code", type: "zip", prompt: "Your ZIP?" }),
  q({ id: "notes", type: "text", prompt: "Anything else?" }),
];
const back = qs.map(toScreenerQuestion).map(fromScreenerQuestion);
check("every question survives the round trip", !scriptChanged({ questions: back, faq: [], rules: {} }, { questions: qs, faq: [], rules: {} }), JSON.stringify(back));
check("a disqualifying question is fatal", (() => { const s = toScreenerQuestion(qs[0]); return s.severity === "fatal" && s.weight === 100; })());
check("a question that can't disqualify only collects", (() => { const s = toScreenerQuestion(qs[5]); return s.severity === "guidance" && s.weight === 0; })());

console.log("\n=== Editor questions work in Risen's engine, unchanged ===");
const script = scriptFromVersion({ questions: qs.map(toScreenerQuestion), faq: [], rules: {} });
const all = { pain: true, age_years: 40, surgery: "no", sides: ["left"], zip_code: "78701", notes: "none" };
const pass = progressOf(script, all);
check("qualifying answers pass", pass.state === "done" && pass.outcome === "pass", JSON.stringify(pass.state === "done" ? pass.verdict.reasons : pass));
check("yes/no on the wrong side fails", (() => { const p = progressOf(script, { ...all, pain: false }); return p.state === "done" && p.outcome === "fail"; })());
check("a number out of range fails", (() => { const p = progressOf(script, { ...all, age_years: 90 }); return p.state === "done" && p.outcome === "fail"; })());
check("a disqualifying choice fails", (() => { const p = progressOf(script, { ...all, surgery: "yes" }); return p.state === "done" && p.outcome === "fail"; })());
check("unanswered questions keep the conversation going, in order", (() => { const p = progressOf(script, { pain: true }); return p.state === "collecting" && p.nextQuestion.id === "age_years"; })());

console.log("\n=== Versioning (FR-S4) ===");
const v1 = { questions: qs.map(toScreenerQuestion), faq: [{ q: "Where?", a: "Austin" }], rules: { reviewAt: 5, failAt: 25 } };
check("the same script is not a change", !scriptChanged(v1, JSON.parse(JSON.stringify(v1))));
check("key order doesn't matter (as stored in JSON)", !scriptChanged(v1, { rules: { failAt: 25, reviewAt: 5 }, faq: v1.faq, questions: v1.questions }));
check("a reworded question is a change", scriptChanged(v1, { ...v1, questions: [{ ...v1.questions[0], prompt: "Different?" }, ...v1.questions.slice(1)] }));
check("an FAQ edit is a change", scriptChanged(v1, { ...v1, faq: [{ q: "Where?", a: "Dallas" }] }));
check("time zones are checked", isTimeZone("America/Chicago") && !isTimeZone("Mars/Base"));

console.log(failures ? `\n${failures} failure(s).` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
