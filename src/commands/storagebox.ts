import { randomInt } from "node:crypto";
import { bool, enumFlag, expectPositionals, flag, flags, intFlag, parseArgs, parseFields, readFileFlag, requireFlag, type FlagSpec, type ParsedArgs } from "../args.js";
import { hcloud, listAll } from "../client.js";
import { axiError, usageError } from "../errors.js";
import { arr, block, extraFields, helpBlock, num, obj, out, relTime, rerunCommand, shellQuote, str, type Fields, type Obj } from "../render.js";
import { CONFIRM_FLAG, findOne, formatLabels, monthlyPrice, parseLabels, preview, settle, WAIT_FLAGS, waitSeconds } from "../resources.js";
import { keyMaterial } from "./catalog.js";

const ACTIONS = "/storage_boxes/actions";
const GIB = 1024 ** 3;

const LIST_FIELDS: Fields = {
  id: (b) => num(b["id"]),
  server: (b) => str(b["server"]) || "pending",
  username: (b) => str(b["username"]) || "pending",
  used_gb: (b) => gbOf(obj(b["stats"])["size"]),
  size_gb: (b) => gbOf(obj(b["storage_box_type"])["size"]),
};

export const STORAGE_BOX_HELP = `usage: hetzner-axi storage-box <subcommand> [args] [flags]
Storage Boxes live on api.hetzner.com; the active context's token works for both APIs.
subcommands[14]:
  list, types, view <box>, create, delete <box>, change-type <box>, access <box>, protect <box>, reset-password <box>, snapshot-plan <box>, folders <box>, snapshot <list|create|delete> <box>, rollback <box> <snapshot>, subaccount <list|create|delete> <box>
flags{list}:
  --fields <${Object.keys(LIST_FIELDS).join(",")}>
flags{types}:
  --location <name> (price there; default the cheapest)
flags{create}:
  --name, --type <bx11...>, --location <fsn1|hel1|...> (all required), --password-stdin | --random-password (one required), --ssh-key <name|id|path.pub> (repeatable), --ssh, --samba, --webdav, --external, --zfs <on|off>, --label <k=v> (repeatable), --confirm, --no-wait, --wait <seconds>
flags{delete,rollback,snapshot delete,subaccount delete}:
  --confirm, --no-wait, --wait <seconds>
flags{change-type}:
  --type <name> (required), --confirm, --no-wait, --wait <seconds>
flags{access}:
  --ssh, --samba, --webdav, --external, --zfs <on|off> (at least one), --confirm (needed when turning any off), --no-wait, --wait <seconds>
flags{protect}:
  --delete <on|off>, --no-wait, --wait <seconds>
flags{reset-password}:
  --password-stdin | --random-password, --confirm, --no-wait, --wait <seconds>
flags{snapshot-plan}:
  --max <n>, --hour <0-23>, --minute <0-59> (all three required), --day-of-week <1-7>, --day-of-month <1-31>, or --off with --confirm, --no-wait, --wait <seconds>
flags{folders}:
  --path <dir> (default the root)
flags{snapshot create}:
  --label <k=v> (repeatable), --no-wait, --wait <seconds>
flags{subaccount create}:
  --home <dir> (required), --name, --password-stdin | --random-password, --ssh, --samba, --webdav, --external <on|off>, --readonly, --label <k=v> (repeatable), --no-wait, --wait <seconds>
notes:
  The password is never printed; --random-password sets one nobody knows (use SSH keys, or reset-password later). Passwords are 12-128 chars with upper and lower case, a digit and a special character.
  create, change-type, delete and rollback preview until --confirm. Mutations wait for the Hetzner action (default 180s); --no-wait returns early.
  SSH keys go in at create only; afterwards append them to .ssh/authorized_keys on the box.
examples[5]:
  hetzner-axi storage-box types --location fsn1
  hetzner-axi storage-box create --name backup --type bx11 --location fsn1 --random-password --ssh on --ssh-key ~/.ssh/backup.pub --confirm
  hetzner-axi storage-box view backup
  hetzner-axi storage-box snapshot-plan backup --max 7 --hour 3 --minute 30
  hetzner-axi storage-box subaccount create backup --home app1 --random-password --ssh on
`;

export async function storageBoxCommand(args: string[]): Promise<string> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "list":
      return boxList(rest);
    case "types":
      return boxTypes(rest);
    case "view":
      return boxView(rest);
    case "create":
      return boxCreate(rest);
    case "delete":
      return boxDelete(rest);
    case "change-type":
      return boxChangeType(rest);
    case "access":
      return boxAccess(rest);
    case "protect":
      return boxProtect(rest);
    case "reset-password":
      return boxResetPassword(rest);
    case "snapshot-plan":
      return boxSnapshotPlan(rest);
    case "folders":
      return boxFolders(rest);
    case "snapshot":
      return snapshotCommand(rest);
    case "rollback":
      return boxRollback(rest);
    case "subaccount":
      return subaccountCommand(rest);
    default:
      throw usageError(sub ? `unknown storage-box subcommand '${sub}'` : "missing storage-box subcommand", [
        "subcommands: list, types, view, create, delete, change-type, access, protect, reset-password, snapshot-plan, folders, snapshot, rollback, subaccount",
      ]);
  }
}

