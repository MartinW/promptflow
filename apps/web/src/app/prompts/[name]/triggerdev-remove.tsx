"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

interface RemoveResponse {
  ok?: boolean;
  error?: string;
  warning?: string;
  reason?: string;
  path?: string;
}

/**
 * Remove a Trigger.dev prompt's definition.
 *
 * Deletes the generated `src/trigger/prompts/<name>.ts`, which is the removal
 * path Trigger.dev documents ("delete its prompts.define() call and
 * redeploy"). It does not deregister the prompt, and no known action does —
 * there is no API endpoint and the dashboard has no delete. Hence the label
 * "Remove from code" rather than "Delete": the code changes, the registry
 * doesn't.
 */
export function TriggerDevRemove({ name }: { name: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRemove() {
    setError(null);
    setPending(true);
    try {
      const res = await fetch(`/api/prompts/triggerdev?name=${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      const data = (await res.json()) as RemoveResponse;

      if (!res.ok || !data.ok) {
        setError(data.error ?? `Request failed (${res.status})`);
        toast.error("Couldn't remove prompt", { description: data.error });
        return;
      }

      toast.success(`Deleted ${data.path}`, { description: data.warning });
      router.push("/prompts");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast.error("Couldn't remove prompt", { description: message });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <Button variant="outline" onClick={handleRemove} disabled={pending}>
        {pending ? "Removing…" : "Remove from code"}
      </Button>
      {error && (
        <p className="text-xs text-red-600 dark:text-red-400 max-w-sm text-right">{error}</p>
      )}
    </div>
  );
}
