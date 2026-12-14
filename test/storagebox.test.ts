import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiBase } from "../src/client.js";
import { checkPassword, randomPassword } from "../src/commands/storagebox.js";
import { done, mockApi, page, run, running, useTestEnv } from "./helpers.js";

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    getPassword(): string | null {
      return null;
    }
    setPassword(): void {}
    deletePassword(): boolean {
      return false;
    }
  },
}));

const PRICES = [{ location: "fsn1", price_hourly: { net: "0.0048", gross: "0.0057" }, price_monthly: { net: "3.20", gross: "3.81" }, setup_fee: { net: "0.00", gross: "0.00" } }];
const BX11 = { id: 1333, name: "bx11", size: 1099511627776, snapshot_limit: 10, automatic_snapshot_limit: 10, subaccounts_limit: 100, prices: PRICES, deprecation: null };
const BX21 = { ...BX11, id: 1334, name: "bx21", size: 5497558138880, prices: PRICES.map((p) => ({ ...p, price_monthly: { net: "10.90", gross: "12.97" } })) };

function box(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 77,
    name: "backup",
    storage_box_type: BX11,
    location: { id: 1, name: "fsn1" },
    access_settings: { reachable_externally: false, samba_enabled: false, ssh_enabled: true, webdav_enabled: false, zfs_enabled: false },
    snapshot_plan: null,
    protection: { delete: false },
    labels: {},
    status: "active",
    username: "u100001",
    server: "u100001.your-storagebox.de",
    system: "FSN1-BX1",
    stats: { size: 2147483648, size_data: 2147483648, size_snapshots: 0 },
    created: new Date(Date.now() - 3_600_000).toISOString(),
    ...extra,
  };
}

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample backup@host";

beforeEach(() => useTestEnv());
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env["HETZNER_AXI_HETZNER_API_BASE"];
});

describe("routing", () => {
  it("sends Storage Box paths to api.hetzner.com and everything else to the Cloud API, with the same token", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { path: "/volumes", json: page("volumes", []) },
    ]);
    const list = await run("storage-box", "list");
    expect(decode(list.stdout)).toEqual({ storage_boxes: [{ name: "backup", type: "bx11", location: "fsn1", status: "active" }] });
    await run("volume", "list");
    expect(calls.map((c) => `${c.url.origin} ${c.path}`)).toEqual(["https://api.hetzner.com /storage_boxes", "https://api.hetzner.cloud /volumes"]);
    expect(calls.every((c) => c.headers["Authorization"] === "Bearer test-token")).toBe(true);
  });

  it("refuses a plain-HTTP override of the Hetzner API base", () => {
    process.env["HETZNER_AXI_HETZNER_API_BASE"] = "http://example.com/v1";
    expect(() => apiBase("/storage_boxes")).toThrow(/must use https/);
    expect(apiBase("/servers")).toBe("https://api.hetzner.cloud/v1");
  });
});