// --- helpers ---------------------------------------------------------------------

function gbOf(bytes: unknown): number | undefined {
  const n = num(bytes);
  return n === undefined ? undefined : Math.round((n / GIB) * 10) / 10;
}

function findBox(ref: string): Promise<Obj> {
  return findOne("storage_boxes", "storage_box", ref, "storage box");
}

function boxPath(box: Obj): string {
  return `/storage_boxes/${num(box["id"])}`;
}

function runningHint(result: { id: number; status: string }): string[] {
  return result.status === "running" ? [`Run \`hetzner-axi api ${ACTIONS}/${result.id}\` to follow it`] : [];
}

/** A Storage Box or Subaccount password: 12-128 chars from Hetzner's set, with upper, lower, digit and special. */
export function checkPassword(password: string): void {
  if (password.length < 12 || password.length > 128) throw usageError(`the password must be 12-128 characters, got ${password.length}`);
  if (!/^[a-zA-ZÄÖÜäöüß0-9^°!§$%/()=?+#\-.,;:~*@{}_&]+$/.test(password)) {
    throw usageError("the password has a character Hetzner does not allow", ["Allowed: letters, digits and ^ ° ! § $ % / ( ) = ? + # - . , ; : ~ * @ { } _ &"]);
  }
  if (!/[A-ZÄÖÜ]/.test(password) || !/[a-zäöüß]/.test(password) || !/\d/.test(password) || !/[^a-zA-ZÄÖÜäöüß0-9]/.test(password)) {
    throw usageError("the password needs an upper case letter, a lower case letter, a digit and a special character");
  }
}

const LOWER = "abcdefghijkmnpqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SPECIAL = "-_.+=#@%";

export function randomPassword(length = 32): string {
  const all = LOWER + UPPER + DIGITS + SPECIAL;
  const chars = [LOWER, UPPER, DIGITS, SPECIAL].map((set) => set[randomInt(set.length)]!);
  while (chars.length < length) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

const PASSWORD_FLAGS: FlagSpec[] = [{ name: "--password-stdin", boolean: true }, { name: "--random-password", boolean: true }];

/** Read before any request: a usage error must come before the network. */
function passwordFrom(parsed: ParsedArgs, usage: string): { password: string; source: string } {
  const stdin = bool(parsed, "--password-stdin");
  const random = bool(parsed, "--random-password");
  if (stdin === random) throw usageError("pass exactly one of --password-stdin or --random-password", [usage]);
  if (random) return { password: randomPassword(), source: "random (never shown; reset-password to set one)" };
  const password = readFileFlag("--password-stdin", "-").replace(/\r?\n$/, "");
  checkPassword(password);
  return { password, source: "from stdin" };
}

const ACCESS = { ssh: "ssh_enabled", samba: "samba_enabled", webdav: "webdav_enabled", external: "reachable_externally", zfs: "zfs_enabled" } as const;
type AccessFlag = keyof typeof ACCESS;
const ACCESS_FLAGS = (names: readonly AccessFlag[]): FlagSpec[] => names.map((n) => ({ name: `--${n}` }));

/** `--ssh on --samba off` -> `{ssh_enabled: true, samba_enabled: false}`; unset flags are left out. */
function accessFrom(parsed: ParsedArgs, names: readonly AccessFlag[]): Record<string, boolean> {
  const settings: Record<string, boolean> = {};
  for (const name of names) {
    if (flag(parsed, `--${name}`) === undefined) continue;
    settings[ACCESS[name]] = enumFlag(parsed, `--${name}`, ["on", "off"] as const, "off") === "on";
  }
  return settings;
}

function accessSummary(settings: unknown): string {
  const s = obj(settings);
  const on = (Object.entries(ACCESS) as Array<[AccessFlag, string]>).filter(([, key]) => s[key] === true).map(([name]) => name);
  return [on.length > 0 ? on.join("; ") : "nothing enabled", ...(s["readonly"] === true ? ["readonly"] : [])].join("; ");
}

async function sshKeys(refs: readonly string[]): Promise<Array<{ label: string; key: string }>> {
  const keys: Array<{ label: string; key: string }> = [];
  for (const ref of refs) {
    if (/[/~]|\.pub$/.test(ref)) {
      const key = readFileFlag("--ssh-key", ref).trim();
      if (!/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+|sk-\S+)\s+[A-Za-z0-9+/=]+/.test(key)) throw usageError(`${ref} is not an OpenSSH public key`, ["Pass the .pub file, never the private key"]);
      keys.push({ label: ref, key: keyMaterial(key) });
    }
  }
  for (const ref of refs.filter((r) => !/[/~]|\.pub$/.test(r))) {
    const stored = await findOne("ssh_keys", "ssh_key", ref, "ssh key");
    keys.push({ label: str(stored["name"]), key: keyMaterial(str(stored["public_key"])) });
  }
  return keys;
}

async function boxTypeByName(name: string): Promise<Obj> {
  const types = (await listAll("/storage_box_types", "storage_box_types")).items;
  const match = types.find((t) => str(t["name"]) === name.toLowerCase() || String(num(t["id"])) === name);
  if (!match) throw usageError(`unknown storage box type '${name}'`, [`types: ${types.map((t) => str(t["name"])).join(", ")}`, "Run `hetzner-axi storage-box types`"]);
  return match;
}

function setupFee(prices: unknown, location: string): number | undefined {
  const row = arr(prices).map(obj).find((p) => str(p["location"]) === location);
  const value = Number(str(obj(row?.["setup_fee"])["gross"]));
  return row && Number.isFinite(value) ? Math.round(value * 100) / 100 : undefined;
}

// --- read ------------------------------------------------------------------------

async function boxList(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box list";
  const parsed = parseArgs(args, [{ name: "--fields" }], command);
  expectPositionals(parsed, 0, command);
  const extras = parseFields(flag(parsed, "--fields"), Object.keys(LIST_FIELDS));
  const { items } = await listAll("/storage_boxes", "storage_boxes", { sort: "name:asc" });
  if (items.length === 0) return out(block({ storage_boxes: "0 storage boxes in this project" }), helpBlock(["Run `hetzner-axi storage-box types` to compare sizes and prices"]));
  return block({
    storage_boxes: items.map((b) => ({
      name: str(b["name"]),
      type: str(obj(b["storage_box_type"])["name"]),
      location: str(obj(b["location"])["name"]),
      status: str(b["status"]),
      ...extraFields(b, extras, LIST_FIELDS),
    })),
  });
}

async function boxTypes(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box types";
  const parsed = parseArgs(args, [{ name: "--location" }], command);
  expectPositionals(parsed, 0, command);
  const location = flag(parsed, "--location");
  const types = (await listAll("/storage_box_types", "storage_box_types")).items;
  if (location && !types.some((t) => arr(t["prices"]).some((p) => str(obj(p)["location"]) === location))) {
    const known = [...new Set(types.flatMap((t) => arr(t["prices"]).map((p) => str(obj(p)["location"]))))].sort();
    throw usageError(`no storage box types in location '${location}'`, [`locations: ${known.join(", ")}`]);
  }
  const rows = types
    .filter((t) => !t["deprecation"])
    .filter((t) => !location || arr(t["prices"]).some((p) => str(obj(p)["location"]) === location))
    .map((t) => ({
      name: str(t["name"]),
      size_gb: gbOf(t["size"]),
      subaccounts: num(t["subaccounts_limit"]),
      eur_month: monthlyPrice(t["prices"], location) ?? "n/a",
    }))
    .sort((a, b) => (typeof a.eur_month === "number" ? a.eur_month : 1e9) - (typeof b.eur_month === "number" ? b.eur_month : 1e9));
  return out(
    block({ ...(location ? { location } : { prices: "cheapest location; pass --location for one" }), storage_box_types: rows }),
    helpBlock(["Prices are gross EUR per month", "Run `hetzner-axi storage-box create --help` to order one"]),
  );
}

async function boxView(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box view";
  const parsed = parseArgs(args, [], command);
  const [ref] = expectPositionals(parsed, 1, `${command} <name|id>`);
  const box = await findBox(ref!);
  const type = obj(box["storage_box_type"]);
  const plan = box["snapshot_plan"] ? obj(box["snapshot_plan"]) : undefined;
  const stats = obj(box["stats"]);
  const name = str(box["name"]);
  const initializing = str(box["status"]) === "initializing";
  return out(
    block({
      storage_box: {
        name,
        id: num(box["id"]),
        status: str(box["status"]),
        type: str(type["name"]),
        location: str(obj(box["location"])["name"]),
        server: str(box["server"]) || "pending",
        username: str(box["username"]) || "pending",
        size_gb: gbOf(type["size"]),
        used_gb: gbOf(stats["size"]),
        snapshots_gb: gbOf(stats["size_snapshots"]),
        access: accessSummary(box["access_settings"]),
        snapshot_plan: plan
          ? `max ${num(plan["max_snapshots"])} at ${String(num(plan["hour"])).padStart(2, "0")}h${String(num(plan["minute"])).padStart(2, "0")} UTC${num(plan["day_of_week"]) ? ` on weekday ${num(plan["day_of_week"])}` : ""}${num(plan["day_of_month"]) ? ` on day ${num(plan["day_of_month"])}` : ""}`
          : "none",
        delete_protection: obj(box["protection"])["delete"] === true,
        labels: formatLabels(box["labels"]),
        created: relTime(box["created"]),
      },
    }),
    helpBlock(
      initializing
        ? [`Still initializing; run \`hetzner-axi storage-box view ${shellQuote(name)}\` again in a minute`]
        : [
            ...(obj(box["access_settings"])["ssh_enabled"] === true && box["username"] ? [`Connect: sftp -P 23 ${str(box["username"])}@${str(box["server"])}`] : []),
            ...(plan ? [] : [`Run \`hetzner-axi storage-box snapshot-plan ${shellQuote(name)} --max 7 --hour 3 --minute 0\` for daily snapshots`]),
          ],
    ),
  );
}

async function boxFolders(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box folders";
  const parsed = parseArgs(args, [{ name: "--path" }], command);
  const [ref] = expectPositionals(parsed, 1, `${command} <box> [--path <dir>]`);
  const box = await findBox(ref!);
  const path = flag(parsed, "--path");
  const folders = arr((await hcloud(`${boxPath(box)}/folders`, { query: { path } }))["folders"]).map(str);
  return block({ storage_box: str(box["name"]), path: path ?? "/", folders: folders.length > 0 ? folders : "none" });
}

// --- create / delete / type ------------------------------------------------------

async function boxCreate(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box create";
  const usage = `${command} --name <name> --type <bx11> --location <fsn1> (--password-stdin | --random-password) --confirm`;
  const accessNames: AccessFlag[] = ["ssh", "samba", "webdav", "external", "zfs"];
  const parsed = parseArgs(
    args,
    [{ name: "--name" }, { name: "--type" }, { name: "--location" }, ...PASSWORD_FLAGS, { name: "--ssh-key", repeatable: true }, ...ACCESS_FLAGS(accessNames), { name: "--label", repeatable: true }, CONFIRM_FLAG, ...WAIT_FLAGS],
    command,
  );
  expectPositionals(parsed, 0, usage);
  const name = requireFlag(parsed, "--name", usage);
  const typeName = requireFlag(parsed, "--type", usage);
  const location = requireFlag(parsed, "--location", usage);
  const access = accessFrom(parsed, accessNames);
  const labels = parseLabels(flags(parsed, "--label"));
  const seconds = waitSeconds(parsed);
  const confirm = bool(parsed, "--confirm");
  // Stdin is read once; a preview needs no password, so only check the flags then.
  if (bool(parsed, "--password-stdin") === bool(parsed, "--random-password")) throw usageError("pass exactly one of --password-stdin or --random-password", [usage]);
  const secret = confirm ? passwordFrom(parsed, usage) : undefined;
  const keys = await sshKeys(flags(parsed, "--ssh-key"));
  if (keys.length > 0 && access["ssh_enabled"] !== true) throw usageError("--ssh-key needs --ssh on to be usable");

  const existing = arr((await hcloud("/storage_boxes", { query: { name } }))["storage_boxes"]).map(obj).find((b) => str(b["name"]) === name);
  if (existing) return block({ storage_box: name, result: "already exists (no-op)", type: str(obj(existing["storage_box_type"])["name"]), location: str(obj(existing["location"])["name"]) });
  const type = await boxTypeByName(typeName);
  if (!arr(type["prices"]).some((p) => str(obj(p)["location"]) === location)) {
    throw usageError(`${str(type["name"])} is not offered in '${location}'`, [`locations: ${arr(type["prices"]).map((p) => str(obj(p)["location"])).join(", ")}`]);
  }
  const summary: Obj = {
    name,
    type: str(type["name"]),
    size_gb: gbOf(type["size"]),
    location,
    access: accessSummary(access),
    ssh_keys: keys.length > 0 ? keys.map((k) => k.label).join("; ") : "none",
    password: bool(parsed, "--random-password") ? "random (never shown)" : "from stdin",
    eur_month: monthlyPrice(type["prices"], location) ?? "unknown",
    setup_fee_eur: setupFee(type["prices"], location) ?? "unknown",
  };
  if (!confirm) {
    return preview(summary, rerunCommand(command, args), bool(parsed, "--password-stdin") ? ["Pipe the password into the confirmed run again (stdin is read only with --confirm)"] : []);
  }
  const created = await hcloud("/storage_boxes", {
    method: "POST",
    body: {
      name,
      storage_box_type: str(type["name"]),
      location,
      password: secret!.password,
      ...(keys.length > 0 ? { ssh_keys: keys.map((k) => k.key) } : {}),
      ...(Object.keys(access).length > 0 ? { access_settings: access } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
    },
  });
  const box = obj(created["storage_box"]);
  const { result, text } = await settle(created["action"], seconds, ACTIONS);
  return out(
    block({ storage_box: name, result: `created (${text})`, id: num(box["id"]), eur_month: summary["eur_month"], password: secret!.source }),
    helpBlock([...runningHint(result), `Run \`hetzner-axi storage-box view ${shellQuote(name)}\` for its server and username`]),
  );
}

async function boxDelete(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box delete";
  const parsed = parseArgs(args, [CONFIRM_FLAG, ...WAIT_FLAGS], command);
  const [ref] = expectPositionals(parsed, 1, `${command} <box> --confirm`);
  const seconds = waitSeconds(parsed);
  const box = await findBox(ref!);
  const name = str(box["name"]);
  if (obj(box["protection"])["delete"] === true) throw axiError(`${name} has delete protection`, "PROTECTED", [`Run \`hetzner-axi storage-box protect ${shellQuote(name)} --delete off\` first`]);
  if (!bool(parsed, "--confirm")) {
    return preview({ storage_box: name, type: str(obj(box["storage_box_type"])["name"]), used_gb: gbOf(obj(box["stats"])["size"]), effect: "cancels the box and deletes all its data, snapshots and subaccounts" }, rerunCommand(command, args));
  }
  const response = await hcloud(boxPath(box), { method: "DELETE" });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, result: `delete ${text}` }), helpBlock(runningHint(result)));
}

