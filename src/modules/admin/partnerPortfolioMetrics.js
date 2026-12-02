import { Prisma } from '@prisma/client';
import { ApiError } from '../../shared/utils/apiError.js';
import { getVnDateKey } from './admin.service.js';
import { COD_OFFSET } from '../ledger/partnerWalletPolicy.js';

export const DAY = 86400000;
const timezone = 'Asia/Ho_Chi_Minh';
const activePayments = ['COD', 'CASH'];
export const RANK_METRICS = {
  feeNet: { minimum: 0, samples: 'feeEntries' },
  feeCollected: { minimum: 0, samples: 'collectionEntries' },
  gmv: { minimum: 0, samples: 'orders' },
  orders: { minimum: 0, samples: 'orders' },
  portions: { minimum: 0, samples: 'orders' },
  completionRate: { minimum: 5, samples: 'terminalOrders' },
  rating: { minimum: 5, samples: 'reviews' },
  sellThrough: { minimum: 5, samples: 'closedShifts' }
};

function startOfDay(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) throw ApiError.badRequest('Ngày cần có định dạng YYYY-MM-DD.');
  const value = new Date(`${key}T00:00:00+07:00`);
  if (!Number.isFinite(value.getTime()) || getVnDateKey(value) !== key) throw ApiError.badRequest('Ngày không hợp lệ.');
  return value;
}

export function reportPeriod(query = {}, now = new Date()) {
  const today = getVnDateKey(now);
  const to = startOfDay(query.to ?? today);
  const fallbackFrom = getVnDateKey(new Date(to.getTime() - 29 * DAY));
  const start = startOfDay(query.from ?? fallbackFrom);
  const end = new Date(to.getTime() + DAY);
  const days = (end - start) / DAY;
  if (days < 1 || days > 366 || to > startOfDay(today)) throw ApiError.badRequest('Chọn tối đa 366 ngày và không vượt quá hôm nay.');
  return { start, end, days, from: getVnDateKey(start), to: getVnDateKey(to), asOf: now, timezone };
}

const fields = ['gmv', 'orders', 'portions', 'codOrders', 'onlineOrders', 'savings', 'missingReferenceOrders', 'vouchers',
  'terminalOrders', 'cohortCompleted', 'cohortOpen', 'reviews', 'stars', 'closedShifts', 'shiftSold', 'shiftSupply',
  'feeGross', 'feeBase', 'feeNet', 'feeEntries', 'collectionEntries', 'onlineCollected', 'codAccrued', 'codOffset'];
export const emptyMetrics = () => Object.fromEntries(fields.map((name) => [name, 0]));
export function addMetrics(acc, row) {
  for (const key of fields) acc[key] += Number(row[key] ?? 0);
  return acc;
}
export function summarizeMetrics(row) {
  return {
    ...row,
    completionRate: row.terminalOrders ? row.cohortCompleted / row.terminalOrders : null,
    rating: row.reviews ? row.stars / row.reviews : null,
    sellThrough: row.shiftSupply ? row.shiftSold / row.shiftSupply : null,
    feeAdjustments: row.feeNet - row.feeGross,
    feeRate: row.feeBase ? row.feeGross / row.feeBase : null,
    feeCollected: row.onlineCollected + row.codOffset
  };
}

export const rankPartners = (partners, metric) => {
  const { minimum, samples } = RANK_METRICS[metric];
  const rows = partners.map((partner) => ({
    ...partner, sampleSize: partner.metrics[samples],
    eligible: partner.verificationStatus === 'VERIFIED' && partner.metrics[samples] >= Math.max(1, minimum) && partner.metrics[metric] !== null
  }));
  rows.sort((a, b) => Number(b.eligible) - Number(a.eligible) ||
    (a.eligible && b.eligible ? b.metrics[metric] - a.metrics[metric] : 0) || a.id.localeCompare(b.id));
  let ranking = null;
  return rows.map((row, index) => {
    if (row.eligible && (index === 0 || rows[index - 1].metrics[metric] !== row.metrics[metric])) ranking = index + 1;
    return { ...row, rank: row.eligible ? ranking : null };
  });
};

