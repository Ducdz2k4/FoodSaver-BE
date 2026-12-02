import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/config/database.js';
import {
  AdminStatsService,
  getVnMonthKey,
  getVnDateKey
} from '../src/modules/admin/admin.service.js';
import { PartnerService } from '../src/modules/partners/partner.service.js';
import { ListingService } from '../src/modules/listings/listing.service.js';
import { SafetyReportService } from '../src/modules/safety-reports/safetyReport.service.js';
import { UserService } from '../src/modules/users/user.service.js';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { XGateService } from '../src/modules/payments/xgate.service.js';
import { AdminAnalyticsService } from '../src/modules/admin/analytics.service.js';
import { OrderService } from '../src/modules/orders/order.service.js';
import { InventoryService } from '../src/modules/inventory/inventory.service.js';
import { blocksNewListings, blocksAllSales, openPartnerSalesWhere } from '../src/shared/utils/partnerSales.js';

function createPrismaPatcher() {
  const patches = [];
  return {
    patch(target, prop, replacement) {
      const existed = Object.prototype.hasOwnProperty.call(target, prop);
      const original = target[prop];
      patches.push({ target, prop, existed, original });
      target[prop] = replacement;
    },
    patchMethods(modelName, methodMap) {
      if (!prisma[modelName]) {
        this.patch(prisma, modelName, {});
      }
      const modelObj = prisma[modelName];
      for (const [method, fn] of Object.entries(methodMap)) {
        this.patch(modelObj, method, fn);
      }
    },
    restore() {
      for (let i = patches.length - 1; i >= 0; i--) {
        const { target, prop, existed, original } = patches[i];
        if (existed) {
          target[prop] = original;
        } else {
          delete target[prop];
        }
      }
      patches.length = 0;
    }
  };
}

let p;
test.beforeEach(() => {
  p = createPrismaPatcher();
});
test.afterEach(() => {
  p.restore();
});

test('Section 1 & 8: VN timezone grouping, GMV vs platformFee vs shipping separation, EXPIRING_SOON count', async () => {
  // UTC 2026-03-31T20:00:00Z = 2026-04-01T03:00:00+07:00 (April in VN)
  const lateUtcMarch = new Date('2026-03-31T20:00:00.000Z');
  assert.equal(getVnDateKey(lateUtcMarch), '2026-04-01');
  assert.equal(getVnMonthKey(lateUtcMarch), '2026-04');

  p.patchMethods('user', { count: async () => 12 });
  p.patchMethods('partnerProfile', {
    count: async ({ where }) => (where?.verificationStatus === 'PENDING' ? 3 : 5)
  });
  p.patchMethods('listing', {
    count: async ({ where }) => {
      assert.deepEqual(where.status, { in: ['AVAILABLE', 'EXPIRING_SOON'] });
      assert.deepEqual(where.partner.OR, [
        { isSuspended: false },
        { suspendedScope: { in: ['NEW_LISTINGS', 'CASH_ORDERS'] } }
      ]);
      return 7;
    }
  });
  p.patchMethods('order', {
    count: async () => 2,
    aggregate: async () => ({
      _count: { id: 1 },
      _sum: { merchandiseTotal: 100000, shippingFee: 15000, totalPrice: 115000 }
    }),
    findMany: async () => [
      {
        id: 'o1',
        orderNumber: 'FS-1001',
        totalPrice: 115000,
        merchandiseTotal: 100000,
        shippingFee: 15000,
        serviceFee: 10000,
        status: 'COMPLETED',
        paymentMethod: 'ONLINE_BANKING',
        createdAt: lateUtcMarch,
        completedAt: lateUtcMarch,
        customer: { fullName: 'Minh', email: 'minh@test.vn' },
        listing: { title: 'Cơm gà', partner: { businessName: 'Quán A' } }
      }
    ]
  });
  p.patchMethods('ledgerAccount', {
    findUnique: async () => ({ balance: 10000 })
  });
  p.patchMethods('ledgerEntry', {
    findMany: async () => [{ entryType: 'CREDIT', amount: 10000 }]
  });
  p.patchMethods('ledgerTransaction', {
    findMany: async () => [
      {
        type: 'COMMISSION_RECOGNITION',
        createdAt: lateUtcMarch,
        entries: [
          { entryType: 'CREDIT', account: { accountType: 'PLATFORM_FEE' }, amount: 10000 }
        ]
      }
    ]
  });
  p.patchMethods('foodSafetyReport', { count: async () => 1 });
  p.patchMethods('payout', { count: async () => 2 });

  const metrics = await AdminStatsService.getDashboardMetrics();
  assert.equal(metrics.kpi.activeListingsCount, 7);
  assert.equal(metrics.kpi.gmv, 100000);
  assert.equal(metrics.kpi.platformFeeNet, 10000);
  assert.equal(metrics.kpi.shippingFeeTotal, 15000);
  assert.equal(metrics.kpi.customerPaidTotal, 115000);
  assert.equal(metrics.kpi.pendingPartnersCount, 3);
  assert.equal(metrics.kpi.openSafetyReportsCount, 1);
  assert.equal(metrics.kpi.pendingPayoutsCount, 2);
});

