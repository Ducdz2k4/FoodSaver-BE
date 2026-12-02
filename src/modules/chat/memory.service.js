import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { executeJev } from './jevEngine.js';
import { generateLLMResponseWithMeta } from './llmClient.js';
import { env } from '../../config/env.js';
import { randomUUID } from 'node:crypto';
import { ApiError } from '../../shared/utils/apiError.js';
import { prisma } from '../../config/database.js';

export function getChatSessionId(userId, sessionId) {
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 100)) {
    throw ApiError.badRequest('Session ID không hợp lệ');
  }
  return userId
    ? `user:${userId}:${sessionId || "default"}`
    : `guest:${sessionId || randomUUID()}`;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Tier 1: Session Memory (In-memory LRU cache of conversation turns)
const sessionStore = new Map(); // sessionId -> Message[]

// Tier 2 & 3: Profile & Fact Store (userId / sessionId -> Map<key, Fact>)
const userFactsStore = new Map();

// Load Profile Schema
const profileSchema = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'rubrics', 'profile_schema.json'), 'utf8')
);

const FIELD_META_MAP = new Map(
  (profileSchema.fields || []).map((f) => [f.key, f])
);

export function getMemoryFieldMeta(key) {
  const found = FIELD_META_MAP.get(key);
  if (found) {
    return { label: found.label, category: found.category || 'Cá nhân' };
  }
  return {
    label: String(key || '').replace(/_/g, ' '),
    category: 'Cá nhân'
  };
}

export function getSupportedMemorySchema() {
  return (profileSchema.fields || []).map((f) => ({
    key: f.key,
    label: f.label,
    category: f.category || 'Cá nhân'
  }));
}

function stripVietnamese(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

export async function loadDurableUserMemory(userId) {
  if (!userId) return { explicitFacts: {}, inferredFacts: {}, rejectedInferences: [] };
  try {
    const [pref, completedOrders, plannedMeals] = await Promise.all([
      prisma.userPreference.findUnique({ where: { userId } }),
      prisma.order.findMany({
        where: { customerId: userId, status: 'COMPLETED' },
        orderBy: { completedAt: 'desc' },
        take: 20,
        select: {
          createdAt: true,
          listing: { select: { category: true } }
        }
      }),
      prisma.mealPlan.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { slot: true }
      })
    ]);

    const chatFactsMeta = (pref?.chatFacts && typeof pref.chatFacts === 'object') ? pref.chatFacts : {};
    const explicitFacts = { ...(chatFactsMeta.explicitFacts || {}) };
    const rejectedInferences = Array.isArray(chatFactsMeta.rejectedInferences) ? chatFactsMeta.rejectedInferences : [];

    // Official declared allergens & dietary preferences ONLY from UserPreference
    if (Array.isArray(pref?.allergens) && pref.allergens.length > 0 && !explicitFacts.allergens) {
      explicitFacts.allergens = {
        key: 'allergens',
        value: pref.allergens,
        source: 'USER_DECLARED',
        updatedAt: pref.updatedAt?.toISOString() || new Date().toISOString()
      };
    }
    if (pref?.strictVegetarian || pref?.preferVegetarian) {
      explicitFacts.dietary_goal = explicitFacts.dietary_goal || {
        key: 'dietary_goal',
        value: 'Ăn chay thanh tịnh',
        source: 'USER_DECLARED',
        updatedAt: pref.updatedAt?.toISOString() || new Date().toISOString()
      };
    }

    // Inferred signals (threshold >= 3 samples, respect rejectedInferences, NEVER infer allergies)
    const inferredFacts = {};
    const catCounts = new Map();
    for (const o of completedOrders) {
      const cat = o.listing?.category;
      if (!cat) continue;
      catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
    }
    let topCat = null;
    let topCatCount = 0;
    for (const [cat, cnt] of catCounts.entries()) {
      if (cnt > topCatCount) {
        topCat = cat;
        topCatCount = cnt;
      }
    }
    if (topCat && topCatCount >= 3 && !rejectedInferences.includes(`inferred_category:${topCat}`) && !rejectedInferences.includes('inferred_category')) {
      inferredFacts.inferred_category = {
        key: 'inferred_category',
        value: topCat,
        source: 'COMPLETED_ORDERS',
        sampleCount: topCatCount,
        updatedAt: new Date().toISOString()
      };
    }

    const slotCounts = new Map();
    for (const m of plannedMeals) {
      slotCounts.set(m.slot, (slotCounts.get(m.slot) || 0) + 1);
    }
    let topSlot = null;
    let topSlotCount = 0;
    for (const [sl, cnt] of slotCounts.entries()) {
      if (cnt > topSlotCount) {
        topSlot = sl;
        topSlotCount = cnt;
      }
    }
    if (topSlot && topSlotCount >= 3 && !rejectedInferences.includes('inferred_planned_slot')) {
      inferredFacts.inferred_planned_slot = {
        key: 'inferred_planned_slot',
        value: topSlot,
        source: 'MEAL_PLAN_SCHEDULE',
        sampleCount: topSlotCount,
        updatedAt: new Date().toISOString()
      };
    }

    return { explicitFacts, inferredFacts, rejectedInferences };
  } catch {
    return { explicitFacts: {}, inferredFacts: {}, rejectedInferences: [] };
  }
}

