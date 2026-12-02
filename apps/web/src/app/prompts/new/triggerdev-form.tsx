"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { generatePromptFile, promptFilePathFor, validateSlug } from "@/lib/triggerdev-codegen";

interface CreateResponse {
  ok?: boolean;
  error?: string;
  warning?: string;
  reason?: string;
  path?: string;
  code?: string;
  registered?: boolean;
}

/**
 * Create a Trigger.dev prompt by generating its source file.
 *
 * Trigger.dev has no create API, so this posts to /api/prompts/triggerdev,
 * which writes `src/trigger/prompts/<name>.ts` and waits for the running dev
 * worker to register it. The generated source is previewed live (the codegen
 * is pure, so it runs client-side too) because the file has to be committed
 * for the prompt to survive a deploy.
 */
export function NewTriggerDevPromptForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const slugError = name ? (validateSlug(name).ok ? null : validateSlug(name)) : null;
  const slugMessage = slugError && !slugError.ok ? slugError.error : null;

  const preview = useMemo(() => {
    if (!name || !content.trim() || slugMessage) return null;
    return generatePromptFile({
      slug: name,
      content,
      description: description.trim() || undefined,
    });
  }, [name, content, description, slugMessage]);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);

    try {
      const res = await fetch("/api/prompts/triggerdev", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content, description: description.trim() || undefined }),
      });
      const data = (await res.json()) as CreateResponse;

      if (!res.ok || !data.ok) {
        setError(data.error ?? `Request failed (${res.status})`);
        toast.error("Couldn't create prompt", { description: data.error });
        return;
      }

      if (data.registered) {
        toast.success("Prompt created", { description: `Wrote ${data.path} · registered` });
        router.push(`/prompts/${encodeURIComponent(name)}`);
      } else {
        toast.warning("File written, not registered yet", { description: data.warning });
        setError(data.warning ?? null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast.error("Couldn't create prompt", { description: message });
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <Card className="px-5 py-4 bg-muted/30">
        <p className="text-sm font-medium">This generates a source file</p>
        <p className="text-xs text-muted-foreground mt-1">
          Trigger.dev prompts are defined in code. PromptFlow writes{" "}
          <code className="font-mono">{promptFilePathFor(name || "<name>")}</code> and the running{" "}
          <code className="font-mono">trigger.dev dev</code> worker registers it. Commit the file —
          it won't survive a deploy otherwise.
        </p>
      </Card>

      <Card className="p-5 space-y-5">
        <Field
          label="Name"
          hint="Lowercase letters, numbers and hyphens. Becomes the prompt id and filename."
          error={slugMessage}
        >
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="customer-support"
            autoComplete="off"
          />
        </Field>

        <Field label="Description" hint="Optional. Shown in the Trigger.dev dashboard.">
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="System prompt for customer support interactions"
            autoComplete="off"
          />
        </Field>

        <Field
          label="Content"
          hint="Use {{variable}} placeholders — a matching Zod schema is generated for you."
        >
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={8}
            placeholder={
              "You are a support agent for {{company}}.\nHelp {{customerName}} with their issue."
            }
            className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm font-mono shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        </Field>
      </Card>

      {preview && (
        <Card className="p-5 space-y-2">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">
            Generated · {promptFilePathFor(name)}
          </p>
          <pre className="text-xs font-mono bg-muted rounded-md p-4 overflow-x-auto leading-6">
            {preview}
          </pre>
        </Card>
      )}

      {error && (
        <Card className="px-5 py-4 border-red-500/30 bg-red-500/5">
          <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        </Card>
      )}

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending || !name || !content.trim() || !!slugMessage}>
          {pending ? "Generating…" : "Create prompt"}
        </Button>
        <p className="text-xs text-muted-foreground">
          {pending ? "Waiting for the dev worker to register it…" : "Takes a few seconds"}
        </p>
      </div>
    </form>
  );
}

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <span className="text-sm font-medium">{label}</span>
      {children}
      {error ? (
        <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}
