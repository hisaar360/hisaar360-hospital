/**
 * Pure Node checks for POS sale recovery, returns, amend shortfall, and offline stock math.
 */
import * as esbuild from 'esbuild';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';

const root = '/Users/alirandhawa/Hisaar360/hisaar360-hospital';
const outDir = '/tmp/hisaar-pos-sync-pure-tests';
mkdirSync(outDir, { recursive: true });

const outfile = join(outDir, 'pos-sale-recovery.util.cjs');
await esbuild.build({
  entryPoints: [join(root, 'src/app/shared/utils/pos-sale-recovery.util.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile,
});

const harness = `
const assert = require('node:assert/strict');
const {
  cappedReturnRefund,
  recoveryClientReturnId,
  shortfallReturnItems,
  alignedReturnTotal,
  remainingPaidAfterReturns,
} = require(${JSON.stringify(outfile)});

const sale = {
  paidAmount: '100',
  items: [
    { productId: 'prod-a', qty: 2, unitPrice: 50, discount: 0, total: 100, lotId: 'lot-a', lotNumber: 'A1' },
    { productId: 'prod-b', qty: 1, unitPrice: 20, discount: 0, total: 20, lotId: 'lot-b', lotNumber: 'B1' },
  ],
};

// Amend: local bill kept 1 of prod-a and all of prod-b. Server still has the original sale.
const shortfall = shortfallReturnItems(sale, [
  { productId: 'prod-a', qty: 1, lotId: 'lot-a', lotNumber: 'A1' },
  { productId: 'prod-b', qty: 1, lotId: 'lot-b', lotNumber: 'B1' },
]);
assert.equal(shortfall.length, 1);
assert.equal(shortfall[0].productId, 'prod-a');
assert.equal(shortfall[0].qty, 1);
assert.equal(shortfall[0].saleItemIndex, 0);
assert.equal(alignedReturnTotal(sale, shortfall), 50);

// Full cancel of an already saved bill returns every server line.
const cancelItems = shortfallReturnItems(sale, []);
assert.equal(cancelItems.length, 2);
assert.equal(alignedReturnTotal(sale, cancelItems), 120);

// Unchanged local bill creates no recovery return.
assert.equal(shortfallReturnItems(sale, sale.items).length, 0);

// Return retry: refund cannot stay at the original amount after qty is reduced.
assert.equal(cappedReturnRefund(80, 40, 100), 40);
assert.equal(cappedReturnRefund(0, 40, 100), 0);
assert.equal(cappedReturnRefund(30, 40, 20), 20);
assert.equal(remainingPaidAfterReturns(sale, [{ refundAmount: 25 }]), 75);
assert.equal(recoveryClientReturnId('client-sale-01'), 'recover-client-sale-01');
assert.equal(recoveryClientReturnId('client-sale-01', 'cancel'), 'cancel-client-sale-01');

// Offline inventory: displayed stock = cached catalog + signed pending deltas.
const available = (cached, pending) => Math.max(0, cached + pending);
assert.equal(available(10, -2), 8); // offline sale of 2
assert.equal(available(10, -1), 9); // partial return leaves 1 sold
assert.equal(available(10, 0), 10); // full local cancel restores stock
assert.equal(available(8, -2), 6); // server already applied sale, queue still pending: double count
assert.equal(available(8, 1), 9); // recovery return queued after saved sale is mapped

console.log('pos sync pure tests passed');
`;

const harnessPath = join(outDir, 'harness.cjs');
writeFileSync(harnessPath, harness);
const result = spawnSync(process.execPath, [harnessPath], { stdio: 'inherit' });
process.exit(result.status ?? 1);