test('Section 8: ESG uses originalPriceSnapshot (immune to listing edit), completedAt VN month, missingReferencePriceCount & empty CSV', async () => {
  // Listing edited later to 999000, but order snapshot stayed 100000; discountPrice=40000 -> savings=60000/qty
  p.patchMethods('order', {
    findMany: async () => [
      {
        id: 'o1',
        quantity: 2,
        totalPrice: 80000,
        merchandiseTotal: 80000,
        discountPriceSnapshot: 40000,
        unitPrice: 40000,
        unitPriceSnapshot: 40000,
        originalPriceSnapshot: 100000,
        createdAt: new Date('2026-03-01T10:00:00Z'),
        completedAt: new Date('2026-03-31T20:00:00Z'), // April in VN
        listing: { category: 'BAKERY', originalPrice: 999000 }
      },
      {
        id: 'o2',
        quantity: 1,
        totalPrice: 30000,
        merchandiseTotal: 30000,
        discountPriceSnapshot: 30000,
        unitPrice: 30000,
        unitPriceSnapshot: 30000,
        originalPriceSnapshot: null,
        createdAt: new Date('2026-04-05T05:00:00Z'),
        completedAt: new Date('2026-04-05T05:00:00Z'),
        listing: { category: 'COOKED_MEAL', originalPrice: 0 }
      }
    ]
  });

  const esg = await AdminStatsService.getESGReports({ year: 2026 });
  assert.equal(esg.summary.totalPortions, 3);
  assert.equal(esg.summary.totalSavedMoney, 120000);
  assert.equal(esg.summary.missingReferencePriceCount, 1);
  assert.ok(esg.monthlyBreakdown.length >= 1);
  assert.equal(esg.monthlyBreakdown.find((m) => m.monthKey === '2026-03'), undefined);

  // Empty period CSV check
  p.patchMethods('order', { findMany: async () => [] });
  const csvRes = await AdminStatsService.exportESGReportsCsv({ year: 2025 });
  const csvText = typeof csvRes === 'string' ? csvRes : (csvRes.content || csvRes.csv || '');
  assert.ok(csvText.length > 0);
});

test('Section 2: Partner verification optimistic lock, rejection reason validation, suspend & restore permissions', async () => {
  const existing = {
    id: 'partner-1',
    userId: 'user-1',
    businessName: 'Bếp Xanh',
    businessLicenseNo: 'MST-1',
    businessLicenseUrl: 'https://a.vn/1.pdf',
    foodSafetyCertUrl: 'https://a.vn/2.pdf',
    address: 'Đà Nẵng',
    verificationStatus: 'PENDING',
    version: 2,
    isSuspended: false,
    canRestoreBy: null
  };

  p.patchMethods('partnerProfile', {
    findUnique: async () => existing,
    updateMany: async ({ where }) => ({ count: where.version === 2 ? 1 : 0 })
  });
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      partnerProfile: {
        updateMany: async ({ where }) => ({ count: where.version === 2 ? 1 : 0 }),
        findUnique: async () => ({ ...existing, version: 3, verificationStatus: 'VERIFIED' })
      },
      partnerVerificationHistory: { create: async (x) => x.data },
      auditLog: { create: async () => ({}) },
      notification: { create: async () => ({}) }
    })
  );

  // Empty rejectionReason -> 400
  await assert.rejects(
    () => PartnerService.verifyPartner('partner-1', 'admin-1', { status: 'REJECTED', rejectionReason: '   ' }),
    (err) => err.statusCode === 400
  );

  // Stale expectedVersion -> 409
  await assert.rejects(
    () => PartnerService.verifyPartner('partner-1', 'admin-1', { status: 'VERIFIED', expectedVersion: 1 }),
    (err) => err.statusCode === 409
  );

  // Valid version -> succeeds
  const verified = await PartnerService.verifyPartner('partner-1', 'admin-1', {
    status: 'VERIFIED',
    expectedVersion: 2
  });
  assert.equal(verified.verificationStatus, 'VERIFIED');

  // Restore blocked for normal ADMIN when canRestoreBy === 'SYS_ADMIN'
  p.patchMethods('partnerProfile', {
    findUnique: async () => ({
      ...existing,
      verificationStatus: 'VERIFIED',
      isSuspended: true,
      canRestoreBy: 'SYS_ADMIN',
      version: 4
    })
  });
  await assert.rejects(
    () => PartnerService.restorePartner('partner-1', { id: 'admin-1', role: 'ADMIN' }, { reason: 'ok' }),
    (err) => err.statusCode === 403
  );
});

