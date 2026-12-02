import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { AdminStatsService } from './admin.service.js';
import { addMetrics, DAY, emptyMetrics, metricSeries, queryPartnerMetrics, RANK_METRICS, rankPartners, reportPeriod, summarizeMetrics } from './partnerPortfolioMetrics.js';
import { compareWalletWithLedger, OPEN_PAYOUTS, OPEN_SAFETY_REPORT_STATUSES, ordersDueForWalletRelease } from '../ledger/partnerWalletPolicy.js';

const businessTypes = ['CONVENIENCE_STORE', 'BAKERY', 'RESTAURANT', 'SUPERMARKET', 'OTHER'];
const verificationStatuses = ['PENDING', 'VERIFIED', 'REJECTED'];
const orderStatuses = ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER', 'COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'DISPUTED'];

const includePartner = {
  wallet: true, receivable: true, user: { select: { avatar: true } }
};

function param(value, max = 100) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.trim().length > max) throw ApiError.badRequest('Bộ lọc không hợp lệ.');
  return value.trim();
}

function pagination(query) {
  const page = Math.min(10000, Math.max(1, Number.parseInt(query.page, 10) || 1));
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 15));
  return { page, limit, skip: (page - 1) * limit };
}

function pageMeta(page, limit, total) {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

function identity(p) {
  return {
    id: p.id, name: p.businessName, avatar: p.user?.avatar ?? null, address: p.address, phone: p.phone,
    businessType: p.businessType, verificationStatus: p.verificationStatus,
    isOpen: p.isOpen, isSuspended: p.isSuspended, suspendedScope: p.suspendedScope,
    suspendedReason: p.suspendedReason, verifiedAt: p.verifiedAt, createdAt: p.createdAt
  };
}

function partnerFilters(query) {
  const search = param(query.search);
  const area = param(query.area);
  const businessType = param(query.businessType);
  const verificationStatus = param(query.verificationStatus);
  if (businessType && !businessTypes.includes(businessType)) throw ApiError.badRequest('Loại hình quán không hợp lệ.');
  if (verificationStatus && !verificationStatuses.includes(verificationStatus)) throw ApiError.badRequest('Trạng thái hồ sơ không hợp lệ.');
  return {
    ...(search && { OR: [{ id: search }, { businessName: { contains: search } }, { phone: { contains: search } }] }),
    ...(area && { address: { contains: area } }),
    ...(businessType && { businessType }),
    ...(verificationStatus && { verificationStatus })
  };
}

function rollup(rows) {
  const byPartner = new Map();
  for (const row of rows) {
    if (!byPartner.has(row.partnerId)) byPartner.set(row.partnerId, emptyMetrics());
    addMetrics(byPartner.get(row.partnerId), row);
  }
  return byPartner;
}

const activeSafetyReport = { status: { in: OPEN_SAFETY_REPORT_STATUSES } };

async function financeState(partners, asOf) {
  const ids = partners.map((p) => p.id);
  if (!ids.length) return new Map();
  const [ledgerAccounts, payouts, lastOffsets, heldOrders] = await Promise.all([
    prisma.ledgerAccount.findMany({
      where: { partnerId: { in: ids }, type: { in: ['PARTNER_WALLET', 'PARTNER_PENDING', 'PARTNER_RECEIVABLE'] } },
      select: { code: true, balance: true }
    }),
    prisma.payout.groupBy({
      by: ['partnerId'], where: { partnerId: { in: ids }, status: { in: OPEN_PAYOUTS } }, _sum: { amount: true }
    }),
    prisma.ledgerTransaction.groupBy({
      by: ['partnerId'], where: { partnerId: { in: ids }, type: 'COD_WALLET_OFFSET' }, _max: { createdAt: true }
    }),
    prisma.order.findMany({
      where: {
        ...ordersDueForWalletRelease(asOf), listing: { partnerId: { in: ids } },
        OR: [
          { walletReleaseHold: { not: 'OPEN_SAFETY_REPORT' } },
          { foodSafetyReports: { some: activeSafetyReport } }
        ]
      },
      select: { listing: { select: { partnerId: true } } }
    })
  ]);
  const accounts = new Map(ledgerAccounts.map((item) => [item.code, item.balance]));
  const heldPayouts = new Map(payouts.map((item) => [item.partnerId, Number(item._sum.amount)]));
  const offsetDates = new Map(lastOffsets.map((item) => [item.partnerId, item._max.createdAt]));
  const holdCounts = new Map();
  for (const { listing } of heldOrders) holdCounts.set(listing.partnerId, (holdCounts.get(listing.partnerId) || 0) + 1);

  return new Map(partners.map((p) => {
    const state = compareWalletWithLedger(p, accounts);
    const debtLimit = Number(p.receivable?.debtLimit ?? 500000);
    const needsReconciliation = !state.walletMatches || !state.pendingMatches || !state.debtMatches;
    return [p.id, {
      debt: state.debt.toNumber(), debtLimit, available: state.available.toNumber(), pending: state.pending.toNumber(),
      payoutHeld: heldPayouts.get(p.id) || 0, lastOffsetAt: offsetDates.get(p.id) || null,
      limitReached: state.debt.gte(debtLimit), projectedOffset: state.offset.toNumber(),
      needsReconciliation, releaseHolds: holdCounts.get(p.id) || 0,
      reason: needsReconciliation ? 'LEDGER_MISMATCH' : state.debt.gt(0) && state.available.isZero() ? 'NO_AVAILABLE_BALANCE' : null
    }];
  }));
}

async function getActivity(id, query, period) {
  const { page, limit, skip } = pagination(query);
  const tab = param(query.tab) || 'overview';
  const dates = { gte: period.start, lt: period.end };
  const paging = { skip, take: limit, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] };
  if (tab === 'orders') {
    const status = param(query.orderStatus);
    if (status && !orderStatuses.includes(status)) throw ApiError.badRequest('Trạng thái đơn không hợp lệ.');
    const orderWhere = { listing: { partnerId: id }, OR: [{ createdAt: dates }, { completedAt: dates }], ...(status && { status }) };
    const [rows, total, lots, remainingLots] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere, ...paging, select: {
          id: true, orderNumber: true, status: true, quantity: true, paymentMethod: true, totalPrice: true,
          createdAt: true, completedAt: true, walletReleaseHold: true,
          listing: { select: { id: true, title: true, imageUrls: true } }
        }
      }),
      prisma.order.count({ where: orderWhere }),
      prisma.listingShiftSnapshot.findMany({
        where: { partnerId: id, closedAt: dates }, orderBy: [{ handedOverQuantity: 'desc' }, { remainingQuantity: 'desc' }],
        take: 10, include: { listing: { select: { id: true, title: true, imageUrls: true } } }
      }),
      prisma.listingShiftSnapshot.findMany({
        where: { partnerId: id, closedAt: dates, remainingQuantity: { gt: 0 } }, orderBy: [{ remainingQuantity: 'desc' }, { closedAt: 'desc' }],
        take: 10, include: { listing: { select: { id: true, title: true, imageUrls: true } } }
      })
    ]);
    return { tab, rows, lots, remainingLots, meta: pageMeta(page, limit, total) };
  }
  if (tab === 'finance') {
    const [transactions, heldOrders, payouts] = await Promise.all([
      prisma.$queryRaw`
        SELECT DISTINCT t.id, t.transactionNo, t.type, t.createdAt, t.description, t.amount, o.orderNumber
        FROM ledger_transactions t LEFT JOIN orders o ON o.id = t.orderId LEFT JOIN listings l ON l.id = o.listingId
        WHERE t.createdAt >= ${dates.gte} AND t.createdAt < ${dates.lt}
          AND (t.partnerId = ${id} OR (t.partnerId IS NULL AND (l.partnerId = ${id} OR (l.partnerId IS NULL AND EXISTS (
            SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.accountId
            WHERE e.transactionId = t.id AND a.partnerId = ${id}
          )))))
        ORDER BY t.createdAt DESC, t.id DESC LIMIT ${limit + 1} OFFSET ${skip}
      `,
      prisma.order.findMany({
        where: { ...ordersDueForWalletRelease(period.asOf), listing: { partnerId: id } },
        orderBy: [{ completedAt: 'asc' }, { id: 'asc' }], take: 10,
        select: {
          id: true, orderNumber: true, walletReleaseHold: true, completedAt: true,
          foodSafetyReports: { where: activeSafetyReport, select: { id: true }, take: 1 }
        }
      }),
      prisma.payout.findMany({
        where: { partnerId: id }, orderBy: { createdAt: 'desc' }, take: 5,
        select: { id: true, payoutNumber: true, amount: true, status: true, bankName: true }
      })
    ]);
    const rows = transactions.slice(0, limit);
    const ledgerLines = rows.length ? await prisma.ledgerEntry.findMany({
      where: { transactionId: { in: rows.map((r) => r.id) } },
      select: { transactionId: true, entryType: true, amount: true, account: { select: { type: true } } }
    }) : [];
    return {
      tab, rows: rows.map((row) => ({
        ...row, amount: Number(row.amount),
        platformFee: ledgerLines.filter((line) => line.transactionId === row.id && line.account.type === 'PLATFORM_REVENUE')
          .reduce((sum, line) => sum + (line.entryType === 'CREDIT' ? 1 : -1) * Number(line.amount), 0)
      })),
      heldOrders: heldOrders.map(({ foodSafetyReports, ...order }) => ({
        ...order,
        walletReleaseHold: foodSafetyReports.length ? 'OPEN_SAFETY_REPORT'
          : order.walletReleaseHold === 'OPEN_SAFETY_REPORT' ? null : order.walletReleaseHold
      })),
      payouts, meta: { page, limit, hasNext: transactions.length > limit }
    };
  }
  if (tab === 'quality') {
    const reviewWhere = { partnerId: id, createdAt: dates, isPublic: true, moderationStatus: 'APPROVED' };
    const caseWhere = { partnerId: id, createdAt: dates };
    const caseOffset = Math.max(0, (Math.min(10000, Number.parseInt(query.casePage, 10) || 1) - 1) * limit);
    const [reviews, reviewTotal, ratingDistribution, cases, caseTotal, casesByStatus] = await Promise.all([
      prisma.orderReview.findMany({ where: reviewWhere, ...paging, select: {
        id: true, rating: true, comment: true, createdAt: true, customer: { select: { fullName: true, avatar: true } }
      } }),
      prisma.orderReview.count({ where: reviewWhere }),
      prisma.orderReview.groupBy({ by: ['rating'], where: reviewWhere, _count: { _all: true } }),
      prisma.foodSafetyReport.findMany({ where: caseWhere, ...paging, skip: caseOffset, select: {
        id: true, reportNumber: true, status: true, issueType: true, evidenceUrls: true, createdAt: true
      } }),
      prisma.foodSafetyReport.count({ where: caseWhere }),
      prisma.foodSafetyReport.groupBy({ by: ['status'], where: caseWhere, _count: { _all: true } })
    ]);
    return { tab, reviews, cases, ratingDistribution, casesByStatus, meta: pageMeta(page, limit, reviewTotal),
      caseMeta: pageMeta(caseOffset / limit + 1, limit, caseTotal) };
  }
  if (tab !== 'overview') throw ApiError.badRequest('Mục phân tích không hợp lệ.');
  return { tab };
}

