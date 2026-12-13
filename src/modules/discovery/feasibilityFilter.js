import { computePickupFeasibility } from './timeWindow.js';
import { blocksAllSales } from '../../shared/utils/partnerSales.js';
import { scoreListingSearch } from './searchMatcher.js';

export const AREA_CENTERS = {
  lien_chieu: { key: 'lien_chieu', label: 'Hòa Khánh · Liên Chiểu', lat: 16.052, lng: 108.1615 },
  hai_chau: { key: 'hai_chau', label: 'Trung tâm · Hải Châu', lat: 16.0678, lng: 108.2208 },
  son_tra: { key: 'son_tra', label: 'Mỹ Khê · Sơn Trà', lat: 16.0615, lng: 108.2455 },
  thanh_khe: { key: 'thanh_khe', label: 'Thanh Khê · Điện Biên Phủ', lat: 16.0652, lng: 108.1875 },
  da_nang: { key: 'da_nang', label: 'Trung tâm Đà Nẵng', lat: 16.0605, lng: 108.209 }
};

/**
 * Unrounded Haversine distance in km (used for strict filtering, e.g., 3.04 km excluded by <= 3 km).
 */
export function calculateUnroundedDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function resolveLocationContext({ lat, lng, areaKey }) {
  const hasExactCoords =
    lat !== undefined && lat !== null && lat !== '' &&
    lng !== undefined && lng !== null && lng !== '' &&
    Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));

  if (hasExactCoords) {
    return {
      hasOrigin: true,
      isEstimatedLocation: false,
      lat: Number(lat),
      lng: Number(lng),
      areaKey: areaKey || null,
      locationLabel: 'Vị trí đã chọn'
    };
  }

  if (areaKey && AREA_CENTERS[areaKey]) {
    const center = AREA_CENTERS[areaKey];
    return {
      hasOrigin: true,
      isEstimatedLocation: true,
      lat: center.lat,
      lng: center.lng,
      areaKey: center.key,
      locationLabel: `Khoảng cách ước tính từ tâm khu vực ${center.label}`
    };
  }

  return {
    hasOrigin: false,
    isEstimatedLocation: false,
    lat: null,
    lng: null,
    areaKey: null,
    locationLabel: 'Chưa xác định vị trí xuất phát'
  };
}

/**
 * Evaluate whether a listing satisfies all hard business constraints.
 */