export async function queryPartnerMetrics(db, ids, { start, end }) {
  if (!ids.length) return [];
  const partnerIds = Prisma.join(ids);
  const moneyDay = Prisma.sql`DATE_FORMAT(DATE_ADD(t.createdAt, INTERVAL 7 HOUR), '%Y-%m-%d')`;
  const [sales, fulfillment, reviews, shifts, accounting, grossFees] = await Promise.all([
    db.$queryRaw`
      SELECT l.partnerId, DATE_FORMAT(DATE_ADD(o.completedAt, INTERVAL 7 HOUR), '%Y-%m-%d') AS day,
        COUNT(*) AS orders, SUM(o.quantity) AS portions,
        SUM(CASE WHEN o.merchandiseTotal = 0 THEN o.unitPrice * o.quantity ELSE o.merchandiseTotal END) AS gmv,
        SUM(CASE WHEN o.paymentMethod IN (${Prisma.join(activePayments)}) THEN 1 ELSE 0 END) AS codOrders,
        SUM(CASE WHEN o.paymentMethod IN ('ONLINE','SYSTEM_QR') THEN 1 ELSE 0 END) AS onlineOrders,
        SUM(GREATEST(IFNULL(o.originalPriceSnapshot, o.unitPrice) - o.unitPrice, 0) * o.quantity) AS savings,
        SUM(o.originalPriceSnapshot IS NULL) AS missingReferenceOrders, SUM(o.discountAmount) AS vouchers
      FROM orders o JOIN listings l ON l.id = o.listingId
      WHERE l.partnerId IN (${partnerIds}) AND o.status = 'COMPLETED' AND o.completedAt >= ${start} AND o.completedAt < ${end}
      GROUP BY l.partnerId, day
    `,
    db.$queryRaw`
      SELECT l.partnerId,
        SUM(o.status IN ('COMPLETED','CANCELLED','REJECTED','EXPIRED')) AS terminalOrders,
        SUM(o.status = 'COMPLETED') AS cohortCompleted,
        SUM(o.status NOT IN ('COMPLETED','CANCELLED','REJECTED','EXPIRED')) AS cohortOpen
      FROM orders o JOIN listings l ON l.id = o.listingId
      WHERE l.partnerId IN (${partnerIds}) AND o.createdAt >= ${start} AND o.createdAt < ${end}
      GROUP BY l.partnerId
    `,
    db.$queryRaw`
      SELECT partnerId, COUNT(*) AS reviews, SUM(rating) AS stars FROM order_reviews
      WHERE partnerId IN (${partnerIds}) AND isPublic = true AND moderationStatus = 'APPROVED'
        AND createdAt >= ${start} AND createdAt < ${end}
      GROUP BY partnerId
    `,
    db.$queryRaw`
      SELECT partnerId, COUNT(*) AS closedShifts, SUM(handedOverQuantity) AS shiftSold,
        SUM(initialQuantity + addedQuantity) AS shiftSupply
      FROM listing_shift_snapshots
      WHERE partnerId IN (${partnerIds}) AND closedAt >= ${start} AND closedAt < ${end}
        AND initialQuantity + addedQuantity > 0 AND handedOverQuantity BETWEEN 0 AND initialQuantity + addedQuantity
      GROUP BY partnerId
    `,
    db.$queryRaw`
      SELECT COALESCE(t.partnerId, l.partnerId, a.partnerId) AS partnerId, ${moneyDay} AS day,
        SUM(CASE WHEN a.type = 'PLATFORM_REVENUE' THEN IF(e.entryType = 'CREDIT', e.amount, -e.amount) ELSE 0 END) AS feeNet,
        SUM(a.type = 'PLATFORM_REVENUE') AS feeEntries,
        SUM((a.type = 'PLATFORM_REVENUE' AND t.type <> 'CASH_RECEIVABLE_BOOKING' AND o.paymentMethod IN ('ONLINE','SYSTEM_QR')) OR t.type = ${COD_OFFSET}) AS collectionEntries,
        SUM(CASE WHEN a.type = 'PLATFORM_REVENUE' AND t.type <> 'CASH_RECEIVABLE_BOOKING'
          AND o.paymentMethod IN ('ONLINE','SYSTEM_QR') THEN IF(e.entryType = 'CREDIT', e.amount, -e.amount) ELSE 0 END) AS onlineCollected,
        SUM(CASE WHEN a.type = 'PLATFORM_REVENUE' AND t.type = 'CASH_RECEIVABLE_BOOKING' THEN IF(e.entryType = 'CREDIT', e.amount, -e.amount) ELSE 0 END) AS codAccrued,
        SUM(CASE WHEN t.type = ${COD_OFFSET} THEN e.amount ELSE 0 END) AS codOffset
      FROM ledger_transactions t JOIN ledger_entries e ON e.transactionId = t.id
      JOIN ledger_accounts a ON a.id = e.accountId
      LEFT JOIN orders o ON o.id = t.orderId LEFT JOIN listings l ON l.id = o.listingId
      WHERE t.createdAt >= ${start} AND t.createdAt < ${end}
        AND (a.type = 'PLATFORM_REVENUE' OR (a.type = 'PARTNER_RECEIVABLE' AND t.type = ${COD_OFFSET} AND e.entryType = 'CREDIT'))
        AND (COALESCE(t.partnerId, l.partnerId, a.partnerId) IN (${partnerIds}) OR COALESCE(t.partnerId, l.partnerId, a.partnerId) IS NULL)
      GROUP BY COALESCE(t.partnerId, l.partnerId, a.partnerId), day
    `,
    db.$queryRaw`
      SELECT l.partnerId, SUM(o.serviceFee) AS feeGross,
        SUM(CASE WHEN o.merchandiseTotal = 0 THEN o.unitPrice * o.quantity ELSE o.merchandiseTotal END) AS feeBase
      FROM orders o JOIN listings l ON l.id = o.listingId
      WHERE l.partnerId IN (${partnerIds}) AND EXISTS (
        SELECT 1 FROM ledger_transactions t WHERE t.orderId = o.id AND
        t.type IN ('ORDER_SETTLEMENT','CASH_RECEIVABLE_BOOKING') AND t.createdAt >= ${start} AND t.createdAt < ${end}
      )
      GROUP BY l.partnerId
    `
  ]);
  return [...sales, ...fulfillment, ...reviews, ...shifts, ...accounting, ...grossFees];
}

export function metricSeries(rows, period) {
  const byDay = new Map();
  const stride = period.days > 60 ? 7 : 1;
  for (let day = 0; day < period.days; day += stride) {
    byDay.set(getVnDateKey(new Date(period.start.getTime() + day * DAY)), emptyMetrics());
  }
  for (const row of rows) {
    if (!row.day || !row.partnerId) continue;
    const day = Math.floor((startOfDay(row.day) - period.start) / DAY);
    const bucket = getVnDateKey(new Date(period.start.getTime() + Math.floor(day / stride) * stride * DAY));
    if (byDay.has(bucket)) addMetrics(byDay.get(bucket), row);
  }
  return [...byDay].map(([day, row]) => ({ day, ...summarizeMetrics(row) }));
}
