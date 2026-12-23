export interface PharmacyReturnSaleLineRef {
  productId: string;
  lotId?: string | null;
  lotNumber?: string | null;
  qty?: number | string;
}

export interface PharmacyReturnHistoryItem {
  productId: string;
  qty: number | string;
  saleItemIndex?: number | null;
  lotId?: string | null;
  lotNumber?: string | null;
}

export function optionalMongoId(value: unknown): string | undefined {
  const id = String(value || '').trim();
  return /^[0-9a-fA-F]{24}$/.test(id) ? id : undefined;
}

const qtyNumber = (value: unknown): number => {
  const numeric = Number(value || 0);
  return Number.isFinite(numeric) ? numeric : 0;
};

const normalizeLotNumber = (value: unknown): string =>
  String(value || '')
    .trim()
    .toUpperCase();

export const matchSaleLineIndex = (
  saleItems: PharmacyReturnSaleLineRef[],
  returnItem: PharmacyReturnHistoryItem,
): number | null => {
  const productId = String(returnItem?.productId || '').trim();
  if (!productId) {
    return null;
  }

  if (
    returnItem.saleItemIndex !== undefined &&
    returnItem.saleItemIndex !== null &&
    String(returnItem.saleItemIndex) !== ''
  ) {
    const index = Number(returnItem.saleItemIndex);
    if (
      Number.isInteger(index) &&
      saleItems[index] &&
      String(saleItems[index].productId) === productId
    ) {
      return index;
    }
  }

  const lotId = String(returnItem.lotId || '').trim();
  if (lotId) {
    const index = saleItems.findIndex(
      (line) =>
        String(line.productId) === productId && String(line.lotId || '').trim() === lotId,
    );
    if (index >= 0) {
      return index;
    }
  }

  const lotNumber = normalizeLotNumber(returnItem.lotNumber);
  if (lotNumber) {
    const matches = saleItems
      .map((line, index) => ({ line, index }))
      .filter(
        ({ line }) =>
          String(line.productId) === productId &&
          normalizeLotNumber(line.lotNumber) === lotNumber,
      );
    if (matches.length === 1) {
      return matches[0].index;
    }
  }

  return null;
};

/** Returned qty for each original sale line / batch. */
export function allocateReturnedQtyToSaleLines(
  saleItems: PharmacyReturnSaleLineRef[],
  returns: Array<{ items?: PharmacyReturnHistoryItem[] }>,
): number[] {
  const returned = saleItems.map(() => 0);
  const unallocated = new Map<string, number>();

  for (const record of returns) {
    for (const item of record.items || []) {
      const qty = qtyNumber(item.qty);
      if (qty <= 0) {
        continue;
      }
      const index = matchSaleLineIndex(saleItems, item);
      if (index != null) {
        returned[index] += qty;
        continue;
      }
      const productId = String(item.productId || '');
      unallocated.set(productId, (unallocated.get(productId) || 0) + qty);
    }
  }

  saleItems.forEach((line, index) => {
    const productId = String(line.productId || '');
    let leftover = unallocated.get(productId) || 0;
    if (leftover <= 0) {
      return;
    }
    const room = Math.max(qtyNumber(line.qty) - returned[index], 0);
    const take = Math.min(room, leftover);
    returned[index] += take;
    unallocated.set(productId, leftover - take);
  });

  return returned;
}

export function remainingQtyForSaleLines(
  saleItems: PharmacyReturnSaleLineRef[],
  returns: Array<{ items?: PharmacyReturnHistoryItem[] }>,
): number[] {
  const returned = allocateReturnedQtyToSaleLines(saleItems, returns);
  return saleItems.map((line, index) =>
    Math.max(qtyNumber(line.qty) - Number(returned[index] || 0), 0),
  );
}
