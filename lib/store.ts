import fs from "fs";
import path from "path";
import { supabaseServer } from "./supabase";
import { hashToken, shortId, type OrderStatus } from "./token";

export interface OrderRow {
  id: string;
  branch_slug: string;
  order_number: string;
  items: string;
  customer_name?: string;
  customer_phone?: string;
  customer_on_way?: boolean;
  on_way_at?: string | null;
  status: OrderStatus;
  created_at: string;
  ready_at: string | null;
  completed_at?: string | null;
  token_hash: string | null;
}

const DEFAULT_DATA_FILE = path.join(process.cwd(), "data", "orders.json");
const SAVE_DEBOUNCE_MS = 250;
const DEFAULT_TERMINAL_TTL_MS = 60 * 60 * 1000; // 60 minutes
const PRUNE_THROTTLE_MS = 60 * 1000; // 1 minute

const TERMINAL_STATUSES = new Set<OrderStatus>(["picked_up", "cancelled"]);

function getDataFile(): string {
  return process.env.ORDER_STORE_FILE || DEFAULT_DATA_FILE;
}

function getTerminalTtlMs(): number {
  const rawMs = process.env.ORDER_TTL_MS?.trim();
  if (rawMs) {
    const envMs = Number(rawMs);
    if (Number.isFinite(envMs) && envMs >= 0) return envMs;
  }
  const rawMin = process.env.ORDER_TERMINAL_TTL_MINUTES?.trim();
  if (rawMin) {
    const envMin = Number(rawMin);
    if (Number.isFinite(envMin) && envMin >= 0) return envMin * 60 * 1000;
  }
  return DEFAULT_TERMINAL_TTL_MS;
}

export function useSupabase(): boolean {
  return Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
}

// In-memory cache + local file fallback
const mem = new Map<string, OrderRow>();
const memByHash = new Map<string, string>();
const memByNumber = new Map<string, string>();

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightWrite: Promise<void> | null = null;
let dirty = false;
let lastPruneAt = 0;

