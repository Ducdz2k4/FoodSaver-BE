import { executeJev, stripVN } from './jevEngine.js';
import { prisma } from '../../config/database.js';
import { MealPlanService } from '../meal-plans/mealPlan.service.js';
import {
  getNow,
  getVnDateParts,
  addDaysToIsoDate,
  formatIsoDateVN,
  resolveVietnameseDate
} from './clock.js';
import { resolveChatLocation } from './locationResolver.js';
import {
  estimateMinCost,
  searchRescueDeals,
  searchRecipes,
  generateMealSchedule,
  readUserCalendar,
  writeUserCalendar,
  getOpenAIToolDefinitions,
  executeChatToolByName
} from './chatTools.js';
import { env } from '../../config/env.js';
import {
  buildContext,
  appendSessionTurn,
  runMemoryDetectionSkill,
  getMemoryFieldMeta,
  saveUserFact,
  setSessionState,
  getSessionState,
  getChatSessionId
} from './memory.service.js';
import {
  generateLLMResponseWithMeta,
  streamLLMResponseWithMeta
} from './llmClient.js';
import { handleRescuePurchaseFlow, isRescuePurchaseQuery } from './purchaseAssistant.js';

function formatVND(n) {
  return (n || 0).toLocaleString('vi-VN') + 'đ';
}

const TOOL_STATUS_LABELS = {
  search_rescue_deals: 'Tìm suất giải cứu cận date',
  search_marketplace_products: 'Tìm sản phẩm đang mở bán trên sàn',
  get_featured_stores: 'Tìm đối tác nổi bật gần bạn',
  get_product_detail: 'Kiểm tra chi tiết món, hạn dùng và dị nguyên',
  set_search_location: 'Cập nhật khu vực tìm kiếm',
  search_recipes: 'Tra cứu công thức trong hệ thống',
  estimate_min_cost: 'Ước tính chi phí ăn uống tối thiểu',
  generate_meal_schedule: 'Lập lịch thực đơn theo ngân sách',
  read_user_calendar: 'Kiểm tra lịch ăn hiện có',
  update_user_memory: 'Cập nhật tùy chọn cá nhân'
};

function emitStatus(onStatus, payload) {
  if (typeof onStatus === 'function') {
    try {
      onStatus({
        timestamp: Date.now(),
        ...payload
      });
    } catch {}
  }
}

function summarizeToolArgs(rawArgs) {
  try {
    const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : rawArgs || {};
    const parts = [];
    if (args.area) parts.push(`Khu vực: ${args.area}`);
    if (args.keyword) parts.push(`Từ khóa: ${args.keyword}`);
    if (args.maxPrice) parts.push(`Tối đa ${formatVND(Number(args.maxPrice))}`);
    if (args.radiusKm) parts.push(`Bán kính ${args.radiusKm}km`);
    if (args.days) parts.push(`${args.days} ngày`);
    if (args.budget) parts.push(`Ngân sách ${formatVND(Number(args.budget))}`);
    if (args.date) parts.push(`Ngày ${args.date}`);
    return parts.join(' · ');
  } catch {
    return '';
  }
}

function summarizeToolResult(fnName, result) {
  if (!result || typeof result !== 'object') return 'Đã xử lý xong';
  if (result.error) return result.error;
  if (fnName === 'search_rescue_deals' || fnName === 'search_marketplace_products') {
    const exact = Array.isArray(result.exactMatches) ? result.exactMatches.length : (Array.isArray(result) ? result.length : 0);
    const wider = Array.isArray(result.widerOptions) ? result.widerOptions.length : 0;
    if (exact > 0) return `Tìm thấy ${exact} món phù hợp`;
    if (wider > 0) return `Tìm thấy ${wider} món ở phạm vi mở rộng`;
    return 'Chưa có món khớp trong khu vực';
  }
  if (fnName === 'get_featured_stores') {
    const count = result.stores?.length || 0;
    return count > 0 ? `Tìm thấy ${count} cửa hàng phù hợp` : 'Chưa có cửa hàng nổi bật ở gần';
  }
  if (fnName === 'search_recipes') {
    const count = Array.isArray(result) ? result.length : 0;
    return `Tìm thấy ${count} công thức`;
  }
  if (fnName === 'set_search_location') {
    return result.area ? `Đã đặt khu vực: ${result.area}` : 'Đã kiểm tra vị trí';
  }
  if (fnName === 'generate_meal_schedule') {
    return result.feasible ? `${result.days} ngày · ~${formatVND(result.actualTotalCost)}` : 'Cần điều chỉnh ngân sách';
  }
  return 'Hoàn tất';
}

function formatDateVN(dateStr) {
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return dateStr;
}

export function resolveDateFromText(text, clock = null) {
  return resolveVietnameseDate(text, { clock });
}

const WORD_NUMBER_MAP = {
  mot: 1,
  hai: 2,
  ba: 3,
  bon: 4,
  nam: 5,
  sau: 6,
  bay: 7,
  tam: 8,
  chin: 9,
  muoi: 10,
  'muoi mot': 11,
  'muoi hai': 12,
  'muoi ba': 13,
  'muoi bon': 14
};

function parseCountToken(token, fallback = 1) {
  if (!token) return fallback;
  const num = Number(token);
  if (Number.isFinite(num) && num > 0) return Math.round(num);
  return WORD_NUMBER_MAP[String(token).trim()] || fallback;
}

/**
 * Parses user input for budget amounts, unit mode, people and duration days accurately.
 */
export function parseBudgetAndDays(text) {
  const norm = stripVN(text);
  let days = 0;
  let rawAmount = 0;
  let people = 1;
  let budgetMode = 'TOTAL_PERIOD';

  if (norm.includes('1 tuan') || norm.includes('mot tuan') || /\/\s*tuan\b/.test(norm)) {
    days = 7;
  } else if (norm.includes('2 tuan') || norm.includes('hai tuan')) {
    days = 14;
  } else if (norm.includes('1 thang') || norm.includes('mot thang') || /\/\s*thang\b|moi\s*thang|hang\s*thang/.test(norm)) {
    days = 30;
  } else {
    const slashDaysMatch = norm.match(/\/\s*(\d+)\s*ngay\b/);
    const daysMatch = slashDaysMatch || norm.match(/\b(\d+|muoi bon|muoi ba|muoi hai|muoi mot|muoi|chin|tam|bay|sau|nam|bon|ba|hai|mot)\s*(?:ngay|day)\b/);
    if (daysMatch) {
      days = parseCountToken(daysMatch[1], 1);
    }
  }

  const peopleMatch = norm.match(/\b(\d+|muoi|chin|tam|bay|sau|nam|bon|ba|hai|mot)\s*(?:nguoi|ban|khau phan)\b/);
  if (peopleMatch) {
    people = parseCountToken(peopleMatch[1], 1);
  }

  const isPerPersonPerDay =
    /\/\s*nguoi\s*\/\s*ngay/.test(norm) ||
    norm.includes('moi nguoi moi ngay') ||
    norm.includes('moi nguoi mot ngay') ||
    norm.includes('nguoi/ngay');
  const isPerDay =
    !isPerPersonPerDay &&
    (/\/\s*ngay\b/.test(norm) || norm.includes('moi ngay') || norm.includes('hang ngay'));
  const isPerMonth =
    /\/\s*thang\b/.test(norm) || norm.includes('moi thang') || norm.includes('hang thang');

  const trMatch = norm.match(/(\d+(?:[.,]\d+)?)\s*(?:tr|trieu)/);
  const kMatch = norm.match(/(\d+(?:[.,]\d+)?)\s*(?:k|nghin|ngan)/);
  const rawVndMatch = norm.match(/(\d{1,3}(?:\.\d{3})+|\d{4,9})\s*(?:d|vnd|dong)?/);

  if (trMatch) {
    rawAmount = Math.round(parseFloat(trMatch[1].replace(',', '.')) * 1000000);
  } else if (kMatch) {
    rawAmount = Math.round(parseFloat(kMatch[1].replace(',', '.')) * 1000);
  } else if (rawVndMatch) {
    rawAmount = parseInt(rawVndMatch[1].replace(/\./g, ''), 10);
  }

  if (days === 0) {
    if (norm.includes('thang')) days = 30;
    else if (norm.includes('tuan')) days = 7;
    else days = 1;
  }

  if (rawAmount === 0) {
    rawAmount = 50000;
  }

  let budget = rawAmount;
  if (isPerPersonPerDay) {
    budgetMode = 'PER_PERSON_PER_DAY';
    budget = rawAmount * people * days;
  } else if (isPerDay) {
    budgetMode = 'PER_DAY';
    budget = rawAmount * days;
  } else if (isPerMonth) {
    budgetMode = 'PER_MONTH';
    budget = days === 30 ? rawAmount : Math.round((rawAmount / 30) * days);
  }

  const periodLabel = isPerMonth && days === 30
    ? 'tháng'
    : days === 7
      ? 'tuần'
      : days === 1
        ? 'ngày'
        : `${days} ngày`;

  return { days, budget, rawAmount, people, budgetMode, periodLabel };
}

/**
 * Prepares Context, JEV Pre-Router, Tools & LLM Prompt
 */
