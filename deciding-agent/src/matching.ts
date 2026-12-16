// The matching agent as a LangGraph node: same rules (../RULES.md), same referee, same privacy
// as ../agent.py. Python and TypeScript versions are kept in step; this one runs inside the graph.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chat, jsonBlock, ROOT } from "./openrouter.ts";

type Row = Record<string, string>;
export const RULE_NAMES: Record<number, string> = {
  1: "supplier not on file", 2: "name differs", 3: "bank account differs", 4: "routing number differs",
  5: "supplier not active", 6: "line math off", 7: "PO problem", 8: "receipt quantity differs", 9: "not USD",
};
export type Pair = ReturnType<typeof makePair>;
export type MatchResult = {
  invoice_id: string; verdict: "MATCH" | "MISMATCH"; model_rules: number[]; referee_rules: number[];
  failed_rules: number[]; reason: string; agree: boolean; model: string;
};

const num = (s?: string) => (s === undefined || s === "" || isNaN(Number(s)) ? null : Number(s));
const last4 = (s?: string) => (s ? "****" + s.slice(-4) : null);
/** ABA routing numbers are always 9 digits; spreadsheets drop the leading zero (021000089 -> 21000089). */
export const routing = (s?: string) => (s && /^\d{1,9}$/.test(s) ? s.padStart(9, "0") : s ?? "");

/** What the model sees for one pair. Never the full bank account number. */
export function makePair(inv: Row, v?: Row) {
  const qty = num(inv.invoiced_quantity), price = num(inv.unit_price), amt = num(inv.invoice_amount);
  return {
    invoice_id: inv.invoice_id,
    customer_number: inv.vendor_id,
    supplier_on_file: !!v,
    name_on_invoice: inv.vendor_name,
    name_on_file: v?.vendor_name ?? null,
    supplier_status_on_file: v?.vendor_status ?? null,
    bank_account: {
      invoice: last4(inv.remit_bank_account), on_file: last4(v?.bank_account_on_file),
      invoice_digit_count: (inv.remit_bank_account ?? "").length, on_file_digit_count: v ? v.bank_account_on_file.length : null,
      identical: !!v && inv.remit_bank_account === v.bank_account_on_file,
    },
    routing_number_on_invoice: routing(inv.remit_routing_number),
    routing_number_on_file: v ? routing(v.routing_number_on_file) : null,
    quantity: qty, unit_price: price, invoice_amount: amt,
    quantity_x_unit_price: qty !== null && price !== null ? Math.round(qty * price * 100) / 100 : null,
    po_number: inv.po_number || null, po_amount: num(inv.po_amount), po_status: inv.po_status || null,
    received_quantity: num(inv.received_quantity),
    currency: inv.currency,
  };
}

const normName = (s: string | null) => (s ?? "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();

/** The Python-style referee: the same 9 rules, no model. */
export function referee(p: Pair): number[] {
  if (!p.supplier_on_file) return [1];
  const f: number[] = [];
  if (normName(p.name_on_invoice) !== normName(p.name_on_file)) f.push(2);
  if (!p.bank_account.identical) f.push(3);
  if (p.routing_number_on_invoice !== p.routing_number_on_file) f.push(4);
  if ((p.supplier_status_on_file ?? "").toLowerCase() !== "active") f.push(5);
  if (p.quantity_x_unit_price === null || p.invoice_amount === null || Math.abs(p.invoice_amount - p.quantity_x_unit_price) > 1) f.push(6);
  if (!p.po_number || (p.po_status ?? "").toLowerCase() !== "open" || p.po_amount === null || (p.invoice_amount ?? 0) > p.po_amount + 1) f.push(7);
  if (p.received_quantity !== p.quantity) f.push(8);
  if ((p.currency ?? "").toUpperCase() !== "USD") f.push(9);
  return f;
}

function systemPrompt(): string {
  return "You are an accounts-payable matching agent. For each invoice/supplier pair you get, apply EVERY rule below and decide MATCH or MISMATCH.\n\n"
    + readFileSync(join(ROOT, "..", "RULES.md"), "utf8")
    + "\n\nNotes on the input: bank_account.identical was computed by exact digit comparison; trust it (only the last 4 digits are shown). "
    + "If the digit counts differ, say so in the reason. Routing numbers are already normalized to 9 digits. Fields that are null are missing.\n\n"
    + 'Reply with JSON only, no prose, in exactly this shape:\n{"results": [{"invoice_id": "INV-0000", "verdict": "MATCH" or "MISMATCH", '
    + '"failed_rules": [rule numbers, empty if MATCH], "reason": "one short sentence naming each failed field and both values; \'all fields agree\' if MATCH"}]}\n'
    + "Return one result per pair, in the same order.";
}

/** Ask the model about up to 10 pairs at once, then reconcile with the referee. */
export async function matchBatch(pairs: Pair[]): Promise<MatchResult[]> {
  let results: any[] = [], model = "";
  for (let tries = 0; tries < 3; tries++) {
    const r = await chat([{ role: "system", content: systemPrompt() }, { role: "user", content: JSON.stringify({ pairs }, null, 1) }]);
    try {
      results = jsonBlock<{ results: any[] }>(r.text).results;
      if (results.map((x) => x.invoice_id).join() !== pairs.map((p) => p.invoice_id).join()) throw new Error("wrong invoices or order");
      model = r.model; break;
    } catch (e) { console.log(`    unusable model reply (${(e as Error).message}); asking again`); results = []; }
  }
  if (!results.length) throw new Error("model kept returning unusable replies");
  return pairs.map((p, i) => {
    const res = results[i], ref = referee(p);
    const model_rules = [...new Set<number>((res.failed_rules ?? []).map(Number).filter((n: number) => RULE_NAMES[n]))].sort((a, b) => a - b);
    const modelSays = String(res.verdict).toUpperCase() === "MISMATCH" || model_rules.length > 0;
    // supplier not on file: the other supplier rules can't be checked, so listing them too is fine
    const sameRules = model_rules.join() === ref.join() || (ref.join() === "1" && model_rules.includes(1));
    const agree = modelSays === ref.length > 0 && (!ref.length || sameRules);
    return {
      invoice_id: p.invoice_id, verdict: modelSays || ref.length ? "MISMATCH" : "MATCH", model_rules, referee_rules: ref,
      failed_rules: [...new Set([...ref, ...model_rules])].sort((a, b) => a - b), reason: String(res.reason ?? ""), agree, model,
    };
  });
}
