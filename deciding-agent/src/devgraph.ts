// Planner -> Coder -> Reviewer, one shared state, loop on review.
//
//   npm run devgraph -- tests/palindrome.task.json
//   npm run devgraph -- tests/decide.task.json
//
// The reviewer is two reviewers in one node:
//   1. the tests in the task file, run in a sandbox (a hard gate: failing code always goes back)
//   2. a model that reads the plan and code and either approves or sends notes back
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";
import { chat, codeBlock, jsonBlock, ROOT } from "./openrouter.ts";

type TestCase = { name?: string; args: unknown[]; expected: unknown };
type Task = { task: string; functionName: string; tests: TestCase[]; out: string; context?: string[]; maxAttempts?: number };
type TestResult = { name: string; pass: boolean; got?: unknown; expected: unknown; error?: string };
type Event = { node: string; attempt: number; model?: string; summary: string; at: string };

// ------------------------------------------------------------------ the one shared state
const State = Annotation.Root({
  task: Annotation<string>(),
  functionName: Annotation<string>(),
  tests: Annotation<TestCase[]>(),
  plan: Annotation<string>(),
  code: Annotation<string>(),
  notes: Annotation<string[]>(),          // reviewer notes sent back to the coder
  status: Annotation<"planning" | "coding" | "in review" | "approved" | "failed">(),
  attempts: Annotation<number>(),
  maxAttempts: Annotation<number>(),
  testResults: Annotation<TestResult[]>(),
  trace: Annotation<Event[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});
type S = typeof State.State;

const ev = (node: string, attempt: number, summary: string, model?: string): Event =>
  ({ node, attempt, model, summary, at: new Date().toISOString() });

// ------------------------------------------------------------------ nodes
async function planner(s: S): Promise<Partial<S>> {
  console.log("planner: writing the plan");
  const { text, model } = await chat([
    { role: "system", content: "You are the PLANNER on a small coding team. Write a short numbered plan (3-6 steps) for the coder. Plain text, no code." },
    { role: "user", content: `Task:\n${s.task}\n\nThe function must be named ${s.functionName}.\nExample tests:\n${JSON.stringify(s.tests.slice(0, 4), null, 1)}` },
  ]);
  const plan = text.trim();
  console.log(plan.split("\n").map((l) => "    " + l).join("\n"));
  return { plan, status: "coding", trace: [ev("planner", 0, `plan: ${plan.split("\n").length} lines`, model)] };
}

async function coder(s: S): Promise<Partial<S>> {
  const attempt = s.attempts + 1;
  console.log(`coder: writing the code (attempt ${attempt})`);
  const back = s.notes.length
    ? `\n\nThe reviewer sent your previous code back with these notes. Fix ALL of them:\n- ${s.notes.join("\n- ")}\n\nPrevious code:\n\`\`\`js\n${s.code}\n\`\`\``
    : "";
  const { text, model } = await chat([
    { role: "system", content: "You are the CODER. Write ONE plain JavaScript (ES2020) function. No imports, no exports, no TypeScript types, no console output, no external calls. Reply with a single ```js code block only." },
    { role: "user", content: `Task:\n${s.task}\n\nPlan:\n${s.plan}\n\nThe function must be named ${s.functionName}.${back}` },
  ]);
  const code = codeBlock(text).replace(/^export\s+(default\s+)?/gm, "");
  return { code, attempts: attempt, status: "in review", trace: [ev("coder", attempt, `${code.split("\n").length} lines of code`, model)] };
}

function runTests(code: string, fn: string, tests: TestCase[]): TestResult[] {
  return tests.map((t, i) => {
    const name = t.name ?? `test ${i + 1}`;
    try {
      // fresh sandbox per test: no require, no process, no network, 1s limit
      const ctx = vm.createContext({ __args: structuredClone(t.args) });
      const got = vm.runInContext(`${code}\n;${fn}(...__args)`, ctx, { timeout: 1000 });
      const plain = JSON.parse(JSON.stringify(got ?? null));
      return { name, pass: matches(plain, t.expected), got: plain, expected: t.expected };
    } catch (e) {
      return { name, pass: false, expected: t.expected, error: String((e as Error).message ?? e) };
    }
  });
}

/** expected objects only need to match on the keys they list */
function matches(got: any, exp: any): boolean {
  if (exp !== null && typeof exp === "object" && !Array.isArray(exp))
    return got !== null && typeof got === "object" && Object.keys(exp).every((k) => matches(got[k], exp[k]));
  return JSON.stringify(got) === JSON.stringify(exp);
}

async function reviewer(s: S): Promise<Partial<S>> {
  const results = runTests(s.code, s.functionName, s.tests);
  const failed = results.filter((r) => !r.pass);
  console.log(`reviewer: ${results.length - failed.length}/${results.length} tests pass`);
  if (failed.length) {
    const notes = failed.map((f) => `${f.name}: expected ${JSON.stringify(f.expected)}, got ${f.error ? "error " + f.error : JSON.stringify(f.got)}`);
    const out = s.attempts >= s.maxAttempts;
    return { testResults: results, notes, status: out ? "failed" : "coding",
             trace: [ev("reviewer", s.attempts, `${failed.length} tests failed -> ${out ? "out of attempts" : "back with notes"}`)] };
  }
  const { text, model } = await chat([
    { role: "system", content: 'You are the REVIEWER. The code already passes every test. Check it against the task and plan for bugs, unhandled inputs or rule violations the tests might miss. Reply JSON only: {"approved": true|false, "notes": ["specific fix", ...]}. Approve unless there is a real problem; style preferences are not problems.' },
    { role: "user", content: `Task:\n${s.task}\n\nPlan:\n${s.plan}\n\nCode:\n\`\`\`js\n${s.code}\n\`\`\`` },
  ]);
  let verdict: { approved: boolean; notes: string[] };
  try { verdict = jsonBlock(text); } catch { verdict = { approved: false, notes: ["Reviewer reply was not valid JSON; re-check the code against the task."] }; }
  const notes = (verdict.notes ?? []).filter(Boolean);
  if (verdict.approved || s.attempts >= s.maxAttempts) {
    // tests are the hard gate; once they pass and attempts run out, open notes are recorded, not looped forever
    console.log(`reviewer: APPROVED${notes.length ? " (open notes: " + notes.length + ")" : ""}`);
    return { testResults: results, notes, status: "approved", trace: [ev("reviewer", s.attempts, `tests pass, approved${notes.length ? ` with ${notes.length} open notes` : ""}`, model)] };
  }
  console.log(`reviewer: back with ${notes.length} notes`);
  notes.forEach((n) => console.log("    - " + n));
  return { testResults: results, notes, status: "coding", trace: [ev("reviewer", s.attempts, `tests pass, back with ${notes.length} notes`, model)] };
}

// ------------------------------------------------------------------ the graph
export const devGraph = new StateGraph(State)
  .addNode("planner", planner)
  .addNode("coder", coder)
  .addNode("reviewer", reviewer)
  .addEdge(START, "planner")
  .addEdge("planner", "coder")
  .addEdge("coder", "reviewer")
  .addConditionalEdges("reviewer", (s: S) => (s.status === "coding" ? "coder" : END), { coder: "coder", [END]: END })
  .compile();

// ------------------------------------------------------------------ CLI
async function main() {
  const file = resolve(process.argv[2] ?? join(ROOT, "tests/palindrome.task.json"));
  const t: Task = JSON.parse(readFileSync(file, "utf8"));
  const context = (t.context ?? []).map((p) => `\n\n--- ${p} ---\n` + readFileSync(join(ROOT, p), "utf8")).join("");
  const final = await devGraph.invoke(
    { task: t.task + context, functionName: t.functionName, tests: t.tests, plan: "", code: "", notes: [],
      status: "planning", attempts: 0, maxAttempts: t.maxAttempts ?? 4, testResults: [] },
    { recursionLimit: 40 },
  );
  const passed = final.testResults.filter((r: TestResult) => r.pass).length;
  console.log(`\nSTATUS: ${final.status.toUpperCase()} after ${final.attempts} attempt(s); ${passed}/${final.testResults.length} tests pass`);

  const name = t.functionName;
  mkdirSync(join(ROOT, "output"), { recursive: true });
  writeFileSync(join(ROOT, "output", `devgraph_${name}.json`), JSON.stringify(
    { task: t.task, plan: final.plan, status: final.status, attempts: final.attempts, openNotes: final.notes,
      tests: final.testResults, trace: final.trace, code: final.code }, null, 2));
  if (final.status !== "approved") { console.log("Not approved: nothing written."); process.exitCode = 1; return; }
  const models = [...new Set(final.trace.map((e: Event) => e.model).filter(Boolean))].join(", ");
  const out = join(ROOT, t.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out,
    `// GENERATED by the planner/coder/reviewer graph (src/devgraph.ts). Do not edit by hand: re-run the graph.\n` +
    `// Status: approved after ${final.attempts} attempt(s), ${passed}/${final.testResults.length} tests passed.\n` +
    `// Models: ${models}\n\n${final.code}\n\nexport { ${name} };\n`);
  console.log(`wrote ${t.out} and output/devgraph_${name}.json`);
}

if (process.argv[1] && resolve(process.argv[1]).endsWith("devgraph.ts")) main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
