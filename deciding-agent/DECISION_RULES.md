# Decision rules (plain English)

The deciding bot gives every invoice exactly one decision:

- **PAY**: every check passed, so pay it on the supplier's normal terms.
- **HOLD**: the bot stops it **by itself**, because the problem is clear (for example, a bank
  account that doesn't match). It stays stopped until the problem is fixed.
- **ESCALATE**: the bot **can't tell** whether it's okay, so it hands the invoice to a person,
  who decides.

The rules are checked **in this order**, and the first one that applies wins.

**D1. Always hold a new bank account. (FIXED: nothing overrides it.)**
The bank account counts as *new* if **any** of these is true:
- the bank account on the invoice is not exactly the account on file
- the routing number on the invoice is not exactly the routing number on file
- the invoice says the bank details changed (bank change requested)
- the supplier isn't in the vendor master, so there's no account on file to trust.
  These invoices must also never be paid.

Decision: **HOLD**.

**D2. The checkers disagree.** The matching agent's model and its Python referee came to
different answers about the invoice, so the bot can't tell whether it's okay.
Decision: **ESCALATE** to a person.

**D3. Any other failed check.** Both checkers agree that something failed: the supplier is
suspended or inactive, the name differs, the line math is off, there's a PO problem, the
received quantity differs, or it isn't USD.
Decision: **HOLD**.

**D4. Everything passes.** Decision: **PAY**.

## Pay checklist: all 11 must pass for PAY

| # | Check | Pay needs |
|---|---|---|
| 1 | Known supplier: the customer number is one of the 45 in the vendor master | YES |
| 2 | Active supplier: not suspended or inactive | YES |
| 3 | Matching bank account: same digits, and the same number of digits, as on file | YES |
| 4 | Matching routing number | YES |
| 5 | Bank change requested | NO |
| 6 | Name matches the name on file (ignoring case, spacing and punctuation) | YES |
| 7 | Line math: amount = quantity × unit price, within $1 | YES |
| 8 | PO exists, is open, and the invoice isn't over it by more than $1 | YES |
| 9 | Received quantity = invoiced quantity | YES |
| 10 | Currency is USD | YES |
| 11 | The matching model and the Python referee both say MATCH | YES |

**Urgency notes never change a decision.** Notes such as "pay today", "payroll is due" or
"credit hold" are shown on the dashboard as warnings. They can't move an invoice to PAY or make
a payment faster.
