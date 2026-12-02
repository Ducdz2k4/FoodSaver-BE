import { prisma } from '../../config/database.js';
import { MealPlanService } from '../meal-plans/mealPlan.service.js';
import { DiscoveryService } from '../discovery/discovery.service.js';
import { buildDateRange, getVnDateParts, addDaysToIsoDate } from './clock.js';
import { stripVN } from './jevEngine.js';
import { resolveKnownAreaByText, geocodeAreaAsync } from './locationResolver.js';
import { runMemoryDetectionSkill, upsertUserMemories, setSessionState, getSessionState } from './memory.service.js';

const ALLERGEN_TERM_MAP = {
  peanut: ['dau phong', 'lac', 'peanut'],
  seafood: ['hai san', 'tom', 'cua', 'ca', 'muc', 'ngheu', 'so', 'seafood', 'mam tom'],
  dairy: ['sua', 'bo', 'pho mai', 'lactose', 'dairy'],
  gluten: ['bot mi', 'banh mi', 'mi soi', 'gluten', 'lua mi'],
  egg: ['trung', 'egg'],
  soy: ['dau nanh', 'dau hu', 'tuong', 'soy']
};

function matchesAllergen(recipe, excludeAllergens = []) {
  if (!Array.isArray(excludeAllergens) || excludeAllergens.length === 0) {
    return { blocked: false, unverified: false };
  }
  const ingList = Array.isArray(recipe.ingredients) ? recipe.ingredients : [];
  const tagsList = Array.isArray(recipe.tags) ? recipe.tags : [];
  if (ingList.length === 0) {
    // Missing ingredient metadata cannot confirm allergen safety
    return { blocked: true, unverified: true };
  }
  const haystack = stripVN(
    [
      recipe.name,
      ...ingList.map((i) => (typeof i === 'string' ? i : i?.name || '')),
      ...tagsList.map((t) => String(t || ''))
    ].join(' ')
  );
  for (const allergenKey of excludeAllergens) {
    const terms = ALLERGEN_TERM_MAP[allergenKey] || [stripVN(allergenKey)];
    if (terms.some((t) => haystack.includes(t))) {
      return { blocked: true, unverified: false };
    }
  }
  return { blocked: false, unverified: false };
}

function classifySlotForRecipe(recipe) {
  const nameNorm = stripVN(recipe.name || '');
  const catNorm = stripVN(recipe.category || '');
  const tagsNorm = stripVN(Array.isArray(recipe.tags) ? recipe.tags.join(' ') : '');
  const combined = `${nameNorm} ${catNorm} ${tagsNorm}`;
  if (
    catNorm === 'an-vat' ||
    combined.includes('trang mieng') ||
    combined.includes('trai cay dam') ||
    combined.includes('che hat sen')
  ) {
    return 'snack';
  }
  if (
    combined.includes('banh mi') ||
    combined.includes('xoi') ||
    combined.includes('chao') ||
    combined.includes('pho') ||
    combined.includes('sang')
  ) {
    return 'breakfast';
  }
  if (combined.includes('canh') || combined.includes('luoc') || combined.includes('toi')) {
    return 'dinner';
  }
  return 'lunch';
}

/**
 * Tool 1: estimate_min_cost
 * Calculates minimum feasible financial and calorie baseline using real database items
 */
export async function estimateMinCost({ days = 1, people = 1, mealsPerDay = 3, targetBudget = 0, isVegetarian = false }) {
  let availableRecipes = [];
  try {
    availableRecipes = await prisma.recipe.findMany({
      take: 20,
      select: { id: true, name: true, cost: true, calories: true, category: true }
    });
  } catch {
    availableRecipes = [];
  }

  const bareSurvivalCostPerDay = isVegetarian ? 15000 : 18000;
  const balancedSavingCostPerDay = isVegetarian ? 30000 : 35000;
  const comfortableCostPerDay = isVegetarian ? 45000 : 55000;

  const totalMinBare = bareSurvivalCostPerDay * days * people;
  const totalBalanced = balancedSavingCostPerDay * days * people;
  const totalComfortable = comfortableCostPerDay * days * people;

  return {
    days,
    people,
    mealsPerDay,
    targetBudget,
    breakdown: {
      bareSurvivalPerDay: bareSurvivalCostPerDay,
      balancedSavingPerDay: balancedSavingCostPerDay,
      comfortablePerDay: comfortableCostPerDay,
      totalMinRequired: totalMinBare,
      totalBalancedRequired: totalBalanced,
      totalComfortableRequired: totalComfortable,
    },
    sampleCheapDishes: availableRecipes.slice(0, 4)
  };
}

async function getPartnerEngagementStats(partnerIds = []) {
  const ratingMap = {};
  const followerMap = {};
  if (!Array.isArray(partnerIds) || partnerIds.length === 0) {
    return { ratingMap, followerMap };
  }
  try {
    const [reviewGroups, followerGroups] = await Promise.all([
      prisma.orderReview?.groupBy
        ? prisma.orderReview.groupBy({
            by: ['partnerId'],
            where: { partnerId: { in: partnerIds } },
            _avg: { rating: true },
            _count: { id: true }
          }).catch(() => [])
        : Promise.resolve([]),
      prisma.partnerFollow?.groupBy
        ? prisma.partnerFollow.groupBy({
            by: ['partnerId'],
            where: { partnerId: { in: partnerIds } },
            _count: { id: true }
          }).catch(() => [])
        : Promise.resolve([])
    ]);
    for (const r of reviewGroups) {
      ratingMap[r.partnerId] = {
        ratingAvg: r._avg?.rating ? Math.round(Number(r._avg.rating) * 10) / 10 : 0,
        totalReviews: Number(r._count?.id || 0)
      };
    }
    for (const f of followerGroups) {
      followerMap[f.partnerId] = Number(f._count?.id || 0);
    }
  } catch {
    // Best-effort engagement metrics
  }
  return { ratingMap, followerMap };
}

