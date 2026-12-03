import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { capabilitiesOf, createPromptBackend } from "@promptflow/core/backends";
import { PromptCache } from "./cache";
import { loadConfig } from "./config";
import { registerPromptHandlers } from "./handlers/prompts";
import { registerToolHandlers } from "./handlers/tools";
import { makeLogger } from "./logger";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = makeLogger(config);

  const client = createPromptBackend(config.backend);

  // A tag filter against a backend without tags would expose nothing, which
  // looks like a broken server rather than a misconfiguration.
  if (config.tagFilter && !capabilitiesOf(config.backendKind).tags) {
    process.stderr.write(
      `promptflow-mcp: PROMPTFLOW_TAG_FILTER is set but ${config.backendKind} prompts have no tags; no prompts will match.\n`,
    );
  }
  const cache = new PromptCache(
    client,
    config.cacheTtlSec * 1000,
    config.tagFilter,
    config.defaultLabel,
    logger,
  );

  const server = new Server(
    { name: "promptflow", version: "0.0.1" },
    {
      capabilities: {
        prompts: {},
        tools: {},
      },
    },
  );

  registerPromptHandlers(server, cache, logger);
  registerToolHandlers(server, cache, config, logger, client);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info(
    "ready",
    `backend=${config.backendKind}`,
    `origin=${config.origin}`,
    `tagFilter=${config.tagFilter ?? "—"}`,
    `runPrompt=${config.openrouterApiKey ? "enabled" : "disabled"}`,
  );

  // Keep process alive; transport handles stdin/stdout. Clean shutdown on
  // SIGINT/SIGTERM so `npx`-style invocations exit predictably.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      logger.info(`received ${signal}, closing`);
      server.close().finally(() => process.exit(0));
    });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(
    `promptflow-mcp fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
