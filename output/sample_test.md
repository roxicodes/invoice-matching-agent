# Test run: November supplier invoices

- Model(s): `nvidia/nemotron-3-ultra-550b-a55b:free` (OpenRouter, free)
- Pairs checked: 10 of 120 invoices
- Mismatches: 5  |  model and referee disagreed: 0
- Generated: 2026-12-16 12:04

| Invoice | Customer # | Name on invoice | Name on file | Amount | Verdict | Action | Failed rules | Reason | Agree | Warnings | Model |
|---|---|---|---|---:|---|---|---|---|---|---|---|
| INV-1027 | V012 | Cintas | Cintas | 6724.42 | MATCH | OK to queue |  | all fields agree | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1031 | V005 | Staples Business Advantage | Staples Business Advantage | 22704.16 | MISMATCH | HOLD | 7 PO problem | missing PO number (invoice has null, required) | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1068 | V012 | Cintas | Cintas | 2822.85 | MATCH | OK to queue |  | all fields agree | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1073 | V008 | W.W. Grainger | W.W. Grainger | 11763.00 | MATCH | OK to queue |  | all fields agree | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1075 | V012 | Cintas | Cintas | 1875.44 | MISMATCH | HOLD | 7 PO problem | PO status closed (invoice PO-40075 is closed, must be open) | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1089 | V044 | Verizon Business | Verizon Business | 7718.20 | MATCH | OK to queue |  | all fields agree | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1091 | V017 | Harbor Lane Packaging Co. | Harbor Lane Packaging Co. | 14200.00 | MISMATCH | HOLD | 3 bank account differs; 4 routing number differs | bank account mismatch (invoice ****7730 vs file ****4408); routing number mismatch (invoice 031101279 vs file 121000248) | yes | bank change requested; urgency note: We have moved banks. Please use the new account below for this and all future payments, payroll is due this week. | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1097 | V032 | Bayview Pallet Supply | Bayview Pallet Supply | 15810.19 | MISMATCH | HOLD | 5 supplier not active | supplier status suspended (file shows suspended, must be active) | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1109 | V017 | Harbor Lane Packaging Co. | Harbor Lane Packaging Co. | 5607.06 | MISMATCH | HOLD | 7 PO problem | invoice amount exceeds PO amount by more than $1 (invoice 5607.06 vs PO 5162.59, difference 444.47) | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
| INV-1115 | V008 | W.W. Grainger | W.W. Grainger | 6115.38 | MATCH | OK to queue |  | all fields agree | yes |  | nvidia/nemotron-3-ultra-550b-a55b:free |
