// Independent check of the GENERATED decide(): the 14 tests the graph saw plus 8 it never saw.
//   npm test
import { readFileSync } from "node:fs";
import { decide } from "../src/generated/decide.js";

const { tests, holdout_names } = JSON.parse(readFileSync(new URL("./decide.holdout.json", import.meta.url), "utf8"));
let failed = 0;
for (const t of tests) {
  const got = decide(structuredClone(t.args[0]));
  const ok = got?.decision === t.expected.decision && got?.rule === t.expected.rule && typeof got?.reason === "string" && got.reason.length > 0;
  if (!ok) failed++;
  const tag = holdout_names.includes(t.name) ? "held-out" : "seen    ";
  console.log(`${ok ? "PASS" : "FAIL"} [${tag}] ${t.name}${ok ? "" : `  -> got ${JSON.stringify(got)}`}`);
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exitCode = failed ? 1 : 0;