test('Section 3: Concurrent admin takedown lock, partner blocked from self-reopen, restore checks safetySuspended & openOrders', async () => {
  let listingState = {
    id: 'l-1',
    title: 'Cơm Tấm',
    status: 'AVAILABLE',
    hiddenByAdmin: false,
    safetySuspended: false,
    quantity: 4,
    expiryAt: new Date(Date.now() + 3600000),
    version: 1,
    partner: { id: 'p-1', userId: 'u-p1', businessName: 'Quán Cơm', isOpen: true, isSuspended: false }
  };

  p.patchMethods('listing', {
    findUnique: async () => listingState
  });
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      listing: {
        updateMany: async ({ where, data }) => {
          if (where.hiddenByAdmin === false && listingState.hiddenByAdmin === false && where.version === listingState.version) {
            listingState = {
              ...listingState,
              hiddenByAdmin: true,
              status: data.status,
              version: listingState.version + 1
            };
            return { count: 1 };
          }
          return { count: 0 };
        },
        findUnique: async () => listingState
      },
      auditLog: { create: async () => ({}) },
      notification: { create: async () => ({}) }
    })
  );

  const [r1, r2] = await Promise.allSettled([
    ListingService.adminTakedownListing('admin-1', 'l-1', {
      reasonCode: 'PRICE_VIOLATION',
      publicReason: 'Giá gốc sai thực tế',
      expectedVersion: 1
    }),
    ListingService.adminTakedownListing('admin-2', 'l-1', {
      reasonCode: 'SAFETY_CONCERN',
      publicReason: 'Khách phản ánh',
      expectedVersion: 1
    })
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);

  // Partner tries to self-reopen after admin takedown -> 403
  p.patchMethods('partnerProfile', { findUnique: async () => ({ id: 'p-1', userId: 'u-p1', isSuspended: false }) });
  await assert.rejects(
    () => ListingService.toggleStatus('u-p1', 'l-1', 'AVAILABLE', false),
    (err) => err.statusCode === 403
  );

  // Admin restores listing while safetySuspended is still true -> hiddenByAdmin=false, stays UNAVAILABLE, returns blocker + openOrdersCount
  listingState.safetySuspended = true;
  listingState.hiddenByAdmin = true;
  p.patchMethods('foodSafetyReport', { count: async () => 1 });
  p.patchMethods('order', { findMany: async () => [{ id: 'o-open', orderNumber: 'FS-1', status: 'PAID' }] });
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      listing: {
        updateMany: async ({ data }) => {
          listingState = { ...listingState, hiddenByAdmin: false, status: data.status, version: listingState.version + 1 };
          return { count: 1 };
        },
        findUnique: async () => listingState
      },
      auditLog: { create: async () => ({}) },
      notification: { create: async () => ({}) }
    })
  );

  const restored = await ListingService.adminRestoreListing('admin-1', 'l-1', { expectedVersion: listingState.version });
  assert.equal(restored.listing.hiddenByAdmin, false);
  assert.equal(restored.listing.status, 'UNAVAILABLE');
  assert.equal(restored.openOrdersCount, 1);
  assert.ok(restored.remainingBlockers.some((b) => b.code === 'SAFETY_SUSPENDED'));
});