async function boxChangeType(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box change-type";
  const parsed = parseArgs(args, [{ name: "--type" }, CONFIRM_FLAG, ...WAIT_FLAGS], command);
  const usage = `${command} <box> --type <name> --confirm`;
  const [ref] = expectPositionals(parsed, 1, usage);
  const seconds = waitSeconds(parsed);
  const typeName = requireFlag(parsed, "--type", usage);
  const box = await findBox(ref!);
  const name = str(box["name"]);
  const current = obj(box["storage_box_type"]);
  const target = await boxTypeByName(typeName);
  if (str(current["name"]) === str(target["name"])) return block({ storage_box: name, type: str(current["name"]), result: "already this type (no-op)" });
  const location = str(obj(box["location"])["name"]);
  const used = num(obj(box["stats"])["size"]) ?? 0;
  if (used > (num(target["size"]) ?? Infinity)) throw usageError(`${name} uses ${gbOf(used)} GB but ${str(target["name"])} holds ${gbOf(target["size"])} GB`);
  if (!bool(parsed, "--confirm")) {
    return preview(
      {
        storage_box: name,
        type: `${str(current["name"])} -> ${str(target["name"])}`,
        size_gb: `${gbOf(current["size"])} -> ${gbOf(target["size"])}`,
        eur_month: `${monthlyPrice(current["prices"], location) ?? "?"} -> ${monthlyPrice(target["prices"], location) ?? "?"}`,
      },
      rerunCommand(command, args),
    );
  }
  const response = await hcloud(`${boxPath(box)}/actions/change_type`, { method: "POST", body: { storage_box_type: str(target["name"]) } });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, result: `change to ${str(target["name"])} ${text}` }), helpBlock(runningHint(result)));
}

