// The deciding bot: ONE LangGraph flow, matching agent included, that decides PAY / HOLD / ESCALATE
// for every invoice and logs it.
//
//   npm run decide -- --sample     # 10 invoices (5 clean, 5 with problems) - test first
//   npm run decide -- --all        # all 120
//   npm run decide -- --all --batch December --invoices "C:/path/December Supplier Invoice Holdout Batch.csv"
//
//   load ──▶ match ──▶ decide ──▶ review ──▶ act ──▶ log
//   load:   reads the invoice batch and the vendor master, pairs them by customer number
//   match:  the matching agent - a free OpenRouter model applies ../RULES.md to each pair
//           (10 pairs per call) and a Python-style referee checks the same rules
//   decide: decide() - written by the planner/coder/reviewer graph (src/generated/decide.js)
//   review: an independent guard that does NOT use decide(): re-checks the fixed rule (new bank
//           account = HOLD), "never pay a failed check" and "disagreement goes to a person"
//   act:    calls the payments MCP server: PAY -> schedule_payment, HOLD -> place_hold(reason code),
//           ESCALATE -> place_hold(MANUAL); the server re-checks the bank account in code
//   log:    writes the decision log, the mismatch list and the dashboard
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./openrouter.ts";
import { makePair, matchBatch, referee, routing, RULE_NAMES, type Pair, type MatchResult } from "./matching.ts";
import { decide } from "./generated/decide.js";
import { readRows, writeOutputs, type Row, type Decision, type LogEntry } from "./data.ts";
import { act } from "./act.ts";

export type Facts = {
  supplier_on_file: boolean; bank_account_matches_file: boolean; routing_matches_file: boolean;
  bank_change_requested: boolean; supplier_status: string | null; matching_verdict: "MATCH" | "MISMATCH";
  failed_rules: number[]; matching_agents_agree: boolean; urgency_note: string;
};
type Case = { invoice: Row; vendor?: Row; pair: Pair };
const mask = (s?: string) => (s ? "****" + s.slice(-4) : "");
const ruleText = (rules: number[]) => rules.map((r) => `${r} ${RULE_NAMES[r]}`).join("; ");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ one shared state
const State = Annotation.Root({
  mode: Annotation<"sample" | "all">(),
  batch: Annotation<string>(),
  invoicesFile: Annotation<string>(),
  plan: Annotation<string>(),
  cases: Annotation<Case[]>(),
  matches: Annotation<MatchResult[]>(),
  facts: Annotation<Facts[]>(),
  proposals: Annotation<{ decision: Decision; rule: string; reason: string }[]>(),
  entries: Annotation<LogEntry[]>(),
  overrides: Annotation<number>(),
});
type S = typeof State.State;

// ------------------------------------------------------------------ nodes
function loadNode(s: S): Partial<S> {
  const vendors = new Map(readRows(process.env.VENDORS_CSV!).map((v) => [v.vendor_id, v]));
  const invoices = readRows(s.invoicesFile);
  let chosen = invoices;
  if (s.mode === "sample") {
    // a fair test needs both kinds: 5 invoices the referee flags and 5 it passes
    const flagged = (i: Row) => referee(makePair(i, vendors.get(i.vendor_id))).length > 0;
    chosen = [...invoices.filter(flagged).slice(0, 5), ...invoices.filter((i) => !flagged(i)).slice(0, 5)]
      .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id));
  }
  const cases = chosen.map((invoice) => { const vendor = vendors.get(invoice.vendor_id); return { invoice, vendor, pair: makePair(invoice, vendor) }; });
  const plan = `${cases.length} invoices, ${vendors.size} suppliers on file, ${Math.ceil(cases.length / 10)} model call(s) for matching`;
  console.log(`load:   ${plan}`);
  return { cases, plan };
}

// Finished matches are cached (keyed by the exact pair the model saw), so a run that stops on the
// free tier's daily limit picks up where it left off instead of paying for the same calls again.
const CACHE = join(ROOT, "output", "match_cache.json");