async function persistExplicitFactToDb(userId, key, factObj) {
  if (!userId) return;
  try {
    const pref = await prisma.userPreference.findUnique({ where: { userId } });
    const prevMeta = (pref?.chatFacts && typeof pref.chatFacts === 'object') ? pref.chatFacts : {};
    const nextMeta = {
      ...prevMeta,
      explicitFacts: {
        ...(prevMeta.explicitFacts || {}),
        [key]: factObj
      }
    };
    const updateData = { chatFacts: nextMeta };
    const createData = { userId, chatFacts: nextMeta };

    if (key === 'allergies' || key === 'allergens') {
      const list = Array.isArray(factObj.value)
        ? factObj.value
        : String(factObj.value || '')
            .split(/[,;/]+/)
            .map((s) => s.trim())
            .filter(Boolean);
      if (list.length > 0) {
        updateData.allergens = list;
        createData.allergens = list;
      }
    } else if (key === 'dietary_goal') {
      const lower = stripVietnamese(String(factObj.value || ''));
      if (lower.includes('chay truong') || lower === 'an chay' || lower.includes('chay thanh tinh')) {
        updateData.preferVegetarian = true;
        createData.preferVegetarian = true;
      }
    }

    await prisma.userPreference.upsert({
      where: { userId },
      update: updateData,
      create: createData
    });
  } catch {
    // Best effort when DB offline
  }
}

/**
 * Context Builder (< 30ms parallel assembly, restores from DB after restart)
 */
export async function buildContext({ userId, sessionId, rawSessionId = null, currentMessage, user = null }) {
  const effectiveId = userId || sessionId || 'anonymous';

  // 1. Get recent session history (restore from DB if RAM cache is empty after restart)
  let sessionHistory = sessionStore.get(sessionId || effectiveId) || [];
  const dbLookupSessionId =
    rawSessionId ||
    (typeof sessionId === 'string' && sessionId.startsWith('user:')
      ? sessionId.split(':').slice(2).join(':')
      : sessionId);
  if (sessionHistory.length === 0 && userId && dbLookupSessionId && dbLookupSessionId !== 'default') {
    try {
      const dbMessages = await prisma.chatMessage.findMany({
        where: { sessionId: dbLookupSessionId },
        orderBy: { createdAt: 'desc' },
        take: 16
      });
      if (dbMessages.length > 0) {
        sessionHistory = dbMessages.reverse().map((m) => ({
          role: m.role,
          content: m.content,
          timestamp: m.createdAt.toISOString()
        }));
        sessionStore.set(sessionId, sessionHistory);
      }
    } catch {
      // ignore
    }
  }
  const recentTurns = sessionHistory.slice(-8);

  // 2. Merge durable DB facts + in-memory facts + inferred signals
  const durable = await loadDurableUserMemory(userId);
  const factsMap = userFactsStore.get(effectiveId) || new Map();
  const activeFacts = {};

  for (const [k, f] of Object.entries(durable.explicitFacts)) {
    activeFacts[k] = f.value;
    if (!factsMap.has(k)) {
      factsMap.set(k, { ...f, isSuperseded: false });
    }
  }
  if (!userFactsStore.has(effectiveId)) userFactsStore.set(effectiveId, factsMap);

  for (const [k, f] of factsMap.entries()) {
    if (!f.isSuperseded) {
      activeFacts[k] = f.value;
    }
  }

  // Verified account name & optional nickname kept distinct
  if (user?.fullName) {
    activeFacts.user_name = user.fullName;
  }

  // 3. Question Engine: Calculate missing fields & determine if we should ask
  const missingFields = profileSchema.fields.filter(f => !activeFacts[f.key]);
  missingFields.sort((a, b) => a.priority - b.priority);

  return {
    userId: effectiveId,
    profile: activeFacts,
    inferredSignals: durable.inferredFacts,
    userName: user?.fullName || null,
    isGuest: !userId,
    recentTurns,
    missingFields,
    suggestedQuestion: missingFields.length > 0 ? missingFields[0] : null
  };
}

