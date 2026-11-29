import { Injectable } from '@angular/core';
import {
  getHisaarDesktop,
  isDesktopApiUnreachable,
  isHisaarDesktop,
} from './desktop-bridge';

export type AdapterKind = 'web' | 'desktop';

export interface DataAdapterResult<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; retryable?: boolean };
  meta?: { localOnly?: boolean; pendingSync?: boolean; localId?: string };
}

/**
 * Hospital desktop-local business operations via secure IPC → SQLite + outbox.
 * Browser mode never uses this — BackendService keeps HTTP paths.
 */
@Injectable({ providedIn: 'root' })
export class DesktopDataAdapter {
  readonly kind: AdapterKind = 'desktop';
  private readonly productCode = 'HMS';

  isAvailable(): boolean {
    return isHisaarDesktop() && typeof getHisaarDesktop()?.invoke === 'function';
  }

  preferLocalWrites(): boolean {
    return this.isAvailable();
  }

  preferLocalReads(): boolean {
    if (!this.isAvailable()) return false;
    return isDesktopApiUnreachable();
  }

  /** SQLite products_catalog — durable offline pharmacy/POS catalog. */
  async listProducts(): Promise<
    DataAdapterResult<{
      items: Array<{
        local_id?: string;
        server_id?: string;
        sku?: string | null;
        name?: string;
        price_minor?: number;
        stock_qty_milli?: number;
        barcode?: string | null;
        payload_json?: string | null;
      }>;
    }>
  > {
    const result = await this.invokeRead<
      Array<{
        local_id?: string;
        server_id?: string;
        sku?: string | null;
        name?: string;
        price_minor?: number;
        stock_qty_milli?: number;
        barcode?: string | null;
        payload_json?: string | null;
      }>
    >('catalog.listProducts', {}, 'DESKTOP_CATALOG_LIST_FAILED');
    if (!result.ok) return result as DataAdapterResult<never>;
    const items = Array.isArray(result.data) ? result.data : [];
    return { ok: true, data: { items }, meta: { localOnly: true } };
  }

  async createPatient(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientPatientId: string; patient: Record<string, unknown> }>> {
    const clientPatientId = String(
      payload['clientPatientId'] || `hms-patient-${crypto.randomUUID()}`,
    ).trim();
    const firstName = String(payload['firstName'] || '').trim();
    const lastName = String(payload['lastName'] || '').trim();
    const name =
      String(payload['name'] || '').trim() ||
      [firstName, lastName].filter(Boolean).join(' ') ||
      'Patient';

    const result = await this.invokeWrite<{ localId: string; clientPatientId: string }>(
      'patients.create',
      {
        clientPatientId,
        name,
        phone: payload['phone'],
        gender: payload['gender'],
        dateOfBirth: payload['dateOfBirth'],
        mrn: payload['mrn'],
        payload: { ...payload, clientPatientId, firstName, lastName },
      },
      'DESKTOP_PATIENT_FAILED',
    );
    if (!result.ok || !result.data) return result as DataAdapterResult<never>;
    return {
      ok: true,
      data: {
        localId: result.data.localId,
        clientPatientId: result.data.clientPatientId,
        patient: {
          _id: result.data.localId,
          id: result.data.localId,
          clientPatientId: result.data.clientPatientId,
          firstName: firstName || name,
          lastName,
          phone: payload['phone'],
          gender: payload['gender'],
          syncState: 'pending',
          localOnly: true,
        },
      },
      meta: { localOnly: true, pendingSync: true, localId: result.data.localId },
    };
  }

