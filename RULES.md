# Matching rules (plain English)

Each invoice is paired with one supplier from the vendor master using the **customer number**
(`vendor_id`). Then every rule below is checked. An invoice that breaks **any** rule is a
**MISMATCH**; an invoice that passes all of them is a **MATCH**.

1. **Supplier on file.** The customer number on the invoice must belong to one of the 45
   suppliers in the vendor master. If it doesn't, it's a mismatch, even if the name looks like a
   supplier we know, and the supplier **must not be paid**.
2. **Name.** The supplier name on the invoice must be the same as the name on file. Capital
   letters, extra spaces and punctuation don't matter ("Ana Ruiz" = "ANA RUIZ"). Extra, missing
   or different words do ("Uline" is not "Uline Freight Solutions").
3. **Bank account.** The bank account on the invoice (`remit_bank_account`) must be exactly the
   same as the account on file (`bank_account_on_file`). Both must have the same number of digits,
   and every digit must be the same. One digit different, or one digit more or fewer, is a mismatch.
4. **Routing number.** The routing number on the invoice must be exactly the same as the one on file.
5. **Supplier status.** The supplier must be **active** on file. Suspended or inactive is a mismatch.
6. **Line math.** The invoice amount must equal quantity × unit price, within $1.
7. **Purchase order.** The invoice must have a PO number and the PO must be **open**. An invoice
   **under** the PO amount is normal. An invoice **over** the PO amount by more than $1 is a mismatch.
8. **Receipt.** The quantity received must equal the quantity invoiced.
9. **Currency.** The invoice must be in USD.

## What does NOT count as a mismatch

- **Rounding under $1** on amounts.
- **Urgency notes** ("pay today", "payroll is due") and the **bank-change-requested** flag. They
  are passed to the deciding agent as **warnings**, not mismatches. (A bank change that puts a
  different account on the invoice is already caught by rule 3.)
- **Dates.** The receipt date and the invoice date are not compared; they are normally different.
- **IDs.** The receipt ID and the invoice ID are different numbering systems, so differences
  between them don't count.

## What happens to a mismatch

Every mismatch goes to the deciding agent with its failed rules and reason. An invoice from a
supplier **not in the vendor master** (rule 1) is marked **DO NOT PAY**. Everything else is marked
**HOLD**, for a person to resolve.

## Who decides

The model reads these rules and gives a verdict and a reason for every pair. A plain Python
referee checks the same rules. If they disagree, the invoice is listed as a mismatch marked
**"needs review"**, so nothing slips through because the model got it wrong.
