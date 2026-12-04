import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackendKind,
  backendLabel,
  capabilitiesOf,
  createPostHogClient,
  createPromptBackend,
  deleteVerb,
} from "../src/backends";
import { PromptFlowError } from "../src/errors";

const KINDS: BackendKind[] = ["langfuse", "posthog", "triggerdev"];

describe("capability model", () => {
  it("declares every capability for every backend", () => {
    // Guards the reason capabilities exist at all: an undeclared flag reads as
    // undefined, which is falsy, so a backend would silently lose a feature it
    // actually supports rather than failing loudly here.
    const keys = Object.keys(capabilitiesOf("langfuse")).sort();
    for (const kind of KINDS) {
      const caps = capabilitiesOf(kind) as Record<string, unknown>;
      expect(Object.keys(caps).sort(), kind).toEqual(keys);
      for (const key of keys) {
        expect(caps[key], `${kind}.${key}`).toBeDefined();
      }
    }
  });

  it("gives each backend a distinct human-readable label", () => {
    const labels = KINDS.map(backendLabel);
    expect(labels).toEqual(["Langfuse", "PostHog", "Trigger.dev"]);
    expect(new Set(labels).size).toBe(KINDS.length);
  });

  it("maps delete capability to the verb the backend actually performs", () => {
    expect(deleteVerb("delete")).toBe("Delete");
    expect(deleteVerb("archive")).toBe("Archive");
    expect(deleteVerb(false)).toBeNull();
  });

  it("keeps a falsy-only check working across all three delete states", () => {
    // Existing call sites gate on `if (capabilities.deletePrompt)`. The strings
    // must stay truthy or those gates would hide working controls.
    expect(Boolean(capabilitiesOf("langfuse").deletePrompt)).toBe(true);
    expect(Boolean(capabilitiesOf("posthog").deletePrompt)).toBe(true);
    expect(Boolean(capabilitiesOf("triggerdev").deletePrompt)).toBe(false);
  });

  it("records that only PostHog resolves references itself", () => {
    expect(capabilitiesOf("posthog").nativeComposition).toBe(true);
    expect(capabilitiesOf("langfuse").nativeComposition).toBe(false);
    expect(capabilitiesOf("triggerdev").nativeComposition).toBe(false);
  });

  it("rejects an unknown backend kind instead of returning undefined", () => {
    expect(() => createPromptBackend({ kind: "nope" } as never)).toThrow(PromptFlowError);
  });
});

