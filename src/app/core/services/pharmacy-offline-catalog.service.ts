import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { ProductCatalogItem } from '../../shared/models/hospital.model';
import { DesktopDataAdapter } from '../desktop/desktop-data-adapter';
import { AuthService } from './auth.service';
import { BackendService } from './backend.service';
import { MooliOfflineService } from './mooli-offline.service';

/**
 * Prefetch pharmacy store stock+prices into IndexedDB while online so cashier
 * search/sales keep working after the network drops. Desktop SQLite is the
 * durable fallback when IndexedDB was never warmed on this PC.
 */
@Injectable({ providedIn: 'root' })
export class PharmacyOfflineCatalogService {
  private static readonly PAGE_SIZE = 100;
  private static readonly MAX_PAGES = 200;

  private readonly auth = inject(AuthService);
  private readonly backend = inject(BackendService);
  private readonly offline = inject(MooliOfflineService);
  private readonly desktopAdapter = inject(DesktopDataAdapter);
  private readonly inFlight = new Map<string, Promise<number>>();

  productsCacheKey(storeId: string): string {
    return this.offline.cacheKey('pos-products', storeId || 'store');
  }

  /** Fire-and-forget after login / SSO / app boot when a store is known. */
  warmAfterLogin(storeId?: string | null): void {
    const resolved =
      String(storeId || '').trim() ||
      String(
        this.auth.getCurrentUser()?.storeId ||
          this.auth.getCurrentUser()?.defaultStoreId ||
          '',
      ).trim();
    if (!resolved) {
      return;
    }
    if (this.offline.online()) {
      void this.syncStore(resolved, { force: false });
      return;
    }
    // Offline: still try SQLite → IndexedDB hydrate so search works.
    void this.hydrateFromDesktopSqlite(resolved);
  }

  async syncStore(
    storeId: string,
    options: { force?: boolean } = {},
  ): Promise<number> {
    const id = String(storeId || '').trim();
    if (!id) return 0;

    const existing = this.inFlight.get(id);
    if (existing) return existing;

    const run = this.runSync(id, options).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, run);
    return run;
  }

  private async runSync(
    storeId: string,
    options: { force?: boolean },
  ): Promise<number> {
    if (!this.offline.online()) {
      const cached = await this.offline.readCachedValue<ProductCatalogItem[]>(
        this.productsCacheKey(storeId),
        [],
      );
      if (cached.length > 0) return cached.length;
      return this.hydrateFromDesktopSqlite(storeId);
    }

    if (!options.force) {
      const cached = await this.offline.readCachedValue<ProductCatalogItem[]>(
        this.productsCacheKey(storeId),
        [],
      );
      if (cached.length > 0) {
        // Still refresh in background once per session when cache exists.
        void this.fetchAndPersist(storeId);
        return cached.length;
      }
    }

    return this.fetchAndPersist(storeId);
  }

  private async hydrateFromDesktopSqlite(storeId: string): Promise<number> {
    if (!this.desktopAdapter.isAvailable()) return 0;
    const result = await this.desktopAdapter.listProducts();
    const rows = result.ok ? result.data?.items || [] : [];
    if (!rows.length) return 0;

    const collected: ProductCatalogItem[] = rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = row.payload_json ? JSON.parse(String(row.payload_json)) : {};
      } catch {
        payload = {};
      }
      const id = String(row.server_id || row.local_id || payload['_id'] || '');
      const qty = Number(row.stock_qty_milli || 0) / 1000;
      const price = Number(row.price_minor || 0) / 100;
      return {
        ...(payload as unknown as ProductCatalogItem),
        _id: id,
        name: String(row.name || payload['name'] || 'Medicine'),
        sku: String(row.sku || payload['sku'] || ''),
        barcode: (row.barcode || payload['barcode'] || null) as string | null,
        sellingPrice: String(price || payload['sellingPrice'] || payload['salePrice'] || 0),
        stockQuantity: String(qty),
        availableQuantity: String(qty),
        storeId,
        isActive: true,
      };
    });

    await this.offline.cacheValue(this.productsCacheKey(storeId), collected);
    return collected.length;
  }

  private async fetchAndPersist(storeId: string): Promise<number> {
    const collected: ProductCatalogItem[] = [];
    const seen = new Set<string>();

    for (let page = 1; page <= PharmacyOfflineCatalogService.MAX_PAGES; page += 1) {
      const result = await firstValueFrom(
        this.backend.getProducts({
          page,
          limit: PharmacyOfflineCatalogService.PAGE_SIZE,
          isActive: true,
          storeId,
        }),
      );
      const batch = Array.isArray(result?.items) ? result.items : [];
      for (const item of batch) {
        const id = String(item?._id || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        collected.push(item);
      }
      if (batch.length < PharmacyOfflineCatalogService.PAGE_SIZE) break;
    }

    if (collected.length > 0) {
      await this.offline.cacheValue(this.productsCacheKey(storeId), collected);
    }
    return collected.length;
  }
}