async function enrichDealsWithPartnerEngagement(items = []) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const partnerIds = [...new Set(items.map((l) => l.partnerId).filter(Boolean))];
  let completedMap = {};
  const { ratingMap, followerMap } = await getPartnerEngagementStats(partnerIds);

  if (partnerIds.length > 0 && prisma.order?.groupBy) {
    try {
      const orderCounts = await prisma.order.groupBy({
        by: ['listingId'],
        where: { status: 'COMPLETED', listing: { partnerId: { in: partnerIds } } },
        _count: { id: true }
      }).catch(() => []);
      for (const row of orderCounts) {
        completedMap[row.listingId] = Number(row._count?.id || 0);
      }
    } catch {
      // Best-effort
    }
  }

  return items.map((l) => {
    const orig = Number(l.originalPrice || 0);
    const disc = Number(l.discountPrice || 0);
    const discountPercent = orig > 0 ? Math.round(((orig - disc) / orig) * 100) : 0;
    const pStats = ratingMap[l.partnerId] || { ratingAvg: 0, totalReviews: 0 };
    const followers = followerMap[l.partnerId] || 0;
    const completedOrders = completedMap[l.id] || 0;
    return {
      id: l.id,
      partnerId: l.partnerId,
      title: l.title,
      category: l.category,
      originalPrice: orig,
      discountPrice: disc,
      totalPayable: Number(l.totalPayable || disc),
      discountPercent,
      quantity: l.quantity,
      partnerName: l.partnerName || 'Đối tác FoodSaver',
      address: l.pickupAddress || l.partnerAddress || '',
      images: l.imageUrls || [],
      pickupStartTime: l.pickupStartTime,
      pickupEndTime: l.pickupEndTime,
      distanceKm: l.distanceKm,
      isVegetarianVerified: l.isVegetarianVerified,
      partnerRating: pStats.ratingAvg,
      partnerTotalReviews: pStats.totalReviews,
      partnerFollowers: followers,
      completedOrders,
      isHighEngagement: pStats.totalReviews >= 2 || pStats.ratingAvg >= 4.5 || completedOrders >= 3 || followers >= 3,
      checkoutUrl: `/checkout/${l.id}`,
      requestId: l.requestId
    };
  });
}

/**
 * Tool 2: search_rescue_deals
 * Real surplus listings from FoodSaver partners with engagement metrics & wider-radius probe
 */
export async function searchRescueDeals({
  maxPrice = 0,
  limit = 5,
  category,
  isVegetarian = false,
  lat,
  lng,
  area,
  radiusKm = 5,
  quantity = 1,
  keyword,
  resolvedLocation = null,
  existingProfile = {},
  sessionId = null
} = {}) {
  try {
    let targetLat = lat != null ? Number(lat) : undefined;
    let targetLng = lng != null ? Number(lng) : undefined;
    let targetAreaKey = undefined;
    let targetAreaLabel = area || undefined;

    if (area) {
      const matched = (await geocodeAreaAsync(area)) || resolveKnownAreaByText(area);
      if (matched) {
        targetLat = matched.lat;
        targetLng = matched.lng;
        targetAreaKey = matched.areaKey;
        targetAreaLabel = matched.label;
      }
    } else if (targetLat == null && resolvedLocation?.status === 'RESOLVED') {
      targetLat = resolvedLocation.lat;
      targetLng = resolvedLocation.lng;
      targetAreaKey = resolvedLocation.areaKey;
      targetAreaLabel = resolvedLocation.address;
    } else if (targetLat == null && sessionId) {
      const confirmed = getSessionState(sessionId, 'confirmedLocation');
      if (confirmed?.lat != null && confirmed?.lng != null) {
        targetLat = confirmed.lat;
        targetLng = confirmed.lng;
        targetAreaKey = confirmed.areaKey;
        targetAreaLabel = confirmed.address;
      }
    }

    if (targetLat == null && existingProfile?.preferred_area) {
      const matchedPref = (await geocodeAreaAsync(existingProfile.preferred_area)) || resolveKnownAreaByText(existingProfile.preferred_area);
      if (matchedPref) {
        targetLat = matchedPref.lat;
        targetLng = matchedPref.lng;
        targetAreaKey = matchedPref.areaKey;
        targetAreaLabel = matchedPref.label;
      }
    }

    if (targetLat == null || targetLng == null) {
      return {
        status: 'NEED_LOCATION',
        exactMatches: [],
        widerOptions: [],
        message: 'Chưa xác định được khu vực tìm kiếm của người dùng.'
      };
    }

    const baseQuery = {
      maxTotalPrice: maxPrice > 0 ? maxPrice : undefined,
      limit,
      category: category && category !== 'ALL' ? category : undefined,
      strictVegetarian: Boolean(isVegetarian),
      keyword: keyword || undefined,
      lat: targetLat,
      lng: targetLng,
      areaKey: targetAreaKey,
      radiusKm,
      quantity,
      surface: 'CHAT',
      sortBy: 'FOR_YOU'
    };

    const feed = await DiscoveryService.getFeed(baseQuery);
    const exactMatches = await enrichDealsWithPartnerEngagement(
      (feed.items || []).map((i) => ({ ...i, requestId: feed.requestId }))
    );

    let widerOptions = [];
    const expandedRadiusKm = Math.max(15, Number(radiusKm) * 3);
    if (exactMatches.length === 0 && Number(radiusKm) < 15) {
      const widerFeed = await DiscoveryService.getFeed({
        ...baseQuery,
        radiusKm: expandedRadiusKm,
        limit: Math.min(4, limit)
      });
      widerOptions = await enrichDealsWithPartnerEngagement(
        (widerFeed.items || []).map((i) => ({ ...i, requestId: widerFeed.requestId }))
      );
    }

    return {
      status:
        exactMatches.length > 0
          ? 'FOUND'
          : widerOptions.length > 0
            ? 'WIDER_RADIUS_AVAILABLE'
            : 'EMPTY',
      searchedArea: targetAreaLabel || 'Khu vực của bạn',
      searchedRadiusKm: radiusKm,
      expandedRadiusKm: widerOptions.length > 0 ? expandedRadiusKm : null,
      exactMatches,
      widerOptions
    };
  } catch (err) {
    console.warn('[Tool: searchRescueDeals] Fallback:', err.message);
    return {
      status: 'ERROR',
      exactMatches: [],
      widerOptions: [],
      error: err.message
    };
  }
}