describe("storage-box create", () => {
  const dir = mkdtempSync(join(tmpdir(), "hetzner-axi-sb-"));
  const pub = join(dir, "backup.pub");
  writeFileSync(pub, `${KEY}\n`);

  it("previews price and settings without a request that changes anything", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", []) },
      { path: "/storage_box_types", json: page("storage_box_types", [BX11, BX21]) },
    ]);
    const { stdout, exitCode } = await run("storage-box", "create", "--name", "backup", "--type", "bx11", "--location", "fsn1", "--random-password", "--ssh", "on", "--ssh-key", pub);
    expect(exitCode).toBe(0);
    expect(decode(stdout)).toMatchObject({ preview: { name: "backup", type: "bx11", size_gb: 1024, location: "fsn1", access: "ssh", ssh_keys: pub, eur_month: 3.81, setup_fee_eur: 0, result: "NOT executed - add --confirm" } });
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("creates with a random password that is never printed and waits on the Storage Box action", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", []) },
      { path: "/storage_box_types", json: page("storage_box_types", [BX11]) },
      { method: "POST", path: "/storage_boxes", json: { storage_box: box({ status: "initializing" }), action: running(9, "create") } },
      { path: "/storage_boxes/actions/9", json: { action: done(9, "create") } },
    ]);
    const { stdout } = await run("storage-box", "create", "--name", "backup", "--type", "bx11", "--location", "fsn1", "--random-password", "--ssh", "on", "--external", "off", "--ssh-key", pub, "--confirm");
    const post = calls.find((c) => c.method === "POST")!;
    const body = post.body as { password: string; ssh_keys: string[]; access_settings: Record<string, boolean>; storage_box_type: string };
    expect(() => checkPassword(body.password)).not.toThrow();
    expect(body.ssh_keys).toEqual([KEY.split(" ").slice(0, 2).join(" ")]);
    expect(body.access_settings).toEqual({ ssh_enabled: true, reachable_externally: false });
    expect(body.storage_box_type).toBe("bx11");
    expect(stdout).not.toContain(body.password);
    expect(decode(stdout)).toMatchObject({ storage_box: "backup", result: "created (done)", id: 77 });
    expect(calls.some((c) => c.url.origin === "https://api.hetzner.com" && c.path === "/storage_boxes/actions/9")).toBe(true);
  });

  it("is a no-op when a box with that name exists", async () => {
    const { calls } = mockApi([{ path: "/storage_boxes", json: page("storage_boxes", [box()]) }]);
    const { stdout } = await run("storage-box", "create", "--name", "backup", "--type", "bx11", "--location", "fsn1", "--random-password", "--confirm");
    expect(decode(stdout)).toMatchObject({ result: "already exists (no-op)" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("rejects bad input before any request", async () => {
    const { calls } = mockApi([]);
    expect((await run("storage-box", "create", "--name", "b", "--type", "bx11", "--location", "fsn1")).exitCode).toBe(2);
    expect((await run("storage-box", "create", "--name", "b", "--type", "bx11", "--location", "fsn1", "--random-password", "--ssh-key", pub)).exitCode).toBe(2);
    expect((await run("storage-box", "create", "--name", "b", "--type", "bx11", "--location", "fsn1", "--random-password", "--ssh", "maybe")).exitCode).toBe(2);
    expect(calls).toEqual([]);
  });
});

describe("storage-box changes", () => {
  it("delete refuses a protected box and previews an unprotected one", async () => {
    mockApi([{ path: "/storage_boxes", json: page("storage_boxes", [box({ protection: { delete: true } })]) }]);
    expect((await run("storage-box", "delete", "backup", "--confirm")).stdout).toContain("PROTECTED");
    const { calls } = mockApi([{ path: "/storage_boxes", json: page("storage_boxes", [box()]) }]);
    expect(decode((await run("storage-box", "delete", "backup")).stdout)).toMatchObject({ preview: { storage_box: "backup", result: "NOT executed - add --confirm" } });
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("access turns a protocol on directly, previews turning one off, and skips what is already set", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { method: "POST", path: "/storage_boxes/77/actions/update_access_settings", json: { action: done(3) } },
    ]);
    expect(decode((await run("storage-box", "access", "backup", "--ssh", "on")).stdout)).toMatchObject({ result: "already set (no-op)" });
    expect(decode((await run("storage-box", "access", "backup", "--zfs", "on")).stdout)).toMatchObject({ access: "ssh; zfs", result: "update done" });
    expect(decode((await run("storage-box", "access", "backup", "--ssh", "off")).stdout)).toHaveProperty("preview");
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ zfs_enabled: true }]);
  });

  it("change-type previews the price change and refuses a type too small for the data", async () => {
    mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box({ storage_box_type: BX21 })]) },
      { path: "/storage_box_types", json: page("storage_box_types", [BX11, BX21]) },
    ]);
    expect(decode((await run("storage-box", "change-type", "backup", "--type", "bx11")).stdout)).toMatchObject({ preview: { type: "bx21 -> bx11", eur_month: "12.97 -> 3.81" } });
    mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box({ storage_box_type: BX21, stats: { size: 2 * 1099511627776, size_data: 0, size_snapshots: 0 } })]) },
      { path: "/storage_box_types", json: page("storage_box_types", [BX11, BX21]) },
    ]);
    expect((await run("storage-box", "change-type", "backup", "--type", "bx11", "--confirm")).exitCode).toBe(2);
  });

  it("snapshot-plan sends hour and minute, and the same plan again is a no-op", async () => {
    const plan = { max_snapshots: 7, hour: 3, minute: 30, day_of_week: null, day_of_month: null };
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { method: "POST", path: "/storage_boxes/77/actions/enable_snapshot_plan", json: { action: done(4) } },
    ]);
    expect(decode((await run("storage-box", "snapshot-plan", "backup", "--max", "7", "--hour", "3", "--minute", "30")).stdout)).toMatchObject({ result: "snapshot plan set done" });
    expect(calls.find((c) => c.method === "POST")?.body).toEqual(plan);
    mockApi([{ path: "/storage_boxes", json: page("storage_boxes", [box({ snapshot_plan: plan })]) }]);
    expect(decode((await run("storage-box", "snapshot-plan", "backup", "--max", "7", "--hour", "3", "--minute", "30")).stdout)).toMatchObject({ result: "already this plan (no-op)" });
    expect((await run("storage-box", "snapshot-plan", "backup", "--max", "11", "--hour", "3", "--minute", "0")).exitCode).toBe(2);
  });

  it("subaccount create is a no-op for an existing home directory", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { path: "/storage_boxes/77/subaccounts", json: page("subaccounts", [{ id: 5, name: "app1", username: "u100001-sub1", home_directory: "app1", access_settings: { ssh_enabled: true } }]) },
    ]);
    expect(decode((await run("storage-box", "subaccount", "create", "backup", "--home", "app1", "--random-password", "--ssh", "on")).stdout)).toMatchObject({ result: "already exists (no-op)" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("view shows the connection hint and suggests a snapshot plan", async () => {
    mockApi([{ path: "/storage_boxes", json: page("storage_boxes", [box()]) }]);
    const { stdout } = await run("storage-box", "view", "backup");
    expect(decode(stdout)).toMatchObject({ storage_box: { name: "backup", size_gb: 1024, used_gb: 2, access: "ssh", snapshot_plan: "none" } });
    expect(stdout).toContain("sftp -P 23 u100001@u100001.your-storagebox.de");
  });
});

