import { HttpErrorResponse, HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { CONFIG } from '../../../config';
import { emptyApiData, resolveApiAccess } from './api-access';
import { resolveHmsApiBaseUrl } from './desktop/desktop-bridge';

const isHospitalApiRequest = (url: string): boolean => {
  const baked = String(CONFIG.baseUrl || '').replace(/\/$/, '');
  const desktop = resolveHmsApiBaseUrl('').replace(/\/$/, '');
  return (
    (!!baked && url.startsWith(baked)) ||
    (!!desktop && url.startsWith(desktop)) ||
    /\/api\/v1(\/|$)/.test(url)
  );
};

export const permissionInterceptor: HttpInterceptorFn = (req, next) => {
  if (!isHospitalApiRequest(req.url)) {
    return next(req);
  }

  const decision = resolveApiAccess(req.method, req.url);
  if (decision.action === 'allow') {
    return next(req);
  }

  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return of(
      new HttpResponse({
        status: 200,
        body: {
          success: true,
          statusCode: 200,
          message: 'OK',
          data: emptyApiData(decision.empty),
          timestamp: new Date().toISOString(),
        },
      })
    );
  }

  return throwError(
    () =>
      new HttpErrorResponse({
        status: 403,
        statusText: 'Forbidden',
        url: req.url,
        error: {
          success: false,
          statusCode: 403,
          message: 'You do not have permission to perform this action',
          error: 'FORBIDDEN',
        },
      })
  );
};
