import {
  cappedReturnRefund,
  recoveryClientReturnId,
  shortfallReturnItems,
} from './pos-sale-recovery.util';
import { Sale } from '../models/hospital.model';

const sale = {
  _id: 'sale-1',
  storeId: 'store-1',
  invoiceNo: 'SAL-1',
  saleDate: '2026-12-24',
  subtotal: '100',
  discount: '0',
  tax: '0',
  total: '100',
  paidAmount: '100',
  paymentStatus: 'paid',
  status: 'completed',
  items: [
    {
      productId: 'prod-a',
      qty: 2,
      unitPrice: 50,
      discount: 0,
      total: 100,
      lotId: 'lot-a',
      lotNumber: 'A1',
    },
  ],
} as Sale;

describe('POS sale recovery', () => {
  it('returns only the qty removed from an already saved bill', () => {
    const items = shortfallReturnItems(sale, [
      { productId: 'prod-a', qty: 1, lotId: 'lot-a', lotNumber: 'A1' },
    ]);
    expect(items.length).toBe(1);
    expect(items[0].qty).toBe(1);
    expect(items[0].saleItemIndex).toBe(0);
  });

  it('caps a refund to the aligned return total', () => {
    expect(cappedReturnRefund(80, 40, 100)).toBe(40);
  });

  it('keeps a stable recovery return id', () => {
    expect(recoveryClientReturnId('client-sale-01')).toBe('recover-client-sale-01');
  });
});