export function evaluateListingFeasibility(listing, filters = {}) {
  const now = filters.now ? new Date(filters.now) : new Date();
  const requestedQty = Math.max(1, Number(filters.quantity || 1));
  const reasons = [];

  // 1. Listing & Partner availability
  const partner = listing.partner;
  if (!partner || partner.verificationStatus !== 'VERIFIED' || partner.isOpen === false || blocksAllSales(partner)) {
    reasons.push('PARTNER_UNAVAILABLE');
  }
  if (listing.branch && (listing.branch.isOpen === false || listing.branch.isActive === false)) {
    reasons.push('BRANCH_CLOSED');
  }
  if (listing.hiddenByAdmin || listing.safetySuspended) {
    reasons.push('SAFETY_OR_ADMIN_HIDDEN');
  }
  if (!['AVAILABLE', 'EXPIRING_SOON'].includes(listing.status)) {
    reasons.push('LISTING_NOT_ACTIVE');
  }
  if (new Date(listing.expiryAt) <= now) {
    reasons.push('EXPIRED');
  }
  if (Number(listing.quantity) < requestedQty) {
    reasons.push('INSUFFICIENT_STOCK');
  }

  // 2. Category / Search hard filter
  if (filters.category && filters.category !== 'ALL' && listing.category !== filters.category) {
    reasons.push('CATEGORY_MISMATCH');
  }
  if (filters.urgentOnly && listing.status !== 'EXPIRING_SOON') {
    reasons.push('NOT_URGENT');
  }
  let searchScore = 0;
  let searchMatchType = 'NONE';
  if (filters.search && filters.search.trim()) {
    const match = scoreListingSearch(listing, filters.search);
    searchScore = match.score;
    searchMatchType = match.matchType;
    if (!match.matched) {
      reasons.push('SEARCH_MISMATCH');
    }
  }
  if (Array.isArray(filters.excludeListingIds) && filters.excludeListingIds.includes(listing.id)) {
    reasons.push('EXCLUDED_PREVIOUS');
  }

  // 3. Exact unrounded distance check (when origin exists)
  let rawDistanceKm = null;
  if (filters.originLat != null && filters.originLng != null) {
    rawDistanceKm = calculateUnroundedDistanceKm(
      Number(filters.originLat),
      Number(filters.originLng),
      Number(listing.lat),
      Number(listing.lng)
    );
    if (filters.radiusKm != null && rawDistanceKm > Number(filters.radiusKm)) {
      reasons.push('OUT_OF_RADIUS');
    }
  }

  // 4. Budget filter on total payable for all requested portions (no assumed coupons)
  const unitPrice = Number(listing.discountPrice);
  const totalPayable = unitPrice * requestedQty;
  if (filters.maxUnitPrice != null && unitPrice > Number(filters.maxUnitPrice)) {
    reasons.push('OVER_UNIT_BUDGET');
  }
  if (filters.ltTotalPrice != null && totalPayable >= Number(filters.ltTotalPrice)) {
    reasons.push('OVER_LT_BUDGET');
  }
  if (filters.maxTotalPrice != null && totalPayable > Number(filters.maxTotalPrice)) {
    reasons.push('OVER_MAX_BUDGET');
  }

  // 5. Strict dietary & allergen verification
  if (filters.strictVegetarian && !listing.isVegetarianVerified) {
    reasons.push('VEGETARIAN_UNVERIFIED');
  }

  let allergenStatus = 'CONFIRMED_SAFE';
  const excludeAllergens = Array.isArray(filters.excludeAllergens) ? filters.excludeAllergens : [];
  if (excludeAllergens.length > 0) {
    const info = listing.allergenInfo;
    if (!info || info.verified !== true || info.crossContaminationRisk === true) {
      allergenStatus = 'ALLERGEN_UNVERIFIED';
      reasons.push('ALLERGEN_UNVERIFIED');
    } else {
      const contains = Array.isArray(info.contains) ? info.contains.map((s) => String(s).toLowerCase()) : [];
      const freeFrom = Array.isArray(info.freeFrom) ? info.freeFrom.map((s) => String(s).toLowerCase()) : [];
      for (const reqAllergen of excludeAllergens) {
        const key = String(reqAllergen).toLowerCase();
        if (contains.includes(key)) {
          allergenStatus = 'ALLERGEN_CONTAINS';
          reasons.push('ALLERGEN_CONTAINS');
          break;
        }
        if (!freeFrom.includes(key)) {
          allergenStatus = 'ALLERGEN_UNVERIFIED';
          reasons.push('ALLERGEN_UNVERIFIED');
          break;
        }
      }
    }
  }

  // 6. Pickup window & ETA + 5-min handover buffer
  const pickupCheck = computePickupFeasibility({
    listing,
    now,
    distanceKm: rawDistanceKm,
    travelMode: filters.travelMode || 'DRIVING',
    etaMinutes: filters.etaMinutes,
    routeEtaMinutes: filters.routeEtaMinutes,
    desiredStartAt: filters.pickupAfter,
    maxPickupAt: filters.pickupBefore,
    strictDeadline: Boolean(filters.strictDeadline),
    requireExactEtaForHardDeadline: Boolean(filters.requireExactEtaForHardDeadline)
  });

  if (!pickupCheck.feasible) {
    reasons.push(pickupCheck.reason || 'PICKUP_INFEASIBLE');
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    rawDistanceKm,
    displayDistanceKm: rawDistanceKm !== null ? Number(rawDistanceKm.toFixed(1)) : undefined,
    unitPrice,
    totalPayable,
    requestedQty,
    allergenStatus,
    pickupCheck,
    searchScore,
    searchMatchType
  };
}

/**
 * Filter all candidates before pagination and compute single-dimension relaxation suggestions when 0 results match.
 */
export function filterCandidatesWithDiagnostics(listings, filters = {}) {
  const evaluated = listings.map((listing) => ({
    listing,
    evalResult: evaluateListingFeasibility(listing, filters)
  }));

  const eligible = evaluated.filter((item) => item.evalResult.eligible);
  const rejected = evaluated.filter((item) => !item.evalResult.eligible);

  let relaxationSuggestions = [];
  const reasonSummary = {};
  for (const item of rejected) {
    for (const r of item.evalResult.reasons) {
      reasonSummary[r] = (reasonSummary[r] || 0) + 1;
    }
  }

  if (eligible.length === 0 && listings.length > 0) {
    relaxationSuggestions = analyzeSingleConditionRelaxations(listings, filters, rejected);
  }

  return {
    eligible,
    rejected,
    reasonSummary,
    relaxationSuggestions
  };
}

/**
 * Spec 1.2: Test relaxing ONE condition at a time to help the buyer.
 * NEVER suggests dropping allergen requirements.
 */
