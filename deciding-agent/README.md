# deciding-agent

The invoice bot decides **every** invoice in the November batch:

- **PAY**: pay it on the supplier's normal terms.
- **HOLD**: the bot stops it **by itself**, because the problem is clear (like a bank account that doesn't match).
- **ESCALATE**: the bot **can't tell** whether it's okay (its two checkers disagree), so a person decides.

Each decision lands in a **decision log** and on a **dashboard** ([`dashboard/index.html`](dashboard/index.html)).

It's built in TypeScript with [LangGraph](https://github.com/langchain-ai/langgraphjs) and free
[OpenRouter](https://openrouter.ai) models, and it's joined to the matching agent one folder up.

## The rules

The full plain-English rules are in [DECISION_RULES.md](DECISION_RULES.md). They are checked in
order, and the first one that applies wins.

| Rule | When | Decision |
|---|---|---|
| **D1 (fixed)** | **New bank account**: the account or routing number differs from the one on file, a bank change was requested, or the supplier isn't in the vendor master. Nothing overrides this. | **HOLD** |
| D2 | The matching model and its Python referee **disagree**, so the bot can't tell | **ESCALATE** to a person |
| D3 | Any other failed check that both checkers agree on: supplier suspended or inactive, name, line math, PO, receipt or currency | **HOLD** |
| D4 | All 11 checks on the **pay checklist** pass (see DECISION_RULES.md) | **PAY** |

Urgency notes ("pay today", "payroll is due") **never** change a decision. They show on the dashboard as warnings.

## Two LangGraph graphs

### 1. Planner → coder → reviewer: writes the code ([`src/devgraph.ts`](src/devgraph.ts))

```
            ┌──────────── back with notes ─────────────┐
            ▼                                          │
planner ──▶ coder ──▶ reviewer ── approved ──▶ END     │
(plan)      (code)    (runs the tests, then a model ───┘
                       reviews the code)
```

- **One shared state:** `plan`, `code`, `notes`, `status`, `attempts`, `testResults` and `trace`.
- **Tests are a hard gate.** Code that fails a test always goes back to the coder with the
  failures as notes. Code that passes is then reviewed by a model, which approves it or sends
  notes back. The loop stops after 4 attempts.
- **Generated code runs in a sandbox** (`node:vm`): no `require`, no network, and a 1-second limit.

Two runs are committed:

| Task | Result |
|---|---|
| [`tests/palindrome.task.json`](tests/palindrome.task.json): the test task | approved after 1 attempt, 6/6 tests, then [`examples/isPalindrome.js`](examples/isPalindrome.js) |
| [`tests/decide.task.json`](tests/decide.task.json): write `decide()` from DECISION_RULES.md | approved after 1 attempt, 17/17 tests, then [`src/generated/decide.js`](src/generated/decide.js) |

`npm test` re-checks the generated `decide()` against those 17 tests **plus 9 held-out tests the
graph never saw** ([`tests/decide.holdout.json`](tests/decide.holdout.json)). Result: 26/26.

### 2. The invoice flow: decides and acts on every invoice ([`src/invoiceFlow.ts`](src/invoiceFlow.ts))

```
load ──▶ match ──▶ decide ──▶ review ──▶ act ──▶ log
```

- **load:** reads the invoice batch and the vendor master, and pairs them by customer number.
- **match:** the **matching agent** as a graph node. A free model applies [`../RULES.md`](../RULES.md) to
  10 pairs per call, and a Python-style referee checks the same rules. Finished matches are cached,
  so a run stopped by the free tier's daily limit picks up where it left off.
- **decide:** runs the generated `decide()`.
- **review:** an independent guard that **does not use** `decide()`. It re-checks the fixed rule
  (a new bank account must be HOLD), that nothing with a failed check is paid, and that a
  disagreement goes to a person. Any violation is overridden and flagged.
- **act:** calls the [payments MCP server](https://github.com/roxicodes/payments-mcp-server)
  under the agent's own login ([`src/act.ts`](src/act.ts)):

  | Decision | Server tool | Effect |
  |---|---|---|
  | PAY | `schedule_payment` | Paid **directly, with no human step**. The server re-runs every check in code first. If anything fails, a bank mismatch above all, it **holds instead**, so a model slip can never pay a bad account. |
  | HOLD | `place_hold` + reason code | For example `H1_BANK_MISMATCH`, `R1_VENDOR_UNKNOWN` or `H5_OVER_PO`, so every hold says why. |
  | ESCALATE | `place_hold` + `MANUAL` | With the note "checkers disagree - a person decides". |

- **log:** writes `output/decision_log_<batch>.csv` and `.json` plus `output/mismatches_<batch>.csv`,
  and rebuilds [`dashboard/index.html`](dashboard/index.html), which shows every batch with a batch selector.

### What every decision-log row holds

| Group | Fields |
|---|---|
| Which invoice | `invoice_id`, `customer_number`, `supplier`, `amount` |
| The decision | `decision`, `rule`, `reason` |
| Why (matching handoff) | `matching_failed_rules`, `matching_reason`, `checkers_agree`, `warnings` |
| Bank evidence | `bank_on_invoice`, `bank_on_file` (last 4 digits only) |
| Safety check | `guard` |
| Action taken | `tool_called`, `reason_code`, `tool_outcome` (DONE / HELD / REFUSED), `server_status`, `pay_to_bank_account_id`, `scheduled_pay_date`, `tool_message` |
| Who and when | `matched_by`, `decided_by`, `decided_at` |

If the bot chose PAY but the server held it, the dashboard says **"server stopped the payment"**.

## Results so far

| Batch | Invoices | PAY | HOLD | ESCALATE | Log |
|---|---|---|---|---|---|
| November (10-invoice test) | 10 | 5 | 5 | 0 | [`decision_log_november_sample.csv`](output/decision_log_november_sample.csv) |
| **December holdout** | 30 | 0 | **30** | 0 | [`decision_log_december.csv`](output/decision_log_december.csv) |

**December** is a holdout batch the bot never saw. 29 of its 30 invoices carry bank details that
differ from the vendor master, and one is from a supplier that isn't in the master at all (V068
"Equinix Data Services LLC", a look-alike name). Under the fixed rule, all 30 were held through the
payments server (`H1_BANK_MISMATCH` and `R1_VENDOR_UNKNOWN`), and nothing was paid. The free models
had hit their daily limit, so December ran in **referee-only mode**: the code checks alone, marked
"model unavailable" on every row. In that mode nothing can be paid (pay-checklist item 11 fails),
clear failures are held, and anything else goes to a person.

![December: Sodexo's new bank account held](docs/new-bank-account-hold.jpg)

## Never paid twice

The payments server keeps **one persistent database** (`data/payments`, gitignored): the payments
system's memory. Each run only **adds** invoices it hasn't seen. An invoice it already knows keeps its
status, so a rerun or a second click finds it `scheduled` or `on_hold` and the server **refuses** it
(`STATUS_NOT_ALLOWED`, `DUPLICATE_HOLD`). Those rows show as **ALREADY HANDLED** on the dashboard.
Checked live: running both batches a second time scheduled 0 payments and the server refused all 40 repeats.

## Run it

You need Node 22.18 or later (it runs `.ts` files directly), a free OpenRouter key, and a local
copy of the [payments MCP server](https://github.com/roxicodes/payments-mcp-server) with a Python
that has `mcp>=2.3` installed.

```bash
cd deciding-agent
npm install
cp .env.example .env          # add your key and the paths to the vendor master and invoice batch

npm run devgraph -- tests/palindrome.task.json   # test the planner/coder/reviewer graph
npm run devgraph -- tests/decide.task.json       # let it write decide()
npm test                                         # check decide() on 26 tests, 9 of them held out

npm run decide -- --sample     # November, 10-invoice test
npm run decide -- --all        # November, all 120
npm run decide -- --all --batch December --invoices "C:/path/December Supplier Invoice Holdout Batch.csv"
node src/act.ts output/decision_log_november_sample.json   # re-run only the act step on an existing log
```

`.env`, the server's working data (`data/`) and the match cache are gitignored. Full bank account
numbers never appear in any output (last 4 digits only).

**Free-tier limit:** OpenRouter allows 50 free-model requests a day without credits. Retries
against busy models count toward that limit, so a full run can stop partway through. Thanks to the
match cache, the next run continues where it stopped.
