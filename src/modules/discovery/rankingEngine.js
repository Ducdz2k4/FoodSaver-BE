export function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return Math.min(1, Math.max(0, x));
}

export function computeMedian(nums) {
  if (!nums || nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const DEFAULT_WEIGHTS = { wF: 0.4, wT: 0.25, wU: 0.2, wV: 0.15 };

const VARIANT_WEIGHTS = {
  C_FULL: { wF: 0.4, wT: 0.25, wU: 0.2, wV: 0.15 },
  C_NO_F: { wF: 0, wT: 0.25 / 0.6, wU: 0.2 / 0.6, wV: 0.15 / 0.6 },
  C_NO_U: { wF: 0.4 / 0.8, wT: 0.25 / 0.8, wU: 0, wV: 0.15 / 0.8 },
  C_NO_V: { wF: 0.4 / 0.85, wT: 0.25 / 0.85, wU: 0.2 / 0.85, wV: 0 }
};

/**
 * Compute F, T, U, V components and combined score per Spec Section 2 & 2.1.
 * All components remain unrounded internally; display formatting rounds only for UI.
 */
export function scoreListingComponents(candidate, buyerContext = {}, marketContext = {}, variant = 'C_FULL') {
  const { listing, evalResult } = candidate;
  const now = buyerContext.now ? new Date(buyerContext.now) : new Date();
  const radiusKm = Number(buyerContext.radiusKm || 5);
  const requestedQty = Math.max(1, Number(buyerContext.quantity || 1));

  // ---------------------------------------------------
  // 1. F (Hợp nhu cầu): 0.50*category + 0.30*partnerAffinity + 0.20*priceFamiliarity
  // ---------------------------------------------------
  let categoryScore = 0.5;
  let hasExplicitCategoryPick = false;
  const preferredCategories = Array.isArray(buyerContext.preferredCategories)
    ? buyerContext.preferredCategories
    : [];

  if (preferredCategories.length > 0) {
    hasExplicitCategoryPick = true;
    categoryScore = preferredCategories.includes(listing.category) ? 1.0 : 0.25;
  } else if (buyerContext.categoryAffinityMap && Object.keys(buyerContext.categoryAffinityMap).length > 0) {
    const maxCatScore = Math.max(...Object.values(buyerContext.categoryAffinityMap));
    const catRaw = buyerContext.categoryAffinityMap[listing.category] || 0;
    categoryScore = maxCatScore > 0 ? clamp01(catRaw / maxCatScore) : 0.5;
  }

  // Soft vegetarian preference adjustment (Spec 2.1)
  let vegMatchVerified = false;
  if (buyerContext.preferVegetarian) {
    let vegLabelScore = 0.5;
    if (listing.isVegetarianVerified === true) {
      vegLabelScore = 1.0;
      vegMatchVerified = true;
    } else if (listing.isVegetarianVerified === false && listing.allergenInfo?.verified === true) {
      vegLabelScore = 0.0;
    }
    categoryScore = (categoryScore + vegLabelScore) / 2;
  }

  let partnerAffinity = 0.5;
  const isFollowing = Boolean(buyerContext.followedPartnerIds?.has(listing.partnerId));
  const has30dOrderAtPartner = Boolean(buyerContext.recentPartnerIds?.has(listing.partnerId));
  const hasAnyOrderHistory = Boolean(buyerContext.totalCompletedOrders90d > 0);

  if (isFollowing) {
    partnerAffinity = 1.0;
  } else if (has30dOrderAtPartner) {
    partnerAffinity = 0.75;
  } else if (hasAnyOrderHistory) {
    partnerAffinity = 0.4;
  }

  let priceFamiliarity = 0.5;
  const unitPrices = buyerContext.recentUnitPrices || [];
  if (unitPrices.length >= 3) {
    const M = computeMedian(unitPrices);
    const P = Number(listing.discountPrice);
    if (M > 0) {
      priceFamiliarity = clamp01(1 - Math.abs(P - M) / M);
    }
  }

  const F = 0.5 * categoryScore + 0.3 * partnerAffinity + 0.2 * priceFamiliarity;

  // ---------------------------------------------------
  // 2. T (Thuận tiện nhận): avg(distScore, timeSlackScore)
  // ---------------------------------------------------
  let distScore = 0.5;
  if (evalResult.rawDistanceKm !== null && evalResult.rawDistanceKm !== undefined && radiusKm > 0) {
    distScore = clamp01(1 - evalResult.rawDistanceKm / radiusKm);
  }

  let timeSlackScore = 0.5;
  if (evalResult.pickupCheck?.slackMinutes !== undefined && evalResult.pickupCheck?.slackMinutes !== null) {
    timeSlackScore = clamp01(evalResult.pickupCheck.slackMinutes / 60);
  }

  const T = (distScore + timeSlackScore) / 2;

  // ---------------------------------------------------
  // 3. U (Nguy cơ dư): expectedLeftoverHoldPrice / availableQty
  // ---------------------------------------------------
  const forecastMap = marketContext.leftoverForecastByListingId || {};
  const forecast = forecastMap[listing.id];
  let U = 0.5;
  let uSource = 'NEUTRAL';
  if (forecast && forecast.hasReferenceData && Number(listing.quantity) > 0) {
    U = clamp01(forecast.expectedLeftover / Number(listing.quantity));
    uSource = forecast.source || 'REFERENCE_SHIFTS';
  }

  // ---------------------------------------------------
  // 4. V (Giá trị kinh doanh): clamp01((fee * p) / 10000)
  // ---------------------------------------------------
  const feePercent = Number(marketContext.feePercent ?? 10);
  const expectedFee = Number(listing.discountPrice) * requestedQty * (feePercent / 100);
  const groupStats =
    marketContext.completionStatsByPartner?.[listing.partnerId] ||
    marketContext.completionStatsByCategory?.[listing.category] ||
    null;

  let p = 0.5;
  if (groupStats && groupStats.resolved >= 30) {
    p = (groupStats.completed + 5) / (groupStats.resolved + 10);
  }
  const V = clamp01((expectedFee * p) / 10000);

  const weights = VARIANT_WEIGHTS[variant] || DEFAULT_WEIGHTS;
  const score = weights.wF * F + weights.wT * T + weights.wU * U + weights.wV * V;

  const effectiveDeadlineMs = evalResult.pickupCheck?.effectiveDeadlineAt
    ? evalResult.pickupCheck.effectiveDeadlineAt.getTime()
    : new Date(listing.expiryAt).getTime();

  const reasonChips = buildEvidenceReasons({
    listing,
    evalResult,
    isFollowing,
    has30dOrderAtPartner,
    hasExplicitCategoryPick,
    categoryScore,
    vegMatchVerified,
    isEstimatedLocation: Boolean(buyerContext.isEstimatedLocation),
    locationLabel: buyerContext.locationLabel,
    uSource,
    U,
    now
  });

  return {
    listing,
    evalResult,
    components: { F, T, U, V },
    score,
    effectiveDeadlineMs,
    reasonChips,
    isPromoted: false
  };
}

function buildEvidenceReasons({
  listing,
  evalResult,
  isFollowing,
  has30dOrderAtPartner,
  hasExplicitCategoryPick,
  categoryScore,
  vegMatchVerified,
  isEstimatedLocation,
  locationLabel,
  U
}) {
  const candidates = [];

  if (isFollowing) {
    candidates.push({ code: 'FOLLOWING_PARTNER', text: 'Quán bạn theo dõi' });
  } else if (has30dOrderAtPartner) {
    candidates.push({ code: 'REPEAT_PARTNER', text: 'Quán bạn từng đặt' });
  }

  if (vegMatchVerified) {
    candidates.push({ code: 'VERIFIED_VEGETARIAN', text: 'Phù hợp sở thích chay' });
  } else if (hasExplicitCategoryPick && categoryScore >= 0.99) {
    candidates.push({ code: 'PREFERRED_CATEGORY', text: 'Bạn đã chọn danh mục này' });
  }

  if (evalResult.rawDistanceKm !== null && evalResult.rawDistanceKm !== undefined) {
    const distMeters = Math.round(evalResult.rawDistanceKm * 1000);
    const distStr = distMeters < 1000 ? `${distMeters} m` : `${evalResult.rawDistanceKm.toFixed(1)} km`;
    candidates.push({
      code: isEstimatedLocation ? 'ESTIMATED_DISTANCE' : 'NEAR_ORIGIN',
      text: isEstimatedLocation
        ? `Ước tính cách khu vực ${distStr}`
        : `Cách điểm đã chọn ${distStr}`
    });
  }

  if (U >= 0.5 && evalResult.pickupCheck?.slackMinutes !== undefined) {
    const minsLeft = Math.max(0, Math.round(evalResult.pickupCheck.slackMinutes));
    candidates.push({
      code: 'RESCUE_URGENCY',
      text: `Còn ${listing.quantity} ${listing.unit} · dư ${minsLeft} phút nhận`
    });
  }

  // Max 2 evidence-based reasons per card (Spec Section 2)
  return candidates.slice(0, 2);
}

/**
 * Spec Section 2.2: Top-10 diversity cap (max 2 per partner when supply allows) + 1 Rescue Boost slot at rank 5.
 */
export function rankAndDiversify(scoredItems, { variant = 'C_FULL', now = new Date(), applyCommercialRules = true } = {}) {
  const items = [...scoredItems];

  // Baseline variants without full diversification
  if (variant === 'A_EXPIRY') {
    items.sort((a, b) => {
      const diff = new Date(a.listing.expiryAt).getTime() - new Date(b.listing.expiryAt).getTime();
      return diff !== 0 ? diff : a.listing.id.localeCompare(b.listing.id);
    });
    return items;
  }

  if (variant === 'B_TIME_DIST') {
    items.sort((a, b) => {
      const diff = b.components.T - a.components.T;
      if (Math.abs(diff) > 1e-12) return diff;
      const dl = a.effectiveDeadlineMs - b.effectiveDeadlineMs;
      return dl !== 0 ? dl : a.listing.id.localeCompare(b.listing.id);
    });
    return items;
  }

  // Sort natural order by score desc, tie-break earlier deadline, then id asc
  items.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-12) return diff;
    const dl = a.effectiveDeadlineMs - b.effectiveDeadlineMs;
    return dl !== 0 ? dl : a.listing.id.localeCompare(b.listing.id);
  });

  if (!applyCommercialRules || items.length === 0) {
    return items;
  }

  // Step 1: Build Top 10 with max 2 listings per partner when other partners are available
  const top10 = [];
  const deferred = [];
  const partnerCountInTop10 = new Map();

  for (const item of items) {
    if (top10.length < 10) {
      const pid = item.listing.partnerId;
      const cnt = partnerCountInTop10.get(pid) || 0;
      if (cnt < 2) {
        top10.push(item);
        partnerCountInTop10.set(pid, cnt + 1);
      } else {
        deferred.push(item);
      }
    } else {
      deferred.push(item);
    }
  }

  // Backfill Top 10 if < 10 due to partner cap (insufficient supply -> relax cap)
  const remainingAfterTop10 = [];
  for (const item of deferred) {
    if (top10.length < 10) {
      const pid = item.listing.partnerId;
      top10.push(item);
      partnerCountInTop10.set(pid, (partnerCountInTop10.get(pid) || 0) + 1);
    } else {
      remainingAfterTop10.push(item);
    }
  }

  // Step 2: Rescue Boost slot (max 1 in top 10, F >= 0.5, active boostedUntil > now, qty > 0)
  const nowMs = now.getTime();
  const eligibleBoosted = [...top10, ...remainingAfterTop10].filter(
    (item) =>
      item.listing.boostedUntil &&
      new Date(item.listing.boostedUntil).getTime() > nowMs &&
      Number(item.listing.quantity) > 0 &&
      item.components.F >= 0.5
  );

  // Order boost candidates: higher U, earlier deadline, higher score, id asc
  eligibleBoosted.sort((a, b) => {
    const uDiff = b.components.U - a.components.U;
    if (Math.abs(uDiff) > 1e-12) return uDiff;
    const dlDiff = a.effectiveDeadlineMs - b.effectiveDeadlineMs;
    if (dlDiff !== 0) return dlDiff;
    const sDiff = b.score - a.score;
    if (Math.abs(sDiff) > 1e-12) return sDiff;
    return a.listing.id.localeCompare(b.listing.id);
  });

  if (eligibleBoosted.length > 0) {
    for (const candidate of eligibleBoosted) {
      const inTop10Idx = top10.findIndex((x) => x.listing.id === candidate.listing.id);
      if (inTop10Idx !== -1) {
        // Already in top 10 -> keep natural rank, single appearance, mark promoted
        top10[inTop10Idx].isPromoted = true;
        break;
      }

      // Candidate is outside top 10. Check partner cap before promoting into top 10
      const pid = candidate.listing.partnerId;
      const partnerCount = partnerCountInTop10.get(pid) || 0;
      const hasOtherPartnerAlternatives = remainingAfterTop10.some(
        (x) => x.listing.partnerId !== pid
      );

      if (partnerCount >= 2 && hasOtherPartnerAlternatives) {
        continue; // Skip this boosted lot and try next boosted lot (Spec 2.2)
      }

      candidate.isPromoted = true;
      const remIdx = remainingAfterTop10.findIndex((x) => x.listing.id === candidate.listing.id);
      if (remIdx !== -1) {
        remainingAfterTop10.splice(remIdx, 1);
      }

      if (top10.length >= 5) {
        // Insert at index 4 (position 5); shift 10th item out to remainingAfterTop10
        top10.splice(4, 0, candidate);
        if (top10.length > 10) {
          const bumped = top10.pop();
          remainingAfterTop10.unshift(bumped);
        }
      } else {
        // List shorter than 5 -> keep natural position
        top10.push(candidate);
      }
      break;
    }
  }

  return [...top10, ...remainingAfterTop10];
}
