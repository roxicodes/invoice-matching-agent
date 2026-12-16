// Shared data helpers: reading the source files and writing the decision log + dashboard.
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./openrouter.ts";
import { renderDashboard } from "./dashboard.ts";

export type Row = Record<string, string>;
export type Decision = "PAY" | "HOLD" | "ESCALATE";

/** One row of the decision log. */
export type LogEntry = {
  // which invoice
  batch: string; invoice_id: string; customer_number: string; supplier: string; amount: number;
  // the decision
  decision: Decision; rule: string; reason: string;
  // why: the matching node's handoff
  matching_failed_rules: string; matching_reason: string; checkers_agree: boolean; warnings: string[];
  // bank evidence (last 4 digits only)
  bank_on_invoice: string; bank_on_file: string;
  // safety check
  guard: string;
  // the action taken through the payments MCP server
  tool_called: string; reason_code: string; tool_outcome: string; server_status: string;
  pay_to_bank_account_id: string; scheduled_pay_date: string; tool_message: string;
  // who and when
  matched_by: string; decided_by: string; decided_at: string;
};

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

export const readRows = (p: string): Row[] => p.toLowerCase().endsWith(".json")
  ? (JSON.parse(readFileSync(p, "utf8")) as any[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v == null ? "" : String(v).trim()])))
  : parseCsv(readFileSync(p, "utf8"));

/** Write one batch's decision log (JSON + CSV) and mismatch list, then rebuild the combined dashboard. */
export function writeOutputs(entries: LogEntry[], mode: "sample" | "all", batch: string): void {
  const out = join(ROOT, "output"); mkdirSync(out, { recursive: true });
  const slug = batch.toLowerCase().replace(/[^a-z0-9]+/g, "_") + (mode === "sample" ? "_sample" : "");
  writeFileSync(join(out, `decision_log_${slug}.json`), JSON.stringify(entries, null, 2));
  const esc = (v: unknown) => { const t = Array.isArray(v) ? v.join("; ") : String(v ?? ""); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const csv = (rows: Record<string, unknown>[]) => { const cols = Object.keys(rows[0]); return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n"; };
  writeFileSync(join(out, `decision_log_${slug}.csv`), csv(entries));
  const mism = entries.filter((e) => e.matching_failed_rules || !e.checkers_agree).map((e) => ({
    invoice_id: e.invoice_id, customer_number: e.customer_number, supplier: e.supplier, amount: e.amount.toFixed(2),
    failed_rules: e.matching_failed_rules, reason: e.matching_reason, checkers_agree: e.checkers_agree ? "yes" : "NO - needs review",
    decision: e.decision, warnings: e.warnings.join("; "), model: e.matched_by }));
  if (mism.length) writeFileSync(join(out, `mismatches_${slug}.csv`), csv(mism));
  console.log(`log:    wrote output/decision_log_${slug}.json + .csv and output/mismatches_${slug}.csv`);
  buildDashboard();
}

/** One dashboard for every batch logged so far: a batch's full run wins over its 10-invoice test. */
export function buildDashboard(): void {
  const out = join(ROOT, "output");
  const logs = readdirSync(out).filter((f) => /^decision_log_.+\.json$/.test(f));
  const full = new Set(logs.filter((f) => !f.endsWith("_sample.json")).map((f) => f.replace(/\.json$/, "")));
  const entries: LogEntry[] = logs.filter((f) => !(f.endsWith("_sample.json") && full.has(f.replace(/_sample\.json$/, ""))))
    .sort().flatMap((f) => JSON.parse(readFileSync(join(out, f), "utf8")));
  const traces = ["isPalindrome", "decide"].map((n) => join(out, `devgraph_${n}.json`)).filter(existsSync).map((p) => JSON.parse(readFileSync(p, "utf8")));
  const dash = join(ROOT, "dashboard"); mkdirSync(dash, { recursive: true });
  writeFileSync(join(dash, "index.html"), renderDashboard(entries, traces));
  console.log(`log:    dashboard/index.html now shows ${entries.length} invoices from ${new Set(entries.map((e) => e.batch)).size} batch(es)`);
}
