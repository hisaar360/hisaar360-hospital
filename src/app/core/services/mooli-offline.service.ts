import { Injectable, computed, signal } from '@angular/core';
import { Subject, firstValueFrom } from 'rxjs';

import { ApiResponse } from '../../shared/models/api-response.model';
import {
  Appointment,
  CreateSalePayload,
  Sale as CreateSaleResponseSale,
  CreateSalesReturnPayload,
  Patient,
  Prescription,
} from '../../shared/models/hospital.model';
import { isDesktopApiUnreachable, isHisaarDesktop } from '../desktop/desktop-bridge';
import { BackendService } from './backend.service';

export type MooliOfflineEntity =
  | 'patient'
  | 'appointment'
  | 'prescription'
  | 'sale'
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
}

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
      window.setInterval(() => this.onlineSignal.set(this.readOnline()), 15000);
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

    if (!this.online()) {
      return { synced: false, invoiceNo: null, error: null };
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
        outcome = { synced: true, invoiceNo: result.invoiceNo, error: null };
      } catch (error) {
        const message = this.errorMessage(error);
        const networkFailure = this.isNetworkFailure(error);
        await this.updateQueuedWork(entry.id, {
          status: networkFailure || !this.online() ? 'queued' : 'failed',
          error: networkFailure ? undefined : message,
        });
        outcome = { synced: false, invoiceNo: null, error: networkFailure ? null : message };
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
    if (!this.online()) {
      return { syncedCount: 0, failedCount: 0 };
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
            await this.updateQueuedWork(entry.id, { status: 'queued', error: undefined });
            if (!this.online()) {
              stopAfterOffline = true;
              return;
            }
            failedCount += 1;
            errors.push(message);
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
        break;
      }
    }

    this.syncingSignal.set(false);
    await this.refreshCounts();
    const result = { syncedCount, failedCount, errors };
    this.syncCompletedSubject.next(result);
    return result;
  }

  private readonly handleOnline = (): void => {
    this.onlineSignal.set(this.readOnline());
    if (this.online()) {
      void this.syncQueuedWork();
    }
  };

  private readonly handleOffline = (): void => {
    this.onlineSignal.set(this.readOnline());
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

    const response = await firstValueFrom(
      this.backend.createSale(payload, {
        idempotencyKey: this.retryIdempotencyKey(entry),
      }),
    );
    const sale = response?.data?.sale as
      | (CreateSaleResponseSale & { localOnly?: boolean; syncState?: string })
      | undefined;
    const localOnly = Boolean(sale?.localOnly || sale?.syncState === 'pending');
    const invoiceNo = sale?.invoiceNo || null;
    if (!localOnly && entry.localId && sale?._id) {
      await this.cacheValue(this.idMapKey(entry.localId), sale._id);
      await this.rewriteQueuedReturnSaleId(entry.localId, sale._id);
      if (invoiceNo) {
        await this.cacheValue(this.invoiceMapKey(entry.localId), invoiceNo);
        await this.cacheValue(this.invoiceMapKey(entry.id), invoiceNo);
      }
      if (payload.counterBillNo) {
        await this.cacheValue(this.counterBillMapKey(payload.counterBillNo), {
          localId: entry.localId,
          serverId: sale._id,
          invoiceNo,
          counterBillNo: payload.counterBillNo,
        });
      }
    }
    return { invoiceNo, localOnly };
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

  private async syncSalesReturnEntry(entry: MooliQueuedWork): Promise<void> {
    const payload = {
      ...(entry.payload as unknown as CreateSalesReturnPayload),
    };
    const saleId = String(payload.saleId || '');
    if (saleId.startsWith('local-') && (await this.isSaleStillQueued(saleId))) {
      throw new Error('Waiting for the sale to sync first.');
    }
    payload.saleId = await this.resolveRequiredId(saleId);
    if (!payload.clientReturnId) {
      payload.clientReturnId = entry.localId || entry.id;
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
      sales_return: 5,
      appointment_fee: 6,
    };

    return [...entries].sort((first, second) => {
      const byEntity = order[first.entity] - order[second.entity];
      return byEntity || first.createdAt.localeCompare(second.createdAt);
    });
  }

  private async updateQueuedWork(
    id: string,
    patch: Partial<Pick<MooliQueuedWork, 'status' | 'error' | 'payload' | 'targetId'>>,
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
    const value = error as { error?: { message?: string }; message?: string };
    return value?.error?.message || value?.message || 'Unable to sync offline work.';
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
