// Runs one locked-down agent call: no tools, no settings, no MCP, empty cwd, structured output only.
// Agent modules receive only pseudonymized, leak-checked data. Never import vault.mjs or ingest.mjs here.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";

export const AGENT_MODEL = "claude-sonnet-5"; // fixed on purpose, like the grader

export async function runAgent({ system, prompt, schema, maxTurns = 4 }, { query = sdkQuery } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "onr-agent-"));
  let result;
  try {
    for await (const message of query({
      prompt,
      options: {
        model: AGENT_MODEL,
        systemPrompt: system,
        cwd,
        tools: [],
        allowedTools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        canUseTool: async () => ({ behavior: "deny", message: "No tools are available." }),
        env: {
          ...process.env,
          ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          ANTHROPIC_SMALL_FAST_MODEL: AGENT_MODEL,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: AGENT_MODEL,
        },
        outputFormat: { type: "json_schema", schema },
        maxTurns,
        persistSession: false,
      },
    })) {
      if (message.type === "result") result = message;
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  if (!result || result.subtype !== "success") throw new Error(`agent failed: ${result?.subtype ?? "no result"}`);
  const models = Object.keys(result.modelUsage ?? {});
  if (!models.length || models.some((m) => !m.startsWith("claude-sonnet"))) {
    throw new Error(`agent must run on Sonnet, got: ${models.join(", ") || "unknown"}`);
  }
  let out = result.structured_output ?? result.result;
  if (typeof out === "string") out = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  return out;
}

// Wraps untrusted text so it can't open or close its own tag.
export const fence = (tag, text) => `<${tag}>\n${String(text).replace(new RegExp(`<(\\s*\\/?\\s*${tag})`, "gi"), "‹$1")}\n</${tag}>`;
