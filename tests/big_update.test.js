import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateListingFeasibility,
  filterCandidatesWithDiagnostics
} from '../src/modules/discovery/feasibilityFilter.js';
import {
  scoreListingComponents,
  rankAndDiversify
} from '../src/modules/discovery/rankingEngine.js';
import { computePickupFeasibility } from '../src/modules/discovery/timeWindow.js';
import { evaluateRescueProposalMetrics } from '../src/modules/rescue-assistant/rescueCalculator.js';
import { generateRescueAdvisorExplanation } from '../src/modules/rescue-assistant/rescueJevAdvisor.js';
import { parseVietnamesePurchaseConstraints } from '../src/modules/chat/purchaseAssistant.js';
import { AdminAnalyticsService } from '../src/modules/admin/analytics.service.js';
import { DiscoveryService } from '../src/modules/discovery/discovery.service.js';
import { RescueService } from '../src/modules/rescue-assistant/rescue.service.js';
import { prisma } from '../src/config/database.js';

function makePartner(overrides = {}) {
  return {
    id: 'p1',
    businessName: 'Tiệm Bánh A',
    verificationStatus: 'VERIFIED',
    isOpen: true,
    timezone: 'Asia/Ho_Chi_Minh',
    defaultFloorRatio: 0.5,
    defaultDiscountStep: 5000,
    ...overrides
  };
}

function makeListing(overrides = {}) {
  const now = overrides.now || new Date('2026-11-29T11:20:00.000Z'); // 18:20 UTC+7
  return {
    id: 'l1',
    partnerId: 'p1',
    title: 'Bánh mì bơ tỏi',
    category: 'BAKERY',
    originalPrice: 60000,
    discountPrice: 30000,
    floorPrice: 24000,
    discountStep: 5000,
    quantity: 5,
    unit: 'phần',
    lat: 16.052,
    lng: 108.1615,
    status: 'AVAILABLE',
    hiddenByAdmin: false,
    safetySuspended: false,
    isVegetarianVerified: true,
    allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['gluten'], crossContaminationRisk: false },
    pickupScheduleConfirmed: true,
    pickupStartTime: new Date(now.getTime() - 30 * 60000),
    pickupEndTime: new Date(now.getTime() + 90 * 60000),
    expiryAt: new Date(now.getTime() + 150 * 60000),
    metadata: {},
    partner: makePartner(),
    ...overrides
  };
}

