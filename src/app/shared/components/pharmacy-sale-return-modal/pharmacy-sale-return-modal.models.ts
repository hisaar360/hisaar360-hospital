export interface PharmacySaleReturnLine {
  productId: string;
  saleItemIndex: number;
  lotId?: string | null;
  lotNumber?: string | null;
  expiryDate?: string | null;
  name: string;
  sku: string;
  soldQty: number;
  alreadyReturnedQty: number;
  maxQty: number;
  qty: number;
  unitPrice: number;
  /** Original discounted line total for the sold quantity. */
  lineTotal: number;
  reason: string;
}
