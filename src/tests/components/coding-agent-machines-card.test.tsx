/**
 * Settings → Coding Agent → Machines (src/components/CodingAgentMachinesCard.tsx,
 * TASK-3655): the list, adding an SSH host in two steps (the fingerprint is
 * shown before anything is saved), adding an EC2 machine, Test, Remove with a
 * confirm, and the monthly cloud budget with its warn and capped states. The
 * private key and the AWS secret are cleared after the save and never drawn
 * back. Real English strings, so a missing key fails here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import CodingAgentMachinesCard from "@/components/CodingAgentMachinesCard";

const t = (key: string, params?: Record<string, string | number>) => {
  // A key with no English string fails here, in the component and in the test alike — never the key read back as its own text.
  const en = translations.en[key];
  if (en === undefined) throw new Error(`No English string for ${key}`);
  let str = en;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const NOW = Date.now();
const FINGERPRINT = "SHA256:Q2xhd0JveEV4YW1wbGVIb3N0S2V5RmluZ2VycHJpbnQx";
const HOST_KEY = "203.0.113.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExample0";
/** A placeholder in the shape of a key file — never a real key. */
const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder-not-a-real-key-0123456789\n-----END OPENSSH PRIVATE KEY-----"; // public-hygiene: allow a placeholder in a key file's shape, no key material
const AWS_SECRET = "placeholderPlaceholderPlaceholder1234567";
/** Not in an access key id's shape: the routes are stubbed, and the hygiene scan reads AKIA… as a real one. */
const AWS_KEY_ID = "EXAMPLE-ACCESS-KEY-ID";

const SSH = {
  id: "m-build001",
  name: "build-1",
  kind: "ssh",
  user: "dev",
  host: "203.0.113.20",
  port: 22,
  hostKey: HOST_KEY,
  fingerprint: FINGERPRINT,
  createdAt: NOW - 86_400_000,
  lastTest: { at: NOW - 60_000, ok: true, reachable: true, diskFreeMb: 40_960, git: "git version 2.43.0", node: "v22.11.0", claude: "2.1.0 (Claude Code)", installedClaude: false, failure: null },
  hasKey: true,
  busy: true,
  healthy: true,
};
const EC2 = {
  id: "m-cloud001",
  name: "cloud-1",
  kind: "ec2",
  user: "ubuntu",
  region: "eu-central-1",
  instanceTypes: ["t3.large", "t3.xlarge"],
  ami: "ami-0123456789abcdef0",
  volumeGb: 30,
  idleMinutes: 20,
  ttlHours: 8,
  createdAt: NOW - 3_600_000,
  hasKey: true,
  busy: false,
  healthy: null,
};

type Budget = { month: string; capEur: number; spentEur: number; leftEur: number; forecastEur: number; level: "ok" | "warn" | "capped" };
const OK_BUDGET: Budget = { month: "2026-12", capEur: 200, spentEur: 12.3, leftEur: 187.7, forecastEur: 40, level: "ok" };
const PRICES = { instanceHourEur: { "t3.large": 0.09, "t3.xlarge": 0.18 }, ebsGbMonthEur: 0.09 };

let calls: { url: string; method: string; body: unknown }[];
let machines: Record<string, unknown>[];
let budget: Budget;
let listStatus: number;
let removeWarning: string | undefined;
/** The kept work the box names in its refusal; null: none. */
let keptWork: string | null;
/** A list read waits for it before it answers what it read. */
let listGate: Promise<void> | null;