// --- settings --------------------------------------------------------------------

async function boxAccess(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box access";
  const names: AccessFlag[] = ["ssh", "samba", "webdav", "external", "zfs"];
  const parsed = parseArgs(args, [...ACCESS_FLAGS(names), CONFIRM_FLAG, ...WAIT_FLAGS], command);
  const usage = `${command} <box> --ssh on [--external off ...]`;
  const [ref] = expectPositionals(parsed, 1, usage);
  const seconds = waitSeconds(parsed);
  const wanted = accessFrom(parsed, names);
  if (Object.keys(wanted).length === 0) throw usageError("pass at least one of --ssh, --samba, --webdav, --external, --zfs", [usage]);
  const box = await findBox(ref!);
  const name = str(box["name"]);
  const current = obj(box["access_settings"]);
  const changes = Object.entries(wanted).filter(([key, value]) => current[key] !== value);
  if (changes.length === 0) return block({ storage_box: name, access: accessSummary(current), result: "already set (no-op)" });
  const next = { ...current, ...wanted };
  if (changes.some(([, value]) => !value) && !bool(parsed, "--confirm")) {
    return preview({ storage_box: name, access: `${accessSummary(current)} -> ${accessSummary(next)}`, effect: "clients using a protocol turned off lose access" }, rerunCommand(command, args));
  }
  const response = await hcloud(`${boxPath(box)}/actions/update_access_settings`, { method: "POST", body: Object.fromEntries(changes) });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, access: accessSummary(next), result: `update ${text}` }), helpBlock(runningHint(result)));
}

