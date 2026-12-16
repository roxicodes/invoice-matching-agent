// Renders the decision log as one self-contained HTML dashboard (no server, no external files).
import type { LogEntry } from "./data.ts";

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
  :root{--bg:#0b0d12;--panel:#12151c;--line:#232836;--text:#e6e8ee;--muted:#8a91a3;--pay:#3ecf8e;--hold:#f26d6d;--esc:#f5b546;--blue:#5b8cff}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  main{max-width:1280px;margin:0 auto;padding:28px 24px 60px}
  h1{font-size:22px;margin:0 0 4px} h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:32px 0 12px}
  .muted{color:var(--muted)} .sub{color:var(--muted);margin-bottom:22px}
  .cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px}
  .card .k{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)} .card .v{font-size:30px;font-weight:700;margin-top:4px} .card .s{color:var(--muted)}
  .card.pay .v{color:var(--pay)} .card.hold .v{color:var(--hold)} .card.esc .v{color:var(--esc)} .card.fix{border-color:#5a2b31;background:#1a1114}
  .flow{display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
  .box{border:1px solid var(--line);border-radius:8px;padding:6px 10px;background:#161a23} .box small{display:block;color:var(--muted);font-size:11px}
  .arrow{color:var(--muted)}
  .bar{display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap}
  .bar button{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:999px;padding:6px 14px;cursor:pointer;font:inherit}
  .bar button.on{border-color:var(--blue);background:#17213a} .bar input{flex:1;min-width:200px;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit}
  table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
  th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top} th{font-size:12px;color:var(--muted);font-weight:600;cursor:pointer;user-select:none}
  td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .chip{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:700}
  .chip.PAY{background:#11301f;color:var(--pay)} .chip.HOLD{background:#3a1519;color:var(--hold)} .chip.ESCALATE{background:#3a2a0f;color:var(--esc)}
  .small{font-size:12px;color:var(--muted)} .warn{color:var(--esc);font-size:12px} .ovr{color:var(--hold);font-size:12px;font-weight:600}
  .traces{display:grid;grid-template-columns:1fr 1fr;gap:12px} .trace{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px}
  .th{display:flex;gap:10px;align-items:center;margin-bottom:6px} .pill{border-radius:999px;padding:1px 9px;font-size:12px} .pill.ok{background:#11301f;color:var(--pay)} .pill.bad{background:#3a1519;color:var(--hold)}
  .steps{margin:0;padding-left:18px} .steps li{margin:3px 0} .node{font-weight:600} .n-planner{color:#9fb7ff} .n-coder{color:#c9a7ff} .n-reviewer{color:var(--pay)}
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
const LOG = ${JSON.stringify(log).replace(/</g, "\\u003c")};
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const money = n => "$" + n.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
let filter = "ALL", batch = "ALL", sortKey = "invoice_id", dir = 1;
function drawCards(rows){
  const card = (d, cls, label) => { const r = rows.filter(x => x.decision === d);
    return \`<div class="card \${cls}"><div class="k">\${label}</div><div class="v">\${r.length}</div><div class="s">\${money(r.reduce((a,x) => a + x.amount, 0))}</div></div>\`; };
  const stopped = rows.filter(r => r.decision === "PAY" && r.tool_called && r.tool_outcome !== "DONE").length;
  document.getElementById("cards").innerHTML = card("PAY","pay","Pay") + card("HOLD","hold","Hold") + card("ESCALATE","esc","Escalate: checkers disagree")
    + \`<div class="card fix"><div class="k">Fixed rule</div><div class="v" style="color:var(--hold)">\${rows.filter(r => r.rule === "D1").length}</div><div class="s">new bank accounts held, always</div></div>\`;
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
    <td class="small">\${r.tool_called ? \`<b>\${esc(r.tool_called)}</b> → <span class="chip \${r.tool_outcome === "DONE" ? "PAY" : r.tool_outcome === "HELD" ? "HOLD" : "ESCALATE"}">\${esc(r.tool_outcome)}</span><br>\${esc(r.reason_code)}\${r.scheduled_pay_date ? \`<br>pay \${esc(r.scheduled_pay_date)} to \${esc(r.pay_to_bank_account_id)}\` : ""}\${r.decision === "PAY" && r.tool_outcome !== "DONE" ? '<div class="ovr">server stopped the payment</div>' : ""}\` : "-"}</td>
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
