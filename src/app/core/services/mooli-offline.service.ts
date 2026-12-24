import { Injectable, computed, signal } from '@angular/core';
import { Subject, firstValueFrom, timeout } from 'rxjs';

import { ApiResponse } from '../../shared/models/api-response.model';
import {
  Appointment,
  CreateSalePayload,
  Sale,
  SaleItem,
  Sale as CreateSaleResponseSale,
  CreateSalesReturnPayload,
  Patient,
  Prescription,
  SalesReturn,
} from '../../shared/models/hospital.model';
import {
  matchSaleLineIndex,
  remainingQtyForSaleLines,
} from '../../shared/utils/pharmacy-return-lines.util';
import {
  sanitizeSalePayload,
  sanitizeSalesReturnPayload,
} from '../../shared/utils/pos-sync-payload.util';
import {
  alignedReturnTotal,
  cappedReturnRefund,
  recoveryClientReturnId,
  remainingPaidAfterReturns,
  shortfallReturnItems,
} from '../../shared/utils/pos-sale-recovery.util';
import { isDesktopApiUnreachable, isHisaarDesktop } from '../desktop/desktop-bridge';
import { BackendService } from './backend.service';

export type MooliOfflineEntity =
  | 'patient'
  | 'appointment'
  | 'prescription'
  | 'sale'
  | 'sale_reconcile'
  | 'sales_return'
  | 'appointment_fee';
export type MooliOfflineOperation = 'create' | 'update' | 'status';
export type MooliOfflineStatus = 'queued' | 'syncing' | 'failed';

export interface MooliQueuedWork<TPayload = Record<string, unknown>> {
  id: string;
  entity: MooliOfflineEntity;
  operation: MooliOfflineOperation;
  localId?: string;
  targetId?: string;
  createdAt: string;
  payload: TPayload;
  status: MooliOfflineStatus;
  error?: string;
  /** Stable HTTP idempotency key reused on every sync attempt. */
  idempotencyKey?: string;
  meta?: Record<string, unknown>;
}

export interface MooliSyncResult {
  syncedCount: number;
  failedCount: number;
  errors?: string[];
  unreachable?: boolean;
}

const SERVER_UNREACHABLE =
  'Pharmacy server is unreachable. Queued bills stay on this counter.';

export interface MooliSaleSyncResult {
  synced: boolean;
  invoiceNo: string | null;
  error: string | null;
  localOnly?: boolean;
}

interface MooliOfflineDatabase extends IDBDatabase {}

@Injectable({ providedIn: 'root' })
export class MooliOfflineService {
  private static readonly DB_NAME = 'mooli-offline-workspace';
  private static readonly DB_VERSION = 1;
  private static readonly KV_STORE = 'kv';
  private static readonly OUTBOX_STORE = 'outbox';

  private readonly onlineSignal = signal(this.readOnline());
  private readonly syncingSignal = signal(false);
  private readonly pendingCountSignal = signal(0);
  private readonly failedCountSignal = signal(0);
  private readonly dbPromise: Promise<MooliOfflineDatabase | null>;

  readonly online = computed(() => this.onlineSignal());
  readonly syncing = computed(() => this.syncingSignal());
  readonly pendingCount = computed(() => this.pendingCountSignal());
  readonly failedCount = computed(() => this.failedCountSignal());
  readonly statusLabel = computed(() => {
    if (!this.online()) {
      return this.pendingCount() > 0 ? `Offline - ${this.pendingCount()} pending` : 'Offline';
    }

    if (this.syncing()) {
      return 'Syncing';
    }

    if (this.failedCount() > 0) {
      return `Online - ${this.failedCount()} retry`;
    }

    return this.pendingCount() > 0 ? `Online - ${this.pendingCount()} pending` : 'Online';
  });
  readonly statusTone = computed(() => {
    if (!this.online()) return 'offline';
    if (this.syncing()) return 'syncing';
    if (this.failedCount() > 0) return 'failed';
    return 'online';
  });

  private readonly syncCompletedSubject = new Subject<MooliSyncResult>();
  readonly syncCompleted$ = this.syncCompletedSubject.asObservable();

  /** Serializes sync runs so one sale is never submitted twice at the same time. */
  private syncChain: Promise<unknown> = Promise.resolve();
  private retrySequence = 0;
  private readonly activeEntries = new Map<string, Promise<void>>();

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.syncChain.then(task, task);
    this.syncChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Fresh key per retry so an earlier failed or unfinished request cannot be replayed. */
  private retryIdempotencyKey(entry: MooliQueuedWork): string {
    const base = entry.idempotencyKey || entry.id;
    if (entry.status !== 'failed') {
      return base;
    }
    this.retrySequence += 1;
    return `${base}:retry:${Date.now()}:${this.retrySequence}`;
  }

  /** On desktop, product API health beats Wi‑Fi alone. */
  private readOnline(): boolean {
    if (typeof navigator === 'undefined') return true;
    if (isHisaarDesktop() && isDesktopApiUnreachable('HMS')) return false;
    return navigator.onLine;
  }

  constructor(private backend: BackendService) {
    this.dbPromise = this.openDatabase();

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
      window.addEventListener('offline', this.handleOffline);
      window.setInterval(() => {
        if (!this.readOnline()) {
          this.onlineSignal.set(false);
          return;
        }
        void this.probeApiReachable();
      }, 15000);
    }