/**
 * Save turn into session memory
 */
export function appendSessionTurn(sessionId, role, content) {
  if (!sessionStore.has(sessionId)) {
    sessionStore.set(sessionId, []);
  }
  const history = sessionStore.get(sessionId);
  history.push({
    role,
    content,
    timestamp: new Date().toISOString()
  });
  if (history.length > 30) {
    history.shift();
  }
}

/**
 * Explicitly save user fact (called by controllers/handlers/skills)
 */
export function saveUserFact(effectiveId, key, value, ttlDays = null, userId = null, meta = {}) {
  const cleanKey = String(key || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleanKey || value === undefined || value === null || String(value).trim() === '') return null;

  if (!userFactsStore.has(effectiveId)) {
    userFactsStore.set(effectiveId, new Map());
  }
  const store = userFactsStore.get(effectiveId);
  const existing = store.get(cleanKey);
  if (existing) {
    existing.isSuperseded = true;
  }

  const fieldMeta = getMemoryFieldMeta(cleanKey);
  const nowIso = new Date().toISOString();
  const factObj = {
    key: cleanKey,
    label: meta.label || fieldMeta.label,
    category: meta.category || fieldMeta.category,
    value: Array.isArray(value) ? value : String(value).trim(),
    confidence: typeof meta.confidence === 'number' ? meta.confidence : 1.0,
    jevScore: typeof meta.jevScore === 'number' ? meta.jevScore : 1.0,
    source: meta.source || 'USER_DECLARED',
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
    ttlDays,
    isSuperseded: false
  };
  store.set(cleanKey, factObj);
  if (userId) {
    persistExplicitFactToDb(userId, cleanKey, factObj).catch(() => {});
  }
  console.log(`[Memory Engine] Saved fact for ${effectiveId}: ${cleanKey} = "${factObj.value}"`);
  return factObj;
}

export async function upsertUserMemories({ effectiveId, userId = null, facts = [] }) {
  const saved = [];
  for (const item of facts) {
    if (!item || !item.key || item.value === undefined || item.value === null) continue;
    const factObj = saveUserFact(
      effectiveId,
      item.key,
      item.value,
      item.ttlDays ?? null,
      userId,
      {
        label: item.label,
        category: item.category,
        confidence: item.confidence ?? 0.95,
        jevScore: item.jevScore ?? 0.95,
        source: item.source || 'USER_DECLARED'
      }
    );
    if (factObj) {
      if (userId) {
        await persistExplicitFactToDb(userId, factObj.key, factObj);
      }
      saved.push(factObj);
    }
  }
  return saved;
}

/**
 * Deterministic Vietnamese Personal Fact Detector
 * Covers: periodic vegetarian schedules (ngày rằm, mùng 1), dietary goals,
 * income, budgets, financial goals, allergies, dislikes, taste, health, household, cooking habit, area, address form.
 */