function isTerminalStatus(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function pruneExpiredOrders(nowMs = Date.now(), force = false): number {
  if (!force && nowMs - lastPruneAt < PRUNE_THROTTLE_MS) {
    return 0;
  }
  lastPruneAt = nowMs;

  const ttlMs = getTerminalTtlMs();
  let evicted = 0;

  for (const [id, row] of mem.entries()) {
    if (!isTerminalStatus(row.status)) continue;
    const completedIso = row.completed_at ?? row.ready_at ?? row.created_at;
    const completedMs = Date.parse(completedIso);
    if (!Number.isNaN(completedMs) && nowMs - completedMs >= ttlMs) {
      mem.delete(id);
      if (row.token_hash && memByHash.get(row.token_hash) === id) {
        memByHash.delete(row.token_hash);
      }
      if (row.order_number && memByNumber.get(row.order_number) === id) {
        memByNumber.delete(row.order_number);
      }
      evicted++;
    }
  }

  return evicted;
}

export function loadFromFile(): void {
  if (useSupabase()) return;
  try {
    const dataFile = getDataFile();
    if (fs.existsSync(dataFile)) {
      const raw = fs.readFileSync(dataFile, "utf-8");
      const list = JSON.parse(raw) as OrderRow[];
      if (Array.isArray(list)) {
        for (const row of list) {
          mem.set(row.id, row);
          if (row.token_hash) memByHash.set(row.token_hash, row.id);
          if (row.order_number) {
            const existingId = memByNumber.get(row.order_number);
            const existingRow = existingId ? mem.get(existingId) : undefined;
            if (!existingRow || isTerminalStatus(existingRow.status) || !isTerminalStatus(row.status)) {
              memByNumber.set(row.order_number, row.id);
            }
          }
        }
        pruneExpiredOrders(Date.now(), true);
      }
    }
  } catch {
    // ignore
  }
}

async function flushToFile(): Promise<void> {
  if (useSupabase()) {
    dirty = false;
    return;
  }
  if (inFlightWrite) {
    return inFlightWrite;
  }
  if (!dirty) {
    return;
  }

  const runFlush = async () => {
    try {
      while (dirty && !useSupabase()) {
        dirty = false;
        pruneExpiredOrders();
        const dataFile = getDataFile();
        const dir = path.dirname(dataFile);
        const tmpFile = `${dataFile}.${process.pid}.tmp`;
        const payload = JSON.stringify(Array.from(mem.values()));
        await fs.promises.mkdir(dir, { recursive: true });
        try {
          await fs.promises.writeFile(tmpFile, payload, "utf-8");
          await fs.promises.rename(tmpFile, dataFile);
        } catch (err) {
          await fs.promises.unlink(tmpFile).catch(() => {});
          throw err;
        }
      }
    } catch {
      // ignore
    } finally {
      inFlightWrite = null;
    }
  };

  inFlightWrite = runFlush();
  return inFlightWrite;
}

function scheduleSaveToFile(): void {
  pruneExpiredOrders();
  if (useSupabase()) return;
  dirty = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushToFile();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

export async function flushPendingWrites(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (useSupabase()) {
    dirty = false;
    return;
  }
  if (inFlightWrite) {
    await inFlightWrite;
  }
  if (dirty) {
    await flushToFile();
  }
}

export function __resetStoreForTests(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  dirty = false;
  lastPruneAt = 0;
  mem.clear();
  memByHash.clear();
  memByNumber.clear();
}

process.on("beforeExit", () => {
  if (!useSupabase() && (saveTimer !== null || dirty)) {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    void flushToFile();
  }
});

// Initial load (skipped when Supabase is configured)
loadFromFile();

export async function createOrder(input: {
  orderNumber: string;
  items: string;
  branchSlug: string;
  rawToken: string;
  id?: string;
  customerName?: string;
}): Promise<OrderRow> {
  const sb = supabaseServer();
  const id = input.id ?? shortId();
  const tHash = hashToken(input.rawToken);
  const row: OrderRow = {
    id,
    branch_slug: input.branchSlug,
    order_number: input.orderNumber,
    items: input.items,
    customer_name: input.customerName || "",
    customer_on_way: false,
    on_way_at: null,
    status: "received",
    created_at: new Date().toISOString(),
    ready_at: null,
    token_hash: tHash,
  };

  if (sb && useSupabase()) {
    try {
      const { error } = await sb.from("orders").insert({
        id: row.id,
        branch_slug: row.branch_slug,
        order_number: row.order_number,
        items: row.items,
        status: row.status,
        token_hash: row.token_hash,
      });
      if (!error) return row;
    } catch {
      // fallback to memory
    }
  }

  mem.set(id, row);
  if (row.token_hash) memByHash.set(row.token_hash, id);
  if (row.order_number) memByNumber.set(row.order_number, id);
  scheduleSaveToFile();
  return row;
}

export async function getOrderById(id: string): Promise<OrderRow | null> {
  const sb = supabaseServer();
  if (sb && useSupabase()) {
    try {
      const { data, error } = await sb.from("orders").select("*").eq("id", id).single();
      if (!error && data) return data as OrderRow;
    } catch {
      // fallback
    }
  }
  return mem.get(id) ?? null;
}

export async function getOrderByTokenHash(h: string): Promise<OrderRow | null> {
  const sb = supabaseServer();
  if (sb && useSupabase()) {
    try {
      const { data, error } = await sb.from("orders").select("*").eq("token_hash", h).single();
      if (!error && data) return data as OrderRow;
    } catch {
      // fallback
    }
  }
  const id = memByHash.get(h);
  if (!id) return null;
  return mem.get(id) ?? null;
}

export async function getOrderByNumber(num: string, branch = "emad-kafrelsheikh"): Promise<OrderRow | null> {
  const id = memByNumber.get(num);
  if (id && mem.has(id)) return mem.get(id)!;
  // search by order_number directly
  for (const r of mem.values()) {
    if (r.order_number === num && r.branch_slug === branch && r.status !== "picked_up" && r.status !== "cancelled") {
      return r;
    }
  }
  return null;
}

export async function listActive(branchSlug: string, limit = 60): Promise<OrderRow[]> {
  const sb = supabaseServer();
  if (sb && useSupabase()) {
    try {
      const { data } = await sb
        .from("orders")
        .select("*")
        .eq("branch_slug", branchSlug)
        .in("status", ["received", "preparing", "ready"])
        .order("created_at", { ascending: true })
        .limit(limit);
      if (data) return data as OrderRow[];
    } catch {
      // fallback
    }
  }

  return [...mem.values()]
    .filter((o) => o.branch_slug === branchSlug && ["received", "preparing", "ready"].includes(o.status))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(0, limit);
}

const ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  received: ["preparing", "ready", "cancelled"],
  preparing: ["ready", "cancelled"],
  ready: ["ready", "picked_up", "cancelled"], // allow ready -> ready for recall chime
  picked_up: [],
  cancelled: [],
};

export async function advanceOrder(orderId: string, to: OrderStatus): Promise<OrderRow> {
  let cur = await getOrderById(orderId);
  if (!cur) {
    // try finding by number
    cur = await getOrderByNumber(orderId);
  }
  if (!cur) throw new Error("order not found");
  if (!ALLOWED[cur.status].includes(to)) throw new Error(`invalid transition ${cur.status} -> ${to}`);

  const sb = supabaseServer();
  const nowIso = new Date().toISOString();
  const patch: Partial<OrderRow> = {
    status: to,
    ready_at: to === "ready" ? nowIso : cur.ready_at,
  };

  if (sb && useSupabase()) {
    try {
      await sb.from("orders").update(patch).eq("id", cur.id);
    } catch {
      // ignore
    }
  }

  const next: OrderRow = {
    ...cur,
    ...patch,
    completed_at: isTerminalStatus(to) ? nowIso : cur.completed_at ?? null,
  };
  mem.set(cur.id, next);
  scheduleSaveToFile();
  return next;
}

export async function setCustomerOnWay(orderIdOrToken: string): Promise<OrderRow> {
  let cur = await getOrderById(orderIdOrToken);
  if (!cur) {
    cur = await getOrderByTokenHash(hashToken(orderIdOrToken));
  }
  if (!cur) {
    cur = await getOrderByNumber(orderIdOrToken);
  }
  if (!cur) throw new Error("order not found");

  const next: OrderRow = {
    ...cur,
    customer_on_way: true,
    on_way_at: new Date().toISOString(),
  };

  mem.set(cur.id, next);
  scheduleSaveToFile();
  return next;
}

export async function updateCustomerDetails(
  orderIdOrToken: string,
  details: { name?: string; phone?: string }
): Promise<OrderRow> {
  let cur = await getOrderById(orderIdOrToken);
  if (!cur) {
    cur = await getOrderByTokenHash(hashToken(orderIdOrToken));
  }
  if (!cur) {
    cur = await getOrderByNumber(orderIdOrToken);
  }
  if (!cur) throw new Error("order not found");

  const next: OrderRow = {
    ...cur,
    customer_name: details.name !== undefined ? details.name : cur.customer_name,
    customer_phone: details.phone !== undefined ? details.phone : cur.customer_phone,
  };

  mem.set(cur.id, next);
  scheduleSaveToFile();
  return next;
}

export function countAhead(order: OrderRow): number {
  let count = 0;
  for (const o of mem.values()) {
    if (
      o.branch_slug === order.branch_slug &&
      o.id !== order.id &&
      ["received", "preparing"].includes(o.status) &&
      o.created_at < order.created_at
    ) {
      count++;
    }
  }
  return count;
}