function stub() {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url === "/setup-api/coding-agent/machines" && method === "GET") {
      const listed = { machines, budget };
      await listGate;
      return listStatus === 200 ? json(listed) : json({ error: "no", kind: "owner_only" }, listStatus);
    }
    if (url === "/setup-api/coding-agent/machines/budget" && method === "GET") return json({ budget, prices: PRICES });
    if (url === "/setup-api/coding-agent/machines/budget" && method === "POST") {
      if (typeof body.capEur === "number") budget = { ...budget, capEur: body.capEur, leftEur: Math.max(0, body.capEur - budget.spentEur) };
      return json({ budget, prices: body.prices ?? PRICES });
    }
    if (url === "/setup-api/coding-agent/machines/probe") {
      return json({ host: body.host, port: body.port ?? 22, keyType: "ssh-ed25519", hostKey: HOST_KEY, fingerprint: FINGERPRINT });
    }
    if (url === "/setup-api/coding-agent/machines" && method === "POST") {
      const saved = body.kind === "ssh"
        ? { ...SSH, id: "m-new00001", name: body.name, host: body.host, user: body.user, busy: false, lastTest: undefined }
        : { ...EC2, id: "m-new00002", name: body.name };
      machines = [...machines, saved];
      return json({ machine: saved });
    }
    if (url === "/setup-api/coding-agent/machines/test") {
      const m = machines.find((x) => x.id === body.id)!;
      const test = m.kind === "ssh"
        ? { at: NOW, ok: true, reachable: true, diskFreeMb: 10_240, git: "git version 2.43.0", node: "v22.11.0", claude: "2.1.0 (Claude Code)", installedClaude: true, failure: null }
        // As coding-machines-ec2.ts ec2Test answers a launch dry run that failed.
        : { at: NOW, ok: false, reachable: true, diskFreeMb: null, git: null, node: null, claude: null, installedClaude: false, failure: "failed" };
      return json({ test, message: "English sentence from the box", machine: { ...m, lastTest: test } });
    }
    if (url.startsWith("/setup-api/coding-agent/machines?id=") && method === "DELETE") {
      const query = new URL(url, "http://localhost").searchParams;
      const id = query.get("id")!;
      const m = machines.find((x) => x.id === id)!;
      if (m.busy) return json({ error: "busy", kind: "busy" }, 409);
      if (keptWork && query.get("discardKept") !== keptWork) return json({ error: `"${m.name}" keeps work that was not brought back (${keptWork}).`, kind: "kept_work", kept: keptWork }, 409);
      machines = machines.filter((x) => x.id !== id);
      return json({ removed: { id, name: m.name }, ...(removeWarning ? { warning: removeWarning } : {}) });
    }
    return json({ error: "unexpected" }, 404);
  }));
}