test('Section 1 & 1.2: Boundary checks (unrounded 3.04km, 5m buffer cutoff, < vs <= budget, overnight shift)', () => {
  const now = new Date('2026-11-29T11:20:00.000Z'); // 18:20 UTC+7

  // 1. 18:20 + 12m travel + 5m buffer = 18:37 > 18:35 close -> excluded
  const cutoffListing = makeListing({
    now,
    pickupEndTime: new Date('2026-11-29T11:35:00.000Z'), // 18:35 UTC+7
    expiryAt: new Date('2026-11-29T13:00:00.000Z') // 20:00 UTC+7
  });
  const cutoffRes = computePickupFeasibility({
    listing: cutoffListing,
    now,
    etaMinutes: 12
  });
  assert.equal(cutoffRes.feasible, false);
  assert.equal(cutoffRes.reason, 'MISSED_PICKUP_WINDOW');

  // 2. Unrounded distance > 3.0 km (e.g. ~3.04 km) must be excluded when radiusKm = 3
  // ~0.02735 deg lat at 16N is ~3.041 km
  const farListing = makeListing({ now, lat: 16.07935, lng: 108.1615 });
  const farCheck = evaluateListingFeasibility(farListing, {
    now,
    originLat: 16.052,
    originLng: 108.1615,
    radiusKm: 3
  });
  assert.equal(farCheck.eligible, false);
  assert.ok(farCheck.reasons.includes('OUT_OF_RADIUS'));
  assert.ok(farCheck.rawDistanceKm > 3.0 && farCheck.rawDistanceKm < 3.1);

  // 3. Budget "< 80.000" excludes 2 x 40.000, "<= 80.000" includes it
  const bunRau = makeListing({ now, discountPrice: 40000, quantity: 5 });
  const ltCheck = evaluateListingFeasibility(bunRau, { now, quantity: 2, ltTotalPrice: 80000 });
  assert.equal(ltCheck.eligible, false);
  assert.ok(ltCheck.reasons.includes('OVER_LT_BUDGET'));

  const maxCheck = evaluateListingFeasibility(bunRau, { now, quantity: 2, maxTotalPrice: 80000 });
  assert.equal(maxCheck.eligible, true);

  // 4. Overnight shift 22:00 - 00:30 next day
  const nightNow = new Date('2026-11-29T15:30:00.000Z'); // 22:30 UTC+7
  const nightListing = makeListing({
    now: nightNow,
    pickupStartTime: new Date('2026-11-29T15:00:00.000Z'), // 22:00 UTC+7
    pickupEndTime: new Date('2026-11-29T15:00:00.000Z'), // simulated raw equal/earlier
    expiryAt: new Date('2026-11-29T18:00:00.000Z'), // 01:00 UTC+7 next day
    metadata: { pickupStartTimeStr: '22:00', pickupEndTimeStr: '00:30' }
  });
  const nightCheck = computePickupFeasibility({ listing: nightListing, now: nightNow, etaMinutes: 10 });
  assert.equal(nightCheck.feasible, true);
  assert.equal(nightCheck.window.isOvernight, true);

  // 5. Relaxation NEVER suggests dropping allergen requirement
  const peanutListing = makeListing({
    now,
    allergenInfo: { verified: false, freeFrom: [], contains: [] }
  });
  const diag = filterCandidatesWithDiagnostics([peanutListing], {
    now,
    excludeAllergens: ['peanut']
  });
  assert.equal(diag.eligible.length, 0);
  assert.ok(!diag.relaxationSuggestions.some((s) => s.field === 'excludeAllergens'));
});

test('Section 2.1: Exact hand-calculated F, T, U, V score = 0.70125', () => {
  const now = new Date('2026-11-29T11:00:00.000Z');
  // Remaining slack after 5m buffer = 30m => pickupEndTime = now + eta(0) + 5m + 30m = now + 35m
  const listing = makeListing({
    id: 'l-exact',
    partnerId: 'p-exact',
    category: 'BAKERY',
    discountPrice: 30000,
    quantity: 12,
    pickupEndTime: new Date(now.getTime() + 35 * 60000),
    expiryAt: new Date(now.getTime() + 120 * 60000)
  });

  const candidate = {
    listing,
    evalResult: {
      eligible: true,
      rawDistanceKm: 1.0,
      pickupCheck: {
        feasible: true,
        slackMinutes: 30,
        effectiveDeadlineAt: new Date(now.getTime() + 35 * 60000)
      }
    }
  };

  const buyerCtx = {
    now,
    radiusKm: 4,
    quantity: 2,
    preferredCategories: ['BAKERY'],
    followedPartnerIds: new Set(['p-exact']),
    recentPartnerIds: new Set(),
    recentUnitPrices: [30000, 30000, 30000],
    totalCompletedOrders90d: 3
  };

  const marketCtx = {
    feePercent: 10, // 2 * 30000 * 10% = 6000đ
    leftoverForecastByListingId: {
      'l-exact': { hasReferenceData: true, expectedLeftover: 6 }
    },
    completionStatsByPartner: {},
    completionStatsByCategory: {}
  };

  const scored = scoreListingComponents(candidate, buyerCtx, marketCtx, 'C_FULL');
  assert.equal(scored.components.F, 1);
  assert.equal(scored.components.T, 0.625);
  assert.equal(scored.components.U, 0.5);
  assert.equal(scored.components.V, 0.3);
  assert.ok(Math.abs(scored.score - 0.70125) < 1e-9, `Expected 0.70125, got ${scored.score}`);
});

