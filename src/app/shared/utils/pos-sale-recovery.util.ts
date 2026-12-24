import { CreateSalesReturnPayload, Sale, SaleItem, SalesReturn } from '../models/hospital.model';
import { matchSaleLineIndex } from './pharmacy-return-lines.util';

const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

const qtyNumber = (value: unknown): number => {
  const numeric = Number(value || 0);
  return Number.isFinite(numeric) ? numeric : 0;
};

export function recoveryClientReturnId(
  clientSaleId: string,
  kind: 'edit' | 'cancel' = 'edit',
): string {
  const prefix = kind === 'cancel' ? 'cancel-' : 'recover-';
  return `${prefix}${String(clientSaleId || '').trim()}`.slice(0, 80);
}

export function saleLineReturnTotal(line: SaleItem, qty: number): number {
  const sold = qtyNumber(line.qty);
  const returning = qtyNumber(qty);
  if (sold <= 0 || returning <= 0) {
    return 0;
  }
  const lineTotal = Number(line.total);
  if (Number.isFinite(lineTotal) && lineTotal > 0) {
    return roundMoney((lineTotal * returning) / sold);
  }
  const unitPrice = qtyNumber(line.unitPrice);
  const discount = qtyNumber(line.discount);
  const proratedDiscount = (discount * returning) / sold;
  return roundMoney(Math.max(returning * unitPrice - proratedDiscount, 0));
}

export function alignedReturnTotal(
  sale: Sale,
  items: Array<{ saleItemIndex?: number; qty: number }>,
): number {
  return roundMoney(
    items.reduce((sum, item) => {
      const index = item.saleItemIndex;
      const line = index != null ? sale.items?.[index] : undefined;
      if (!line) {
        return sum;
      }
      return sum + saleLineReturnTotal(line, item.qty);
    }, 0),
  );
}

export function remainingPaidAfterReturns(sale: Sale, previous: SalesReturn[]): number {
  const refunded = (previous || []).reduce(
    (sum, record) => sum + qtyNumber(record.refundAmount),
    0,
  );
  return Math.max(0, roundMoney(qtyNumber(sale.paidAmount) - refunded));
}

/** Keep the cashier refund, but never above the aligned lines or remaining paid amount. */
export function cappedReturnRefund(
  requested: number | null | undefined,
  alignedTotal: number,
  remainingPaid: number,
): number {
  const cap = Math.max(0, Math.min(roundMoney(alignedTotal), roundMoney(remainingPaid)));
  if (requested == null) {
    return cap;
  }
  const asked = Number(requested);
  if (!Number.isFinite(asked) || asked <= 0) {
    return 0;
  }
  return roundMoney(Math.min(asked, cap));
}

/** Qty the server sale still holds above the locally edited queued bill. */
export function shortfallReturnItems(
  serverSale: Sale,
  localItems: SaleItem[],
): CreateSalesReturnPayload['items'] {
  const localQty = (serverSale.items || []).map(() => 0);
  const unmatched: SaleItem[] = [];

  for (const item of localItems || []) {
    const qty = qtyNumber(item.qty);
    if (qty <= 0) {
      continue;
    }
    const index = matchSaleLineIndex(serverSale.items || [], {
      productId: String(item.productId || ''),
      qty,
      lotId: item.lotId,
      lotNumber: item.lotNumber,
    });
    if (index == null) {
      unmatched.push(item);
      continue;
    }
    localQty[index] += qty;
  }

  for (const item of unmatched) {
    let leftover = qtyNumber(item.qty);
    (serverSale.items || []).forEach((line, index) => {
      if (leftover <= 0 || String(line.productId) !== String(item.productId)) {
        return;
      }
      const room = Math.max(qtyNumber(line.qty) - localQty[index], 0);
      const take = Math.min(room, leftover);
      localQty[index] += take;
      leftover -= take;
    });
  }

  const items: CreateSalesReturnPayload['items'] = [];
  (serverSale.items || []).forEach((line, index) => {
    const shortfall = roundMoney(qtyNumber(line.qty) - localQty[index]);
    if (shortfall <= 0.000001) {
      return;
    }
    items.push({
      productId: String(line.productId),
      qty: shortfall,
      saleItemIndex: index,
      lotId: line.lotId || undefined,
      lotNumber: line.lotNumber || undefined,
      expiryDate: line.expiryDate || undefined,
      reason: 'Recovered offline bill edit',
    });
  });
  return items;
}