async function boxProtect(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box protect";
  const parsed = parseArgs(args, [{ name: "--delete" }, ...WAIT_FLAGS], command);
  const usage = `${command} <box> --delete <on|off>`;
  const [ref] = expectPositionals(parsed, 1, usage);
  const seconds = waitSeconds(parsed);
  if (flag(parsed, "--delete") === undefined) throw usageError("--delete is required", [usage]);
  const on = enumFlag(parsed, "--delete", ["on", "off"] as const, "on") === "on";
  const box = await findBox(ref!);
  const name = str(box["name"]);
  if ((obj(box["protection"])["delete"] === true) === on) return block({ storage_box: name, delete_protection: on, result: "already set (no-op)" });
  const response = await hcloud(`${boxPath(box)}/actions/change_protection`, { method: "POST", body: { delete: on } });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, delete_protection: on, result: `update ${text}` }), helpBlock(runningHint(result)));
}

async function boxResetPassword(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box reset-password";
  const parsed = parseArgs(args, [...PASSWORD_FLAGS, CONFIRM_FLAG, ...WAIT_FLAGS], command);
  const usage = `${command} <box> (--password-stdin | --random-password) --confirm`;
  const [ref] = expectPositionals(parsed, 1, usage);
  const seconds = waitSeconds(parsed);
  if (bool(parsed, "--password-stdin") === bool(parsed, "--random-password")) throw usageError("pass exactly one of --password-stdin or --random-password", [usage]);
  const confirm = bool(parsed, "--confirm");
  const secret = confirm ? passwordFrom(parsed, usage) : undefined;
  const box = await findBox(ref!);
  const name = str(box["name"]);
  if (!confirm) return preview({ storage_box: name, effect: "replaces the main password; password logins with the old one stop working" }, rerunCommand(command, args));
  const response = await hcloud(`${boxPath(box)}/actions/reset_password`, { method: "POST", body: { password: secret!.password } });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, result: `password reset ${text}`, password: secret!.source }), helpBlock(runningHint(result)));
}

