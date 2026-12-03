import { metadata, task } from "@trigger.dev/sdk";
import { gateway, generateText } from "ai";

interface PlaygroundMessage {
  role: string;
  content: string;
}

interface PlaygroundGeneratePayload {
  messages: PlaygroundMessage[];
  model: string;
  promptName: string;
  promptVersion?: number;
}

/**
 * Runs a Playground prompt's rendered messages through the model. Triggered
 * from apps/web/src/app/api/playground/route.ts when TRIGGER_SECRET_KEY is
 * set, so the actual generation happens on Trigger.dev's infrastructure
 * instead of inline in the Next.js request — same AI SDK call as the direct
 * "vercel" path, just dispatched as a task.
 */
export const playgroundGenerateTask = task({
  id: "playground-generate",
  maxDuration: 120,
  run: async (payload: PlaygroundGeneratePayload) => {
    const modelMessages = payload.messages.map((m) => {
      const role = m.role === "assistant" || m.role === "system" ? m.role : "user";
      return { role, content: m.content } as const;
    });

    const result = await generateText({
      model: gateway(payload.model),
      messages: modelMessages,
      experimental_telemetry: {
        isEnabled: true,
        functionId: "playground",
        metadata: {
          langfusePrompt: JSON.stringify({
            name: payload.promptName,
            version: payload.promptVersion,
          }),
          tags: ["playground", "trigger-dev"],
        },
      },
    });

    const usage = {
      prompt_tokens: result.usage?.inputTokens,
      completion_tokens: result.usage?.outputTokens,
      total_tokens: result.usage?.totalTokens,
    };

    // Token counts live in the run's output, which runs.list() does not
    // return — only metadata comes back. Mirroring them here is what lets the
    // prompt's call history be built from a single list call instead of an
    // N+1 retrieve per run. See getPromptObservations in triggerdev-client.ts.
    //
    // Metadata must be JSON-serializable, and `undefined` is rejected, so
    // these are coerced to null. The returned `usage` keeps its original shape
    // because the Playground's SSE client reads it directly.
    metadata.set("usage", {
      prompt_tokens: usage.prompt_tokens ?? null,
      completion_tokens: usage.completion_tokens ?? null,
      total_tokens: usage.total_tokens ?? null,
      // Vercel AI Gateway reports cached input tokens separately.
      cached_tokens: result.usage?.cachedInputTokens ?? null,
    });

    // Real inference spend. The AI Gateway returns it on providerMetadata as a
    // decimal string in USD (e.g. "0.0000072"), which is the only place it
    // appears — Trigger.dev's own costInCents covers compute, not the model
    // bill, so without this the call history would show $0.00 for a generation
    // that did cost money.
    const gatewayMeta = result.providerMetadata?.gateway as
      | {
          cost?: string;
          inferenceCost?: string;
          routing?: {
            modelAttempts?: Array<{
              providerAttempts?: Array<{ startTime?: number; endTime?: number }>;
            }>;
          };
        }
      | undefined;
    const costUsd = Number.parseFloat(gatewayMeta?.cost ?? gatewayMeta?.inferenceCost ?? "");
    metadata.set("inferenceCostUsd", Number.isFinite(costUsd) ? costUsd : null);

    // Latency of the model call itself. The run's own durationMs covers the
    // whole task — worker start, this call, metadata writes — so using it in a
    // column labelled "latency" overstates the model (measured: 672ms provider
    // call inside a 1050ms generateText, inside a longer run). The gateway
    // records the provider attempt's start/end as epoch ms.
    const attempt = gatewayMeta?.routing?.modelAttempts?.[0]?.providerAttempts?.[0];
    const modelLatencyMs =
      attempt?.startTime != null && attempt?.endTime != null
        ? attempt.endTime - attempt.startTime
        : null;
    metadata.set("modelLatencyMs", modelLatencyMs);

    return { text: result.text, usage };
  },
});