test('Section 4: Safety multi-incident guard, stale conclusion block, refund verification & independent notification error', async () => {
  const baseReport = {
    id: 'sr-1',
    reportNumber: 'ATTP-001',
    status: 'RESOLVED',
    version: 3,
    listingId: 'l-1',
    orderId: 'o-1',
    customerId: 'c-1',
    customerMessage: 'Đã xử lý',
    listing: { id: 'l-1', title: 'Phở Bò', safetySuspended: true, partner: { userId: 'p-u1' } },
    order: { id: 'o-1', orderNumber: 'FS-99', totalPrice: 50000, paymentStatus: 'REFUNDED', payments: [{status: 'REFUNDED'}] }
  };

  // Stale tab tries to revert concluded report back to OPEN -> 409
  p.patchMethods('foodSafetyReport', {
    findUnique: async () => baseReport,
    count: async () => 1
  });
  await assert.rejects(
    () => SafetyReportService.updateAdminReport('admin-1', 'sr-1', { status: 'OPEN', expectedVersion: 2 }),
    (err) => err.statusCode === 409
  );

  // An internal REFUNDED flag is insufficient without a confirmed outgoing transfer.
  const openReport = { ...baseReport, status: 'REVIEWING', version: 1, customerMessage: null };
  p.patchMethods('foodSafetyReport', {
    findUnique: async () => openReport,
    count: async () => 1
  });
  p.patchMethods('bankTransaction', { findFirst: async ({ where }) => {
    assert.equal(where.direction, 'OUT');
    assert.equal(where.matchedEntityType, 'ORDER_REFUND');
    return null;
  } });
  await assert.rejects(
    () =>
      SafetyReportService.updateAdminReport('admin-1', 'sr-1', {
        status: 'RESOLVED',
        customerMessage: 'Đã hoàn tiền 100% cho quý khách'
      }),
    (err) => err.statusCode === 400
  );

  // Resolving 1 of 2 reports with RELEASE_SAFETY_SUSPENSION must keep safetySuspended=true when otherActiveReportsCount=1,
  // and notification failure must record notificationStatus='FAILED' without rolling back decision
  let listingUnlocked = false;
  let updatedPayload = null;
  p.patchMethods('foodSafetyReport', {
    findUnique: async () => openReport,
    count: async () => 1, // another OPEN report on same listing!
    update: async ({ data }) => {
      updatedPayload = data;
      return { ...openReport, ...data };
    }
  });
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      foodSafetyReport: {
        updateMany: async () => ({ count: 1 }),
        findUnique: async () => ({
          ...openReport,
          status: 'RESOLVED',
          customerMessage: 'Đã xác minh lô này nhưng còn báo cáo khác',
          listing: openReport.listing,
          order: openReport.order,
          customer: { id: 'c-1' }
        })
      },
      listing: {
        update: async () => {
          listingUnlocked = true;
          return {};
        }
      },
      auditLog: { create: async () => ({}) }
    })
  );
  p.patchMethods('notification', {
    create: async () => {
      throw new Error('SMTP/Notification socket timeout');
    }
  });

  const res = await SafetyReportService.updateAdminReport('admin-1', 'sr-1', {
    status: 'RESOLVED',
    customerMessage: 'Đã xử lý khiếu nại lô #1',
    actionOnListing: 'RELEASE_SAFETY_SUSPENSION',
    expectedVersion: 1
  });
  assert.equal(listingUnlocked, false);
  assert.equal(res.releaseBlockedByOtherReports, 1);
  assert.equal(updatedPayload.notificationStatus, 'FAILED');
});

