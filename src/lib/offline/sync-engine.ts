"use client";

/**
 * TracKasuwa - Offline Sync Engine
 * Handles bidirectional sync between IndexedDB and Supabase
 */

import { createClient } from "@/lib/supabase/client";
import {
  isAuthRetryableFetchError,
  isAuthSessionMissingError,
} from "@supabase/supabase-js";
import { AUTH_CHECK_TIMEOUT_MS, withTimeout } from "@/lib/utils/timeout";
import { syncWarehouseInsert } from "@/lib/warehouses/save-warehouse";
import {
  getDB,
  getPendingSyncItems,
  saveToOfflineDB,
  clearOfflineStore,
  pruneSyncedQueueItems,
  type SyncQueueRecord,
} from "./db";

type SyncStatus = "idle" | "syncing" | "error" | "offline";
const SYNC_AUTH_TIMEOUT = "Sync authentication timed out";

// Parse only whole seconds for timezone normalization; keep all fractional
// digits as text so PostgreSQL microseconds never pass through a JS Date.
function timestampParts(value?: string): [number, string] {
  if (!value) return [0, ""];
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) throw new Error("Invalid sync timestamp");
  const seconds = Date.parse(`${match[1]}T${match[2]}${match[4]}`);
  if (!Number.isFinite(seconds)) throw new Error("Invalid sync timestamp");
  return [seconds, (match[3] ?? "").replace(/0+$/, "")];
}

function isTimestampNewer(server?: string, client?: string): boolean {
  const [serverSeconds, serverFraction] = timestampParts(server);
  const [clientSeconds, clientFraction] = timestampParts(client);
  if (serverSeconds !== clientSeconds) return serverSeconds > clientSeconds;
  const digits = Math.max(serverFraction.length, clientFraction.length);
  return serverFraction.padEnd(digits, "0") > clientFraction.padEnd(digits, "0");
}

interface SyncState {
  status: SyncStatus;
  lastSync: Date | null;
  pendingCount: number;
  error: string | null;
}

type SyncListener = (state: SyncState) => void;

class SyncEngine {
  private syncedAccount: string | null = null;
  private activeStockWrites = new Set<string>();
  private listeners: SyncListener[] = [];
  private state: SyncState = {
    status: "idle",
    lastSync: null,
    pendingCount: 0,
    error: null,
  };
  private syncInterval: ReturnType<typeof setInterval> | null = null;
  private isOnline = true;
  // See sync()'s catch block: throttles retries after a detected
  // network-level failure so remounts/interval ticks don't hammer an
  // unreachable Supabase with identical failing requests.
  private retryCooldownUntil = 0;
  private readonly RETRY_COOLDOWN_MS = 15000;

  constructor() {
    if (typeof window !== "undefined") {
      this.isOnline = navigator.onLine;
      window.addEventListener("online", () => this.handleOnline());
      window.addEventListener("offline", () => this.handleOffline());
    }
  }

  private handleOnline() {
    this.isOnline = true;
    this.retryCooldownUntil = 0;
    this.setState({ status: "idle", error: null });
    this.sync();
  }

  private handleOffline() {
    this.isOnline = false;
    this.setState({ status: "offline" });
  }

  private setState(partial: Partial<SyncState>) {
    this.state = { ...this.state, ...partial };
    this.listeners.forEach((l) => l(this.state));
  }

