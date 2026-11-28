import {
  ApplicationConfig,
  importProvidersFrom,
  provideAppInitializer,
  provideZoneChangeDetection,
} from '@angular/core';
import { provideRouter } from '@angular/router';
import { OverlayModule } from '@angular/cdk/overlay';
import { provideAnimations } from '@angular/platform-browser/animations';
import { provideToastr } from 'ngx-toastr';

import { routes } from './app.routes';
import {
  HTTP_INTERCEPTORS,
  provideHttpClient,
  withInterceptors,
  withInterceptorsFromDi,
} from '@angular/common/http';
import { authInterceptor } from './core/auth.interceptor';
import { errorInterceptor } from './core/error.interceptor';
import { permissionInterceptor } from './core/permission.interceptor';
import { LoadingInterceptor } from './core/loading.interceptor';
import { desktopApiInterceptor } from './core/interceptors/desktop-api.interceptor';
import { warmDesktopHmsApiBase } from './core/desktop/desktop-bridge';

export const appConfig: ApplicationConfig = {
  providers: [
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideAppInitializer(() => warmDesktopHmsApiBase()),
    provideRouter(routes),
    provideAnimations(),
    importProvidersFrom(OverlayModule),
    provideHttpClient(
      withInterceptors([
        desktopApiInterceptor,
        permissionInterceptor,
        authInterceptor,
        errorInterceptor,
      ]),
      withInterceptorsFromDi()
    ),
    { provide: HTTP_INTERCEPTORS, useClass: LoadingInterceptor, multi: true },
    provideToastr(),
  ],
};