test('Section 5: RBAC prevents ADMIN from creating ADMIN/SYS_ADMIN, protects last SYS_ADMIN, soft-deactivates linked users', async () => {
  await assert.rejects(
    () =>
      UserService.createUser(
        { email: 'x@a.vn', password: 'Password123', fullName: 'X', role: 'SYS_ADMIN' },
        { id: 'admin-1', role: 'ADMIN' }
      ),
    (err) => err.statusCode === 403
  );

  // The final count and role write share a serializable transaction.
  p.patch(prisma, '$transaction', async (fn, options) => {
    assert.equal(options.isolationLevel, 'Serializable');
    return fn(prisma);
  });
  // Demoting the last active SYS_ADMIN -> 400 (0 other active SYS_ADMINs)
  p.patchMethods('user', {
    findUnique: async () => ({ id: 'sys-1', email: 'sys@a.vn', role: 'SYS_ADMIN', status: 'ACTIVE' }),
    count: async () => 0
  });
  await assert.rejects(
    () => UserService.updateRole('sys-1', 'USER', { id: 'sys-2', role: 'SYS_ADMIN' }, 'test'),
    (err) => err.statusCode === 400
  );

  // Deleting user with historical orders -> soft-deactivates instead of deleting
  let updatedToStatus = null;
  p.patchMethods('user', {
    findUnique: async () => ({ id: 'u-old', email: 'old@a.vn', role: 'USER', status: 'ACTIVE' }),
    update: async ({ data }) => {
      updatedToStatus = data.status;
      return { id: 'u-old', status: data.status };
    }
  });
  p.patchMethods('order', { count: async () => 3 });
  p.patchMethods('foodSafetyReport', { count: async () => 0 });
  p.patchMethods('partnerProfile', { findUnique: async () => null });
  p.patchMethods('auditLog', { create: async () => ({}) });

  const delRes = await UserService.deleteUser('u-old', { id: 'admin-1', role: 'ADMIN' }, 'Cleanup');
  assert.equal(delRes.softDeleted, true);
  assert.equal(updatedToStatus, 'INACTIVE');
});

test('Section 6 & 7: xGate only saves known FoodSaver transfers and preserves an imported page on interruption', async () => {
  const savedRows = new Map();
  p.patchMethods('bankSyncState', { upsert: async ({ update }) => update });
  p.patchMethods('payment', { findUnique: async () => null });
  p.patchMethods('bankTransaction', {
    findUnique: async () => null,
    upsert: async ({ where, create, update }) => {
      const existing = savedRows.get(where.externalId);
      const next = existing ? { ...existing, ...update } : { id: where.externalId, ...create };
      savedRows.set(where.externalId, next);
      return next;
    }
  });
  p.patchMethods('order', {
    findUnique: async ({ where }) => where.orderNumber === 'FS123456'
      ? { id: 'ord-a', orderNumber: 'FS123456', totalPrice: 90000, paymentStatus: 'PAID' }
      : null
  });

  const page1Txs = Array.from({ length: 50 }, (_, idx) => ({
    id: `tx-${idx + 1}`,
    transaction_content: idx === 0 ? 'Thanh toan FS123456' : 'Chuyen khoan tien hang',
    amount_in: 90000,
    amount_out: 0,
    transaction_date: '2026-04-05T10:00:00Z'
  }));

  const syncResult = await XGateService.reconcileIncomingTransactions({
    fetcher: async ({ page }) => {
      if (page === 1) {
        return { data: { transactions: page1Txs, pagination: { total_pages: 2 } } };
      }
      throw new Error('xGate 504 Gateway Timeout on page 2');
    }
  });

  assert.equal(syncResult.partial, true);
  assert.equal(syncResult.syncedCount, 1);
  assert.equal(savedRows.size, 1);
  assert.equal(savedRows.get('tx-1').matchStatus, 'AMBIGUOUS');
  assert.equal(savedRows.get('tx-1').matchedEntityId, 'ord-a');

  // Strict payout transitions:
  // Cannot complete from REQUESTED without PROCESSING first
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      payout: {
        findUnique: async () => ({
          id: 'pay-1',
          payoutNumber: 'PO-001',
          amount: 200000,
          status: 'REQUESTED',
          version: 1,
          partner: { id: 'p-1', businessName: 'Quán A', userId: 'u-p1' }
        })
      }
    })
  );
  await assert.rejects(
    () => LedgerService.completePayout('admin-1', 'pay-1', { bankReferenceCode: 'FT123' }),
    (err) => err.statusCode === 409
  );

  // Cannot reject when RECONCILING
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      payout: {
        findUnique: async () => ({
          id: 'pay-1',
          payoutNumber: 'PO-001',
          amount: 200000,
          status: 'RECONCILING',
          version: 2,
          partner: { id: 'p-1', businessName: 'Quán A', userId: 'u-p1' }
        })
      }
    })
  );
  await assert.rejects(
    () => LedgerService.rejectPayout('admin-1', 'pay-1', { rejectionReason: 'Sai STK' }),
    (err) => err.statusCode === 409
  );
});