describe("destructive paths", () => {
  const snap = { id: 31, storage_box: 77, name: "2026-12-14T03-30-00", labels: {}, stats: { size: 1024, size_filesystem: 2048 }, is_automatic: true, created: new Date().toISOString() };

  it("rejects an invalid --wait before any request", async () => {
    for (const argv of [
      ["delete", "backup", "--confirm", "--wait", "0"],
      ["rollback", "backup", "31", "--confirm", "--wait", "0"],
      ["reset-password", "backup", "--random-password", "--confirm", "--wait", "x"],
      ["snapshot", "delete", "backup", "31", "--confirm", "--wait", "0"],
    ]) {
      const { calls } = mockApi([]);
      expect((await run("storage-box", ...argv)).exitCode, argv.join(" ")).toBe(2);
      expect(calls, argv.join(" ")).toEqual([]);
    }
  });

  it("delete with --confirm deletes and waits on the Storage Box action", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { method: "DELETE", path: "/storage_boxes/77", json: { action: running(12, "delete_storage_box") } },
      { path: "/storage_boxes/actions/12", json: { action: done(12) } },
    ]);
    expect(decode((await run("storage-box", "delete", "backup", "--confirm")).stdout)).toEqual({ storage_box: "backup", result: "delete done" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain("GET /storage_boxes/actions/12");
  });

  it("rollback previews, then sends the snapshot id", async () => {
    const routes = [
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { path: "/storage_boxes/77/snapshots", json: page("snapshots", [snap]) },
      { method: "POST", path: "/storage_boxes/77/actions/rollback_snapshot", json: { action: done(13) } },
    ];
    let { calls } = mockApi(routes);
    expect(decode((await run("storage-box", "rollback", "backup", snap.name)).stdout)).toMatchObject({ preview: { snapshot: snap.name } });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    ({ calls } = mockApi(routes));
    expect(decode((await run("storage-box", "rollback", "backup", snap.name, "--confirm")).stdout)).toMatchObject({ result: `rollback to ${snap.name} done` });
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ snapshot: "31" });
  });

  it("snapshot create and delete", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { path: "/storage_boxes/77/snapshots", json: page("snapshots", [snap]) },
      { method: "POST", path: "/storage_boxes/77/snapshots", json: { snapshot: { id: 32, storage_box: 77 }, action: done(14) } },
      { method: "DELETE", path: "/storage_boxes/77/snapshots/31", json: { action: done(15) } },
    ]);
    expect(decode((await run("storage-box", "snapshot", "create", "backup", "--label", "why=pre-migration")).stdout)).toMatchObject({ snapshot_id: 32, result: "snapshot done" });
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ labels: { why: "pre-migration" } });
    expect(decode((await run("storage-box", "snapshot", "delete", "backup", "31")).stdout)).toHaveProperty("preview");
    expect(decode((await run("storage-box", "snapshot", "delete", "backup", "31", "--confirm")).stdout)).toMatchObject({ result: "delete done" });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("reset-password previews, then sends a policy-conform password it never prints", async () => {
    const { calls } = mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { method: "POST", path: "/storage_boxes/77/actions/reset_password", json: { action: done(16) } },
    ]);
    expect(decode((await run("storage-box", "reset-password", "backup", "--random-password")).stdout)).toHaveProperty("preview");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    const { stdout } = await run("storage-box", "reset-password", "backup", "--random-password", "--confirm");
    const { password } = calls.find((c) => c.method === "POST")!.body as { password: string };
    expect(() => checkPassword(password)).not.toThrow();
    expect(stdout).not.toContain(password);
  });

  it("a failed action points at the Storage Box action endpoint", async () => {
    mockApi([
      { path: "/storage_boxes", json: page("storage_boxes", [box()]) },
      { method: "DELETE", path: "/storage_boxes/77", json: { action: { id: 17, command: "delete_storage_box", status: "error", error: { code: "failed", message: "box is busy" } } } },
    ]);
    const { stdout, exitCode } = await run("storage-box", "delete", "backup", "--confirm");
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("box is busy");
    expect(stdout).toContain("hetzner-axi api /storage_boxes/actions/17");
  });
});

describe("passwords", () => {
  it("random passwords always meet the Hetzner policy", () => {
    for (let i = 0; i < 200; i++) expect(() => checkPassword(randomPassword())).not.toThrow();
  });

  it("rejects short, unbalanced or out-of-set passwords", () => {
    expect(() => checkPassword("Short1!")).toThrow(/12-128/);
    expect(() => checkPassword("alllowercase123!")).toThrow(/upper case/);
    expect(() => checkPassword("Valid1Password|x")).toThrow(/does not allow/);
    expect(() => checkPassword("Valid1Password!x")).not.toThrow();
  });
});
