// The deciding bot: ONE LangGraph flow, matching agent included, that decides PAY / HOLD / ESCALATE
// for every invoice and logs it.
//
//   npm run decide -- --sample     # 10 invoices (5 clean, 5 with problems) - test first
//   npm run decide -- --all        # all 120
//
//   load ──▶ match ──▶ decide ──▶ review ──▶ log
//   load:   reads the invoice batch and the vendor master, pairs them by customer number
//   match:  the matching agent - a free OpenRouter model applies ../RULES.md to each pair
//           (10 pairs per call) and a Python-style referee checks the same rules
//   decide: decide() - written by the planner/coder/reviewer graph (src/generated/decide.js)
//   review: an independent guard that does NOT use decide(): re-checks the fixed rule (new bank
//           account = HOLD), "never pay a failed check" and "disagreement goes to a person"
//   log:    writes the decision log, the mismatch list and the dashboard
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./openrouter.ts";
import { makePair, matchBatch, referee, routing, RULE_NAMES, type Pair, type MatchResult } from "./matching.ts";
import { decide } from "./generated/decide.js";
import { renderDashboard } from "./dashboard.ts";

type Row = Record<string, string>;
type Decision = "PAY" | "HOLD" | "ESCALATE";
export type Facts = {
  supplier_on_file: boolean; bank_account_matches_file: boolean; routing_matches_file: boolean;
  bank_change_requested: boolean; supplier_status: string | null; matching_verdict: "MATCH" | "MISMATCH";
  failed_rules: number[]; matching_agents_agree: boolean; urgency_note: string;
};
type Case = { invoice: Row; vendor?: Row; pair: Pair };
export type LogEntry = {
  invoice_id: string; customer_number: string; supplier: string; amount: number; decision: Decision; rule: string;
  reason: string; matching_failed_rules: string; matching_reason: string; checkers_agree: boolean; warnings: string[];
  bank_on_invoice: string; bank_on_file: string; guard: string; matched_by: string; decided_by: string; decided_at: string;
};

// ------------------------------------------------------------------ data
export function parseCsv(text: string): Row[] {
  const rows: string[][] = []; let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.replace(/^﻿/, "").trim(), (r[i] ?? "").trim()])));
}
const readRows = (p: string): Row[] => p.toLowerCase().endsWith(".json")
  ? (JSON.parse(readFileSync(p, "utf8")) as any[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v == null ? "" : String(v).trim()])))
  : parseCsv(readFileSync(p, "utf8"));
const mask = (s?: string) => (s ? "****" + s.slice(-4) : "");
const ruleText = (rules: number[]) => rules.map((r) => `${r} ${RULE_NAMES[r]}`).join("; ");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ one shared state
const State = Annotation.Root({
  mode: Annotation<"sample" | "all">(),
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
  const invoices = readRows(process.env.INVOICES_FILE!);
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

async function matchNode(s: S): Promise<Partial<S>> {
  const matches: MatchResult[] = [];
  for (let i = 0; i < s.cases.length; i += 10) {
    const batch = s.cases.slice(i, i + 10).map((c) => c.pair);
    console.log(`match:  pairs ${i + 1}-${i + batch.length}`);
    matches.push(...(await matchBatch(batch)));
    if (i + 10 < s.cases.length) await sleep(3000);
  }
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
      invoice_id: inv.invoice_id, customer_number: inv.vendor_id, supplier: inv.vendor_name, amount: Number(inv.invoice_amount),
      decision, rule, reason, matching_failed_rules: ruleText(m.failed_rules), matching_reason: m.verdict === "MISMATCH" ? m.reason : "",
      checkers_agree: m.agree,
      warnings: [f.bank_change_requested ? "bank change requested" : "", f.urgency_note ? `urgency: ${f.urgency_note}` : ""].filter(Boolean),
      bank_on_invoice: mask(inv.remit_bank_account), bank_on_file: mask(c.vendor?.bank_account_on_file), guard,
      matched_by: m.model, decided_by: "generated decide() + review guard", decided_at: now,
    };
  });
  console.log(`review: ${overrides} decision(s) overridden by the guard`);
  return { entries, overrides };
}

function logNode(s: S): Partial<S> {
  const out = join(ROOT, "output"); mkdirSync(out, { recursive: true });
  const name = s.mode === "all" ? "decision_log" : "decision_log_sample";
  writeFileSync(join(out, `${name}.json`), JSON.stringify(s.entries, null, 2));
  const esc = (v: unknown) => { const t = Array.isArray(v) ? v.join("; ") : String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const csv = (rows: Record<string, unknown>[]) => { const cols = Object.keys(rows[0]); return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n"; };
  writeFileSync(join(out, `${name}.csv`), csv(s.entries));
  // the mismatch list from the matching node, saved for the repo
  const mism = s.entries.filter((e) => e.matching_failed_rules || !e.checkers_agree).map((e) => ({
    invoice_id: e.invoice_id, customer_number: e.customer_number, supplier: e.supplier, amount: e.amount.toFixed(2),
    failed_rules: e.matching_failed_rules, reason: e.matching_reason, checkers_agree: e.checkers_agree ? "yes" : "NO - needs review",
    decision: e.decision, warnings: e.warnings.join("; "), model: e.matched_by }));
  if (mism.length) writeFileSync(join(out, s.mode === "all" ? "mismatches.csv" : "mismatches_sample.csv"), csv(mism));
  const traces = ["isPalindrome", "decide"].map((n) => join(out, `devgraph_${n}.json`)).filter(existsSync).map((p) => JSON.parse(readFileSync(p, "utf8")));
  const dash = join(ROOT, "dashboard"); mkdirSync(dash, { recursive: true });
  writeFileSync(join(dash, s.mode === "all" ? "index.html" : "sample.html"), renderDashboard(s.entries, traces, s.mode, s.overrides));
  console.log(`log:    wrote output/${name}.json + .csv, the mismatch list and dashboard/${s.mode === "all" ? "index" : "sample"}.html`);
  return {};
}

export const invoiceFlow = new StateGraph(State)
  .addNode("load", loadNode).addNode("match", matchNode).addNode("decide", decideNode)
  .addNode("review", reviewNode).addNode("log", logNode)
  .addEdge(START, "load").addEdge("load", "match").addEdge("match", "decide")
  .addEdge("decide", "review").addEdge("review", "log").addEdge("log", END)
  .compile();

const mode = process.argv.includes("--all") ? "all" : "sample";
const final = await invoiceFlow.invoke({ mode, plan: "", cases: [], matches: [], facts: [], proposals: [], entries: [], overrides: 0 });
const by = (d: Decision) => final.entries.filter((r: LogEntry) => r.decision === d);
console.log(`\n${final.entries.length} invoices decided: PAY ${by("PAY").length}, HOLD ${by("HOLD").length}, ESCALATE ${by("ESCALATE").length}`);
for (const r of final.entries.filter((r: LogEntry) => r.decision !== "PAY"))
  console.log(`  ${r.invoice_id}  ${r.decision.padEnd(8)} ${r.rule}  ${r.supplier.padEnd(30)} ${r.amount.toFixed(2).padStart(10)}  ${r.matching_failed_rules}`);
