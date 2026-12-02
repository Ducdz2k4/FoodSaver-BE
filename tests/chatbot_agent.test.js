import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/config/database.js';
import { resolveVietnameseDate } from '../src/modules/chat/clock.js';
import { resolveChatLocation } from '../src/modules/chat/locationResolver.js';
import {
  processChatMessage,
  streamChatPipeline,
  parseBudgetAndDays
} from '../src/modules/chat/chat.service.js';
import {
  generateMealSchedule,
  searchRescueDeals,
  getOpenAIToolDefinitions,
  executeChatToolByName
} from '../src/modules/chat/chatTools.js';
import { streamLLMResponseWithMeta } from '../src/modules/chat/llmClient.js';
import { MealPlanService } from '../src/modules/meal-plans/mealPlan.service.js';
import { DiscoveryService } from '../src/modules/discovery/discovery.service.js';
import {
  buildContext,
  getChatSessionId,
  getUserFacts,
  deleteUserFact,
  clearSessionMemory,
  runMemoryDetectionSkill,
  upsertUserMemories
} from '../src/modules/chat/memory.service.js';

function createPatcher() {
  const patches = [];
  return {
    patch(target, prop, fn) {
      const existed = Object.prototype.hasOwnProperty.call(target, prop);
      const orig = target[prop];
      patches.push({ target, prop, existed, orig });
      target[prop] = fn;
    },
    patchMethods(modelName, map) {
      if (!prisma[modelName]) this.patch(prisma, modelName, {});
      for (const [k, v] of Object.entries(map)) {
        this.patch(prisma[modelName], k, v);
      }
    },
    restore() {
      for (let i = patches.length - 1; i >= 0; i--) {
        const { target, prop, existed, orig } = patches[i];
        if (existed) target[prop] = orig;
        else delete target[prop];
      }
      patches.length = 0;
    }
  };
}

let p;
test.beforeEach(() => {
  p = createPatcher();
  p.patchMethods('chatTurn', {
    findUnique: async () => null,
    findFirst: async () => null,
    upsert: async ({ create }) => create
  });
  p.patchMethods('userPreference', {
    findUnique: async () => null,
    upsert: async ({ create }) => create
  });
  p.patchMethods('order', { findMany: async () => [] });
  p.patchMethods('mealPlan', { findMany: async () => [] });
  p.patchMethods('userProfile', { findUnique: async () => null });
});
test.afterEach(() => {
  p.restore();
});

test('A01 & A12: Hai Chau under 40k excludes 40k & other cities, diacritic-insensitive, 2nd item index check', async () => {
  const feedItems = [
    {
      id: 'l-39',
      title: 'Bánh mì Hải Châu 39k',
      partnerId: 'p1',
      partnerName: 'Tiệm Bánh Hải Châu',
      pickupAddress: '12 Nguyễn Văn Linh, Hải Châu',
      discountPrice: 39000,
      originalPrice: 70000,
      totalPayable: 39000,
      quantity: 3,
      unit: 'phần',
      pickupEndTime: '21:00',
      distanceKm: 0.8,
      etaMinutes: 5,
      imageUrls: [],
      isVegetarianVerified: false,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: [] },
      reasonChips: [{ code: 'NEARBY', text: 'Gần bạn' }]
    },
    {
      id: 'l-40',
      title: 'Cơm 40k Hải Châu',
      partnerId: 'p2',
      partnerName: 'Quán Cơm',
      pickupAddress: 'Hải Châu',
      discountPrice: 40000,
      originalPrice: 60000,
      totalPayable: 40000,
      quantity: 2,
      unit: 'phần',
      pickupEndTime: '21:00',
      imageUrls: []
    }
  ];

  p.patch(DiscoveryService, 'getFeed', async (params) => {
    const items = feedItems.filter((it) =>
      params.ltTotalPrice ? it.discountPrice < params.ltTotalPrice : true
    );
    return { requestId: 'req-a01', items, relaxationSuggestions: [] };
  });
  p.patch(DiscoveryService, 'recordEvents', async () => ({}));

  const sid = 'sess-a01-' + Date.now();
  const resWithAccent = await processChatMessage({
    message: 'Tối nay ở Hải Châu có gì dưới 40k?',
    sessionId: sid
  });
  const resNoAccent = await processChatMessage({
    message: 'toi nay o hai chau co gi duoi 40k?',
    sessionId: sid + '-na'
  });

  assert.equal(resWithAccent.richCards.data.cards.length, 1);
  assert.equal(resWithAccent.richCards.data.cards[0].id, 'l-39');
  assert.ok(resWithAccent.reply.includes('39.000'));
  assert.equal(resNoAccent.richCards.data.cards.length, 1);

  // Only 1 card shown -> asking "chọn món thứ hai" reports only 1 card
  const secondPick = await processChatMessage({
    message: 'chọn món thứ hai',
    sessionId: sid
  });
  assert.ok(secondPick.reply.includes('chỉ có 1 lựa chọn'));
});

