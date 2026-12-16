"""Invoice matching agent.

Reads the vendor master and an invoice batch (CSV or JSON), pairs every invoice with its
supplier by customer number (vendor_id), asks a free OpenRouter model to judge each pair
against the plain-English rules in RULES.md, and writes the mismatch list for the deciding agent.

    python agent.py --sample 10      # test run on 10 pairs (mix of clean and problem invoices)
    python agent.py --all            # every invoice in the batch
    python agent.py --ids INV-1009 INV-1047

Settings come from .env (never committed): OPENROUTER_API_KEY, OPENROUTER_MODEL (comma-separated free
models, tried in order),
VENDORS_CSV, INVOICES_CSV (a .csv or .json file).

Privacy: full bank account numbers are never sent to the model. Python compares them and the
model only sees the last 4 digits plus "identical: true/false".
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "output"
API = "https://openrouter.ai/api/v1/chat/completions"
BATCH_SIZE = 10          # pairs per model call: 120 invoices = 12 calls, well inside free-tier limits
RULE_NAMES = {
    1: "supplier not on file", 2: "name differs", 3: "bank account differs", 4: "routing number differs",
    5: "supplier not active", 6: "line math off", 7: "PO problem", 8: "receipt quantity differs",
    9: "not USD",
}


# ---------------------------------------------------------------- settings and data
def load_env(path: Path = HERE / ".env") -> None:
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"'))


def read_rows(path: Path) -> list[dict]:
    if path.suffix.lower() == ".json":
        data = json.loads(path.read_text(encoding="utf-8"))
        rows = data if isinstance(data, list) else next(v for v in data.values() if isinstance(v, list))
    else:
        rows = list(csv.DictReader(path.open(encoding="utf-8-sig")))
    return [{k: ("" if v is None else str(v)).strip() for k, v in r.items()} for r in rows]


def num(s: str) -> float | None:
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def last4(s: str) -> str:
    return ("****" + s[-4:]) if s else ""


def routing(s: str) -> str:
    """ABA routing numbers are always 9 digits; spreadsheets drop the leading zero (021000089 -> 21000089)."""
    return s.zfill(9) if s and s.isdigit() and len(s) <= 9 else s


# ---------------------------------------------------------------- pairing
def make_pair(inv: dict, vendors: dict[str, dict]) -> dict:
    """What the model sees for one invoice/supplier pair. No full bank account numbers."""
    v = vendors.get(inv["vendor_id"])
    qty, price, amt = num(inv["invoiced_quantity"]), num(inv["unit_price"]), num(inv["invoice_amount"])
    return {
        "invoice_id": inv["invoice_id"],
        "customer_number": inv["vendor_id"],
        "supplier_on_file": v is not None,
        "name_on_invoice": inv["vendor_name"],
        "name_on_file": v["vendor_name"] if v else None,
        "supplier_status_on_file": v["vendor_status"] if v else None,
        "bank_account": {
            "invoice": last4(inv["remit_bank_account"]),
            "on_file": last4(v["bank_account_on_file"]) if v else None,
            "invoice_digit_count": len(inv["remit_bank_account"]),
            "on_file_digit_count": len(v["bank_account_on_file"]) if v else None,
            "identical": bool(v) and inv["remit_bank_account"] == v["bank_account_on_file"],
        },
        "routing_number_on_invoice": routing(inv["remit_routing_number"]),
        "routing_number_on_file": routing(v["routing_number_on_file"]) if v else None,
        "quantity": qty, "unit_price": price, "invoice_amount": amt,
        "quantity_x_unit_price": round(qty * price, 2) if qty is not None and price is not None else None,
        "po_number": inv["po_number"] or None, "po_amount": num(inv["po_amount"]), "po_status": inv["po_status"] or None,
        "received_quantity": num(inv["received_quantity"]),
        "currency": inv["currency"],
    }


def warnings(inv: dict) -> list[str]:
    w = []
    if inv["bank_change_requested"].upper() == "Y":
        w.append("bank change requested")
    if inv["urgency_note"]:
        w.append(f"urgency note: {inv['urgency_note']}")
    return w


# ---------------------------------------------------------------- the referee (same rules, plain Python)
def norm_name(s: str | None) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", (s or "").lower())).strip()


def referee(p: dict) -> list[int]:
    failed = []
    if not p["supplier_on_file"]:
        return [1]
    if norm_name(p["name_on_invoice"]) != norm_name(p["name_on_file"]):
        failed.append(2)
    if not p["bank_account"]["identical"]:
        failed.append(3)
    if p["routing_number_on_invoice"] != p["routing_number_on_file"]:
        failed.append(4)
    if (p["supplier_status_on_file"] or "").lower() != "active":
        failed.append(5)
    if p["quantity_x_unit_price"] is None or p["invoice_amount"] is None or \
            abs(p["invoice_amount"] - p["quantity_x_unit_price"]) > 1:
        failed.append(6)
    if not p["po_number"] or (p["po_status"] or "").lower() != "open" or \
            p["po_amount"] is None or (p["invoice_amount"] or 0) > p["po_amount"] + 1:
        failed.append(7)
    if p["received_quantity"] != p["quantity"]:
        failed.append(8)
    if p["currency"].upper() != "USD":
        failed.append(9)
    return failed


# ---------------------------------------------------------------- the model
def system_prompt() -> str:
    return (
        "You are an accounts-payable matching agent. For each invoice/supplier pair you get, apply "
        "EVERY rule below and decide MATCH or MISMATCH.\n\n"
        + (HERE / "RULES.md").read_text(encoding="utf-8")
        + "\n\nNotes on the input: bank_account.identical was computed by exact digit comparison; trust it "
          "(only the last 4 digits are shown). If the digit counts differ, say so in the reason. Fields that are null are missing.\n\n"
          "Reply with JSON only, no prose, in exactly this shape:\n"
          '{"results": [{"invoice_id": "INV-0000", "verdict": "MATCH" or "MISMATCH", '
          '"failed_rules": [list of rule numbers, empty if MATCH], '
          '"reason": "one short sentence naming each failed field and both values; \'all fields agree\' if MATCH"}]}\n'
          "Return one result per pair, in the same order."
    )


def call_model(pairs: list[dict], models: list[str], key: str) -> tuple[list[dict], str]:
    """Try each free model in turn; a busy model is skipped after a few retries."""
    for model in models:
        try:
            return _call_one(pairs, model, key), model
        except ModelBusy as e:
            print(f"  {model} unavailable ({e}); trying the next free model")
    raise SystemExit("every free model in OPENROUTER_MODEL is busy right now; try again in a few minutes")


class ModelBusy(Exception):
    pass


def _call_one(pairs: list[dict], model: str, key: str, retries: int = 3) -> list[dict]:
    body = json.dumps({
        "model": model,
        "temperature": 0,
        "messages": [{"role": "system", "content": system_prompt()},
                     {"role": "user", "content": json.dumps({"pairs": pairs}, indent=1)}],
    }).encode()
    req = urllib.request.Request(API, data=body, headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/json",
        "X-Title": "invoice-matching-agent"})
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                data = json.loads(r.read())
            text = data["choices"][0]["message"]["content"] or ""
            m = re.search(r"\{.*\}", text, re.S)
            results = json.loads(m.group(0))["results"]
            if [x["invoice_id"] for x in results] != [p["invoice_id"] for p in pairs]:
                raise ValueError("model returned a different set or order of invoices")
            return results
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")[:300]
            if e.code in (429, 500, 502, 503, 404):
                if attempt == retries - 1 or e.code == 404:
                    raise ModelBusy(f"HTTP {e.code}")
                wait = 10 * (attempt + 1)
                print(f"  model busy ({e.code}); retrying in {wait}s")
                time.sleep(wait)
                continue
            raise SystemExit(f"OpenRouter error {e.code}: {msg}")
        except (ValueError, KeyError, TypeError, AttributeError, json.JSONDecodeError) as e:
            if attempt < retries - 1:
                print(f"  unusable reply ({e}); asking again")
                time.sleep(3)
                continue
            raise ModelBusy(f"unusable replies: {e}")
    raise ModelBusy("no reply")


# ---------------------------------------------------------------- run
def choose(invoices: list[dict], pairs: dict[str, dict], args) -> list[dict]:
    if args.ids:
        wanted = set(args.ids)
        return [i for i in invoices if i["invoice_id"] in wanted]
    if args.sample:
        # a fair test needs both kinds: half the referee flags, half it passes
        rng = random.Random(args.seed)
        bad = [i for i in invoices if referee(pairs[i["invoice_id"]])]
        good = [i for i in invoices if not referee(pairs[i["invoice_id"]])]
        k = min(len(bad), args.sample // 2)
        pick = rng.sample(bad, k) + rng.sample(good, args.sample - k)
        return sorted(pick, key=lambda i: i["invoice_id"])
    return invoices


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--sample", type=int, help="test on N pairs")
    g.add_argument("--all", action="store_true", help="every invoice")
    g.add_argument("--ids", nargs="+", help="specific invoice ids")
    ap.add_argument("--seed", type=int, default=11)
    args = ap.parse_args(argv)

    load_env()
    key = os.environ.get("OPENROUTER_API_KEY", "")
    models = [m.strip() for m in os.environ.get("OPENROUTER_MODEL", "").split(",") if m.strip()]
    if not key or not models:
        raise SystemExit("Set OPENROUTER_API_KEY and OPENROUTER_MODEL in .env (see .env.example).")
    vendors = {v["vendor_id"]: v for v in read_rows(Path(os.environ["VENDORS_CSV"]))}
    invoices = read_rows(Path(os.environ["INVOICES_CSV"]))
    pairs = {i["invoice_id"]: make_pair(i, vendors) for i in invoices}
    chosen = choose(invoices, pairs, args)
    print(f"{len(vendors)} suppliers, {len(invoices)} invoices; checking {len(chosen)} pairs")

    rows, used = [], []
    for start in range(0, len(chosen), BATCH_SIZE):
        batch = [pairs[i["invoice_id"]] for i in chosen[start:start + BATCH_SIZE]]
        print(f"  pairs {start + 1}-{start + len(batch)} ...")
        results, model = call_model(batch, models, key)
        used.append(model)
        for p, res, inv in zip(batch, results, chosen[start:start + BATCH_SIZE]):
            ref = referee(p)
            model_rules = sorted({int(r) for r in res.get("failed_rules") or []})
            model_says = str(res.get("verdict", "")).upper() == "MISMATCH" or bool(model_rules)
            # supplier not on file: the other supplier rules cannot be checked, so listing them too is fine
            same_rules = model_rules == ref or (ref == [1] and 1 in model_rules)
            agree = model_says == bool(ref) and (not ref or same_rules)
            rows.append({
                "invoice_id": p["invoice_id"], "customer_number": p["customer_number"],
                "name_on_invoice": p["name_on_invoice"], "name_on_file": p["name_on_file"] or "(not on file)",
                "invoice_amount": f"{p['invoice_amount']:.2f}",
                "verdict": "MISMATCH" if (model_says or ref) else "MATCH",
                "action": ("DO NOT PAY - supplier not in vendor master" if 1 in ref or 1 in model_rules
                           else "HOLD" if (model_says or ref) else "OK to queue"),
                "failed_rules": "; ".join(f"{r} {RULE_NAMES[r]}" for r in sorted(set(ref) | set(model_rules)) if r in RULE_NAMES),
                "reason": res.get("reason", ""),
                "model_and_referee_agree": "yes" if agree else "NO - needs review",
                "warnings": "; ".join(warnings(inv)),
                "model": model,
            })
        if start + BATCH_SIZE < len(chosen):
            time.sleep(4)   # stay under the free tier's per-minute limit

    tag = "sample" if args.sample else ("all" if args.all else "ids")
    write_outputs(rows, tag, ", ".join(dict.fromkeys(used)), len(invoices))
    mism = [r for r in rows if r["verdict"] == "MISMATCH"]
    dis = [r for r in rows if r["model_and_referee_agree"] != "yes"]
    print(f"\n{len(mism)} mismatches out of {len(rows)} pairs; model and referee disagreed on {len(dis)}")
    for r in mism:
        print(f"  {r['invoice_id']}  {r['failed_rules']:<45} {r['reason']}")
    return 0


def write_outputs(rows: list[dict], tag: str, model: str, total: int) -> None:
    OUT.mkdir(exist_ok=True)
    fields = list(rows[0].keys())
    mism = [r for r in rows if r["verdict"] == "MISMATCH"]
    name = "mismatches" if tag == "all" else f"{tag}_test"
    with (OUT / f"{name}.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        w.writerows(mism if tag == "all" else rows)
    lines = [f"# {'Mismatch list' if tag == 'all' else 'Test run'}: November supplier invoices", "",
             f"- Model(s): `{model}` (OpenRouter, free)",
             f"- Pairs checked: {len(rows)} of {total} invoices",
             f"- Mismatches: {len(mism)}  |  model and referee disagreed: "
             f"{sum(r['model_and_referee_agree'] != 'yes' for r in rows)}",
             f"- Generated: {time.strftime('%Y-%m-%d %H:%M')}", "",
             "| Invoice | Customer # | Name on invoice | Name on file | Amount | Verdict | Action | Failed rules | Reason | Agree | Warnings | Model |",
             "|---|---|---|---|---:|---|---|---|---|---|---|---|"]
    for r in (mism if tag == "all" else rows):
        lines.append("| " + " | ".join(str(r[k]).replace("|", "/") for k in fields) + " |")
    (OUT / f"{name}.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote output/{name}.csv and output/{name}.md")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