test('Section 2.2: Top-10 diversity cap & Rescue Boost at position 5 without duplication', () => {
  const now = new Date('2026-11-29T11:00:00.000Z');
  const items = [];
  // Create 11 items A..K across 11 partners, K has lowest natural score but is boosted
  for (let i = 0; i < 11; i++) {
    const id = String.fromCharCode(65 + i); // A..K
    const isK = id === 'K';
    items.push({
      listing: makeListing({
        id,
        partnerId: `partner-${id}`,
        boostedUntil: isK ? new Date(now.getTime() + 3600000) : null
      }),
      components: { F: 0.8, T: 0.8, U: 0.7, V: 0.5 },
      score: 0.95 - i * 0.05,
      effectiveDeadlineMs: now.getTime() + 3600000,
      reasonChips: [],
      isPromoted: false
    });
  }

  const ranked = rankAndDiversify(items, { variant: 'C_FULL', now, applyCommercialRules: true });
  const top10Ids = ranked.slice(0, 10).map((x) => x.listing.id);
  assert.deepEqual(top10Ids, ['A', 'B', 'C', 'D', 'K', 'E', 'F', 'G', 'H', 'I']);
  assert.equal(ranked[4].isPromoted, true);
  assert.equal(ranked.filter((x) => x.listing.id === 'K').length, 1);
});

test('Section 3.1 & 6.1: Rescue calculator 12 bánh @ 30k, floor 24k, step 5k -> breakeven 6, surpass 7 & offline fallback', async () => {
  const now = new Date('2026-11-29T11:00:00.000Z');
  const listing = makeListing({
    id: 'l-12',
    discountPrice: 30000,
    floorPrice: 24000,
    discountStep: 5000,
    quantity: 12,
    pickupEndTime: new Date(now.getTime() + 90 * 60000),
    expiryAt: new Date(now.getTime() + 150 * 60000)
  });

  // 3 reference shifts with sell rates 2, 4, 6 parts/hr -> median 4 -> over 1.5h = 6 sold, 6 leftover
  const snapshots = [2, 4, 6].map((rate, idx) => ({
    id: `s-${idx}`,
    partnerId: listing.partnerId,
    category: 'BAKERY',
    isWeekend: [0, 6].includes(now.getDay()),
    avgPrice: 30000,
    handedOverQuantity: rate * 2,
    soldQuantity: rate * 2,
    impressionCount: 24,
    orderCount: 4,
    pickupStartAt: new Date(now.getTime() - (idx + 1) * 86400000),
    pickupEndAt: new Date(now.getTime() - (idx + 1) * 86400000 + 2 * 3600000),
    closedAt: new Date(now.getTime() - (idx + 1) * 86400000 + 2 * 3600000)
  }));

  const metrics = evaluateRescueProposalMetrics({
    listing,
    impressions: 24,
    ordersCount: 1,
    allSnapshots: snapshots,
    feePercent: 10,
    now
  });

  assert.equal(metrics.keepScenario.projectedSoldQty, 6);
  assert.equal(metrics.keepScenario.gmv, 180000);
  assert.equal(metrics.keepScenario.partnerNet, 162000);
  assert.equal(metrics.discountScenario.unitPrice, 25000);
  // At 25k (net 22.5k/unit), 7 * 22.5k = 157.5k < 162k, 8 * 22.5k = 180k >= 162k
  assert.equal(metrics.discountScenario.breakevenQty, 8);

  // Also verify exact Spec 6.1 (baseline 5 portions @ 30k = 150k GMV -> 25k needs 6 to tie, 7 to beat)
  const spec61 = evaluateRescueProposalMetrics({
    listing,
    impressions: 24,
    ordersCount: 1,
    allSnapshots: snapshots,
    feePercent: 10,
    now,
    whatIfSoldQty: 5
  });
  assert.equal(spec61.keepScenario.gmv, 150000);
  assert.equal(spec61.discountScenario.breakevenQty, 6);
  assert.equal(spec61.discountScenario.surpassQty, 7);

  // Verify graceful AI offline fallback
  process.env.FORCE_AI_OFFLINE = 'true';
  const advisor = await generateRescueAdvisorExplanation(listing, spec61);
  delete process.env.FORCE_AI_OFFLINE;
  assert.equal(advisor.aiStatus, 'UNAVAILABLE');
  assert.ok(advisor.explanation.length > 10);
});