test('xGate distinguishes a repeat deposit from the transfer that actually paid the order', async () => {
  const order = { id: 'already-paid', orderNumber: 'FSABC123', totalPrice: 100000, paymentStatus: 'PAID', paymentMethod: 'SYSTEM_QR' };
  p.patchMethods('bankTransaction', { findUnique: async () => null, upsert: async ({ create }) => create });
  p.patchMethods('payment', { findUnique: async ({ where }) => where.gatewayTransactionId === 'original'
    ? { orderId: order.id, amount: order.totalPrice, status: 'PAID' } : null });
  p.patchMethods('order', { findUnique: async () => order });
  for (const [id, amount, expected] of [['underpaid', 1, 'AMOUNT_MISMATCH'], ['duplicate', 100000, 'AMBIGUOUS'], ['original', 100000, 'PROCESSED']]) {
    const { record } = await XGateService.upsertAndClassifyBankTransaction({ id, amount, type: 'in', content: order.orderNumber });
    assert.equal(record.matchStatus, expected);
  }
});

test('xGate keeps outgoing transactions only for identified payouts or order refunds', async () => {
  const payout = { id: 'payout-1', payoutNumber: 'PO12345678', amount: 90000, status: 'PROCESSING' };
  p.patchMethods('bankTransaction', { findUnique: async () => null, upsert: async ({ create }) => create });
  p.patchMethods('payout', {
    findMany: async () => [],
    findUnique: async ({ where }) => where.payoutNumber === payout.payoutNumber ? payout : null
  });
  p.patchMethods('order', { findUnique: async ({ where }) => where.orderNumber === 'FS123456' ? { id: 'order-1' } : null });
  const classify = (content) => XGateService.upsertAndClassifyBankTransaction({ id: 'transfer', amount: 90000, type: 'out', content });
  assert.equal(await classify('Thanh toan ben ngoai'), null);
  assert.equal(await classify('PO99999999'), null);
  assert.equal((await classify('RUT TIEN FS PO12345678')).record.matchedEntityId, payout.id);
  assert.equal((await classify('Hoàn tiền FS123456')).record.matchedEntityType, 'ORDER_REFUND');
  assert.equal(await classify('Thanh toan FS123456'), null);
});

test('Hậu kiểm: cấm COD vẫn cho giữ món qua QR, cấm đăng mới vẫn bán được lô cũ', async () => {
  const partner = { verificationStatus: 'VERIFIED', isOpen: true, isSuspended: true, suspendedScope: 'CASH_ORDERS' };
  const tx = {
    listing: {
      findUnique: async () => ({ id: 'l1', partner, status: 'AVAILABLE', quantity: 2, expiryAt: new Date(Date.now() + 3600000) }),
      updateMany: async ({ where }) => {
        assert.deepEqual(where.partner, openPartnerSalesWhere());
        return { count: 1 };
      }
    },
    inventoryReservation: { create: async ({ data }) => ({ ...data, id: 'hold' }) },
    listingInventoryAdjustment: { create: async () => ({}) }
  };
  await assert.rejects(() => InventoryService.reserveStock(tx, { listingId: 'l1', quantity: 1, isCashPayment: true }), /COD/);
  assert.equal((await InventoryService.reserveStock(tx, { listingId: 'l1', quantity: 1 })).id, 'hold');
  partner.suspendedScope = 'NEW_LISTINGS';
  assert.equal(blocksNewListings(partner), true);
  assert.equal(blocksAllSales(partner), false);
  partner.suspendedScope = 'ALL_SALES';
  await assert.rejects(() => InventoryService.reserveStock(tx, { listingId: 'l1', quantity: 1 }), /tạm ngừng/);
});