beforeEach(() => {
  calls = [];
  machines = [SSH, EC2];
  budget = { ...OK_BUDGET };
  listStatus = 200;
  removeWarning = undefined;
  keptWork = null;
  listGate = null;
  stub();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const row = async (name: string) => (await screen.findAllByTestId("coding-agent-machine-row")).find((r) => r.getAttribute("data-name") === name)!;
const saves = () => calls.filter((c) => c.url === "/setup-api/coding-agent/machines" && c.method === "POST");

describe("Remote machines off (the owner's switch)", () => {
  it("is the switch and one line on what it does: no list, no budget, no route read — and loads once switched on", async () => {
    const toggle = <button type="button" data-testid="machines-toggle">switch</button>;
    const { rerender } = render(<CodingAgentMachinesCard enabled={false} toggle={toggle} />);
    expect(screen.getByTestId("machines-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("coding-agent-machines-off")).toHaveTextContent(t("codingAgent.machines.off"));
    // One read, the list's — which the route refuses while off; nothing else.
    await waitFor(() => expect(calls.map((c) => c.url)).toEqual(["/setup-api/coding-agent/machines"]));
    for (const id of ["coding-agent-machines-count", "coding-agent-machines-empty", "coding-agent-machines-budget"]) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByText("build-1")).toBeNull();
    rerender(<CodingAgentMachinesCard enabled toggle={toggle} />);
    expect(await screen.findByTestId("coding-agent-machines-budget")).toBeInTheDocument();
    expect(screen.getByTestId("machines-toggle")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-machines-off")).toBeNull();
    expect(calls.some((c) => c.url === "/setup-api/coding-agent/machines/budget")).toBe(true);
  });

  it("draws nothing for someone who is not the owner (403), switch included", async () => {
    listStatus = 403;
    const view = render(<CodingAgentMachinesCard enabled={false} toggle={<button type="button" data-testid="machines-toggle">switch</button>} />);
    await waitFor(() => expect(view.container).toBeEmptyDOMElement());
  });
});

describe("the Machines card", () => {
  it("lists each machine: name, kind, where, the pinned fingerprint, the last test and busy — and hands the names up", async () => {
    const onMachines = vi.fn();
    render(<CodingAgentMachinesCard onMachines={onMachines} />);
    const ssh = await row("build-1");
    expect(ssh).toHaveAttribute("data-kind", "ssh");
    expect(ssh).toHaveTextContent(t("codingAgent.machines.kindSsh"));
    expect(within(ssh).getByTestId("coding-agent-machine-where")).toHaveTextContent("dev@203.0.113.20:22");
    expect(within(ssh).getByTestId("coding-agent-machine-fingerprint")).toHaveTextContent(FINGERPRINT);
    expect(within(ssh).getByTestId("coding-agent-machine-last-test")).toHaveAttribute("data-ok", "true");
    expect(within(ssh).getByTestId("coding-agent-machine-busy")).toHaveTextContent(t("codingAgent.machines.busy"));
    const ec2 = await row("cloud-1");
    expect(ec2).toHaveTextContent(t("codingAgent.machines.kindEc2"));
    expect(within(ec2).getByTestId("coding-agent-machine-where")).toHaveTextContent("eu-central-1 · t3.large, t3.xlarge");
    expect(within(ec2).getByTestId("coding-agent-machine-last-test")).toHaveTextContent(t("codingAgent.machines.neverTested"));
    expect(within(ec2).queryByTestId("coding-agent-machine-busy")).toBeNull();
    expect(within(ec2).queryByTestId("coding-agent-machine-fingerprint")).toBeNull();
    expect(screen.getByTestId("coding-agent-machines-count")).toHaveTextContent(t("codingAgent.machines.count", { n: 2, max: 10 }));
    await waitFor(() => expect(onMachines).toHaveBeenLastCalledWith(["build-1", "cloud-1"]));
  });

  it("offers Try again after a first read that failed, keeps the card locked until a read works, and unlocks it then", async () => {
    listStatus = 500;
    render(<CodingAgentMachinesCard />);
    expect(await screen.findByTestId("coding-agent-machines-error")).toHaveTextContent(t("codingAgent.machines.loadFailed"));
    // Never an empty list, and nothing to add to it, while the list is not known.
    expect(screen.queryByTestId("coding-agent-machines-empty")).toBeNull();
    expect(screen.getByTestId("coding-agent-machines-add-ssh")).toBeDisabled();
    // Still failing: still locked, still offered.
    fireEvent.click(screen.getByTestId("coding-agent-machines-retry"));
    await waitFor(() => expect(calls.filter((c) => c.url === "/setup-api/coding-agent/machines" && c.method === "GET")).toHaveLength(2));
    expect(await screen.findByTestId("coding-agent-machines-retry")).toBeInTheDocument();
    expect(screen.getByTestId("coding-agent-machines-add-ssh")).toBeDisabled();
    listStatus = 200;
    fireEvent.click(screen.getByTestId("coding-agent-machines-retry"));
    expect(await row("build-1")).toBeInTheDocument();
    expect(screen.getByTestId("coding-agent-machines-add-ssh")).toBeEnabled();
    expect(screen.queryByTestId("coding-agent-machines-retry")).toBeNull();
    expect(screen.queryByTestId("coding-agent-machines-error")).toBeNull();
  });

  it("says when there are none, and draws nothing at all where the route is not this session's (403) or not there (404)", async () => {
    machines = [];
    const view = render(<CodingAgentMachinesCard />);
    expect(await screen.findByTestId("coding-agent-machines-empty")).toHaveTextContent(t("codingAgent.machines.empty"));
    view.unmount();
    for (const status of [403, 404]) {
      listStatus = status;
      const { container, unmount } = render(<CodingAgentMachinesCard />);
      await waitFor(() => expect(calls.filter((c) => c.url === "/setup-api/coding-agent/machines").length).toBeGreaterThan(0));
      await waitFor(() => expect(container).toBeEmptyDOMElement());
      unmount();
    }
  });

  it("adds an SSH host in two steps: the fingerprint is shown before anything is saved, Confirm saves it pinned, and the key is cleared and never drawn", async () => {
    machines = [];
    render(<CodingAgentMachinesCard />);
    fireEvent.click(await screen.findByTestId("coding-agent-machines-add-ssh"));
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-name"), { target: { value: "Build-2" } });
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-host"), { target: { value: "203.0.113.20" } });
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-user"), { target: { value: "dev" } });
    fireEvent.change(screen.getByTestId("coding-agent-machine-key"), { target: { value: PRIVATE_KEY } });

    // Step one reads the key the host presents and saves nothing.
    fireEvent.click(screen.getByTestId("coding-agent-machine-probe"));
    const shown = await screen.findByTestId("coding-agent-machine-probe-fingerprint");
    expect(shown).toHaveTextContent(FINGERPRINT);
    expect(screen.getByTestId("coding-agent-machine-probe-result")).toHaveTextContent(t("codingAgent.machines.probeShown", { host: "203.0.113.20", port: 22, type: "ssh-ed25519" }));
    expect(calls.find((c) => c.url === "/setup-api/coding-agent/machines/probe")?.body).toEqual({ host: "203.0.113.20" });
    expect(saves()).toEqual([]);

    // Step two saves, pinned to the key that was shown.
    fireEvent.click(screen.getByTestId("coding-agent-machine-confirm"));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toEqual({ kind: "ssh", name: "build-2", host: "203.0.113.20", port: 22, user: "dev", privateKey: PRIVATE_KEY, hostKey: HOST_KEY });
    expect(await screen.findByTestId("coding-agent-machines-notice")).toHaveTextContent(t("codingAgent.machines.saved", { name: "build-2" }));
    expect(await row("build-2")).toBeInTheDocument();
    // The form is gone with the key in it; opened again, the field is empty, and the key is nowhere on the page.
    expect(screen.queryByTestId("coding-agent-machine-key")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-agent-machines-add-ssh"));
    expect((screen.getByTestId("coding-agent-machine-key") as HTMLTextAreaElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain("placeholder-not-a-real-key");
  });

  it("drops a read key when the host changes, so Confirm is never offered for another host", async () => {
    render(<CodingAgentMachinesCard />);
    fireEvent.click(await screen.findByTestId("coding-agent-machines-add-ssh"));
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-name"), { target: { value: "build-2" } });
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-host"), { target: { value: "203.0.113.20" } });
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-user"), { target: { value: "dev" } });
    fireEvent.change(screen.getByTestId("coding-agent-machine-key"), { target: { value: PRIVATE_KEY } });
    fireEvent.click(screen.getByTestId("coding-agent-machine-probe"));
    await screen.findByTestId("coding-agent-machine-confirm");
    fireEvent.change(screen.getByTestId("coding-agent-machine-ssh-host"), { target: { value: "203.0.113.21" } });
    expect(screen.queryByTestId("coding-agent-machine-confirm")).toBeNull();
    expect(screen.getByTestId("coding-agent-machine-probe")).toBeInTheDocument();
  });

  it("adds an EC2 machine and clears the AWS keys after the save", async () => {
    render(<CodingAgentMachinesCard />);
    fireEvent.click(await screen.findByTestId("coding-agent-machines-add-ec2"));
    const set = (key: string, value: string) => fireEvent.change(screen.getByTestId(`coding-agent-machine-ec2-${key}`), { target: { value } });
    set("name", "cloud-2");
    set("region", "eu-central-1");
    set("types", "t3.large, t3.xlarge");
    set("image", "ami-0123456789abcdef0");
    // The image's own login user: `ubuntu` unless the owner says otherwise.
    expect((screen.getByTestId("coding-agent-machine-ec2-user") as HTMLInputElement).value).toBe("ubuntu");
    set("user", "ec2-user");
    set("key-id", AWS_KEY_ID);
    set("secret", AWS_SECRET);
    expect((screen.getByTestId("coding-agent-machine-ec2-secret") as HTMLInputElement).type).toBe("password");
    fireEvent.click(screen.getByTestId("coding-agent-machine-ec2-save"));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toEqual({
      kind: "ec2",
      name: "cloud-2",
      region: "eu-central-1",
      instanceTypes: ["t3.large", "t3.xlarge"],
      ami: "ami-0123456789abcdef0",
      user: "ec2-user",
      idleMinutes: 20,
      ttlHours: 8,
      accessKeyId: AWS_KEY_ID,
      secretAccessKey: AWS_SECRET,
    });
    expect(await row("cloud-2")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("coding-agent-machines-add-ec2"));
    expect((screen.getByTestId("coding-agent-machine-ec2-secret") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("coding-agent-machine-ec2-key-id") as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain(AWS_SECRET);
  });

  it("tests a machine and says what was found, in the owner's words", async () => {
    render(<CodingAgentMachinesCard />);
    fireEvent.click(within(await row("build-1")).getByTestId("coding-agent-machine-test"));
    await waitFor(() => expect(calls).toContainEqual({ url: "/setup-api/coding-agent/machines/test", method: "POST", body: { id: "m-build001" } }));
    const ok = await within(await row("build-1")).findByTestId("coding-agent-machine-test-result");
    expect(ok).toHaveAttribute("data-ok", "true");
    expect(ok).toHaveTextContent(t("codingAgent.machines.testReady"));
    expect(ok).toHaveTextContent(t("codingAgent.machines.testDisk", { gb: "10.0" }));
    expect(ok).toHaveTextContent(t("codingAgent.machines.testInstalled"));

    fireEvent.click(within(await row("cloud-1")).getByTestId("coding-agent-machine-test"));
    const failed = await within(await row("cloud-1")).findByTestId("coding-agent-machine-test-result");
    expect(failed).toHaveAttribute("data-ok", "false");
    // An EC2 test is AWS's dry run, not an SSH session: worded as such.
    expect(failed).toHaveTextContent(t("codingAgent.machines.failure.ec2Launch"));
    expect(failed).not.toHaveTextContent(t("codingAgent.machines.failure.failed"));
    // The row's last test follows the answer.
    const last = within(await row("cloud-1")).getByTestId("coding-agent-machine-last-test");
    expect(last).toHaveAttribute("data-ok", "false");
    expect(last).toHaveTextContent(t("codingAgent.machines.failure.ec2Launch"));
  });

  it("words a passed EC2 test as its AWS check, and an EC2 machine's refused keys as AWS's", async () => {
    const pass = { at: NOW, ok: true, reachable: true, diskFreeMb: null, git: null, node: null, claude: null, installedClaude: false, failure: null };
    machines = [{ ...EC2, lastTest: { ...pass, ok: false, failure: "auth" } }];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = input.toString();
      if (url === "/setup-api/coding-agent/machines/test") return json({ test: pass, message: "English", machine: { ...EC2, lastTest: pass } });
      if (url === "/setup-api/coding-agent/machines/budget") return json({ budget, prices: PRICES });
      return json({ machines, budget });
    }));
    render(<CodingAgentMachinesCard />);
    const cloud = await row("cloud-1");
    expect(within(cloud).getByTestId("coding-agent-machine-last-test")).toHaveTextContent(t("codingAgent.machines.failure.ec2Auth"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-test"));
    const ok = await within(await row("cloud-1")).findByTestId("coding-agent-machine-test-result");
    expect(ok).toHaveTextContent(t("codingAgent.machines.testReadyEc2"));
    expect(ok).not.toHaveTextContent(t("codingAgent.machines.testReady"));
  });

  it("removes a machine only after the confirm, and says why a busy one stays", async () => {
    render(<CodingAgentMachinesCard />);
    const cloud = await row("cloud-1");
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    expect(within(cloud).getByTestId("coding-agent-machine-remove-ask")).toHaveTextContent(t("codingAgent.machines.removeAsk", { name: "cloud-1" }));
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-cancel"));
    expect(within(cloud).queryByTestId("coding-agent-machine-remove-ask")).toBeNull();

    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-confirm"));
    await waitFor(() => expect(calls).toContainEqual({ url: "/setup-api/coding-agent/machines?id=m-cloud001", method: "DELETE", body: undefined }));
    await waitFor(() => expect(screen.getAllByTestId("coding-agent-machine-row").map((r) => r.getAttribute("data-name"))).toEqual(["build-1"]));
    expect(screen.getByTestId("coding-agent-machines-notice")).toHaveTextContent(t("codingAgent.machines.removed", { name: "cloud-1" }));

    // build-1 is busy: the box refuses, and the card says why in the owner's words.
    const build = await row("build-1");
    fireEvent.click(within(build).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(build).getByTestId("coding-agent-machine-remove-confirm"));
    expect(await screen.findByTestId("coding-agent-machines-error")).toHaveTextContent(t("codingAgent.machines.error.busy"));
    expect(screen.getAllByTestId("coding-agent-machine-row")).toHaveLength(1);
  });

  it("asks once more before it discards work a machine keeps, and a cancel in between starts over", async () => {
    keptWork = "one";
    render(<CodingAgentMachinesCard />);
    const cloud = await row("cloud-1");
    const deletes = () => calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    const PLAIN = "/setup-api/coding-agent/machines?id=m-cloud001";
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-confirm"));
    expect(await within(cloud).findByTestId("coding-agent-machine-remove-kept")).toHaveTextContent("keeps work that was not brought back");
    expect(screen.getAllByTestId("coding-agent-machine-row")).toHaveLength(2);
    // Cancelled: the next removal is a plain one again.
    fireEvent.click(await within(cloud).findByTestId("coding-agent-machine-remove-cancel"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-confirm"));
    await waitFor(() => expect(deletes()).toEqual([PLAIN, PLAIN]));
    // Confirmed a second time: discarded.
    const again = await within(cloud).findByTestId("coding-agent-machine-remove-confirm");
    await waitFor(() => expect(again).toBeEnabled());
    // A test in between clears the card's messages, never the warning the armed discard goes with.
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-test"));
    await within(cloud).findByTestId("coding-agent-machine-test-result");
    expect(within(cloud).getByTestId("coding-agent-machine-remove-kept")).toHaveTextContent("keeps work that was not brought back");
    await waitFor(() => expect(again).toBeEnabled());
    // More work kept meanwhile: the confirm was not about that, so the box asks again and says what it keeps now.
    keptWork = "two";
    fireEvent.click(again);
    await waitFor(() => expect(within(cloud).getByTestId("coding-agent-machine-remove-kept")).toHaveTextContent("(two)"));
    expect(screen.getAllByTestId("coding-agent-machine-row")).toHaveLength(2);
    const last = within(cloud).getByTestId("coding-agent-machine-remove-confirm");
    await waitFor(() => expect(last).toBeEnabled());
    fireEvent.click(last);
    await waitFor(() => expect(deletes()).toEqual([PLAIN, PLAIN, `${PLAIN}&discardKept=one`, `${PLAIN}&discardKept=two`]));
    await waitFor(() => expect(screen.getAllByTestId("coding-agent-machine-row").map((r) => r.getAttribute("data-name"))).toEqual(["build-1"]));
  });

  it("never puts a removed machine back from a list read that began before the removal and answers after it", async () => {
    render(<CodingAgentMachinesCard />);
    const build = await row("build-1");
    const names = () => screen.getAllByTestId("coding-agent-machine-row").map((r) => r.getAttribute("data-name"));
    // The read after this removal is held back, still listing cloud-1.
    let answer!: () => void;
    listGate = new Promise((resolve) => { answer = resolve; });
    machines = [{ ...SSH, busy: false }, EC2];
    fireEvent.click(within(build).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(build).getByTestId("coding-agent-machine-remove-confirm"));
    await waitFor(() => expect(calls.filter((c) => c.url === "/setup-api/coding-agent/machines" && c.method === "GET")).toHaveLength(2));
    listGate = null;
    const cloud = await row("cloud-1");
    machines = [EC2, { ...EC2, id: "m-cloud002", name: "cloud-2" }];
    await waitFor(() => expect(within(cloud).getByTestId("coding-agent-machine-remove")).toBeEnabled());
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-confirm"));
    await waitFor(() => expect(names()).toEqual(["cloud-2"]));
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(names()).toEqual(["cloud-2"]);
  });

  it("says an EC2 machine removed with instances nobody could end as a warning, never as a plain removal", async () => {
    removeWarning = '"cloud-1" was removed, but AWS refused its keys, so this ClawBox could not end its EC2 instances. Any still running or stopped keep costing money: end the instances tagged clawbox-machine=m-cloud001 in the AWS console.';
    render(<CodingAgentMachinesCard />);
    const cloud = await row("cloud-1");
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-confirm"));
    await waitFor(() => expect(screen.getAllByTestId("coding-agent-machine-row").map((r) => r.getAttribute("data-name"))).toEqual(["build-1"]));
    expect(screen.getByTestId("coding-agent-machines-error")).toHaveTextContent(removeWarning);
    expect(screen.queryByTestId("coding-agent-machines-notice")).toBeNull();
  });

  it("keeps the removal warning when the list read after it fails, and says the list could not be read too", async () => {
    removeWarning = '"cloud-1" was removed, but AWS refused its keys, so this ClawBox could not end its EC2 instances. Any still running or stopped keep costing money: end the instances tagged clawbox-machine=m-cloud001 in the AWS console.';
    render(<CodingAgentMachinesCard />);
    const cloud = await row("cloud-1");
    listStatus = 500;
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove"));
    fireEvent.click(within(cloud).getByTestId("coding-agent-machine-remove-confirm"));
    await waitFor(() => expect(calls.filter((c) => c.url === "/setup-api/coding-agent/machines" && c.method === "GET")).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("coding-agent-machines-error")).toHaveTextContent(t("codingAgent.machines.loadFailed")));
    expect(screen.getByTestId("coding-agent-machines-error")).toHaveTextContent(removeWarning);
  });
});

describe("the monthly cloud budget", () => {
  it("shows spent, left and forecast against the cap, says SSH hosts cost nothing, and saves a new cap", async () => {
    render(<CodingAgentMachinesCard />);
    const box = await screen.findByTestId("coding-agent-machines-budget");
    expect(box).toHaveAttribute("data-level", "ok");
    expect(within(box).getByTestId("coding-agent-machines-budget-spent")).toHaveTextContent(t("codingAgent.machines.budget.spent", { eur: "€12.30" }));
    expect(within(box).getByTestId("coding-agent-machines-budget-left")).toHaveTextContent(t("codingAgent.machines.budget.left", { eur: "€187.70" }));
    expect(within(box).getByTestId("coding-agent-machines-budget-forecast")).toHaveTextContent(t("codingAgent.machines.budget.forecast", { eur: "€40.00" }));
    expect(within(box).getByTestId("coding-agent-machines-budget-ssh-free")).toHaveTextContent(t("codingAgent.machines.budget.sshFree"));
    expect(within(box).queryByTestId("coding-agent-machines-budget-warn")).toBeNull();
    expect(within(box).queryByTestId("coding-agent-machines-budget-capped")).toBeNull();
    // The price table, from the box.
    expect((await within(box).findAllByTestId("coding-agent-machines-price-row"))).toHaveLength(2);

    const cap = within(box).getByTestId("coding-agent-machines-budget-cap") as HTMLInputElement;
    expect(cap.value).toBe("200");
    fireEvent.change(cap, { target: { value: "300" } });
    fireEvent.click(within(box).getByTestId("coding-agent-machines-budget-cap-save"));
    await waitFor(() => expect(calls).toContainEqual({ url: "/setup-api/coding-agent/machines/budget", method: "POST", body: { capEur: 300 } }));
    await waitFor(() => expect(within(box).getByTestId("coding-agent-machines-budget-left")).toHaveTextContent("€287.70"));
  });

  it("reads the figures again every minute while it stays open, never the cap the owner is editing", async () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    render(<CodingAgentMachinesCard />);
    const box = await screen.findByTestId("coding-agent-machines-budget");
    fireEvent.change(within(box).getByTestId("coding-agent-machines-budget-cap"), { target: { value: "300" } });
    // An EC2 instance ran meanwhile.
    budget = { ...budget, spentEur: 20.5, leftEur: 179.5, forecastEur: 61.5 };
    await waitFor(() => expect(timers.mock.calls.some((c) => c[1] === 60_000)).toBe(true));
    (timers.mock.calls.find((c) => c[1] === 60_000)![0] as () => void)();
    await waitFor(() => expect(within(box).getByTestId("coding-agent-machines-budget-spent")).toHaveTextContent("€20.50"));
    expect(within(box).getByTestId("coding-agent-machines-budget-forecast")).toHaveTextContent("€61.50");
    expect((within(box).getByTestId("coding-agent-machines-budget-cap") as HTMLInputElement).value).toBe("300");
  });

  it("drops a minute's read that began before a cap save answered: the saved figures stand", async () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    const answer = vi.mocked(fetch).getMockImplementation()!;
    render(<CodingAgentMachinesCard />);
    const box = await screen.findByTestId("coding-agent-machines-budget");
    // The minute's read takes the EUR 200 figures, and its answer is held back.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = await answer("/setup-api/coding-agent/machines/budget", undefined);
    vi.mocked(fetch).mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      if (input.toString() === "/setup-api/coding-agent/machines/budget" && (init?.method ?? "GET") === "GET") {
        await held;
        return stale;
      }
      return answer(input, init);
    });
    await waitFor(() => expect(timers.mock.calls.some((c) => c[1] === 60_000)).toBe(true));
    (timers.mock.calls.find((c) => c[1] === 60_000)![0] as () => void)();
    // The owner saves EUR 300 while that read is out.
    fireEvent.change(within(box).getByTestId("coding-agent-machines-budget-cap"), { target: { value: "300" } });
    fireEvent.click(within(box).getByTestId("coding-agent-machines-budget-cap-save"));
    await waitFor(() => expect(within(box).getByTestId("coding-agent-machines-budget-left")).toHaveTextContent("€287.70"));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(within(box).getByTestId("coding-agent-machines-budget-left")).toHaveTextContent("€287.70");
    expect((within(box).getByTestId("coding-agent-machines-budget-cap") as HTMLInputElement).value).toBe("300");
  });

  it("takes the price table from a later read when the first could not get it, and keeps the cap the owner is editing", async () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    const answer = vi.mocked(fetch).getMockImplementation()!;
    let budgetDown = true;
    vi.mocked(fetch).mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      if (budgetDown && input.toString() === "/setup-api/coding-agent/machines/budget") return json({ error: "down" }, 500);
      return answer(input, init);
    });
    render(<CodingAgentMachinesCard />);
    const box = await screen.findByTestId("coding-agent-machines-budget");
    await waitFor(() => expect(screen.getByTestId("coding-agent-machines-prices-save")).toBeDisabled());
    fireEvent.change(within(box).getByTestId("coding-agent-machines-budget-cap"), { target: { value: "300" } });
    budgetDown = false;
    await waitFor(() => expect(timers.mock.calls.some((c) => c[1] === 60_000)).toBe(true));
    (timers.mock.calls.find((c) => c[1] === 60_000)![0] as () => void)();
    await waitFor(() => expect(screen.getByTestId("coding-agent-machines-prices-save")).toBeEnabled());
    expect((screen.getAllByTestId("coding-agent-machines-price-value") as HTMLInputElement[]).map((i) => i.value)).toEqual(["0.09", "0.18"]);
    expect((within(box).getByTestId("coding-agent-machines-budget-cap") as HTMLInputElement).value).toBe("300");
  });

  it("keeps an unsaved price edit when the cap is saved, and an unsaved cap when the prices are", async () => {
    render(<CodingAgentMachinesCard />);
    const box = await screen.findByTestId("coding-agent-machines-budget");
    const values = await screen.findAllByTestId("coding-agent-machines-price-value");
    fireEvent.change(values[0], { target: { value: "0.5" } });
    fireEvent.change(within(box).getByTestId("coding-agent-machines-budget-cap"), { target: { value: "300" } });
    fireEvent.click(within(box).getByTestId("coding-agent-machines-budget-cap-save"));
    await waitFor(() => expect(within(box).getByTestId("coding-agent-machines-budget-left")).toHaveTextContent("€287.70"));
    expect((screen.getAllByTestId("coding-agent-machines-price-value")[0] as HTMLInputElement).value).toBe("0.5");
    fireEvent.change(within(box).getByTestId("coding-agent-machines-budget-cap"), { target: { value: "400" } });
    fireEvent.click(screen.getByTestId("coding-agent-machines-prices-save"));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/budget"))).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("coding-agent-machines-prices-save")).toBeEnabled());
    expect((within(box).getByTestId("coding-agent-machines-budget-cap") as HTMLInputElement).value).toBe("400");
  });

  it("warns at 80% and says nothing new starts once it is capped", async () => {
    budget = { month: "2026-12", capEur: 200, spentEur: 170, leftEur: 30, forecastEur: 260, level: "warn" };
    const view = render(<CodingAgentMachinesCard />);
    const warn = await screen.findByTestId("coding-agent-machines-budget-warn");
    expect(warn).toHaveTextContent(t("codingAgent.machines.budget.warn"));
    expect(screen.getByTestId("coding-agent-machines-budget")).toHaveAttribute("data-level", "warn");
    expect(screen.queryByTestId("coding-agent-machines-budget-capped")).toBeNull();
    view.unmount();

    budget = { month: "2026-12", capEur: 200, spentEur: 200, leftEur: 0, forecastEur: 310, level: "capped" };
    render(<CodingAgentMachinesCard />);
    expect(await screen.findByTestId("coding-agent-machines-budget-capped")).toHaveTextContent(t("codingAgent.machines.budget.capped"));
    expect(screen.getByTestId("coding-agent-machines-budget")).toHaveAttribute("data-level", "capped");
    expect(screen.getByTestId("coding-agent-machines-budget-left")).toHaveTextContent("€0.00");
    expect(screen.queryByTestId("coding-agent-machines-budget-warn")).toBeNull();
  });

  it("saves the edited price table whole", async () => {
    render(<CodingAgentMachinesCard />);
    const values = await screen.findAllByTestId("coding-agent-machines-price-value");
    fireEvent.change(values[0], { target: { value: "0.1" } });
    fireEvent.click(screen.getAllByTestId("coding-agent-machines-price-remove")[1]);
    fireEvent.click(screen.getByTestId("coding-agent-machines-price-add"));
    const types = screen.getAllByTestId("coding-agent-machines-price-type");
    fireEvent.change(types[1], { target: { value: "m7i.large" } });
    fireEvent.change(screen.getAllByTestId("coding-agent-machines-price-value")[1], { target: { value: "0.11" } });
    fireEvent.click(screen.getByTestId("coding-agent-machines-prices-save"));
    await waitFor(() => expect(calls).toContainEqual({
      url: "/setup-api/coding-agent/machines/budget",
      method: "POST",
      body: { prices: { instanceHourEur: { "t3.large": 0.1, "m7i.large": 0.11 }, ebsGbMonthEur: 0.09 } },
    }));
  });
});
