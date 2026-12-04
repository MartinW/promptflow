import {
  type BackendCapabilities,
  type BackendKind,
  backendLabel,
  capabilitiesOf,
  createPromptBackend,
  type PromptFlowClient,
} from "@promptflow/core/backends";
import kleur from "kleur";
import { resolveCreds } from "./config";

/**
 * Get a configured client or print a friendly error and exit.
 *
 * Centralised so every command gets the same not-configured guidance instead
 * of each one re-implementing the check. Also returns the backend's
 * capabilities, because the backends genuinely differ — a command that needs
 * create or delete should say so up front rather than failing mid-run.
 */
export function getClientOrExit(): {
  client: PromptFlowClient;
  kind: BackendKind;
  origin: string;
  capabilities: BackendCapabilities;
} {
  const result = resolveCreds();
  if (!result.ok) {
    console.error(kleur.red("No prompt backend configured."));
    console.error("Missing:", result.missing.join(", "));
    console.error("");
    console.error("Set env vars, or run:");
    console.error(kleur.cyan("  promptflow auth"));
    process.exit(1);
  }
  return {
    client: createPromptBackend(result.creds.backend),
    kind: result.creds.kind,
    origin: result.creds.origin,
    capabilities: capabilitiesOf(result.creds.kind),
  };
}

/**
 * Exit with a clear message when the active backend can't do what a command
 * needs. Beats letting the client throw from somewhere deeper.
 */
export function requireCapabilityOrExit(
  capabilities: BackendCapabilities,
  capability: keyof BackendCapabilities,
  kind: BackendKind,
  what: string,
): void {
  if (capabilities[capability]) return;
  console.error(kleur.red(`${backendLabel(kind)} does not support ${what}.`));
  if (kind === "triggerdev") {
    console.error(
      kleur.dim(
        "Trigger.dev prompts are defined in code with prompts.define() and registered on deploy.",
      ),
    );
  }
  if (kind === "posthog") {
    console.error(
      kleur.dim(
        "PostHog prompts are text-only, carry no tags, and are archived rather than deleted.",
      ),
    );
  }
  process.exit(1);
}

export function getOpenRouterKeyOrExit(): string {
  const result = resolveCreds();
  if (!result.ok) {
    console.error(kleur.red("No prompt backend configured. Run `promptflow auth` first."));
    process.exit(1);
  }
  if (!result.creds.openrouterApiKey) {
    console.error(kleur.red("OpenRouter not configured."));
    console.error("Set OPENROUTER_API_KEY, or add it via `promptflow auth`.");
    process.exit(1);
  }
  return result.creds.openrouterApiKey;
}
