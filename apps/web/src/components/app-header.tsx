import Link from "next/link";
import { auth, signOut } from "@/auth";
import { checkBackend } from "@/lib/backend-status";

export async function AppHeader() {
  const [status, session] = await Promise.all([checkBackend(), auth()]);
  const backend = backendIndicator(status);
  const provider = providerIndicator();

  return (
    <header className="border-b border-border">
      <div className="mx-auto max-w-6xl flex items-center justify-between px-6 h-14">
        <div className="flex items-center gap-6">
          <Link href="/" className="font-semibold tracking-tight text-base">
            PromptFlow
          </Link>
          <nav className="flex items-center gap-4 text-sm text-muted-foreground">
            <Link href="/prompts" className="hover:text-foreground transition-colors">
              Prompts
            </Link>
            <Link href="/settings" className="hover:text-foreground transition-colors">
              Settings
            </Link>
          </nav>
        </div>
        <div className="flex items-center gap-4 text-xs text-muted-foreground">
          <kbd className="hidden md:inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[0.7rem]">
            ⌘K
          </kbd>
          <div className="flex flex-col items-start gap-1">
            <div className="flex items-center gap-2">
              <span className={`size-2 rounded-full ${backend.dot}`} />
              <span>{backend.label}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className={`size-2 rounded-full ${provider.dot}`} />
              <span>{provider.label}</span>
            </div>
          </div>
          {session?.user && (
            <form
              action={async () => {
                "use server";
                await signOut({ redirectTo: "/sign-in" });
              }}
              className="flex items-center gap-2"
            >
              <span
                title={session.user.email ?? undefined}
                className="hidden md:inline-flex size-7 rounded-full bg-muted border border-border items-center justify-center text-xs font-semibold text-foreground uppercase select-none"
              >
                {session.user.email?.[0]}
              </span>
              <button
                type="submit"
                className="rounded border border-border px-2 py-1 hover:bg-muted/40 transition-colors"
              >
                Sign out
              </button>
            </form>
          )}
        </div>
      </div>
    </header>
  );
}

function backendIndicator(status: Awaited<ReturnType<typeof checkBackend>>) {
  if (status.kind === "ok") {
    return { dot: "bg-emerald-500", label: `${status.label} connected` };
  }
  if (status.kind === "unconfigured") {
    return { dot: "bg-amber-500", label: "No prompt backend configured" };
  }
  return { dot: "bg-red-500", label: `${status.label} error` };
}

/**
 * The model provider actually serving inference. Independent of whether
 * Trigger.dev is in play — Trigger.dev supplies compute, not inference, so a
 * task still calls out to AI Gateway or OpenRouter.
 */
function providerIndicator() {
  if (process.env.AI_GATEWAY_API_KEY) {
    return { dot: "bg-emerald-500", label: "Vercel AI Gateway connected" };
  }
  if (process.env.OPENROUTER_API_KEY) {
    return { dot: "bg-emerald-500", label: "OpenRouter connected" };
  }
  return { dot: "bg-amber-500", label: "No model provider" };
}