describe("posthog backend", () => {
  const CONFIG = { apiKey: "phx_test", projectId: "42", host: "https://eu.posthog.com" };
  const BASE = "https://eu.posthog.com/api/environments/42/llm_prompts";

  /** Wrap a row the way `resolve/name/{name}/` does. */
  function resolved(over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    return { prompt: row(over), versions: [{ version: row(over).version, labels: [] }], ...extra };
  }

  function row(over: Record<string, unknown> = {}) {
    return {
      name: "greeting",
      prompt: "Hello {{name}}",
      config: null,
      version: 2,
      latest_version: 2,
      version_count: 2,
      version_description: "tightened wording",
      updated_at: "2026-08-20T16:16:20Z",
      deleted: false,
      ...over,
    };
  }

  let fetchMock: ReturnType<typeof vi.fn>;

  function mockJson(body: unknown, init: { status?: number } = {}) {
    const status = init.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: "",
      text: async () => JSON.stringify(body),
    };
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("reads prompts out of the DRF results envelope", async () => {
    // PostHog's docs describe {data}; the API actually returns
    // {count, next, previous, results}. Reading the wrong key yields an empty
    // list with no error, which is the worst possible failure here.
    fetchMock.mockResolvedValue(mockJson({ count: 1, next: null, results: [row()] }));
    const metas = await createPostHogClient(CONFIG).listPrompts();
    expect(metas).toHaveLength(1);
    expect(metas[0].name).toBe("greeting");
  });

  it("derives the full version range from latest_version", async () => {
    // There is no /versions/ subroute (measured: 404), and versions are
    // immutable and 1-indexed, so the set is 1..latest_version.
    fetchMock.mockResolvedValue(
      mockJson({ results: [row({ version: 5, latest_version: 5, version_count: 5 })] }),
    );
    const metas = await createPostHogClient(CONFIG).listPrompts();
    expect(metas[0].versions).toEqual([1, 2, 3, 4, 5]);
  });

  it("maps the content field from `prompt`, not `content`", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved()));
    const prompt = await createPostHogClient(CONFIG).getPrompt("greeting");
    expect(prompt.type).toBe("text");
    expect(prompt.type === "text" && prompt.prompt).toBe("Hello {{name}}");
    expect(prompt.commitMessage).toBe("tightened wording");
  });

  it("always reads unresolved so the editor round-trips reference tags", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved()));
    await createPostHogClient(CONFIG).getPrompt("greeting");
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("resolve=false");
  });

  it("reads through resolve/, the only endpoint that returns labels", async () => {
    // The flat `name/` response has no labels field at all, so reading it would
    // make every prompt look unlabelled and hasProductionLabel always false.
    fetchMock.mockResolvedValue(mockJson(resolved({ labels: ["production"] })));
    const prompt = await createPostHogClient(CONFIG).getPrompt("greeting");
    expect(String(fetchMock.mock.calls[0][0])).toContain("/resolve/name/greeting/");
    expect(prompt.labels).toEqual(["production"]);
  });

  it("rejects a label PostHog silently ignored", async () => {
    // Measured: resolve/ answers 200 and falls back to the newest version when
    // the label matches nothing. Serving a draft to a caller that asked for
    // production is the worst failure available, so the pin is enforced here.
    fetchMock.mockResolvedValue(mockJson(resolved({ version: 2, labels: [] })));
    await expect(
      createPostHogClient(CONFIG).getPrompt("greeting", { label: "production" }),
    ).rejects.toMatchObject({ kind: "not_found" });
  });

  it("rejects a version PostHog did not actually return", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved({ version: 2 })));
    await expect(
      createPostHogClient(CONFIG).getPrompt("greeting", { version: 1 }),
    ).rejects.toMatchObject({ kind: "not_found" });
  });

  it("accepts a label the returned version really carries", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved({ labels: ["production"] })));
    const prompt = await createPostHogClient(CONFIG).getPrompt("greeting", {
      label: "production",
    });
    expect(prompt.version).toBe(2);
  });

  it("never sends label=latest, which PostHog reserves", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved()));
    await createPostHogClient(CONFIG).getPrompt("greeting", { label: "latest" });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).not.toContain("label=");
  });

  it("passes an explicit version through", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved({ version: 1 })));
    await createPostHogClient(CONFIG).getPrompt("greeting", { version: 1 });
    expect(String(fetchMock.mock.calls[0][0])).toContain("version=1");
  });

  it("url-encodes folder-style names", async () => {
    fetchMock.mockResolvedValue(mockJson(resolved({ name: "onboarding/welcome" })));
    await createPostHogClient(CONFIG).getPrompt("onboarding/welcome");
    expect(String(fetchMock.mock.calls[0][0])).toContain("onboarding%2Fwelcome");
  });

  it("surfaces PostHog's `detail` message and classifies a 404", async () => {
    fetchMock.mockResolvedValue(
      mockJson({ detail: "No prompt matching 'nope' in this project." }, { status: 404 }),
    );
    await expect(createPostHogClient(CONFIG).getPrompt("nope")).rejects.toMatchObject({
      kind: "not_found",
      message: "No prompt matching 'nope' in this project.",
    });
  });

  it("normalises labels whether they arrive as strings or objects", async () => {
    // Both label fields came back empty on the live project, so the populated
    // shape is unverified — accept either rather than guessing one.
    fetchMock.mockResolvedValue(
      mockJson({ results: [row({ all_labels: ["production", { name: "canary" }] })] }),
    );
    const metas = await createPostHogClient(CONFIG).listPrompts();
    expect(metas[0].labels).toEqual(["production", "canary"]);
  });

  it("reports no tags, because PostHog has none", async () => {
    fetchMock.mockResolvedValue(mockJson({ results: [row()] }));
    const client = createPostHogClient(CONFIG);
    expect((await client.listPrompts())[0].tags).toEqual([]);
    expect(await client.listPrompts({ tag: "voice:greeting" })).toEqual([]);
    expect(await client.getPromptByTag("voice:greeting")).toBeNull();
  });

  it("archives instead of deleting, and refuses to fake a scoped delete", async () => {
    fetchMock.mockResolvedValue(mockJson({}));
    const client = createPostHogClient(CONFIG);

    await client.deletePrompt("greeting");
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${BASE}/name/greeting/archive/`);
    expect((init as RequestInit).method).toBe("POST");

    await expect(client.deletePrompt("greeting", { version: 2 })).rejects.toMatchObject({
      kind: "validation",
    });
    await expect(client.deletePrompt("greeting", { label: "production" })).rejects.toMatchObject({
      kind: "validation",
    });
  });

  it("refuses chat prompts and tags rather than dropping them", async () => {
    const client = createPostHogClient(CONFIG);
    await expect(
      client.createPrompt({ type: "chat", name: "x", prompt: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ kind: "validation" });
    await expect(
      client.createPrompt({ type: "text", name: "x", prompt: "hi", tags: ["voice:greeting"] }),
    ).rejects.toMatchObject({ kind: "validation" });
  });

  it("POSTs a brand-new prompt", async () => {
    fetchMock
      .mockResolvedValueOnce(mockJson({ detail: "No prompt matching 'fresh'." }, { status: 404 }))
      .mockResolvedValueOnce(mockJson(row({ name: "fresh", version: 1, latest_version: 1 })));

    await createPostHogClient(CONFIG).createPrompt({
      type: "text",
      name: "fresh",
      prompt: "Hi",
      commitMessage: "first",
    });

    const [url, init] = fetchMock.mock.calls[1];
    expect(String(url)).toBe(`${BASE}/`);
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body).toMatchObject({ name: "fresh", prompt: "Hi", version_description: "first" });
  });

  it("PATCHes an existing prompt with base_version so a concurrent edit is rejected", async () => {
    fetchMock
      .mockResolvedValueOnce(mockJson(row()))
      .mockResolvedValueOnce(mockJson(row({ version: 3, latest_version: 3 })));

    await createPostHogClient(CONFIG).createPrompt({
      type: "text",
      name: "greeting",
      prompt: "Hello again",
    });

    const [url, init] = fetchMock.mock.calls[1];
    expect(String(url)).toBe(`${BASE}/name/greeting/`);
    expect((init as RequestInit).method).toBe("PATCH");
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({ base_version: 2 });
  });

  it("points labels at the new version, skipping the reserved `latest`", async () => {
    fetchMock
      .mockResolvedValueOnce(mockJson(row()))
      .mockResolvedValueOnce(mockJson(row({ version: 3, latest_version: 3 })))
      // The label PUTs, then the re-read that confirms the labels stuck. That
      // re-read goes through resolve/, so it needs the wrapped shape.
      .mockResolvedValue(mockJson(resolved({ version: 3, labels: ["production"] })));

    await createPostHogClient(CONFIG).createPrompt({
      type: "text",
      name: "greeting",
      prompt: "Hello again",
      labels: ["production", "latest"],
    });

    const puts = fetchMock.mock.calls.filter(
      (c) => (c[1] as RequestInit | undefined)?.method === "PUT",
    );
    expect(puts).toHaveLength(1);
    expect(String(puts[0][0])).toBe(`${BASE}/name/greeting/labels/production/`);
    expect(JSON.parse(String((puts[0][1] as RequestInit).body))).toEqual({ version: 3 });
  });

  it("returns the newly-labelled prompt after applying labels", async () => {
    fetchMock
      .mockResolvedValueOnce(mockJson(row()))
      .mockResolvedValueOnce(mockJson(row({ version: 3, latest_version: 3 })))
      .mockResolvedValue(mockJson(resolved({ version: 3, labels: ["production"] })));

    const created = await createPostHogClient(CONFIG).createPrompt({
      type: "text",
      name: "greeting",
      prompt: "Hello again",
      labels: ["production"],
    });
    expect(created.version).toBe(3);
    expect(created.labels).toEqual(["production"]);
  });

  it("names the missing scope when call history is denied", async () => {
    // The prompt API and the query API are scoped separately, so a key that
    // browses prompts fine still 403s here. A bare 403 sends people hunting.
    fetchMock.mockResolvedValue(
      mockJson({ detail: "API key missing required scope 'query:read'" }, { status: 403 }),
    );
    await expect(
      createPostHogClient(CONFIG).getPromptObservations("greeting"),
    ).rejects.toMatchObject({ kind: "auth", message: expect.stringContaining("query:read") });
  });

  it("maps query rows to observations positionally", async () => {
    fetchMock.mockResolvedValue(
      mockJson({
        results: [
          ["obs-1", "trace-1", "2026-12-01T10:00:00Z", 1.25, "gpt-4o", 3, 120, 40, 10, 0.0021],
        ],
      }),
    );
    const [obs] = await createPostHogClient(CONFIG).getPromptObservations("greeting");
    expect(obs).toEqual({
      id: "obs-1",
      traceId: "trace-1",
      startTime: "2026-12-01T10:00:00Z",
      endTime: null,
      latency: 1.25,
      model: "gpt-4o",
      promptVersion: 3,
      inputTokens: 120,
      outputTokens: 40,
      cachedTokens: 10,
      totalCost: 0.0021,
    });
  });

  it("escapes quotes in a prompt name before inlining it in HogQL", async () => {
    fetchMock.mockResolvedValue(mockJson({ results: [] }));
    await createPostHogClient(CONFIG).getPromptObservations("it's-fine");
    const body = String((fetchMock.mock.calls[0][1] as RequestInit).body);
    expect(body).toContain("it''s-fine");
  });

  it("degrades to null rather than throwing when project:read is missing", async () => {
    fetchMock.mockResolvedValue(
      mockJson({ detail: "API key missing required scope 'project:read'" }, { status: 403 }),
    );
    expect(await createPostHogClient(CONFIG).getProjectName()).toBeNull();
  });

  it("strips a trailing slash from the host", async () => {
    // No default host on purpose: PostHog Cloud is region-split, so defaulting
    // would query the wrong region and look like an empty project.
    fetchMock.mockResolvedValue(mockJson({ results: [] }));
    await createPostHogClient({
      apiKey: "k",
      projectId: "7",
      host: "https://eu.posthog.com/",
    }).listPrompts();
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://eu.posthog.com/api/environments/7/llm_prompts/",
    );
  });

  it("sends the API key as a bearer token", async () => {
    fetchMock.mockResolvedValue(mockJson({ results: [] }));
    await createPostHogClient(CONFIG).listPrompts();
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer phx_test");
  });

  it("translates a 1-based page into an offset", async () => {
    fetchMock.mockResolvedValue(mockJson({ results: [] }));
    await createPostHogClient(CONFIG).listPrompts({ page: 3, limit: 25 });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("limit=25");
    expect(url).toContain("offset=50");
  });
});
