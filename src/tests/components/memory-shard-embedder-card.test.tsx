/**
 * Memory Shard's embedder card: the owner's switch between the ClawBox AI cloud
 * model and the model on this box (2026-09-15).
 *
 * What is pinned: a switch onto the model on this box fetches it first when it
 * is not there; either direction points the index there and then asks for a
 * FULL pass, because the index belongs to the embedder that wrote it; the cloud
 * is offered only where the box says it is; a refusal is said in the route's own
 * words and no pass is started over a switch that did not land.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { clawkeepTranslations } from "@/lib/clawkeep-translations";
import MemoryShardEmbedderCard from "@/components/MemoryShardEmbedderCard";
import { I18nProvider } from "@/lib/i18n";
import { formatBytes } from "@/lib/format-bytes";

type Choice = {
  source: "cloud" | "local";
  cloudSupported: boolean;
  cloudAvailable: boolean;
  cloudReason?: string | null;
  localInstalled: boolean;
};

let choice: Choice;
let calls: { url: string; body: unknown }[];
let providerRefusal: string | null;

function stub() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (url === "/setup-api/clawkeep/memory/provider" && !init?.method) return json(choice);
    if (init?.method === "POST") calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
    if (url === "/setup-api/embed/install") {
      choice = { ...choice, localInstalled: true };
      return new Response('{"status":"Fetching…"}\n{"success":true}\n', { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    if (url === "/setup-api/clawkeep/memory/provider") {
      if (providerRefusal) return json({ error: providerRefusal, kind: "cloud_unavailable" }, 409);
      const body = JSON.parse(String(init?.body)) as { source: "cloud" | "local" };
      choice = { ...choice, source: body.source };
      return json({ source: body.source });
    }
    if (url === "/setup-api/clawkeep/memory/index") return json({ accepted: true });
    return json({ error: "unexpected" }, 404);
  }));
}

beforeEach(() => {
  choice = { source: "local", cloudSupported: true, cloudAvailable: true, localInstalled: true };
  providerRefusal = null;
  stub();
});
afterEach(() => vi.unstubAllGlobals());

const urls = () => calls.map((c) => c.url);

describe("MemoryShardEmbedderCard", () => {
  it("draws the choice the box reports", async () => {
    render(<MemoryShardEmbedderCard />);
    expect(await screen.findByTestId("memory-shard-embedder-local")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("memory-shard-embedder-cloud")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("memory-shard-embedder-cloud")).not.toBeDisabled();
  });

  it("moves onto the cloud without downloading anything, then asks for a full pass", async () => {
    render(<MemoryShardEmbedderCard />);
    fireEvent.click(await screen.findByTestId("memory-shard-embedder-cloud"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(urls()).not.toContain("/setup-api/embed/install");
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/provider")?.body).toEqual({ source: "cloud" });
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/index")?.body).toEqual({ mode: "full" });
    await waitFor(() => expect(screen.getByTestId("memory-shard-embedder-cloud")).toHaveAttribute("aria-checked", "true"));
    expect(screen.getByTestId("memory-shard-embedder-switched")).toBeInTheDocument();
  });

  it("fetches the model for this box first when it is not there", async () => {
    choice = { source: "cloud", cloudSupported: true, cloudAvailable: true, localInstalled: false };
    render(<MemoryShardEmbedderCard />);
    fireEvent.click(await screen.findByTestId("memory-shard-embedder-local"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    const order = urls();
    expect(order.indexOf("/setup-api/embed/install")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("/setup-api/clawkeep/memory/provider")).toBeGreaterThan(order.indexOf("/setup-api/embed/install"));
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/provider")?.body).toEqual({ source: "local" });
  });

  it("does not offer the cloud where the box says it is not available, and says why", async () => {
    choice = { source: "local", cloudSupported: true, cloudAvailable: false, localInstalled: true };
    render(<MemoryShardEmbedderCard />);
    expect(await screen.findByTestId("memory-shard-embedder-cloud")).toBeDisabled();
    expect(screen.getByTestId("memory-shard-embedder-cloud-unavailable")).toBeInTheDocument();
  });

  it("says WHY the cloud is not on offer and what makes it available", async () => {
    // The card said "not available on this box right now" to a box that had
    // simply never been connected to ClawBox AI. Each reason has a different
    // fix, and the resolver already names them (CloudUnavailableReason).
    for (const [reason, key] of [
      ["not_linked", "clawkeep.memory.embedder.cloudNotLinked"],
      ["plan", "clawkeep.memory.embedder.cloudPlan"],
      ["route_unavailable", "clawkeep.memory.embedder.cloudRouteDown"],
    ] as const) {
      cleanup();
      choice = { source: "local", cloudSupported: true, cloudAvailable: false, cloudReason: reason, localInstalled: true };
      render(<MemoryShardEmbedderCard />);
      expect(await screen.findByTestId("memory-shard-embedder-cloud-unavailable"), reason).toHaveTextContent(key);
      expect(clawkeepTranslations.en[key], key).toBeTruthy();
    }
  });

  it("keeps the cloud selectable on a box already indexing there, whatever the probe says", async () => {
    choice = { source: "cloud", cloudSupported: true, cloudAvailable: false, cloudReason: "route_unavailable", localInstalled: true };
    render(<MemoryShardEmbedderCard />);
    expect(await screen.findByTestId("memory-shard-embedder-cloud")).not.toBeDisabled();
    expect(screen.queryByTestId("memory-shard-embedder-cloud-unavailable")).toBeNull();
  });

  it("says the edition indexes on the box itself, and offers no cloud there", async () => {
    choice = { source: "local", cloudSupported: false, cloudAvailable: false, localInstalled: true };
    render(<MemoryShardEmbedderCard />);
    expect(await screen.findByTestId("memory-shard-embedder-cloud")).toBeDisabled();
    expect(screen.getByTestId("memory-shard-embedder-cloud-unsupported")).toBeInTheDocument();
  });

  it("says a refusal in the route's own words and starts no pass over a switch that did not land", async () => {
    providerRefusal = "The ClawBox AI cloud model is not available on this box right now.";
    render(<MemoryShardEmbedderCard />);
    fireEvent.click(await screen.findByTestId("memory-shard-embedder-cloud"));
    expect(await screen.findByText(providerRefusal)).toBeInTheDocument();
    expect(urls()).not.toContain("/setup-api/clawkeep/memory/index");
    expect(screen.getByTestId("memory-shard-embedder-local")).toHaveAttribute("aria-checked", "true");
  });

  it("draws nothing for a server that predates the switch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const { container } = render(<MemoryShardEmbedderCard />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('[data-testid="memory-shard-embedder-card"]')).toBeNull();
  });
});

describe("MemoryShardEmbedderCard — which model on this box (TASK-2411)", () => {
  type Row = { id: string; label: string; active: boolean; installed: boolean; available: boolean; reason: string | null };
  const rows = (fourB: Partial<Row>): Row[] => [
    { id: "qwen3-embedding-0.6b", label: "Qwen3-Embedding-0.6B", active: true, installed: true, available: true, reason: null },
    { id: "qwen3-embedding-4b", label: "Qwen3-Embedding-4B", active: false, installed: false, available: true, reason: null, ...fourB },
  ];

  it("shows the 4B disabled with the plain reason on a Jetson", async () => {
    choice = { ...choice, localModel: "qwen3-embedding-0.6b", localModels: rows({ available: false, reason: "jetson" }) } as Choice;
    render(<I18nProvider><MemoryShardEmbedderCard /></I18nProvider>);
    const select = await screen.findByTestId("memory-shard-embedder-model-select");
    expect((select as HTMLSelectElement).value).toBe("qwen3-embedding-0.6b");
    const option = select.querySelector('option[value="qwen3-embedding-4b"]') as HTMLOptionElement;
    expect(option.disabled).toBe(true);
    // The translated sentence, not its key.
    await waitFor(() => expect(screen.getByTestId("memory-shard-embedder-model-qwen3-embedding-4b-unavailable").textContent)
      .toContain(clawkeepTranslations.en["localModels.embed.unavailable.jetson"]));
    // …which is a real sentence in every locale.
    for (const table of Object.values(clawkeepTranslations)) expect(table["localModels.embed.unavailable.jetson"]).toMatch(/Jetson/);
  });

  it("downloads the 4B first, then switches onto it by name and asks for a full pass", async () => {
    choice = { ...choice, localModel: "qwen3-embedding-0.6b", localModels: rows({}) } as Choice;
    render(<MemoryShardEmbedderCard />);
    const select = await screen.findByTestId("memory-shard-embedder-model-select");
    fireEvent.change(select, { target: { value: "qwen3-embedding-4b" } });
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(calls.find((c) => c.url === "/setup-api/embed/install")?.body).toEqual({ model: "qwen3-embedding-4b" });
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/provider")?.body)
      .toEqual({ source: "local", localModel: "qwen3-embedding-4b" });
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/index")?.body).toEqual({ mode: "full" });
  });

  it("switches onto a 4B already on disk without downloading it", async () => {
    choice = { ...choice, localModel: "qwen3-embedding-0.6b", localModels: rows({ installed: true }) } as Choice;
    render(<MemoryShardEmbedderCard />);
    fireEvent.change(await screen.findByTestId("memory-shard-embedder-model-select"), { target: { value: "qwen3-embedding-4b" } });
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(urls()).not.toContain("/setup-api/embed/install");
  });

});

/**
 * Picking the model BEFORE leaving the cloud (TASK-2418). The picker used to
 * appear only once the index was already on this box, so an owner on the cloud
 * who wanted the 4B had to download the 0.6B, be re-indexed with it, and then
 * switch and re-index again.
 */