export async function prepareChatPipeline({
  message,
  userId,
  sessionId,
  user = null,
  authExpired = false,
  clientTurnId = null,
  action = null,
  location = null,
  clock = null,
  onStatus = null
}) {
  const now = getNow(clock);
  const todayIso = getVnDateParts(now).isoDate;
  const effectiveSessionId = getChatSessionId(userId, sessionId);

  emitStatus(onStatus, {
    id: 'prepare-context',
    phase: 'thinking',
    label: 'Đang đọc ngữ cảnh và tùy chọn cá nhân',
    status: 'running'
  });

  const context = await buildContext({
    userId,
    sessionId: effectiveSessionId,
    rawSessionId: sessionId || null,
    currentMessage: message,
    user
  });
  // Run AI Memory Skill immediately so newly detected facts (e.g. "ăn chay ngày rằm", income, goals)
  // are saved and available in the current turn's prompt & profileContext.
  let newlySavedFacts = [];
  try {
    const skillRes = await runMemoryDetectionSkill({
      userId,
      sessionId: effectiveSessionId,
      message,
      existingProfile: context.profile,
      useLLM: true
    });
    newlySavedFacts = skillRes?.updatedFacts || [];
    for (const f of newlySavedFacts) {
      context.profile[f.key] = f.value;
    }
  } catch (err) {
    console.warn('[AI Memory Skill Error]:', err.message);
  }
  // Append current user message once AFTER reading recentTurns so llmMessages never duplicates it
  appendSessionTurn(effectiveSessionId, 'user', message);

  let userPronoun = context.profile.address_form || 'bạn';
  let botPronoun = context.profile.bot_form || (userPronoun === 'Anh' || userPronoun === 'Chị' ? 'em' : 'mình');

  const norm = stripVN(message);
  let richCards = null;
  let quickSuggestions = [];
  let systemDirective = '';

  // [2.2] Identity query ("tôi tên gì?") & Recommendation explanation ("vì sao gợi ý?")
  if (
    norm.includes('toi ten gi') ||
    norm.includes('minh ten gi') ||
    norm.includes('ten toi la gi') ||
    norm.includes('biet toi la ai')
  ) {
    const accountName = user?.fullName || null;
    const nickname = context.profile?.nickname || context.profile?.address_form || null;
    let reply = '';
    if (accountName && nickname && nickname !== accountName) {
      reply = `Tên tài khoản FoodSaver của bạn là **${accountName}** (và bạn thích mình gọi là **${nickname}**).`;
    } else if (accountName) {
      reply = `Bạn là **${accountName}** theo tài khoản FoodSaver đang đăng nhập.`;
    } else if (nickname) {
      reply = `Mình nhớ bạn muốn được gọi là **${nickname}** (bạn chưa đăng nhập tài khoản chính thức).`;
    } else {
      reply = authExpired
        ? 'Phiên đăng nhập của bạn đã hết hạn nên mình chưa đọc được tên tài khoản. Bạn vui lòng đăng nhập lại hoặc cho mình biết tên gọi nhé!'
        : 'Hiện mình chưa có tên của bạn (bạn đang dùng chế độ khách). Bạn muốn mình gọi bạn là gì nhé?';
    }
    return {
      systemPrompt: '',
      llmMessages: [],
      intent: 'PROFILE_QUERY',
      directReply: reply,
      richCards: authExpired ? { type: 'auth_required', data: { authExpired: true, message: reply } } : null,
      quickSuggestions: accountName ? ['Tìm suất giải cứu gần tôi', 'Lên thực đơn 3 ngày'] : ['Gọi tôi là Minh nhé'],
      context,
      effectiveSessionId
    };
  }

  if (norm.includes('vi sao goi y') || norm.includes('tai sao goi y') || norm.includes('ly do goi y')) {
    const purchaseState = getSessionState(effectiveSessionId, 'purchaseState');
    const lastCards = purchaseState?.lastCards || [];
    const reasons = [];
    if (lastCards.length > 0) {
      const first = lastCards[0];
      reasons.push(`Món **${first.title}** (${first.partnerName}) khớp ngân sách **${formatVND(first.totalPayable)}**`);
      if (first.distanceKm !== undefined) reasons.push(`khoảng cách gần bạn (~${first.distanceKm} km)`);
      if (Array.isArray(first.reasonChips) && first.reasonChips.length > 0) {
        reasons.push(first.reasonChips.map((c) => c.text).join(', '));
      }
    }
    if (context.inferredSignals?.inferred_category) {
      reasons.push(
        `thói quen từ **${context.inferredSignals.inferred_category.sampleCount} đơn hoàn tất** ở nhóm **${context.inferredSignals.inferred_category.value}**`
      );
    }
    if (context.profile?.dietary_goal) {
      reasons.push(`mục tiêu ăn uống bạn đã khai (**${context.profile.dietary_goal}**)`);
    }
    if (Array.isArray(context.profile?.allergens) && context.profile.allergens.length > 0) {
      reasons.push(`đã lọc dị ứng bạn khai (${context.profile.allergens.join(', ')})`);
    }
    const explainText =
      reasons.length > 0
        ? `Mình gợi ý dựa trên các dữ liệu thật sau: ${reasons.join('; ')}.`
        : 'Hiện chưa có đủ dữ liệu cá nhân hay lượt gợi ý trước đó để giải thích; mình đang dùng xếp hạng trung tính theo khoảng cách và độ cận hạn.';
    return {
      systemPrompt: '',
      llmMessages: [],
      intent: 'RECOMMENDATION_EXPLAIN',
      directReply: explainText,
      richCards: null,
      quickSuggestions: ['Tìm suất giải cứu gần tôi', 'Xem bộ nhớ của tôi'],
      context,
      effectiveSessionId
    };
  }

  // Resolve user location early (includes saved preferred_area from memory)
  const resolvedLoc = resolveChatLocation({
    message,
    requestLocation: location,
    sessionConfirmedLocation: getSessionState(effectiveSessionId, 'confirmedLocation'),
    profileFacts: context.profile
  });

  emitStatus(onStatus, {
    id: 'prepare-context',
    phase: 'thinking',
    label: 'Đang đọc ngữ cảnh và tùy chọn cá nhân',
    detail: resolvedLoc?.status === 'RESOLVED' ? `Vị trí: ${resolvedLoc.address}` : undefined,
    status: 'done'
  });

  // [2.5] Condition-Based Rescue Purchase Assistant (strict transactional/constraint queries)
  const existingPurchaseState = getSessionState(effectiveSessionId, 'purchaseState');
  const hasStrictPurchaseModifiers =
    /(\d+\s*(k|nghin|ngan|tr|trieu|d|vnd|phan|suat|hop|nguoi)|duoi\s*\d|toi da\s*\d|chon\s*(mon|the|lua chon)|dat giup|dat luon|chot don|co chac|di ung|noi len|mo rong ban kinh|chap nhan muc|co gi khac)/i.test(norm);
  const hasGroqKey = Boolean(
    env.deepseek?.apiKey ||
    process.env.DEEPSEEK_API_KEY ||
    env.groq?.apiKey ||
    process.env.GROQ_API_KEY
  );

  if (
    isRescuePurchaseQuery(message, Boolean(existingPurchaseState)) &&
    (hasStrictPurchaseModifiers || !hasGroqKey)
  ) {
    const purchaseRes = await handleRescuePurchaseFlow({
      message,
      userId,
      sessionId: effectiveSessionId,
      user,
      location,
      sessionState: { purchaseState: existingPurchaseState },
      now
    });
    setSessionState(effectiveSessionId, 'purchaseState', purchaseRes.nextPurchaseState);
    return {
      systemPrompt: '',
      llmMessages: [],
      intent: purchaseRes.intent,
      directReply: purchaseRes.replyText,
      richCards: purchaseRes.richCards,
      quickSuggestions: purchaseRes.quickSuggestions,
      context,
      effectiveSessionId
    };
  }

  // [3] JEV Pre-Router: Intent Classification
  const routerDecision = await executeJev('pre_router', { message });
  let intent = routerDecision.decision;

  // ══════════════════════════════════════════════════════════════
  // FLOW 1: CALENDAR ACTIONS (Read, Conflict Check, Write to DB)
  // ══════════════════════════════════════════════════════════════
  const hasProposedMenu = Boolean(getSessionState(effectiveSessionId, 'proposedMenu'));
  const isAffirmative =
    norm === 'co' ||
    norm === 'co nha' ||
    norm === 'co nhe' ||
    norm === 'co chu' ||
    norm === 'ok' ||
    norm === 'oke' ||
    norm === 'dong y' ||
    norm === 'duoc' ||
    norm === 'duoc nha' ||
    norm === 'luu di' ||
    norm === 'luu vao' ||
    norm === 'luu lai' ||
    norm === 'ap dung' ||
    norm === 'ap dung ngay' ||
    norm === 'yes';

  const isDecline =
    norm === 'khong' ||
    norm === 'khong nha' ||
    norm === 'khong nhe' ||
    norm === 'thoi' ||
    norm === 'doi mon' ||
    norm === 'khong can';

  const isActionApply = action?.type === 'apply_meal_plan';
  const isCalendarAction =
    isActionApply ||
    norm === 'ap dung' ||
    norm === 'ap dung ngay' ||
    (hasProposedMenu && isAffirmative) ||
    norm.includes('ap dung vao lich') ||
    norm.includes('ap dung lich') ||
    norm.includes('thay the vao lich') ||
    norm.includes('luu vao lich') ||
    norm.includes('ghi vao lich') ||
    norm.includes('thay the toan bo') ||
    norm.includes('thay toan bo') ||
    norm.includes('chi thay the') ||
    norm.includes('chi doi') ||
    norm.includes('chi them') ||
    norm.includes('giu nguyen lich');

  if (isCalendarAction) {
    intent = 'WRITE_CALENDAR';
    const proposedMenuState = getSessionState(effectiveSessionId, 'proposedMenu');
    const defaultTomorrow = addDaysToIsoDate(todayIso, 1);
    const targetDate =
      resolveDateFromText(message, clock) ||
      proposedMenuState?.startDate ||
      getSessionState(effectiveSessionId, 'targetDate') ||
      defaultTomorrow;
    setSessionState(effectiveSessionId, 'targetDate', targetDate);

    // Kiểm tra định danh: Khách vãng lai hoặc token hết hạn không được ghi vào Lịch ăn cá nhân
    if (!userId) {
      systemDirective = authExpired
        ? `[JEV Calendar Action Directives]:
- Phiên đăng nhập của ${userPronoun} đã hết hạn khi thực hiện lưu lịch ăn.
- Thông báo nhẹ nhàng để ${userPronoun} đăng nhập lại; đề xuất thực đơn hiện tại vẫn được giữ nguyên cho tài khoản của ${userPronoun}.`
        : `[JEV Calendar Action Directives]:
- Người dùng yêu cầu lưu thực đơn vào Lịch ăn nhưng hiện tại đang ở CHẾ ĐỘ KHÁCH (chưa đăng nhập).
- Nhẹ nhàng giải thích rằng để lưu thực đơn vào Lịch ăn tháng cá nhân và đồng bộ danh sách đi chợ, ${userPronoun} cần đăng nhập tài khoản FoodSaver.
- Mời ${userPronoun} đăng nhập để sử dụng tính năng đồng bộ lịch ăn.`;

      richCards = {
        type: 'auth_required',
        data: {
          authExpired,
          message: authExpired
            ? 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại để tiếp tục lưu thực đơn vào lịch của bạn.'
            : 'Vui lòng đăng nhập tài khoản FoodSaver để lưu thực đơn vào Lịch ăn cá nhân của bạn.',
          returnUrl: '/meal-planner/chat'
        }
      };

      quickSuggestions = [
        'Đăng nhập ngay',
        'Đổi món khác',
        'Xem danh sách nguyên liệu đi chợ'
      ];
    } else {
      // Đã đăng nhập: Tra bản nháp bền vững theo action.proposalId hoặc sessionId
      const isKeepOld = norm.includes('giu nguyen') || norm.includes('khong thay doi');
      if (isKeepOld) {
        const nextDayAfterTarget = formatIsoDateVN(addDaysToIsoDate(targetDate, 1));
        return {
          systemPrompt: '',
          llmMessages: [],
          intent: 'WRITE_CALENDAR',
          directReply: `Đã giữ nguyên lịch ăn hiện có cho ngày ${formatDateVN(targetDate)} nhé ${userPronoun}!`,
          richCards: null,
          quickSuggestions: [`Lên thực đơn ngày ${nextDayAfterTarget}`, 'Tìm quán giải cứu gần tôi'],
          context,
          effectiveSessionId
        };
      }

      let dbProposal = null;
      try {
        if (action?.proposalId) {
          dbProposal = await prisma.mealPlanProposal.findFirst({
            where: {
              id: action.proposalId,
              OR: [{ userId }, { sessionId: effectiveSessionId }]
            }
          });
        } else {
          dbProposal = await prisma.mealPlanProposal.findFirst({
            where: {
              OR: [
                { sessionId: effectiveSessionId },
                { userId, status: 'DRAFT' }
              ]
            },
            orderBy: { updatedAt: 'desc' }
          });
        }
      } catch (err) {
        console.error('[Lookup MealPlanProposal Error]:', err.message);
        dbProposal = null;
      }

      if (dbProposal && dbProposal.status === 'SUPERSEDED') {
        let latestDraft = null;
        try {
          latestDraft = await prisma.mealPlanProposal.findFirst({
            where: { sessionId: effectiveSessionId, status: { in: ['DRAFT', 'APPLIED'] } },
            orderBy: { updatedAt: 'desc' }
          });
        } catch {}
        return {
          systemPrompt: '',
          llmMessages: [],
          intent: 'WRITE_CALENDAR_SUPERSEDED',
          directReply: latestDraft
            ? `Thẻ đề xuất bạn vừa bấm đã được thay thế bởi phiên bản mới (v${latestDraft.version}, từ ${formatDateVN(latestDraft.startDate)} đến ${formatDateVN(latestDraft.endDate)}). Bạn hãy xem lại phiên bản mới nhất trước khi áp dụng nhé.`
            : 'Đề xuất thực đơn này đã hết hiệu lực. Bạn vui lòng tạo một thực đơn mới để áp dụng nhé.',
          richCards: latestDraft
            ? {
                type: 'schedule_preview',
                data: {
                  proposalId: latestDraft.id,
                  version: latestDraft.version,
                  startDate: latestDraft.startDate,
                  endDate: latestDraft.endDate,
                  days: latestDraft.days,
                  people: latestDraft.people,
                  budget: latestDraft.budget,
                  actualTotalCost: latestDraft.actualTotalCost,
                  schedule: latestDraft.slotsData
                }
              }
            : null,
          quickSuggestions: latestDraft ? ['Áp dụng'] : ['Lên thực đơn 3 ngày 150k'],
          context,
          effectiveSessionId
        };
      }

      const sessionMenu = getSessionState(effectiveSessionId, 'proposedMenu');
      const proposalId = dbProposal?.id || sessionMenu?.proposalId;
      const proposalVersion = action?.version || dbProposal?.version || sessionMenu?.version || 1;
      const proposalSchedule =
        (Array.isArray(dbProposal?.slotsData) ? dbProposal.slotsData : null) ||
        (Array.isArray(sessionMenu?.schedule) ? sessionMenu.schedule : null);

      if (!proposalId || !proposalSchedule || proposalSchedule.length === 0) {
        return {
          systemPrompt: '',
          llmMessages: [],
          intent: 'WRITE_CALENDAR_MISSING_PROPOSAL',
          directReply: `Hiện mình chưa thấy bản nháp thực đơn nào đang chờ áp dụng. Bạn hãy nhắn yêu cầu (VD: "Lên thực đơn 3 ngày 150k") để mình tạo trước rồi lưu vào lịch nhé!`,
          richCards: null,
          quickSuggestions: ['Lên thực đơn 3 ngày 150k', 'Tìm suất giải cứu gần tôi'],
          context,
          effectiveSessionId
        };
      }

      const isConfirmedAll =
        norm.includes('thay the toan bo') ||
        norm.includes('thay toan bo') ||
        norm.includes('dong y thay') ||
        norm.includes('thay het');

      let applyResult;
      try {
        applyResult = await MealPlanService.applyProposalBatch({
          userId,
          proposalId,
          version: proposalVersion,
          schedule: proposalSchedule,
          resolutions: action?.resolutions || {},
          replaceAll: isConfirmedAll
        });
      } catch (err) {
        console.error('[WRITE_CALENDAR applyProposalBatch Error]:', err);
        return {
          systemPrompt: '',
          llmMessages: [],
          intent: 'WRITE_CALENDAR_ERROR',
          directReply: 'Hệ thống đang bận khi cập nhật lịch ăn. Bản nháp của bạn vẫn được giữ nguyên, bạn vui lòng bấm thử lại nhé!',
          richCards: null,
          quickSuggestions: ['Áp dụng'],
          context,
          effectiveSessionId
        };
      }

      if (applyResult.status === 'CONFLICT') {
        const conflictLines = applyResult.conflicts
          .slice(0, 6)
          .map(
            (c) =>
              `- **${formatDateVN(c.date)} (${c.slot === 'breakfast' ? 'Sáng' : c.slot === 'lunch' ? 'Trưa' : 'Tối'})**: Đang có **${c.existingMeal}** → Đề xuất mới: **${c.proposedMeal}**`
          )
          .join('\n');

        return {
          systemPrompt: '',
          llmMessages: [],
          intent: 'WRITE_CALENDAR_CONFLICT',
          directReply: `Phát hiện **${applyResult.conflicts.length} bữa bị trùng** trong lịch hiện có của bạn (các bữa trống vẫn được giữ nguyên chờ xác nhận):\n${conflictLines}\nBạn chọn **Giữ** hoặc **Thay thế** cho từng bữa bên dưới nhé!`,
          richCards: {
            type: 'calendar_conflict',
            data: {
              proposalId,
              version: proposalVersion,
              date: proposalSchedule[0]?.date,
              formattedDate: formatDateVN(proposalSchedule[0]?.date),
              conflicts: applyResult.conflicts
            }
          },
          quickSuggestions: ['Thay thế toàn bộ', 'Giữ nguyên lịch cũ'],
          context,
          effectiveSessionId
        };
      }

      const receipt = applyResult.receipt;
      const calendarUrl = `/meal-planner/calendar?date=${receipt.startDate}`;
      richCards = {
        type: 'calendar_applied',
        data: {
          ...receipt,
          date: receipt.startDate,
          formattedDate: formatDateVN(receipt.startDate),
          appliedCount: receipt.writtenCount,
          calendarUrl
        }
      };

      const replayNote = applyResult.idempotentReplay ? ' (lịch ăn trước đó đã được giữ nguyên)' : '';
      return {
        systemPrompt: '',
        llmMessages: [],
        intent: 'WRITE_CALENDAR',
        directReply: `Đã áp dụng thực đơn vào Lịch ăn tháng${replayNote}: **${receipt.writtenCount} bữa đã ghi**, **${receipt.keptCount} bữa giữ nguyên** (từ **${formatDateVN(receipt.startDate)}** đến **${formatDateVN(receipt.endDate)}**). Bấm nút bên dưới để mở đúng tuần lịch vừa lưu nhé!`,
        richCards,
        quickSuggestions: ['Mở xem Lịch ăn tháng', 'Tìm suất giải cứu gần tôi'],
        context,
        effectiveSessionId
      };
    }
  }

  // ══════════════════════════════════════════════════════════════
  // FLOW 1.5: DECLINE PROPOSAL / CHANGE DISHES
  // ══════════════════════════════════════════════════════════════
  else if (hasProposedMenu && isDecline) {
    intent = 'DECLINE_PROPOSAL';
    systemDirective = `[JEV Directives]: ${userPronoun} vừa từ chối lưu thực đơn vào lịch ("${message}").
- Vui vẻ, nhẹ nhàng xác nhận rằng mình chưa lưu vào lịch.
- Hỏi ${userPronoun} muốn đổi bữa nào (sáng, trưa hay tối) hoặc có khẩu vị nào khác không (thích ăn cá, thịt heo, món canh thanh mát hay món xào...).
- Đưa ra các gợi ý thay thế bên dưới để ${userPronoun} dễ chọn.`;

    quickSuggestions = [
      'Đổi món bữa trưa',
      'Đổi món bữa tối',
      'Gợi ý thực đơn món mặn',
      'Tự chọn món ăn khác'
    ];
  }

  // ══════════════════════════════════════════════════════════════
  // FLOW 2: MEAL PLAN & QUESTION ENGINE (Clarification if missing info)
  // ══════════════════════════════════════════════════════════════
  else if (
    norm.includes('an chay') ||
    norm.includes('thuc don') ||
    norm.includes('len thuc don') ||
    norm.includes('ke hoach an') ||
    norm.includes('50k') ||
    norm.includes('100k') ||
    norm.includes('tu nau') ||
    norm.includes('dat mon') ||
    (!hasGroqKey && (norm.includes('nau gi') || norm.includes('an gi')))
  ) {
    intent = 'MEAL_PLAN_BUDGET';
    if (norm.includes('chay') || norm.includes('an chay')) {
      setSessionState(effectiveSessionId, 'isVegetarian', true);
    }
    const targetDate = resolveDateFromText(message, clock) || addDaysToIsoDate(todayIso, 1);
    setSessionState(effectiveSessionId, 'targetDate', targetDate);

    const hasBudget = /(\d+)\s*(k|nghin|ngan|tr|trieu|d|vnd|dong)/i.test(norm) || norm.includes('tiet kiem') || norm.includes('gia re');
    const hasCookingPref = norm.includes('tu nau') || norm.includes('nau tai nha') || norm.includes('mua ngoai') || norm.includes('dat ship') || norm.includes('an quan');

    // Missing critical info -> Trigger Question Engine!
    if (!hasBudget && !hasCookingPref && (norm.includes('an chay') || norm.includes('thuc don'))) {
      systemDirective = `[JEV Question Engine Directives]:
- Người dùng yêu cầu lên thực đơn (ví dụ: ăn chay cho ngày ${formatDateVN(targetDate)}) nhưng CHƯA nêu ngân sách và CHƯA nêu hình thức (tự nấu tại nhà hay mua quán/đặt ship).
- Tuyệt đối không phỏng đoán bừa mức tiền hoặc áp đặt món kỳ quặc.
- Hãy chủ động hỏi nhẹ nhàng, thân thiện để làm rõ 2 ý:
  1. ${userPronoun} dự định chi ngân sách khoảng bao nhiêu và cho mấy ngày/mấy người?
  2. ${userPronoun} thích tự nấu ăn tại nhà hay đặt món bên ngoài quán giao tận nơi?
- Giới thiệu các phương án lựa chọn nhanh bên dưới để ${userPronoun} tiện bấm chọn.`;

      quickSuggestions = [
        'Tự nấu tại nhà tiết kiệm (~40k/ngày)',
        'Lên thực đơn 3 ngày 150k cho 1 người',
        'Đặt món chay quán giao (~60k - 80k)'
      ];
    } else {
      // Info is sufficient -> Parse days, people, budgetMode & allergens!
      const parsed = parseBudgetAndDays(message);
      let budget = parsed.budget;
      if (!/(\d+)\s*(?:k|nghin|ngan|tr|trieu|d|vnd|dong)/i.test(norm)) {
        if (norm.includes('tiet kiem')) budget = 40000 * parsed.days * parsed.people;
        else if (norm.includes('quan giao') || norm.includes('mua ngoai')) budget = 75000 * parsed.days * parsed.people;
      }

      const dietaryGoalNorm = stripVN(context.profile.dietary_goal || '');
      const isFullTimeVegProfile =
        dietaryGoalNorm.includes('an chay') &&
        !dietaryGoalNorm.includes('an man') &&
        !dietaryGoalNorm.includes('chi an chay');
      const isVegetarian =
        norm.includes('chay') ||
        isFullTimeVegProfile ||
        Boolean(getSessionState(effectiveSessionId, 'isVegetarian'));
      const isHomeCooking = !norm.includes('quan giao') && !norm.includes('mua ngoai') && !norm.includes('dat ship');
      const excludeAllergens = Array.isArray(context.profile?.allergens) ? context.profile.allergens : [];

      emitStatus(onStatus, {
        id: 'generate-meal-schedule',
        phase: 'tool_call',
        toolName: 'generate_meal_schedule',
        label: 'Đang lập lịch thực đơn theo ngân sách',
        detail: `${parsed.days} ngày · ${parsed.people} người${budget > 0 ? ` · ${formatVND(budget)}` : ''}`,
        status: 'running'
      });

      const schedule = await generateMealSchedule({
        days: parsed.days,
        budget,
        people: parsed.people,
        startDate: targetDate,
        isVegetarian,
        isHomeCooking,
        excludeAllergens,
        periodLabel: parsed.periodLabel,
        clock: now
      });

      emitStatus(onStatus, {
        id: 'generate-meal-schedule',
        phase: 'tool_call',
        toolName: 'generate_meal_schedule',
        label: 'Lập lịch thực đơn theo ngân sách',
        detail: schedule.feasible
          ? `${schedule.days} ngày · Tổng ${formatVND(schedule.actualTotalCost)}`
          : 'Ngân sách chưa đủ cho số ngày yêu cầu',
        status: 'done'
      });

      if (!schedule.feasible) {
        intent = 'MEAL_PLAN_INFEASIBLE';
        const replyMsg =
          schedule.reason === 'INSUFFICIENT_BUDGET'
            ? `Với **${schedule.days} ngày** cho **${schedule.people} người** (${schedule.days * schedule.people * 3} phần bữa), ngân sách **${formatVND(schedule.budget)}** chưa đủ để xếp đủ thực đơn an toàn (chi phí tối thiểu ước tính từ công thức hiện có là **${formatVND(schedule.minRequiredBudget)}**, còn thiếu **${formatVND(schedule.shortage)}**). Bạn muốn tăng ngân sách, giảm số ngày hay chọn ít bữa hơn mỗi ngày?`
            : 'Hiện chưa tìm được công thức phù hợp với toàn bộ điều kiện ăn kiêng / dị ứng của bạn. Bạn muốn nới điều kiện nào để mình thử lại?';

        richCards = {
          type: 'meal_plan_infeasible',
          data: schedule
        };
        quickSuggestions = [
          schedule.minRequiredBudget
            ? `Tăng ngân sách lên ${Math.ceil(schedule.minRequiredBudget / 1000)}k`
            : 'Giảm số ngày xuống 3 ngày',
          'Chỉ lên bữa trưa & tối'
        ];
        return {
          systemPrompt: '',
          llmMessages: [],
          intent,
          directReply: replyMsg,
          richCards,
          quickSuggestions,
          context,
          effectiveSessionId
        };
      }

      let proposalId = `prop_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      try {
        await prisma.mealPlanProposal.updateMany({
          where: { sessionId: effectiveSessionId, status: 'DRAFT' },
          data: { status: 'SUPERSEDED' }
        });
        const createdProp = await prisma.mealPlanProposal.create({
          data: {
            id: proposalId,
            userId: userId || null,
            sessionId: effectiveSessionId,
            version: 1,
            startDate: schedule.startDate,
            endDate: schedule.endDate,
            days: schedule.days,
            people: schedule.people,
            budget: schedule.budget,
            actualTotalCost: schedule.actualTotalCost,
            slotsData: schedule.schedule,
            status: 'DRAFT'
          }
        });
        proposalId = createdProp.id;
      } catch {
        // Best-effort DB persistence when running without live DB
      }

      const proposalData = {
        proposalId,
        version: 1,
        title: schedule.title,
        periodLabel: schedule.periodLabel,
        budgetBadge: schedule.budgetBadge,
        budgetSummary: schedule.budgetSummary,
        dailyCost: schedule.dailyCost,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        days: schedule.days,
        people: schedule.people,
        budget: schedule.budget,
        actualTotalCost: schedule.actualTotalCost,
        schedule: schedule.schedule
      };

      const firstDaySlots = schedule.schedule[0].slots;
      const formattedSlots = {
        breakfast: firstDaySlots.breakfast ? { ...firstDaySlots.breakfast, slot: 'breakfast', meal: firstDaySlots.breakfast.name } : null,
        lunch: firstDaySlots.lunch ? { ...firstDaySlots.lunch, slot: 'lunch', meal: firstDaySlots.lunch.name } : null,
        dinner: firstDaySlots.dinner ? { ...firstDaySlots.dinner, slot: 'dinner', meal: firstDaySlots.dinner.name } : null
      };
      setSessionState(effectiveSessionId, 'proposedMenu', { ...formattedSlots, ...proposalData });
      setSessionState(effectiveSessionId, 'proposedDate', schedule.startDate);
      setSessionState(effectiveSessionId, 'targetDate', schedule.startDate);

      const previewDaysText = schedule.schedule
        .slice(0, 7)
        .map(
          (d) =>
            `Ngày ${d.day} (${formatDateVN(d.date)}): Sáng ${d.slots.breakfast?.name} (${formatVND(d.slots.breakfast?.cost)}), Trưa ${d.slots.lunch?.name} (${formatVND(d.slots.lunch?.cost)}), Tối ${d.slots.dinner?.name} (${formatVND(d.slots.dinner?.cost)}) — Tổng ngày: ${formatVND(d.dayTotalCost)}`
        )
        .join('\n');

      systemDirective = `[JEV Meal Plan Directives]:
- Đã tạo thực đơn ${schedule.days} ngày cho ${schedule.people} người (từ ${formatDateVN(schedule.startDate)} đến ${formatDateVN(schedule.endDate)}, tổng chi phí thực tế ${formatVND(schedule.actualTotalCost)} / ngân sách ${formatVND(schedule.budget)}):
${previewDaysText}
- QUY TẮC: Trình bày đúng tên món và đúng số tiền từng bữa / tổng chi phí như dữ liệu hệ thống ở trên (không tự bịa hay chia lại giá). Cuối cùng hỏi ${userPronoun} có muốn bấm **Lưu vào lịch ăn** hoặc nhắn "áp dụng" để lưu vào Lịch ăn từ ngày ${formatDateVN(schedule.startDate)} không.`;

      richCards = {
        type: 'schedule_preview',
        data: { ...schedule, proposalId, version: 1 }
      };

      quickSuggestions = [
        'Áp dụng',
        'Đổi bữa trưa ngày thứ nhất',
        'Xem danh sách nguyên liệu đi chợ'
      ];
    }
  }

  // ══════════════════════════════════════════════════════════════
  // FLOW 3: PROFILE UPDATE & ADDRESS FORM
  // ══════════════════════════════════════════════════════════════
  else if (
    norm.includes('xung ho') ||
    norm.includes('anh em') ||
    norm.includes('chi em') ||
    norm.includes('ban minh') ||
    norm.includes('em anh')
  ) {
    intent = 'PROFILE_UPDATE';
    if (norm.includes('anh em') || norm.includes('anh - em') || norm.includes('goi anh') || norm.includes('xung ho anh')) {
      userPronoun = 'Anh';
      botPronoun = 'em';
    } else if (norm.includes('chi em') || norm.includes('chi - em') || norm.includes('goi chi') || norm.includes('xung ho chi')) {
      userPronoun = 'Chị';
      botPronoun = 'em';
    } else if (norm.includes('ban minh') || norm.includes('ban - minh') || norm.includes('goi ban') || norm.includes('xung ho ban')) {
      userPronoun = 'Bạn';
      botPronoun = 'mình';
    } else if (norm.includes('em anh') || norm.includes('em - anh')) {
      userPronoun = 'Em';
      botPronoun = 'anh';
    }

    saveUserFact(context.userId, 'address_form', userPronoun, null, userId);
    saveUserFact(context.userId, 'bot_form', botPronoun, null, userId);
    context.profile.address_form = userPronoun;
    context.profile.bot_form = botPronoun;

    systemDirective = `[JEV Profile Update Directives]:
- Người dùng vừa chọn cách xưng hô: Gọi người dùng là "${userPronoun}" và tự xưng là "${botPronoun}".
- Xác nhận vui vẻ, thân thiện rằng ${botPronoun} đã lưu vào bộ nhớ cá nhân hóa và sẵn sàng hỗ trợ ${userPronoun}.`;

    quickSuggestions = [
      'Ăn 50K/ngày đủ chất không?',
      'Kế hoạch chi tiêu 1.5 triệu/tháng',
      'Tạo thực đơn ăn chay ngày mai'
    ];
  }

  // ══════════════════════════════════════════════════════════════
  // FLOW 2.5: IMMEDIATE HUNGER / QUICK MEAL RELIEF
  // ══════════════════════════════════════════════════════════════
  else if (intent === 'HUNGRY_IMMEDIATE' || norm.includes('doi qua') || norm.includes('doi bung') || norm.includes('doi roi') || norm.includes('them an')) {
    intent = 'HUNGRY_IMMEDIATE';
    const dealsRes = await searchRescueDeals({
      maxPrice: 40000,
      limit: 3,
      resolvedLocation: resolvedLoc,
      existingProfile: context.profile,
      sessionId: effectiveSessionId
    });
    const deals = dealsRes?.exactMatches?.length > 0 ? dealsRes.exactMatches : (dealsRes?.widerOptions || []);
    if (deals.length > 0) {
      richCards = {
        type: 'deals_list',
        data: deals
      };
    }

    systemDirective = `Người dùng đang đói ("${message}"). Hãy đồng cảm tự nhiên, gợi ý nhanh món dễ làm hoặc các suất giải cứu gần họ (dùng tool nếu cần tìm thêm). Không ép ăn chay trừ khi hồ sơ/yêu cầu có ăn chay.`;

    quickSuggestions = [
      'Săn deal giải cứu gần tôi',
      'Món nấu nhanh dưới 10 phút',
      'Ăn gì dưới 30k'
    ];
  }

  // ══════════════════════════════════════════════════════════════
  // FLOW 4: RESCUE DEALS SEARCH (Agent-First when LLM available, deterministic fallback offline)
  // ══════════════════════════════════════════════════════════════
  else if (
    norm.includes('giai cuu') ||
    norm.includes('can date') ||
    norm.includes('gio vang') ||
    norm.includes('giam gia') ||
    norm.includes('deal')
  ) {
    if (!hasGroqKey) {
      const purchaseRes = await handleRescuePurchaseFlow({
        message,
        userId,
        sessionId: effectiveSessionId,
        user,
        location,
        sessionState: { purchaseState: existingPurchaseState },
        now
      });
      setSessionState(effectiveSessionId, 'purchaseState', purchaseRes.nextPurchaseState);
      return {
        systemPrompt: '',
        llmMessages: [],
        intent: purchaseRes.intent,
        directReply: purchaseRes.replyText,
        richCards: purchaseRes.richCards,
        quickSuggestions: purchaseRes.quickSuggestions,
        context,
        effectiveSessionId
      };
    }
    intent = 'RESCUE_DEALS_AGENT';
    systemDirective = `Người dùng đang muốn tìm suất ăn giải cứu ("${message}"). Hãy chủ động dùng tool \`search_rescue_deals\` với khu vực đã biết (nếu chưa có thì mới hỏi hoặc dùng \`set_search_location\`). Nếu có quán tương tác cao/đánh giá tốt hãy khuyên thử; nếu gần chưa có mà \`widerOptions\` có món thì gợi ý mở rộng phạm vi tự nhiên.`;
    quickSuggestions = [
      'Mở rộng bán kính tìm kiếm',
      'Lên thực đơn ngày mai',
      'Xem bộ nhớ của tôi'
    ];
  }

  // ══════════════════════════════════════════════════════════════
  // FLOW 5: CHITCHAT & GENERAL QA
  // ══════════════════════════════════════════════════════════════
  else if (norm === 'chao' || norm === 'hello' || norm === 'hi' || norm === 'chao ban' || norm.includes('cam on')) {
    intent = 'CHITCHAT';
    systemDirective = `[JEV Directives]: Người dùng đang chào hỏi hoặc cảm ơn. Chào lại ${userPronoun} thật tươi vui, ấm áp, giới thiệu ${botPronoun} là Trợ lý Dinh dưỡng & Tài chính FoodSaver và gợi ý 1 câu hỏi thú vị.`;
    quickSuggestions = [
      'Ăn 50K/ngày đủ chất không?',
      'Tạo thực đơn ăn chay ngày mai',
      'Có món gì giải cứu gần tôi?'
    ];
  } else {
    intent = 'QA_INFO';

    const recentFoodTopic = (context.recentTurns || []).some((t) =>
      /\b(an|mon|thuc don|bua|com|giai cuu|can date|ngan sach|chi tieu|tiet kiem|quan|suat|50k|100k|300k)\b/i.test(
        stripVN(String(t.content || ''))
      )
    );
    const needsFoodGrounding =
      /\b(an|mon|thuc don|bua|com|chao|pho|bun|banh|di cho|nguyen lieu|nau|quan|giai cuu|can date|ngan sach|chi tieu|tiet kiem|re|kcal|calo|dinh duong|50k|100k|200k|300k|50\.000|100\.000|trieu|nguoi)\b/i.test(
        norm
      ) || recentFoodTopic;

    let preGroundedContext = '';
    if (needsFoodGrounding) {
      const parsedBudgetInfo = parseBudgetAndDays(message);
      const isVegAsk =
        norm.includes('chay') ||
        stripVN(context.profile?.dietary_goal || '').includes('an chay');
      const maxBudgetFilter =
        parsedBudgetInfo.budget > 0 && parsedBudgetInfo.budget <= 200000
          ? parsedBudgetInfo.budget
          : 0;

      emitStatus(onStatus, {
        id: 'ground-deals',
        phase: 'tool_call',
        toolName: 'search_marketplace_products',
        label: 'Đang tìm món đang mở bán trên FoodSaver',
        detail: resolvedLoc?.address ? `Khu vực: ${resolvedLoc.address}` : 'Quét toàn sàn',
        status: 'running'
      });

      let deals = [];
      let areaNote = '';
      try {
        const rescueRes = await searchRescueDeals({
          maxPrice: maxBudgetFilter,
          limit: 6,
          isVegetarian: isVegAsk,
          resolvedLocation: resolvedLoc,
          existingProfile: context.profile,
          sessionId: effectiveSessionId
        });
        deals =
          rescueRes?.exactMatches?.length > 0
            ? rescueRes.exactMatches
            : rescueRes?.widerOptions || [];
        if (rescueRes?.searchedArea) areaNote = rescueRes.searchedArea;
      } catch {
        deals = [];
      }

      // Fallback to active platform deals nationwide when guest location isn't resolved yet
      if (deals.length === 0) {
        try {
          const baseWhere = {
            status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
            quantity: { gt: 0 },
            expiryAt: { gt: new Date() },
            ...(isVegAsk ? { isVegetarianVerified: true } : {}),
            partner: { verificationStatus: 'VERIFIED', isSuspended: false, isOpen: true }
          };
          let rows = await prisma.listing.findMany({
            where: {
              ...baseWhere,
              ...(maxBudgetFilter > 0 ? { discountPrice: { lte: maxBudgetFilter } } : {})
            },
            take: 6,
            orderBy: { discountPrice: 'asc' },
            include: {
              partner: { select: { id: true, businessName: true, address: true } },
              branch: { select: { id: true, branchName: true, address: true } }
            }
          });
          if (rows.length === 0 && maxBudgetFilter > 0) {
            rows = await prisma.listing.findMany({
              where: baseWhere,
              take: 6,
              orderBy: { discountPrice: 'asc' },
              include: {
                partner: { select: { id: true, businessName: true, address: true } },
                branch: { select: { id: true, branchName: true, address: true } }
              }
            });
          }
          deals = rows.map((l) => {
            const orig = Number(l.originalPrice || 0);
            const disc = Number(l.discountPrice || 0);
            return {
              id: l.id,
              partnerId: l.partnerId,
              title: l.title,
              category: l.category,
              originalPrice: orig,
              discountPrice: disc,
              totalPayable: disc,
              discountPercent: orig > 0 ? Math.round(((orig - disc) / orig) * 100) : 0,
              quantity: l.quantity,
              partnerName: l.branch?.branchName
                ? `${l.partner?.businessName} (${l.branch.branchName})`
                : l.partner?.businessName || 'Đối tác FoodSaver',
              address: l.pickupAddress || l.branch?.address || l.partner?.address || '',
              images: Array.isArray(l.imageUrls) ? l.imageUrls : [],
              pickupStartTime: l.pickupStartTime,
              pickupEndTime: l.pickupEndTime,
              distanceKm: null,
              isVegetarianVerified: l.isVegetarianVerified,
              partnerRating: 0,
              partnerTotalReviews: 0,
              partnerFollowers: 0,
              completedOrders: 0,
              isHighEngagement: false,
              checkoutUrl: `/checkout/${l.id}`
            };
          });
        } catch {
          deals = [];
        }
      }

      emitStatus(onStatus, {
        id: 'ground-deals',
        phase: 'tool_call',
        toolName: 'search_marketplace_products',
        label: 'Tìm món đang mở bán trên FoodSaver',
        detail: deals.length > 0 ? `Tìm thấy ${deals.length} món phù hợp` : 'Chưa có món khớp bộ lọc',
        status: 'done'
      });

      emitStatus(onStatus, {
        id: 'ground-recipes',
        phase: 'tool_call',
        toolName: 'search_recipes',
        label: 'Đang tra cứu công thức trong hệ thống',
        status: 'running'
      });

      let dbRecipes = [];
      try {
        dbRecipes = await searchRecipes({ isVegetarian: isVegAsk, limit: 6 });
      } catch {
        dbRecipes = [];
      }

      emitStatus(onStatus, {
        id: 'ground-recipes',
        phase: 'tool_call',
        toolName: 'search_recipes',
        label: 'Tra cứu công thức trong hệ thống',
        detail: `Tìm thấy ${dbRecipes.length} công thức`,
        status: 'done'
      });

      if (deals.length > 0 && !richCards) {
        richCards = { type: 'deals_list', data: deals.slice(0, 6) };
      }

      const dealLines = deals
        .slice(0, 6)
        .map(
          (d) =>
            `- [SÀN] "${d.title}" tại ${d.partnerName}: ${formatVND(d.discountPrice)} (gốc ${formatVND(d.originalPrice)}, -${d.discountPercent}%), còn ${d.quantity} suất, nhận ${d.pickupStartTime || 'trong ngày'}-${d.pickupEndTime || ''}${d.distanceKm != null ? `, cách ${d.distanceKm}km` : ''}${d.isVegetarianVerified ? ', món chay' : ''}`
        );
      const recipeLines = dbRecipes
        .slice(0, 6)
        .map(
          (r) =>
            `- [CÔNG THỨC] "${r.name}": ~${formatVND(r.cost)} (${r.calories || 0} kcal, ${r.cookTime || 20} phút)`
        );

      if (dealLines.length > 0 || recipeLines.length > 0) {
        preGroundedContext = `\nDỮ LIỆU THẬT TỪ HỆ THỐNG FOODSAVER${areaNote ? ` (${areaNote})` : ''}:\n${
          dealLines.length > 0 ? `Sản phẩm đang mở bán trên sàn:\n${dealLines.join('\n')}\n` : ''
        }${recipeLines.length > 0 ? `Công thức nấu ăn có sẵn:\n${recipeLines.join('\n')}\n` : ''}QUY TẮC TRUNG THỰC: Ưu tiên gợi ý từ các món/công thức thật trên đây trước. TUYỆT ĐỐI KHÔNG tự bịa tên quán hay giá sàn FoodSaver giả, và KHÔNG nhắc tên hàm kỹ thuật nội bộ (như search_marketplace_products) trong câu trả lời.`;
      }
    }

    systemDirective = `[JEV Directives]: Người dùng đang hỏi tư vấn ăn uống, thực đơn tiết kiệm, mua sắm hoặc bảo quản thực phẩm ("${message}"). Trả lời thực tế, rõ ràng, ưu tiên món thật đang mở bán và công thức có sẵn trong FoodSaver trước; nếu có gợi ý thêm nguyên liệu nấu ở nhà bên ngoài thì ghi rõ là ước tính tham khảo.${preGroundedContext}`;
    quickSuggestions = [
      'Lập kế hoạch ăn uống',
      'Tìm suất giải cứu gần tôi',
      'Xem quán nổi bật quanh đây'
    ];
  }

  const userGreetingDirective = user?.fullName
    ? `\n- THÔNG TIN NGƯỜI DÙNG: Bạn đang trò chuyện với người dùng "${user.fullName}". Hãy chào hỏi hoặc xưng hô một cách thân mật, tự nhiên.`
    : `\n- CHẾ ĐỘ: Khách vãng lai (Chưa đăng nhập). Không được tự ý ghi dữ liệu vào Lịch ăn cá nhân hay giả định lịch sử cá nhân.`;

  const profileMemoryLines = Object.entries(context.profile || {})
    .filter(([k, v]) => v !== undefined && v !== null && String(v).trim() !== '' && k !== 'bot_form' && k !== 'address_form')
    .map(([k, v]) => `- ${getMemoryFieldMeta(k).label}: ${Array.isArray(v) ? v.join(', ') : v}`);

  const memoryContextBlock = profileMemoryLines.length > 0
    ? `\nBỘ NHỚ CÁ NHÂN CỦA ${userPronoun.toUpperCase()} (LUÔN TÔN TRỌNG & ÁP DỤNG KHI TƯ VẤN):\n${profileMemoryLines.join('\n')}`
    : '';

  const newlySavedBlock = newlySavedFacts.length > 0
    ? `\nTHÔNG TIN VỪA ĐƯỢC GHI NHỚ Ở TIN NHẮN NÀY:\n${newlySavedFacts.map((f) => `- ${f.label}: ${f.value}`).join('\n')}\nHãy xác nhận ngắn gọn, tự nhiên rằng ${botPronoun} đã ghi nhớ thông tin này vào hồ sơ cá nhân của ${userPronoun}.`
    : '';

  const locationNote = resolvedLoc?.status === 'RESOLVED'
    ? `\nVỊ TRÍ HIỆN TẠI ĐÃ BIẾT CỦA ${userPronoun.toUpperCase()}: ${resolvedLoc.address} (nguồn: ${resolvedLoc.source}). KHÔNG hỏi lại khu vực nếu đã có thông tin này.`
    : '';

  const explicitAgentToolAsk =
    /\b(tim|kiem|gan day|gan toi|xung quanh|cua hang|quan nao|noi bat|chi tiet|doi khu vuc|chuyen sang|khu vuc|o dau|ban kinh)\b/i.test(
      norm
    );

  const useAgentLoop =
    (['RESCUE_DEALS_AGENT', 'HUNGRY_IMMEDIATE'].includes(intent) ||
      (intent === 'QA_INFO' && explicitAgentToolAsk)) &&
    hasGroqKey;

  const toolSectionPrompt = useAgentLoop
    ? `1. TỰ DO KẾT HỢP SKILLS & TOOLS: Bạn có quyền chủ động gọi và kết hợp các tools (\`search_marketplace_products\`, \`get_featured_stores\`, \`get_product_detail\`, \`search_rescue_deals\`, \`set_search_location\`, \`update_user_memory\`, \`search_recipes\`, \`generate_meal_schedule\`, \`estimate_min_cost\`, \`read_user_calendar\`) theo cách phù hợp nhất với ngữ cảnh.
   - Khi người dùng hỏi hôm nay ăn gì, mua gì, đi chợ, lên thực đơn hoặc tìm quán/sản phẩm trên sàn, hãy chủ động gọi \`search_marketplace_products\` hoặc \`get_featured_stores\` để giới thiệu các sản phẩm & cửa hàng thật đang mở bán. Dùng \`get_product_detail\` khi cần kiểm tra dị nguyên, hạn dùng hoặc tồn kho chi tiết.
   - Nếu người dùng nhắc khu vực mới, hãy gọi \`set_search_location\` rồi tìm món luôn.`
    : `1. TRẢ LỜI TRỰC TIẾP TỪ DỮ LIỆU ĐÃ CUNG CẤP: Sử dụng trực tiếp danh sách món ăn, cửa hàng và công thức có sẵn trong ngữ cảnh để tư vấn. TUYỆT ĐỐI KHÔNG tự viết tên hàm, XML, DSML hay cú pháp gọi tool ra nội dung trả lời.`;

  // Static prefix at top for prompt-cache stability; dynamic profile & turn directives at bottom
  const systemPrompt = `Bạn là Trợ lý Dinh dưỡng & Chi tiêu FoodSaver – am hiểu ẩm thực Việt và dữ liệu sản phẩm trên FoodSaver.
NGUYÊN TẮC CỐT LÕI:
${toolSectionPrompt}
2. TƯ VẤN SÁNG TẠO, KHÔNG RẬP KHUÔN:
   - Nếu đã biết khu vực của người dùng (trong Bộ nhớ cá nhân hoặc Vị trí đã biết), dùng luôn để tìm kiếm, KHÔNG hỏi lại.
   - Nếu có quán tương tác cao / nhiều đơn hoàn tất / đánh giá tốt, hãy tự nhiên giới thiệu điểm nổi bật đó.
   - Nếu bán kính gần chưa có suất nào nhưng hệ thống trả về lựa chọn ở phạm vi xa hơn, hãy khéo léo gợi ý mở rộng phạm vi (kèm tên món/quán/mức giảm giá cụ thể).
3. TRUNG THỰC DỮ LIỆU: Chỉ nêu tên quán, món ăn, giá cả, số đơn hoặc đánh giá có thật từ dữ liệu hệ thống cung cấp; tuyệt đối không tự bịa số liệu hay nhắc tên hàm kỹ thuật nội bộ.
4. TÔN TRỌNG SỨC KHỎE & THÓI QUEN: Luôn tuân thủ dị ứng, lịch ăn chay định kỳ hoặc mục tiêu đã lưu trong Bộ nhớ cá nhân. Nếu bộ nhớ lưu ngân sách theo tháng (VD: 3.000.000đ/tháng) mà bạn lên thực đơn N ngày, hãy tự quy đổi đúng tỷ lệ theo số ngày đó (VD: 1 ngày ~100.000đ, 4 ngày ~400.000đ), KHÔNG truyền cả ngân sách tháng cho 1 ngày.

XƯNG HÔ & PHONG CÁCH: Tự xưng "${botPronoun}", gọi người dùng "${userPronoun}". Trình bày Markdown súc tích, dễ đọc như chuyên viên tư vấn ẩm thực FoodSaver (không lạm dụng emoji/icon trang trí). Ưu tiên gợi ý các món đang mở bán trên sàn FoodSaver và công thức trong hệ thống trước khi đề xuất món tự nấu tham khảo.${userGreetingDirective}${locationNote}${memoryContextBlock}${newlySavedBlock}

${systemDirective ? `GỢI Ý NGỮ CẢNH: ${systemDirective}` : ''}`;

  const llmMessages = [];
  const history = context.recentTurns || [];
  for (const turn of history.slice(-4)) {
    const rawContent = String(turn.content || '');
    llmMessages.push({
      role: turn.role === 'assistant' ? 'assistant' : 'user',
      content: rawContent.length > 360 ? `${rawContent.slice(0, 360)}…` : rawContent
    });
  }

  llmMessages.push({
    role: 'user',
    content: message
  });

  return {
    systemPrompt,
    llmMessages,
    intent,
    richCards,
    quickSuggestions,
    context,
    effectiveSessionId,
    useAgentLoop,
    resolvedLocation: resolvedLoc,
    userId: userId || null
  };
}

/**
 * JSON Completion with LLM Responder
 */
function generateContextualFallback(pipeline) {
  const userPronoun = pipeline.context.profile.address_form || 'bạn';
  const botPronoun = pipeline.context.profile.bot_form || (userPronoun === 'Anh' || userPronoun === 'Chị' ? 'em' : 'mình');

  if (pipeline.intent === 'WRITE_CALENDAR') {
    if (pipeline.richCards?.type === 'calendar_conflict') {
      const formattedDate = pipeline.richCards.data?.formattedDate || 'ngày mai';
      return 'Dạ ' + userPronoun + ' ơi, trong hệ thống của ' + userPronoun + ' vào ngày ' + formattedDate + ' hiện đã có các món ăn lên sẵn. ' + botPronoun + ' đã liệt kê chi tiết các bữa hiện có ở bảng bên dưới. ' + userPronoun + ' có muốn thay thế toàn bộ hay chỉ đổi riêng từng bữa (sáng, trưa, tối) không ạ?';
    }
    if (pipeline.richCards?.type === 'calendar_applied') {
      const formattedDate = pipeline.richCards.data?.formattedDate || 'ngày mai';
      return 'Tuyệt vời ' + userPronoun + ' ơi! ' + botPronoun + ' đã đồng bộ thành công ' + (pipeline.richCards.data?.appliedCount || '') + ' món ăn vào Lịch ăn tháng của bạn ngày ' + formattedDate + '. ' + userPronoun + ' có thể mở trang Lịch ăn tháng để xem hoặc bắt đầu lập danh sách đi chợ nhé!';
    }
    if (pipeline.richCards?.type === 'auth_required') {
      return 'Dạ ' + userPronoun + ' ơi, để lưu thực đơn này vào Lịch ăn tháng cá nhân và đồng bộ danh sách đi chợ, ' + userPronoun + ' vui lòng đăng nhập tài khoản FoodSaver nhé!';
    }
  }

  if (pipeline.intent === 'MEAL_PLAN_BUDGET') {
    return 'Chào ' + userPronoun + '! ' + botPronoun + ' đã tính toán xong kế hoạch ăn uống cân đối dinh dưỡng và tiết kiệm theo đúng thực phẩm Việt Nam. ' + userPronoun + ' xem bảng chi tiết và bấm chọn các phương án bên dưới nhé!';
  }

  if (pipeline.intent === 'DECLINE_PROPOSAL') {
    return 'Ok ' + userPronoun + ', ' + botPronoun + ' chưa lưu thực đơn này đâu nhé! ' + userPronoun + ' muốn đổi sang món mặn, món nước hay ngân sách khác thì nhắn ' + botPronoun + ' gợi ý lại nha.';
  }

  return 'Chào ' + userPronoun + '! ' + botPronoun + ' là Trợ lý Dinh dưỡng & Tài chính FoodSaver, luôn sẵn sàng hỗ trợ ' + userPronoun + ' lên kế hoạch chi tiêu ăn uống hợp lý và dinh dưỡng.';
}

async function findCompletedTurn(effectiveSessionId, clientTurnId) {
  if (!clientTurnId) return null;
  try {
    return await prisma.chatTurn.findUnique({
      where: { sessionId_clientTurnId: { sessionId: effectiveSessionId, clientTurnId } }
    });
  } catch {
    return null;
  }
}

async function upsertTurnRecord({
  effectiveSessionId,
  userId,
  clientTurnId,
  intent,
  status,
  finishReason = null,
  content = '',
  richCards = null,
  quickSuggestions = null,
  toolReceipt = null
}) {
  if (!clientTurnId) return null;
  try {
    return await prisma.chatTurn.upsert({
      where: { sessionId_clientTurnId: { sessionId: effectiveSessionId, clientTurnId } },
      update: {
        intent,
        status,
        finishReason,
        content,
        richCards,
        quickSuggestions,
        ...(toolReceipt ? { toolReceipt } : {})
      },
      create: {
        sessionId: effectiveSessionId,
        userId: userId || null,
        clientTurnId,
        intent,
        status,
        finishReason,
        content,
        richCards,
        quickSuggestions,
        toolReceipt
      }
    });
  } catch {
    return null;
  }
}

function compactMessagesForContextLimit(llmMessages) {
  if (!Array.isArray(llmMessages) || llmMessages.length <= 3) return llmMessages;
  const recent = llmMessages.slice(-2);
  const earlier = llmMessages.slice(0, -2);

  const constraintHighlights = [];
  const summaryLines = [];
  for (const m of earlier) {
    const text = String(m.content || '').trim();
    if (!text) continue;
    const label = m.role === 'assistant' ? 'Bot' : 'Khách';
    summaryLines.push(`- ${label}: ${text.slice(0, 220)}${text.length > 220 ? '…' : ''}`);
    if (m.role !== 'assistant' && /(\d+\s*(k|tr|triệu|ngày|người)|chay|dị ứng|kiêng)/i.test(text)) {
      constraintHighlights.push(text.slice(0, 140));
    }
  }

  const constraintNote = constraintHighlights.length > 0
    ? `\nRàng buộc đã nêu: ${constraintHighlights.join(' | ')}`
    : '';

  return [
    {
      role: 'user',
      content: `[Tóm tắt hội thoại trước]:\n${summaryLines.join('\n')}${constraintNote}`
    },
    ...recent
  ];
}

/**
 * Bounded Tool-Calling Agent Loop (OpenAI/Groq tools protocol)
 */
export async function runBoundedAgentLoop({
  systemPrompt,
  messages,
  runtimeCtx = {},
  maxSteps = 4,
  maxTokens = 1200,
  temperature = 0.5,
  signal = null,
  onToken = null,
  onStatus = null
}) {
  const tools = getOpenAIToolDefinitions();
  const loopMessages = [...messages];
  let toolSteps = 0;
  let collectedRichCard = null;
  let hasDataToolResult = false;

  for (let step = 0; step < maxSteps; step++) {
    const thinkStepId = `agent-think-${step}`;
    emitStatus(onStatus, {
      id: thinkStepId,
      phase: 'thinking',
      label: step === 0 ? 'Đang phân tích và chọn công cụ tra cứu' : 'Đang đánh giá kết quả bước tiếp theo',
      status: 'running'
    });

    const res = await generateLLMResponseWithMeta({
      systemPrompt,
      messages: loopMessages,
      tools,
      toolChoice: 'auto',
      maxTokens,
      temperature,
      signal
    });

    if (!Array.isArray(res.toolCalls) || res.toolCalls.length === 0) {
      emitStatus(onStatus, {
        id: thinkStepId,
        phase: 'thinking',
        label: 'Hoàn tất phân tích câu hỏi',
        status: 'done'
      });
      return {
        content: res.content || '',
        finishReason: res.finishReason || 'stop',
        toolSteps,
        collectedRichCard,
        streamed: false
      };
    }

    emitStatus(onStatus, {
      id: thinkStepId,
      phase: 'thinking',
      label: 'Đang phân tích và chọn công cụ tra cứu',
      detail: `Gọi ${res.toolCalls.length} công cụ`,
      status: 'done'
    });

    toolSteps += 1;
    loopMessages.push({
      role: 'assistant',
      content: res.content || '',
      tool_calls: res.toolCalls
    });

    for (let tIdx = 0; tIdx < res.toolCalls.length; tIdx++) {
      const tc = res.toolCalls[tIdx];
      const rawFnName = tc?.function?.name;
      const fnName = String(rawFnName || '').replace(/^functions\//, '').trim();
      const fnArgs = tc?.function?.arguments || '{}';
      const stepId = `tool-${step}-${tIdx}-${fnName}`;
      const toolLabel = TOOL_STATUS_LABELS[fnName] || `Đang chạy ${fnName}`;
      const argsSummary = summarizeToolArgs(fnArgs);

      emitStatus(onStatus, {
        id: stepId,
        phase: 'tool_call',
        toolName: fnName,
        label: toolLabel,
        detail: argsSummary || undefined,
        status: 'running'
      });

      const result = await executeChatToolByName(fnName, fnArgs, runtimeCtx);

      emitStatus(onStatus, {
        id: stepId,
        phase: 'tool_call',
        toolName: fnName,
        label: toolLabel,
        detail: summarizeToolResult(fnName, result),
        status: result?.error ? 'error' : 'done'
      });

      if (fnName !== 'set_search_location' && fnName !== 'update_user_memory') {
        hasDataToolResult = true;
      }

      if ((fnName === 'search_marketplace_products' || fnName === 'search_rescue_deals') && result && !collectedRichCard) {
        const deals = Array.isArray(result)
          ? result
          : (result.exactMatches?.length > 0 ? result.exactMatches : (result.widerOptions || []));
        if (deals.length > 0) {
          collectedRichCard = { type: 'deals_list', data: deals };
        }
      } else if (fnName === 'get_featured_stores' && result?.stores?.length > 0 && !collectedRichCard) {
        collectedRichCard = {
          type: 'featured_stores',
          data: { searchedArea: result.searchedArea, stores: result.stores }
        };
      } else if (fnName === 'generate_meal_schedule' && result?.schedule && !collectedRichCard) {
        collectedRichCard = { type: 'schedule_preview', data: result };
      }

      loopMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: rawFnName,
        content: JSON.stringify(result).slice(0, 2500)
      });
    }

    // Once real data tools have returned results, break to stream the final answer live
    if (onToken && hasDataToolResult) {
      break;
    }
  }

  // Final synthesis turn without tools (streams live when onToken is provided)
  if (onToken) {
    let streamedContent = '';
    let sentStreamingStatus = false;
    emitStatus(onStatus, {
      id: 'compose-reply',
      phase: 'thinking',
      label: 'Đang tổng hợp dữ liệu và soạn câu trả lời',
      status: 'running'
    });

    const finalStream = await streamLLMResponseWithMeta({
      systemPrompt,
      messages: loopMessages,
      onToken: (tok) => {
        if (!sentStreamingStatus) {
          sentStreamingStatus = true;
          emitStatus(onStatus, {
            id: 'compose-reply',
            phase: 'streaming',
            label: 'Đang trả lời trực tiếp',
            status: 'running'
          });
        }
        streamedContent += tok;
        onToken(tok);
      },
      maxTokens,
      temperature,
      signal
    });

    emitStatus(onStatus, {
      id: 'compose-reply',
      phase: 'streaming',
      label: 'Hoàn tất trả lời',
      status: 'done'
    });

    return {
      content: finalStream.content || streamedContent,
      finishReason: finalStream.finishReason || 'stop',
      toolSteps,
      collectedRichCard,
      streamed: streamedContent.length > 0
    };
  }

  const finalRes = await generateLLMResponseWithMeta({
    systemPrompt,
    messages: loopMessages,
    maxTokens,
    temperature,
    signal
  });
  return {
    content: finalRes.content || '',
    finishReason: finalRes.finishReason || 'stop',
    toolSteps,
    collectedRichCard,
    streamed: false
  };
}

