// The act step: turns each decision into a call on the payments MCP server, under the agent's own login.
//
//   PAY      -> schedule_payment(invoice_id)                      the server re-checks everything in code
//                                                                 and holds instead if anything fails
//   HOLD     -> place_hold(invoice_id, <reason code>, <reason>)   e.g. H1_BANK_MISMATCH
//   ESCALATE -> place_hold(invoice_id, MANUAL, "checkers disagree - a person decides: ...")
//
// The server keeps ONE persistent database (data/payments, gitignored): the payments system's memory.
// Each run only ADDS invoices it hasn't seen; a known invoice keeps its status, so a rerun or a second
// click finds it already scheduled / on hold and the server REFUSES it - nothing is ever paid twice.
// Run on its own against an existing decision log:
//   node src/act.ts output/decision_log_november_sample.json [invoices.csv]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "./openrouter.ts";
import { readRows, writeOutputs, type LogEntry, type Row } from "./data.ts";

/** Server refusals that mean "an earlier run already handled this invoice". */
export const ALREADY = ["STATUS_NOT_ALLOWED", "DUPLICATE_HOLD", "ALREADY_FINAL", "ALREADY_RELEASED"];

const routing = (s?: string) => (s && /^\d{1,9}$/.test(s) ? s.padStart(9, "0") : s ?? "");

/** The server's reason code for a HOLD, most serious first. */
export function holdCode(inv: Row, v?: Row): string {
  const n = (s?: string) => Number(s || "NaN");
  if (!v) return "R1_VENDOR_UNKNOWN";
  if (inv.remit_bank_account !== v.bank_account_on_file || routing(inv.remit_routing_number) !== routing(v.routing_number_on_file)) return "H1_BANK_MISMATCH";
  if ((inv.bank_change_requested ?? "").toUpperCase() === "Y") return "H2_BANK_CHANGE_REQUESTED";
  if ((v.vendor_status ?? "").toLowerCase() !== "active") return "R2_VENDOR_NOT_ACTIVE";
  if (!inv.po_number) return "H3_NO_PO";
  if ((inv.po_status ?? "").toLowerCase() !== "open") return "H4_PO_NOT_OPEN";
  if (n(inv.invoice_amount) > n(inv.po_amount) + 1) return "H5_OVER_PO";
  if (n(inv.received_quantity) < n(inv.invoiced_quantity)) return "H6_SHORT_RECEIPT";
  if (Math.abs(n(inv.invoiced_quantity) * n(inv.unit_price) - n(inv.invoice_amount)) > 1) return "H7_LINES_NE_HEADER";
  if ((inv.currency ?? "").toUpperCase() !== "USD") return "H10_CURRENCY_NOT_USD";
  return "MANUAL"; // e.g. a name difference: the server has no code for it
}

export async function act(entries: LogEntry[], invoicesCsv: string = process.env.INVOICES_CSV!): Promise<LogEntry[]> {
  const dir = process.env.PAYMENTS_SERVER_DIR, py = process.env.PAYMENTS_PYTHON;
  const vendorsCsv = process.env.VENDORS_CSV!;
  if (!dir || !py || !invoicesCsv) throw new Error("Set PAYMENTS_SERVER_DIR, PAYMENTS_PYTHON and INVOICES_CSV in .env (see .env.example)");
  const invoices = new Map(readRows(invoicesCsv).map((r) => [r.invoice_id, r]));
  const vendors = new Map(readRows(vendorsCsv).map((r) => [r.vendor_id, r]));

  // persistent server data: add only new invoices, never reset a known one
  const data = join(ROOT, "data", "payments");
  mkdirSync(data, { recursive: true });
  const imported = execFileSync(py, [join(dir, "import_csv.py"), vendorsCsv, invoicesCsv, data], { encoding: "utf8" });
  for (const line of imported.split("\n").filter((l) => /^invoices:|^WARNING/.test(l))) console.log(`act:    ${line.replace(/: .*local_invoices\.db: /, ": ")}`);

  const transport = new StdioClientTransport({
    command: py, args: [join(dir, "server.py")], stderr: "ignore",
    env: { ...(process.env as Record<string, string>), AGENT_LOGIN: process.env.AGENT_LOGIN ?? "invoice-agent",
      PAYMENTS_VENDORS_DB: join(data, "local_vendors.db"), PAYMENTS_INVOICES_DB: join(data, "local_invoices.db") },
  });
  const client = new Client({ name: "deciding-agent", version: "1.0.0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort().join(",");
  if (tools !== "place_hold,schedule_payment,send_to_approval_queue") throw new Error(`payments server must expose exactly 3 tools, got ${tools}`);

  const out: LogEntry[] = [];
  for (const e of entries) {
    const inv = invoices.get(e.invoice_id)!, v = vendors.get(e.customer_number);
    let name: string, args: Record<string, string>, code = "";
    if (e.decision === "PAY") { name = "schedule_payment"; args = { invoice_id: e.invoice_id }; }
    else if (e.decision === "HOLD") { code = holdCode(inv, v); name = "place_hold"; args = { invoice_id: e.invoice_id, reason_code: code, note: `${e.rule}: ${e.reason}`.slice(0, 500) }; }
    else { code = "MANUAL"; name = "place_hold"; args = { invoice_id: e.invoice_id, reason_code: code, note: `D2: ${e.matched_by.startsWith("model unavailable") ? "second checker unavailable" : "checkers disagree"} - a person decides. ${e.matching_reason}`.slice(0, 500) }; }
    const res: any = await client.callTool({ name, arguments: args });
    const text: string = res.content?.[0]?.text ?? "";
    const outcome = res.isError ? (text.includes("REFUSED") ? "REFUSED" : "INVALID_INPUT") : text.split(":")[0].trim();
    const status = text.match(/\(\w+ -> (\w+)\)/)?.[1] ?? text.match(/status unchanged: (\w+)/)?.[1] ?? "";
    const paid = text.match(/account on file \(([^)]+)\) for (\d{4}-\d{2}-\d{2})/);
    out.push({
      ...e, tool_called: name, reason_code: text.match(/Reason: (\S+)/)?.[1] ?? code, tool_outcome: outcome, server_status: status,
      pay_to_bank_account_id: paid?.[1] ?? "", scheduled_pay_date: paid?.[2] ?? "", tool_message: text.replace(/\s+/g, " ").slice(0, 400),
    });
  }
  await client.close();
  const n = (o: string) => out.filter((x) => x.tool_outcome === o).length;
  console.log(`act:    ${out.length} tool calls - DONE ${n("DONE")}, HELD ${n("HELD")}, REFUSED ${n("REFUSED")}`);
  const again = out.filter((x) => ALREADY.includes(x.reason_code)).length;
  if (again) console.log(`act:    ${again} invoice(s) were already handled in an earlier run - the server refused to act twice`);
  const blocked = out.filter((x) => x.decision === "PAY" && x.tool_outcome !== "DONE" && !ALREADY.includes(x.reason_code));
  for (const b of blocked) console.log(`act:    ${b.invoice_id} bot chose PAY but the server ${b.tool_outcome}: ${b.reason_code}`);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]).endsWith("act.ts")) {
  const file = resolve(process.argv[2] ?? join(ROOT, "output", "decision_log_sample.json"));
  const entries: LogEntry[] = JSON.parse(readFileSync(file, "utf8"));
  const acted = await act(entries, process.argv[3] ?? process.env.INVOICES_CSV!);
  writeOutputs(acted, file.includes("sample") ? "sample" : "all", entries[0]?.batch ?? "November");
}