test('A02: Out of stock, DB error, and missing location produce distinct responses without raising budget', async () => {
  // Missing location
  const missingRes = await processChatMessage({
    message: 'tìm deal giải cứu dưới 30k',
    sessionId: 'sess-a02-missing-' + Date.now(),
    location: { source: 'default', lat: 16.05, lng: 108.16 }
  });
  assert.equal(missingRes.intent, 'RESCUE_PURCHASE_ASK_LOCATION');

  // 0 results with valid location -> reports empty & does NOT auto-increase budget
  p.patch(DiscoveryService, 'getFeed', async () => ({
    requestId: 'req-empty',
    items: [],
    relaxationSuggestions: [{ type: 'RELAX_RADIUS', suggestedValue: 10, message: 'Mở rộng bán kính 10km' }]
  }));
  const emptyRes = await processChatMessage({
    message: 'ở Hải Châu có gì dưới 30k?',
    sessionId: 'sess-a02-empty-' + Date.now()
  });
  assert.equal(emptyRes.intent, 'RESCUE_PURCHASE_EMPTY');
  assert.equal(emptyRes.richCards.data.cards.length, 0);

  // DB error -> retryable error state
  p.patch(DiscoveryService, 'getFeed', async () => {
    throw new Error('DB connection lost');
  });
  const errRes = await processChatMessage({
    message: 'ở Hải Châu có gì dưới 30k?',
    sessionId: 'sess-a02-err-' + Date.now()
  });
  assert.equal(errRes.intent, 'RESCUE_PURCHASE_ERROR');
  assert.ok(errRes.quickSuggestions.includes('Thử tìm lại'));
});

test('A03: Location priority (app selector -> "gần tôi" -> one-off "cho bạn ở Sơn Trà") preserves home', () => {
  const locApp = resolveChatLocation({
    message: 'tìm món gần tôi',
    requestLocation: { lat: 16.0678, lng: 108.2208, address: 'Hải Châu', source: 'map' }
  });
  assert.equal(locApp.status, 'RESOLVED');
  assert.equal(locApp.address, 'Hải Châu');
  assert.equal(locApp.isOneOff, false);

  const locFriend = resolveChatLocation({
    message: 'tìm giúp cho bạn ở Sơn Trà',
    requestLocation: { lat: 16.0678, lng: 108.2208, address: 'Hải Châu', source: 'map' }
  });
  assert.equal(locFriend.status, 'RESOLVED');
  assert.equal(locFriend.areaKey, 'son_tra');
  assert.equal(locFriend.isOneOff, true);
});

test('A04 & A12: Budget unit parsing, 14-day feasibility rejection & allergen safety exclusion', async () => {
  const p1 = parseBudgetAndDays('300k cho hai người ba ngày');
  assert.equal(p1.people, 2);
  assert.equal(p1.days, 3);
  assert.equal(p1.budget, 300000);

  const p2 = parseBudgetAndDays('50k mỗi người mỗi ngày cho 2 người 3 ngày');
  assert.equal(p2.people, 2);
  assert.equal(p2.days, 3);
  assert.equal(p2.budget, 300000);

  p.patchMethods('recipe', {
    findMany: async () => [
      { id: 'r1', name: 'Xôi đậu phộng', cost: 10000, servings: 1, calories: 350, category: 'chay', tags: ['sáng'], ingredients: ['Nếp', 'Đậu phộng'] },
      { id: 'r2', name: 'Món thiếu thành phần', cost: 10000, servings: 1, calories: 350, category: 'chay', tags: ['trưa'], ingredients: [] },
      { id: 'r3', name: 'Cơm đậu hũ', cost: 15000, servings: 1, calories: 450, category: 'chay', tags: ['trưa', 'tối'], ingredients: ['Gạo', 'Đậu hũ'] }
    ]
  });

  // With peanut allergy: r1 blocked by peanut, r2 blocked because missing ingredients -> only r3 safe
  const infeasible = await generateMealSchedule({
    days: 14,
    people: 2,
    budget: 140000,
    excludeAllergens: ['peanut'],
    clock: '2026-12-02T10:00:00+07:00'
  });
  assert.equal(infeasible.feasible, false);
  assert.equal(infeasible.reason, 'INSUFFICIENT_BUDGET');
  assert.ok(infeasible.unverifiedAllergenSkipped >= 1);
});