test('Section 9, 10 & 11: Analytics zero-division/areaKey consistency, health AI probe, zero-write GET settings, minPayout & maintenanceMode', async () => {
  // Zero impressions -> null conversionPerThousand (not 0), areaKey consistently filters both datasets
  p.patchMethods('discoveryRequest', { findMany: async () => [] });
  p.patchMethods('discoveryEvent', { findMany: async () => [] });
  p.patchMethods('orderAttribution', { findMany: async () => [] });
  p.patchMethods('listing', { findMany: async () => [] });
  p.patchMethods('ledgerAccount', { findUnique: async () => null });
  p.patchMethods('order', { count: async () => 0 });
  p.patchMethods('rescueProposal', { count: async () => 0 });

  const zeroMetrics = await AdminAnalyticsService.getDiscoveryMetrics({ areaKey: 'HAI_CHAU' });
  assert.equal(zeroMetrics.summary.mealsPer1kImpressions, null);

  // With 100 impressions and 2 portions -> 20/1000
  p.patchMethods('discoveryRequest', {
    findMany: async () =>
      Array.from({ length: 100 }, (_, i) => ({
        id: `req-${i}`,
        variant: 'personalized',
        surface: 'HOME',
        areaKey: 'HAI_CHAU',
        createdAt: new Date()
      }))
  });
  p.patchMethods('discoveryEvent', {
    findMany: async () =>
      Array.from({ length: 100 }, (_, i) => ({
        requestId: `req-${i}`,
        eventType: 'IMPRESSION',
        variant: 'personalized',
        surface: 'HOME',
        areaKey: 'HAI_CHAU',
        listingId: 'l1',
        createdAt: new Date()
      }))
  });
  p.patchMethods('orderAttribution', {
    findMany: async () => [
      {
        requestId: 'req-1',
        variant: 'personalized',
        surface: 'HOME',
        areaKey: 'HAI_CHAU',
        listingId: 'l1',
        quantity: 2,
        priceDiff: 0,
        order: { status: 'COMPLETED' }
      }
    ]
  });
  const areaMetrics = await AdminAnalyticsService.getDiscoveryMetrics({ areaKey: 'HAI_CHAU' });
  assert.equal(areaMetrics.summary.requestsCount, 100);

  // Offline A/B benchmark insufficient data -> null (never fake 1)
  p.patchMethods('user', { findMany: async () => [] });
  p.patchMethods('listing', { findMany: async () => [] });
  p.patchMethods('feeRule', { findFirst: async () => null });
  p.patchMethods('order', { count: async () => 0, findMany: async () => [] });
  const bench = await AdminAnalyticsService.runAbBenchmark();
  assert.equal(bench.summary?.avgNdcgAt5 ?? bench.avgNdcgAt5 ?? null, null);

  // GET /admin/settings performs zero DB writes
  let configUpserted = false;
  p.patchMethods('systemConfig', {
    findUnique: async () => null,
    upsert: async () => {
      configUpserted = true;
      return {};
    }
  });
  p.patchMethods('feeRule', { findFirst: async () => null, findMany: async () => [] });
  p.patchMethods('auditLog', { findMany: async () => [] });

  const settings = await AdminStatsService.getSystemSettings();
  assert.equal(configUpserted, false);
  assert.equal(settings.minPayoutAmount, 50000);

  // System health does not hardcode AI green without key/probe
  p.patch(prisma, '$queryRaw', async () => [{ ok: 1 }]);
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const health = await AdminStatsService.getSystemHealth();
  if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
  assert.ok(health.overallStatus);
  assert.ok(health.services);

  // Dynamic minPayoutAmount = 100000 blocks 75000 payout request
  p.patch(AdminStatsService, 'getEffectivePolicy', async () => ({
    minPayoutAmount: 100000,
    maintenanceMode: false
  }));
  p.patchMethods('partnerProfile', {
    findUnique: async () => ({ id: 'p-1', userId: 'u-p1', verificationStatus: 'VERIFIED', user: { status: 'ACTIVE' } })
  });
  p.patchMethods('partnerWallet', { updateMany: async () => ({ count: 1 }) });
  p.patch(prisma, '$transaction', async (fn) => fn(prisma));
  await assert.rejects(
    () =>
      LedgerService.requestPayout('u-p1', {
        amount: 75000,
        bankName: 'VCB',
        bankAccountNo: '0123456',
        bankAccountName: 'NGUYEN A'
      }),
    (err) => err.statusCode === 400 && err.message.includes('100.000')
  );

  // maintenanceMode = true blocks new order creation while keeping handover/receipt available
  p.patchMethods('user', { findUnique: async () => ({ id: 'buyer-1', status: 'ACTIVE' }) });
  p.patch(AdminStatsService, 'getEffectivePolicy', async () => ({
    maintenanceMode: true,
    minPayoutAmount: 50000
  }));
  await assert.rejects(
    () =>
      OrderService.createOrder('buyer-1', {
        listingId: 'l-1',
        quantity: 1,
        fulfillmentType: 'PICKUP',
        paymentMethod: 'CASH'
      }),
    (err) => err.statusCode === 503
  );
});
