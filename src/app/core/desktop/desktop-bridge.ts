/**
 * Thin bridge to Electron preload (window.hisaarDesktop).
 * Safe in browser builds — all calls no-op when absent.
 */

export interface HisaarDesktopApi {
  isDesktop: true;
  invoke: (payload: {
    productCode: string;
    operation: string;
    payload?: unknown;
  }) => Promise<{ ok: boolean; data?: unknown; error?: string }>;
  getEndpoints?: () => Promise<{
    mode?: string;
    centralAuth?: string;
    products?: Record<string, string>;
  }>;
  endpoints?: {
    mode?: string;
    centralAuth?: string;
    products?: Record<string, string>;
  };
  getStatus?: () => Promise<{ connectivity?: string } | unknown>;
  getStatusSync?: () => { connectivity?: string } | null;
  status?: { connectivity?: string } | null;
  syncNow?: () => Promise<unknown>;
  returnToPortal?: () => Promise<unknown>;
  getSession?: () => Promise<unknown>;
}

export function getDesktopConnectivity(productCode = 'HMS'): string {
  const desktop = getHisaarDesktop();
  if (!desktop) return 'unknown';
  try {
    const snap = desktop.getStatusSync?.() || desktop.status;
    const products = (snap as { productConnectivity?: Record<string, string> } | null)
      ?.productConnectivity;
    const code = String(productCode || '').toUpperCase();
    if (products && code && products[code]) return String(products[code]);
    return String((snap as { connectivity?: string } | null)?.connectivity || 'unknown');
  } catch {
    return 'unknown';
  }
}

export function isDesktopCloudOnline(productCode = 'HMS'): boolean {
  return getDesktopConnectivity(productCode) === 'online';
}

/** True only when ConnectivityMonitor confirmed the product API is down. */
export function isDesktopApiUnreachable(productCode = 'HMS'): boolean {
  const state = getDesktopConnectivity(productCode);
  return state === 'offline' || state === 'server_unreachable' || state === 'dns_failure';
}

declare global {
  interface Window {
    hisaarDesktop?: HisaarDesktopApi;
  }
}

export function isHisaarDesktop(): boolean {
  return typeof window !== 'undefined' && window.hisaarDesktop?.isDesktop === true;
}

export function getHisaarDesktop(): HisaarDesktopApi | null {
  return isHisaarDesktop() ? window.hisaarDesktop || null : null;
}

function cacheApiBase(api: string): string {
  const normalized = String(api || '').replace(/\/$/, '');
  (globalThis as { __hisaarDesktopHmsApiBase?: string }).__hisaarDesktopHmsApiBase =
    normalized;
  return normalized;
}

/** Prefer desktop-configured HMS API so IT builds never hit production. */
export async function warmDesktopHmsApiBase(): Promise<string | null> {
  const desktop = getHisaarDesktop();
  if (!desktop) return null;
  try {
    const sync = desktop.endpoints;
    const syncApi =
      sync?.products?.['HMS'] ||
      sync?.products?.['hms'] ||
      sync?.products?.['HOSPITAL'] ||
      sync?.products?.['MOOLI'] ||
      '';
    if (syncApi) return cacheApiBase(syncApi);

    if (!desktop.getEndpoints) return null;
    const endpoints = await desktop.getEndpoints();
    const api =
      endpoints?.products?.['HMS'] ||
      endpoints?.products?.['hms'] ||
      endpoints?.products?.['HOSPITAL'] ||
      endpoints?.products?.['MOOLI'] ||
      '';
    if (api) return cacheApiBase(api);
  } catch {
    // keep baked environment
  }
  return null;
}

export function resolveHmsApiBaseUrl(fallback: string): string {
  const cached = (globalThis as { __hisaarDesktopHmsApiBase?: string }).__hisaarDesktopHmsApiBase;
  if (cached) return cached;
  const sync = getHisaarDesktop()?.endpoints;
  const syncApi =
    sync?.products?.['HMS'] ||
    sync?.products?.['hms'] ||
    sync?.products?.['HOSPITAL'] ||
    sync?.products?.['MOOLI'] ||
    '';
  if (syncApi) return cacheApiBase(syncApi);
  return String(fallback || '').replace(/\/$/, '');
}