  async listPatients(params?: {
    search?: string;
    limit?: number;
  }): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('patients.list', params || {}, 'DESKTOP_PATIENTS_LIST_FAILED');
  }

  async getPatient(id: string): Promise<DataAdapterResult<unknown>> {
    return this.invokeRead('patients.get', { id }, 'DESKTOP_PATIENT_GET_FAILED');
  }

  async createAppointment(
    payload: Record<string, unknown>,
  ): Promise<
    DataAdapterResult<{ localId: string; clientAppointmentId: string; appointment: Record<string, unknown> }>
  > {
    const clientAppointmentId = String(
      payload['clientAppointmentId'] || `hms-appt-${crypto.randomUUID()}`,
    ).trim();
    const patientLocalId = String(payload['patientId'] || payload['patientLocalId'] || '').trim();
    if (!patientLocalId) {
      return {
        ok: false,
        error: {
          code: 'MISSING_PATIENT',
          message: 'Patient is required for offline appointments.',
          retryable: false,
        },
      };
    }
    const scheduledAt = String(
      payload['appointmentDate'] || payload['scheduledAt'] || new Date().toISOString(),
    );
    const result = await this.invokeWrite<{ localId: string; clientAppointmentId: string }>(
      'appointments.create',
      {
        clientAppointmentId,
        patientLocalId,
        scheduledAt,
        doctorId: payload['doctorId'],
        startTime: payload['startTime'],
        endTime: payload['endTime'],
        consultationFee: payload['consultationFee'],
        payload: { ...payload, clientAppointmentId },
      },
      'DESKTOP_APPOINTMENT_FAILED',
    );
    if (!result.ok || !result.data) return result as DataAdapterResult<never>;
    return {
      ok: true,
      data: {
        localId: result.data.localId,
        clientAppointmentId: result.data.clientAppointmentId,
        appointment: {
          _id: result.data.localId,
          id: result.data.localId,
          clientAppointmentId: result.data.clientAppointmentId,
          patientId: patientLocalId,
          appointmentDate: scheduledAt,
          syncState: 'pending',
          localOnly: true,
        },
      },
      meta: { localOnly: true, pendingSync: true, localId: result.data.localId },
    };
  }

  async listAppointments(params?: {
    patientLocalId?: string;
    limit?: number;
  }): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('appointments.list', params || {}, 'DESKTOP_APPOINTMENTS_LIST_FAILED');
  }

  async createOpdVisit(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientVisitId: string }>> {
    const clientVisitId = String(
      payload['clientEncounterId'] || payload['clientVisitId'] || `hms-opd-${crypto.randomUUID()}`,
    ).trim();
    return this.invokeWrite(
      'opd.visits.create',
      {
        clientVisitId,
        patientLocalId: payload['patientId'] || payload['patientLocalId'],
        visitedAt: payload['openedAt'] || payload['visitedAt'],
        payload: { ...payload, clientEncounterId: clientVisitId },
      },
      'DESKTOP_OPD_FAILED',
    );
  }

  async listOpdVisits(params?: {
    patientLocalId?: string;
    limit?: number;
  }): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('opd.visits.list', params || {}, 'DESKTOP_OPD_LIST_FAILED');
  }

  async createBill(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientBillId: string; bill: Record<string, unknown> }>> {
    const clientBillId = String(payload['clientBillId'] || `hms-bill-${crypto.randomUUID()}`).trim();
    const items = Array.isArray(payload['items']) ? payload['items'] : [];
    const total =
      Number(payload['totalAmount'] ?? payload['paidAmount'] ?? 0) ||
      items.reduce((sum: number, item: { unitPrice?: number; quantity?: number }) => {
        return sum + Number(item.unitPrice || 0) * Number(item.quantity || 1);
      }, 0);
    const paid = Number(payload['paidAmount'] ?? total);
    const result = await this.invokeWrite<{ localId: string; clientBillId: string }>(
      'hospital.bills.create',
      {
        clientBillId,
        patientLocalId: payload['patientId'] || payload['patientLocalId'],
        totalMinor: Math.max(0, Math.round(total * 100)),
        paidMinor: Math.max(0, Math.round(paid * 100)),
        payload: { ...payload, clientBillId },
      },
      'DESKTOP_BILL_FAILED',
    );
    if (!result.ok || !result.data) return result as DataAdapterResult<never>;
    return {
      ok: true,
      data: {
        localId: result.data.localId,
        clientBillId: result.data.clientBillId,
        bill: {
          _id: result.data.localId,
          id: result.data.localId,
          clientBillId: result.data.clientBillId,
          patientId: payload['patientId'],
          totalAmount: total,
          paidAmount: paid,
          syncState: 'pending',
          localOnly: true,
        },
      },
      meta: { localOnly: true, pendingSync: true, localId: result.data.localId },
    };
  }

  async listBills(params?: {
    patientLocalId?: string;
    limit?: number;
  }): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('hospital.bills.list', params || {}, 'DESKTOP_BILLS_LIST_FAILED');
  }

  async createLabOrder(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientLabId: string }>> {
    const clientLabId = String(
      payload['clientLabOrderId'] || payload['clientLabId'] || `hms-lab-${crypto.randomUUID()}`,
    ).trim();
    return this.invokeWrite(
      'lab.orders.create',
      {
        clientLabId,
        patientLocalId: payload['patientId'] || payload['patientLocalId'],
        tests: payload['tests'] || payload['testIds'] || ['CBC'],
        payload: { ...payload, clientLabId },
      },
      'DESKTOP_LAB_FAILED',
    );
  }

  async createExpense(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientExpenseId: string }>> {
    const clientExpenseId = String(
      payload['clientExpenseId'] || `hms-exp-${crypto.randomUUID()}`,
    ).trim();
    return this.invokeWrite(
      'expenses.create',
      {
        clientExpenseId,
        ...payload,
        productCode: this.productCode,
      },
      'DESKTOP_EXPENSE_FAILED',
    );
  }

  async createSale(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientSaleId: string }>> {
    const clientSaleId = String(payload['clientSaleId'] || `hms-sale-${crypto.randomUUID()}`).trim();
    return this.invokeWrite(
      'sales.create',
      {
        ...payload,
        clientSaleId,
        productCode: this.productCode,
      },
      'DESKTOP_SALE_FAILED',
    );
  }

  async createSalesReturn(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientReturnId: string }>> {
    return this.invokeWrite('sales_returns.create', payload, 'DESKTOP_RETURN_FAILED');
  }

  async createPrescription(
    payload: Record<string, unknown>,
  ): Promise<DataAdapterResult<{ localId: string; clientPrescriptionId: string }>> {
    const clientPrescriptionId = String(
      payload['clientPrescriptionId'] || `hms-rx-${crypto.randomUUID()}`,
    ).trim();
    return this.invokeWrite(
      'prescriptions.create',
      {
        ...payload,
        clientPrescriptionId,
        productCode: this.productCode,
      },
      'DESKTOP_PRESCRIPTION_FAILED',
    );
  }

  async listExpenses(
    params?: { limit?: number },
  ): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('expenses.list', params || {}, 'DESKTOP_EXPENSES_LIST_FAILED');
  }

  async listSales(
    params?: { limit?: number },
  ): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('sales.list', params || {}, 'DESKTOP_SALES_LIST_FAILED');
  }

  async getPendingSyncCount(): Promise<number> {
    const desktop = getHisaarDesktop();
    if (!desktop) return 0;
    const result = await desktop.invoke({
      productCode: this.productCode,
      operation: 'sync.getPendingCount',
      payload: {},
    });
    if (!result?.ok) return 0;
    const data = result.data as { pending?: number } | null;
    return Number(data?.pending || 0);
  }

  async listConflicts(): Promise<DataAdapterResult<{ items: unknown[] }>> {
    return this.invokeRead('sync.getConflicts', { status: 'open' }, 'DESKTOP_CONFLICTS_FAILED');
  }

  private async invokeWrite<T>(
    operation: string,
    payload: Record<string, unknown>,
    errorCode: string,
  ): Promise<DataAdapterResult<T>> {
    const desktop = getHisaarDesktop();
    if (!desktop) {
      return {
        ok: false,
        error: { code: 'NOT_DESKTOP', message: 'Desktop bridge is not available.', retryable: false },
      };
    }
    const result = await desktop.invoke({
      productCode: this.productCode,
      operation,
      payload: { ...payload, productCode: this.productCode },
    });
    if (!result?.ok) {
      return {
        ok: false,
        error: {
          code: errorCode,
          message: result?.error || 'Could not save on this device.',
          retryable: true,
        },
      };
    }
    const wrapped = (result.data || {}) as { data?: T; ok?: boolean };
    const data = (wrapped.data || result.data) as T;
    return {
      ok: true,
      data,
      meta: { localOnly: true, pendingSync: true },
    };
  }

  private async invokeRead<T>(
    operation: string,
    payload: Record<string, unknown>,
    errorCode: string,
  ): Promise<DataAdapterResult<T>> {
    const desktop = getHisaarDesktop();
    if (!desktop) {
      return {
        ok: false,
        error: { code: 'NOT_DESKTOP', message: 'Desktop bridge is not available.', retryable: false },
      };
    }
    const result = await desktop.invoke({
      productCode: this.productCode,
      operation,
      payload,
    });
    if (!result?.ok) {
      return {
        ok: false,
        error: {
          code: errorCode,
          message: result?.error || 'Could not read local records.',
          retryable: true,
        },
      };
    }
    return { ok: true, data: result.data as T };
  }
}