  subscribe(listener: SyncListener) {
    this.listeners.push(listener);
    listener(this.state);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  getState() {
    return this.state;
  }

  startAutoSync(intervalMs = 30000) {
    if (this.syncInterval) clearInterval(this.syncInterval);
    this.syncInterval = setInterval(() => {
      if (this.isOnline) this.sync();
    }, intervalMs);
  }

  stopAutoSync() {
    if (this.syncInterval) clearInterval(this.syncInterval);
  }

  async sync(force = false) {
    // `navigator.onLine` can change without a new SyncEngine instance
    // (notably while DevTools simulates offline mode). Re-check it before
    // constructing any Supabase request, including auth token refreshes.
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      this.handleOffline();
      return;
    }
    if (force) {
      this.isOnline = true;
      this.retryCooldownUntil = 0;
    }
    if (!this.isOnline || this.state.status === "syncing") return;
    if (Date.now() < this.retryCooldownUntil) return;

    this.setState({ status: "syncing", error: null });

    try {
      const supabase = createClient();
      const {
        data: { user },
        error: authError,
      } = await withTimeout(
        supabase.auth.getUser(),
        AUTH_CHECK_TIMEOUT_MS,
        SYNC_AUTH_TIMEOUT,
      );
      if (authError && !isAuthSessionMissingError(authError)) throw authError;
      if (!user) {
        this.setState({ status: "idle" });
        return;
      }

      const { data: profile, error: profileError } = await supabase
        .from("users")
        .select("organization_id")
        .eq("id", user.id)
        .single();

      if (profileError) throw profileError;
      if (!profile?.organization_id) {
        this.setState({ status: "idle" });
        return;
      }

      const orgId = profile.organization_id;
      const account = `${orgId}:${user.id}`;
      if (this.syncedAccount !== account) {
        this.syncedAccount = account;
        this.setState({ lastSync: null });
      }

      // getUser() already verifies and refreshes the session when needed.
      // A second explicit refresh races other tabs and signOut mid-flight.
      const resetSales = await this.discardResetSales(orgId, supabase);
      if (resetSales) this.setState({ lastSync: null });
      if (force) {
        const queue = await getDB();
        const failed = await queue.getAllFromIndex("sync_queue", "by-status", "failed") as SyncQueueRecord[];
        for (const entry of failed) {
          if (entry.stock_sync?.review_reason) continue;
          // The image bytes are gone from this device. A forced retry cannot
          // recreate them; the merchant must choose the photo again.
          if (entry.table_name === "product_images"
            && /Offline product photo is missing from this device/.test(entry.error || "")) continue;
          await queue.put("sync_queue", { ...entry, status: "pending", retry_count: 0 });
        }
      } else {
        // A server migration may arrive after an older client exhausted its
        // retries. Retry only these schema-cache failures automatically.
        const queue = await getDB();
        const failed = await queue.getAllFromIndex("sync_queue", "by-status", "failed") as SyncQueueRecord[];
        for (const entry of failed) {
          if (/Could not find the function public\.receive_stock_at_cost|Server stock-receipt update is missing/i.test(entry.error || ""))
            await queue.put("sync_queue", { ...entry, status: "pending", retry_count: 0 });
        }
      }
      await this.pushChanges();
      const pullStartedAt = new Date();
      await this.pullData(orgId, supabase);

      // Housekeeping only — never let a pruning failure mark an otherwise
      // successful sync as errored. See db.ts's `pruneSyncedQueueItems` for
      // why this matters: without it, `sync_queue` only ever grows, and
      // every future `addToSyncQueue` call (on the critical path to
      // rendering a sale's receipt) gets slower as the queue's all-time
      // history grows.
      try {
        await pruneSyncedQueueItems();
      } catch (pruneErr) {
        console.warn("[sync] Failed to prune synced queue items:", pruneErr);
      }

      const remaining = await getPendingSyncItems();
      const failed = await (await getDB()).getAllFromIndex("sync_queue", "by-status", "failed") as SyncQueueRecord[];
      const rejected = failed.find((entry) => entry.error) ?? remaining.find((entry) => entry.error);
      const photoProductId = rejected?.table_name === "product_images" ? String(rejected.payload.product_id || "") : "";
      const photoProduct = photoProductId ? await (await getDB()).get("products", photoProductId) : null;
      const needsStockCheck = remaining.some((entry) => entry.stock_sync?.review_reason);
      this.setState({
        status: needsStockCheck || rejected ? "error" : "idle",
        lastSync: pullStartedAt,
        pendingCount: remaining.length + failed.length,
        error: needsStockCheck
          ? "This stock update needs a quick check. Open Vendors for details."
          : rejected?.table_name === "product_images"
            ? `Photo for ${photoProduct?.name || `product ${photoProductId || rejected.record_id}`} has not uploaded: ${rejected.error}`
            : rejected ? `Queued ${rejected.table_name} record ${rejected.record_id} has not uploaded: ${rejected.error}` : null,
      });
    } catch (err) {
      // A bare "Failed to fetch" TypeError means the request never even
      // reached the network stack (no route to the host) — that's a
      // connectivity problem, not an application error. navigator.onLine
      // only reflects whether *some* interface is up, so it won't catch
      // this (e.g. Supabase unreachable but Wi-Fi/LAN otherwise fine) and
      // won't fire a real 'online' event to recover from later either.
      // So: on a network-level failure, mark status 'offline' (not
      // 'error') and set a short retry cooldown — this collapses the
      // repeated identical failures from every provider remount/interval
      // tick into at most one attempt per cooldown window, while still
      // self-healing automatically once connectivity actually returns
      // (no permanent flag flip that could get stuck).
      const isNetworkFailure =
        isAuthRetryableFetchError(err) ||
        (err instanceof TypeError &&
          /fetch|network|load failed/i.test(err.message)) ||
        (err instanceof Error && /failed to fetch|network request failed|load failed/i.test(err.message)) ||
        (err instanceof Error && err.message === SYNC_AUTH_TIMEOUT);
      if (isNetworkFailure) {
        // Keep automatic retries enabled: an unreachable endpoint does not
        // necessarily produce a browser offline/online event when it recovers.
        this.retryCooldownUntil = Date.now() + this.RETRY_COOLDOWN_MS;
        this.setState({ status: "offline", error: null });
        return;
      }
      const message = err instanceof Error ? err.message : "Sync failed";
      this.setState({ status: "error", error: message });
    }
  }

