"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { generatePromptFile, promptFilePathFor } from "@/lib/triggerdev-codegen";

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
 * Edit a Trigger.dev prompt by rewriting its generated source file.
 *
 * Deliberately not an override: an override lives in the environment, not in
 * your code, so a deploy would discard the edit. Rewriting the file makes it
 * permanent, and the generated source is previewed live so it is obvious what
 * lands in git.
 */
export function EditTriggerDevPromptForm({
  name,
  initialContent,
  initialDescription,
}: {
  name: string;
  initialContent: string;
  initialDescription?: string;
}) {
  const router = useRouter();
  const [description, setDescription] = useState(initialDescription ?? "");
  const [content, setContent] = useState(initialContent);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preview = useMemo(() => {
    if (!content.trim()) return null;
    return generatePromptFile({
      slug: name,
      content,
      description: description.trim() || undefined,
    });
  }, [name, content, description]);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);

    try {
      const res = await fetch("/api/prompts/triggerdev", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content, description: description.trim() || undefined }),
      });
      const data = (await res.json()) as CreateResponse;

      if (!res.ok || !data.ok) {
        setError(data.error ?? `Request failed (${res.status})`);
        toast.error("Couldn't save prompt", { description: data.error });
        return;
      }

      if (data.registered) {
        toast.success("Prompt updated", { description: `Wrote ${data.path} · registered` });
        router.push(`/prompts/${encodeURIComponent(name)}`);
      } else {
        toast.warning("File written, not registered yet", { description: data.warning });
        setError(data.warning ?? null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast.error("Couldn't save prompt", { description: message });
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <Card className="px-5 py-4 bg-muted/30">
        <p className="text-sm font-medium">This rewrites the source file</p>
        <p className="text-xs text-muted-foreground mt-1">
          Trigger.dev prompts are defined in code, so the edit is saved to{" "}
          <code className="font-mono">{promptFilePathFor(name)}</code> and the running{" "}
          <code className="font-mono">trigger.dev dev</code> worker registers a new version. Commit
          the file — the change won't survive a fresh checkout otherwise.
        </p>
      </Card>

      <Card className="p-5 space-y-5">
        <Field label="Name" hint="Fixed — renaming would orphan the registered prompt.">
          <Input value={name} readOnly disabled />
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
        <Button type="submit" disabled={pending || !content.trim()}>
          {pending ? "Saving…" : "Save new version"}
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
