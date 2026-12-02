import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/config/database.js';
import { AdminStatsService } from '../src/modules/admin/admin.service.js';
import { PartnerPortfolioService } from '../src/modules/admin/partnerPortfolio.service.js';
import { emptyMetrics, rankPartners, reportPeriod, summarizeMetrics } from '../src/modules/admin/partnerPortfolioMetrics.js';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { InventoryService } from '../src/modules/inventory/inventory.service.js';
import { SafetyReportService } from '../src/modules/safety-reports/safetyReport.service.js';
import { COD_OFFSET, WALLET_RELEASE, WALLET_RELEASE_DELAY_MS, readPartnerWallet } from '../src/modules/ledger/partnerWalletPolicy.js';

const useDb = process.env.RUN_WALLET_DB_TESTS === '1';
const metrics = (values) => summarizeMetrics({ ...emptyMetrics(), ...values });

test('Partner rankings change with the metric, show ties and apply sample thresholds', () => {
  const partners = [
    { id: 'a', verificationStatus: 'VERIFIED', metrics: metrics({ gmv: 2000000, orders: 10, feeNet: 2000, feeEntries: 10, reviews: 2, stars: 10 }) },
    { id: 'b', verificationStatus: 'VERIFIED', metrics: metrics({ gmv: 500000, orders: 7, feeNet: 7000, feeEntries: 7, reviews: 50, stars: 200 }) },
    { id: 'c', verificationStatus: 'VERIFIED', metrics: metrics({ gmv: 500000, orders: 7, feeNet: 8000, feeEntries: 7 }) }
  ];
  assert.deepEqual(rankPartners(partners, 'gmv').map((p) => [p.id, p.rank]), [['a', 1], ['b', 2], ['c', 2]]);
  assert.deepEqual(rankPartners(partners, 'feeNet').map((p) => p.id), ['c', 'b', 'a']);
  assert.deepEqual(rankPartners(partners, 'rating').map((p) => [p.id, p.rank]), [['b', 1], ['a', null], ['c', null]]);
  const dates = reportPeriod({ from: '2026-11-01', to: '2026-11-07' }, new Date('2026-11-10T01:00:00Z'));
  assert.equal(dates.start.toISOString(), '2026-10-31T17:00:00.000Z');
  assert.equal(dates.end.toISOString(), '2026-11-07T17:00:00.000Z');
  assert.throws(() => reportPeriod({ from: '2026-02-31' }), /Ngày không hợp lệ/);
});

async function fixture(now, name, address) {
  const user = await prisma.user.create({ data: { fullName: name, email: `${randomUUID()}@example.test`, password: 'fixture', status: 'ACTIVE' } });
  const partner = await prisma.partnerProfile.create({ data: {
    userId: user.id, businessName: name, businessLicenseNo: randomUUID(), businessLicenseUrl: 'https://example.test/license',
    foodSafetyCertUrl: 'https://example.test/certificate', verificationStatus: 'VERIFIED',
    businessType: 'BAKERY', address, phone: '0000000000', lat: 16.05, lng: 108.16, geohash: 'w6uh'
  } });
  const listing = await prisma.listing.create({ data: {
    partnerId: partner.id, title: 'Lô kiểm thử', category: 'BAKERY', originalPrice: 250000, discountPrice: 200000, quantity: 6,
    expiryAt: new Date(now.getTime() + 7200000), pickupStartTime: now, pickupEndTime: new Date(now.getTime() + 3600000),
    pickupAddress: partner.address, lat: 16.05, lng: 108.16, geohash: 'w6uh', imageUrls: []
  } });
  return { user, partner, listing };
}

async function completedOrder(listingId, customerId, completedAt, { amount, fee, discount = 0, paymentMethod }) {
  return prisma.order.create({ data: {
    orderNumber: `FS${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`,
    listingId, customerId, status: 'COMPLETED', paymentStatus: 'PAID', completedAt, paymentMethod,
    unitPrice: amount, originalPriceSnapshot: amount + 50000, merchandiseTotal: amount, serviceFee: fee,
    discountAmount: discount, totalPrice: amount - discount, pickupTimeWindow: 'Kiểm thử',
    createdAt: new Date(completedAt.getTime() - 3600000)
  } });
}

