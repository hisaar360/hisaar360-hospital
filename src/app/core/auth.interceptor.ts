import { HttpInterceptorFn } from '@angular/common/http';

import { CONFIG } from '../../../config';
import { resolveHmsApiBaseUrl } from './desktop/desktop-bridge';

const AUTH_ENDPOINTS_WITHOUT_BEARER = [
  '/auth/login',
  '/auth/sso-login',
  '/auth/refresh',
  '/auth/forgot-password',
  '/auth/reset-password',
];

const isHospitalApiRequest = (url: string): boolean => {
  const baked = String(CONFIG.baseUrl || '').replace(/\/$/, '');
  const desktop = resolveHmsApiBaseUrl('').replace(/\/$/, '');
  return (
    (!!baked && url.startsWith(baked)) ||
    (!!desktop && url.startsWith(desktop)) ||
    /\/api\/v1(\/|$)/.test(url)
  );
};

const shouldSkipBearer = (url: string): boolean =>
  AUTH_ENDPOINTS_WITHOUT_BEARER.some((endpoint) => url.includes(endpoint));

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const token = localStorage.getItem(CONFIG.storage.token);
  const isApiRequest = isHospitalApiRequest(req.url);

  if (!isApiRequest) {
    return next(req);
  }

  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
  };

  if (token && !shouldSkipBearer(req.url)) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return next(req.clone({ setHeaders: headers }));
};
