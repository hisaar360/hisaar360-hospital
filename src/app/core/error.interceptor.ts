import { HttpContextToken, HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, switchMap, throwError } from 'rxjs';

import { CONFIG } from '../../../config';
import { resolveHmsApiBaseUrl } from './desktop/desktop-bridge';
import { AuthService } from './services/auth.service';

const ALREADY_RETRIED = new HttpContextToken<boolean>(() => false);

const AUTH_PATHS = [
  '/auth/login',
  '/auth/sso-login',
  '/auth/refresh',
  '/auth/logout',
];

/** Password form validation codes — never trigger refresh/logout. */
const PASSWORD_FLOW_CODES = new Set([
  'CURRENT_PASSWORD_INCORRECT',
  'PASSWORD_CONFIRMATION_MISMATCH',
  'PASSWORD_CHANGED_RELOGIN_REQUIRED',
  'CENTRAL_PASSWORD_MANAGED',
  'VALIDATION_ERROR',
  'PASSWORD_REUSE_NOT_ALLOWED',
  'PASSWORD_POLICY_VIOLATION',
]);

const ACCESS_CHANGED_CODES = new Set([
  'ACCESS_VERSION_CHANGED',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'SESSION_REPLACED',
  'PRODUCT_ACCESS_DISABLED',
  'TOKEN_INVALID',
  'TOKEN_AUDIENCE_INVALID',
  'TOKEN_VERSION_INVALID',
]);

const isHospitalApiRequest = (url: string): boolean => {
  const baked = String(CONFIG.baseUrl || '').replace(/\/$/, '');
  const desktop = resolveHmsApiBaseUrl('').replace(/\/$/, '');
  return (
    (!!baked && url.startsWith(baked)) ||
    (!!desktop && url.startsWith(desktop)) ||
    /\/api\/v1(\/|$)/.test(url)
  );
};

const isAuthEndpoint = (url: string): boolean =>
  AUTH_PATHS.some((endpoint) => url.includes(endpoint));

const extractErrorCode = (error: HttpErrorResponse): string =>
  String(error?.error?.code || error?.error?.errorCode || error?.error?.error || '')
    .trim()
    .toUpperCase();

export const errorInterceptor: HttpInterceptorFn = (req, next) => {
  const authService = inject(AuthService);
  const isApiRequest = isHospitalApiRequest(req.url);

  return next(req).pipe(
    catchError((error: HttpErrorResponse) => {
      const errorCode = extractErrorCode(error);

      // Wrong current password / policy errors must reach the form as-is.
      if (isApiRequest && PASSWORD_FLOW_CODES.has(errorCode)) {
        return throwError(() => error);
      }

      if (isApiRequest && ACCESS_CHANGED_CODES.has(errorCode)) {
        authService.handleAuthFailure();
        return throwError(() => error);
      }

      const canAttemptRefresh =
        error.status === 401 &&
        isApiRequest &&
        !isAuthEndpoint(req.url) &&
        !req.context.get(ALREADY_RETRIED) &&
        authService.hasRefreshToken();

      if (canAttemptRefresh) {
        return authService.refreshSession().pipe(
          switchMap((token) =>
            next(
              req.clone({
                setHeaders: { Authorization: `Bearer ${token}` },
                context: req.context.set(ALREADY_RETRIED, true),
              })
            )
          ),
          catchError((refreshError) => {
            authService.handleAuthFailure();
            return throwError(() => refreshError);
          })
        );
      }

      if (error.status === 401 && isApiRequest) {
        authService.handleAuthFailure();
      }

      return throwError(() => error);
    })
  );
};