export function detectMemoryCandidatesDeterministic(message) {
  const raw = String(message || '').trim();
  if (!raw) return [];
  const stripped = stripVietnamese(raw);
  const candidates = [];
  const seenKeys = new Set();

  const pushCandidate = (key, value, confidence = 0.95) => {
    const cleanVal = String(value || '').trim();
    if (!cleanVal || seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push({ key, value: cleanVal, confidence });
  };

  // 1. Address form & nickname
  const nameMatch = stripped.match(/(?:goi toi la|goi minh la|ten minh la|ten toi la|xung ho la)\s+([a-z\s]{1,30}?)(?:\s+nhe|\s+nha|\.|,|$)/);
  if (nameMatch) {
    const val = nameMatch[1].trim();
    if (val.length > 0 && !['anh', 'chi', 'ban', 'em'].includes(val)) {
      pushCandidate('nickname', val.replace(/\b\w/g, (c) => c.toUpperCase()));
    } else if (val.length > 0) {
      pushCandidate('address_form', val.charAt(0).toUpperCase() + val.slice(1));
    }
  }

  // 2. Periodic Vegetarian Schedule (e.g. "ăn chay ngày rằm hằng tháng", "ăn chay mùng 1 và rằm")
  const hasVeg = stripped.includes('an chay');
  const periodicVegMatch = stripped.match(
    /(?:an chay|chay)\s+(?:vao\s+|moi\s+|dinh ky\s+)?((?:ngay\s+)?(?:ram|mung\s*1|mong\s*1|dau thang|cuoi thang|thu\s*[2-7]|chu nhat|cuoi tuan)(?:\s*(?:,|va|&|den)\s*(?:ngay\s+)?(?:ram|mung\s*1|mong\s*1|dau thang|cuoi thang|thu\s*[2-7]|chu nhat))?(?:\s*(?:hang|moi)\s*(?:thang|tuan))?)/
  );
  if (periodicVegMatch) {
    const schedulePhrase = periodicVegMatch[1].trim();
    // Map back to accented Vietnamese when possible from raw text or clean phrase
    const rawVegMatch = raw.match(/(?:ăn chay|chay)\s+(?:vào\s+|mỗi\s+|định kỳ\s+)?([^.!?\n,;]+)/i);
    const displayPhrase = rawVegMatch ? `Ăn chay ${rawVegMatch[1].trim()}` : `Ăn chay ${schedulePhrase}`;
    pushCandidate('vegetarian_schedule', displayPhrase, 0.98);
  } else if (hasVeg && (stripped.includes('ram') || stripped.includes('mung 1') || stripped.includes('mong 1') || stripped.includes('hang thang') || stripped.includes('moi thang'))) {
    const rawVegMatch = raw.match(/(?:ăn chay|chay)[^.!?\n]*/i);
    pushCandidate('vegetarian_schedule', rawVegMatch ? rawVegMatch[0].trim() : 'Ăn chay định kỳ theo tháng', 0.96);
  } else if (hasVeg) {
    let goal = 'Ăn chay thanh tịnh';
    if (stripped.includes('chay truong')) goal = 'Ăn chay trường';
    pushCandidate('dietary_goal', goal, 0.95);
  }

  // 3. Dietary goals (non-periodic)
  if (!seenKeys.has('dietary_goal')) {
    if (stripped.includes('giam can')) pushCandidate('dietary_goal', 'Giảm cân lành mạnh');
    else if (stripped.includes('tang co')) pushCandidate('dietary_goal', 'Tăng cơ giàu protein');
    else if (stripped.includes('tang can')) pushCandidate('dietary_goal', 'Tăng cân đủ chất');
    else if (stripped.includes('eat clean')) pushCandidate('dietary_goal', 'Eat clean đủ chất');
    else if (stripped.includes('keto')) pushCandidate('dietary_goal', 'Ăn kiêng Keto ít tinh bột');
  }

  // 4. Allergies
  const allergyMatch = raw.match(/(?:dị ứng|kiêng ăn|không ăn được)\s+([^.!?\n,;]+?)(?:\s+nhé|\s+nha|\.|,|;|$)/i);
  if (allergyMatch) {
    pushCandidate('allergies', allergyMatch[1].trim(), 0.98);
  }

  // 5. Disliked foods
  const dislikeMatch = raw.match(/(?:không thích ăn|ghét ăn|không ăn|né món)\s+([^.!?\n,;]+?)(?:\s+nhé|\s+nha|\.|,|;|$)/i);
  if (dislikeMatch && !allergyMatch) {
    const val = dislikeMatch[1].trim();
    if (val.length > 1 && !/^được/i.test(val)) {
      pushCandidate('disliked_foods', val, 0.92);
    }
  }

  // 6. Personal income
  const incomeMatch = raw.match(/(?:thu nhập|lương)(?:\s+(?:của\s+)?(?:tôi|mình|anh|chị|em))?(?:\s+hàng\s+tháng|\s+mỗi\s+tháng|\s+tháng\s+này)?\s*(?:khoảng|tầm|được|là|:|=)?\s*(\d+(?:[.,]\d+)?\s*(?:triệu|tr|củ|k|nghìn|ngàn|đ|vnđ)?(?:\s*\/\s*tháng)?)/i);
  if (incomeMatch) {
    pushCandidate('monthly_income', incomeMatch[1].trim(), 0.95);
  }

  // 7. Monthly food budget & Daily budget
  const monthlyBudgetMatch = raw.match(/(?:ngân sách ăn|tiền ăn|chi tiêu ăn uống)\s*(?:mỗi tháng|hàng tháng|1 tháng|tháng)\s*(?:khoảng|tầm|là|:|=)?\s*(\d+(?:[.,]\d+)?\s*(?:triệu|tr|k|nghìn|ngàn|đ))/i);
  if (monthlyBudgetMatch) {
    pushCandidate('monthly_food_budget', monthlyBudgetMatch[1].trim(), 0.94);
  }

  const dailyBudgetMatch = stripped.match(/(?:ngan sach|moi ngay tieu|moi ngay an|chi tieu moi ngay)\s*(?:khoang|tam|la|:|=)?\s*(\d+[\s.,]*(?:k|nghin|ngan|tr|trieu|d))/);
  if (dailyBudgetMatch && !monthlyBudgetMatch) {
    pushCandidate('daily_budget_target', dailyBudgetMatch[1].trim(), 0.92);
  }

  // 8. Financial / saving goal
  const finGoalMatch = raw.match(/(?:mục tiêu tài chính|muốn tiết kiệm|cần tiết kiệm|muốn để dành|để dành)\s+([^.!?\n;]+?)(?:\s+nhé|\s+nha|\.|;|$)/i);
  if (finGoalMatch) {
    pushCandidate('financial_goal', finGoalMatch[1].trim(), 0.92);
  }

  // 9. Health condition / goal
  const healthHints = [];
  if (stripped.includes('dau da day')) healthHints.push('Đau dạ dày');
  if (stripped.includes('tieu duong')) healthHints.push('Kiểm soát tiểu đường');
  if (stripped.includes('cao huyet ap')) healthHints.push('Hạn chế mặn (cao huyết áp)');
  if (stripped.includes('mo mau')) healthHints.push('Ít dầu mỡ (mỡ máu)');
  if (stripped.includes('tap gym')) healthHints.push('Tập gym cần giàu đạm');
  if (stripped.includes('mang thai') || stripped.includes('bau bi')) healthHints.push('Phụ nữ mang thai');
  if (healthHints.length > 0) {
    pushCandidate('health_goal', healthHints.join(', '), 0.94);
  }

  // 10. Taste preference
  const tasteHints = [];
  if (stripped.includes('an nhat')) tasteHints.push('Ăn nhạt');
  if (stripped.includes('an cay') && !stripped.includes('khong an cay') && !stripped.includes('kieng cay')) tasteHints.push('Thích ăn cay');
  if (stripped.includes('khong an cay') || stripped.includes('kieng cay') || stripped.includes('it cay')) tasteHints.push('Không ăn cay / ít cay');
  if (stripped.includes('it ngot') || stripped.includes('khong an ngot')) tasteHints.push('Ít ngọt');
  if (stripped.includes('it dau mo')) tasteHints.push('Ít dầu mỡ');
  const likeMatch = raw.match(/(?:tôi|mình|anh|chị|em)\s+rất?\s*thích ăn\s+([^.!?\n,;]+)/i);
  if (likeMatch) tasteHints.push(`Thích ${likeMatch[1].trim()}`);
  if (tasteHints.length > 0) {
    pushCandidate('taste_preference', tasteHints.join(', '), 0.9);
  }

  // 11. Household size
  const householdMatch = raw.match(/(?:nhà\s+(?:tôi|mình|có)|gia đình\s+(?:có)?)\s*(\d+\s*người(?:\s*lớn)?(?:\s*\d+\s*trẻ\s*nhỏ)?)/i);
  if (householdMatch) {
    pushCandidate('household_size', householdMatch[1].trim(), 0.93);
  } else if (stripped.includes('song mot minh') || stripped.includes('o tro mot minh') || stripped.includes('o 1 minh')) {
    pushCandidate('household_size', '1 người (sống một mình)', 0.93);
  }

  // 12. Cooking habit
  if (stripped.includes('tu nau') || stripped.includes('hay nau an')) {
    pushCandidate('cooking_habit', 'Thường tự nấu ăn tại nhà', 0.9);
  } else if (stripped.includes('hay an ngoai') || stripped.includes('it khi nau') || stripped.includes('khong co thoi gian nau')) {
    pushCandidate('cooking_habit', 'Ít nấu nướng, thường mua/ăn ngoài', 0.9);
  }

  // 13. Preferred area
  const areaMatch = raw.match(/(?:tôi|mình|em)\s+(?:đang\s+)?(?:ở|sống ở|làm việc ở|làm ở)\s+(quận\s+[^.!?\n,;]+|huyện\s+[^.!?\n,;]+|hải châu|thanh khê|sơn trà|ngũ hành sơn|liên chiểu|cẩm lệ|đà nẵng|hà nội|tp\.?\s*hcm|sài gòn)/i);
  if (areaMatch) {
    pushCandidate('preferred_area', areaMatch[1].trim(), 0.9);
  }

  return candidates;
}

/**
 * LLM-powered AI Memory Detection Skill
 * Extracts subtle or free-form personal facts (goals, income, dietary rules, lifestyle, etc.)
 * Uses a short timeout so chat latency remains responsive.
 */
export async function detectMemoryWithLLMSkill(message, existingProfile = {}) {
  const apiKey =
    env.deepseek?.apiKey ||
    process.env.DEEPSEEK_API_KEY ||
    env.groq?.apiKey ||
    process.env.GROQ_API_KEY;
  const raw = String(message || '').trim();
  if (!apiKey || raw.length < 10) return [];

  const schemaDesc = getSupportedMemorySchema()
    .map((f) => `- ${f.key} (${f.label})`)
    .join('\n');

  const systemPrompt = `Bạn là Skill Trích Xuất Bộ Nhớ Cá Nhân (AI Memory Extractor) cho trợ lý FoodSaver.
Nhiệm vụ: Đọc tin nhắn của người dùng và phát hiện xem có thông tin cá nhân lâu dài nào cần lưu hoặc cập nhật vào bộ nhớ cá nhân không.

Các khóa chuẩn gợi ý:
${schemaDesc}
(Nếu có thông tin cá nhân quan trọng ngoài danh sách trên, có thể đặt key snake_case tiếng Anh ngắn gọn và kèm label tiếng Việt).

Quy tắc:
1. CHỈ trích xuất thông tin ổn định/cá nhân (lịch ăn chay ngày rằm/mùng 1, mục tiêu ăn uống, thu nhập cá nhân, ngân sách, mục tiêu tài chính, dị ứng, món ghét/thích, tình trạng sức khỏe, số người trong nhà, thói quen nấu ăn, giờ ăn, khu vực sống, xưng hô...).
2. KHÔNG lưu câu hỏi nhất thời kiểu "hôm nay ăn gì", "tìm món dưới 30k", "chào bạn".
3. Trả về JSON thuần theo đúng format: {"facts":[{"key":"...","label":"...","category":"...","value":"...","confidence":0.95}]}. Nếu không có gì cần lưu, trả về {"facts":[]}.`;

  try {
    const res = await generateLLMResponseWithMeta({
      systemPrompt,
      messages: [
        {
          role: 'user',
          content: `Bộ nhớ hiện tại: ${JSON.stringify(existingProfile || {})}\nTin nhắn mới: "${raw}"`
        }
      ],
      maxTokens: 320,
      temperature: 0.1,
      responseFormat: { type: 'json_object' },
      signal: AbortSignal.timeout(2200)
    });

    const text = res?.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return [];
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed?.facts)) return [];

    return parsed.facts
      .filter((f) => f && f.key && f.value !== undefined && f.value !== null && String(f.value).trim() !== '')
      .map((f) => ({
        key: String(f.key).trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_'),
        label: f.label ? String(f.label).trim() : undefined,
        category: f.category ? String(f.category).trim() : undefined,
        value: String(f.value).trim(),
        confidence: typeof f.confidence === 'number' ? Math.min(1, Math.max(0.5, f.confidence)) : 0.9
      }));
  } catch {
    return [];
  }
}