export const PartnerPortfolioService = {
  async getPortfolio(query) {
    const period = reportPeriod(query);
    const metric = param(query.metric) || 'feeNet';
    const view = param(query.view) || 'directory';
    if (!Object.hasOwn(RANK_METRICS, metric) || !['directory','ranking','debt'].includes(view)) {
      throw ApiError.badRequest('Chế độ xem hoặc chỉ số không hợp lệ.');
    }
    const partners = await prisma.partnerProfile.findMany({ where: partnerFilters(query), include: includePartner });
    const [rows, balances, policy] = await Promise.all([
      queryPartnerMetrics(prisma, partners.map((p) => p.id), period),
      financeState(partners, period.asOf),
      AdminStatsService.getEffectivePolicy()
    ]);
    const byPartner = rollup(rows);
    const entries = partners.map((p) => ({
      ...identity(p), metrics: summarizeMetrics(byPartner.get(p.id) || emptyMetrics()), finance: balances.get(p.id)
    }));
    const ranked = rankPartners(entries, metric);
    const result = view === 'ranking' ? ranked : view === 'debt'
      ? entries.filter((r) => r.finance.debt > 0).sort((a,b) => b.finance.debt - a.finance.debt || a.id.localeCompare(b.id))
      : entries.sort((a,b) => a.name.localeCompare(b.name, 'vi') || a.id.localeCompare(b.id));
    const { skip, limit, page } = pagination(query);
    const totals = entries.reduce((acc, row) => {
      addMetrics(acc, row.metrics);
      acc.partnerCount++;
      acc.debt += row.finance.debt;
      acc.atLimit += Number(row.finance.limitReached);
      acc.needsReconciliation += Number(row.finance.needsReconciliation);
      acc.projectedOffset += row.finance.projectedOffset;
      return acc;
    }, { ...emptyMetrics(), partnerCount: 0, debt: 0, atLimit: 0, needsReconciliation: 0, projectedOffset: 0 });
    return {
      period, metric, automationEnabled: policy.partnerWalletAutomation, totals: summarizeMetrics(totals),
      unallocatedFee: byPartner.get(null)?.feeNet ?? 0,
      rows: result.slice(skip, skip + limit),
      top: ranked.filter((row) => row.eligible).slice(0, 10),
      series: metricSeries(rows, period), meta: pageMeta(page, limit, result.length)
    };
  },

  async getInsights(id, query) {
    const period = reportPeriod(query);
    const partner = await prisma.partnerProfile.findUnique({ where: { id }, include: includePartner });
    if (!partner) throw ApiError.notFound('Không tìm thấy quán.');
    const [rows, lastPeriodRows, balances, activity] = await Promise.all([
      queryPartnerMetrics(prisma, [id], period),
      queryPartnerMetrics(prisma, [id], { start: new Date(period.start.getTime() - period.days * DAY), end: period.start }),
      financeState([partner], period.asOf),
      getActivity(id, query, period)
    ]);
    return {
      period, partner: identity(partner), finance: balances.get(id),
      metrics: summarizeMetrics(rollup(rows).get(id) || emptyMetrics()),
      previous: summarizeMetrics(rollup(lastPeriodRows).get(id) || emptyMetrics()),
      series: metricSeries(rows, period), activity
    };
  }
};
