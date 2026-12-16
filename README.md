# invoice-matching-agent

A Python agent that checks every supplier invoice against the vendor master and lists every
**mismatch** for the deciding (payments) agent. Each verdict comes from a **free OpenRouter model**.

```
two record files ──▶ agent.py ──▶ read files ──▶ pair up by customer number ──▶ ask the model (fields + rules) ──▶ verdict: MATCH / MISMATCH + reason
```

- **Inputs:** the vendor master (45 suppliers) and the November invoice batch (120 invoices, as CSV or JSON)
- **Output:** [`output/mismatches.md`](output/mismatches.md) and [`output/mismatches.csv`](output/mismatches.csv)
- **Test run:** [`output/sample_test.md`](output/sample_test.md) (10 pairs, checked before the full run)

## The rules (plain English)

The full text is in [RULES.md](RULES.md). The model reads that exact file, so the rules you read
are the rules it applies.

Each invoice is paired with its supplier by **customer number** (`vendor_id`). An invoice that
breaks **any** rule is a **MISMATCH**:

1. **Supplier on file:** the customer number must belong to one of the 45 suppliers in the vendor
   master. If it doesn't, the invoice is marked **DO NOT PAY**.
2. **Name:** must be the same as on file. Capitals, spacing and punctuation don't matter
   ("Ana Ruiz" = "ANA RUIZ"); different words do.
3. **Bank account:** `remit_bank_account` must equal `bank_account_on_file`, with the same number
   of digits and every digit the same.
4. **Routing number:** must be exactly the same as on file.
5. **Supplier status:** must be active.
6. **Line math:** amount = quantity × unit price, within $1.
7. **Purchase order:** must exist and be open. Under the PO is normal; over the PO by more than $1 is a mismatch.
8. **Receipt:** quantity received = quantity invoiced.
9. **Currency:** USD.

**Not mismatches:**
- rounding under $1
- urgency notes ("pay today", "payroll is due") and the bank-change-requested flag. These are passed on as **warnings**.
- receipt date vs invoice date
- receipt ID vs invoice ID

Every mismatch carries an **action** for the deciding agent: **DO NOT PAY** (supplier not in the
vendor master) or **HOLD** (a person resolves it).

## How a verdict is made

1. **Python pairs the records and computes facts.** It checks whether the supplier exists and
   whether the bank account is digit-for-digit identical.
2. **The model applies the rules** to each pair and returns a verdict, the rules that failed, and a
   one-sentence reason. It judges 10 pairs per call, so 120 invoices take 12 calls, well inside
   free-tier limits.
3. **A Python referee checks the same rules.** If the model and referee disagree, the invoice is
   listed as a mismatch marked **"needs review"**, so a model mistake can never hide a problem.
4. **Free models are tried in order.** Free models are often rate-limited, so `OPENROUTER_MODEL`
   holds a comma-separated list. The output records which model judged each invoice.

**Privacy:** full bank account numbers are never sent to the model or written to the output.
The model sees only the last 4 digits and the true/false result of the exact comparison.

## Run it

1. Get a free key at https://openrouter.ai/keys.
2. Copy `.env.example` to `.env`, then fill in the key and the paths to your two files.
3. Run the agent (only the Python standard library is needed, no installs):

```bash
python agent.py --sample 10      # test on 10 pairs first (half clean, half problems)
python agent.py --all            # every invoice -> output/mismatches.md + .csv
python agent.py --ids INV-1009 INV-1047
```

`.env`, the source CSV and JSON files, and spreadsheets are gitignored. The key and the raw bank
data never enter the repo.

## Next step: the deciding agent

[`deciding-agent/`](deciding-agent/) takes this mismatch list and decides every invoice: **PAY**,
**HOLD** (a clear problem: the bot stops it) or **ESCALATE** (the checkers disagree: a person
decides). It always holds a new bank account. It's built with TypeScript LangGraph,
and its `decide()` function was written by a planner → coder → reviewer graph. See its
[README](deciding-agent/README.md) and the [dashboard](deciding-agent/dashboard/index.html).