/**
 * Unified AI Memory Skill: detects & persists personal facts from natural language
 */
export async function runMemoryDetectionSkill({
  userId = null,
  sessionId = null,
  message = '',
  existingProfile = {},
  useLLM = true
}) {
  const effectiveId = userId || sessionId || 'anonymous';
  const deterministicFacts = detectMemoryCandidatesDeterministic(message);

  // Only invoke LLM memory extractor when message looks like a personal disclosure
  // (saves ~50% Groq TPM tokens on simple food/search/grocery queries)
  const normMsg = stripVietnamese(message);
  const looksLikePersonalInfo =
    /(?:toi |minh |em |anh |chi |luong|thu nhap|ngan sach|muc tieu|tiet kiem|de danh|an chay|di ung|kieng|khong thich|ghet|thich an|da day|tieu duong|huyet ap|gia dinh|nha co|song |o khu|lam o|xung ho|goi toi|goi minh)/.test(
      normMsg
    );

  let llmFacts = [];
  if (useLLM && deterministicFacts.length === 0 && looksLikePersonalInfo) {
    llmFacts = await detectMemoryWithLLMSkill(message, existingProfile);
  }

  // Merge: deterministic takes priority for same key, LLM fills in extra/nuanced facts
  const mergedMap = new Map();
  for (const f of llmFacts) {
    mergedMap.set(f.key, { ...f, source: 'AI_DETECTED' });
  }
  for (const f of deterministicFacts) {
    mergedMap.set(f.key, { ...f, source: 'USER_DECLARED' });
  }

  const candidateFacts = [...mergedMap.values()];
  if (candidateFacts.length === 0) {
    return { updatedFacts: [], dropped: false };
  }

  // Evaluate worthiness (bypass drop if LLM or deterministic high-confidence fact was found)
  const jevEval = await executeJev('memory_worthiness', { input: message });
  const hasHighConfidence = candidateFacts.some((f) => (f.confidence || 0) >= 0.85);
  if (jevEval.decision === 'DROP' && !hasHighConfidence) {
    return { updatedFacts: [], dropped: true };
  }

  const ttlDays = jevEval.decision === 'SAVE_WITH_TTL' && !hasHighConfidence ? 14 : null;
  const saved = await upsertUserMemories({
    effectiveId,
    userId,
    facts: candidateFacts.map((f) => ({
      ...f,
      ttlDays,
      jevScore: Math.max(jevEval.score || 0.9, f.confidence || 0.9)
    }))
  });

  return { updatedFacts: saved, dropped: false };
}