test('MySQL: release after 24 h, hold ATTP, offset once, report ledger and protect payout', { skip: !useDb }, async () => {
  const db = new URL(process.env.DATABASE_URL);
  assert.equal(db.hostname, 'localhost');
  assert.match(db.pathname, /^\/foodsaver_partner_verify_\d+$/);

  const now = new Date();
  const completedAt = new Date(now.getTime() - 25 * 3600000);
  const buyer = 'demo-buyer-01';
  const testId = randomUUID().slice(0, 8);
  const area = `Khu kiểm thử Đà Nẵng ${testId}`;
  const first = await fixture(now, `Ví thử A ${testId}`, area);
  const second = await fixture(now, `Ví thử B ${testId}`, area);
  const partnerId = first.partner.id;
  const admin = await prisma.user.create({ data: {
    fullName: 'Quản trị thử nghiệm', email: `${randomUUID()}@example.test`, password: 'fixture', role: 'SYS_ADMIN', status: 'ACTIVE'
  } });
  await prisma.feeRule.updateMany({ where: { isActive: true }, data: { isActive: false } });
  const rule = await prisma.feeRule.create({ data: { name: 'Chính sách nghiệm thu', metadata: { minPayoutAmount: 50000 } } });
  assert.equal((await AdminStatsService.getEffectivePolicy()).partnerWalletAutomation, false);
  const policyChange = { partnerWalletAutomation: true, changeReason: 'Nghiệm thu ví thử', expectedVersion: rule.version };
  await assert.rejects(() => AdminStatsService.updateSystemSettings(admin.id, policyChange), /xác nhận/);

  const online = await completedOrder(first.listing.id, buyer, completedAt, { amount: 200000, fee: 20000, discount: 5000, paymentMethod: 'SYSTEM_QR' });
  const cash = await completedOrder(first.listing.id, buyer, completedAt, { amount: 250000, fee: 25000, paymentMethod: 'COD' });
  await LedgerService.recordOnlineEscrow({ orderId: online.id, amount: 195000, idempotencyKey: `escrow_${online.id}` });
  await LedgerService.recordOrderSettlement({ orderId: online.id, partnerId, merchandiseTotal: 200000, serviceFee: 20000, discountAmount: 5000 });
  await LedgerService.recordCashReceivableBooking({ orderId: cash.id, partnerId, merchandiseTotal: 250000, serviceFee: 25000 });
  await prisma.partnerReceivable.update({ where: { partnerId }, data: { debtLimit: 25000, isSuspended: true } });
  await assert.rejects(() => prisma.$transaction((tx) => InventoryService.reserveStock(tx, {
    listingId: first.listing.id, orderId: null, quantity: 1, isCashPayment: true
  })), /COD/);

  const before = await readPartnerWallet(prisma, partnerId);
  assert.equal(before.available.toNumber(), 0);
  assert.equal(before.pending.toNumber(), 180000);
  assert.equal(before.debt.toNumber(), 25000);
  assert.equal(await LedgerService.releaseEligiblePartnerOrder(online.id, now), null);
  assert.equal((await readPartnerWallet(prisma, partnerId)).pending.toNumber(), 180000);

  const settings = await AdminStatsService.updateSystemSettings(admin.id, { ...policyChange, walletPreviewConfirmed: true });
  assert.equal(settings.partnerWalletAutomation, true);
  assert.equal(await prisma.auditLog.count({ where: { actorId: admin.id, action: 'SYSTEM_SETTINGS_UPDATED', targetId: rule.id } }), 1);
  assert.equal(await LedgerService.releaseEligiblePartnerOrder(online.id, new Date(completedAt.getTime() + WALLET_RELEASE_DELAY_MS - 1)), null);

  assert.equal((await PartnerPortfolioService.getInsights(partnerId, { tab: 'finance' })).metrics.gmv, 450000);
  const safety = await SafetyReportService.createReport(buyer, online.id, { description: 'Ca kiểm thử' });
  assert.equal((await prisma.order.findUnique({ where: { id: online.id } })).status, 'DISPUTED');
  const heldReport = await PartnerPortfolioService.getInsights(partnerId, { tab: 'finance' });
  assert.equal(heldReport.finance.releaseHolds, 1);
  assert.equal(heldReport.activity.heldOrders.find((order) => order.id === online.id).walletReleaseHold, 'OPEN_SAFETY_REPORT');
  assert.equal(await LedgerService.releaseEligiblePartnerOrder(online.id, now), null);
  assert.equal((await prisma.order.findUnique({ where: { id: online.id } })).walletReleaseHold, 'OPEN_SAFETY_REPORT');
  await SafetyReportService.updateAdminReport(admin.id, safety.id, {
    status: 'REJECTED', customerMessage: 'Đã kiểm tra và bác báo cáo thử nghiệm', expectedVersion: safety.version
  });
  const clearedReport = await PartnerPortfolioService.getInsights(partnerId, { tab: 'finance' });
  assert.equal(clearedReport.finance.releaseHolds, 0);
  assert.equal(clearedReport.activity.heldOrders.find((order) => order.id === online.id).walletReleaseHold, null);
  await Promise.all([LedgerService.releaseEligiblePartnerOrder(online.id, now), LedgerService.releaseEligiblePartnerOrder(online.id, now)]);

  const wallet = await readPartnerWallet(prisma, partnerId);
  assert.equal(wallet.available.toNumber(), 155000);
  assert.equal(wallet.pending.toNumber(), 0);
  assert.equal(wallet.debt.toNumber(), 0);
  assert.equal(wallet.partner.receivable.isSuspended, false);
  assert.equal(wallet.walletMatches && wallet.pendingMatches && wallet.debtMatches, true);
  assert.equal(await prisma.ledgerTransaction.count({ where: { orderId: online.id, type: WALLET_RELEASE } }), 1);
  const offsets = await prisma.ledgerTransaction.findMany({ where: { partnerId, type: COD_OFFSET }, include: { entries: true } });
  assert.equal(offsets.length, 1);
  assert.deepEqual(offsets[0].entries.map((entry) => [entry.entryType, Number(entry.amount)]).sort(), [['CREDIT', 25000], ['DEBIT', 25000]]);

  await prisma.partnerProfile.update({ where: { id: partnerId }, data: { isSuspended: true, suspendedScope: 'CASH_ORDERS' } });
  await assert.rejects(() => prisma.$transaction((tx) => InventoryService.reserveStock(tx, {
    listingId: first.listing.id, orderId: null, quantity: 1, isCashPayment: true
  })), /COD/);

  const report = await PartnerPortfolioService.getInsights(partnerId, { tab: 'finance' });
  assert.equal(report.finance.releaseHolds, 0);
  assert.equal(report.activity.heldOrders.length, 0);
  assert.equal(report.metrics.feeNet, 40000);
  assert.equal(report.metrics.feeCollected, 40000);
  assert.equal(report.metrics.feeGross, 45000);
  assert.equal(report.metrics.feeAdjustments, -5000);
  assert.equal(report.metrics.onlineCollected, 15000);
  assert.equal(report.metrics.codOffset, 25000);
  assert.equal(report.metrics.codAccrued, 25000);
  assert.equal(report.activity.rows.find((row) => row.type === COD_OFFSET).platformFee, 0);
  const rank = await PartnerPortfolioService.getPortfolio({ area, view: 'ranking', metric: 'feeCollected', limit: '1' });
  assert.equal(rank.rows[0].id, partnerId);
  assert.equal(rank.meta.total >= 2, true);
  assert.equal(rank.top[0].metrics.feeCollected, 40000);

  const payout = { amount: 100000, bankName: 'VCB', bankAccountNo: '00001', bankAccountName: 'FIXTURE' };
  const requests = await Promise.allSettled([
    LedgerService.requestPayout(first.user.id, { ...payout, idempotencyKey: randomUUID() }),
    LedgerService.requestPayout(first.user.id, { ...payout, idempotencyKey: randomUUID() })
  ]);
  assert.equal(requests.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await readPartnerWallet(prisma, partnerId)).available.toNumber(), 55000);

  const secondOnline = await completedOrder(second.listing.id, buyer, completedAt, { amount: 70000, fee: 10000, paymentMethod: 'SYSTEM_QR' });
  const secondCash = await completedOrder(second.listing.id, buyer, completedAt, { amount: 900000, fee: 90000, paymentMethod: 'COD' });
  await LedgerService.recordOnlineEscrow({ orderId: secondOnline.id, amount: 70000, idempotencyKey: `escrow_${secondOnline.id}` });
  await LedgerService.recordOrderSettlement({ orderId: secondOnline.id, partnerId: second.partner.id, merchandiseTotal: 70000, serviceFee: 10000 });
  await LedgerService.recordCashReceivableBooking({ orderId: secondCash.id, partnerId: second.partner.id, merchandiseTotal: 900000, serviceFee: 90000 });
  await LedgerService.releaseEligiblePartnerOrder(secondOnline.id, now);
  const partial = await readPartnerWallet(prisma, second.partner.id);
  assert.equal(partial.available.toNumber(), 0);
  assert.equal(partial.debt.toNumber(), 30000);
  assert.equal(partial.walletMatches && partial.debtMatches, true);
});

test.after(() => prisma.$disconnect());