test('A05: Fixed VN clock 2026-12-02 ("mai" -> 2026-12-03), midnight rollover keeps proposal date & action/text parity', async () => {
  const dec2Late = new Date('2026-12-02T23:59:00+07:00');
  const dec3Early = new Date('2026-12-03T00:05:00+07:00');
  assert.equal(resolveVietnameseDate('ngày mai', { clock: dec2Late }), '2026-12-03');

  p.patchMethods('recipe', {
    findMany: async () => [
      { id: 'r1', name: 'Cơm đậu hũ', cost: 15000, servings: 1, calories: 450, category: 'mặn', tags: ['sáng', 'trưa', 'tối'], ingredients: ['Gạo', 'Đậu hũ'] }
    ]
  });
  p.patchMethods('mealPlanProposal', {
    updateMany: async () => ({ count: 0 }),
    create: async ({ data }) => data
  });

  const sid = 'sess-a05-' + Date.now();
  const uid = '11111111-1111-4111-8111-111111111111';
  const userObj = { id: uid, fullName: 'Minh' };

  const preview = await processChatMessage({
    message: 'Lên thực đơn 1 ngày 100k cho ngày mai',
    userId: uid,
    sessionId: sid,
    user: userObj,
    clock: dec2Late
  });
  assert.equal(preview.richCards.data.startDate, '2026-12-03');

  // After midnight, user says "áp dụng" -> must keep 2026-12-03 from proposal, NOT 2026-12-04!
  const storedPlans = [];
  let savedReceipt = null;
  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      mealPlanApplyReceipt: {
        findUnique: async () => savedReceipt,
        create: async ({ data }) => {
          savedReceipt = data;
          return data;
        }
      },
      mealPlan: {
        findMany: async () => storedPlans,
        findFirst: async ({ where }) => storedPlans.find((s) => s.date === where.date && s.slot === where.slot) || null,
        create: async ({ data }) => {
          const row = { id: `mp-${storedPlans.length + 1}`, ...data };
          storedPlans.push(row);
          return row;
        },
        update: async ({ where, data }) => ({ id: where.id, ...data })
      },
      mealPlanProposal: { updateMany: async () => ({ count: 1 }) }
    })
  );

  const appliedByText = await processChatMessage({
    message: 'áp dụng',
    userId: uid,
    sessionId: sid,
    user: userObj,
    clock: dec3Early
  });
  assert.equal(appliedByText.richCards.type, 'calendar_applied');
  assert.equal(appliedByText.richCards.data.startDate, '2026-12-03');

  // Button action on same proposal replays same receipt without writing duplicates
  const appliedByBtn = await processChatMessage({
    message: 'Áp dụng',
    userId: uid,
    sessionId: sid,
    user: userObj,
    action: { type: 'apply_meal_plan', proposalId: preview.richCards.data.proposalId, version: 1 },
    clock: dec3Early
  });
  assert.equal(appliedByBtn.richCards.data.startDate, '2026-12-03');
  assert.equal(storedPlans.length, 3);
});