export async function extractAndSaveMemoryAsync({ userId, sessionId, message, existingProfile = {}, useLLM = true }) {
  return runMemoryDetectionSkill({ userId, sessionId, message, existingProfile, useLLM });
}

/**
 * Get all facts for inspection / user transparency (includes durable & inferred facts with Vietnamese labels)
 */
export async function getUserFacts(effectiveId, userId = null) {
  const durable = userId ? await loadDurableUserMemory(userId) : { explicitFacts: {}, inferredFacts: {} };
  const store = userFactsStore.get(effectiveId) || new Map();
  const merged = new Map();

  for (const [k, f] of Object.entries(durable.explicitFacts)) {
    const meta = getMemoryFieldMeta(k);
    merged.set(k, { ...f, label: f.label || meta.label, category: f.category || meta.category });
  }
  for (const [k, f] of Object.entries(durable.inferredFacts)) {
    const meta = getMemoryFieldMeta(k);
    merged.set(k, { ...f, label: f.label || meta.label, category: f.category || meta.category });
  }
  for (const [key, fact] of store.entries()) {
    if (!fact.isSuperseded) {
      const meta = getMemoryFieldMeta(key);
      merged.set(key, { ...fact, label: fact.label || meta.label, category: fact.category || meta.category });
    }
  }
  return [...merged.values()];
}

