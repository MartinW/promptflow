import Link from "next/link";
import {
  activeBackend,
  backendLabel,
  capabilitiesFor,
  TRIGGERDEV_CREATE_DEV_ONLY_REASON,
  TRIGGERDEV_READONLY_REASON,
} from "@/lib/backend";
import { NewPromptForm } from "./form";
import { NewTriggerDevPromptForm } from "./triggerdev-form";

export const dynamic = "force-dynamic";

export default function NewPromptPage() {
  const backend = activeBackend();
  if (!backend) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-20 text-center">
        <p className="text-sm text-muted-foreground">
          Configure a prompt backend first.{" "}
          <Link href="/prompts" className="underline">
            Go back
          </Link>
        </p>
      </main>
    );
  }

  if (!capabilitiesFor(backend).createPrompt) {
    const reason =
      backend === "triggerdev" ? TRIGGERDEV_CREATE_DEV_ONLY_REASON : TRIGGERDEV_READONLY_REASON;
    return (
      <main className="mx-auto max-w-2xl px-6 py-20 text-center space-y-3">
        <p className="text-sm font-medium">Can't create prompts on {backendLabel(backend)}</p>
        <p className="text-sm text-muted-foreground">{reason}</p>
        <p className="text-sm text-muted-foreground">
          Add one with <code className="font-mono">prompts.define()</code> under{" "}
          <code className="font-mono">src/trigger/</code>, then deploy.{" "}
          <Link href="/prompts" className="underline">
            Go back
          </Link>
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <nav className="text-sm mb-3">
        <Link href="/prompts" className="text-muted-foreground hover:text-foreground">
          ← All prompts
        </Link>
      </nav>
      <header className="mb-8">
        <h1 className="text-2xl font-semibold tracking-tight">New prompt</h1>
      </header>
      {backend === "triggerdev" ? <NewTriggerDevPromptForm /> : <NewPromptForm />}
    </main>
  );
}