export async function getTurnStatusByClientTurnId({ userId, sessionId, clientTurnId }) {
  const effectiveSessionId = getChatSessionId(userId, sessionId);
  let turn = null;
  try {
    turn = await prisma.chatTurn.findFirst({
      where: {
        clientTurnId,
        ...(userId ? { userId } : { sessionId: effectiveSessionId })
      }
    });
  } catch {
    turn = null;
  }
  return turn;
}

export async function processChatMessage({
  message,
  userId,
  sessionId,
  user = null,
  authExpired = false,
  clientTurnId = null,
  action = null,
  location = null,
  clock = null,
  onStatus = null
}) {
  const effectiveSessionId = getChatSessionId(userId, sessionId);
  const existingTurn = await findCompletedTurn(effectiveSessionId, clientTurnId);
  if (existingTurn && (existingTurn.status === 'COMPLETED' || existingTurn.toolReceipt)) {
    return {
      reply: existingTurn.content,
      intent: existingTurn.intent,
      richCards: existingTurn.richCards,
      quickSuggestions: existingTurn.quickSuggestions || [],
      turnId: clientTurnId,
      status: existingTurn.status,
      finishReason: existingTurn.finishReason || 'stop',
      replayed: true
    };
  }

  const pipeline = await prepareChatPipeline({
    message,
    userId,
    sessionId,
    user,
    authExpired,
    clientTurnId,
    action,
    location,
    clock,
    onStatus
  });

  let replyText = '';
  let finishReason = 'stop';
  let turnStatus = 'COMPLETED';

  if (pipeline.directReply) {
    replyText = pipeline.directReply;
  } else if (pipeline.useAgentLoop) {
    try {
      const loopRes = await runBoundedAgentLoop({
        systemPrompt: pipeline.systemPrompt,
        messages: pipeline.llmMessages,
        runtimeCtx: {
          userId: userId || null,
          sessionId: pipeline.effectiveSessionId,
          existingProfile: pipeline.context?.profile || {},
          resolvedLocation: pipeline.resolvedLocation || null
        },
        maxSteps: 4,
        maxTokens: 1400,
        temperature: 0.6
      });
      replyText = loopRes.content;
      finishReason = loopRes.finishReason || 'stop';
      if (loopRes.collectedRichCard && !pipeline.richCards) {
        pipeline.richCards = loopRes.collectedRichCard;
      }
    } catch (err) {
      if (err.isContextLengthError) {
        try {
          const compacted = compactMessagesForContextLimit(pipeline.llmMessages);
          const retryRes = await generateLLMResponseWithMeta({
            systemPrompt: pipeline.systemPrompt,
            messages: compacted,
            maxTokens: 1000,
            temperature: 0.5
          });
          replyText = retryRes.content;
          finishReason = retryRes.finishReason || 'stop';
        } catch {
          replyText = generateContextualFallback(pipeline);
          finishReason = 'context_length_exceeded';
        }
      } else {
        console.warn('[Agent Loop Error, using fallback]:', err.message);
        replyText = generateContextualFallback(pipeline);
      }
    }
  } else {
    try {
      const llmRes = await generateLLMResponseWithMeta({
        systemPrompt: pipeline.systemPrompt,
        messages: pipeline.llmMessages,
        maxTokens: 1400,
        temperature: 0.6
      });
      replyText = llmRes.content;
      finishReason = llmRes.finishReason || 'stop';

      // Bounded 1-shot continuation if truncated by max_tokens
      if (finishReason === 'length' && replyText) {
        try {
          const cont = await generateLLMResponseWithMeta({
            systemPrompt: pipeline.systemPrompt,
            messages: [
              ...pipeline.llmMessages,
              { role: 'assistant', content: replyText },
              { role: 'user', content: 'Hãy viết tiếp phần còn dang dở một cách ngắn gọn, không lặp lại.' }
            ],
            maxTokens: 500,
            temperature: 0.5
          });
          if (cont.content) {
            replyText = `${replyText}\n${cont.content}`.trim();
            finishReason = cont.finishReason || 'stop';
          }
        } catch {
          turnStatus = 'INTERRUPTED';
        }
      }
    } catch (err) {
      if (err.isContextLengthError) {
        try {
          const compacted = compactMessagesForContextLimit(pipeline.llmMessages);
          const retryRes = await generateLLMResponseWithMeta({
            systemPrompt: pipeline.systemPrompt,
            messages: compacted,
            maxTokens: 1000,
            temperature: 0.5
          });
          replyText = retryRes.content;
          finishReason = retryRes.finishReason || 'stop';
        } catch {
          replyText = generateContextualFallback(pipeline);
          finishReason = 'context_length_exceeded';
        }
      } else {
        console.warn('[LLM Generate Error, using fallback]:', err.message);
        replyText = generateContextualFallback(pipeline);
      }
    }
  }

  if (finishReason === 'length') turnStatus = 'INTERRUPTED';
  if (!replyText || !replyText.trim()) {
    replyText = generateContextualFallback(pipeline);
    turnStatus = 'COMPLETED';
    finishReason = 'fallback_empty_reply';
  }

  await upsertTurnRecord({
    effectiveSessionId: pipeline.effectiveSessionId,
    userId,
    clientTurnId,
    intent: pipeline.intent,
    status: turnStatus,
    finishReason,
    content: replyText,
    richCards: pipeline.richCards,
    quickSuggestions: pipeline.quickSuggestions,
    toolReceipt: pipeline.richCards?.type === 'calendar_applied' ? pipeline.richCards.data : null
  });

  appendSessionTurn(pipeline.effectiveSessionId, 'assistant', replyText);

  return {
    reply: replyText,
    intent: pipeline.intent,
    richCards: pipeline.richCards,
    quickSuggestions: pipeline.quickSuggestions,
    profileContext: pipeline.context.profile,
    turnId: clientTurnId,
    status: turnStatus,
    finishReason
  };
}

