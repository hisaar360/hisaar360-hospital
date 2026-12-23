import {
  CreateSalePayload,
  CreateSalesReturnPayload,
  Sale,
  SaleItem,
} from '../models/hospital.model';
import { optionalMongoId } from './pharmacy-return-lines.util';

const mongoId = (value: unknown): string | undefined => optionalMongoId(value);

const text = (value: unknown, max: number): string | undefined => {
  const normalized = String(value ?? '').trim();
  if (!normalized) {
    return undefined;
  }
  return normalized.slice(0, max);
};

const isoDate = (value: unknown): string | undefined => {
  if (value == null || value === '') {
    return undefined;
  }
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const money = (value: unknown): number | undefined => {
  if (value == null || value === '') {
    return undefined;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
};

const saleItemPayload = (item: SaleItem): CreateSalePayload['items'][number] | null => {
  const productId = mongoId(item.productId);
  const qty = money(item.qty);
  if (!productId || !qty || qty <= 0) {
    return null;
  }
  const lotId = mongoId(item.lotId);
  const lotNumber = text(item.lotNumber, 100);
  const expiryDate = isoDate(item.expiryDate);
  return {
    productId,
    qty,
    ...(money(item.unitPrice) != null ? { unitPrice: money(item.unitPrice) } : {}),
    ...(money(item.discount) != null ? { discount: money(item.discount) } : {}),
    ...(money(item.tax) != null ? { tax: money(item.tax) } : {}),
    ...(lotId ? { lotId } : {}),
    ...(lotNumber ? { lotNumber } : {}),
    ...(expiryDate ? { expiryDate } : {}),
  };
};

/** Keep only fields the sale API accepts, and drop invalid optional ids. */
export function sanitizeSalePayload(payload: CreateSalePayload): CreateSalePayload {
  const storeId = mongoId(payload.storeId) || String(payload.storeId || '');
  const items = (payload.items || [])
    .map((item) => saleItemPayload(item))
    .filter((item): item is CreateSalePayload['items'][number] => Boolean(item));
  const paymentMethod = payload.paymentMethod;
  const sanitized: CreateSalePayload = {
    storeId,
    saleDate: isoDate(payload.saleDate) || new Date().toISOString(),
    items,
    status: payload.status || 'completed',
    paidAmount: money(payload.paidAmount) ?? 0,
    settlementMode: payload.settlementMode === 'ENCOUNTER' ? 'ENCOUNTER' : 'COUNTER',
  };

  const customerId = mongoId(payload.customerId);
  const registerSessionId = mongoId(payload.registerSessionId);
  const patientId = mongoId(payload.patientId);
  const encounterId = mongoId(payload.encounterId);
  const hospitalId = mongoId(payload.hospitalId);
  const prescriptionId = mongoId(payload.prescriptionId);
  const attributedDoctorId = mongoId(payload.attributedDoctorId);
  const clientSaleId = text(payload.clientSaleId, 80);
  const counterBillNo = text(payload.counterBillNo, 40);
  const note = text(payload.note, 1000);
  const paymentReferenceNo = text(payload.paymentReferenceNo, 100);
  const bankName = text(payload.bankName, 100);

  if (customerId) sanitized.customerId = customerId;
  if (registerSessionId) sanitized.registerSessionId = registerSessionId;
  if (patientId) sanitized.patientId = patientId;
  if (encounterId) sanitized.encounterId = encounterId;
  if (hospitalId) sanitized.hospitalId = hospitalId;
  if (prescriptionId) sanitized.prescriptionId = prescriptionId;
  if (attributedDoctorId) sanitized.attributedDoctorId = attributedDoctorId;
  if (clientSaleId && clientSaleId.length >= 8) sanitized.clientSaleId = clientSaleId;
  if (counterBillNo && counterBillNo.length >= 3) sanitized.counterBillNo = counterBillNo;
  if (note) sanitized.note = note;
  if (paymentMethod) sanitized.paymentMethod = paymentMethod;
  if (paymentReferenceNo && paymentReferenceNo.length >= 2) {
    sanitized.paymentReferenceNo = paymentReferenceNo;
  }
  if (bankName && bankName.length >= 2) sanitized.bankName = bankName;

  return sanitized;
}

export function sanitizeSalesReturnPayload(
  payload: CreateSalesReturnPayload,
  sale?: Sale | null,
): CreateSalesReturnPayload {
  const saleId = mongoId(payload.saleId) || String(payload.saleId || '');
  const items = (payload.items || [])
    .map((item) => {
      const productId = mongoId(item.productId);
      const qty = money(item.qty);
      if (!productId || !qty || qty <= 0) {
        return null;
      }
      const saleItemIndex =
        item.saleItemIndex != null && Number.isInteger(Number(item.saleItemIndex))
          ? Number(item.saleItemIndex)
          : undefined;
      const saleLine =
        saleItemIndex != null ? sale?.items?.[saleItemIndex] : undefined;
      const lotId = mongoId(item.lotId || saleLine?.lotId);
      const lotNumber = text(item.lotNumber || saleLine?.lotNumber, 100);
      const expiryDate = isoDate(item.expiryDate || saleLine?.expiryDate);
      const reason = text(item.reason, 500);
      return {
        productId,
        qty,
        ...(saleItemIndex != null ? { saleItemIndex } : {}),
        ...(lotId ? { lotId } : {}),
        ...(lotNumber ? { lotNumber } : {}),
        ...(expiryDate ? { expiryDate } : {}),
        ...(reason ? { reason } : {}),
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const sanitized: CreateSalesReturnPayload = {
    saleId,
    returnDate: isoDate(payload.returnDate) || new Date().toISOString(),
    items,
  };
  const refundAmount = money(payload.refundAmount);
  const registerSessionId = mongoId(payload.registerSessionId);
  const clientReturnId = text(payload.clientReturnId, 80);
  const paymentReferenceNo = text(payload.paymentReferenceNo, 100);
  if (refundAmount != null) sanitized.refundAmount = refundAmount;
  if (payload.paymentMethod) sanitized.paymentMethod = payload.paymentMethod;
  if (paymentReferenceNo && paymentReferenceNo.length >= 2) {
    sanitized.paymentReferenceNo = paymentReferenceNo;
  }
  if (registerSessionId) sanitized.registerSessionId = registerSessionId;
  if (clientReturnId && clientReturnId.length >= 8) sanitized.clientReturnId = clientReturnId;
  return sanitized;
}