  // A business reset may remove a sale after an offline till has queued it.
  // Tombstones are fetched before any push so that device cannot recreate the
  // receipt or upload its now-orphaned stock snapshot.
  private async discardResetSales(orgId: string, supabase: ReturnType<typeof createClient>): Promise<boolean> {
    const ids: string[] = [];
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await supabase.from("sale_reset_tombstones")
        .select("sale_id").eq("organization_id", orgId).order("sale_id").range(offset, offset + 499);
      // During rollout the app may deploy before the migration reaches a
      // project. Keep ordinary sync working until reset markers are present.
      if (error?.code === "PGRST205" || error?.code === "42P01") break;
      if (error) throw error;
      ids.push(...(data ?? []).map((row: { sale_id: string }) => row.sale_id));
      if (!data || data.length < 500) break;
    }
    ids.push(...await this.findOrphanedSaleIds(orgId, supabase));
    if (!ids.length) return false;
    const reset = new Set(ids);
    const db = await getDB();
    const tx = db.transaction(["sales", "sale_items", "sync_queue", "pending_receipts"], "readwrite");
    const sales = await tx.objectStore("sales").getAll();
    const saleItems = await tx.objectStore("sale_items").getAll();
    const queued = await tx.objectStore("sync_queue").getAll() as SyncQueueRecord[];
    const timestamps = new Set<string>();
    for (const sale of sales) {
      if (!reset.has(sale.id) || sale.organization_id !== orgId) continue;
      timestamps.add(String(sale.created_at));
      await tx.objectStore("sales").delete(sale.id);
    }
    for (const item of saleItems) {
      if (reset.has(item.sale_id)) await tx.objectStore("sale_items").delete(item.id);
    }
    let changed = false;
    for (const item of queued) {
      if (item.table_name === "sales" && reset.has(item.record_id)) {
        timestamps.add(String(item.payload.created_at));
        await tx.objectStore("sync_queue").delete(item.id);
        changed = true;
      } else if (
        (item.table_name === "sale_items" || item.table_name === "sale_stock") &&
        reset.has(String(item.payload.sale_id))
      ) {
        await tx.objectStore("sync_queue").delete(item.id);
        changed = true;
      }
    }
    for (const item of queued) {
      if (item.table_name !== "inventory" || item.operation !== "UPDATE" || item.stock_sync) continue;
      const timestamp = String(item.payload.original_device_timestamp ?? item.payload.updated_at ?? "");
      if (!timestamps.has(timestamp)) continue;
      await tx.objectStore("sync_queue").delete(item.id);
      changed = true;
    }
    for (const receipt of await tx.objectStore("pending_receipts").getAll()) {
      if (reset.has(receipt.sale_id)) await tx.objectStore("pending_receipts").delete(receipt.id);
    }
    await tx.done;
    return changed || sales.some((sale: { id: string; organization_id: string }) => reset.has(sale.id) && sale.organization_id === orgId);
  }

  private async findOrphanedSaleIds(orgId: string, supabase: ReturnType<typeof createClient>): Promise<string[]> {
    const db = await getDB();
    const failedStock = (await db.getAll("sync_queue") as SyncQueueRecord[])
      .filter((item) => item.table_name === "inventory" && item.operation === "UPDATE" && !item.stock_sync
        && (item.status === "failed" || item.status === "pending")
        && /Stock change must match an unreconciled cashier sale/.test(item.error ?? ""));
    if (!failedStock.length) return [];
    const sales = await db.getAll("sales");
    const queue = await db.getAllFromIndex("sync_queue", "by-table", "sales") as SyncQueueRecord[];
    const reset: string[] = [];
    const timestamps = new Set(failedStock.map((item) => String(item.payload.original_device_timestamp ?? item.payload.updated_at ?? "")));
    for (const sale of sales) {
      if (sale.organization_id !== orgId) continue;
      if (!timestamps.has(String(sale.created_at))) continue;
      const parent = queue.find((item) => item.record_id === sale.id && item.operation === "INSERT");
      if (parent && parent.status !== "synced") continue;
      const { data, error } = await supabase.from("sales").select("id")
        .eq("id", sale.id).eq("organization_id", orgId).maybeSingle();
      if (error) throw error;
      if (!data) reset.push(sale.id);
    }
    return reset;
  }

  private async pushChanges() {
    const stockDB = await getDB();
    // An interrupted PATCH may have committed remotely. Never blindly resend
    // it on restart: preserve the entry and ask for a stock check instead.
    const recovery = stockDB.transaction("sync_queue", "readwrite");
    const interrupted = await recovery.store.index("by-status").getAll("syncing") as SyncQueueRecord[];
    for (const entry of interrupted) {
      if (entry.table_name === "inventory" && entry.stock_sync && !this.activeStockWrites.has(entry.id)) {
        await recovery.store.put({ ...entry, status: "pending", stock_sync: {
          ...entry.stock_sync, review_reason: "interrupted_write",
        } });
      }
      // Warehouse creates verify exact duplicates. An interrupted create can
      // safely resume without replacing the location if it was already saved.
      if (entry.table_name === "warehouses" && entry.operation === "INSERT") {
        await recovery.store.put({ ...entry, status: "pending" });
      }
    }
    await recovery.done;
    const pendingItems = await getPendingSyncItems();
    // IndexedDB returns UUID key order, not insertion/dependency order.
    // Preserve the relative order of existing operations; send PO parents first.
    pendingItems.sort(
      (a, b) =>
        Number(b.table_name === "purchase_orders") -
        Number(a.table_name === "purchase_orders"),
    );
    // Vendor parents precede their items and mirrored sales as well.
    pendingItems.sort(
      (a, b) =>
        Number(b.table_name === "vendor_transactions") -
        Number(a.table_name === "vendor_transactions"),
    );
    const dependencyOrder: Record<string, number> = { import_batches: -2, import_commands: -1, warehouses: 0, categories: 0, products: 1, purchase_orders: 2, stock_receipts: 3, vendor_transactions: 4, sales: 5, sale_items: 6, sale_stock: 7, inventory: 8, inventory_movements: 9, product_images: 10 };
    pendingItems.sort((a, b) => (dependencyOrder[a.table_name] ?? 4) - (dependencyOrder[b.table_name] ?? 4));
    if (pendingItems.length === 0) return;

    const supabase = createClient();
    const db = await getDB();
    const thisSaleSynced = new Set<string>();
    const thisLineSynced = new Set<string>();
    const failedDependencies = await db.getAllFromIndex("sync_queue", "by-status", "failed") as SyncQueueRecord[];

    for (const queuedItem of pendingItems) {
      if (queuedItem.table_name === "products" && queuedItem.payload.category_id) {
        const category = await db.getAllFromIndex("sync_queue", "by-queue-key", ["categories", String(queuedItem.payload.category_id), "INSERT"]) as SyncQueueRecord[];
        if (category.some(parent => parent.status !== "synced")) continue;
      }
      if (["inventory", "inventory_movements", "stock_receipts"].includes(queuedItem.table_name)) {
        const productId = String(queuedItem.payload.product_id || queuedItem.payload.p_product_id || "");
        const warehouseId = String(queuedItem.payload.warehouse_id || queuedItem.payload.p_warehouse_id || "");
        const parents = [
          ...(await db.getAllFromIndex("sync_queue", "by-queue-key", ["products", productId, "INSERT"]) as SyncQueueRecord[]),
          ...(await db.getAllFromIndex("sync_queue", "by-queue-key", ["warehouses", warehouseId, "INSERT"]) as SyncQueueRecord[]),
        ];
        if (parents.some(parent => parent.status !== "synced")) continue;
      }
      if (queuedItem.table_name === "product_images") {
        const parents = await db.getAllFromIndex("sync_queue", "by-queue-key", ["products", String(queuedItem.payload.product_id), "INSERT"]) as SyncQueueRecord[];
        if (parents.some(parent => parent.status !== "synced")) continue;
      }
      // A sale's lines and stock change must wait until the parent exists on
      // the server. Keep them pending when a schema or policy error rejects it.
      if (queuedItem.table_name === "sale_items") {
        const parents = await db.getAllFromIndex("sync_queue", "by-queue-key", ["sales", String(queuedItem.payload.sale_id), "INSERT"]) as SyncQueueRecord[];
        if (parents.some(parent => parent.status !== "synced")) continue;
      }
      if (queuedItem.table_name === "sale_stock") {
        const saleId = String(queuedItem.payload.sale_id);
        const parents = await db.getAllFromIndex("sync_queue", "by-queue-key", ["sales", saleId, "INSERT"]) as SyncQueueRecord[];
        if (parents.some(parent => parent.status !== "synced")) continue;
        let awaitingItem = false;
        for (const itemId of queuedItem.payload.item_ids as string[]) {
          const lines = await db.getAllFromIndex("sync_queue", "by-queue-key", ["sale_items", itemId, "INSERT"]) as SyncQueueRecord[];
          if (lines.some(line => line.status !== "synced")) { awaitingItem = true; break; }
        }
        if (awaitingItem) continue;
      }
      if (queuedItem.table_name === "inventory" && queuedItem.operation === "UPDATE" && !queuedItem.stock_sync) {
        const timestamp = String(queuedItem.payload.original_device_timestamp ?? queuedItem.payload.updated_at ?? "");
        const dependencies = [...pendingItems, ...failedDependencies];
        const sales = dependencies.filter(candidate => candidate.table_name === "sales" && candidate.operation === "INSERT" && candidate.payload.created_at === timestamp);
        if (sales.some(sale => !thisSaleSynced.has(sale.record_id))) continue;
        const saleIds = new Set(sales.map(sale => sale.record_id));
        const lines = dependencies.filter(candidate => candidate.table_name === "sale_items" && saleIds.has(String(candidate.payload.sale_id)));
        if (lines.some(line => !thisLineSynced.has(line.record_id))) continue;
      }
      if (queuedItem.table_name === "import_commands") {
        const parents = await db.getAllFromIndex("sync_queue", "by-queue-key", ["import_batches", queuedItem.payload.batch, "INSERT"]) as SyncQueueRecord[];
        if (parents.some(parent => parent.status !== "synced")) continue;
      }
      if (queuedItem.table_name === "inventory" && queuedItem.operation === "UPDATE" && queuedItem.stock_sync) {
        await this.syncVendorStock(queuedItem.id, supabase);
        continue;
      }
      let item = queuedItem;
      if (item.table_name === "inventory" && item.operation === "UPDATE") {
        // A vendor may refresh a pending payload after this flush took its
        // snapshot. Read and claim it atomically before sending that payload.
        const tx = db.transaction("sync_queue", "readwrite");
        const current = (await tx.store.get(item.id)) as
          | SyncQueueRecord
          | undefined;
        if (!current || current.status !== "pending") {
          await tx.done;
          continue;
        }
        item = current;
        await tx.store.put({ ...current, status: "syncing" });
        await tx.done;
      }
      const vendorId =
        item.table_name === "vendor_transaction_items"
          ? item.payload.vendor_transaction_id
          : item.table_name === "sales" &&
              String(item.payload.invoice_number).startsWith("VENDOR-") &&
              String(item.payload.notes).startsWith("Vendor transaction ")
            ? String(item.payload.notes).slice("Vendor transaction ".length)
            : null;
      if (vendorId) {
        const parents = (await db.getAllFromIndex(
          "sync_queue",
          "by-queue-key",
          ["vendor_transactions", vendorId, "INSERT"],
        )) as SyncQueueRecord[];
        if (parents.some((parent) => parent.status !== "synced")) continue;
      }
      if (item.table_name === "purchase_order_items") {
        const parents = (await db.getAllFromIndex(
          "sync_queue",
          "by-queue-key",
          ["purchase_orders", item.payload.purchase_order_id, "INSERT"],
        )) as SyncQueueRecord[];
        if (parents.some((parent) => parent.status !== "synced")) continue;
      }
      try {
        await db.put("sync_queue", { ...item, status: "syncing" });

        const { error } = await this.executeSyncOperation(supabase, item);
        if (error) throw error;

        await db.put("sync_queue", {
          ...item,
          status: "synced",
          synced_at: new Date().toISOString(),
        });
        if (item.table_name === "product_images") await db.delete("pending_product_images", item.record_id);
        if (item.table_name === "sales") thisSaleSynced.add(item.record_id);
        if (item.table_name === "sale_items") thisLineSynced.add(item.record_id);
      } catch (err) {
        const errMessage = err && typeof err === 'object' && 'message' in err ? String(err.message) : "Unknown error";
        if (/Could not find the function public\.receive_stock_at_cost/i.test(errMessage)) {
          await db.put("sync_queue", { ...item, status: "pending", error: "Server stock-receipt update is missing; queued receipt is safe and will retry after deployment." });
          break;
        }
        if (isAuthRetryableFetchError(err) || /failed to fetch|network request failed|load failed/i.test(errMessage)) {
          await db.put("sync_queue", { ...item, status: "pending", error: undefined });
          throw err;
        }
        const subscriptionBlocked = /Trial ended|active subscription|read.only/i.test(errMessage);
        const missingDevicePhoto = item.table_name === "product_images"
          && /Offline product photo is missing from this device/.test(errMessage);
        await db.put("sync_queue", {
          ...item,
          status: subscriptionBlocked ? "pending" : missingDevicePhoto || item.retry_count >= 3 ? "failed" : "pending",
          retry_count: subscriptionBlocked ? item.retry_count : item.retry_count + 1,
          error: errMessage,
        });
        if (subscriptionBlocked) break;
      }
    }
  }

  private async syncVendorStock(id: string, supabase: ReturnType<typeof createClient>) {
    const db = await getDB();
    const claim = db.transaction("sync_queue", "readwrite");
    const item = await claim.store.get(id) as SyncQueueRecord | undefined;
    if (!item || item.status !== "pending" || !item.stock_sync || item.stock_sync.review_reason) {
      await claim.done;
      return;
    }
    const metadata = { ...item.stock_sync };
    if (metadata.predecessor_id) {
      const predecessor = await claim.store.get(metadata.predecessor_id) as SyncQueueRecord | undefined;
      if (predecessor?.status === "synced" && predecessor.stock_sync?.confirmed_version) {
        metadata.expected_version = predecessor.stock_sync.confirmed_version;
        delete metadata.predecessor_id;
      } else if (predecessor && !predecessor.stock_sync?.review_reason &&
          (predecessor.status === "pending" || predecessor.status === "syncing")) {
        await claim.done;
        return;
      } else metadata.review_reason = "predecessor_needs_check";
    }
    if (!metadata.expected_version && !metadata.review_reason) metadata.review_reason = "missing_server_version";
    if (metadata.review_reason) {
      await claim.store.put({ ...item, stock_sync: metadata });
      await claim.done;
      return;
    }
    await claim.store.put({ ...item, status: "syncing", stock_sync: metadata });
    this.activeStockWrites.add(id);
    await claim.done;

    try {
      // Exact server string, including Postgres sub-millisecond precision.
      // Only quantity is changed: do not overwrite unrelated inventory fields.
      const { data, error } = await supabase.from("inventory")
        .update({ quantity: Number(item.payload.quantity) })
        .eq("id", item.record_id)
        .eq("organization_id", String(item.payload.organization_id))
        .eq("updated_at", metadata.expected_version!)
        .select("updated_at");
      const version = !error && data?.length === 1 ? data[0].updated_at : undefined;
      if (typeof version !== "string" || !version) {
        await db.put("sync_queue", { ...item, status: "pending", stock_sync: { ...metadata,
          review_reason: error ? "write_not_confirmed" : "server_stock_changed",
        } });
        return;
      }
      const finish = db.transaction(["sync_queue", "inventory"], "readwrite");
      void finish.done.catch(() => {});
      const queue = finish.objectStore("sync_queue");
      await queue.put({ ...item, status: "synced", synced_at: new Date().toISOString(),
        stock_sync: { ...metadata, confirmed_version: version } });
      const successors = await queue.index("by-queue-key").getAll(["inventory", item.record_id, "UPDATE"]) as SyncQueueRecord[];
      for (const successor of successors) {
        if (successor.stock_sync?.predecessor_id !== id) continue;
        await queue.put({ ...successor, stock_sync: { ...successor.stock_sync,
          predecessor_id: undefined, expected_version: version } });
      }
      const local = await finish.objectStore("inventory").get(item.record_id);
      if (local && local.updated_at === item.payload.updated_at && local.quantity === item.payload.quantity) {
        await finish.objectStore("inventory").put({ ...local, updated_at: version });
      }
      await finish.done;
    } catch {
      await db.put("sync_queue", { ...item, status: "pending", stock_sync: {
        ...metadata, review_reason: "write_not_confirmed",
      } });
    } finally {
      this.activeStockWrites.delete(id);
    }
  }

  /**
   * Conflict-resolution rule (formalized — NOT a naive full re-upload):
   *
   * 1. `sales` and `sale_items` are treated as APPEND-ONLY / immutable.
   *    A completed offline sale is a fact that already happened — it must
   *    never be silently dropped OR merged with a "conflicting" server
   *    version, because there is no legitimate concurrent edit to a sale
   *    record once created. We always INSERT (never UPDATE/overwrite) and
   *    let a duplicate-key insert on retry be treated as already-synced
   *    (idempotent by `id`), rather than upserting.
   *
   * 2. All other tables (`products`, `inventory`, `warehouses`,
   *    `categories`, etc.) use explicit LAST-WRITE-WINS BY TIMESTAMP for
   *    UPDATE operations: before overwriting the server row, we fetch its
   *    current `updated_at` and only apply the queued change if the
   *    client's `client_updated_at` (captured at the moment the change was
   *    queued — see addToSyncQueue) is strictly newer. If the server's
   *    version is newer (i.e. someone else's change — e.g. a different
   *    device/cashier for the same org — already landed while we were
   *    offline), we DROP our stale local write rather than clobber theirs,
   *    and instead let the subsequent pullData() refresh the local copy
   *    with the winning server version. This is why the business_owner
   *    dashboard intentionally shows a "last-synced" state while offline
   *    by design — it reflects the last state IT knows about, and
   *    reconciles to the server's winning version once back online.
   *
   * 3. Most other INSERT operations use upsert-by-id. Warehouse creates
   *    use insert and verify exact replays so a retry cannot undo a later
   *    edit to a location that reached the server before a timeout.
   */
  private async executeSyncOperation(
    supabase: ReturnType<typeof createClient>,
    item: SyncQueueRecord,
  ) {
    // Use type assertion to allow dynamic table name
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = supabase as any;
    if (item.table_name === "stock_receipts") {
      const procedure = item.payload.p_expiry_date ? "receive_expiring_stock_at_cost" : "receive_stock_at_cost";
      const result = await supabase.rpc(procedure, item.payload as unknown as {
        p_receipt_id: string; p_product_id: string; p_warehouse_id: string;
        p_quantity: number; p_unit_cost: number; p_notes?: string | null;
        p_expiry_date?: string; p_batch_number?: string | null;
      });
      if (!result.error) {
        const db = await getDB();
        const product = await db.get("products", String(item.payload.p_product_id));
        if (product) await db.put("products", { ...product, cost_price: Number(result.data) });
      }
      return result;
    }
    if (item.table_name === "product_images") {
      const db = await getDB();
      const image = await db.get("pending_product_images", item.record_id) as { blob: Blob; path: string; content_type: string } | undefined;
      if (!image) return { error: new Error("Offline product photo is missing from this device. Open the product on this device, replace its photo, and save it again") };
      const upload = await supabase.storage.from("product-images").upload(image.path, image.blob, { contentType: image.content_type, upsert: false });
      if (upload.error && String(upload.error.statusCode) !== "409") return upload;
      const url = supabase.storage.from("product-images").getPublicUrl(image.path).data.publicUrl;
      const updated = await supabase.from("products").update({ image_url: url }).eq("id", String(item.payload.product_id)).select("id").single();
      if (!updated.error) {
        const product = await db.get("products", String(item.payload.product_id));
        if (product) await db.put("products", { ...product, image_url: url });
      }
      return updated;
    }
    if (item.table_name === "sale_stock") {
      return client.rpc("apply_sale_stock", { p_sale_id: item.payload.sale_id });
    }
    if (item.table_name === "import_commands") {
      const { batch, row_index, row_data, duplicate_mode, warehouse, proposed_id } = item.payload;
      const result = await client.rpc("apply_import_row", { batch, row_index, row_data, duplicate_mode, warehouse, proposed_id });
      if (!result.error) {
        const db = await getDB();
        const row = result.data;
        const tx = db.transaction(["app_meta", "products", "suppliers", "inventory"], "readwrite");
        await tx.objectStore("app_meta").put({ ...row, id: `import-result:${batch}:${row_index}`, batch_id: batch });
        if (["products", "suppliers"].includes(row.target_type)) {
          const store = tx.objectStore(row.target_type);
          const local = await store.get(proposed_id as string);
          if (local?.import_batch_id === batch) {
            if (row.outcome === "error" || row.entity_id !== proposed_id || row.outcome === "skip") {
              if (item.payload.local_before) await store.put(item.payload.local_before);
              else await store.delete(proposed_id as string);
              const inventoryId = (row_data as Record<string, unknown>).inventory_id;
              if (inventoryId) {
                const inventory = await tx.objectStore("inventory").get(inventoryId as string);
                if (inventory?.import_batch_id === batch) await tx.objectStore("inventory").delete(inventoryId as string);
              }
            } else if (row.after_values) await store.put(row.after_values);
          }
        }
        await tx.done;
      }
      return result;
    }
    // `synced` is a local IndexedDB marker; it is not a column on the
    // Supabase sales table and must never be sent through the Data API.
    const { synced: _localSynced, ...serverPayload } = item.payload;
    delete serverPayload.checkout_payload_signature;
    if (["sales", "sale_items", "inventory", "inventory_movements", "purchase_orders", "vendor_transactions", "products"].includes(item.table_name)) {
      serverPayload.original_device_timestamp = item.payload.updated_at || item.payload.created_at || item.created_at;
    }

    const isAppendOnly =
      item.table_name === "sales" ||
      item.table_name === "sale_items" ||
      item.table_name === "purchase_orders" ||
      item.table_name === "purchase_order_items" ||
      item.table_name === "vendor_transactions" ||
      item.table_name === "vendor_transaction_items";
    const isVendorInsert =
      item.table_name === "vendor_transactions" ||
      item.table_name === "vendor_transaction_items" ||
      (item.table_name === "sales" &&
        String(item.payload.invoice_number).startsWith("VENDOR-") &&
        String(item.payload.notes).startsWith("Vendor transaction "));

    switch (item.operation) {
      case "INSERT":
        if (item.table_name === "warehouses") {
          await syncWarehouseInsert(supabase, item);
          return { error: null };
        }
        if (isVendorInsert || item.table_name === "sales" || item.table_name === "sale_items" || item.table_name === "import_batches") {
          return client.from(item.table_name).upsert(serverPayload, {
            onConflict: "id",
            ignoreDuplicates: true,
          });
        }
        // A retried draft must never reset an order already sent/received online.
        if (
          item.table_name === "purchase_orders" ||
          item.table_name === "purchase_order_items"
        ) {
          return client.from(item.table_name).upsert(serverPayload, {
            onConflict: "id",
            ignoreDuplicates: true,
          });
        }
        // Append-only tables and fresh inserts both upsert-by-id, which is
        // idempotent on retry — the difference for append-only tables is
        // simply that they are NEVER reached via the 'UPDATE' branch below.
        return client
          .from(item.table_name)
          .upsert(serverPayload, { onConflict: "id" });

      case "UPDATE": {
        if (isAppendOnly) {
          // Should not normally happen (sales/sale_items are only ever
          // queued as INSERT — see persistOfflineSale), but guard anyway:
          // never let an "UPDATE" mutate an immutable sales record.
          return { error: null };
        }

        // Last-write-wins by timestamp: only overwrite if our queued
        // change is newer than what's currently on the server.
        const { data: serverRow, error: fetchErr } = await client
          .from(item.table_name)
          .select("updated_at")
          .eq("id", item.record_id)
          .maybeSingle();

        if (fetchErr) return { error: fetchErr };

        if (serverRow && isTimestampNewer(serverRow.updated_at, item.client_updated_at)) {
          // The server already has a newer version (a concurrent change
          // from another device/cashier) — drop our stale local write
          // instead of overwriting it. Not an error: the sync is
          // considered successful, just superseded.
          console.info(
            `[sync] Dropping stale local UPDATE for ${item.table_name}:${item.record_id} ` +
              `(server updated_at=${serverRow.updated_at} is newer than local client_updated_at=${item.client_updated_at})`,
          );
          return { error: null };
        }

        if (item.table_name === "inventory") {
          if (!serverRow) return { error: new Error("Inventory missing on server; review stock before syncing") };
          return client.from(item.table_name).update(serverPayload).eq("id", item.record_id);
        }
        return client
          .from(item.table_name)
          .upsert(serverPayload, { onConflict: "id" })
          .eq("id", item.record_id);
      }

      case "DELETE":
        return client.from(item.table_name).delete().eq("id", item.record_id);

      default:
        return { error: new Error("Unknown operation") };
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async pullRows(client: any, table: string, orgId: string, since?: string) {
    const rows = [];
    for (let offset = 0; ; offset += 500) {
      let query = client.from(table).select('*').eq('organization_id', orgId);
      if (since) query = query.gte('updated_at', since);
      const { data, error } = await query.order('id').range(offset, offset + 499);
      if (error) throw error;
      rows.push(...(data ?? []));
      if (!data || data.length < 500) return rows;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async pullData(orgId: string, supabase: any) {
    const lastSync = this.state.lastSync;
    const since = lastSync ? lastSync.toISOString() : "1970-01-01T00:00:00Z";

    const products = await this.pullRows(supabase, "products", orgId, since);

    if (products?.length) {
      const db = await getDB();
      for (const row of products) {
        const pending = [
          ...(await db.getAllFromIndex("sync_queue", "by-queue-key", ["products", row.id, "INSERT"]) as SyncQueueRecord[]),
          ...(await db.getAllFromIndex("sync_queue", "by-queue-key", ["products", row.id, "UPDATE"]) as SyncQueueRecord[]),
        ];
        if (pending.some(entry => entry.status !== "synced")) continue;
        await db.put("products", row);
      }
    }

    const inventory = await this.pullRows(supabase, "inventory", orgId, since);

    if (inventory?.length) {
      const db = await getDB();
      for (const row of inventory) {
        const tx = db.transaction(["inventory", "sync_queue"], "readwrite");
        const queue = tx.objectStore("sync_queue").index("by-queue-key");
        const entries = [
          ...(await queue.getAll(["inventory", row.id, "UPDATE"]) as SyncQueueRecord[]),
          ...(await queue.getAll(["inventory", row.id, "INSERT"]) as SyncQueueRecord[]),
        ];
        if (!entries.some((entry) => entry.status !== "synced")) await tx.objectStore("inventory").put(row);
        await tx.done;
      }
    }

    const warehouses = await this.pullRows(supabase, "warehouses", orgId);

    if (warehouses?.length) {
      const db = await getDB();
      for (const row of warehouses) {
        const pending = [
          ...(await db.getAllFromIndex("sync_queue", "by-queue-key", ["warehouses", row.id, "INSERT"]) as SyncQueueRecord[]),
          ...(await db.getAllFromIndex("sync_queue", "by-queue-key", ["warehouses", row.id, "UPDATE"]) as SyncQueueRecord[]),
        ];
        if (pending.some(entry => entry.status !== "synced")) continue;
        await db.put("warehouses", row);
      }
    }

    const categories = await this.pullRows(supabase, "categories", orgId);

    if (categories?.length) {
      await saveToOfflineDB("categories", categories);
    }
    await this.pullPurchaseOrders(orgId, supabase);
    await this.pullVendorTransactions(orgId, supabase);
  }

  // Full paginated snapshots: items have no updated_at column. Never replace
  // local drafts whose creation is still pending, syncing, or failed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async pullPurchaseOrders(orgId: string, supabase: any = createClient()) {
    const db = await getDB();
    for (const table of [
      "suppliers",
      "purchase_orders",
      "purchase_order_items",
    ] as const) {
      for (let offset = 0; ; offset += 500) {
        let query = supabase
          .from(table)
          .select(
            table === "purchase_order_items"
              ? "*, purchase_orders!inner(organization_id)"
              : table === "purchase_orders"
                ? "*, creator:users!purchase_orders_created_by_fkey(full_name), receiver:users!purchase_orders_received_by_fkey(full_name)"
                : "*",
          );
        query = query.eq(
          table === "purchase_order_items"
            ? "purchase_orders.organization_id"
            : "organization_id",
          orgId,
        );
        const { data, error } = await query
          .order("id")
          .range(offset, offset + 499);
        if (error) throw error;
        for (const row of data ?? []) {
          const tx = db.transaction([table, "sync_queue"], "readwrite");
          const pending = (await tx.objectStore("sync_queue").index("by-queue-key").getAll([table, row.id, "INSERT"])) as SyncQueueRecord[];
          const { purchase_orders: _join, ...record } = row;
          if (!pending.some((entry) => entry.status !== "synced")) await tx.objectStore(table).put({ ...record, synced: true });
          await tx.done;
        }
        if (!data || data.length < 500) break;
      }
    }
  }

  // Vendor-only snapshots keep POS sales and PO cache behavior unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async pullVendorTransactions(orgId: string, supabase: any = createClient()) {
    const db = await getDB();
    for (const table of [
      "vendor_transactions",
      "vendor_transaction_items",
      "sales",
    ] as const) {
      for (let offset = 0; ; offset += 500) {
        let query = supabase
          .from(table)
          .select(
            table === "vendor_transaction_items"
              ? "*, vendor_transactions!inner(organization_id)"
              : table === "vendor_transactions"
                ? "*, creator:users(full_name)"
                : "*",
          );
        query = query.eq(
          table === "vendor_transaction_items"
            ? "vendor_transactions.organization_id"
            : "organization_id",
          orgId,
        );
        if (table === "sales")
          query = query.like("notes", "Vendor transaction %");
        const { data, error } = await query
          .order("id")
          .range(offset, offset + 499);
        if (error) throw error;
        for (const row of data ?? []) {
          const tx = db.transaction([table, "sync_queue"], "readwrite");
          const pending = (await tx.objectStore("sync_queue").index("by-queue-key").getAll([table, row.id, "INSERT"])) as SyncQueueRecord[];
          const { vendor_transactions: _join, ...record } = row;
          if (!pending.some((entry) => entry.status !== "synced")) await tx.objectStore(table).put({ ...record, synced: true });
          await tx.done;
        }
        if (!data || data.length < 500) break;
      }
    }
  }

  async getPendingCount(): Promise<number> {
    const items = await getPendingSyncItems();
    const failed = await (await getDB()).getAllFromIndex("sync_queue", "by-status", "failed");
    return items.length + failed.length;
  }
}

export const syncEngine =
  typeof window !== "undefined" ? new SyncEngine() : null;

export function useSyncEngine() {
  return syncEngine;
}