async function boxSnapshotPlan(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box snapshot-plan";
  const parsed = parseArgs(args, [{ name: "--max" }, { name: "--hour" }, { name: "--minute" }, { name: "--day-of-week" }, { name: "--day-of-month" }, { name: "--off", boolean: true }, CONFIRM_FLAG, ...WAIT_FLAGS], command);
  const usage = `${command} <box> --max <n> --hour <0-23> --minute <0-59> | --off`;
  const [ref] = expectPositionals(parsed, 1, usage);
  const seconds = waitSeconds(parsed);
  const off = bool(parsed, "--off");
  const timing = ["--max", "--hour", "--minute", "--day-of-week", "--day-of-month"].filter((f) => flag(parsed, f) !== undefined);
  if (off && timing.length > 0) throw usageError(`--off takes no schedule flags (got ${timing.join(", ")})`, [usage]);
  let plan: Obj | undefined;
  if (!off) {
    for (const f of ["--max", "--hour", "--minute"]) requireFlag(parsed, f, usage);
    const dayOfWeek = flag(parsed, "--day-of-week") === undefined ? null : intFlag(parsed, "--day-of-week", 1, { min: 1, max: 7 });
    const dayOfMonth = flag(parsed, "--day-of-month") === undefined ? null : intFlag(parsed, "--day-of-month", 1, { min: 1, max: 31 });
    plan = {
      max_snapshots: intFlag(parsed, "--max", 1, { min: 1, max: 1000 }),
      hour: intFlag(parsed, "--hour", 0, { min: 0, max: 23 }),
      minute: intFlag(parsed, "--minute", 0, { min: 0, max: 59 }),
      day_of_week: dayOfWeek,
      day_of_month: dayOfMonth,
    };
  }
  const box = await findBox(ref!);
  const name = str(box["name"]);
  const current = box["snapshot_plan"] ? obj(box["snapshot_plan"]) : undefined;
  if (off) {
    if (!current) return block({ storage_box: name, snapshot_plan: "none", result: "already off (no-op)" });
    if (!bool(parsed, "--confirm")) return preview({ storage_box: name, effect: "stops automatic snapshots; existing ones stay" }, rerunCommand(command, args));
    const response = await hcloud(`${boxPath(box)}/actions/disable_snapshot_plan`, { method: "POST" });
    const { result, text } = await settle(response["action"], seconds, ACTIONS);
    return out(block({ storage_box: name, result: `snapshot plan disabled ${text}` }), helpBlock(runningHint(result)));
  }
  const limit = num(obj(box["storage_box_type"])["automatic_snapshot_limit"]);
  if (limit !== undefined && num(plan!["max_snapshots"])! > limit) throw usageError(`--max ${num(plan!["max_snapshots"])} is over this type's limit of ${limit} automatic snapshots`);
  if (current && Object.entries(plan!).every(([key, value]) => (current[key] ?? null) === value)) return block({ storage_box: name, result: "already this plan (no-op)" });
  const response = await hcloud(`${boxPath(box)}/actions/enable_snapshot_plan`, { method: "POST", body: plan });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, result: `snapshot plan set ${text}`, schedule: `${String(plan!["hour"]).padStart(2, "0")}h${String(plan!["minute"]).padStart(2, "0")} UTC; keeps ${num(plan!["max_snapshots"])}` }), helpBlock(runningHint(result)));
}

