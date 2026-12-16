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

### 2. The invoice flow: decides every invoice ([`src/invoiceFlow.ts`](src/invoiceFlow.ts))

```
join ──▶ decide ──▶ review ──▶ log
```

- **join:** pairs each invoice with the vendor master and with the **matching agent's** verdict
  (`../output/mismatches.csv`). An invoice missing from the mismatch list is a match.
- **decide:** runs the generated `decide()`.
- **review:** an independent guard that **does not use** `decide()`. It re-checks the fixed rule
  (a new bank account must be HOLD), that nothing with a failed check is paid, and that a
  disagreement goes to a person. Any violation is overridden and flagged on the dashboard.
- **log:** writes [`output/decision_log.csv`](output/decision_log.csv),
  [`output/decision_log.json`](output/decision_log.json) and the dashboard.

## Run it

You need Node 22.18 or later (it runs `.ts` files directly) and a free OpenRouter key.

```bash
cd deciding-agent
npm install
cp .env.example .env          # add your key and the paths to the vendor master and invoice batch

npm run devgraph -- tests/palindrome.task.json   # test the planner/coder/reviewer graph
npm run devgraph -- tests/decide.task.json       # let it write decide()
npm test                                         # check decide() on 26 tests, 9 of them held out

python ../agent.py --sample 10 && npm run decide -- --sample    # 10-invoice test
python ../agent.py --all       && npm run decide -- --all       # all 120 -> dashboard/index.html
```

`.env` is gitignored, and full bank account numbers never appear in any output (last 4 digits only).
