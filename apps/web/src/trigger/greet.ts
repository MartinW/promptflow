import { logger, prompts, task } from "@trigger.dev/sdk";
import { gateway, generateText } from "ai";
import { z } from "zod";

export const greetingPrompt = prompts.define({
  id: "greeting-test",
  description: "Test prompt defined via code+deploy, for the read/write/execute spike",
  variables: z.object({
    name: z.string(),
  }),
  content: `Say hello to {{name}} in a friendly, concise way.`,
});

export const greetTask = task({
  id: "greet",
  maxDuration: 60,
  run: async (payload: { name: string }) => {
    const resolved = await greetingPrompt.resolve({ name: payload.name });
    logger.log("Resolved prompt", { text: resolved.text, version: resolved.version });

    const result = await generateText({
      model: gateway("openai/gpt-4o-mini"),
      prompt: resolved.text,
      ...resolved.toAISDKTelemetry(),
    });

    return { text: result.text, promptVersion: resolved.version };
  },
});