// --- snapshots -------------------------------------------------------------------

async function findChild(box: Obj, collection: "snapshots" | "subaccounts", ref: string): Promise<Obj> {
  const items = (await listAll(`${boxPath(box)}/${collection}`, collection)).items;
  const match = items.find((i) => str(i["name"]) === ref || String(num(i["id"])) === ref || str(i["username"]) === ref);
  if (match) return match;
  const label = collection === "snapshots" ? "snapshot" : "subaccount";
  throw axiError(`no ${label} '${ref}' on ${str(box["name"])}`, "NOT_FOUND", [
    items.length > 0 ? `${label}s: ${items.slice(0, 8).map((i) => str(i["name"])).join(", ")}` : `0 ${label}s on this box`,
  ]);
}

async function snapshotCommand(args: string[]): Promise<string> {
  const [sub, ...rest] = args;
  const base = "hetzner-axi storage-box snapshot";
  if (sub === "list") {
    const command = `${base} list`;
    const [ref] = expectPositionals(parseArgs(rest, [], command), 1, `${command} <box>`);
    const box = await findBox(ref!);
    const { items } = await listAll(`${boxPath(box)}/snapshots`, "snapshots", { sort: "created:desc" });
    if (items.length === 0) return block({ storage_box: str(box["name"]), snapshots: "0 snapshots" });
    return block({
      storage_box: str(box["name"]),
      snapshots: items.map((s) => ({ name: str(s["name"]), size_gb: gbOf(obj(s["stats"])["size"]), automatic: s["is_automatic"] === true, created: relTime(s["created"]) })),
    });
  }
  if (sub === "create") {
    const command = `${base} create`;
    const parsed = parseArgs(rest, [{ name: "--label", repeatable: true }, ...WAIT_FLAGS], command);
    const [ref] = expectPositionals(parsed, 1, `${command} <box>`);
    const seconds = waitSeconds(parsed);
    const labels = parseLabels(flags(parsed, "--label"));
    const box = await findBox(ref!);
    const created = await hcloud(`${boxPath(box)}/snapshots`, { method: "POST", body: Object.keys(labels).length > 0 ? { labels } : {} });
    const { result, text } = await settle(created["action"], seconds, ACTIONS);
    return out(block({ storage_box: str(box["name"]), snapshot_id: num(obj(created["snapshot"])["id"]), result: `snapshot ${text}` }), helpBlock(runningHint(result)));
  }
  if (sub === "delete") {
    const command = `${base} delete`;
    const parsed = parseArgs(rest, [CONFIRM_FLAG, ...WAIT_FLAGS], command);
    const [ref, snapRef] = expectPositionals(parsed, 2, `${command} <box> <snapshot> --confirm`);
    const seconds = waitSeconds(parsed);
    const box = await findBox(ref!);
    const snapshot = await findChild(box, "snapshots", snapRef!);
    if (!bool(parsed, "--confirm")) return preview({ storage_box: str(box["name"]), snapshot: str(snapshot["name"]), effect: "deletes the snapshot permanently" }, rerunCommand(command, rest));
    const response = await hcloud(`${boxPath(box)}/snapshots/${num(snapshot["id"])}`, { method: "DELETE" });
    const { result, text } = await settle(response["action"], seconds, ACTIONS);
    return out(block({ snapshot: str(snapshot["name"]), result: `delete ${text}` }), helpBlock(runningHint(result)));
  }
  throw usageError(sub ? `unknown storage-box snapshot subcommand '${sub}'` : "missing storage-box snapshot subcommand", ["subcommands: list, create, delete"]);
}

async function boxRollback(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box rollback";
  const parsed = parseArgs(args, [CONFIRM_FLAG, ...WAIT_FLAGS], command);
  const [ref, snapRef] = expectPositionals(parsed, 2, `${command} <box> <snapshot> --confirm`);
  const seconds = waitSeconds(parsed);
  const box = await findBox(ref!);
  const snapshot = await findChild(box, "snapshots", snapRef!);
  const name = str(box["name"]);
  if (!bool(parsed, "--confirm")) {
    return preview({ storage_box: name, snapshot: str(snapshot["name"]), created: relTime(snapshot["created"]), effect: "replaces all data with the snapshot; changes since then are lost" }, rerunCommand(command, args));
  }
  const response = await hcloud(`${boxPath(box)}/actions/rollback_snapshot`, { method: "POST", body: { snapshot: String(num(snapshot["id"])) } });
  const { result, text } = await settle(response["action"], seconds, ACTIONS);
  return out(block({ storage_box: name, result: `rollback to ${str(snapshot["name"])} ${text}` }), helpBlock(runningHint(result)));
}