/**
 * Delete/forget a specific fact (and record rejection for inferred habits so they don't regenerate)
 */
export async function deleteUserFact(effectiveId, key, userId = null) {
  let deleted = false;
  const store = userFactsStore.get(effectiveId);
  if (store && store.has(key)) {
    store.delete(key);
    deleted = true;
  }
  if (userId) {
    try {
      const pref = await prisma.userPreference.findUnique({ where: { userId } });
      const prevMeta = (pref?.chatFacts && typeof pref.chatFacts === 'object') ? pref.chatFacts : {};
      const explicitFacts = { ...(prevMeta.explicitFacts || {}) };
      if (explicitFacts[key]) {
        delete explicitFacts[key];
        deleted = true;
      }
      const rejectedInferences = Array.isArray(prevMeta.rejectedInferences) ? [...prevMeta.rejectedInferences] : [];
      if (key.startsWith('inferred_') && !rejectedInferences.includes(key)) {
        rejectedInferences.push(key);
        deleted = true;
      }
      const updateData = {
        chatFacts: {
          ...prevMeta,
          explicitFacts,
          rejectedInferences
        }
      };
      if (key === 'allergens') updateData.allergens = [];
      if (key === 'dietary_goal') {
        updateData.preferVegetarian = false;
        updateData.strictVegetarian = false;
      }
      await prisma.userPreference.upsert({
        where: { userId },
        update: updateData,
        create: { userId, ...updateData }
      });
    } catch {
      // best effort
    }
  }
  return deleted;
}