function analyzeSingleConditionRelaxations(listings, filters, rejected) {
  const suggestions = [];

  // 1. Check budget relaxation (single-condition)
  if (filters.ltTotalPrice != null || filters.maxTotalPrice != null) {
    const currentLimit = Number(filters.ltTotalPrice ?? filters.maxTotalPrice);
    const budgetOnlyRejected = rejected.filter((item) => {
      const r = item.evalResult.reasons;
      return r.length === 1 && (r[0] === 'OVER_LT_BUDGET' || r[0] === 'OVER_MAX_BUDGET');
    });

    if (budgetOnlyRejected.length > 0) {
      const minTotalNeeded = Math.min(...budgetOnlyRejected.map((x) => x.evalResult.totalPayable));
      const diff = minTotalNeeded - currentLimit;
      suggestions.push({
        type: 'RELAX_BUDGET',
        field: 'maxTotalPrice',
        suggestedValue: minTotalNeeded,
        currentValue: currentLimit,
        deltaVnd: diff,
        matchCount: budgetOnlyRejected.filter((x) => x.evalResult.totalPayable <= minTotalNeeded).length,
        message:
          diff === 0
            ? `Chấp nhận đúng mức ${minTotalNeeded.toLocaleString('vi-VN')}đ sẽ có ${budgetOnlyRejected.length} món phù hợp.`
            : `Nới ngân sách thêm ${diff.toLocaleString('vi-VN')}đ (lên ${minTotalNeeded.toLocaleString('vi-VN')}đ) sẽ có món phù hợp.`
      });
    }
  }

  // 2. Check radius relaxation (single-condition)
  if (filters.radiusKm != null && filters.originLat != null) {
    const radiusOnlyRejected = rejected.filter(
      (item) => item.evalResult.reasons.length === 1 && item.evalResult.reasons[0] === 'OUT_OF_RADIUS'
    );
    if (radiusOnlyRejected.length > 0) {
      const minRadiusNeeded = Math.ceil(
        Math.min(...radiusOnlyRejected.map((x) => x.evalResult.rawDistanceKm)) * 10
      ) / 10;
      const expandedRadius = Math.max(Math.ceil(minRadiusNeeded), Number(filters.radiusKm) + 2);
      suggestions.push({
        type: 'RELAX_RADIUS',
        field: 'radiusKm',
        suggestedValue: expandedRadius,
        currentValue: Number(filters.radiusKm),
        matchCount: radiusOnlyRejected.filter((x) => x.evalResult.rawDistanceKm <= expandedRadius).length,
        message: `Mở rộng bán kính từ ${filters.radiusKm} km lên ${expandedRadius} km sẽ có thêm món gần nhất ở mức ${minRadiusNeeded} km.`
      });
    }
  }

  // 3. Check pickup deadline relaxation (single-condition)
  if (filters.pickupBefore) {
    const timeOnlyRejected = rejected.filter(
      (item) => item.evalResult.reasons.length === 1 && item.evalResult.reasons[0] === 'MISSED_USER_DEADLINE'
    );
    if (timeOnlyRejected.length > 0) {
      const earliestComplete = new Date(
        Math.min(...timeOnlyRejected.map((x) => x.evalResult.pickupCheck.handoverCompleteAt.getTime()))
      );
      suggestions.push({
        type: 'RELAX_PICKUP_TIME',
        field: 'pickupBefore',
        suggestedValue: earliestComplete.toISOString(),
        matchCount: timeOnlyRejected.length,
        message: `Lùi giờ nhận sau ${new Intl.DateTimeFormat('vi-VN', {
          timeZone: 'Asia/Ho_Chi_Minh',
          hour: '2-digit',
          minute: '2-digit'
        }).format(earliestComplete)} sẽ có ${timeOnlyRejected.length} món kịp nhận.`
      });
    }
  }

  // 4. Check vegetarian verification gap
  if (filters.strictVegetarian) {
    const unverifiedVeg = rejected.filter(
      (item) => item.evalResult.reasons.length === 1 && item.evalResult.reasons[0] === 'VEGETARIAN_UNVERIFIED'
    );
    if (unverifiedVeg.length > 0) {
      suggestions.push({
        type: 'UNVERIFIED_VEGETARIAN_EXISTS',
        field: 'strictVegetarian',
        suggestedValue: false,
        matchCount: unverifiedVeg.length,
        message: `Có ${unverifiedVeg.length} món phù hợp điều kiện khác nhưng quán chưa xác nhận nhãn chay chính thức.`
      });
    }
  }

  // 5. Check allergen unverified (never suggest dropping allergen, only offer asking partner)
  if (Array.isArray(filters.excludeAllergens) && filters.excludeAllergens.length > 0) {
    const allergenUnverified = rejected.filter((item) => item.evalResult.reasons.includes('ALLERGEN_UNVERIFIED'));
    if (allergenUnverified.length > 0) {
      suggestions.push({
        type: 'ASK_PARTNER_ALLERGEN',
        field: null,
        matchCount: allergenUnverified.length,
        message: `Có ${allergenUnverified.length} món ở trạng thái "Chưa đủ thông tin dị ứng". Bạn có thể nhắn hỏi trực tiếp quán để xác nhận trước khi đặt.`
      });
    }
  }

  // 6. If nothing matched single-condition relaxation, check combined radius + budget
  if (suggestions.length === 0 && (filters.radiusKm != null || filters.maxTotalPrice != null || filters.ltTotalPrice != null)) {
    const relaxedBoth = listings.filter((l) => {
      const check = evaluateListingFeasibility(l, {
        ...filters,
        radiusKm: 20,
        maxTotalPrice: undefined,
        ltTotalPrice: undefined,
        maxUnitPrice: undefined
      });
      return check.eligible;
    });
    if (relaxedBoth.length > 0) {
      suggestions.push({
        type: 'RELAX_MULTIPLE',
        field: 'multiple',
        matchCount: relaxedBoth.length,
        message: `Cần nới đồng thời cả bán kính và ngân sách để xem ${relaxedBoth.length} món khả dụng trong khu vực.`
      });
    }
  }

  return suggestions;
}
