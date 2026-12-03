import type { Prompt, PromptFlowClient, PromptMeta } from "@promptflow/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptCache } from "../src/cache";
import { loadConfig, type ServerConfig } from "../src/config";
import { buildTools } from "../src/handlers/tools";

function makeCache(prompts: PromptMeta[] = [], get?: (name: string) => Prompt): PromptCache {
  return {
    async list() {
      return prompts;
    },
    async get(name: string) {
      if (!get) throw new Error(`No fake get() provided for ${name}`);
      return get(name);
    },
    refresh() {},
  } as unknown as PromptCache;
}

function makeClient(overrides: Partial<PromptFlowClient> = {}): PromptFlowClient {
  return {
    listPrompts: vi.fn(async () => []),
    getPrompt: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    getPromptByTag: vi.fn(async () => null),
    listByFilter: vi.fn(async () => []),
    getProjectName: vi.fn(async () => null),
    createPrompt: vi.fn(
      async (input) =>
        ({ ...input, version: 1, labels: input.labels ?? [], commitMessage: null }) as Prompt,
    ),
    deletePrompt: vi.fn(async () => {}),
    ...overrides,
  };
}

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    langfusePublicKey: "pk-test",
    langfuseSecretKey: "sk-test",
    langfuseHost: "https://cloud.langfuse.com",
    tagFilter: undefined,
    defaultLabel: "latest",
    cacheTtlSec: 300,
    openrouterApiKey: undefined,
    logLevel: "warn",
    ...overrides,
  };
}

describe("MCP smoke", () => {
  describe("tool registration", () => {
    it("always exposes run_prompt regardless of OpenRouter config", () => {
      const tools = buildTools(makeCache(), makeConfig(), makeClient());
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "create_prompt",
        "diff_prompts",
        "get_prompt_metadata",
        "list_prompts",
        "refresh_prompts",
        "render_prompt",
        "run_prompt",
        "search_prompts",
      ]);
    });

    it("run_prompt returns a helpful error when no API key is configured", async () => {
      const tools = buildTools(makeCache(), makeConfig(), makeClient());
      const runPrompt = tools.find((t) => t.name === "run_prompt")!;
      const result = await runPrompt.handler({ name: "test" });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("OPENROUTER_API_KEY");
    });

    it("declares an MCP-compliant inputSchema on every tool", () => {
      const tools = buildTools(
        makeCache(),
        makeConfig({ openrouterApiKey: "sk-or-test" }),
        makeClient(),
      );
      for (const tool of tools) {
        expect(tool.inputSchema, `tool "${tool.name}" inputSchema`).toMatchObject({
          type: "object",
        });
        // properties is optional on refresh_prompts (no inputs), but when
        // present it must be an object map.
        const schema = tool.inputSchema as { properties?: unknown };
        if (schema.properties !== undefined) {
          expect(typeof schema.properties).toBe("object");
        }
      }
    });
  });

  describe("list_prompts handler", () => {
    const prompts: PromptMeta[] = [
      {
        name: "alpha",
        versions: [1],
        tags: ["voice:greeting", "lang:en-GB"],
        labels: ["production"],
        lastUpdatedAt: "2025-01-01T00:00:00Z",
      },
      {
        name: "beta",
        versions: [1],
        tags: ["image:hero"],
        labels: [],
        lastUpdatedAt: "2025-01-02T00:00:00Z",
      },
    ];

    it("returns the full list with no filter", async () => {
      const [listPrompts] = buildTools(makeCache(prompts), makeConfig(), makeClient());
      const result = await listPrompts.handler({});
      const text = (result.content[0] as { text: string }).text;
      const payload = JSON.parse(text) as { data: { name: string }[] };
      expect(payload.data.map((p) => p.name).sort()).toEqual(["alpha", "beta"]);
    });

    it("applies a comma-separated AND tag filter via @promptflow/core", async () => {
      const [listPrompts] = buildTools(makeCache(prompts), makeConfig(), makeClient());
      const result = await listPrompts.handler({
        tag_filter: "voice:greeting,lang:en-GB",
      });
      const text = (result.content[0] as { text: string }).text;
      const payload = JSON.parse(text) as { data: { name: string }[] };
      expect(payload.data.map((p) => p.name)).toEqual(["alpha"]);
    });
  });

  describe("config resolution", () => {
    const ORIGINAL_ENV = { ...process.env };

    beforeEach(() => {
      for (const key of Object.keys(process.env)) {
        if (
          key.startsWith("LANGFUSE_") ||
          key.startsWith("TRIGGERDEV_") ||
          key === "OPENROUTER_API_KEY" ||
          key.startsWith("PROMPTFLOW_")
        ) {
          delete process.env[key];
        }
      }
    });

    afterEach(() => {
      for (const key of Object.keys(process.env)) {
        if (
          key.startsWith("LANGFUSE_") ||
          key.startsWith("TRIGGERDEV_") ||
          key === "OPENROUTER_API_KEY" ||
          key.startsWith("PROMPTFLOW_")
        ) {
          delete process.env[key];
        }
      }
      Object.assign(process.env, ORIGINAL_ENV);
    });

    it("reads LANGFUSE_HOST (not LANGFUSE_BASE_URL)", () => {
      process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
      process.env.LANGFUSE_SECRET_KEY = "sk-test";
      process.env.LANGFUSE_HOST = "https://example.test";
      process.env.LANGFUSE_BASE_URL = "https://wrong.test";

      const cfg = loadConfig();
      expect(cfg.backendKind).toBe("langfuse");
      expect(cfg.backend).toMatchObject({ kind: "langfuse", host: "https://example.test" });
      expect(cfg.origin).toBe("https://example.test");
    });

    it("defaults host to cloud.langfuse.com when nothing is set", () => {
      process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
      process.env.LANGFUSE_SECRET_KEY = "sk-test";
      const cfg = loadConfig();
      expect(cfg.backend).toMatchObject({
        kind: "langfuse",
        host: "https://cloud.langfuse.com",
      });
    });

    it("selects Trigger.dev when its key is set, over Langfuse", () => {
      process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
      process.env.LANGFUSE_SECRET_KEY = "sk-test";
      process.env.TRIGGERDEV_SECRET_KEY = "tr_dev_test";

      const cfg = loadConfig();
      expect(cfg.backendKind).toBe("triggerdev");
      expect(cfg.backend).toMatchObject({ kind: "triggerdev", secretKey: "tr_dev_test" });
    });

    it("reports the Trigger.dev project ref as the origin when given", () => {
      process.env.TRIGGERDEV_SECRET_KEY = "tr_dev_test";
      process.env.TRIGGERDEV_PROJECT_REF = "proj_abc";

      const cfg = loadConfig();
      expect(cfg.origin).toBe("proj_abc");
    });

    it("falls back to a label when no Trigger.dev project ref is given", () => {
      process.env.TRIGGERDEV_SECRET_KEY = "tr_dev_test";
      const cfg = loadConfig();
      expect(cfg.origin).toBe("Trigger.dev");
    });
  });
});