/**
 * Clear session memory
 */

// Temporary Session States (e.g. proposed menus, pending calendar updates) with TTL & bounded size
const SESSION_STATE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_STATE_ENTRIES = 500;
const sessionStateStore = new Map();

function pruneSessionStateStore() {
  const now = Date.now();
  for (const [sid, entry] of sessionStateStore.entries()) {
    if (entry && entry.__updatedAt && now - entry.__updatedAt > SESSION_STATE_TTL_MS) {
      sessionStateStore.delete(sid);
    }
  }
  while (sessionStateStore.size > MAX_STATE_ENTRIES) {
    const oldestKey = sessionStateStore.keys().next().value;
    if (!oldestKey) break;
    sessionStateStore.delete(oldestKey);
  }
}

export function setSessionState(sessionId, key, value) {
  if (!sessionStateStore.has(sessionId)) {
    sessionStateStore.set(sessionId, { __updatedAt: Date.now() });
  }
  const state = sessionStateStore.get(sessionId);
  state[key] = value;
  state.__updatedAt = Date.now();
  pruneSessionStateStore();
}

export function getSessionState(sessionId, key) {
  const state = sessionStateStore.get(sessionId);
  if (!state) return key ? undefined : {};
  if (state.__updatedAt && Date.now() - state.__updatedAt > SESSION_STATE_TTL_MS) {
    sessionStateStore.delete(sessionId);
    return key ? undefined : {};
  }
  return key ? state[key] : state;
}

export function clearSessionState(sessionId) {
  sessionStateStore.delete(sessionId);
}

export function clearSessionMemory(effectiveId) {
  sessionStore.delete(effectiveId);
  sessionStateStore.delete(effectiveId);
  return true;
}
