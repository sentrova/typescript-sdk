import { afterEach, describe, expect, it } from "vitest";
import { Prompt, PromptClient, getPrompt, setupPrompts } from "../src/index.js";
import { startServer } from "./helpers.js";

const records = [
  { name: "support", version: "1", type: "text", prompt: "v1 {{question}}", labels: '["staging"]' },
  { name: "support", version: "2.0", type: "text", prompt: "Hi {{ user }}, about {{question}}: {{question}} {{missing}}", labels: '["production"]', config: '{"temperature":0.2}' },
  { name: "support", version: 3, type: "chat", prompt: '[{"role":"system","content":"Be nice to {{user}}"},{"role":"user","content":"{{question}}"}]', labels: "latest-test, beta" },
];

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  delete process.env.GENAI_SPLUNK_URL;
  delete process.env.GENAI_SPLUNK_TOKEN;
});

describe("Prompt", () => {
  it("compiles text and chat prompts and lists variables", () => {
    const p = new Prompt("x", 1, "Hi {{ user }}, {{q}} {{q}} {{other}}");
    expect(p.variables).toEqual(["user", "q", "other"]);
    expect(p.compile({ user: "Ana", q: 1 })).toBe("Hi Ana, 1 1 {{other}}");
    const c = new Prompt("c", 1, [{ role: "user", content: "{{a}}" }], "chat");
    expect(c.compile({ a: "z" })).toEqual([{ role: "user", content: "z" }]);
  });
});

describe("PromptClient", () => {
  it("fetches by label, version and latest; caches; falls back", async () => {
    let fail = false;
    const s = await startServer(() => (fail ? { status: 500, body: "x" } : { body: JSON.stringify(records) }));
    close = s.close;
    const client = new PromptClient({ splunkUrl: s.url, token: "tk", cacheTtl: 60 });

    const prod = await client.get("support");
    expect(prod.version).toBe(2);
    expect(prod.config).toEqual({ temperature: 0.2 });
    expect(prod.compile({ user: "A", question: "Q" })).toBe("Hi A, about Q: Q {{missing}}");
    expect(s.requests[0]!.headers.authorization).toBe("Bearer tk");
    expect(s.requests[0]!.url).toContain("/servicesNS/nobody/splunk_genai_observability/storage/collections/data/lf_prompts?");
    expect(decodeURIComponent(s.requests[0]!.url)).toContain('query={"name":"support"}');

    await client.get("support"); // cached
    expect(s.requests).toHaveLength(1);

    const latest = await client.get("support", { label: "latest" });
    expect(latest.version).toBe(3);
    expect(latest.type).toBe("chat");
    expect(latest.labels).toEqual(["latest-test", "beta"]);
    expect((await client.get("support", { version: 1 })).prompt).toBe("v1 {{question}}");
    await expect(client.get("support", { label: "nope" })).rejects.toThrow(/label "nope"/);

    fail = true;
    const stale = new PromptClient({ splunkUrl: s.url, token: "tk", cacheTtl: 0 });
    await expect(stale.get("support")).rejects.toThrow(/HTTP 500/);
    const fb = await stale.get("support", { fallback: "fallback {{x}}" });
    expect(fb).toMatchObject({ isFallback: true, version: null, type: "text" });
  });

  it("serves the last good copy when Splunk goes down", async () => {
    let fail = false;
    const s = await startServer(() => (fail ? { status: 503 } : { body: JSON.stringify(records) }));
    close = s.close;
    const client = new PromptClient({ splunkUrl: s.url, token: "tk", cacheTtl: 0 });
    expect((await client.get("support")).version).toBe(2);
    fail = true;
    expect((await client.get("support")).version).toBe(2);
  });
});

describe("getPrompt", () => {
  it("uses env vars or the fallback", async () => {
    const fb = await getPrompt("anything", { fallback: [{ role: "user", content: "x" }] });
    expect(fb.type).toBe("chat");
    const s = await startServer(() => ({ body: JSON.stringify(records) }));
    close = s.close;
    process.env.GENAI_SPLUNK_URL = s.url;
    process.env.GENAI_SPLUNK_TOKEN = "env";
    expect((await getPrompt("support")).version).toBe(2);
    expect(() => setupPrompts({ splunkUrl: "", token: "" })).toThrow();
  });
});
