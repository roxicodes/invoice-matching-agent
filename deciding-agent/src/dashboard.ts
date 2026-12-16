// Renders the decision log as one self-contained HTML dashboard (no server, no external files).
import type { LogEntry } from "./data.ts";

/** Server refusals meaning an earlier run already handled the invoice (kept here so the page needs no server code). */
const ALREADY = ["STATUS_NOT_ALLOWED", "DUPLICATE_HOLD", "ALREADY_FINAL", "ALREADY_RELEASED"];

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const money = (n: number) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** log: decision-log rows from one or more batches (each row carries its batch name). */
export function renderDashboard(log: LogEntry[], traces: any[]): string {
  const batches = [...new Set(log.map((r) => r.batch))];
  const traceHtml = traces.map((t) => `
    <div class="trace">
      <div class="th"><b>${esc(t.tests?.length ? (t.code.match(/function\s+(\w+)/)?.[1] ?? "") + "()" : "")}</b>
        <span class="pill ${t.status === "approved" ? "ok" : "bad"}">${esc(t.status)}</span>
        <span class="muted">${t.attempts} attempt(s) · ${t.tests.filter((x: any) => x.pass).length}/${t.tests.length} tests</span></div>
      <ol class="steps">${t.trace.map((e: any) => `<li><span class="node n-${esc(e.node)}">${esc(e.node)}</span> ${esc(e.summary)} <span class="muted">${esc(e.model ?? "")}</span></li>`).join("")}</ol>
    </div>`).join("");

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invoice decisions</title>
<style>
  /* Timeless black on white: one serif for headings, one sans for data, hairline rules, no colour. */
  :root{--bg:#ffffff;--ink:#111111;--muted:#6b6b6b;--line:#d9d9d9;--soft:#f5f5f3}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 "Helvetica Neue",Helvetica,Arial,sans-serif}
  main{max-width:1240px;margin:0 auto;padding:44px 32px 72px}
  h1{font:400 34px/1.15 Georgia,"Times New Roman",serif;letter-spacing:-.01em;margin:0 0 18px;padding-bottom:14px;border-bottom:2px solid var(--ink)}
  h2{font:400 12px/1 "Helvetica Neue",Helvetica,Arial,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--ink);margin:40px 0 14px;padding-bottom:8px;border-bottom:1px solid var(--line)}
  .muted{color:var(--muted)} .sub{color:var(--muted);margin:10px 0 22px;font-size:13px}
  .cards{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid var(--ink);border-bottom:1px solid var(--ink)}
  .card{padding:18px 20px;border-right:1px solid var(--line)} .card:last-child{border-right:0}
  .card .k{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
  .card .v{font:400 44px/1.1 Georgia,"Times New Roman",serif;margin-top:6px;color:var(--ink)} .card .s{color:var(--muted);font-variant-numeric:tabular-nums}
  .card.fix{background:var(--soft)} .card.fix .v{color:var(--ink)!important}
  .flow{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:4px 0}
  .box{border:1px solid var(--ink);padding:7px 12px;background:#fff} .box small{display:block;color:var(--muted);font-size:11px}
  .arrow{color:var(--ink)}
  .bar{display:flex;gap:6px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
  .bar button{background:#fff;color:var(--ink);border:1px solid var(--ink);border-radius:0;padding:6px 16px;cursor:pointer;font:inherit;font-size:13px}
  .bar button:hover{background:var(--soft)} .bar button.on{background:var(--ink);color:#fff}
  .bar input{flex:1;min-width:200px;background:#fff;color:var(--ink);border:0;border-bottom:1px solid var(--ink);padding:7px 2px;font:inherit;outline:none}
  table{width:100%;border-collapse:collapse;border-top:2px solid var(--ink);border-bottom:2px solid var(--ink)}
  th,td{text-align:left;padding:11px 10px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink);font-weight:600;cursor:pointer;user-select:none;border-bottom:1px solid var(--ink)}
  tbody tr:hover{background:var(--soft)}
  td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .chip{display:inline-block;padding:2px 9px;font-size:11px;font-weight:700;letter-spacing:.08em;border:1px solid var(--ink)}
  .chip.PAY{background:#fff;color:var(--ink)} .chip.HOLD{background:var(--ink);color:#fff} .chip.ESCALATE{background:#fff;color:var(--ink);border-style:dashed}
  .chip.AGAIN{background:var(--soft);color:var(--muted);border-color:var(--line)}
  .small{font-size:12px;color:var(--muted)} .warn{color:var(--ink);font-size:12px;font-style:italic} .ovr{color:var(--ink);font-size:12px;font-weight:700;text-decoration:underline}
  .traces{display:grid;grid-template-columns:1fr 1fr;gap:0;border-top:1px solid var(--ink)} .trace{padding:16px 18px 16px 0;border-bottom:1px solid var(--line)}
  .th{display:flex;gap:10px;align-items:center;margin-bottom:6px} .pill{padding:1px 8px;font-size:11px;border:1px solid var(--ink)} .pill.ok{background:#fff} .pill.bad{background:var(--ink);color:#fff}
  .steps{margin:0;padding-left:18px} .steps li{margin:3px 0} .node{font-weight:700;color:var(--ink)}
  @media (max-width:800px){.cards,.traces{grid-template-columns:1fr 1fr}}
</style></head><body><main>
<h1>Invoice decisions</h1>
<div class="bar" id="batches">${["All batches", ...batches].map((b, i) => `<button data-b="${i ? esc(b) : "ALL"}"${i ? "" : ' class="on"'}>${esc(b)}</button>`).join("")}</div>
<div class="sub" id="sub"></div>
<div class="cards" id="cards"></div>

<h2>How each invoice is decided</h2>
<div class="flow">
  <div class="box">load<small>invoice + vendor master</small></div><span class="arrow">→</span>
  <div class="box">match<small>matching agent: free model + referee</small></div><span class="arrow">→</span>
  <div class="box">decide()<small>written by planner → coder → reviewer</small></div><span class="arrow">→</span>
  <div class="box">review guard<small>fixed rule D1 · never pay a failed check</small></div><span class="arrow">→</span>
  <div class="box">act<small>payments MCP server: schedule_payment / place_hold</small></div><span class="arrow">→</span>
  <div class="box">decision log<small>this page</small></div>
</div>
<p class="small">D1 new bank account → HOLD (fixed) · D2 the matching model and Python referee disagree → ESCALATE to a person · D3 any other failed check → HOLD · D4 all 11 checks pass → PAY. HOLD = the bot stops it by itself because the problem is clear; ESCALATE = the bot can't tell. Urgency notes never change a decision. Bank accounts show the last 4 digits only.</p>

<h2>Decision log</h2>
<div class="bar" id="filters">
  <button data-f="ALL" class="on">All</button><button data-f="PAY">Pay</button><button data-f="HOLD">Hold</button><button data-f="ESCALATE">Escalate</button>
  <input id="q" placeholder="Search invoice, supplier, reason…">
</div>
<table id="t"><thead><tr>
  <th data-k="invoice_id">Invoice</th><th data-k="supplier">Supplier</th><th data-k="amount" class="num">Amount</th><th data-k="decision">Decision</th>
  <th data-k="rule">Rule</th><th>Why</th><th data-k="tool_outcome">Action taken</th><th>Bank (invoice / file)</th>
</tr></thead><tbody></tbody></table>

<h2>Planner → coder → reviewer runs</h2>
<div class="traces">${traceHtml || '<div class="muted">No graph runs recorded.</div>'}</div>
</main>
<script>
const ALREADY = ${JSON.stringify(ALREADY)};
const LOG = ${JSON.stringify(log).replace(/</g, "\\u003c")};
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const money = n => "$" + n.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
let filter = "ALL", batch = "ALL", sortKey = "invoice_id", dir = 1;
function drawCards(rows){
  const card = (d, cls, label) => { const r = rows.filter(x => x.decision === d);
    return \`<div class="card \${cls}"><div class="k">\${label}</div><div class="v">\${r.length}</div><div class="s">\${money(r.reduce((a,x) => a + x.amount, 0))}</div></div>\`; };
  const stopped = rows.filter(r => r.decision === "PAY" && r.tool_called && r.tool_outcome !== "DONE" && !ALREADY.includes(r.reason_code)).length;
  document.getElementById("cards").innerHTML = card("PAY","pay","Pay") + card("HOLD","hold","Hold") + card("ESCALATE","esc","Escalate: checkers disagree")
    + \`<div class="card fix"><div class="k">Fixed rule</div><div class="v">\${rows.filter(r => r.rule === "D1").length}</div><div class="s">new bank accounts held, always</div></div>\`;
  const when = rows.map(r => r.decided_at).sort().pop() || "";
  document.getElementById("sub").textContent = \`\${rows.length} invoices · \${batch === "ALL" ? [...new Set(rows.map(r => r.batch))].join(" + ") : batch} · last decided \${when.slice(0,16).replace("T"," ")} UTC · guard overrides: \${rows.filter(r => r.guard !== "ok").length} · payments the server stopped: \${stopped}\`;
}
function draw(){
  const q = document.getElementById("q").value.toLowerCase();
  const inBatch = LOG.filter(r => batch === "ALL" || r.batch === batch);
  drawCards(inBatch);
  const rows = inBatch.filter(r => (filter === "ALL" || r.decision === filter) && JSON.stringify(r).toLowerCase().includes(q))
    .sort((a,b) => (a[sortKey] > b[sortKey] ? 1 : a[sortKey] < b[sortKey] ? -1 : 0) * dir);
  document.querySelector("#t tbody").innerHTML = rows.map(r => \`<tr>
    <td><b>\${esc(r.invoice_id)}</b><div class="small">\${esc(r.customer_number)} · \${esc(r.batch)}</div></td>
    <td>\${esc(r.supplier)}</td>
    <td class="num">$\${r.amount.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2})}</td>
    <td><span class="chip \${r.decision}">\${r.decision}</span></td>
    <td>\${esc(r.rule)}</td>
    <td>\${esc(r.reason)}\${r.matching_failed_rules ? \`<div class="small">Matching: \${esc(r.matching_failed_rules)}\${r.matching_reason ? " - " + esc(r.matching_reason) : ""}</div>\` : ""}
        \${r.warnings.map(w => \`<div class="warn">⚠ \${esc(w)}</div>\`).join("")}
        \${r.guard !== "ok" ? \`<div class="ovr">\${esc(r.guard)}</div>\` : ""}</td>
    <td class="small">\${r.tool_called ? \`<b>\${esc(r.tool_called)}</b> → \${ALREADY.includes(r.reason_code) ? '<span class="chip AGAIN">ALREADY HANDLED</span>' : \`<span class="chip \${r.tool_outcome === "DONE" ? "PAY" : r.tool_outcome === "HELD" ? "HOLD" : "ESCALATE"}">\${esc(r.tool_outcome)}</span>\`}<br>\${esc(r.reason_code)}\${r.scheduled_pay_date ? \`<br>pay \${esc(r.scheduled_pay_date)} to \${esc(r.pay_to_bank_account_id)}\` : ""}\${r.decision === "PAY" && r.tool_outcome !== "DONE" && !ALREADY.includes(r.reason_code) ? '<div class="ovr">server stopped the payment</div>' : ""}\` : "-"}</td>
    <td class="small">\${esc(r.bank_on_invoice)}<br>\${esc(r.bank_on_file || "none on file")}</td></tr>\`).join("")
    || '<tr><td colspan="8" class="muted">No invoices match.</td></tr>';
}
document.querySelectorAll("#filters button").forEach(b => b.onclick = () => {
  document.querySelectorAll("#filters button").forEach(x => x.classList.remove("on")); b.classList.add("on"); filter = b.dataset.f; draw(); });
document.querySelectorAll("#batches button").forEach(b => b.onclick = () => {
  document.querySelectorAll("#batches button").forEach(x => x.classList.remove("on")); b.classList.add("on"); batch = b.dataset.b; draw(); });
document.getElementById("q").oninput = draw;
document.querySelectorAll("th[data-k]").forEach(th => th.onclick = () => { const k = th.dataset.k; dir = sortKey === k ? -dir : 1; sortKey = k; draw(); });
draw();
</script></body></html>`;
}