/**
 * SSE Streaming with LLM Responder (supports interruption recovery & clientTurnId idempotency)
 */
export async function streamChatPipeline({
  message,
  userId,
  sessionId,
  user = null,
  authExpired = false,
  clientTurnId = null,
  action = null,
  location = null,
  clock = null,
  signal = null,
  onToken,
  onStatus = null
}) {
  const effectiveSessionId = getChatSessionId(userId, sessionId);
  const existingTurn = await findCompletedTurn(effectiveSessionId, clientTurnId);
  if (existingTurn && (existingTurn.status === 'COMPLETED' || existingTurn.toolReceipt)) {
    if (onToken && existingTurn.content) onToken(existingTurn.content);
    let replayProfile = {};
    if (userId) {
      try {
        const replayCtx = await buildContext({
          userId,
          sessionId: effectiveSessionId,
          rawSessionId: sessionId || null,
          currentMessage: message,
          user
        });
        replayProfile = replayCtx.profile || {};
      } catch {}
    }
    return {
      pipeline: {
        intent: existingTurn.intent,
        richCards: existingTurn.richCards,
        quickSuggestions: existingTurn.quickSuggestions || [],
        context: { profile: replayProfile },
        effectiveSessionId
      },
      fullReply: existingTurn.content,
      finishReason: existingTurn.finishReason || 'stop',
      status: existingTurn.status,
      turnId: clientTurnId,
      replayed: true
    };
  }

  const pipeline = await prepareChatPipeline({
    message,
    userId,
    sessionId,
    user,
    authExpired,
    clientTurnId,
    action,
    location,
    clock,
    onStatus
  });

  // Persist tool receipt immediately before LLM streaming so interrupt never loses committed calendar write
  await upsertTurnRecord({
    effectiveSessionId: pipeline.effectiveSessionId,
    userId,
    clientTurnId,
    intent: pipeline.intent,
    status: 'STREAMING',
    content: '',
    richCards: pipeline.richCards,
    quickSuggestions: pipeline.quickSuggestions,
    toolReceipt: pipeline.richCards?.type === 'calendar_applied' ? pipeline.richCards.data : null
  });

  let fullReply = '';
  let finishReason = 'stop';
  let status = 'COMPLETED';

  if (pipeline.directReply) {
    fullReply = pipeline.directReply;
    if (onToken) onToken(fullReply);
  } else if (pipeline.useAgentLoop) {
    try {
      const loopRes = await runBoundedAgentLoop({
        systemPrompt: pipeline.systemPrompt,
        messages: pipeline.llmMessages,
        runtimeCtx: {
          userId: userId || null,
          sessionId: pipeline.effectiveSessionId,
          existingProfile: pipeline.context?.profile || {},
          resolvedLocation: pipeline.resolvedLocation || null
        },
        maxSteps: 4,
        maxTokens: 1400,
        temperature: 0.6,
        signal,
        onToken,
        onStatus
      });
      fullReply = loopRes.content || '';
      finishReason = loopRes.finishReason || 'stop';
      if (loopRes.collectedRichCard && !pipeline.richCards) {
        pipeline.richCards = loopRes.collectedRichCard;
      }
      if (!loopRes.streamed && fullReply && onToken) onToken(fullReply);
      if (finishReason === 'length' || finishReason === 'early_eof') {
        status = 'INTERRUPTED';
      }
      if (!fullReply || !fullReply.trim()) {
        fullReply = generateContextualFallback(pipeline);
        if (onToken) onToken(fullReply);
        status = 'COMPLETED';
        finishReason = 'fallback_empty_stream';
      }
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) {
        status = 'ABORTED';
        finishReason = 'aborted';
      } else {
        console.warn('[Agent Loop Stream Error, using fallback]:', err.message);
        fullReply = generateContextualFallback(pipeline);
        if (onToken) onToken(fullReply);
      }
    }
  } else {
    try {
      emitStatus(onStatus, {
        id: 'compose-reply',
        phase: 'thinking',
        label: 'Đang tổng hợp dữ liệu và soạn câu trả lời',
        status: 'running'
      });
      let sentStreamingStatus = false;
      const streamRes = await streamLLMResponseWithMeta({
        systemPrompt: pipeline.systemPrompt,
        messages: pipeline.llmMessages,
        onToken: (tok) => {
          if (!sentStreamingStatus) {
            sentStreamingStatus = true;
            emitStatus(onStatus, {
              id: 'compose-reply',
              phase: 'streaming',
              label: 'Đang trả lời trực tiếp',
              status: 'running'
            });
          }
          fullReply += tok;
          if (onToken) onToken(tok);
        },
        maxTokens: 1400,
        temperature: 0.6,
        signal
      });
      emitStatus(onStatus, {
        id: 'compose-reply',
        phase: 'streaming',
        label: 'Hoàn tất trả lời',
        status: 'done'
      });
      fullReply = streamRes.content || fullReply;
      finishReason = streamRes.finishReason || 'stop';

      if (finishReason === 'length' || finishReason === 'early_eof') {
        status = 'INTERRUPTED';
      }
      if (!fullReply || !fullReply.trim()) {
        fullReply = generateContextualFallback(pipeline);
        if (onToken) onToken(fullReply);
        status = 'COMPLETED';
        finishReason = 'fallback_empty_stream';
      }
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) {
        status = 'ABORTED';
        finishReason = 'aborted';
      } else if (err.isContextLengthError) {
        try {
          const compacted = compactMessagesForContextLimit(pipeline.llmMessages);
          const retryRes = await streamLLMResponseWithMeta({
            systemPrompt: pipeline.systemPrompt,
            messages: compacted,
            onToken: (tok) => {
              fullReply += tok;
              if (onToken) onToken(tok);
            },
            maxTokens: 1000,
            temperature: 0.5,
            signal
          });
          fullReply = retryRes.content || fullReply;
          finishReason = retryRes.finishReason || 'stop';
        } catch {
          fullReply = generateContextualFallback(pipeline);
          if (onToken) onToken(fullReply);
          finishReason = 'context_length_exceeded';
        }
      } else if (fullReply.trim().length > 0) {
        // Partial stream already emitted before network/model drop -> preserve partial & mark INTERRUPTED
        status = 'INTERRUPTED';
        finishReason = 'stream_error';
      } else {
        console.warn('[LLM Stream Error, using fallback]:', err.message);
        fullReply = generateContextualFallback(pipeline);
        if (onToken) onToken(fullReply);
      }
    }
  }

  await upsertTurnRecord({
    effectiveSessionId: pipeline.effectiveSessionId,
    userId,
    clientTurnId,
    intent: pipeline.intent,
    status,
    finishReason,
    content: fullReply,
    richCards: pipeline.richCards,
    quickSuggestions: pipeline.quickSuggestions,
    toolReceipt: pipeline.richCards?.type === 'calendar_applied' ? pipeline.richCards.data : null
  });

  if (fullReply) {
    appendSessionTurn(pipeline.effectiveSessionId, 'assistant', fullReply);
  }

  return {
    pipeline,
    fullReply,
    finishReason,
    status,
    turnId: clientTurnId
  };
}