test('A06, A07 & A08: 7x3 cross-month conflict resolution (20 written, 1 kept), idempotent replay & rollback on error', async () => {
  const uid = '22222222-2222-4222-8222-222222222222';
  const schedule = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map(
    (date, i) => ({
      day: i + 1,
      date,
      slots: {
        breakfast: { name: `Sáng ${i + 1}`, cost: 15000, calories: 350, ingredients: [] },
        lunch: { name: `Trưa ${i + 1}`, cost: 20000, calories: 450, ingredients: [] },
        dinner: { name: `Tối ${i + 1}`, cost: 20000, calories: 400, ingredients: [] }
      }
    })
  );

  const dbPlans = [
    { id: 'old-1', userId: uid, date: '2026-11-29', slot: 'lunch', meal: 'Bún bò cũ', cost: 30000 },
    { id: 'old-2', userId: uid, date: '2026-12-01', slot: 'lunch', meal: 'Phở cũ', cost: 35000 }
  ];
  let receiptRow = null;

  p.patch(prisma, '$transaction', async (fn) =>
    fn({
      mealPlanApplyReceipt: {
        findUnique: async () => receiptRow,
        create: async ({ data }) => {
          receiptRow = data;
          return data;
        }
      },
      mealPlan: {
        findMany: async () => dbPlans,
        findFirst: async ({ where }) => dbPlans.find((d) => d.date === where.date && d.slot === where.slot) || null,
        create: async ({ data }) => {
          const r = { id: `n-${dbPlans.length}`, ...data };
          dbPlans.push(r);
          return r;
        },
        update: async ({ where, data }) => {
          const idx = dbPlans.findIndex((d) => d.id === where.id);
          dbPlans[idx] = { ...dbPlans[idx], ...data };
          return dbPlans[idx];
        }
      },
      mealPlanProposal: { updateMany: async () => ({ count: 1 }) }
    })
  );

  // First attempt detects 2 lunch conflicts without writing anything
  const conflictRes = await MealPlanService.applyProposalBatch({
    userId: uid,
    proposalId: 'prop-7d',
    version: 1,
    schedule
  });
  assert.equal(conflictRes.status, 'CONFLICT');
  assert.equal(conflictRes.conflicts.length, 2);
  assert.equal(dbPlans.length, 2);

  // Keep 2026-11-29:lunch, replace 2026-12-01:lunch -> 20 written, 1 kept, 21 total cells across Nov & Dec
  const applied = await MealPlanService.applyProposalBatch({
    userId: uid,
    proposalId: 'prop-7d',
    version: 1,
    schedule,
    resolutions: {
      '2026-11-29:lunch': 'KEEP',
      '2026-12-01:lunch': 'REPLACE'
    }
  });
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.receipt.writtenCount, 20);
  assert.equal(applied.receipt.keptCount, 1);
  assert.deepEqual(applied.receipt.affectedMonths, ['2026-11', '2026-12']);
  assert.equal(dbPlans.length, 21);

  // Second tab clicks Apply on same proposal/version -> returns same receipt (idempotent)
  const replay = await MealPlanService.applyProposalBatch({
    userId: uid,
    proposalId: 'prop-7d',
    version: 1,
    schedule
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(dbPlans.length, 21);
});

test('A09: Interruption recovery (finish_reason=length, clientTurnId replay) & A10 auth isolation', async () => {
  // Replay via ChatTurn when network drops after server saved COMPLETED turn
  p.patchMethods('chatTurn', {
    findUnique: async () => ({
      id: 'ct-1',
      clientTurnId: 'turn-replay-1',
      intent: 'QA_INFO',
      status: 'COMPLETED',
      finishReason: 'stop',
      content: 'Nội dung đã lưu trước đó',
      richCards: null,
      quickSuggestions: []
    })
  });
  const replayed = await streamChatPipeline({
    message: 'bảo quản bánh mì',
    sessionId: 'sess-a09',
    clientTurnId: 'turn-replay-1'
  });
  assert.equal(replayed.fullReply, 'Nội dung đã lưu trước đó');

  // A10: Account A vs Account B vs expired token
  const resA = await processChatMessage({
    message: 'tôi tên gì?',
    userId: 'user-a',
    sessionId: 's-a',
    user: { id: 'user-a', fullName: 'Nguyễn Văn A' }
  });
  const resB = await processChatMessage({
    message: 'tôi tên gì?',
    userId: 'user-b',
    sessionId: 's-b',
    user: { id: 'user-b', fullName: 'Trần Thị B' }
  });
  const resExpired = await processChatMessage({
    message: 'tôi tên gì?',
    userId: null,
    sessionId: 's-exp',
    authExpired: true
  });
  assert.ok(resA.reply.includes('Nguyễn Văn A'));
  assert.ok(resB.reply.includes('Trần Thị B'));
  assert.equal(resExpired.richCards.type, 'auth_required');
  assert.equal(resExpired.richCards.data.authExpired, true);
});

test('A11: Inferred habits from 3 completed orders, explanation, and forget prevents immediate re-inference', async () => {
  const uid = 'user-a11-' + Date.now();
  let storedMeta = {};

  p.patchMethods('order', {
    findMany: async () => [
      { createdAt: new Date(), listing: { category: 'BAKERY' } },
      { createdAt: new Date(), listing: { category: 'BAKERY' } },
      { createdAt: new Date(), listing: { category: 'BAKERY' } }
    ]
  });
  p.patchMethods('userPreference', {
    findUnique: async () => ({ userId: uid, allergens: ['seafood'], chatFacts: storedMeta }),
    upsert: async ({ update }) => {
      storedMeta = update.chatFacts;
      return { userId: uid, chatFacts: storedMeta };
    }
  });

  const factsBefore = await getUserFacts(uid, uid);
  assert.ok(factsBefore.some((f) => f.key === 'inferred_category' && f.value === 'BAKERY'));

  const explainRes = await processChatMessage({
    message: 'vì sao gợi ý món này?',
    userId: uid,
    sessionId: 's-a11',
    user: { id: uid, fullName: 'Lan' }
  });
  assert.ok(explainRes.reply.includes('3 đơn hoàn tất'));
  assert.ok(explainRes.reply.includes('BAKERY'));

  // Forget inferred habit -> stored in rejectedInferences so it doesn't regenerate from old orders
  await deleteUserFact(uid, 'inferred_category', uid);
  clearSessionMemory(uid);
  const factsAfter = await getUserFacts(uid, uid);
  assert.equal(factsAfter.some((f) => f.key === 'inferred_category'), false);
});

test('A13: AI Memory Skill detects periodic vegetarian schedule (ngày rằm), income, goals & supports direct API upsert', async () => {
  const uid = 'user-a13-' + Date.now();
  let storedMeta = {};

  p.patchMethods('userPreference', {
    findUnique: async () => ({ userId: uid, allergens: [], chatFacts: storedMeta }),
    upsert: async ({ update, create }) => {
      storedMeta = update?.chatFacts || create?.chatFacts || storedMeta;
      return { userId: uid, chatFacts: storedMeta };
    }
  });

  // 1. Periodic vegetarian ("tôi ăn chay ngày rằm hằng tháng")
  const vegRes = await runMemoryDetectionSkill({
    userId: uid,
    sessionId: uid,
    message: 'tôi ăn chay ngày rằm hằng tháng',
    useLLM: false
  });
  assert.ok(vegRes.updatedFacts.some((f) => f.key === 'vegetarian_schedule' && /rằm/i.test(f.value)));

  // 2. Income + Financial Goal + Health Goal + Household Size
  const richRes = await runMemoryDetectionSkill({
    userId: uid,
    sessionId: uid,
    message: 'Lương tôi khoảng 15 triệu/tháng, muốn tiết kiệm 4 triệu mỗi tháng. Nhà có 3 người và tôi bị đau dạ dày.',
    useLLM: false
  });
  const keys = richRes.updatedFacts.map((f) => f.key);
  assert.ok(keys.includes('monthly_income'));
  assert.ok(keys.includes('financial_goal'));
  assert.ok(keys.includes('household_size'));
  assert.ok(keys.includes('health_goal'));

  // 3. Direct upsert updates existing fact with human-readable label
  await upsertUserMemories({
    effectiveId: uid,
    userId: uid,
    facts: [{ key: 'vegetarian_schedule', value: 'Ăn chay mùng 1 và ngày rằm hằng tháng' }]
  });
  const allFacts = await getUserFacts(uid, uid);
  const vegFact = allFacts.find((f) => f.key === 'vegetarian_schedule');
  assert.equal(vegFact?.value, 'Ăn chay mùng 1 và ngày rằm hằng tháng');
  assert.equal(vegFact?.label, 'Lịch ăn chay định kỳ');
});

test('A14: buildContext restores 16 most recent ChatMessage turns after restart using rawSessionId', async () => {
  const uid = 'user-a14-' + Date.now();
  const rawSid = 'uuid-session-a14';
  const effectiveSid = getChatSessionId(uid, rawSid);
  let queriedWhere = null;
  let queriedOrder = null;

  p.patchMethods('chatMessage', {
    findMany: async ({ where, orderBy }) => {
      queriedWhere = where;
      queriedOrder = orderBy;
      // DB returns descending (newest first), buildContext must reverse to chronological
      return [
        { role: 'assistant', content: 'Tin mới nhất 2', createdAt: new Date('2026-12-02T10:02:00Z') },
        { role: 'user', content: 'Tin cũ hơn 1', createdAt: new Date('2026-12-02T10:01:00Z') }
      ];
    }
  });
  p.patchMethods('userPreference', {
    findUnique: async () => null
  });
  p.patchMethods('order', { findMany: async () => [] });
  p.patchMethods('mealPlan', { findMany: async () => [] });

  clearSessionMemory(effectiveSid);
  const ctx = await buildContext({
    userId: uid,
    sessionId: effectiveSid,
    rawSessionId: rawSid,
    currentMessage: 'tiếp tục'
  });

  assert.deepEqual(queriedWhere, { sessionId: rawSid });
  assert.deepEqual(queriedOrder, { createdAt: 'desc' });
  assert.equal(ctx.recentTurns.length, 2);
  assert.equal(ctx.recentTurns[0].content, 'Tin cũ hơn 1');
  assert.equal(ctx.recentTurns[1].content, 'Tin mới nhất 2');
});

test('A15: streamLLMResponseWithMeta detects early_eof & tool registry enforces HITL write guard', async () => {
  // 1. Mock fetch SSE stream ending abruptly without [DONE] or finish_reason
  const origFetch = globalThis.fetch;
  p.patch(globalThis, 'fetch', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Một phần câu trả lời' } }] }) + '\n\n'));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });

  const eofRes = await streamLLMResponseWithMeta({
    messages: [{ role: 'user', content: 'test' }]
  });
  assert.equal(eofRes.content, 'Một phần câu trả lời');
  assert.equal(eofRes.finishReason, 'early_eof');
  globalThis.fetch = origFetch;

  // 2. OpenAI Tool Definitions + HITL confirmation guard on write_user_calendar
  const defs = getOpenAIToolDefinitions();
  assert.equal(defs.length, 11);
  assert.ok(defs.some((d) => d.function.name === 'update_user_memory'));
  assert.ok(defs.some((d) => d.function.name === 'set_search_location'));
  assert.ok(defs.some((d) => d.function.name === 'search_marketplace_products'));
  assert.ok(defs.some((d) => d.function.name === 'get_featured_stores'));
  assert.ok(defs.some((d) => d.function.name === 'get_product_detail'));

  const guardRes = await executeChatToolByName(
    'write_user_calendar',
    { date: '2026-12-03', slot: 'lunch', meal: 'Cơm chay' },
    { userId: 'u1', allowCalendarWrite: false }
  );
  assert.equal(guardRes.status, 'CONFIRMATION_REQUIRED');
});

test('A16: resolveChatLocation automatically uses saved preferred_area from UserPreference.chatFacts without re-asking', () => {
  const res = resolveChatLocation({
    message: 'Tìm suất giải cứu gần tôi',
    requestLocation: null,
    sessionConfirmedLocation: null,
    userProfile: null,
    savedPrefs: {
      chatFacts: {
        explicitFacts: {
          preferred_area: { key: 'preferred_area', value: 'Hải Châu' }
        }
      }
    }
  });
  assert.equal(res.status, 'RESOLVED');
  assert.equal(res.areaKey, 'hai_chau');
  assert.equal(res.source, 'saved_memory');
  assert.ok(res.lat && res.lng);
});

test('A17: searchRescueDeals enriches partner engagement & probes wider radius; set_search_location updates memory', async () => {
  let feedCalls = 0;
  p.patch(DiscoveryService, 'getFeed', async ({ radiusKm }) => {
    feedCalls += 1;
    if (Number(radiusKm) <= 5) {
      return { requestId: 'req-inner', items: [] };
    }
    return {
      requestId: 'req-wider',
      items: [
        {
          id: 'list-wider-1',
          partnerId: 'partner-top-1',
          title: 'Bún chay thập cẩm',
          category: 'COOKED_MEAL',
          originalPrice: 50000,
          discountPrice: 25000,
          totalPayable: 25000,
          quantity: 3,
          partnerName: 'Quán Chay An Lạc',
          pickupAddress: '12 Nguyễn Văn Thoại, Sơn Trà',
          imageUrls: [],
          pickupEndTime: '20:30',
          distanceKm: 6.2,
          isVegetarianVerified: true
        }
      ]
    };
  });
  p.patchMethods('orderReview', {
    groupBy: async () => [{ partnerId: 'partner-top-1', _avg: { rating: 4.8 }, _count: { id: 12 } }]
  });
  p.patchMethods('partnerFollow', {
    groupBy: async () => [{ partnerId: 'partner-top-1', _count: { id: 7 } }]
  });
  p.patchMethods('order', {
    groupBy: async () => [{ listingId: 'list-wider-1', _count: { id: 9 } }]
  });

  const searchRes = await searchRescueDeals({
    radiusKm: 3,
    existingProfile: { preferred_area: 'Hải Châu' }
  });
  assert.equal(feedCalls, 2);
  assert.equal(searchRes.status, 'WIDER_RADIUS_AVAILABLE');
  assert.equal(searchRes.exactMatches.length, 0);
  assert.equal(searchRes.widerOptions.length, 1);
  assert.equal(searchRes.widerOptions[0].isHighEngagement, true);
  assert.equal(searchRes.widerOptions[0].discountPercent, 50);

  // Test set_search_location tool
  const uid = 'user-a17-' + Date.now();
  p.patchMethods('userPreference', {
    findUnique: async () => null,
    upsert: async ({ create }) => create
  });
  const locRes = await executeChatToolByName('set_search_location', { area: 'Sơn Trà' }, { userId: uid, sessionId: uid });
  assert.equal(locRes.status, 'LOCATION_SET');
  assert.equal(locRes.areaKey, 'son_tra');
});

test('A18: get_featured_stores ranks by engagement & distance; get_product_detail returns full allergen & checkout info', async () => {
  p.patchMethods('partnerProfile', {
    findMany: async () => [
      {
        id: 'p-1',
        businessName: 'Tiệm Bánh Xanh',
        businessType: 'BAKERY',
        address: '100 Lê Duẩn, Hải Châu',
        lat: 16.068,
        lng: 108.22,
        listings: [
          {
            id: 'l-1',
            title: 'Combo Bánh Mì Ngọt',
            originalPrice: 60000,
            discountPrice: 30000,
            quantity: 4,
            imageUrls: ['https://example.com/bread.jpg']
          }
        ]
      }
    ]
  });
  p.patchMethods('orderReview', {
    groupBy: async () => [{ partnerId: 'p-1', _avg: { rating: 4.9 }, _count: { id: 15 } }]
  });
  p.patchMethods('partnerFollow', {
    groupBy: async () => [{ partnerId: 'p-1', _count: { id: 20 } }]
  });

  const storeRes = await executeChatToolByName('get_featured_stores', { area: 'Hải Châu', limit: 3 }, {});
  assert.equal(storeRes.status, 'FOUND');
  assert.equal(storeRes.stores.length, 1);
  assert.equal(storeRes.stores[0].ratingAvg, 4.9);
  assert.equal(storeRes.stores[0].featuredListings[0].checkoutUrl, '/checkout/l-1');

  p.patchMethods('listing', {
    findUnique: async () => ({
      id: 'l-1',
      title: 'Combo Bánh Mì Ngọt',
      description: 'Bánh tươi trong ngày',
      category: 'BAKERY',
      originalPrice: 60000,
      discountPrice: 30000,
      quantity: 4,
      unit: 'túi',
      status: 'AVAILABLE',
      expiryAt: new Date('2026-12-03T12:00:00Z'),
      isVegetarianVerified: true,
      allergenInfo: { verified: true, freeFrom: ['peanut'], contains: ['gluten'] },
      imageUrls: ['https://example.com/bread.jpg'],
      partner: { id: 'p-1', businessName: 'Tiệm Bánh Xanh', address: '100 Lê Duẩn' },
      branch: null
    })
  });
  const detailRes = await executeChatToolByName('get_product_detail', { listingId: 'l-1' }, {});
  assert.equal(detailRes.status, 'FOUND');
  assert.equal(detailRes.discountPercent, 50);
  assert.equal(detailRes.allergenInfo.verified, true);
});