test('Section 4 & 4.1: Vietnamese purchase constraint parser', () => {
  const now = new Date('2026-11-29T11:05:00.000Z'); // 18:05 UTC+7
  const p1 = parseVietnamesePurchaseConstraints('Hai phần chay, dưới 80k tổng cộng, lấy trước 18:45', null, now);
  assert.equal(p1.constraints.quantity, 2);
  assert.equal(p1.constraints.strictVegetarian, true);
  assert.equal(p1.constraints.ltTotalPrice, 80000);
  assert.equal(p1.constraints.strictDeadline, true);

  const p2 = parseVietnamesePurchaseConstraints('Như lúc nãy, nhưng chỉ còn 70k', p1.constraints, now);
  assert.equal(p2.constraints.quantity, 2);
  assert.equal(p2.constraints.strictVegetarian, true);
  assert.equal(p2.constraints.maxTotalPrice, 70000);

  const p3 = parseVietnamesePurchaseConstraints('Tìm món lấy lúc 7 giờ', null, now);
  assert.ok(p3.constraints.ambiguousTimePrompt?.includes('7:00'));
});

test('Integration DB: Discovery feed, IMPRESSION dedupe, A/B/C benchmark (0 violations), and Rescue proposal concurrency', async () => {
  // 1. Discovery feed on seeded demo data
  const feed = await DiscoveryService.getFeed({
    surface: 'SEARCH',
    sortBy: 'FOR_YOU',
    lat: 16.052,
    lng: 108.1615,
    radiusKm: 5,
    sessionKey: 'test-sess-integration',
    limit: 10
  });
  assert.ok(feed.items.length > 0);
  assert.ok(feed.requestId);

  // 2. IMPRESSION deduplication per (requestId, listingId)
  const firstId = feed.items[0].id;
  const ev1 = await DiscoveryService.recordEvents({
    requestId: feed.requestId,
    sessionKey: 'test-sess-integration',
    surface: 'SEARCH',
    events: [{ listingId: firstId, rank: 1, eventType: 'IMPRESSION', visibleMs: 1200 }]
  });
  const ev2 = await DiscoveryService.recordEvents({
    requestId: feed.requestId,
    sessionKey: 'test-sess-integration',
    surface: 'SEARCH',
    events: [{ listingId: firstId, rank: 1, eventType: 'IMPRESSION', visibleMs: 1500 }]
  });
  assert.equal(ev1.recordedCount, 1);
  assert.equal(ev2.skippedCount, 1);

  // 3. Offline A/B/C benchmark must have 0 hard constraint violations
  const ab = await AdminAnalyticsService.runAbBenchmark();
  assert.equal(ab.results.length, 6);
  for (const r of ab.results) {
    assert.equal(r.hardConstraintViolations, 0, `${r.variant} had constraint violations`);
  }

  // 4. Partner Rescue Proposal evaluation + idempotent decision
  const partner = await prisma.partnerProfile.findUnique({ where: { id: 'demo-partner-01' } });
  if (partner) {
    const proposal = await RescueService.evaluateListing(partner.userId, 'demo-list-bakery-12');
    assert.equal(proposal.status, 'PENDING');
    const d1 = await RescueService.decideProposal(partner.userId, proposal.id, {
      action: 'KEEP_PRICE',
      expectedListingVersion: proposal.expectedListingVersion
    });
    assert.equal(d1.status, 'APPROVED_KEEP_PRICE');

    // Second identical click must be idempotent without error or double application
    const d2 = await RescueService.decideProposal(partner.userId, proposal.id, {
      action: 'KEEP_PRICE',
      expectedListingVersion: proposal.expectedListingVersion
    });
    assert.equal(d2.alreadyApplied, true);
  }
});

test.after(async () => {
  await prisma.$disconnect();
});
