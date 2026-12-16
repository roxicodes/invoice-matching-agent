// Minimal OpenRouter client: free models, tried in order, with retries on rate limits.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(ROOT, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);

export type Msg = { role: "system" | "user" | "assistant"; content: string };

export function models(): string[] {
  const list = (process.env.OPENROUTER_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!process.env.OPENROUTER_API_KEY || !list.length)
    throw new Error("Set OPENROUTER_API_KEY and OPENROUTER_MODELS in deciding-agent/.env (see .env.example)");
  return list;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ask the first free model that answers. Returns the text and which model answered. */
export async function chat(messages: Msg[], opts: { retries?: number } = {}): Promise<{ text: string; model: string }> {
  const retries = opts.retries ?? 3;
  const errors: string[] = [];
  for (const model of models()) {
    for (let attempt = 0; attempt < retries; attempt++) {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "X-Title": "deciding-agent",
        },
        body: JSON.stringify({ model, temperature: 0.1, messages }),
      }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as Response);
      if (res.ok) {
        const data: any = await res.json();
        const text: string = data?.choices?.[0]?.message?.content ?? "";
        if (text.trim()) return { text, model };
        errors.push(`${model}: empty reply`);
      } else {
        const body = (await res.text()).slice(0, 200);
        errors.push(`${model}: HTTP ${res.status} ${body}`);
        if (res.status === 400 || res.status === 404) break; // bad model name: skip to the next model
      }
      if (attempt < retries - 1) await sleep(8000 * (attempt + 1));
    }
    console.log(`    ${model} unavailable, trying the next free model`);
  }
  throw new Error("No free model answered:\n" + errors.slice(-4).join("\n"));
}

/** Pull the first fenced code block (or the whole text). */
export function codeBlock(text: string): string {
  const m = text.match(/```(?:[a-zA-Z]*)\n([\s\S]*?)```/);
  return (m ? m[1] : text).trim();
}

/** Pull the first JSON object from a reply. */
export function jsonBlock<T = any>(text: string): T {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no JSON in reply");
  return JSON.parse(m[0]);
}