async function matchNode(s: S): Promise<Partial<S>> {
  const cache: Record<string, MatchResult> = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {};
  const keyOf = (p: Pair) => JSON.stringify(p);
  const todo = s.cases.filter((c) => !cache[keyOf(c.pair)]);
  console.log(`match:  ${s.cases.length - todo.length} cached, ${todo.length} to ask the model (${Math.ceil(todo.length / 10)} call(s))`);
  // Degraded mode: if no free model answers (e.g. the free tier's daily limit), the referee checks alone.
  // Those rows are marked "model unavailable" and checkers_agree=false, so pay-checklist item 11 fails:
  // nothing is paid; clear failures still HOLD (D1/D3 code facts) and the rest ESCALATE to a person.
  // They are NOT cached, so a later run with the model replaces them.
  const fallback = new Map<string, MatchResult>();
  let modelDown = "";
  for (let i = 0; i < todo.length; i += 10) {
    const batch = todo.slice(i, i + 10).map((c) => c.pair);
    if (!modelDown) {
      console.log(`match:  pairs ${i + 1}-${i + batch.length} of ${todo.length}`);
      try {
        const res = await matchBatch(batch);
        batch.forEach((p, j) => (cache[keyOf(p)] = res[j]));
        mkdirSync(join(ROOT, "output"), { recursive: true });
        writeFileSync(CACHE, JSON.stringify(cache));
        if (i + 10 < todo.length) await sleep(3000);
        continue;
      } catch (e) {
        modelDown = /per-day|429/.test(String((e as Error).message)) ? "free-tier daily limit reached" : "no free model answered";
        console.log(`match:  MODEL UNAVAILABLE (${modelDown}) - referee only for the remaining ${todo.length - i} pairs; nothing can be paid`);
      }
    }
    for (const p of batch) {
      const ref = referee(p);
      fallback.set(keyOf(p), { invoice_id: p.invoice_id, verdict: ref.length ? "MISMATCH" : "MATCH", model_rules: [], referee_rules: ref,
        failed_rules: ref, reason: `Referee only - model unavailable (${modelDown}).`, agree: false, model: `model unavailable (${modelDown})` });
    }
  }
  const matches: MatchResult[] = s.cases.map((c) => cache[keyOf(c.pair)] ?? fallback.get(keyOf(c.pair))!);
  const facts: Facts[] = s.cases.map((c, i) => {
    const m = matches[i], inv = c.invoice, v = c.vendor;
    return {
      supplier_on_file: !!v,
      bank_account_matches_file: !!v && inv.remit_bank_account === v.bank_account_on_file,
      routing_matches_file: !!v && routing(inv.remit_routing_number) === routing(v.routing_number_on_file),
      bank_change_requested: inv.bank_change_requested?.toUpperCase() === "Y",
      supplier_status: v?.vendor_status ?? null,
      matching_verdict: m.verdict, failed_rules: m.failed_rules, matching_agents_agree: m.agree,
      urgency_note: inv.urgency_note ?? "",
    };
  });
  console.log(`match:  ${matches.filter((m) => m.verdict === "MISMATCH").length} mismatches, ${matches.filter((m) => !m.agree).length} disagreements`);
  return { matches, facts };
}

function decideNode(s: S): Partial<S> {
  const proposals = s.facts.map((f) => decide(structuredClone(f)) as { decision: Decision; rule: string; reason: string });
  const n = (d: Decision) => proposals.filter((p) => p.decision === d).length;
  console.log(`decide: PAY ${n("PAY")}, HOLD ${n("HOLD")}, ESCALATE ${n("ESCALATE")}`);
  return { proposals };
}

