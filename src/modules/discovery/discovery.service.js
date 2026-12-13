import ngeohash from 'ngeohash';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/database.js';
import { openPartnerSalesWhere } from '../../shared/utils/partnerSales.js';
import {
  resolveLocationContext,
  filterCandidatesWithDiagnostics,
  calculateUnroundedDistanceKm
} from './feasibilityFilter.js';
import { buildSearchSuggestions } from './searchMatcher.js';
import {
  scoreListingComponents,
  rankAndDiversify
} from './rankingEngine.js';
import { computeKeepPriceForecastBatch } from '../rescue-assistant/shiftForecast.js';

export const RANKING_VERSION = 'v1.0.0';

const DEFAULT_IMAGES = [
  'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=800'
];

export const DiscoveryService = {
  /**
   * Unified candidate filtering & personalized ranking for Home, Search, Map, and Chat.
   */
  async getFeed(params = {}, user = null) {
    const startMs = Date.now();
    const now = params.now ? new Date(params.now) : new Date();
    const sortBy = params.sortBy || 'FOR_YOU';
    const variant = params.variant || (sortBy === 'FOR_YOU' ? 'C_FULL' : sortBy);
    const surface = (params.surface || 'SEARCH').toUpperCase();
    const page = Math.max(1, parseInt(params.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(params.limit, 10) || 12));
    const requestedQty = Math.max(1, parseInt(params.quantity, 10) || 1);
    const sessionKey = params.sessionKey || `anon_${randomUUID()}`;
    const requestId = params.requestId || `req_${randomUUID()}`;

    // Load saved user preferences when logged in
    let savedPrefs = null;
    if (user?.id) {
      savedPrefs = await prisma.userPreference.findUnique({ where: { userId: user.id } });
    }

    const locationCtx = resolveLocationContext({
      lat: params.lat,
      lng: params.lng,
      areaKey: params.areaKey
    });

    const radiusKm =
      params.radiusKm !== undefined && params.radiusKm !== null && params.radiusKm !== ''
        ? Number(params.radiusKm)
        : savedPrefs?.defaultRadiusKm || 5;

    // Session/search overrides saved soft preferences (Spec 1.1)
    const preferredCategories =
      Array.isArray(params.preferredCategories) && params.preferredCategories.length > 0
        ? params.preferredCategories
        : typeof params.preferredCategories === 'string' && params.preferredCategories.trim()
        ? params.preferredCategories.split(',').map((s) => s.trim()).filter(Boolean)
        : Array.isArray(savedPrefs?.preferredCategories)
        ? savedPrefs.preferredCategories
        : [];

    const strictVegetarian =
      params.strictVegetarian !== undefined
        ? Boolean(params.strictVegetarian === true || params.strictVegetarian === 'true')
        : Boolean(savedPrefs?.strictVegetarian);

    const preferVegetarian =
      params.preferVegetarian !== undefined
        ? Boolean(params.preferVegetarian === true || params.preferVegetarian === 'true')
        : Boolean(savedPrefs?.preferVegetarian);

    const excludeAllergens =
      Array.isArray(params.excludeAllergens) && params.excludeAllergens.length > 0
        ? params.excludeAllergens
        : typeof params.excludeAllergens === 'string' && params.excludeAllergens.trim()
        ? params.excludeAllergens.split(',').map((s) => s.trim()).filter(Boolean)
        : Array.isArray(savedPrefs?.allergens)
        ? savedPrefs.allergens
        : [];

    // Pre-query DB: use broad status + expiry + optional geohash cell ring, NEVER paginate before exact distance/time filtering!
    const dbWhere = {
      status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
      expiryAt: { gt: now },
      hiddenByAdmin: false,
      safetySuspended: false,
      partner: openPartnerSalesWhere(),
      AND: [
        {
          OR: [
            { branchId: null },
            { branch: { isOpen: true, isActive: true } }
          ]
        }
      ]
    };

    const hasSearchQuery = Boolean(params.search && String(params.search).trim());
    if (locationCtx.hasOrigin && radiusKm <= 20 && !hasSearchQuery) {
      const precision = radiusKm <= 1 ? 6 : radiusKm <= 5 ? 5 : 4;
      const centerHash = ngeohash.encode(locationCtx.lat, locationCtx.lng, precision);
      const cells = [centerHash, ...ngeohash.neighbors(centerHash)];
      dbWhere.AND.push({
        OR: cells.map((prefix) => ({ geohash: { startsWith: prefix } }))
      });
    }

    const rawCandidates = await prisma.listing.findMany({
      where: dbWhere,
      include: {
        branch: {
          select: {
            id: true,
            branchName: true,
            phone: true,
            address: true,
            foodSafetyCertUrl: true,
            isOpen: true,
            isActive: true
          }
        },
        partner: {
          select: {
            id: true,
            businessName: true,
            address: true,
            foodSafetyCertUrl: true,
            phone: true,
            lat: true,
            lng: true,
            isOpen: true,
            isSuspended: true,
            suspendedScope: true,
            verificationStatus: true,
            timezone: true
          }
        }
      }
    });

    const filterPayload = {
      now,
      quantity: requestedQty,
      category: params.category,
      urgentOnly: Boolean(params.urgentOnly === true || params.urgentOnly === 'true'),
      search: params.search,
      originLat: locationCtx.lat,
      originLng: locationCtx.lng,
      radiusKm: locationCtx.hasOrigin ? radiusKm : null,
      maxTotalPrice: params.maxTotalPrice != null ? Number(params.maxTotalPrice) : undefined,
      ltTotalPrice: params.ltTotalPrice != null ? Number(params.ltTotalPrice) : undefined,
      maxUnitPrice: params.maxUnitPrice != null ? Number(params.maxUnitPrice) : undefined,
      strictVegetarian,
      excludeAllergens,
      travelMode: params.travelMode || savedPrefs?.travelMode || 'DRIVING',
      etaMinutes: params.etaMinutes != null ? Number(params.etaMinutes) : undefined,
      routeEtaMinutes: params.routeEtaMinutes != null ? Number(params.routeEtaMinutes) : undefined,
      pickupAfter: params.pickupAfter,
      pickupBefore: params.pickupBefore,
      strictDeadline: Boolean(params.strictDeadline === true || params.strictDeadline === 'true'),
      requireExactEtaForHardDeadline: Boolean(params.requireExactEtaForHardDeadline),
      excludeListingIds: params.excludeListingIds
    };

    const { eligible, reasonSummary, relaxationSuggestions } = filterCandidatesWithDiagnostics(
      rawCandidates,
      filterPayload
    );

    // Build Buyer & Market Context for scoring
    const [buyerContext, marketContext, sales7dMap] = await Promise.all([
      buildBuyerContext({
        userId: user?.id || null,
        now,
        radiusKm,
        quantity: requestedQty,
        preferredCategories,
        preferVegetarian,
        isEstimatedLocation: locationCtx.isEstimatedLocation,
        locationLabel: locationCtx.locationLabel
      }),
      buildMarketContext(
        eligible.map((e) => e.listing),
        now
      ),
      sortBy === 'BEST_SELLER' ? get7dListingSalesMap(now) : Promise.resolve({})
    ]);

    let orderedItems = [];

    if (sortBy === 'FOR_YOU' || ['A_EXPIRY', 'B_TIME_DIST', 'C_FULL', 'C_NO_F', 'C_NO_U', 'C_NO_V'].includes(variant)) {
      const scored = eligible.map((cand) =>
        scoreListingComponents(cand, buyerContext, marketContext, variant)
      );
      const applyCommercialRules = !['A_EXPIRY', 'B_TIME_DIST'].includes(variant);
      orderedItems = rankAndDiversify(scored, { variant, now, applyCommercialRules });
      if (hasSearchQuery) {
        orderedItems.sort((a, b) => {
          const sa = a.evalResult?.searchScore || 0;
          const sb = b.evalResult?.searchScore || 0;
          if (sb !== sa) return sb - sa;
          return (b.score || 0) - (a.score || 0);
        });
      }
    } else {
      // Explicit deterministic sort modes (NO commercial promotion applied!)
      orderedItems = eligible.map((cand) => ({
        ...scoreListingComponents(cand, buyerContext, marketContext, 'C_FULL'),
        isPromoted: false
      }));

      if (sortBy === 'PRICE_ASC') {
        orderedItems.sort((a, b) => {
          const diff = Number(a.listing.discountPrice) - Number(b.listing.discountPrice);
          return diff !== 0 ? diff : a.listing.id.localeCompare(b.listing.id);
        });
      } else if (sortBy === 'PRICE_DESC') {
        orderedItems.sort((a, b) => {
          const diff = Number(b.listing.discountPrice) - Number(a.listing.discountPrice);
          return diff !== 0 ? diff : a.listing.id.localeCompare(b.listing.id);
        });
      } else if (sortBy === 'NEAREST') {
        orderedItems.sort((a, b) => {
          const dA = a.evalResult.rawDistanceKm ?? Number.POSITIVE_INFINITY;
          const dB = b.evalResult.rawDistanceKm ?? Number.POSITIVE_INFINITY;
          const diff = dA - dB;
          return diff !== 0 ? diff : a.listing.id.localeCompare(b.listing.id);
        });
      } else if (sortBy === 'EXPIRY') {
        orderedItems.sort((a, b) => {
          const diff = new Date(a.listing.expiryAt).getTime() - new Date(b.listing.expiryAt).getTime();
          return diff !== 0 ? diff : a.listing.id.localeCompare(b.listing.id);
        });
      } else if (sortBy === 'URGENCY') {
        orderedItems.sort((a, b) => {
          const diff = Number(b.listing.urgencyScore || 0) - Number(a.listing.urgencyScore || 0);
          return diff !== 0 ? diff : new Date(a.listing.expiryAt).getTime() - new Date(b.listing.expiryAt).getTime();
        });
      } else if (sortBy === 'NEWEST') {
        orderedItems.sort((a, b) => new Date(b.listing.createdAt).getTime() - new Date(a.listing.createdAt).getTime());
      } else if (sortBy === 'BEST_SELLER') {
        orderedItems.sort((a, b) => {
          const soldA = sales7dMap[a.listing.id] || 0;
          const soldB = sales7dMap[b.listing.id] || 0;
          if (soldA > 0 && soldB === 0) return -1;
          if (soldB > 0 && soldA === 0) return 1;
          const diff = soldB - soldA;
          return diff !== 0 ? diff : a.listing.id.localeCompare(b.listing.id);
        });
      }
    }

    const total = orderedItems.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const skip = (page - 1) * limit;
    const paged = orderedItems.slice(skip, skip + limit);
    const latencyMs = Date.now() - startMs;

    // Persist DiscoveryRequest asynchronously unless skipped (e.g. benchmark simulations)
    if (!params.skipLog) {
      prisma.discoveryRequest
        .create({
          data: {
            requestId,
            sessionKey,
            userId: user?.id || null,
            surface: ['HOME', 'SEARCH', 'MAP', 'CHAT', 'DIRECT'].includes(surface) ? surface : 'SEARCH',
            variant: String(variant),
            rankingVersion: RANKING_VERSION,
            sortBy,
            areaKey: locationCtx.areaKey || null,
            lat: locationCtx.lat,
            lng: locationCtx.lng,
            radiusKm: locationCtx.hasOrigin ? radiusKm : null,
            quantityRequested: requestedQty,
            filtersJson: {
              category: params.category || 'ALL',
              strictVegetarian,
              preferVegetarian,
              excludeAllergens,
              maxTotalPrice: filterPayload.maxTotalPrice ?? null,
              ltTotalPrice: filterPayload.ltTotalPrice ?? null
            },
            resultCount: total,
            latencyMs
          }
        })
        .catch((err) => console.warn('[DiscoveryRequest Log Warn]:', err.message));
    }

    const items = paged.map((entry, idx) => {
      const l = entry.listing;
      const sold7d = sales7dMap[l.id] ?? null;
      const extraChips = [...entry.reasonChips];
      if (sortBy === 'BEST_SELLER' && sold7d === 0) {
        extraChips.unshift({ code: 'NO_SALES_DATA', text: 'Chưa có dữ liệu bán 7 ngày' });
      }
      return {
        id: l.id,
        partnerId: l.partnerId,
        branchId: l.branchId || null,
        branchName: l.branch?.branchName || null,
        partnerName: l.branch?.branchName ? `${l.partner.businessName} (${l.branch.branchName})` : l.partner.businessName,
        partnerAddress: l.pickupAddress || l.branch?.address || l.partner.address,
        partnerPhone: l.branch?.phone || l.partner.phone,
        foodSafetyCertUrl: l.branch?.foodSafetyCertUrl || l.partner.foodSafetyCertUrl,
        title: l.title,
        description: l.description || '',
        category: l.category,
        originalPrice: Number(l.originalPrice),
        discountPrice: Number(l.discountPrice),
        totalPayable: entry.evalResult.totalPayable,
        quantity: l.quantity,
        unit: l.unit,
        expiryAt: l.expiryAt.toISOString(),
        pickupStartTime: entry.evalResult.pickupCheck.window.pickupStartStr,
        pickupEndTime: entry.evalResult.pickupCheck.window.pickupEndStr,
        pickupWindowStartAt: entry.evalResult.pickupCheck.window.startAt.toISOString(),
        pickupWindowEndAt: entry.evalResult.pickupCheck.window.endAt.toISOString(),
        handoverCompleteAt: entry.evalResult.pickupCheck.handoverCompleteAt?.toISOString() || null,
        etaMinutes: entry.evalResult.pickupCheck.etaMinutes,
        isEstimatedEta: entry.evalResult.pickupCheck.isEstimatedEta,
        travelTimeStatus: entry.evalResult.pickupCheck.travelTimeStatus,
        pickupAddress: l.pickupAddress,
        lat: Number(l.lat),
        lng: Number(l.lng),
        distanceKm: entry.evalResult.displayDistanceKm,
        rawDistanceKm: entry.evalResult.rawDistanceKm !== null ? Number(entry.evalResult.rawDistanceKm.toFixed(4)) : undefined,
        isEstimatedLocation: locationCtx.isEstimatedLocation,
        locationNote: locationCtx.isEstimatedLocation ? locationCtx.locationLabel : undefined,
        imageUrls: Array.isArray(l.imageUrls) && l.imageUrls.length > 0 ? l.imageUrls : DEFAULT_IMAGES,
        safetyNotes: l.safetyNotes || '',
        isVegetarianVerified: Boolean(l.isVegetarianVerified),
        allergenInfo: l.allergenInfo || { verified: false, freeFrom: [], contains: [] },
        status: l.status,
        urgencyScore: l.urgencyScore,
        wasteRisk: l.wasteRisk,
        isPromoted: entry.isPromoted,
        promotionLabel: entry.isPromoted ? 'Ưu tiên giải cứu' : null,
        rank: skip + idx + 1,
        score: Number(entry.score.toFixed(5)),
        components: entry.components,
        reasons: extraChips.slice(0, 2),
        sold7d,
        createdAt: l.createdAt.toISOString()
      };
    });

    return {
      items,
      requestId,
      sessionKey,
      rankingVersion: RANKING_VERSION,
      variant,
      sortBy,
      locationMeta: locationCtx,
      reasonSummary,
      relaxationSuggestions,
      latencyMs,
      ...(params.skipLog && params.includeBenchmarkCandidates ? {
        benchmarkCandidates: eligible.map(({ listing, evalResult }) => ({
          id: listing.id,
          category: listing.category,
          originalPrice: listing.originalPrice,
          discountPrice: listing.discountPrice,
          rawDistanceKm: evalResult.rawDistanceKm
        }))
      } : {}),
      meta: {
        total,
        page,
        limit,
        totalPages
      }
    };
  },

  /**
   * Live autocomplete search suggestions (keywords, categories, and near-match listings).
   */
  async getSuggestions(params = {}) {
    const now = new Date();
    const rawQuery = String(params.q || params.search || '').trim();
    const limitListings = Math.min(12, Math.max(1, parseInt(params.limit, 10) || 6));
    const locationCtx = resolveLocationContext({
      lat: params.lat,
      lng: params.lng,
      areaKey: params.areaKey
    });

    const rawCandidates = await prisma.listing.findMany({
      where: {
        status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
        expiryAt: { gt: now },
        quantity: { gt: 0 },
        hiddenByAdmin: false,
        safetySuspended: false,
        partner: openPartnerSalesWhere(),
        AND: [
          {
            OR: [
              { branchId: null },
              { branch: { isOpen: true, isActive: true } }
            ]
          }
        ]
      },
      include: {
        branch: {
          select: {
            id: true,
            branchName: true,
            address: true,
            isOpen: true,
            isActive: true
          }
        },
        partner: {
          select: {
            id: true,
            businessName: true,
            address: true
          }
        }
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 250
    });

    const mapped = rawCandidates.map((l) => {
      const dist =
        locationCtx.hasOrigin && l.lat != null && l.lng != null
          ? Number(
              calculateUnroundedDistanceKm(
                locationCtx.lat,
                locationCtx.lng,
                Number(l.lat),
                Number(l.lng)
              ).toFixed(1)
            )
          : undefined;
      const imgs = Array.isArray(l.imageUrls) && l.imageUrls.length > 0 ? l.imageUrls : DEFAULT_IMAGES;
      return {
        id: l.id,
        title: l.title,
        description: l.description,
        category: l.category,
        originalPrice: Number(l.originalPrice),
        discountPrice: Number(l.discountPrice),
        quantity: l.quantity,
        unit: l.unit,
        expiryAt: l.expiryAt,
        pickupAddress: l.pickupAddress,
        imageUrl: imgs[0],
        partnerId: l.partnerId,
        partnerName: l.branch?.branchName
          ? `${l.partner?.businessName} (${l.branch.branchName})`
          : l.partner?.businessName || 'Cửa hàng đối tác',
        branchName: l.branch?.branchName || null,
        partner: l.partner,
        branch: l.branch,
        distanceKm: dist
      };
    });

    const suggestions = buildSearchSuggestions(mapped, rawQuery, {
      limitListings,
      limitKeywords: 6
    });

    // Strip internal partner/branch objects from returned listing previews
    suggestions.listings = suggestions.listings.map(({ partner: _p, branch: _b, description: _d, ...rest }) => rest);

    return suggestions;
  },

  /**
   * Record impression / click / fast_click / detail_view / checkout_start events.
   * Deduplicates IMPRESSION per (requestId, listingId, 'IMPRESSION').
   */
  async recordEvents({ requestId, sessionKey, userId = null, surface = 'SEARCH', variant = 'C_FULL', events = [] }) {
    if (!requestId || !sessionKey || !Array.isArray(events) || events.length === 0) {
      return { recordedCount: 0, skippedCount: 0 };
    }

    const allowedTypes = new Set(['IMPRESSION', 'CLICK', 'FAST_CLICK', 'DETAIL_VIEW', 'CHECKOUT_START']);
    const allowedSurfaces = new Set(['HOME', 'SEARCH', 'MAP', 'CHAT', 'DIRECT']);
    const safeSurface = allowedSurfaces.has(String(surface).toUpperCase())
      ? String(surface).toUpperCase()
      : 'SEARCH';

    let recordedCount = 0;
    let skippedCount = 0;

    for (const evt of events.slice(0, 50)) {
      if (!evt?.listingId || !allowedTypes.has(evt.eventType)) {
        skippedCount++;
        continue;
      }

      if (evt.eventType === 'IMPRESSION') {
        const existingImpr = await prisma.discoveryEvent.findFirst({
          where: {
            requestId,
            listingId: evt.listingId,
            eventType: 'IMPRESSION'
          }
        });
        if (existingImpr) {
          skippedCount++;
          continue;
        }
      }

      await prisma.discoveryEvent.create({
        data: {
          requestId,
          sessionKey,
          userId: userId || null,
          listingId: evt.listingId,
          rank: Math.max(1, Number(evt.rank || 1)),
          variant: String(evt.variant || variant || 'C_FULL'),
          rankingVersion: String(evt.rankingVersion || RANKING_VERSION),
          surface: safeSurface,
          eventType: evt.eventType,
          reasonCodes: evt.reasonCodes || null,
          isPromoted: Boolean(evt.isPromoted),
          visibleMs: evt.visibleMs ? Number(evt.visibleMs) : null,
          eventAt: evt.eventAt ? new Date(evt.eventAt) : new Date()
        }
      });
      recordedCount++;
    }

    return { recordedCount, skippedCount };
  },

  /**
   * Spec Section 5 & 5.1: Attribute an order to the most recent valid click of the same user/session
   * and same listing within 24 hours. Max 1 attribution per order; direct checkouts go to DIRECT.
   */
  async attributeOrder(tx, { orderId, userId, listingId, sessionKey = null, sourceRequestId = null, sourceSurface = null }) {
    const existing = await tx.orderAttribution.findUnique({ where: { orderId } });
    if (existing) return existing;

    // If explicitly marked DIRECT (user opened checkout directly in new journey without referral)
    if (sourceSurface === 'DIRECT' && !sourceRequestId) {
      return tx.orderAttribution.create({
        data: {
          orderId,
          userId,
          sessionKey,
          listingId,
          surface: 'DIRECT',
          isDirect: true
        }
      });
    }

    const cutoff24h = new Date(Date.now() - 24 * 3600000);
    // Strict account isolation: only match clicks belonging to this userId (or matching sessionKey when userId matches/null)
    const clickWhere = {
      listingId,
      eventType: { in: ['CLICK', 'FAST_CLICK'] },
      eventAt: { gte: cutoff24h },
      ...(sourceRequestId ? { requestId: sourceRequestId } : {}),
      OR: [
        { userId },
        ...(sessionKey ? [{ sessionKey, userId: null }] : [])
      ]
    };

    const latestClick = await tx.discoveryEvent.findFirst({
      where: clickWhere,
      orderBy: { eventAt: 'desc' }
    });

    if (!latestClick) {
      return tx.orderAttribution.create({
        data: {
          orderId,
          userId,
          sessionKey,
          listingId,
          surface: 'DIRECT',
          isDirect: true
        }
      });
    }

    return tx.orderAttribution.create({
      data: {
        orderId,
        userId,
        sessionKey: latestClick.sessionKey,
        listingId,
        requestId: latestClick.requestId,
        clickEventId: latestClick.id,
        surface: latestClick.surface,
        variant: latestClick.variant,
        rankingVersion: latestClick.rankingVersion,
        isPromoted: latestClick.isPromoted,
        isDirect: false
      }
    });
  },

  /**
   * User Preferences CRUD (Spec 1.1)
   */
  async getPreferences(userId) {
    const pref = await prisma.userPreference.findUnique({ where: { userId } });
    return (
      pref || {
        userId,
        preferredCategories: [],
        preferVegetarian: false,
        strictVegetarian: false,
        allergens: [],
        defaultRadiusKm: 3,
        maxBudgetVnd: null,
        travelMode: 'DRIVING'
      }
    );
  },

  async updatePreferences(userId, data) {
    const payload = {
      preferredCategories: Array.isArray(data.preferredCategories) ? data.preferredCategories : [],
      preferVegetarian: Boolean(data.preferVegetarian),
      strictVegetarian: Boolean(data.strictVegetarian),
      allergens: Array.isArray(data.allergens) ? data.allergens : [],
      defaultRadiusKm: Number(data.defaultRadiusKm || 3),
      maxBudgetVnd: data.maxBudgetVnd != null ? Number(data.maxBudgetVnd) : null,
      travelMode: data.travelMode || 'DRIVING'
    };

    return prisma.userPreference.upsert({
      where: { userId },
      update: payload,
      create: { userId, ...payload }
    });
  },

  async resetPreferences(userId) {
    await prisma.userPreference.deleteMany({ where: { userId } });
    return this.getPreferences(userId);
  }
};

async function buildBuyerContext({
  userId,
  now,
  radiusKm,
  quantity,
  preferredCategories,
  preferVegetarian,
  isEstimatedLocation,
  locationLabel
}) {
  const ctx = {
    now,
    radiusKm,
    quantity,
    preferredCategories,
    preferVegetarian,
    isEstimatedLocation,
    locationLabel,
    followedPartnerIds: new Set(),
    recentPartnerIds: new Set(),
    categoryAffinityMap: {},
    recentUnitPrices: [],
    totalCompletedOrders90d: 0
  };

  if (!userId) return ctx;

  const cutoff30d = new Date(now.getTime() - 30 * 86400000);
  const cutoff90d = new Date(now.getTime() - 90 * 86400000);

  const [follows, favorites, orders90d] = await Promise.all([
    prisma.partnerFollow.findMany({ where: { userId }, select: { partnerId: true } }),
    prisma.favorite.findMany({
      where: { userId },
      select: { listing: { select: { category: true } } }
    }),
    prisma.order.findMany({
      where: {
        customerId: userId,
        status: 'COMPLETED',
        createdAt: { gte: cutoff90d }
      },
      orderBy: { createdAt: 'desc' },
      select: {
        unitPrice: true,
        createdAt: true,
        listing: { select: { category: true, partnerId: true } }
      }
    })
  ]);

  follows.forEach((f) => ctx.followedPartnerIds.add(f.partnerId));
  ctx.totalCompletedOrders90d = orders90d.length;
  ctx.recentUnitPrices = orders90d.slice(0, 10).map((o) => Number(o.unitPrice));

  for (const fav of favorites) {
    const cat = fav.listing?.category;
    if (cat) {
      ctx.categoryAffinityMap[cat] = (ctx.categoryAffinityMap[cat] || 0) + 1;
    }
  }

  for (const ord of orders90d) {
    if (ord.createdAt >= cutoff30d) {
      if (ord.listing?.partnerId) {
        ctx.recentPartnerIds.add(ord.listing.partnerId);
      }
      if (ord.listing?.category) {
        ctx.categoryAffinityMap[ord.listing.category] =
          (ctx.categoryAffinityMap[ord.listing.category] || 0) + 2;
      }
    }
  }

  return ctx;
}

async function buildMarketContext(listings, now) {
  const cutoff30d = new Date(now.getTime() - 30 * 86400000);
  const [feeRule, leftoverForecastByListingId, recentResolvedOrders] = await Promise.all([
    prisma.feeRule.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' } }),
    computeKeepPriceForecastBatch(listings, now),
    prisma.order.findMany({
      where: {
        createdAt: { gte: cutoff30d },
        status: { in: ['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED'] }
      },
      select: {
        status: true,
        listing: { select: { partnerId: true, category: true } }
      }
    })
  ]);

  const completionStatsByPartner = {};
  const completionStatsByCategory = {};

  for (const ord of recentResolvedOrders) {
    const pid = ord.listing?.partnerId;
    const cat = ord.listing?.category;
    const isComp = ord.status === 'COMPLETED' ? 1 : 0;
    if (pid) {
      if (!completionStatsByPartner[pid]) completionStatsByPartner[pid] = { completed: 0, resolved: 0 };
      completionStatsByPartner[pid].resolved += 1;
      completionStatsByPartner[pid].completed += isComp;
    }
    if (cat) {
      if (!completionStatsByCategory[cat]) completionStatsByCategory[cat] = { completed: 0, resolved: 0 };
      completionStatsByCategory[cat].resolved += 1;
      completionStatsByCategory[cat].completed += isComp;
    }
  }

  return {
    feePercent: feeRule ? Number(feeRule.percentage) : 10,
    leftoverForecastByListingId,
    completionStatsByPartner,
    completionStatsByCategory
  };
}

async function get7dListingSalesMap(now) {
  const cutoff7d = new Date(now.getTime() - 7 * 86400000);
  const grouped = await prisma.order.groupBy({
    by: ['listingId'],
    where: {
      status: 'COMPLETED',
      createdAt: { gte: cutoff7d }
    },
    _sum: { quantity: true }
  });
  const map = {};
  for (const row of grouped) {
    map[row.listingId] = Number(row._sum?.quantity || 0);
  }
  return map;
}