// --- subaccounts -----------------------------------------------------------------

async function subaccountCommand(args: string[]): Promise<string> {
  const [sub, ...rest] = args;
  const base = "hetzner-axi storage-box subaccount";
  if (sub === "list") {
    const command = `${base} list`;
    const [ref] = expectPositionals(parseArgs(rest, [], command), 1, `${command} <box>`);
    const box = await findBox(ref!);
    const { items } = await listAll(`${boxPath(box)}/subaccounts`, "subaccounts");
    if (items.length === 0) return out(block({ storage_box: str(box["name"]), subaccounts: "0 subaccounts" }), helpBlock([`Run \`${base} create ${shellQuote(str(box["name"]))} --home <dir> --random-password --ssh on\``]));
    return block({
      storage_box: str(box["name"]),
      subaccounts: items.map((s) => ({ name: str(s["name"]), username: str(s["username"]), home: str(s["home_directory"]), access: accessSummary(s["access_settings"]) })),
    });
  }
  if (sub === "create") return subaccountCreate(rest);
  if (sub === "delete") {
    const command = `${base} delete`;
    const parsed = parseArgs(rest, [CONFIRM_FLAG, ...WAIT_FLAGS], command);
    const [ref, subRef] = expectPositionals(parsed, 2, `${command} <box> <subaccount> --confirm`);
    const seconds = waitSeconds(parsed);
    const box = await findBox(ref!);
    const account = await findChild(box, "subaccounts", subRef!);
    if (!bool(parsed, "--confirm")) {
      return preview({ subaccount: str(account["name"]), username: str(account["username"]), effect: `removes the login; the files in ${str(account["home_directory"])} stay` }, rerunCommand(command, rest));
    }
    const response = await hcloud(`${boxPath(box)}/subaccounts/${num(account["id"])}`, { method: "DELETE" });
    const { result, text } = await settle(response["action"], seconds, ACTIONS);
    return out(block({ subaccount: str(account["name"]), result: `delete ${text}` }), helpBlock(runningHint(result)));
  }
  throw usageError(sub ? `unknown storage-box subaccount subcommand '${sub}'` : "missing storage-box subaccount subcommand", ["subcommands: list, create, delete"]);
}

async function subaccountCreate(args: string[]): Promise<string> {
  const command = "hetzner-axi storage-box subaccount create";
  const usage = `${command} <box> --home <dir> (--password-stdin | --random-password)`;
  const names: AccessFlag[] = ["ssh", "samba", "webdav", "external"];
  const parsed = parseArgs(args, [{ name: "--home" }, { name: "--name" }, ...PASSWORD_FLAGS, ...ACCESS_FLAGS(names), { name: "--readonly", boolean: true }, { name: "--label", repeatable: true }, ...WAIT_FLAGS], command);
  const [ref] = expectPositionals(parsed, 1, usage);
  const seconds = waitSeconds(parsed);
  const home = requireFlag(parsed, "--home", usage);
  if (!/^[a-zA-Z0-9._\-/]+$/.test(home) || home.startsWith("/")) throw usageError(`invalid --home '${home}'`, ["Letters, digits, '.', '_', '-' and '/'; no leading slash"]);
  const subName = flag(parsed, "--name");
  const access = { ...accessFrom(parsed, names), ...(bool(parsed, "--readonly") ? { readonly: true } : {}) };
  const labels = parseLabels(flags(parsed, "--label"));
  const secret = passwordFrom(parsed, usage);
  const box = await findBox(ref!);
  const existing = (await listAll(`${boxPath(box)}/subaccounts`, "subaccounts")).items.find((s) => (subName ? str(s["name"]) === subName : str(s["home_directory"]) === home));
  if (existing) return block({ subaccount: str(existing["name"]), username: str(existing["username"]), home: str(existing["home_directory"]), result: "already exists (no-op)" });
  const created = await hcloud(`${boxPath(box)}/subaccounts`, {
    method: "POST",
    body: {
      home_directory: home,
      password: secret.password,
      ...(subName ? { name: subName } : {}),
      ...(Object.keys(access).length > 0 ? { access_settings: access } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
    },
  });
  const { result, text } = await settle(created["action"], seconds, ACTIONS);
  const account = obj(created["subaccount"]);
  return out(
    block({ storage_box: str(box["name"]), subaccount_id: num(account["id"]), home, result: `created (${text})`, password: secret.source }),
    helpBlock([...runningHint(result), `Run \`hetzner-axi storage-box subaccount list ${shellQuote(str(box["name"]))}\` for its username`, "Subaccounts need their own .ssh/authorized_keys in their home directory"]),
  );
}