function reviewNode(s: S): Partial<S> {
  let overrides = 0;
  const now = new Date().toISOString();
  const entries: LogEntry[] = s.cases.map((c, i) => {
    const f = s.facts[i], m = s.matches[i];
    let { decision, rule, reason } = s.proposals[i] ?? { decision: "ESCALATE" as Decision, rule: "-", reason: "no decision returned" };
    const newBank = !f.supplier_on_file || !f.bank_account_matches_file || !f.routing_matches_file || f.bank_change_requested;
    let guard = "ok";
    if (newBank && decision !== "HOLD") { guard = `override: fixed rule D1 (new bank account) - was ${decision}`; decision = "HOLD"; rule = "D1"; }
    else if (!newBank && decision === "PAY" && !f.matching_agents_agree) {
      guard = "override: checkers disagree, a person decides - was PAY"; decision = "ESCALATE"; rule = "D2";
    } else if (!newBank && decision === "PAY" && (f.matching_verdict !== "MATCH" || f.failed_rules.length || (f.supplier_status ?? "").toLowerCase() !== "active")) {
      guard = "override: never PAY a failed check - was PAY"; decision = "HOLD"; rule = "D3";
    } else if (!["PAY", "HOLD", "ESCALATE"].includes(decision)) { guard = `override: unknown decision ${decision}`; decision = "ESCALATE"; }
    if (guard !== "ok") overrides++;
    if (!f.supplier_on_file) reason += " Supplier is not in the vendor master: DO NOT PAY.";
    const inv = c.invoice;
    return {
      batch: s.batch, invoice_id: inv.invoice_id, customer_number: inv.vendor_id, supplier: inv.vendor_name, amount: Number(inv.invoice_amount),
      decision, rule, reason, matching_failed_rules: ruleText(m.failed_rules), matching_reason: m.verdict === "MISMATCH" ? m.reason : "",
      checkers_agree: m.agree,
      warnings: [f.bank_change_requested ? "bank change requested" : "", f.urgency_note ? `urgency: ${f.urgency_note}` : ""].filter(Boolean),
      bank_on_invoice: mask(inv.remit_bank_account), bank_on_file: mask(c.vendor?.bank_account_on_file), guard,
      tool_called: "", reason_code: "", tool_outcome: "", server_status: "", pay_to_bank_account_id: "", scheduled_pay_date: "", tool_message: "",
      matched_by: m.model, decided_by: "generated decide() + review guard", decided_at: now,
    };
  });
  console.log(`review: ${overrides} decision(s) overridden by the guard`);
  return { entries, overrides };
}

async function actNode(s: S): Promise<Partial<S>> {
  // the payments server imports CSV; a JSON batch uses its CSV twin from INVOICES_CSV
  const csv = s.invoicesFile.toLowerCase().endsWith(".csv") ? s.invoicesFile : process.env.INVOICES_CSV!;
  return { entries: await act(s.entries, csv) };
}

function logNode(s: S): Partial<S> {
  writeOutputs(s.entries, s.mode, s.batch);
  return {};
}

export const invoiceFlow = new StateGraph(State)
  .addNode("load", loadNode).addNode("match", matchNode).addNode("decide", decideNode)
  .addNode("review", reviewNode).addNode("act", actNode).addNode("log", logNode)
  .addEdge(START, "load").addEdge("load", "match").addEdge("match", "decide")
  .addEdge("decide", "review").addEdge("review", "act").addEdge("act", "log").addEdge("log", END)
  .compile();

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const mode = process.argv.includes("--all") ? "all" : "sample";
const invoicesFile = arg("--invoices") ?? process.env.INVOICES_FILE!;
const batch = arg("--batch") ?? "November";
console.log(`batch:  ${batch} (${mode}) from ${invoicesFile.split(/[\\/]/).pop()}`);
const final = await invoiceFlow.invoke({ mode, batch, invoicesFile, plan: "", cases: [], matches: [], facts: [], proposals: [], entries: [], overrides: 0 });
const by = (d: Decision) => final.entries.filter((r: LogEntry) => r.decision === d);
console.log(`\n${final.entries.length} invoices decided: PAY ${by("PAY").length}, HOLD ${by("HOLD").length}, ESCALATE ${by("ESCALATE").length}`);
for (const r of final.entries.filter((r: LogEntry) => r.decision !== "PAY"))
  console.log(`  ${r.invoice_id}  ${r.decision.padEnd(8)} ${r.rule}  ${r.supplier.padEnd(30)} ${r.amount.toFixed(2).padStart(10)}  ${r.matching_failed_rules}`);