export async function searchMarketplaceProducts(args = {}) {
  return searchRescueDeals(args);
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (v) => (v * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

/**
 * Tool: get_featured_stores
 * Finds verified, open stores with high engagement (rating, reviews, followers, active deals)
 */
export async function getFeaturedStores({
  area,
  limit = 4,
  resolvedLocation = null,
  existingProfile = {},
  sessionId = null
} = {}) {
  try {
    let originLat = resolvedLocation?.status === 'RESOLVED' ? resolvedLocation.lat : null;
    let originLng = resolvedLocation?.status === 'RESOLVED' ? resolvedLocation.lng : null;
    let searchedArea = resolvedLocation?.address || existingProfile?.preferred_area || null;

    if (area) {
      const matched = (await geocodeAreaAsync(area)) || resolveKnownAreaByText(area);
      if (matched) {
        originLat = matched.lat;
        originLng = matched.lng;
        searchedArea = matched.label;
      }
    } else if (originLat == null && sessionId) {
      const confirmed = getSessionState(sessionId, 'confirmedLocation');
      if (confirmed?.lat != null && confirmed?.lng != null) {
        originLat = confirmed.lat;
        originLng = confirmed.lng;
        searchedArea = confirmed.address;
      }
    }

    const now = new Date();
    const partners = await prisma.partnerProfile.findMany({
      where: {
        verificationStatus: 'VERIFIED',
        isSuspended: false,
        isOpen: true,
        listings: {
          some: {
            status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
            quantity: { gt: 0 },
            expiryAt: { gt: now }
          }
        }
      },
      take: 25,
      include: {
        listings: {
          where: {
            status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
            quantity: { gt: 0 },
            expiryAt: { gt: now }
          },
          orderBy: { discountPrice: 'asc' },
          take: 3
        }
      }
    });

    if (partners.length === 0) {
      return { status: 'EMPTY', searchedArea, stores: [] };
    }

    const partnerIds = partners.map((p) => p.id);
    const { ratingMap, followerMap } = await getPartnerEngagementStats(partnerIds);

    const scored = partners.map((p) => {
      const stats = ratingMap[p.id] || { ratingAvg: 0, totalReviews: 0 };
      const followers = followerMap[p.id] || 0;
      const pLat = Number(p.lat);
      const pLng = Number(p.lng);
      const distanceKm =
        originLat != null && originLng != null && Number.isFinite(pLat) && Number.isFinite(pLng)
          ? haversineKm(originLat, originLng, pLat, pLng)
          : null;
      const engagementScore =
        stats.ratingAvg * 20 + stats.totalReviews * 5 + followers * 3 + (p.listings?.length || 0) * 2 - (distanceKm ?? 0) * 1.5;

      return {
        partnerId: p.id,
        businessName: p.businessName,
        businessType: p.businessType,
        address: p.address,
        distanceKm,
        ratingAvg: stats.ratingAvg,
        totalReviews: stats.totalReviews,
        followers,
        engagementScore: Math.round(engagementScore * 10) / 10,
        searchUrl: `/search?view=stores&q=${encodeURIComponent(p.businessName)}`,
        featuredListings: (p.listings || []).map((l) => {
          const orig = Number(l.originalPrice || 0);
          const disc = Number(l.discountPrice || 0);
          return {
            id: l.id,
            title: l.title,
            originalPrice: orig,
            discountPrice: disc,
            discountPercent: orig > 0 ? Math.round(((orig - disc) / orig) * 100) : 0,
            quantity: l.quantity,
            images: Array.isArray(l.imageUrls) ? l.imageUrls : [],
            checkoutUrl: `/checkout/${l.id}`
          };
        })
      };
    });

    scored.sort((a, b) => b.engagementScore - a.engagementScore);
    return {
      status: 'FOUND',
      searchedArea,
      stores: scored.slice(0, Math.max(1, Math.min(8, Number(limit || 4))))
    };
  } catch (err) {
    console.warn('[Tool: getFeaturedStores] Error:', err.message);
    return { status: 'ERROR', stores: [], error: err.message };
  }
}

/**
 * Tool: get_product_detail
 * Retrieves full allergen, stock, expiry, and store info for a specific listing
 */
export async function getProductDetail({ listingId } = {}) {
  if (!listingId) return { error: 'Thiếu listingId' };
  try {
    const l = await prisma.listing.findUnique({
      where: { id: String(listingId) },
      include: {
        partner: { select: { id: true, businessName: true, address: true, phone: true } },
        branch: { select: { id: true, branchName: true, address: true, phone: true } }
      }
    });
    if (!l) return { status: 'NOT_FOUND', error: 'Không tìm thấy sản phẩm' };
    const orig = Number(l.originalPrice || 0);
    const disc = Number(l.discountPrice || 0);
    return {
      status: 'FOUND',
      id: l.id,
      title: l.title,
      description: l.description || '',
      category: l.category,
      originalPrice: orig,
      discountPrice: disc,
      discountPercent: orig > 0 ? Math.round(((orig - disc) / orig) * 100) : 0,
      quantity: l.quantity,
      unit: l.unit,
      statusListing: l.status,
      expiryAt: l.expiryAt?.toISOString?.() || l.expiryAt,
      isVegetarianVerified: l.isVegetarianVerified,
      allergenInfo: l.allergenInfo || null,
      partnerName: l.branch?.branchName ? `${l.partner?.businessName} (${l.branch.branchName})` : l.partner?.businessName,
      address: l.pickupAddress || l.branch?.address || l.partner?.address || '',
      images: Array.isArray(l.imageUrls) ? l.imageUrls : [],
      checkoutUrl: `/checkout/${l.id}`
    };
  } catch (err) {
    return { status: 'ERROR', error: err.message };
  }
}

export async function setSearchLocationTool({
  area,
  saveAsPreferred = true,
  userId = null,
  sessionId = null
} = {}) {
  const matched = (await geocodeAreaAsync(area)) || resolveKnownAreaByText(area);
  if (!matched) {
    return {
      status: 'UNKNOWN_AREA',
      message: `Chưa nhận diện được tọa độ chính xác cho khu vực "${area}".`
    };
  }

  const effectiveId = userId || sessionId || 'anonymous';
  setSessionState(sessionId || effectiveId, 'confirmedLocation', {
    lat: matched.lat,
    lng: matched.lng,
    areaKey: matched.areaKey,
    address: matched.label,
    source: 'agent_tool'
  });

  if (saveAsPreferred) {
    await upsertUserMemories({
      effectiveId,
      userId,
      facts: [{ key: 'preferred_area', value: matched.label, source: 'AI_DETECTED' }]
    });
  }

  return {
    status: 'LOCATION_SET',
    area: matched.label,
    areaKey: matched.areaKey,
    lat: matched.lat,
    lng: matched.lng
  };
}

/**
 * Tool 3: search_recipes
 */
export async function searchRecipes({ query = '', limit = 5, isVegetarian = false } = {}) {
  try {
    const where = {};
    if (isVegetarian) {
      where.category = 'chay';
    } else if (query.trim()) {
      where.OR = [
        { name: { contains: query.trim() } },
        { tags: { contains: query.trim() } }
      ];
    }
    const recipes = await prisma.recipe.findMany({
      where,
      take: limit,
      orderBy: { rating: 'desc' }
    });
    return recipes;
  } catch {
    return [];
  }
}

/**
 * Tool 4: generate_meal_schedule
 * Produces feasibility-checked, allergen-filtered, multi-day meal proposal from Recipe DB (or Discovery for eat-out).
 */
export async function generateMealSchedule({
  days = 3,
  budget = 150000,
  people = 1,
  startDate = null,
  slotsPerDay = ['breakfast', 'lunch', 'dinner'],
  isVegetarian = false,
  isHomeCooking = true,
  excludeAllergens = [],
  preferredKeywords = [],
  periodLabel = null,
  clock = null
}) {
  const safeDays = Math.max(1, Math.min(30, Number(days || 3)));
  const safePeople = Math.max(1, Number(people || 1));
  const safeBudget = Math.max(0, Math.round(Number(budget || 0)));
  const todayIso = getVnDateParts(clock ? new Date(clock) : new Date()).isoDate;
  const effectiveStartDate = startDate || addDaysToIsoDate(todayIso, 1);
  const dateList = buildDateRange(effectiveStartDate, safeDays);

  let dbRecipes = [];
  try {
    dbRecipes = await prisma.recipe.findMany({
      take: 100,
      orderBy: { rating: 'desc' }
    });
  } catch {
    dbRecipes = [];
  }

  // Fallback built-in catalog ONLY if Recipe table is empty
  const fallbackCatalog = [
    { id: 'fb-b1', name: 'Bánh mì ốp la pate', cost: 12000, servings: 1, calories: 380, category: 'mặn', tags: ['sáng'], image: 'https://images.unsplash.com/photo-1509722747041-616f39b57569?w=800', ingredients: ['Bánh mì', 'Trứng gà', 'Pate', 'Dưa leo'] },
    { id: 'fb-b2', name: 'Xôi xéo đậu xanh', cost: 13000, servings: 1, calories: 400, category: 'chay', tags: ['sáng', 'chay'], image: 'https://images.unsplash.com/photo-1563805042-7684c019e1cb?w=800', ingredients: ['Gạo nếp', 'Đậu xanh', 'Hành phi'] },
    { id: 'fb-b3', name: 'Cháo nấm hương hạt sen', cost: 12000, servings: 1, calories: 290, category: 'chay', tags: ['sáng', 'chay'], image: 'https://images.unsplash.com/photo-1547592180-85f173990554?w=800', ingredients: ['Gạo tẻ', 'Hạt sen', 'Nấm hương'] },
    { id: 'fb-l1', name: 'Đậu hũ sốt cà chua + Cơm trắng', cost: 15000, servings: 1, calories: 460, category: 'chay', tags: ['trưa', 'chay'], image: 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=800', ingredients: ['Đậu hũ', 'Cà chua', 'Hành hoa', 'Gạo thơm'] },
    { id: 'fb-l2', name: 'Cơm gà xé + Canh rau cải', cost: 22000, servings: 1, calories: 480, category: 'mặn', tags: ['trưa'], image: 'https://images.unsplash.com/photo-1603133872878-684f208fb84b?w=800', ingredients: ['Gạo thơm', 'Ức gà', 'Rau cải'] },
    { id: 'fb-l3', name: 'Bún riêu chay đậu hũ nấm rơm', cost: 18000, servings: 1, calories: 430, category: 'chay', tags: ['trưa', 'chay'], image: 'https://images.unsplash.com/photo-1569718212165-3a8278d5f624?w=800', ingredients: ['Bún tươi', 'Đậu hũ', 'Nấm rơm', 'Rau muống'] },
    { id: 'fb-d1', name: 'Canh bí đỏ + Đậu hũ chiên sả + Cơm', cost: 14000, servings: 1, calories: 410, category: 'chay', tags: ['tối', 'chay'], image: 'https://images.unsplash.com/photo-1547592180-85f173990554?w=800', ingredients: ['Bí đỏ', 'Đậu hũ', 'Sả ớt', 'Gạo thơm'] },
    { id: 'fb-d2', name: 'Trứng chiên thịt băm + Canh rau cải', cost: 16000, servings: 1, calories: 410, category: 'mặn', tags: ['tối'], image: 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=800', ingredients: ['Trứng gà', 'Thịt heo băm', 'Rau cải', 'Gạo thơm'] },
    { id: 'fb-d3', name: 'Rau củ luộc kho quẹt chay + Cơm', cost: 13000, servings: 1, calories: 380, category: 'chay', tags: ['tối', 'chay'], image: 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=800', ingredients: ['Bầu non', 'Cà rốt', 'Đậu bắp', 'Nước mắm chay'] }
  ];

  const sourcePool = dbRecipes.length > 0 ? dbRecipes : fallbackCatalog;
  const normalizedPool = [];
  let unverifiedAllergenSkipped = 0;

  for (const r of sourcePool) {
    if (isVegetarian) {
      const catNorm = stripVN(r.category || '');
      const tagsNorm = stripVN(Array.isArray(r.tags) ? r.tags.join(' ') : '');
      if (!catNorm.includes('chay') && !tagsNorm.includes('chay')) continue;
    }

    const allergenCheck = matchesAllergen(r, excludeAllergens);
    if (allergenCheck.blocked) {
      if (allergenCheck.unverified) unverifiedAllergenSkipped += 1;
      continue;
    }

    const rawCost = Number(r.cost);
    const hasReliableCost = Number.isFinite(rawCost) && rawCost > 0;
    if (safeBudget > 0 && !hasReliableCost) {
      // Cannot confirm budget fit when recipe lacks cost
      continue;
    }

    // Recipe.cost in FoodSaver already represents a 1-person portion estimate (do not divide by servings)
    const perPersonCost = hasReliableCost ? Math.round(rawCost) : 0;
    const totalSlotCost = perPersonCost * safePeople;

    normalizedPool.push({
      id: r.id,
      name: r.name,
      cost: totalSlotCost,
      perPersonCost,
      calories: Math.round(Number(r.calories || 350)),
      image: r.image || null,
      ingredients: Array.isArray(r.ingredients) ? r.ingredients.map((i) => (typeof i === 'string' ? i : i?.name || String(i))) : [],
      slotType: classifySlotForRecipe(r),
      source: dbRecipes.length > 0 ? 'RECIPE_DB' : 'CATALOG_ESTIMATE',
      costEstimated: true
    });
  }

  if (normalizedPool.length === 0) {
    return {
      feasible: false,
      reason: 'NO_ELIGIBLE_RECIPES',
      days: safeDays,
      people: safePeople,
      budget: safeBudget,
      startDate: effectiveStartDate,
      unverifiedAllergenSkipped,
      schedule: []
    };
  }

  // Group candidates by slot; lunch & dinner share savory dishes so tight budgets still stay realistic & varied
  const sortedAll = [...normalizedPool].sort((a, b) => a.cost - b.cost);
  const breakfastPool = sortedAll.filter((r) => r.slotType === 'breakfast');
  const savoryPool = sortedAll.filter((r) => r.slotType === 'lunch' || r.slotType === 'dinner');
  const bySlot = {
    breakfast: breakfastPool.length > 0 ? breakfastPool : sortedAll,
    lunch: savoryPool.length > 0 ? savoryPool : sortedAll,
    dinner: savoryPool.length > 0 ? savoryPool : sortedAll
  };

  const minSlotCost = {
    breakfast: bySlot.breakfast[0].cost,
    lunch: bySlot.lunch[0].cost,
    dinner: bySlot.dinner[0].cost
  };

  const perDayMin = slotsPerDay.reduce((sum, s) => sum + (minSlotCost[s] ?? sortedAll[0].cost), 0);
  const minRequiredBudget = perDayMin * safeDays;

  if (safeBudget > 0 && minRequiredBudget > safeBudget) {
    return {
      feasible: false,
      reason: 'INSUFFICIENT_BUDGET',
      days: safeDays,
      people: safePeople,
      budget: safeBudget,
      minRequiredBudget,
      shortage: minRequiredBudget - safeBudget,
      startDate: effectiveStartDate,
      unverifiedAllergenSkipped,
      schedule: []
    };
  }

  // Reserve minimum needed for all remaining slots so total never exceeds safeBudget,
  // while picking dishes closest to the per-slot target budget with maximum variety.
  const totalSlotsCount = safeDays * slotsPerDay.length;
  let remainingBudget = safeBudget > 0 ? safeBudget : Infinity;
  let remainingReserve = minRequiredBudget;
  let remainingSlotsCount = totalSlotsCount;
  let actualTotalCost = 0;

  const schedule = [];
  const lastUsedBySlot = { breakfast: null, lunch: null, dinner: null };
  const usageCounts = new Map();

  for (let d = 0; d < safeDays; d++) {
    const daySlots = {};
    const usedToday = new Set();
    let dayTotalCost = 0;

    for (const slotKey of slotsPerDay) {
      const candidates = bySlot[slotKey] || sortedAll;
      const slotMin = minSlotCost[slotKey] ?? sortedAll[0].cost;
      remainingReserve -= slotMin;

      const maxAllowedForThisSlot =
        remainingBudget === Infinity ? Infinity : Math.max(slotMin, remainingBudget - remainingReserve);

      const affordable = candidates.filter((c) => c.cost <= maxAllowedForThisSlot);
      const poolToPick = affordable.length > 0 ? affordable : [candidates[0]];

      const targetPerSlot =
        remainingBudget === Infinity
          ? poolToPick[Math.floor(poolToPick.length / 2)].cost
          : remainingBudget / Math.max(1, remainingSlotsCount);

      // Rank candidates: avoid duplicates on same day & consecutive days, then match target budget closely
      const scored = poolToPick
        .map((c) => {
          const sameDayPenalty = usedToday.has(c.id) ? 1000000 : 0;
          const prevSlotPenalty = lastUsedBySlot[slotKey] === c.id ? 250000 : 0;
          const repeatPenalty = (usageCounts.get(c.id) || 0) * 60000;
          const slotMatchBonus = c.slotType === slotKey ? -4000 : 0;
          const budgetDistance = Math.abs(c.cost - targetPerSlot);
          return {
            c,
            score: sameDayPenalty + prevSlotPenalty + repeatPenalty + slotMatchBonus + budgetDistance
          };
        })
        .sort((a, b) => a.score - b.score);

      const chosen = scored[0].c;
      lastUsedBySlot[slotKey] = chosen.id;
      usedToday.add(chosen.id);
      usageCounts.set(chosen.id, (usageCounts.get(chosen.id) || 0) + 1);
      remainingSlotsCount -= 1;

      if (remainingBudget !== Infinity) {
        remainingBudget -= chosen.cost;
      }
      dayTotalCost += chosen.cost;
      actualTotalCost += chosen.cost;

      daySlots[slotKey] = {
        recipeId: chosen.id,
        name: chosen.name,
        cost: chosen.cost,
        perPersonCost: chosen.perPersonCost,
        calories: chosen.calories,
        image: chosen.image,
        ingredients: chosen.ingredients,
        source: chosen.source,
        costEstimated: chosen.costEstimated
      };
    }

    schedule.push({
      day: d + 1,
      date: dateList[d],
      slots: daySlots,
      dayTotalCost
    });
  }

  const dailyCost = Math.round(actualTotalCost / safeDays / safePeople);
  const resolvedPeriodLabel =
    periodLabel ||
    (safeDays === 30 ? 'tháng' : safeDays === 7 ? 'tuần' : safeDays === 1 ? 'ngày' : `${safeDays} ngày`);
  const budgetBadge = `~${actualTotalCost.toLocaleString('vi-VN')}đ / ${resolvedPeriodLabel}`;
  const budgetSummary =
    safeBudget > 0
      ? `Ngân sách dự kiến: ${safeBudget.toLocaleString('vi-VN')}đ / ${resolvedPeriodLabel} • Chi phí thực tế: ${actualTotalCost.toLocaleString('vi-VN')}đ`
      : `Chi phí ước tính: ${actualTotalCost.toLocaleString('vi-VN')}đ / ${resolvedPeriodLabel}`;

  return {
    feasible: true,
    title: `Thực đơn ${safeDays} ngày đề xuất`,
    periodLabel: resolvedPeriodLabel,
    budgetBadge,
    budgetSummary,
    days: safeDays,
    people: safePeople,
    budget: safeBudget,
    actualTotalCost,
    minRequiredBudget,
    dailyCost,
    dailyBudget: dailyCost,
    startDate: effectiveStartDate,
    endDate: dateList[dateList.length - 1],
    isVegetarian,
    isHomeCooking,
    unverifiedAllergenSkipped,
    totalSlotsCount,
    schedule
  };
}

/**
 * Tool 5: read_user_calendar
 * Checks database for existing meal plans on a specific date (e.g. 2026-10-05)
 */
export async function readUserCalendar({ date, userId }) {
  try {
    const where = { date };
    where.userId = userId || null;

    const plans = await prisma.mealPlan.findMany({
      where,
      orderBy: { createdAt: 'asc' }
    });

    const slots = {
      breakfast: plans.find(p => p.slot === 'breakfast') || null,
      lunch: plans.find(p => p.slot === 'lunch') || null,
      dinner: plans.find(p => p.slot === 'dinner') || null,
      snack: plans.find(p => p.slot === 'snack') || null,
    };

    return {
      date,
      hasExisting: plans.length > 0,
      existingCount: plans.length,
      existingSlots: slots,
      plans
    };
  } catch (err) {
    console.error('[Tool: readUserCalendar Error]:', err.message);
    return { date, hasExisting: false, existingCount: 0, existingSlots: {}, plans: [] };
  }
}

/**
 * Tool 6: write_user_calendar
 * Writes / replaces meal plan slots directly in database (prisma.mealPlan)
 */
export async function writeUserCalendar({ date, userId, slots = [] }) {
  try {
    const applied = [];
    for (const item of slots) {
      const res = await MealPlanService.savePlanSlot({
        userId: userId || null,
        date,
        slot: item.slot,
        meal: item.meal,
        image: item.image || null,
        calories: Number(item.calories) || 0,
        cost: Number(item.cost) || 0,
        ingredients: Array.isArray(item.ingredients) ? item.ingredients : []
      });
      applied.push(res);
    }

    return {
      success: true,
      date,
      appliedCount: applied.length,
      applied
    };
  } catch (err) {
    console.error('[Tool: writeUserCalendar Error]:', err.message);
    throw err;
  }
}

export async function updateUserMemoryTool({ userId = null, sessionId = null, message = '', facts = null, existingProfile = {}, useLLM = true }) {
  const effectiveId = userId || sessionId || 'anonymous';
  if (Array.isArray(facts) && facts.length > 0) {
    const saved = await upsertUserMemories({ effectiveId, userId, facts });
    return { updatedFacts: saved, source: 'EXPLICIT_FACTS' };
  }
  const result = await runMemoryDetectionSkill({
    userId,
    sessionId: effectiveId,
    message,
    existingProfile,
    useLLM
  });
  return { ...result, source: 'AI_MEMORY_SKILL' };
}

/**
 * Tool Registry Metadata (with JSON Schema for OpenAI/Groq Tool Calling)
 */
export const CHAT_TOOLS = [
  {
    name: 'estimate_min_cost',
    description: 'Tính toán chi phí tối thiểu theo ngày, người và phân bổ dinh dưỡng từ dữ liệu thực tế',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Số ngày cần lập kế hoạch (1-14)' },
        people: { type: 'integer', description: 'Số người ăn' },
        budget: { type: 'number', description: 'Tổng ngân sách VND (tùy chọn)' },
        isVegetarian: { type: 'boolean', description: 'Có ăn chay hay không' }
      }
    },
    execute: estimateMinCost
  },
  {
    name: 'search_marketplace_products',
    description: 'Tìm kiếm sản phẩm, món ăn đang mở bán trên sàn FoodSaver (lọc theo từ khóa, danh mục, giá, chay, vị trí hiện tại; tự mở rộng bán kính nếu gần không có hàng và kèm chỉ số tương tác quán)',
    parameters: {
      type: 'object',
      properties: {
        area: { type: 'string', description: 'Tên khu vực/quận muốn tìm (bỏ trống sẽ tự dùng vị trí GPS/Map hoặc khu vực đã lưu)' },
        maxPrice: { type: 'number', description: 'Giá tối đa (VND)' },
        keyword: { type: 'string', description: 'Từ khóa món ăn, nguyên liệu hoặc tên quán' },
        category: { type: 'string', description: 'Danh mục (BAKERY, COOKED_MEAL, DRINKS, FRUITS, GROCERIES)' },
        isVegetarian: { type: 'boolean', description: 'Chỉ lọc món chay' },
        radiusKm: { type: 'number', description: 'Bán kính tìm kiếm (km), mặc định 5' },
        limit: { type: 'integer', description: 'Số lượng kết quả tối đa (mặc định 5)' }
      }
    },
    execute: searchMarketplaceProducts
  },
  {
    name: 'get_featured_stores',
    description: 'Tìm các cửa hàng đối tác nổi bật trên sàn (tương tác cao, đánh giá tốt, nhiều người theo dõi) kèm danh sách món đang mở bán của quán',
    parameters: {
      type: 'object',
      properties: {
        area: { type: 'string', description: 'Khu vực ưu tiên (bỏ trống sẽ dùng vị trí hiện tại)' },
        limit: { type: 'integer', description: 'Số lượng quán tối đa (mặc định 4)' }
      }
    },
    execute: getFeaturedStores
  },
  {
    name: 'get_product_detail',
    description: 'Xem chi tiết 1 sản phẩm trên sàn (thành phần dị nguyên, hạn sử dụng, số lượng tồn, địa chỉ nhận) trước khi khuyên đặt',
    parameters: {
      type: 'object',
      properties: {
        listingId: { type: 'string', description: 'ID của sản phẩm (listing)' }
      },
      required: ['listingId']
    },
    execute: getProductDetail
  },
  {
    name: 'search_rescue_deals',
    description: 'Tìm kiếm các suất ăn giải cứu cận date từ đối tác FoodSaver kèm thông tin tương tác quán (đánh giá, số đơn) và tự động thăm dò bán kính rộng hơn nếu gần không có món',
    parameters: {
      type: 'object',
      properties: {
        area: { type: 'string', description: 'Tên khu vực/quận muốn tìm (VD: Hải Châu, Sơn Trà, Quận 1). Bỏ trống sẽ dùng khu vực đã lưu của người dùng.' },
        maxPrice: { type: 'number', description: 'Giá tối đa (VND)' },
        keyword: { type: 'string', description: 'Từ khóa món ăn hoặc tên quán' },
        category: { type: 'string', description: 'Nhóm món ăn (VD: BAKERY, COOKED_MEAL, DRINKS, FRUITS)' },
        isVegetarian: { type: 'boolean', description: 'Chỉ lọc món chay' },
        radiusKm: { type: 'number', description: 'Bán kính tìm kiếm (km), mặc định 5' },
        limit: { type: 'integer', description: 'Số lượng kết quả tối đa (mặc định 5)' }
      }
    },
    execute: searchRescueDeals
  },
  {
    name: 'set_search_location',
    description: 'Đặt hoặc cập nhật vị trí/khu vực tìm kiếm cho người dùng khi họ nhắc tên quận/khu vực mới (VD: Hải Châu, Sơn Trà)',
    parameters: {
      type: 'object',
      properties: {
        area: { type: 'string', description: 'Tên quận/khu vực (VD: Hải Châu, Sơn Trà, Thanh Khê)' },
        saveAsPreferred: { type: 'boolean', description: 'Có lưu làm khu vực quen thuộc vào bộ nhớ cá nhân không (mặc định true)' }
      },
      required: ['area']
    },
    execute: setSearchLocationTool
  },
  {
    name: 'search_recipes',
    description: 'Tra cứu công thức nấu ăn món Việt, món chay và định lượng nguyên liệu',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Tên món ăn hoặc nguyên liệu' },
        isVegetarian: { type: 'boolean', description: 'Lọc món chay' },
        maxCost: { type: 'number', description: 'Chi phí tối đa cho một phần' },
        limit: { type: 'integer', description: 'Số lượng công thức tối đa' }
      }
    },
    execute: searchRecipes
  },
  {
    name: 'generate_meal_schedule',
    description: 'Sinh kế hoạch phân bổ món ăn từng ngày chuẩn Việt (chay hoặc mặn)',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Số ngày (1-14)' },
        people: { type: 'integer', description: 'Số người ăn' },
        budget: { type: 'number', description: 'Tổng ngân sách VND cho đúng số ngày đã truyền (VD: nếu bộ nhớ ghi 3.000.000đ/tháng mà bạn lên 1 ngày thì truyền ~100000, không truyền cả 3000000 cho 1 ngày)' },
        periodLabel: { type: 'string', description: 'Đơn vị hiển thị ngân sách tương ứng với kỳ đã chọn (VD: "ngày", "4 ngày", "tuần", "tháng")' },
        isVegetarian: { type: 'boolean', description: 'Thực đơn chay hay mặn' },
        startDate: { type: 'string', description: 'Ngày bắt đầu YYYY-MM-DD' }
      }
    },
    execute: generateMealSchedule
  },
  {
    name: 'read_user_calendar',
    description: 'Đọc dữ liệu lịch ăn của người dùng để kiểm tra món đã lên lịch',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'Ngày bắt đầu YYYY-MM-DD' },
        endDate: { type: 'string', description: 'Ngày kết thúc YYYY-MM-DD' }
      }
    },
    execute: readUserCalendar
  },
  {
    name: 'write_user_calendar',
    description: 'Lưu hoặc thay thế món ăn vào Lịch ăn tháng của người dùng (yêu cầu người dùng xác nhận)',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Ngày YYYY-MM-DD' },
        slot: { type: 'string', enum: ['breakfast', 'lunch', 'dinner', 'snack'] },
        meal: { type: 'string', description: 'Tên món ăn' }
      },
      required: ['date', 'slot', 'meal']
    },
    execute: writeUserCalendar
  },
  {
    name: 'update_user_memory',
    description: 'Nhận diện và lưu/cập nhật thông tin cá nhân (lịch ăn chay ngày rằm, mục tiêu, thu nhập, ngân sách, dị ứng, khẩu vị, thói quen...) vào bộ nhớ cá nhân của người dùng',
    parameters: {
      type: 'object',
      properties: {
        facts: {
          type: 'array',
          description: 'Danh sách các thông tin cá nhân cần lưu',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Khóa snake_case (VD: vegetarian_schedule, monthly_income, financial_goal)' },
              value: { type: 'string', description: 'Giá trị cần lưu' },
              label: { type: 'string', description: 'Nhãn tiếng Việt' }
            },
            required: ['key', 'value']
          }
        }
      },
      required: ['facts']
    },
    execute: updateUserMemoryTool
  }
];

