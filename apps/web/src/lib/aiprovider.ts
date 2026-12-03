import "server-only";
import type { Prompt } from "@promptflow/core";
import { promptRunTag } from "@promptflow/core/backends";
import { configure, runs, tasks } from "@trigger.dev/sdk";
import { gateway, type ModelMessage, streamText } from "ai";
import { langfuseSpanProcessor } from "@/instrumentation";

export type Provider = "triggerdev" | "vercel" | "openrouter";

export function pickProvider(): Provider | null {
  if (process.env.TRIGGERDEV_SECRET_KEY) return "triggerdev";
  if (process.env.AI_GATEWAY_API_KEY) return "vercel";
  if (process.env.OPENROUTER_API_KEY) return "openrouter";
  return null;
}

export interface VercelStreamOptions {
  messages: { role: string; content: string }[];
  model: string;
  prompt: Prompt;
}

interface DoneUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

/**
 * Stream a completion through the Vercel AI SDK + AI Gateway, emitting the
 * same SSE event shape as the OpenRouter path so the Playground client doesn't
 * need to change. Telemetry is captured via OpenTelemetry (see
 * `instrumentation.ts`) and forwarded to Langfuse.
 */
export function streamViaVercel(opts: VercelStreamOptions): ReadableStream<Uint8Array> {
  const startedAt = Date.now();
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      function send(event: object) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }

      try {
        const modelMessages: ModelMessage[] = opts.messages.map((m) => {
          const role = m.role === "assistant" || m.role === "system" ? m.role : "user";
          return { role, content: m.content } as ModelMessage;
        });
        const result = streamText({
          model: gateway(opts.model),
          messages: modelMessages,
          experimental_telemetry: {
            isEnabled: true,
            functionId: "playground",
            metadata: {
              // langfusePrompt (JSON-serialised) is the key the Langfuse OTLP
              // ingestion uses to link this generation to the prompt version.
              langfusePrompt: JSON.stringify({
                name: opts.prompt.name,
                version: opts.prompt.version,
              }),
              tags: ["playground", "vercel-gateway"],
            },
          },
        });

        for await (const chunk of result.textStream) {
          if (chunk) send({ type: "token", content: chunk });
        }

        const usage = await result.usage;
        const done: DoneUsage = {
          prompt_tokens: usage?.inputTokens,
          completion_tokens: usage?.outputTokens,
          total_tokens: usage?.totalTokens,
        };
        send({
          type: "done",
          latencyMs: Date.now() - startedAt,
          usage: done,
        });
      } catch (err) {
        send({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        controller.close();
        // Push spans to Langfuse the moment the stream ends instead of waiting
        // on a batch timer. Best-effort — never let flush break the response.
        try {
          await langfuseSpanProcessor.forceFlush();
        } catch {
          // ignore
        }
      }
    },
  });
}

export interface TriggerDevRunOptions {
  messages: { role: string; content: string }[];
  model: string;
  prompt: Prompt;
  /**
   * Let the task call `prompts.resolve()` itself instead of using `messages`.
   * Only valid for Trigger.dev-backed text prompts, and the only way its
   * dashboard links the generation to the prompt version.
   */
  resolveInTask?: boolean;
  variables?: Record<string, string>;
}

const TRIGGER_DEV_RUN_TIMEOUT_MS = 90_000;

/**
 * Run a Playground generation as a Trigger.dev task (`promptflow-playground`)
 * instead of calling the model inline. Triggers the task, then polls for
 * completion with `runs.poll` — `tasks.triggerAndWait` only works from inside
 * another task's run function, and this is a plain Next.js route handler.
 */
export function runViaTriggerDev(opts: TriggerDevRunOptions): ReadableStream<Uint8Array> {
  const startedAt = Date.now();
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      function send(event: object) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }

      let runId: string | undefined;
      try {
        // The SDK reads TRIGGER_SECRET_KEY from env by hardcoded name;
        // PromptFlow uses TRIGGERDEV_SECRET_KEY, so pass it explicitly.
        const secretKey = process.env.TRIGGERDEV_SECRET_KEY;
        if (!secretKey) {
          throw new Error("Trigger.dev not configured: set TRIGGERDEV_SECRET_KEY");
        }
        configure({ secretKey });

        const handle = await tasks.trigger(
          "promptflow-playground",
          {
            model: opts.model,
            promptName: opts.prompt.name,
            promptVersion: opts.prompt.version,
            ...(opts.resolveInTask
              ? { resolveInTask: true, variables: opts.variables ?? {} }
              : { messages: opts.messages }),
          },
          {
            // The prompt tag is how a prompt's call history is found later:
            // runs.list({ tag }) is the only way to get runs for one prompt.
            tags: ["playground", promptRunTag(opts.prompt.name)],
            // runs.list() returns metadata but not payload, so anything the
            // call history needs has to be duplicated here.
            metadata: {
              promptName: opts.prompt.name,
              promptVersion: opts.prompt.version,
              model: opts.model,
            },
          },
        );
        runId = handle.id;

        const timeout = new Promise<never>((_, reject) => {
          setTimeout(
            () => reject(new Error("Trigger.dev run timed out")),
            TRIGGER_DEV_RUN_TIMEOUT_MS,
          );
        });
        const run = await Promise.race([runs.poll(handle.id), timeout]);

        if (!run.isSuccess || !run.output) {
          throw new Error(run.error?.message ?? `Trigger.dev run ${run.status.toLowerCase()}`);
        }

        const output = run.output as { text: string; usage?: Record<string, number | undefined> };
        send({ type: "token", content: output.text });
        send({
          type: "done",
          latencyMs: Date.now() - startedAt,
          usage: output.usage,
        });
      } catch (err) {
        if (runId) {
          await runs.cancel(runId).catch(() => {});
        }
        send({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        controller.close();
        try {
          await langfuseSpanProcessor.forceFlush();
        } catch {
          // ignore
        }
      }
    },
  });
}