describe("MemoryShardEmbedderCard — which model, chosen before the switch (TASK-2418)", () => {
  type Row = { id: string; label: string; active: boolean; installed: boolean; available: boolean; reason: string | null; bytes?: number | null };
  const rows = (fourB: Partial<Row>, small: Partial<Row> = {}): Row[] => [
    { id: "qwen3-embedding-0.6b", label: "Qwen3-Embedding-0.6B", active: true, installed: false, available: true, reason: null, ...small },
    { id: "qwen3-embedding-4b", label: "Qwen3-Embedding-4B", active: false, installed: false, available: true, reason: null, bytes: 4_280_000_000, ...fourB },
  ];
  const onCloud = (localModels: Row[]) => {
    choice = { ...choice, source: "cloud", localInstalled: false, localModel: "qwen3-embedding-0.6b", localModels } as Choice;
  };

  it("offers the picker on the cloud where more than one model runs here, and choosing only remembers it", async () => {
    onCloud(rows({}));
    render(<I18nProvider><MemoryShardEmbedderCard /></I18nProvider>);
    const select = await screen.findByTestId("memory-shard-embedder-model-select") as HTMLSelectElement;
    expect(select.value).toBe("qwen3-embedding-0.6b");
    // Says what the pick is for, in words — not the switch hint of a box already on it.
    await waitFor(() => expect(screen.getByTestId("memory-shard-embedder-model-hint").textContent)
      .toBe(clawkeepTranslations.en["clawkeep.memory.embedder.pickBeforeSwitch"]));
    for (const table of Object.values(clawkeepTranslations)) expect(table["clawkeep.memory.embedder.pickBeforeSwitch"]).toBeTruthy();
    // What picking costs is on the option itself.
    expect((select.querySelector('option[value="qwen3-embedding-4b"]') as HTMLOptionElement).textContent)
      .toContain(formatBytes(4_280_000_000, "en") as string);

    fireEvent.change(select, { target: { value: "qwen3-embedding-4b" } });
    expect(select.value).toBe("qwen3-embedding-4b");
    // Nothing downloaded, nothing switched: the index stays in the cloud until "On this box".
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
    expect(screen.getByTestId("memory-shard-embedder-cloud")).toHaveAttribute("aria-checked", "true");
  });

  it("\"On this box\" then downloads the picked model, switches onto it by name and asks for a full pass", async () => {
    onCloud(rows({}));
    render(<MemoryShardEmbedderCard />);
    fireEvent.change(await screen.findByTestId("memory-shard-embedder-model-select"), { target: { value: "qwen3-embedding-4b" } });
    fireEvent.click(screen.getByTestId("memory-shard-embedder-local"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(urls()).toEqual(["/setup-api/embed/install", "/setup-api/clawkeep/memory/provider", "/setup-api/clawkeep/memory/index"]);
    expect(calls[0].body).toEqual({ model: "qwen3-embedding-4b" });
    expect(calls[1].body).toEqual({ source: "local", localModel: "qwen3-embedding-4b" });
    expect(calls[2].body).toEqual({ mode: "full" });
  });

  it("goes onto a picked model that is already here without downloading it", async () => {
    onCloud(rows({ installed: true }));
    render(<MemoryShardEmbedderCard />);
    fireEvent.change(await screen.findByTestId("memory-shard-embedder-model-select"), { target: { value: "qwen3-embedding-4b" } });
    fireEvent.click(screen.getByTestId("memory-shard-embedder-local"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(urls()).not.toContain("/setup-api/embed/install");
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/provider")?.body).toEqual({ source: "local", localModel: "qwen3-embedding-4b" });
  });

  it("keeps the plain switch when the owner leaves the pick on the model the box is set to", async () => {
    onCloud(rows({}));
    render(<MemoryShardEmbedderCard />);
    await screen.findByTestId("memory-shard-embedder-model-select");
    fireEvent.click(screen.getByTestId("memory-shard-embedder-local"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(calls.find((c) => c.url === "/setup-api/embed/install")?.body).toBeNull();
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/provider")?.body).toEqual({ source: "local" });
  });

  it("has no picker on the cloud where only one model runs on this box (a Jetson)", async () => {
    onCloud(rows({ available: false, reason: "jetson" }));
    render(<MemoryShardEmbedderCard />);
    await screen.findByTestId("memory-shard-embedder-card");
    expect(screen.queryByTestId("memory-shard-embedder-model")).toBeNull();
    fireEvent.click(screen.getByTestId("memory-shard-embedder-local"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(calls.find((c) => c.url === "/setup-api/clawkeep/memory/provider")?.body).toEqual({ source: "local" });
  });
});

describe("MemoryShardEmbedderCard — on a cloud VM (TASK-3413)", () => {
  const SENTENCE = clawkeepTranslations.en["localModels.embed.unavailable.cloudVm"];
  const row = (id: string, active: boolean, reason: string | null) => ({
    id, label: id, active, installed: false, available: reason === null, reason,
    detail: reason ? "Local memory search needs the real ClawBox, so it is not offered here." : null,
  });
  const onVm = (source: "cloud" | "local") => {
    choice = {
      ...choice, source, localInstalled: false, localModel: "qwen3-embedding-0.6b",
      localModels: [row("qwen3-embedding-0.6b", true, "cloud_vm"), row("qwen3-embedding-4b", false, "cloud_vm")],
    } as Choice;
  };

  for (const source of ["cloud", "local"] as const) {
    it(`offers no "On this box" and says the one line, with the index on ${source}`, async () => {
      onVm(source);
      render(<I18nProvider><MemoryShardEmbedderCard /></I18nProvider>);
      expect(await screen.findByTestId("memory-shard-embedder-cloud")).toBeInTheDocument();
      expect(screen.queryByTestId("memory-shard-embedder-local")).toBeNull();
      expect(screen.queryByTestId("memory-shard-embedder-model")).toBeNull();
      // The table loads on its own: until then t() answers the key.
      await waitFor(() => expect(screen.getByTestId("memory-shard-embedder-local-not-offered").textContent).toBe(SENTENCE));
      // Never the hint that promises a 640 MB download.
      expect(screen.queryByText(clawkeepTranslations.en["clawkeep.memory.embedder.localHint"])).toBeNull();
      expect(urls()).not.toContain("/setup-api/embed/install");
    });
  }

  it("says it in every locale, in words of its own, and never that the cloud runs it instead", () => {
    // Shown whether or not the box is linked to ClawBox AI and its plan has
    // the cloud model: it says only that the local model is not offered.
    for (const [locale, table] of Object.entries(clawkeepTranslations)) {
      expect(table["localModels.embed.unavailable.cloudVm"], locale).toMatch(/ClawBox/);
      expect(table["localModels.embed.unavailable.cloudVm"], locale).not.toMatch(/ClawBox AI/);
      if (locale !== "en") expect(table["localModels.embed.unavailable.cloudVm"], locale).not.toBe(SENTENCE);
    }
  });

  it("still offers it, and downloads first, on a physical box", async () => {
    choice = {
      ...choice, source: "cloud", localInstalled: false, localModel: "qwen3-embedding-0.6b",
      localModels: [row("qwen3-embedding-0.6b", true, null), row("qwen3-embedding-4b", false, "jetson")],
    } as Choice;
    render(<I18nProvider><MemoryShardEmbedderCard /></I18nProvider>);
    fireEvent.click(await screen.findByTestId("memory-shard-embedder-local"));
    await waitFor(() => expect(urls()).toContain("/setup-api/clawkeep/memory/index"));
    expect(urls()[0]).toBe("/setup-api/embed/install");
    expect(screen.queryByTestId("memory-shard-embedder-local-not-offered")).toBeNull();
  });
});