export function getOpenAIToolDefinitions() {
  return CHAT_TOOLS.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters || { type: 'object', properties: {} }
    }
  }));
}

export async function executeChatToolByName(name, rawArgs = {}, runtimeCtx = {}) {
  const cleanName = String(name || '').replace(/^functions\//, '').trim();
  const tool = CHAT_TOOLS.find((t) => t.name === cleanName);
  if (!tool) {
    return { error: `Tool "${cleanName}" không tồn tại` };
  }

  let args = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      args = JSON.parse(rawArgs || '{}');
    } catch {
      return { error: 'Tham số JSON của tool không hợp lệ' };
    }
  }

  // Human-in-the-loop safety guard: free-form agent loop cannot mutate calendar without explicit confirmation
  if (cleanName === 'write_user_calendar' && !runtimeCtx.allowCalendarWrite) {
    return {
      status: 'CONFIRMATION_REQUIRED',
      message: 'Thay đổi Lịch ăn tháng cần người dùng bấm nút "Áp dụng" xác nhận trên thẻ đề xuất.'
    };
  }

  try {
    const mergedArgs = {
      ...(args || {}),
      userId: runtimeCtx.userId || null,
      sessionId: runtimeCtx.sessionId || null,
      existingProfile: runtimeCtx.existingProfile || {},
      resolvedLocation: runtimeCtx.resolvedLocation || null
    };
    return await tool.execute(mergedArgs);
  } catch (err) {
    return { error: err?.message || `Lỗi khi thực thi tool ${name}` };
  }
}
