import { evaluateKeepPriceFromSnapshots } from './shiftForecast.js';

export const RESCUE_RUBRIC_VERSION = 'rescue-v1.0';

export function computeMoneyMetrics(qty, unitPrice, feePercent = 10) {
  const safeQty = Math.max(0, Math.floor(Number(qty || 0)));
  const safePrice = Math.max(0, Number(unitPrice || 0));
  const gmv = safeQty * safePrice;
  const platformFee = Math.round((gmv * Number(feePercent)) / 100);
  const partnerNet = gmv - platformFee;
  return { qty: safeQty, unitPrice: safePrice, gmv, platformFee, partnerNet };
}

/**
 * Spec Section 3.1 & 3.2: Deterministic rescue calculator for end-of-shift partner decisions.
 */
export function evaluateRescueProposalMetrics({
  listing,
  reservedQty = 0,
  impressions = 0,
  clicks = 0,
  ordersCount = 0,
  allSnapshots = [],
  feePercent = 10,
  now = new Date(),
  whatIfSoldQty = null
}) {
  const availableQty = Math.max(0, Number(listing.quantity || 0));
  const currentPrice = Number(listing.discountPrice || 0);
  const endAt = new Date(listing.pickupEndTime || listing.expiryAt);
  const minutesRemaining = Math.max(0, Math.round((endAt.getTime() - now.getTime()) / 60000));

  const keepForecast = evaluateKeepPriceFromSnapshots(listing, allSnapshots, now);

  // Baseline keep-price sold count (rounded down for monetary display per Spec 3.1)
  const baselineSoldQty =
    whatIfSoldQty !== null && whatIfSoldQty !== undefined
      ? Math.min(availableQty, Math.max(0, Math.floor(Number(whatIfSoldQty))))
      : keepForecast.hasReferenceData
      ? keepForecast.expectedSoldInt
      : Math.min(availableQty, 0);

  const keepScenario = {
    action: 'KEEP_PRICE',
    label: 'Giữ giá hiện tại',
    unitPrice: currentPrice,
    projectedSoldQty: baselineSoldQty,
    projectedLeftoverQty: Math.max(0, availableQty - baselineSoldQty),
    ...computeMoneyMetrics(baselineSoldQty, currentPrice, feePercent),
    hasForecastData: keepForecast.hasReferenceData || whatIfSoldQty !== null
  };

  // Discount one step calculation
  const hasFloorConfigured = listing.floorPrice !== null && listing.floorPrice !== undefined;
  const hasStepConfigured = listing.discountStep !== null && listing.discountStep !== undefined;
  const floorPrice = hasFloorConfigured
    ? Number(listing.floorPrice)
    : Math.max(1000, Math.round(currentPrice * Number(listing.partner?.defaultFloorRatio || 0.5)));
  const discountStep = hasStepConfigured
    ? Number(listing.discountStep)
    : Number(listing.partner?.defaultDiscountStep || 5000);

  const canDiscount = currentPrice > floorPrice && discountStep > 0 && availableQty > 0;
  let discountScenario = null;
  let breakevenQty = null;
  let surpassQty = null;

  if (canDiscount) {
    const rawNewPrice = currentPrice - discountStep;
    const proposedPrice = Math.max(floorPrice, rawNewPrice);
    const actualStep = currentPrice - proposedPrice;

    // Find smallest integer q in [1..availableQty] where partnerNet >= keepScenario.partnerNet
    for (let q = 1; q <= availableQty; q++) {
      const m = computeMoneyMetrics(q, proposedPrice, feePercent);
      if (breakevenQty === null && m.partnerNet >= keepScenario.partnerNet) {
        breakevenQty = q;
      }
      if (surpassQty === null && m.partnerNet > keepScenario.partnerNet) {
        surpassQty = q;
      }
    }

    // Check if there are >=3 reference shifts near proposedPrice (+/- 10%)
    const priceMatchedSnaps = allSnapshots.filter((s) => {
      if (s.category !== listing.category) return false;
      const sp = Number(s.avgPrice || 0);
      return sp > 0 && Math.abs(sp - proposedPrice) / proposedPrice <= 0.1;
    });
    const hasDiscountDemandRef = priceMatchedSnaps.length >= 3;

    // Build what-if table (e.g., selling breakeven-1, breakeven, surpass, all)
    const sampleQtys = new Set([
      Math.max(1, baselineSoldQty),
      Math.min(availableQty, baselineSoldQty + 1),
      ...(breakevenQty ? [breakevenQty] : []),
      ...(surpassQty ? [surpassQty] : []),
      availableQty
    ]);
    const whatIfRows = [...sampleQtys]
      .filter((q) => q >= 0 && q <= availableQty)
      .sort((a, b) => a - b)
      .map((q) => {
        const m = computeMoneyMetrics(q, proposedPrice, feePercent);
        return {
          soldQty: q,
          leftoverQty: availableQty - q,
          gmv: m.gmv,
          platformFee: m.platformFee,
          partnerNet: m.partnerNet,
          netDeltaVsKeep: m.partnerNet - keepScenario.partnerNet,
          rescuedDeltaVsKeep: q - keepScenario.projectedSoldQty
        };
      });

    const maxSelloutMetrics = computeMoneyMetrics(availableQty, proposedPrice, feePercent);
    const cannotBreakEven = breakevenQty === null;
    const maxTradeOffLoss = cannotBreakEven
      ? Math.max(0, keepScenario.partnerNet - maxSelloutMetrics.partnerNet)
      : 0;

    const targetDisplayQty = surpassQty || breakevenQty || Math.min(availableQty, baselineSoldQty + 1);
    const targetMetrics = computeMoneyMetrics(targetDisplayQty, proposedPrice, feePercent);

    discountScenario = {
      action: 'DISCOUNT_ONE_STEP',
      label: `Giảm một bậc (${proposedPrice.toLocaleString('vi-VN')}đ)`,
      unitPrice: proposedPrice,
      oldPrice: currentPrice,
      floorPrice,
      configuredStep: discountStep,
      actualStep,
      hitFloor: rawNewPrice < floorPrice,
      requiresPolicyConfirm: !hasFloorConfigured || !hasStepConfigured,
      hasDiscountDemandRef,
      breakevenQty,
      surpassQty,
      cannotBreakEven,
      maxTradeOffLoss,
      projectedSoldQty: targetDisplayQty,
      projectedLeftoverQty: Math.max(0, availableQty - targetDisplayQty),
      ...targetMetrics,
      whatIfRows
    };
  }

  // Boost visibility scenario (keeps current price)
  const boostScenario = {
    action: 'BOOST_VISIBILITY',
    label: 'Tăng hiển thị (Giữ giá)',
    unitPrice: currentPrice,
    projectedSoldQty: Math.min(availableQty, baselineSoldQty + 1),
    projectedLeftoverQty: Math.max(0, availableQty - Math.min(availableQty, baselineSoldQty + 1)),
    ...computeMoneyMetrics(Math.min(availableQty, baselineSoldQty + 1), currentPrice, feePercent),
    note: 'Đưa lô vào vị trí ưu tiên trên feed Dành cho bạn cho các khách phù hợp (tới khi đóng nhận). Chưa giả định mức tăng cố định nếu thiếu mẫu.'
  };

  // Diagnostic Reason & Recommended Action (Spec 3.2)
  const expectedLeftover = keepForecast.hasReferenceData
    ? keepForecast.expectedLeftoverInt
    : Math.max(0, availableQty - baselineSoldQty);

  const isSelloutOnTrack = keepForecast.hasReferenceData && keepForecast.expectedSoldInt >= availableQty;
  const hasSurplusRisk = availableQty > 0 && !isSelloutOnTrack && expectedLeftover > 0;

  const lowImpressions =
    keepForecast.referenceMedianImpressions !== null &&
    impressions < 0.5 * keepForecast.referenceMedianImpressions;

  const currentConversion = impressions > 0 ? ordersCount / impressions : 0;
  const lowConversion =
    impressions >= 20 &&
    keepForecast.referenceConversionRate !== null &&
    keepForecast.referenceConversionRate > 0 &&
    currentConversion < 0.5 * keepForecast.referenceConversionRate;

  let reasonCode = 'INSUFFICIENT_DATA';
  let recommendedAction = 'KEEP_PRICE';

  if (isSelloutOnTrack) {
    reasonCode = 'SELLOUT_ON_TRACK';
    recommendedAction = 'KEEP_PRICE';
  } else if (hasSurplusRisk && lowImpressions && lowConversion) {
    reasonCode = 'LOW_DATA_CONFLICT';
    recommendedAction = 'BOOST_VISIBILITY';
  } else if (hasSurplusRisk && lowImpressions) {
    reasonCode = 'LOW_IMPRESSIONS';
    recommendedAction = 'BOOST_VISIBILITY';
  } else if (hasSurplusRisk && lowConversion && discountScenario && !discountScenario.cannotBreakEven) {
    reasonCode = 'LOW_CONVERSION';
    recommendedAction = 'DISCOUNT_ONE_STEP';
  } else if (hasSurplusRisk && discountScenario && discountScenario.cannotBreakEven) {
    reasonCode = 'TRADE_OFF_REVENUE';
    recommendedAction = 'KEEP_PRICE';
  } else if (!keepForecast.hasReferenceData) {
    reasonCode = 'INSUFFICIENT_DATA';
    recommendedAction = 'KEEP_PRICE';
  } else {
    // Has surplus risk without clear low-impr/low-conv signal: if discount breaks even, suggest considering discount or boost
    reasonCode = discountScenario ? 'TRADE_OFF_REVENUE' : 'INSUFFICIENT_DATA';
    recommendedAction = 'KEEP_PRICE';
  }

  const reasonEvidence = {
    availableQty,
    reservedQty,
    minutesRemaining,
    currentPrice,
    impressions,
    clicks,
    ordersCount,
    currentConversionRate: impressions > 0 ? Number((currentConversion * 100).toFixed(1)) : 0,
    referenceSource: keepForecast.source,
    referenceShiftCount: keepForecast.referenceShiftCount,
    referenceMedianImpressions: keepForecast.referenceMedianImpressions,
    referenceConversionRate:
      keepForecast.referenceConversionRate != null
        ? Number((keepForecast.referenceConversionRate * 100).toFixed(1))
        : null,
    medianSellRatePerHour: keepForecast.medianSellRatePerHour,
    baselineSoldQty,
    expectedLeftover,
    breakevenQty,
    surpassQty,
    feePercent,
    partnerSafetyNote: listing.safetyNotes || null
  };

  return {
    availableQty,
    reservedQty,
    minutesRemaining,
    currentPrice,
    floorPrice: hasFloorConfigured ? floorPrice : null,
    discountStep: hasStepConfigured ? discountStep : null,
    reasonCode,
    recommendedAction,
    reasonEvidence,
    keepScenario,
    boostScenario,
    discountScenario,
    keepForecast
  };
}
