import { prisma } from '../../config/database.js';
import { computeMedian } from '../discovery/rankingEngine.js';

/**
 * Spec 3.1: Reference Shifts & Keep-Price Forecast.
 * Up to 8 most recent closed shifts in last 28 days, same category, same weekday/weekend group,
 * overlapping remaining pickup hours, price within +/-10% for keep-price forecast.
 * Requires >= 3 valid shifts; prefers own partner shifts, falls back to same category + area.
 */
export async function computeKeepPriceForecastBatch(listings, now = new Date()) {
  if (!listings || listings.length === 0) return {};

  const cutoff28d = new Date(now.getTime() - 28 * 86400000);
  const snapshots = await prisma.listingShiftSnapshot.findMany({
    where: {
      closedAt: { not: null, gte: cutoff28d }
    },
    orderBy: { closedAt: 'desc' }
  });

  const result = {};
  for (const l of listings) {
    result[l.id] = evaluateKeepPriceFromSnapshots(l, snapshots, now);
  }
  return result;
}

export function evaluateKeepPriceFromSnapshots(listing, allSnapshots, now = new Date()) {
  const isWeekend = [0, 6].includes(now.getDay());
  const currentPrice = Number(listing.discountPrice);
  const availableQty = Math.max(0, Number(listing.quantity || 0));
  const endAt = new Date(listing.pickupEndTime || listing.expiryAt);
  const hoursRemaining = Math.max(0, (endAt.getTime() - now.getTime()) / 3600000);

  const filterValid = (snaps, checkPrice = true) =>
    snaps
      .filter((s) => {
        if (s.category !== listing.category) return false;
        if (Boolean(s.isWeekend) !== isWeekend) return false;
        const durationHrs = (new Date(s.pickupEndAt).getTime() - new Date(s.pickupStartAt).getTime()) / 3600000;
        if (durationHrs <= 0.05) return false;
        if (checkPrice && currentPrice > 0) {
          const snapPrice = Number(s.avgPrice || 0);
          if (snapPrice > 0 && Math.abs(snapPrice - currentPrice) / currentPrice > 0.1) {
            return false;
          }
        }
        return true;
      })
      .slice(0, 8);

  const partnerSnaps = filterValid(
    allSnapshots.filter((s) => s.partnerId === listing.partnerId),
    true
  );

  let selectedSnaps = [];
  let source = 'INSUFFICIENT_DATA';

  if (partnerSnaps.length >= 3) {
    selectedSnaps = partnerSnaps;
    source = 'PARTNER_SHIFTS';
  } else {
    const regionalSnaps = filterValid(allSnapshots, true);
    if (regionalSnaps.length >= 3) {
      selectedSnaps = regionalSnaps;
      source = 'REGIONAL_CATEGORY_SHIFTS';
    }
  }

  if (selectedSnaps.length < 3) {
    return {
      hasReferenceData: false,
      source: 'INSUFFICIENT_DATA',
      referenceShiftCount: selectedSnaps.length,
      medianSellRatePerHour: null,
      expectedSoldDecimal: null,
      expectedSoldInt: 0,
      expectedLeftover: null,
      referenceMedianImpressions: null,
      referenceConversionRate: null,
      hoursRemaining
    };
  }

  const sellRates = selectedSnaps.map((s) => {
    const durationHrs = Math.max(
      0.1,
      (new Date(s.pickupEndAt).getTime() - new Date(s.pickupStartAt).getTime()) / 3600000
    );
    return Number(s.handedOverQuantity ?? s.soldQuantity ?? 0) / durationHrs;
  });

  const medianSellRatePerHour = computeMedian(sellRates);
  const rawExpectedSold = Math.min(availableQty, Math.max(0, medianSellRatePerHour * hoursRemaining));
  const expectedSoldInt = Math.min(availableQty, Math.floor(rawExpectedSold));
  const expectedLeftover = Math.max(0, availableQty - rawExpectedSold);

  const impressionsList = selectedSnaps
    .map((s) => Number(s.impressionCount || 0))
    .filter((v) => v > 0);
  const referenceMedianImpressions = impressionsList.length >= 3 ? computeMedian(impressionsList) : null;

  const totalImp = selectedSnaps.reduce((acc, s) => acc + Number(s.impressionCount || 0), 0);
  const totalOrders = selectedSnaps.reduce((acc, s) => acc + Number(s.orderCount || 0), 0);
  const referenceConversionRate = totalImp > 0 && totalOrders > 0 ? totalOrders / totalImp : null;

  return {
    hasReferenceData: true,
    source,
    referenceShiftCount: selectedSnaps.length,
    medianSellRatePerHour,
    expectedSoldDecimal: rawExpectedSold,
    expectedSoldInt,
    expectedLeftover,
    expectedLeftoverInt: Math.max(0, availableQty - expectedSoldInt),
    referenceMedianImpressions,
    referenceConversionRate,
    hoursRemaining
  };
}
