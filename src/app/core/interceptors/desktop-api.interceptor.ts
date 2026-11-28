import { HttpInterceptorFn } from '@angular/common/http';
import { CONFIG } from '../../../../config';
import { resolveHmsApiBaseUrl } from '../desktop/desktop-bridge';

/**
 * Electron: rewrite baked production HMS API absolute URLs to the desktop-configured
 * endpoint from preload (integration → localhost).
 */
export const desktopApiInterceptor: HttpInterceptorFn = (req, next) => {
  const desktopBase = resolveHmsApiBaseUrl('').replace(/\/$/, '');
  if (!desktopBase) {
    return next(req);
  }

  const baked = String(CONFIG.baseUrl || '').replace(/\/$/, '');
  let url = req.url;

  if (baked && url.startsWith(baked)) {
    url = `${desktopBase}${url.slice(baked.length)}`;
    return next(req.clone({ url }));
  }

  if (url.startsWith('/api/v1')) {
    url = `${desktopBase}${url.slice('/api/v1'.length)}`;
    return next(req.clone({ url }));
  }

  return next(req);
};
