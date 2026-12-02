import { prisma } from '../../config/database.js';
import { DiscoveryService } from '../discovery/discovery.service.js';
import { AREA_CENTERS } from '../discovery/feasibilityFilter.js';
import { openPartnerSalesWhere } from '../../shared/utils/partnerSales.js';

export function computeIndependentRelevanceGain(item, scenario) {
  let rel = 0;
  const preferredCats = Array.isArray(scenario.preferredCategories) ? scenario.preferredCategories : [];
  if (preferredCats.length === 0 || preferredCats.includes(item.category)) {
    rel += 1.5;
  }
  if (item.rawDistanceKm != null && item.rawDistanceKm <= 2.5) {
    rel += 0.75;
  } else if (item.distanceKm != null && item.distanceKm <= 2.5) {
    rel += 0.75;
  }
  // Independent urgency / value label (not using algorithm's F/T/U/V component scores)
  const orig = Number(item.originalPrice || 0);
  const disc = Number(item.discountPrice || 0);
  const discountRatio = orig > 0 ? (orig - disc) / orig : 0;
  if (discountRatio >= 0.4) {
    rel += 0.75;
  }
  return Math.min(3, rel);
}

export const AdminAnalyticsService = {
  /**
   * Discovery funnel, 1,000-impression efficiency, ledger-reconciled fees,
   * consistent areaKey / surface / variant filtering across BOTH numerator and denominator.
   */
  async getDiscoveryMetrics({ days = 30, surface, variant, areaKey } = {}) {
    const windowDays = Math.max(1, Number(days || 30));
    const since = new Date(Date.now() - windowDays * 86400000);

    const requestWhere = { createdAt: { gte: since } };
    if (surface && surface !== 'ALL') requestWhere.surface = surface;
    if (variant && variant !== 'ALL') requestWhere.variant = variant;
    if (areaKey && areaKey !== 'ALL') {
      if (areaKey === 'UNKNOWN') requestWhere.areaKey = null;
      else requestWhere.areaKey = areaKey;
    }

    const [requests, events, attributions, platformRevAccount, activeListings] = await Promise.all([
      prisma.discoveryRequest.findMany({
        where: requestWhere,
        select: { requestId: true, variant: true, surface: true, areaKey: true, latencyMs: true }
      }),
      prisma.discoveryEvent.findMany({
        where: {
          eventAt: { gte: since },
          ...(surface && surface !== 'ALL' ? { surface } : {}),
          ...(variant && variant !== 'ALL' ? { variant } : {})
        },
        include: {
          listing: { select: { partnerId: true } },
          request: { select: { areaKey: true } }
        }
      }),
      prisma.orderAttribution.findMany({
        where: { attributedAt: { gte: since } },
        include: {
          order: {
            select: {
              id: true,
              status: true,
              quantity: true,
              merchandiseTotal: true,
              serviceFee: true,
              totalPrice: true
            }
          }
        }
      }),
      prisma.ledgerAccount.findUnique({ where: { code: 'platform_revenue' } }),
      prisma.listing.findMany({
        where: {
          status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
          expiryAt: { gt: new Date() },
          quantity: { gt: 0 },
          hiddenByAdmin: false,
          safetySuspended: false,
          partner: openPartnerSalesWhere()
        },
        select: { partnerId: true }
      })
    ]);

    // Resolve areaKey for all attributed requests (even if request occurred slightly before `since`)
    const attrRequestIds = [...new Set(attributions.map((a) => a.requestId).filter(Boolean))];
    const requestAreaMap = new Map();
    for (const r of requests) {
      requestAreaMap.set(r.requestId, r.areaKey || 'UNKNOWN');
    }
    const missingReqIds = attrRequestIds.filter((rid) => !requestAreaMap.has(rid));
    if (missingReqIds.length > 0) {
      const extraReqs = await prisma.discoveryRequest.findMany({
        where: { requestId: { in: missingReqIds } },
        select: { requestId: true, areaKey: true }
      });
      for (const r of extraReqs) {
        requestAreaMap.set(r.requestId, r.areaKey || 'UNKNOWN');
      }
    }

    const resolveAttrArea = (attr) => {
      if (attr.requestId && requestAreaMap.has(attr.requestId)) {
        return requestAreaMap.get(attr.requestId) || 'UNKNOWN';
      }
      return 'UNKNOWN';
    };

    const matchesAreaFilter = (resolvedArea) => {
      if (!areaKey || areaKey === 'ALL') return true;
      return resolvedArea === areaKey;
    };

    // Filter events by areaKey consistently
    const filteredEvents = events.filter((e) => {
      const evtArea = e.request?.areaKey || 'UNKNOWN';
      return matchesAreaFilter(evtArea);
    });

    // Filter attributions by areaKey consistently BEFORE ledger lookup & aggregation
    const areaFilteredAttributions = attributions.filter((attr) =>
      matchesAreaFilter(resolveAttrArea(attr))
    );

    const orderIds = areaFilteredAttributions.map((a) => a.orderId);
    const netFeeByOrderId = new Map();
    if (platformRevAccount && orderIds.length > 0) {
      const ledgerEntries = await prisma.ledgerEntry.findMany({
        where: {
          accountId: platformRevAccount.id,
          transaction: { orderId: { in: orderIds } }
        },
        include: { transaction: { select: { orderId: true } } }
      });
      for (const entry of ledgerEntries) {
        const oid = entry.transaction?.orderId;
        if (!oid) continue;
        const delta = entry.entryType === 'CREDIT' ? Number(entry.amount) : -Number(entry.amount);
        netFeeByOrderId.set(oid, (netFeeByOrderId.get(oid) || 0) + delta);
      }
    }

    // Group metrics by (variant, surface)
    const cohortMap = new Map();
    const ensureCohort = (v, s) => {
      const key = `${v}::${s}`;
      if (!cohortMap.has(key)) {
        cohortMap.set(key, {
          variant: v,
          surface: s,
          impressions: 0,
          clicks: 0,
          fastClicks: 0,
          promotedImpressions: 0,
          attributedOrders: 0,
          completedOrders: 0,
          completedPortions: 0,
          pendingOrders: 0,
          disputedOrders: 0,
          cancelledOrders: 0,
          netPlatformFee: 0
        });
      }
      return cohortMap.get(key);
    };

    const partnerImpressions = new Map();
    const top10PartnerSet = new Set();
    const areaBreakdownMap = new Map();
    const ensureArea = (area) => {
      if (!areaBreakdownMap.has(area)) {
        areaBreakdownMap.set(area, {
          areaKey: area,
          areaLabel: AREA_CENTERS[area]?.label || (area === 'UNKNOWN' ? 'Không xác định' : area),
          impressions: 0,
          clicks: 0,
          completedOrders: 0,
          completedPortions: 0,
          directOrders: 0,
          pendingOrders: 0,
          disputedOrders: 0,
          netPlatformFee: 0
        });
      }
      return areaBreakdownMap.get(area);
    };

    for (const evt of filteredEvents) {
      const cohort = ensureCohort(evt.variant || 'C_FULL', evt.surface || 'SEARCH');
      const areaBucket = ensureArea(evt.request?.areaKey || 'UNKNOWN');
      if (evt.eventType === 'IMPRESSION') {
        cohort.impressions++;
        areaBucket.impressions++;
        if (evt.isPromoted) cohort.promotedImpressions++;
        const pid = evt.listing?.partnerId;
        if (pid) {
          partnerImpressions.set(pid, (partnerImpressions.get(pid) || 0) + 1);
          if (evt.rank <= 10) top10PartnerSet.add(pid);
        }
      } else if (evt.eventType === 'CLICK') {
        cohort.clicks++;
        areaBucket.clicks++;
      } else if (evt.eventType === 'FAST_CLICK') {
        cohort.fastClicks++;
      }
    }

    const directSummary = {
      ordersCount: 0,
      completedOrders: 0,
      completedPortions: 0,
      pendingOrders: 0,
      disputedOrders: 0,
      cancelledOrders: 0,
      unknownAreaOrdersCount: 0,
      netPlatformFee: 0
    };

    for (const attr of areaFilteredAttributions) {
      const o = attr.order;
      if (!o) continue;
      const resolvedArea = resolveAttrArea(attr);
      const areaBucket = ensureArea(resolvedArea);
      const netFee = netFeeByOrderId.get(o.id) || 0;
      const isCompleted = o.status === 'COMPLETED';
      const isDisputed = o.status === 'DISPUTED';
      const isCancelled = ['CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.status);
      const isPending = !isCompleted && !isDisputed && !isCancelled;

      if (attr.isDirect || attr.surface === 'DIRECT') {
        if (surface && surface !== 'ALL' && surface !== 'DIRECT') continue;
        directSummary.ordersCount++;
        areaBucket.directOrders++;
        if (resolvedArea === 'UNKNOWN') directSummary.unknownAreaOrdersCount++;
        if (isCompleted) {
          directSummary.completedOrders++;
          directSummary.completedPortions += o.quantity;
          areaBucket.completedOrders++;
          areaBucket.completedPortions += o.quantity;
        } else if (isDisputed) {
          directSummary.disputedOrders++;
          areaBucket.disputedOrders++;
        } else if (isCancelled) {
          directSummary.cancelledOrders++;
        } else if (isPending) {
          directSummary.pendingOrders++;
          areaBucket.pendingOrders++;
        }
        directSummary.netPlatformFee += netFee;
        areaBucket.netPlatformFee += netFee;
        continue;
      }

      if (surface && surface !== 'ALL' && attr.surface !== surface) continue;
      if (variant && variant !== 'ALL' && attr.variant !== variant) continue;

      const cohort = ensureCohort(attr.variant || 'C_FULL', attr.surface || 'SEARCH');
      cohort.attributedOrders++;
      if (isCompleted) {
        cohort.completedOrders++;
        cohort.completedPortions += o.quantity;
        areaBucket.completedOrders++;
        areaBucket.completedPortions += o.quantity;
      } else if (isDisputed) {
        cohort.disputedOrders++;
        areaBucket.disputedOrders++;
      } else if (isCancelled) {
        cohort.cancelledOrders++;
      } else if (isPending) {
        cohort.pendingOrders++;
        areaBucket.pendingOrders++;
      }
      cohort.netPlatformFee += netFee;
      areaBucket.netPlatformFee += netFee;
    }

    const cohorts = [...cohortMap.values()].map((c) => ({
      ...c,
      mealsPer1kImpressions:
        c.impressions > 0 ? Number(((c.completedPortions / c.impressions) * 1000).toFixed(2)) : null,
      netFeePer1kImpressions:
        c.impressions > 0 ? Math.round((c.netPlatformFee / c.impressions) * 1000) : null,
      ctrPct: c.impressions > 0 ? Number(((c.clicks / c.impressions) * 100).toFixed(2)) : null,
      emptyRateReason: c.impressions === 0 ? 'Không có lượt thấy hợp lệ trong phạm vi lọc' : null
    }));

    const totalImpressions = cohorts.reduce((s, c) => s + c.impressions, 0);
    const totalClicks = cohorts.reduce((s, c) => s + c.clicks, 0);
    const totalFastClicks = cohorts.reduce((s, c) => s + c.fastClicks, 0);
    const totalCompletedPortions = cohorts.reduce((s, c) => s + c.completedPortions, 0);
    const totalPendingOrders = cohorts.reduce((s, c) => s + c.pendingOrders, 0);
    const totalDisputedOrders = cohorts.reduce((s, c) => s + c.disputedOrders, 0);
    const totalNetFee = cohorts.reduce((s, c) => s + c.netPlatformFee, 0);
    const totalPromoted = cohorts.reduce((s, c) => s + c.promotedImpressions, 0);

    const eligiblePartnersCount = new Set(activeListings.map((l) => l.partnerId)).size;
    const maxPartnerImpressions = partnerImpressions.size > 0 ? Math.max(...partnerImpressions.values()) : 0;
    const topPartnerSharePct =
      totalImpressions > 0 ? Number(((maxPartnerImpressions / totalImpressions) * 100).toFixed(1)) : 0;

    const latencies = requests.map((r) => r.latencyMs).sort((a, b) => a - b);
    const p50LatencyMs = latencies.length > 0 ? latencies[Math.floor(latencies.length * 0.5)] : 0;
    const p95LatencyMs = latencies.length > 0 ? latencies[Math.floor(latencies.length * 0.95)] : 0;

    return {
      updatedAt: new Date().toISOString(),
      windowDays,
      filters: {
        days: windowDays,
        surface: surface || 'ALL',
        variant: variant || 'ALL',
        areaKey: areaKey || 'ALL'
      },
      summary: {
        requestsCount: requests.length,
        impressions: totalImpressions,
        clicks: totalClicks,
        fastClicks: totalFastClicks,
        completedPortions: totalCompletedPortions,
        pendingOrders: totalPendingOrders,
        disputedOrders: totalDisputedOrders,
        netPlatformFee: totalNetFee,
        mealsPer1kImpressions:
          totalImpressions > 0 ? Number(((totalCompletedPortions / totalImpressions) * 1000).toFixed(2)) : null,
        netFeePer1kImpressions:
          totalImpressions > 0 ? Math.round((totalNetFee / totalImpressions) * 1000) : null,
        emptyRateReason: totalImpressions === 0 ? 'Không có lượt thấy hợp lệ (impressions = 0) trong bộ lọc hiện tại' : null,
        p50LatencyMs,
        p95LatencyMs
      },
      fairness: {
        eligiblePartnersCount,
        partnersInTop10Count: top10PartnerSet.size,
        topPartnerImpressionSharePct: topPartnerSharePct,
        promotedImpressionsCount: totalPromoted
      },
      areaBreakdown: [...areaBreakdownMap.values()],
      cohorts,
      directOrders: directSummary
    };
  },

  /**
   * Offline A / B / C + Ablation Benchmark Runner.
   * Cùng ứng viên, cùng nhãn độc lập, cùng đồng hồ. Trả thiếu dữ liệu nếu không có phiên hợp lệ.
   */
  async runAbBenchmark({ now: nowInput } = {}) {
    const now = nowInput ? new Date(nowInput) : new Date();
    const variants = ['A_EXPIRY', 'B_TIME_DIST', 'C_FULL', 'C_NO_F', 'C_NO_U', 'C_NO_V'];

    const buyers = await prisma.user.findMany({
      where: { id: { in: ['demo-buyer-01', 'demo-buyer-02', 'demo-buyer-03'] } },
      include: { profile: true, preferences: true }
    });

    const scenarios =
      buyers.length > 0
        ? buyers.map((b) => ({
            name: b.fullName,
            user: { id: b.id },
            lat: Number(b.profile?.defaultLat || 16.052),
            lng: Number(b.profile?.defaultLng || 108.1615),
            radiusKm: b.preferences?.defaultRadiusKm || 5,
            preferredCategories: Array.isArray(b.preferences?.preferredCategories)
              ? b.preferences.preferredCategories
              : [],
            strictVegetarian: Boolean(b.preferences?.strictVegetarian),
            excludeAllergens: Array.isArray(b.preferences?.allergens) ? b.preferences.allergens : []
          }))
        : [
            {
              name: 'Khách khu vực Liên Chiểu',
              user: null,
              lat: 16.052,
              lng: 108.1615,
              radiusKm: 5,
              preferredCategories: ['BAKERY'],
              strictVegetarian: false,
              excludeAllergens: []
            }
          ];

    const results = [];
    const idealGainByScenario = new Map();

    for (const variant of variants) {
      let ndcgSum = 0;
      let validNdcgScenarios = 0;
      let violations = 0;
      let partnerDiversitySum = 0;
      const latencies = [];

      for (const sc of scenarios) {
        const feed = await DiscoveryService.getFeed(
          {
            now,
            variant,
            sortBy: variant === 'A_EXPIRY' ? 'EXPIRY' : 'FOR_YOU',
            surface: 'SEARCH',
            lat: sc.lat,
            lng: sc.lng,
            radiusKm: sc.radiusKm,
            quantity: 1,
            strictVegetarian: sc.strictVegetarian,
            excludeAllergens: sc.excludeAllergens,
            limit: 10,
            skipLog: true,
            includeBenchmarkCandidates: !idealGainByScenario.has(sc)
          },
          sc.user
        );

        latencies.push(feed.latencyMs);

        if (!idealGainByScenario.has(sc)) {
          const idealTop5 = (feed.benchmarkCandidates || [])
            .map((item) => computeIndependentRelevanceGain(item, sc))
            .sort((a, b) => b - a)
            .slice(0, 5);
          idealGainByScenario.set(sc, idealTop5.reduce((acc, g, i) => acc + g / Math.log2(i + 2), 0));
        }

        const top5Gains = feed.items.slice(0, 5).map((item) => computeIndependentRelevanceGain(item, sc));
        const dcg = top5Gains.reduce((acc, g, i) => acc + g / Math.log2(i + 2), 0);
        const idcg = idealGainByScenario.get(sc);

        if (top5Gains.length > 0 && idcg > 0) {
          ndcgSum += dcg / idcg;
          validNdcgScenarios += 1;
        }

        // Hard constraint violation check
        for (const item of feed.items) {
          if (item.quantity < 1 || new Date(item.expiryAt) <= now) violations++;
          if (item.rawDistanceKm != null && item.rawDistanceKm > sc.radiusKm + 1e-6) violations++;
          if (sc.strictVegetarian && !item.isVegetarianVerified) violations++;
        }

        const uniquePartners = new Set(feed.items.slice(0, 10).map((i) => i.partnerId)).size;
        partnerDiversitySum += uniquePartners;
      }

      latencies.sort((a, b) => a - b);
      const hasValidBenchmark = validNdcgScenarios > 0;
      results.push({
        variant,
        scenariosEvaluated: scenarios.length,
        validScenariosCount: validNdcgScenarios,
        status: hasValidBenchmark ? 'OK' : 'INSUFFICIENT_DATA',
        avgNdcgAt5: hasValidBenchmark ? Number((ndcgSum / validNdcgScenarios).toFixed(4)) : null,
        hardConstraintViolations: violations,
        avgPartnersInTop10: Number((partnerDiversitySum / scenarios.length).toFixed(2)),
        p50LatencyMs: latencies[Math.floor(latencies.length * 0.5)] || 0,
        p95LatencyMs: latencies[Math.floor(latencies.length * 0.95)] || 0
      });
    }

    return {
      isSimulation: true,
      evaluatedAt: now.toISOString(),
      scenariosCount: scenarios.length,
      results
    };
  },

  /**
   * Audit list of Partner Rescue Proposals vs actual outcomes (phân trang, kèm link lô/quán & kết quả thực tế).
   */
  async getRescueProposalAudit({ page = 1, limit = 30, status } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
    const where = {};
    if (status && status !== 'ALL') where.status = status;

    const [total, proposals] = await Promise.all([
      prisma.rescueProposal.count({ where }),
      prisma.rescueProposal.findMany({
        where,
        orderBy: { computedAt: 'desc' },
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        include: {
          partner: { select: { id: true, businessName: true } },
          listing: { select: { id: true, title: true, quantity: true, discountPrice: true, status: true } }
        }
      })
    ]);

    return {
      proposals: proposals.map((p) => {
        const outcome = (p.outcomeJson && typeof p.outcomeJson === 'object') ? p.outcomeJson : null;
        return {
          id: p.id,
          listingId: p.listingId,
          partnerId: p.partnerId,
          partnerName: p.partner?.businessName || '',
          listingTitle: p.listing?.title || '',
          listingStatus: p.listing?.status || null,
          listingRemainingQty: p.listing?.quantity ?? null,
          status: p.status,
          recommendedAction: p.recommendedAction,
          decisionAction: p.decisionAction,
          reasonCode: p.reasonCode,
          aiStatus: p.aiStatus,
          currentPrice: Number(p.currentPrice),
          proposedPrice: p.proposedPrice != null ? Number(p.proposedPrice) : null,
          baselineForecastQty: p.baselineForecastQty,
          baselinePartnerNet: Number(p.baselinePartnerNet),
          breakevenQty: p.breakevenQty,
          actualSoldQty: outcome?.actualSoldQty ?? null,
          actualPartnerNet: outcome?.actualPartnerNet ?? null,
          computedAt: p.computedAt.toISOString(),
          decidedAt: p.decidedAt ? p.decidedAt.toISOString() : null
        };
      }),
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1
      }
    };
  }
};
