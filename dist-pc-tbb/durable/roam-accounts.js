import { createRequire as requireOf } from "node:module"; const require = requireOf("file:///");

// durable/roam-accounts.ts
import { readFileSync } from "node:fs";

// node_modules/.pnpm/@cad0p+pi-fallback-provider@0.2.0-20261224.0/node_modules/@cad0p/pi-fallback-provider/shared/pi.ts
var ACCOUNTS_FILE = "/etc/pi/accounts.json";
function accountsFilePath(env = process.env) {
  const override = typeof env.PC_ACCOUNTS_FILE === "string" ? env.PC_ACCOUNTS_FILE.trim() : "";
  return override === "" ? ACCOUNTS_FILE : override;
}
function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function parseAccounts(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item !== "") {
        out.push({ id: item, servable: true });
      } else {
        const record = asRecord(item);
        const id = typeof record?.id === "string" ? record.id : "";
        if (id === "") continue;
        out.push({ id, servable: record?.servable !== false });
      }
    }
    return out;
  }
  const map = asRecord(raw);
  if (map) {
    for (const [id, value] of Object.entries(map)) {
      if (id === "") continue;
      const record = asRecord(value);
      out.push({ id, servable: record?.servable !== false && value !== false });
    }
  }
  return out;
}
function parseAccountsJson(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  const record = asRecord(root);
  if (!record) return [];
  const providers = asRecord(record.providers) ?? asRecord(record.rows) ?? record;
  const groups = [];
  for (const [base, raw] of Object.entries(providers)) {
    if (base === "" || base === "providers" || base === "rows" || base === "models") continue;
    const entry = asRecord(raw);
    if (!entry) continue;
    const accounts = parseAccounts(entry.accounts);
    const orderRaw = Array.isArray(entry.order) ? entry.order : [];
    const order = [];
    for (const id of orderRaw) {
      if (typeof id === "string" && id !== "" && !order.includes(id)) order.push(id);
    }
    if (order.length === 0) {
      for (const account of accounts) if (!order.includes(account.id)) order.push(account.id);
    }
    if (order.length === 0) continue;
    const known = new Map(accounts.map((account) => [account.id, account]));
    const filled = order.map((id) => known.get(id) ?? { id, servable: true });
    groups.push({ base, order, auto: entry.auto !== false, accounts: filled });
  }
  return groups;
}

// node_modules/.pnpm/@cad0p+pi-fallback-provider@0.2.0-20261224.0/node_modules/@cad0p/pi-fallback-provider/shared/providers.ts
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// node_modules/.pnpm/@cad0p+pi-fallback-provider@0.2.0-20261224.0/node_modules/@cad0p/pi-fallback-provider/billing.ts
var MISTRAL_PLAN_ROW = "mistral-plan";

// node_modules/.pnpm/@cad0p+pi-fallback-provider@0.2.0-20261224.0/node_modules/@cad0p/pi-fallback-provider/shared/providers.ts
var PROVIDER_ROWS_SQL = `select thing, kind from "pi.things.store:pi.things.things" where keptFile = 'models.json' and kind like 'pi.providers.%' and archivedAt = 0`;
var PI_ID_SQL = `select workspace as pi from "pi.things.store:pi.things.workspaces" where kind = 'pi.things.pi'`;
function piStoreFile(workerDir) {
  return join(workerDir, "..", "..", "server", "store.sqlite");
}
var RELAY_PREFIX = "pc-relay-";
function keptThingId(pi, kind, key) {
  const hash = createHash("sha1").update(Buffer.from(pi.replaceAll("-", ""), "hex")).update(`${kind}
${key}`).digest();
  hash[6] = hash[6] & 15 | 80;
  hash[8] = hash[8] & 63 | 128;
  const hex = hash.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
function providerNaming(pi, rows, accounts) {
  const byAccount = /* @__PURE__ */ new Map();
  const byThing = /* @__PURE__ */ new Map();
  for (const { thing, kind } of pi === void 0 ? [] : rows) {
    for (const account of [...accounts, MISTRAL_PLAN_ROW, kind.slice("pi.providers.".length)]) {
      if (keptThingId(pi, kind, account) !== thing && keptThingId(pi, kind, RELAY_PREFIX + account) !== thing) continue;
      byThing.set(thing, account);
      if (!byAccount.has(account)) byAccount.set(account, thing);
      break;
    }
  }
  return {
    idOf: (account) => byAccount.get(account),
    nameOf: (thing) => byThing.get(thing)
  };
}
function readProviderNaming(workerDir, accounts) {
  const db = new DatabaseSync(piStoreFile(workerDir), { readOnly: true });
  try {
    const root = db.prepare(PI_ID_SQL).get();
    return providerNaming(root?.pi, db.prepare(PROVIDER_ROWS_SQL).all(), accounts);
  } finally {
    db.close();
  }
}

// durable/roam-accounts.ts
var MEMO_MS = 2e3;
function roamAccounts(workerDir, log) {
  let read = 0;
  let groups = [];
  let nameOf = () => void 0;
  const refresh = () => {
    if (Date.now() - read < MEMO_MS) return;
    read = Date.now();
    try {
      groups = parseAccountsJson(readFileSync(accountsFilePath(), "utf8"));
    } catch {
      groups = [];
    }
    try {
      nameOf = readProviderNaming(
        workerDir(),
        groups.flatMap(({ order }) => [...order])
      ).nameOf;
    } catch (error) {
      nameOf = () => void 0;
      log(
        `navigate_tree: the model providers are unreadable: ${String(error)}`
      );
    }
  };
  return {
    groups() {
      refresh();
      return groups;
    },
    accountOf(provider) {
      refresh();
      return nameOf(provider);
    }
  };
}
export {
  roamAccounts
};