    void this.refreshCounts();
  }

  cacheKey(prefix: string, ...parts: Array<string | number | null | undefined>): string {
    return [prefix, this.scopeKey(), ...parts.map((part) => part || 'all')].join(':');
  }

  scopeKey(): string {
    const user = this.currentUser();
    return `${user?.hospitalId || user?.companyId || 'tenant'}:${user?._id || 'user'}`;
  }

  /** Store-level key so every cashier on this PC shares one POS bill sequence. */
  storeScopeKey(): string {
    const user = this.currentUser();
    return `${user?.hospitalId || user?.companyId || 'tenant'}`;
  }

  buildLocalId(prefix: MooliOfflineEntity): string {
    return `local-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  buildClientId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `cid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  buildIdempotencyKey(seed?: string): string {
    return seed || this.buildClientId();
  }

  private billSeqChain: Promise<unknown> = Promise.resolve();

  /** Stable receipt number. It stays the same after the sale syncs to the server. */
  private counterBillSeqKey(storeId: string): string {
    return ['pos-bill-seq', this.storeScopeKey(), storeId || 'store'].join(':');
  }

  async seedCounterBillSeq(storeId: string, serverMax: number): Promise<void> {
    const key = this.counterBillSeqKey(storeId);
    const current = Number(await this.readCachedValue<number>(key, 0)) || 0;
    const nextFloor = Math.max(current, Math.max(0, Math.floor(Number(serverMax) || 0)));
    if (nextFloor !== current) {
      await this.cacheValue(key, nextFloor);
    }
  }

  async nextCounterBillNo(storeId: string): Promise<string> {
    const run = this.billSeqChain.then(async () => {
      const key = this.counterBillSeqKey(storeId);
      const legacyKey = this.cacheKey('pos-bill-seq', storeId || 'store');
      let current = Math.max(
        Number(await this.readCachedValue<number>(key, 0)) || 0,
        Number(await this.readCachedValue<number>(legacyKey, 0)) || 0,
      );
      if (current === 0 && this.online() && storeId) {
        try {
          const remote = await firstValueFrom(this.backend.getMaxCounterBillSeq(storeId));
          current = Math.max(current, Number(remote?.maxSeq || 0));
        } catch {
          // Keep the local sequence if the server max cannot be read.
        }
      }
      const next = current + 1;
      await this.cacheValue(key, next);
      return `POS-${String(next).padStart(6, '0')}`;
    });
    this.billSeqChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  shouldQueue(error?: unknown): boolean {
    const status = Number((error as { status?: number } | null)?.status ?? -1);
    return !this.online() || status === 0;
  }

  async cacheValue<T>(key: string, value: T): Promise<void> {
    await this.putValue(MooliOfflineService.KV_STORE, value, key);
  }

  async readCachedValue<T>(key: string, fallback: T): Promise<T> {
    const value = await this.getValue<T>(MooliOfflineService.KV_STORE, key);
    return value ?? fallback;
  }

  async mergeCachedList<T extends { _id?: string }>(key: string, items: T[]): Promise<T[]> {
    const existing = await this.readCachedValue<T[]>(key, []);
    const map = new Map<string, T>();
    [...existing, ...items].forEach((item) => {
      if (item?._id) {
        map.set(item._id, item);
      }
    });
    const merged = Array.from(map.values());
    await this.cacheValue(key, merged);
    return merged;
  }

  async enqueueWork<TPayload>(
    entry: Omit<MooliQueuedWork<TPayload>, 'createdAt' | 'status'> & {
      createdAt?: string;
      status?: MooliOfflineStatus;
    },
  ): Promise<MooliQueuedWork<TPayload>> {
    const queued: MooliQueuedWork<TPayload> = {
      ...entry,
      createdAt: entry.createdAt || new Date().toISOString(),
      status: entry.status || 'queued',
      idempotencyKey: entry.idempotencyKey || this.buildIdempotencyKey(entry.id),
    };
    await this.putValue(MooliOfflineService.OUTBOX_STORE, queued);
    await this.refreshCounts();
    return queued;
  }

  /** Pending qty deltas from unsynced sales (−) and sales returns (+) for a store. */
  async pendingStockDeltaByProduct(storeId: string): Promise<Map<string, number>> {
    const { products } = await this.pendingStockDeltas(storeId);
    return products;
  }

  /** Product + lot-level pending deltas for local-first POS stock. */
  async pendingStockDeltas(
    storeId: string,
  ): Promise<{ products: Map<string, number>; lots: Map<string, number> }> {
    const products = new Map<string, number>();
    const lots = new Map<string, number>();
    const entries = await this.getQueuedWork();
    for (const entry of entries) {
      if (entry.entity === 'sale') {
        const payload = entry.payload as unknown as CreateSalePayload;
        if (String(payload.storeId || '') !== String(storeId)) {
          continue;
        }
        // A mapped sale is already in the server catalog. Counting it again
        // would subtract the same qty twice after a live stock reload.
        if (entry.localId && (await this.getSyncedRemoteId(entry.localId))) {
          continue;
        }
        for (const item of payload.items || []) {
          const productId = String(item.productId || '');
          const qty = Number(item.qty || 0);
          if (!productId || !qty) {
            continue;
          }
          products.set(productId, (products.get(productId) || 0) - qty);
          const lotId = String(item.lotId || '').trim();
          if (lotId) {
            const lotKey = `${productId}:${lotId}`;
            lots.set(lotKey, (lots.get(lotKey) || 0) - qty);
          }
        }
      }
      if (entry.entity === 'sales_return') {
        const payload = entry.payload as unknown as CreateSalesReturnPayload;
        const metaStoreId = String(entry.meta?.['storeId'] || '');
        if (metaStoreId && metaStoreId !== String(storeId)) {
          continue;
        }
        for (const item of payload.items || []) {
          const productId = String(item.productId || '');
          const qty = Number(item.qty || 0);
          if (!productId || !qty) {
            continue;
          }
          products.set(productId, (products.get(productId) || 0) + qty);
          const lotId = String(
            (item as { lotId?: string }).lotId ||
              (entry.meta?.['lotByProduct'] as Record<string, string> | undefined)?.[productId] ||
              '',
          ).trim();
          if (lotId) {
            const lotKey = `${productId}:${lotId}`;
            lots.set(lotKey, (lots.get(lotKey) || 0) + qty);
          }
        }
      }
    }
    return { products, lots };
  }

  async getQueuedWork(entity?: MooliOfflineEntity): Promise<MooliQueuedWork[]> {
    const entries = await this.getAllValues<MooliQueuedWork>(MooliOfflineService.OUTBOX_STORE);
    return entries
      .filter((entry) => !entity || entry.entity === entity)
      .sort((first, second) => first.createdAt.localeCompare(second.createdAt));
  }

  async removeQueuedWork(id: string): Promise<void> {
    await this.deleteValue(MooliOfflineService.OUTBOX_STORE, id);
    await this.refreshCounts();
  }

  async getSyncedRemoteId(localId: string): Promise<string | null> {
    if (!localId.startsWith('local-')) {
      return localId;
    }

    return this.readCachedValue<string | null>(this.idMapKey(localId), null);
  }

  async probeApiReachable(): Promise<boolean> {
    if (!this.readOnline()) {
      this.onlineSignal.set(false);
      return false;
    }
    try {
      await firstValueFrom(this.backend.getHealth().pipe(timeout(4000)));
      this.onlineSignal.set(true);
      return true;
    } catch (error) {
      const status = Number((error as { status?: number } | null)?.status ?? 0);
      // Any HTTP response means the pharmacy server answered.
      if (status > 0 && status !== 502 && status !== 503 && status !== 504) {
        this.onlineSignal.set(true);
        return true;
      }
      this.onlineSignal.set(false);
      return false;
    }
  }

  async syncQueuedWork(options?: { includeFailed?: boolean }): Promise<MooliSyncResult> {
    return this.runExclusive(() => this.syncQueuedWorkNow(options));
  }

  /**
   * Push one queued sale immediately, without waiting behind older failed items.
   * Used by online checkout so the receipt can print the server invoice number.
   */
  async syncQueuedSale(id: string): Promise<MooliSaleSyncResult> {
    const entries = await this.getQueuedWork('sale');
    const entry = entries.find((item) => item.id === id || item.localId === id);
    if (!entry) {
      const invoiceNo = await this.readCachedValue<string | null>(this.invoiceMapKey(id), null);
      return { synced: Boolean(invoiceNo), invoiceNo, error: null };
    }

    const active = this.activeEntries.get(entry.id);
    if (active) {
      await active.catch(() => undefined);
      const invoiceNo = await this.readCachedValue<string | null>(this.invoiceMapKey(id), null);
      const remaining = (await this.getQueuedWork('sale')).find((item) => item.id === entry.id);
      return {
        synced: !remaining && Boolean(invoiceNo),
        invoiceNo,
        error: remaining?.error || null,
      };
    }

    if (!(await this.probeApiReachable())) {
      return { synced: false, invoiceNo: null, error: SERVER_UNREACHABLE };
    }

    let outcome: MooliSaleSyncResult = { synced: false, invoiceNo: null, error: null };
    const task = (async () => {
      try {
        await this.updateQueuedWork(entry.id, { status: 'syncing', error: undefined });
        const result = await this.syncSaleEntry(entry);
        if (result.localOnly) {
          // Desktop app accepted the sale into its own local outbox.
          await this.removeQueuedWork(entry.id);
          outcome = { synced: false, invoiceNo: null, error: null, localOnly: true };
          return;
        }
        await this.removeQueuedWork(entry.id);
        await this.syncNewlyQueuedReturns();
        outcome = { synced: true, invoiceNo: result.invoiceNo, error: null };
      } catch (error) {
        const message = this.errorMessage(error);
        const transient = this.isTransientSyncFailure(error);
        await this.updateQueuedWork(entry.id, {
          status: transient || !this.online() ? 'queued' : 'failed',
          error: this.isNetworkFailure(error) ? SERVER_UNREACHABLE : message,
        });
        outcome = {
          synced: false,
          invoiceNo: null,
          error: this.isNetworkFailure(error) ? SERVER_UNREACHABLE : message,
        };
      } finally {
        await this.refreshCounts();
      }
    })();

    this.activeEntries.set(entry.id, task);
    try {
      await task;
    } finally {
      this.activeEntries.delete(entry.id);
    }
    return outcome;
  }

  private async syncQueuedWorkNow(options?: { includeFailed?: boolean }): Promise<MooliSyncResult> {
    if (!(await this.probeApiReachable())) {
      const unreachable = {
        syncedCount: 0,
        failedCount: 0,
        errors: [SERVER_UNREACHABLE],
        unreachable: true,
      };
      this.syncCompletedSubject.next(unreachable);
      return unreachable;
    }

    const includeFailed = options?.includeFailed !== false;
    const entries = this.sortForSync(await this.getQueuedWork()).filter(
      (entry) => includeFailed || entry.status !== 'failed',
    );
    if (!entries.length) {
      await this.refreshCounts();
      const empty = { syncedCount: 0, failedCount: 0, errors: [] };
      this.syncCompletedSubject.next(empty);
      return empty;
    }

    this.syncingSignal.set(true);
    let syncedCount = 0;
    let failedCount = 0;
    let stoppedOffline = false;
    const errors: string[] = [];

    for (const original of entries) {
      const current = (await this.getQueuedWork()).find((item) => item.id === original.id);
      if (!current) {
        continue;
      }
      const entry = current;
      const active = this.activeEntries.get(entry.id);
      if (active) {
        await active.catch(() => undefined);
        continue;
      }
      let stopAfterOffline = false;
      const task = (async () => {
        await this.updateQueuedWork(entry.id, { status: 'syncing', error: undefined });
        try {
          if (entry.entity === 'sale') {
            const result = await this.syncSaleEntry(entry);
            if (result.localOnly) {
              // Desktop app accepted the sale into its own local outbox.
              await this.removeQueuedWork(entry.id);
              syncedCount += 1;
              return;
            }
          } else {
            await this.syncEntry(entry);
          }
          await this.removeQueuedWork(entry.id);
          syncedCount += 1;
        } catch (error) {
          const message = this.errorMessage(error);
          if (message.startsWith('Waiting for ')) {
            await this.updateQueuedWork(entry.id, { status: 'queued', error: message });
            return;
          }

          if (!this.online() || this.isNetworkFailure(error)) {
            await this.updateQueuedWork(entry.id, {
              status: 'queued',
              error: SERVER_UNREACHABLE,
            });
            errors.push(SERVER_UNREACHABLE);
            stopAfterOffline = true;
            return;
          }

          if (this.isIdempotencyInProgress(error)) {
            await this.updateQueuedWork(entry.id, {
              status: 'queued',
              error: message,
            });
            return;
          }

          failedCount += 1;
          errors.push(message);
          await this.updateQueuedWork(entry.id, {
            status: 'failed',
            error: message,
          });
        }
      })();

      this.activeEntries.set(entry.id, task);
      try {
        await task;
      } finally {
        this.activeEntries.delete(entry.id);
      }
      if (stopAfterOffline) {
        stoppedOffline = true;
        break;
      }
    }

    if (!stoppedOffline) {
      const extra = await this.syncNewlyQueuedReturns();
      syncedCount += extra.syncedCount;
      failedCount += extra.failedCount;
      errors.push(...extra.errors);
    }

    this.syncingSignal.set(false);
    await this.refreshCounts();
    const result = {
      syncedCount,
      failedCount,
      errors,
      unreachable: errors.includes(SERVER_UNREACHABLE) && failedCount === 0,
    };
    this.syncCompletedSubject.next(result);
    return result;
  }

  private readonly handleOnline = (): void => {
    void this.probeApiReachable().then((reachable) => {
      if (reachable) {
        void this.syncQueuedWork();
      }
    });
  };

  private readonly handleOffline = (): void => {
    this.onlineSignal.set(false);
  };

  private async syncEntry(entry: MooliQueuedWork): Promise<void> {
    if (entry.entity === 'patient') {
      await this.syncPatientEntry(entry);
      return;
    }

    if (entry.entity === 'appointment') {
      await this.syncAppointmentEntry(entry);
      return;
    }

    if (entry.entity === 'prescription') {
      await this.syncPrescriptionEntry(entry);
      return;
    }

    if (entry.entity === 'sale') {
      await this.syncSaleEntry(entry);
      return;
    }

    if (entry.entity === 'sale_reconcile') {
      await this.syncSaleReconcileEntry(entry);
      return;
    }

    if (entry.entity === 'sales_return') {
      await this.syncSalesReturnEntry(entry);
      return;
    }

    if (entry.entity === 'appointment_fee') {
      await this.syncAppointmentFeeEntry(entry);
    }
  }

  private async syncAppointmentFeeEntry(entry: MooliQueuedWork): Promise<void> {
    const payload = entry.payload as {
      appointmentId?: string;
      method?: string;
      collectedByChannel?: string;
    };
    const appointmentId = String(payload.appointmentId || entry.targetId || '').trim();
    if (!appointmentId) {
      throw new Error('Consultation fee is missing the appointment.');
    }
    try {
      await firstValueFrom(
        this.backend.collectAppointmentFee(appointmentId, {
          method: payload.method || 'cash',
          collectedByChannel: payload.collectedByChannel || 'pharmacy',
        }),
      );
    } catch (error) {
      const message = this.errorMessage(error).toLowerCase();
      if (message.includes('already') && message.includes('paid')) {
        return;
      }
      throw error;
    }
  }

  private async syncSaleEntry(
    entry: MooliQueuedWork,
  ): Promise<{ invoiceNo: string | null; localOnly: boolean }> {
    const payload = { ...(entry.payload as unknown as CreateSalePayload) };
    if (!payload.clientSaleId) {
      payload.clientSaleId = entry.localId || entry.id;
    }
    const metaSale = entry.meta?.['sale'] as { counterBillNo?: string; invoiceNo?: string } | undefined;
    if (!payload.counterBillNo) {
      payload.counterBillNo = metaSale?.counterBillNo || metaSale?.invoiceNo || undefined;
    }

    payload.patientId = await this.resolveOptionalLocalId(payload.patientId);
    payload.prescriptionId = await this.resolveOptionalLocalId(payload.prescriptionId);
    payload.customerId = await this.resolveOptionalLocalId(payload.customerId);
    payload.attributedDoctorId = await this.resolveOptionalLocalId(payload.attributedDoctorId);
    if (payload.encounterId) {
      payload.encounterId =
        payload.settlementMode === 'ENCOUNTER'
          ? await this.resolveRequiredId(String(payload.encounterId))
          : await this.resolveOptionalLocalId(payload.encounterId);
    }
    const sanitized = sanitizeSalePayload(payload);
    const saved = await this.findSavedSale(sanitized.clientSaleId);
    if (saved?._id) {
      await this.acceptSavedSale(entry, sanitized, saved);
      return { invoiceNo: saved.invoiceNo || null, localOnly: false };
    }

    try {
      return await this.postQueuedSale(entry, sanitized);
    } catch (error) {
      if (!this.isDuplicateSaleConflict(error)) {
        throw error;
      }
      const replayed = await this.findSavedSale(sanitized.clientSaleId);
      if (replayed?._id) {
        await this.acceptSavedSale(entry, sanitized, replayed);
        return { invoiceNo: replayed.invoiceNo || null, localOnly: false };
      }
      if (!this.isDuplicateCounterBill(error)) {
        throw error;
      }
      const nextBillNo = await this.reassignCounterBillNo(sanitized.storeId);
      const retried = sanitizeSalePayload({ ...sanitized, counterBillNo: nextBillNo });
      await this.updateQueuedWork(entry.id, {
        payload: { ...(entry.payload as object), counterBillNo: nextBillNo },
      });
      return this.postQueuedSale(entry, retried);
    }
  }

  private async postQueuedSale(
    entry: MooliQueuedWork,
    sanitized: CreateSalePayload,
  ): Promise<{ invoiceNo: string | null; localOnly: boolean }> {
    const response = await firstValueFrom(
      this.backend.createSale(sanitized, {
        idempotencyKey: this.retryIdempotencyKey(entry),
      }),
    );
    const sale = response?.data?.sale as
      | (CreateSaleResponseSale & { localOnly?: boolean; syncState?: string })
      | undefined;
    const localOnly = Boolean(sale?.localOnly || sale?.syncState === 'pending');
    const invoiceNo = sale?.invoiceNo || null;
    if (!localOnly && sale?._id) {
      await this.rememberSyncedSale(entry, sanitized, sale);
    }
    return { invoiceNo, localOnly };
  }

  /**
   * Offline cancel cannot know whether the sale already reached the server.
   * Keep a reconcile row so reconnect can return that sale instead of losing it.
   */
  async queueSaleReconcile(entry: MooliQueuedWork): Promise<void> {
    const payload = entry.payload as unknown as CreateSalePayload;
    const clientSaleId = String(payload.clientSaleId || entry.localId || entry.id).trim();
    const localSaleId = String(entry.localId || entry.id);
    const existing = (await this.getQueuedWork('sale_reconcile')).some((item) => {
      const queued = item.payload as { clientSaleId?: string; localSaleId?: string };
      return queued.clientSaleId === clientSaleId || queued.localSaleId === localSaleId;
    });
    if (existing || !clientSaleId) {
      return;
    }
    const id = this.buildLocalId('sale');
    await this.enqueueWork({
      id: `reconcile-${id}`,
      entity: 'sale_reconcile',
      operation: 'create',
      localId: localSaleId,
      payload: {
        clientSaleId,
        localSaleId,
        storeId: payload.storeId,
      },
      meta: {
        storeId: payload.storeId,
        sale: entry.meta?.['sale'],
      },
    });
  }

  /** Map queued sales that already exist on the server before live stock is applied. */
  async reconcileSavedQueuedSales(): Promise<void> {
    if (this.backend.usesDesktopLocalSales() || !(await this.probeApiReachable())) {
      return;
    }
    const sales = await this.getQueuedWork('sale');
    for (const entry of sales) {
      const payload = entry.payload as unknown as CreateSalePayload;
      try {
        const saved = await this.findSavedSale(payload.clientSaleId || entry.localId || entry.id);
        if (!saved?._id) {
          continue;
        }
        await this.acceptSavedSale(entry, sanitizeSalePayload({
          ...payload,
          clientSaleId: payload.clientSaleId || entry.localId || entry.id,
        }), saved);
        await this.removeQueuedWork(entry.id);
      } catch {
        // Leave the queued sale in place if the lookup cannot finish.
      }
    }
    const reconciles = await this.getQueuedWork('sale_reconcile');
    for (const entry of reconciles) {
      try {
        await this.syncSaleReconcileEntry(entry);
        await this.removeQueuedWork(entry.id);
      } catch {
        // Keep the reconcile row until the server can be checked.
      }
    }
  }

  private async syncSaleReconcileEntry(entry: MooliQueuedWork): Promise<void> {
    const payload = entry.payload as {
      clientSaleId?: string;
      localSaleId?: string;
    };
    const saved = await this.findSavedSale(payload.clientSaleId || entry.localId);
    if (!saved?._id) {
      return;
    }
    const localSaleId = String(payload.localSaleId || entry.localId || entry.id);
    await this.rememberSyncedSale(
      { ...entry, localId: localSaleId },
      sanitizeSalePayload({
        storeId: saved.storeId,
        saleDate: saved.saleDate,
        items: saved.items,
        clientSaleId: payload.clientSaleId,
      }),
      saved,
    );
    await this.enqueueRecoveryReturn(
      { ...entry, localId: localSaleId },
      saved,
      [],
      String(payload.clientSaleId || localSaleId),
      'cancel',
    );
  }

  async findSavedSale(clientSaleId?: string | null): Promise<Sale | null> {
    const id = String(clientSaleId || '').trim();
    if (!id || id.length < 8 || this.backend.usesDesktopLocalSales()) {
      return null;
    }
    try {
      return await firstValueFrom(this.backend.getSaleByClientId(id));
    } catch (error) {
      const status = Number((error as { status?: number } | null)?.status ?? 0);
      if (status === 404 || status === 400) {
        return null;
      }
      throw error;
    }
  }

  /** Sale already exists on the server. Queue the cashier return against that saved bill. */
  async queueSavedSaleReturn(
    entry: MooliQueuedWork,
    serverSale: Sale,
    returnPayload: CreateSalesReturnPayload,
  ): Promise<void> {
    const payload = entry.payload as unknown as CreateSalePayload;
    const clientSaleId = String(payload.clientSaleId || entry.localId || entry.id);
    await this.rememberSyncedSale(
      entry,
      sanitizeSalePayload({ ...payload, clientSaleId }),
      serverSale,
    );
    const clientReturnId =
      String(returnPayload.clientReturnId || '').trim() || recoveryClientReturnId(clientSaleId, 'edit');
    const alreadyQueued = (await this.getQueuedWork('sales_return')).some((queued) => {
      const queuedPayload = queued.payload as unknown as CreateSalesReturnPayload;
      return String(queuedPayload.clientReturnId || '') === clientReturnId;
    });
    if (alreadyQueued) {
      return;
    }
    const localId = this.buildLocalId('sales_return');
    await this.enqueueWork({
      id: localId,
      entity: 'sales_return',
      operation: 'create',
      localId,
      payload: sanitizeSalesReturnPayload(
        {
          ...returnPayload,
          saleId: serverSale._id,
          clientReturnId,
        },
        serverSale,
      ),
      idempotencyKey: clientReturnId,
      meta: {
        storeId: serverSale.storeId,
        saleInvoiceNo: serverSale.invoiceNo,
        localSaleId: entry.localId || entry.id,
      },
    });
  }

  async settleSavedQueuedSale(
    entry: MooliQueuedWork,
    serverSale: Sale,
    kind: 'edit' | 'cancel' = 'cancel',
  ): Promise<void> {
    const payload = entry.payload as unknown as CreateSalePayload;
    const clientSaleId = String(payload.clientSaleId || entry.localId || entry.id);
    await this.rememberSyncedSale(entry, sanitizeSalePayload({ ...payload, clientSaleId }), serverSale);
    const localItems =
      kind === 'cancel' ? [] : ((payload.items || []) as SaleItem[]);
    await this.enqueueRecoveryReturn(entry, serverSale, localItems, clientSaleId, kind);
  }

  private async acceptSavedSale(
    entry: MooliQueuedWork,
    sanitized: CreateSalePayload,
    serverSale: Sale,
  ): Promise<void> {
    await this.rememberSyncedSale(entry, sanitized, serverSale);
    await this.enqueueRecoveryReturn(
      entry,
      serverSale,
      sanitized.items || [],
      String(sanitized.clientSaleId || entry.localId || entry.id),
      'edit',
    );
  }

  private async rememberSyncedSale(
    entry: MooliQueuedWork,
    sanitized: CreateSalePayload,
    sale: { _id?: string; invoiceNo?: string | null; counterBillNo?: string | null },
  ): Promise<void> {
    if (!entry.localId || !sale._id) {
      return;
    }
    await this.cacheValue(this.idMapKey(entry.localId), sale._id);
    await this.rewriteQueuedReturnSaleId(entry.localId, sale._id);
    const invoiceNo = sale.invoiceNo || null;
    if (invoiceNo) {
      await this.cacheValue(this.invoiceMapKey(entry.localId), invoiceNo);
      await this.cacheValue(this.invoiceMapKey(entry.id), invoiceNo);
    }
    const counterBillNo = sale.counterBillNo || sanitized.counterBillNo;
    if (counterBillNo) {
      await this.cacheValue(this.counterBillMapKey(counterBillNo), {
        localId: entry.localId,
        serverId: sale._id,
        invoiceNo,
        counterBillNo,
      });
    }
  }

  private async enqueueRecoveryReturn(
    entry: MooliQueuedWork,
    serverSale: Sale,
    localItems: SaleItem[],
    clientSaleId: string,
    kind: 'edit' | 'cancel',
  ): Promise<void> {
    if (serverSale.status === 'cancelled') {
      return;
    }
    const previous = await this.listReturnsForSale(serverSale._id);
    const remaining = remainingQtyForSaleLines(serverSale.items || [], previous);
    const items = shortfallReturnItems(serverSale, localItems)
      .map((item) => {
        const index = Number(item.saleItemIndex);
        const room = Number.isInteger(index) ? Math.max(remaining[index] || 0, 0) : 0;
        return { ...item, qty: Math.min(Number(item.qty || 0), room) };
      })
      .filter((item) => Number(item.qty || 0) > 0);
    if (!items.length) {
      return;
    }
    const clientReturnId = recoveryClientReturnId(clientSaleId, kind);
    const existing = await this.findExistingSalesReturn(serverSale._id, clientReturnId);
    if (existing?._id) {
      return;
    }
    const alreadyQueued = (await this.getQueuedWork('sales_return')).some((queued) => {
      const payload = queued.payload as unknown as CreateSalesReturnPayload;
      return String(payload.clientReturnId || '') === clientReturnId;
    });
    if (alreadyQueued) {
      return;
    }
    const refundAmount = cappedReturnRefund(
      null,
      alignedReturnTotal(serverSale, items),
      remainingPaidAfterReturns(serverSale, previous),
    );
    const localId = this.buildLocalId('sales_return');
    await this.enqueueWork({
      id: localId,
      entity: 'sales_return',
      operation: 'create',
      localId,
      payload: sanitizeSalesReturnPayload(
        {
          saleId: serverSale._id,
          returnDate: new Date().toISOString(),
          items,
          refundAmount,
          paymentMethod: refundAmount > 0 ? 'cash' : undefined,
          registerSessionId: serverSale.registerSessionId || undefined,
          clientReturnId,
        },
        serverSale,
      ),
      idempotencyKey: clientReturnId,
      meta: {
        storeId: serverSale.storeId,
        saleInvoiceNo: serverSale.invoiceNo,
        localSaleId: entry.localId || entry.id,
      },
    });
  }

  private async reassignCounterBillNo(storeId: string): Promise<string> {
    try {
      const remote = await firstValueFrom(this.backend.getMaxCounterBillSeq(storeId));
      await this.seedCounterBillSeq(storeId, Number(remote?.maxSeq || 0));
    } catch {
      // Keep the local sequence if the server max cannot be read.
    }
    return this.nextCounterBillNo(storeId);
  }

  private isDuplicateSaleConflict(error: unknown): boolean {
    const status = Number((error as { status?: number } | null)?.status ?? 0);
    const code = this.errorCode(error);
    const message = this.errorMessage(error).toLowerCase();
    return (
      status === 409 &&
      (code === 'DuplicateKeyError' ||
        code === 'IDEMPOTENCY_CONFLICT' ||
        message.includes('duplicate') ||
        message.includes('counterbillno') ||
        message.includes('clientsaleid'))
    );
  }

  private isDuplicateCounterBill(error: unknown): boolean {
    const message = this.errorMessage(error).toLowerCase();
    return message.includes('counterbillno') || message.includes('counter bill');
  }

  /**
   * Offline-created patients/prescriptions use local ids. Replace them with the
   * server id once that record has synced. If it has not synced, drop the
   * optional link so the sale itself can still be saved on the server.
   */
  private async resolveOptionalLocalId(id?: string | null): Promise<string | undefined> {
    const value = String(id || '').trim();
    if (!value) {
      return undefined;
    }
    if (!value.startsWith('local-')) {
      return value;
    }
    const mapped = await this.readCachedValue<string | null>(this.idMapKey(value), null);
    return mapped || undefined;
  }

  private invoiceMapKey(localId: string): string {
    return `invoice-map:${this.scopeKey()}:${localId}`;
  }

  private counterBillMapKey(counterBillNo: string): string {
    return `counter-bill:${this.scopeKey()}:${String(counterBillNo || '').trim().toUpperCase()}`;
  }

  async findSyncedSaleByCounterBillNo(
    counterBillNo: string,
  ): Promise<{ localId?: string; serverId?: string; invoiceNo?: string | null; counterBillNo?: string } | null> {
    const key = String(counterBillNo || '').trim();
    if (!key) {
      return null;
    }
    return this.readCachedValue(this.counterBillMapKey(key), null);
  }

  private async rewriteQueuedReturnSaleId(localSaleId: string, serverSaleId: string): Promise<void> {
    const returns = await this.getQueuedWork('sales_return');
    for (const entry of returns) {
      const payload = entry.payload as unknown as CreateSalesReturnPayload;
      const localId = String(entry.meta?.['localSaleId'] || payload.saleId || '');
      if (localId !== localSaleId && String(payload.saleId || '') !== localSaleId) {
        continue;
      }
      await this.updateQueuedWork(entry.id, {
        payload: { ...payload, saleId: serverSaleId },
      });
    }
  }

  async isSaleStillQueued(saleId: string): Promise<boolean> {
    const id = String(saleId || '').trim();
    if (!id) {
      return false;
    }
    const entries = await this.getQueuedWork('sale');
    return entries.some((entry) => entry.id === id || entry.localId === id);
  }

  private isNetworkFailure(error: unknown): boolean {
    const status = Number((error as { status?: number } | null)?.status ?? -1);
    return status === 0 || status === 502 || status === 503 || status === 504;
  }

  private isTransientSyncFailure(error: unknown): boolean {
    return this.isNetworkFailure(error) || this.isIdempotencyInProgress(error);
  }

  private isIdempotencyInProgress(error: unknown): boolean {
    const code = this.errorCode(error);
    const message = this.errorMessage(error).toLowerCase();
    return code === 'IDEMPOTENCY_IN_PROGRESS' || message.includes('already in progress');
  }

  private errorCode(error: unknown): string {
    const value = error as { error?: { error?: string; errorCode?: string } };
    return String(value?.error?.error || value?.error?.errorCode || '');
  }

  private async syncNewlyQueuedReturns(): Promise<{
    syncedCount: number;
    failedCount: number;
    errors: string[];
  }> {
    let syncedCount = 0;
    let failedCount = 0;
    const errors: string[] = [];
    const entries = (await this.getQueuedWork('sales_return')).filter(
      (entry) => entry.status === 'queued',
    );
    for (const entry of entries) {
      try {
        await this.updateQueuedWork(entry.id, { status: 'syncing', error: undefined });
        await this.syncSalesReturnEntry(entry);
        await this.removeQueuedWork(entry.id);
        syncedCount += 1;
      } catch (error) {
        const message = this.errorMessage(error);
        if (message.startsWith('Waiting for ') || this.isTransientSyncFailure(error) || !this.online()) {
          await this.updateQueuedWork(entry.id, {
            status: 'queued',
            error: this.isNetworkFailure(error) ? SERVER_UNREACHABLE : message,
          });
          continue;
        }
        failedCount += 1;
        errors.push(message);
        await this.updateQueuedWork(entry.id, { status: 'failed', error: message });
      }
    }
    return { syncedCount, failedCount, errors };
  }

  private async syncSalesReturnEntry(entry: MooliQueuedWork): Promise<void> {
    const raw = {
      ...(entry.payload as unknown as CreateSalesReturnPayload),
    };
    const saleId = String(raw.saleId || entry.meta?.['localSaleId'] || '');
    if (saleId.startsWith('local-') && (await this.isSaleStillQueued(saleId))) {
      throw new Error('Waiting for the sale to sync first.');
    }
    raw.saleId = await this.resolveRequiredId(saleId);
    if (!raw.clientReturnId) {
      raw.clientReturnId = entry.localId || entry.id;
    }

    const existing = await this.findExistingSalesReturn(raw.saleId, raw.clientReturnId);
    if (existing?._id) {
      if (entry.localId) {
        await this.cacheValue(this.idMapKey(entry.localId), existing._id);
      }
      return;
    }

    const sale = await firstValueFrom(this.backend.getSaleById(raw.saleId));
    const previous = await this.listReturnsForSale(raw.saleId);
    let payload: CreateSalesReturnPayload;
    try {
      payload = this.alignReturnPayloadToSale(raw, sale, previous);
    } catch {
      // A retry of an already saved return can look like zero remaining qty.
      const replayed = await this.findExistingSalesReturn(raw.saleId, raw.clientReturnId);
      if (replayed?._id) {
        if (entry.localId) {
          await this.cacheValue(this.idMapKey(entry.localId), replayed._id);
        }
        return;
      }
      const sanitized = sanitizeSalesReturnPayload(raw, sale);
      payload = {
        ...sanitized,
        refundAmount: cappedReturnRefund(
          sanitized.refundAmount,
          alignedReturnTotal(
            sale,
            (sanitized.items || []).map((item) => ({
              saleItemIndex: item.saleItemIndex,
              qty: Number(item.qty || 0),
            })),
          ),
          remainingPaidAfterReturns(sale, previous),
        ),
      };
    }
    const salesReturn = await firstValueFrom(
      this.backend.createSalesReturn(payload, {
        idempotencyKey: this.retryIdempotencyKey(entry),
        skipLoader: true,
      }),
    );
    if (entry.localId && salesReturn?._id) {
      await this.cacheValue(this.idMapKey(entry.localId), salesReturn._id);
    }
  }

  private async findExistingSalesReturn(
    _saleId: string,
    clientReturnId?: string,
  ): Promise<SalesReturn | null> {
    const id = String(clientReturnId || '').trim();
    if (!id || id.length < 8 || this.backend.usesDesktopLocalSales()) {
      return null;
    }
    try {
      return await firstValueFrom(this.backend.getSalesReturnByClientId(id));
    } catch (error) {
      const status = Number((error as { status?: number } | null)?.status ?? 0);
      if (status === 404 || status === 400) {
        return null;
      }
      throw error;
    }
  }

  private async listReturnsForSale(saleId: string): Promise<SalesReturn[]> {
    try {
      const result = await firstValueFrom(
        this.backend.listSalesReturns({ saleId, limit: 100 }),
      );
      return result.items || [];
    } catch (error) {
      if (this.isNetworkFailure(error)) {
        throw error;
      }
      throw new Error('Waiting for return history.');
    }
  }

  /** Map a queued return onto the server sale lines and remaining qty. */
  private alignReturnPayloadToSale(
    payload: CreateSalesReturnPayload,
    sale: Sale,
    previous: SalesReturn[],
  ): CreateSalesReturnPayload {
    const remaining = remainingQtyForSaleLines(sale.items || [], previous);
    const used = sale.items.map(() => 0);
    const items: CreateSalesReturnPayload['items'] = [];

    for (const item of payload.items || []) {
      const qty = Number(item.qty || 0);
      if (qty <= 0) {
        continue;
      }
      let index = matchSaleLineIndex(sale.items || [], item);
      if (index == null) {
        index = (sale.items || []).findIndex(
          (line, lineIndex) =>
            String(line.productId) === String(item.productId) &&
            remaining[lineIndex] - used[lineIndex] > 0,
        );
        if (index < 0) {
          index = null;
        }
      }
      if (index == null) {
        throw new Error('Return item does not exist in original sale');
      }
      const room = Math.max(remaining[index] - used[index], 0);
      const take = Math.min(qty, room);
      if (take <= 0) {
        continue;
      }
      used[index] += take;
      const line = sale.items[index];
      items.push({
        productId: String(line.productId),
        qty: take,
        saleItemIndex: index,
        lotId: line.lotId || item.lotId || undefined,
        lotNumber: line.lotNumber || item.lotNumber || undefined,
        expiryDate: line.expiryDate || item.expiryDate || undefined,
        reason: item.reason,
      });
    }

    if (!items.length) {
      throw new Error('Return quantity exceeds sold quantity. Remaining 0.');
    }

    const refundAmount = cappedReturnRefund(
      payload.refundAmount,
      alignedReturnTotal(sale, items),
      remainingPaidAfterReturns(sale, previous),
    );
    return sanitizeSalesReturnPayload(
      {
        ...payload,
        items,
        refundAmount,
      },
      sale,
    );
  }

  async readQueuedLocalSale(saleId: string): Promise<Sale | null> {
    const id = String(saleId || '').trim();
    if (!id) {
      return null;
    }
    const entry = (await this.getQueuedWork('sale')).find(
      (item) => item.id === id || item.localId === id,
    );
    if (!entry) {
      return null;
    }
    const metaSale = entry.meta?.['sale'] as Sale | undefined;
    if (metaSale && Array.isArray(metaSale.items) && metaSale.items.length) {
      return {
        ...metaSale,
        _id: metaSale._id || entry.localId || entry.id,
        syncError: entry.status === 'failed' ? entry.error || 'Sync failed' : null,
      };
    }
    const payload = entry.payload as unknown as CreateSalePayload;
    const localId = entry.localId || entry.id;
    const invoiceNo = payload.counterBillNo || `POS-${localId.slice(-6).toUpperCase()}`;
    const items = payload.items || [];
    const total = items.reduce((sum, item) => {
      const qty = Number(item.qty || 0) || 0;
      const unitPrice = Number(item.unitPrice || 0) || 0;
      const discount = Number(item.discount || 0) || 0;
      const tax = Number(item.tax || 0) || 0;
      return sum + Math.max(qty * unitPrice - discount + tax, 0);
    }, 0);
    const paidAmount = Number(payload.paidAmount || 0) || 0;
    return {
      _id: localId,
      storeId: payload.storeId,
      customerId: payload.customerId || null,
      registerSessionId: payload.registerSessionId || null,
      invoiceNo,
      counterBillNo: payload.counterBillNo || invoiceNo,
      clientSaleId: payload.clientSaleId || null,
      saleDate: payload.saleDate,
      items,
      subtotal: String(total),
      discount: '0',
      tax: '0',
      total: String(total),
      paidAmount: String(paidAmount),
      paymentStatus: paidAmount >= total ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid',
      status: 'completed',
      createdAt: entry.createdAt,
      updatedAt: entry.createdAt,
      syncError: entry.status === 'failed' ? entry.error || 'Sync failed' : null,
    };
  }

  async replaceQueuedWork(
    id: string,
    patch: Partial<Pick<MooliQueuedWork, 'status' | 'error' | 'payload' | 'targetId' | 'meta'>>,
  ): Promise<void> {
    await this.updateQueuedWork(id, patch);
  }

  private async syncPatientEntry(entry: MooliQueuedWork): Promise<void> {
    const payload = entry.payload as Record<string, unknown>;
    const response =
      entry.operation === 'update' && entry.targetId
        ? await firstValueFrom(this.backend.updatePatient(await this.resolveRequiredId(entry.targetId), payload))
        : await firstValueFrom(this.backend.createPatient(payload));
    const patient = this.responseData<Patient>(response);

    if (entry.localId && patient?._id) {
      await this.cacheValue(this.idMapKey(entry.localId), patient._id);
    }
  }

  private async syncAppointmentEntry(entry: MooliQueuedWork): Promise<void> {
    const payload = await this.resolvePatientPayload(entry.payload as Record<string, unknown>);

    if (entry.operation === 'status' && entry.targetId) {
      await firstValueFrom(
        this.backend.updateAppointmentStatus(await this.resolveRequiredId(entry.targetId), payload),
      );
      return;
    }

    const response =
      entry.operation === 'update' && entry.targetId
        ? await firstValueFrom(
            this.backend.updateAppointment(await this.resolveRequiredId(entry.targetId), payload),
          )
        : await firstValueFrom(this.backend.createAppointment(payload));
    const appointment = this.responseData<Appointment>(response);

    if (entry.localId && appointment?._id) {
      await this.cacheValue(this.idMapKey(entry.localId), appointment._id);
    }
  }

  private async syncPrescriptionEntry(entry: MooliQueuedWork): Promise<void> {
    const payload = await this.resolvePrescriptionPayload(entry.payload as Record<string, unknown>);
    const response =
      entry.operation === 'update' && entry.targetId
        ? await firstValueFrom(
            this.backend.updatePrescription(await this.resolveRequiredId(entry.targetId), payload),
          )
        : await firstValueFrom(this.backend.createPrescription(payload));
    const prescription = this.responseData<Prescription>(response);

    if (entry.localId && prescription?._id) {
      await this.cacheValue(this.idMapKey(entry.localId), prescription._id);
    }
  }

  private async resolvePatientPayload(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return {
      ...payload,
      patientId: await this.resolveRequiredId(String(payload['patientId'] || '')),
    };
  }

  private async resolvePrescriptionPayload(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resolved = await this.resolvePatientPayload(payload);
    if (resolved['appointmentId']) {
      resolved['appointmentId'] = await this.resolveRequiredId(String(resolved['appointmentId']));
    }
    return resolved;
  }

  private async resolveRequiredId(id: string): Promise<string> {
    if (!id.startsWith('local-')) {
      return id;
    }

    const mapped = await this.readCachedValue<string | null>(this.idMapKey(id), null);
    if (!mapped) {
      throw new Error(`Waiting for ${id} to sync first.`);
    }

    return mapped;
  }

  private responseData<T>(response: ApiResponse<T> | T): T {
    return (response as ApiResponse<T>)?.data ?? (response as T);
  }

  private sortForSync(entries: MooliQueuedWork[]): MooliQueuedWork[] {
    const order: Record<MooliOfflineEntity, number> = {
      patient: 1,
      appointment: 2,
      prescription: 3,
      sale: 4,
      sale_reconcile: 5,
      sales_return: 6,
      appointment_fee: 7,
    };

    return [...entries].sort((first, second) => {
      const byEntity = order[first.entity] - order[second.entity];
      return byEntity || first.createdAt.localeCompare(second.createdAt);
    });
  }

  private async updateQueuedWork(
    id: string,
    patch: Partial<Pick<MooliQueuedWork, 'status' | 'error' | 'payload' | 'targetId' | 'meta'>>,
  ): Promise<void> {
    const current = await this.getValue<MooliQueuedWork>(MooliOfflineService.OUTBOX_STORE, id);
    if (!current) {
      return;
    }

    await this.putValue(MooliOfflineService.OUTBOX_STORE, { ...current, ...patch });
    await this.refreshCounts();
  }

  private async refreshCounts(): Promise<void> {
    const entries = await this.getAllValues<MooliQueuedWork>(MooliOfflineService.OUTBOX_STORE);
    this.pendingCountSignal.set(entries.length);
    this.failedCountSignal.set(entries.filter((entry) => entry.status === 'failed').length);
  }

  private idMapKey(localId: string): string {
    return `id-map:${this.scopeKey()}:${localId}`;
  }

  private currentUser(): { _id?: string; hospitalId?: string | null; companyId?: string | null } | null {
    try {
      return JSON.parse(localStorage.getItem('user') || 'null');
    } catch {
      return null;
    }
  }

  private errorMessage(error: unknown): string {
    const value = error as {
      error?: { message?: string | string[]; details?: Array<{ path?: string; message?: string }> };
      message?: string;
    };
    const raw = value?.error?.message ?? value?.message;
    const message = Array.isArray(raw) ? raw.filter(Boolean).join(' ') : String(raw || '').trim();
    const details = (value?.error?.details || [])
      .map((issue) => [issue.path, issue.message].filter(Boolean).join(': '))
      .filter(Boolean)
      .join('; ');
    if (message && details && !message.includes(details)) {
      return `${message}: ${details}`;
    }
    return message || details || 'Unable to sync offline work.';
  }

  private async openDatabase(): Promise<MooliOfflineDatabase | null> {
    if (typeof indexedDB === 'undefined') {
      return null;
    }

    return await new Promise<MooliOfflineDatabase | null>((resolve) => {
      const request = indexedDB.open(MooliOfflineService.DB_NAME, MooliOfflineService.DB_VERSION);

      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(MooliOfflineService.KV_STORE)) {
          database.createObjectStore(MooliOfflineService.KV_STORE);
        }
        if (!database.objectStoreNames.contains(MooliOfflineService.OUTBOX_STORE)) {
          database.createObjectStore(MooliOfflineService.OUTBOX_STORE, { keyPath: 'id' });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
  }

  private async withStore<T>(
    storeName: string,
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    const database = await this.dbPromise;
    if (!database) {
      return undefined;
    }

    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
      const request = operation(store);

      transaction.oncomplete = () => resolve(request ? (request.result as T) : undefined);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    }).catch(() => undefined);
  }

  private async putValue<T>(storeName: string, value: T, key?: string): Promise<void> {
    await this.withStore(storeName, 'readwrite', (store) =>
      key === undefined ? store.put(value as never) : store.put(value as never, key),
    );
  }

  private async getValue<T>(storeName: string, key: string): Promise<T | undefined> {
    return await this.withStore<T>(storeName, 'readonly', (store) => store.get(key));
  }

  private async getAllValues<T>(storeName: string): Promise<T[]> {
    return (await this.withStore<T[]>(storeName, 'readonly', (store) => store.getAll())) || [];
  }

  private async deleteValue(storeName: string, key: string): Promise<void> {
    await this.withStore(storeName, 'readwrite', (store) => store.delete(key));
  }
}
