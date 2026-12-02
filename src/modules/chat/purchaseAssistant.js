import { prisma } from '../../config/database.js';
import { DiscoveryService } from '../discovery/discovery.service.js';
import { buildDateInVnTz } from '../discovery/timeWindow.js';
import { stripVN } from './jevEngine.js';
import { resolveChatLocation, extractExplicitAreaFromMessage } from './locationResolver.js';

const VN_WORD_NUMBERS = {
  mot: 1,
  hai: 2,
  ba: 3,
  bon: 4,
  nam: 5,
  sau: 6,
  bay: 7,
  tam: 8,
  chin: 9,
  muoi: 10
};

const ALLERGEN_KEYWORDS = [
  { key: 'peanut', label: 'đậu phộng', patterns: ['dau phong', 'lac', 'peanut'] },
  { key: 'seafood', label: 'hải sản', patterns: ['hai san', 'tom', 'cua', 'seafood', 'shellfish'] },
  { key: 'dairy', label: 'sữa', patterns: ['sua bo', 'lactose', 'dairy', 'bo sua'] },
  { key: 'gluten', label: 'gluten', patterns: ['gluten', 'lua mi'] },
  { key: 'egg', label: 'trứng', patterns: ['trung', 'egg'] },
  { key: 'soy', label: 'đậu nành', patterns: ['dau nanh', 'soy'] }
];

const CATEGORY_KEYWORDS = [
  { cat: 'BAKERY', patterns: ['banh mi', 'banh ngot', 'banh', 'croissant', 'bakery', 'donut'] },
  { cat: 'COOKED_MEAL', patterns: ['com', 'bun', 'pho', 'mi', 'mon nong', 'chao', 'goi cuon'] },
  { cat: 'DRINKS', patterns: ['tra sua', 'nuoc ep', 'do uong', 'tra', 'ca phe', 'sinh to'] },
  { cat: 'FRUITS', patterns: ['trai cay', 'hoa qua', 'rau cu'] },
  { cat: 'GROCERIES', patterns: ['tien loi', 'tap hoa', 'sua chua', 'rau sach'] }
];

function parseMoneyAmount(numStr, unitStr) {
  const num = parseFloat(String(numStr).replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  const u = (unitStr || '').toLowerCase();
  if (u === 'k' || u === 'nghin' || u === 'ngan') return Math.round(num * 1000);
  if (u === 'tr' || u === 'trieu') return Math.round(num * 1000000);
  if (num < 1000 && !u) return Math.round(num * 1000);
  return Math.round(num);
}

/**
 * Parse Vietnamese natural-language purchase constraints deterministically.
 */
export function parseVietnamesePurchaseConstraints(message, prevConstraints = null, now = new Date()) {
  const norm = stripVN(message);

  // Check conversational selection / follow-up commands first
  const selectMatch = norm.match(/(?:chon|lay|dat)\s*(?:mon|the|lua chon)?\s*(?:thu\s*)?(nhat|dau tien|hai|ba|1|2|3)/);
  let selectedCardIndex = null;
  if (selectMatch) {
    const token = selectMatch[1];
    if (token === 'nhat' || token === 'dau tien' || token === '1') selectedCardIndex = 0;
    else if (token === 'hai' || token === '2') selectedCardIndex = 1;
    else if (token === 'ba' || token === '3') selectedCardIndex = 2;
  }

  const wantsOrderNow =
    norm.includes('dat giup luon') ||
    norm.includes('dat luon') ||
    norm.includes('chot don') ||
    selectedCardIndex !== null;

  const wantsDifferentOptions =
    norm.includes('co gi khac khong') ||
    norm.includes('mon khac') ||
    norm.includes('doi mon khac') ||
    norm.includes('lua chon khac');

  const isAllergenVerifyQuestion =
    (norm.includes('co chac') || norm.includes('co chua') || norm.includes('di ung')) &&
    ALLERGEN_KEYWORDS.some((a) => a.patterns.some((p) => norm.includes(p)));

  const isFollowUpModification =
    Boolean(prevConstraints) &&
    (norm.includes('nhu luc nay') ||
      norm.includes('nhu cu') ||
      norm.includes('nhung chi con') ||
      norm.includes('cung duoc') ||
      norm.includes('noi len') ||
      norm.includes('noi ngan sach') ||
      norm.includes('mo rong ban kinh') ||
      norm.includes('chap nhan muc') ||
      norm.includes('doi thanh') ||
      norm.includes('chi con'));

  const base = isFollowUpModification || wantsDifferentOptions
    ? { ...prevConstraints }
    : {
        quantity: 1,
        inferredFromPeople: false,
        ltTotalPrice: null,
        maxTotalPrice: null,
        maxUnitPrice: null,
        softBudget: null,
        strictVegetarian: false,
        preferVegetarian: false,
        excludeAllergens: [],
        preferredCategories: [],
        categoryFilter: null,
        pickupAfter: null,
        pickupBefore: null,
        strictDeadline: false,
        ambiguousTimePrompt: null,
        radiusKm: prevConstraints?.radiusKm || 5
      };

  // 1. Quantity / people
  const qtyNumericMatch = norm.match(/(\d+)\s*(?:phan|suat|hop|tui|cai|chiec)/);
  const qtyWordMatch = norm.match(/\b(mot|hai|ba|bon|nam|sau|bay|tam|chin|muoi)\s*(?:phan|suat|hop|tui|cai|chiec)\b/);
  const peopleNumericMatch = norm.match(/(\d+)\s*(?:nguoi|ban|khau phan)/);
  const peopleWordMatch = norm.match(/\b(mot|hai|ba|bon|nam)\s*(?:nguoi|khau phan)\b/);

  if (qtyNumericMatch) {
    base.quantity = Math.max(1, parseInt(qtyNumericMatch[1], 10));
    base.inferredFromPeople = false;
  } else if (qtyWordMatch) {
    base.quantity = VN_WORD_NUMBERS[qtyWordMatch[1]] || 1;
    base.inferredFromPeople = false;
  } else if (peopleNumericMatch) {
    base.quantity = Math.max(1, parseInt(peopleNumericMatch[1], 10));
    base.inferredFromPeople = true;
  } else if (peopleWordMatch) {
    base.quantity = VN_WORD_NUMBERS[peopleWordMatch[1]] || 2;
    base.inferredFromPeople = true;
  }

  // 2. Budget parsing: per-portion vs strict "<" vs inclusive "<=" vs soft "tầm"
  const perUnitMatch = norm.match(/moi\s*(?:phan|suat)\s*(?:toi da|duoi|khong qua|<=|<)?\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|d|vnd)?/);
  if (perUnitMatch) {
    base.maxUnitPrice = parseMoneyAmount(perUnitMatch[1], perUnitMatch[2] || 'k');
  }

  const ltMatch = norm.match(/(?:duoi|<)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|tr|trieu|d|vnd|dong)?/);
  const maxMatch = norm.match(/(?:toi da|khong qua|dung|duoc|<=|chi con)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|tr|trieu|d|vnd|dong)?/);
  const softMatch = norm.match(/(?:tam|khoang)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|tr|trieu|d|vnd|dong)?/);
  const bareMatch = norm.match(/(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan)/);

  if (ltMatch && !norm.includes('moi phan duoi') && !norm.includes('cung duoc')) {
    base.ltTotalPrice = parseMoneyAmount(ltMatch[1], ltMatch[2] || 'k');
    base.maxTotalPrice = null;
    base.softBudget = null;
  } else if (maxMatch && !norm.includes('moi phan toi da')) {
    base.maxTotalPrice = parseMoneyAmount(maxMatch[1], maxMatch[2] || 'k');
    base.ltTotalPrice = null;
    base.softBudget = null;
  } else if (softMatch) {
    base.softBudget = parseMoneyAmount(softMatch[1], softMatch[2] || 'k');
    base.maxTotalPrice = null;
    base.ltTotalPrice = null;
  } else if (isFollowUpModification && bareMatch) {
    base.maxTotalPrice = parseMoneyAmount(bareMatch[1], bareMatch[2]);
    base.ltTotalPrice = null;
  } else if (!perUnitMatch && bareMatch && !base.ltTotalPrice && !base.maxTotalPrice) {
    base.maxTotalPrice = parseMoneyAmount(bareMatch[1], bareMatch[2]);
  }

  // 3. Radius
  const radMatch = norm.match(/(?:trong|ban kinh|gan)\s*(\d+(?:[.,]\d+)?)\s*km/);
  if (radMatch) {
    base.radiusKm = Math.min(20, Math.max(0.5, parseFloat(radMatch[1].replace(',', '.'))));
  }

  // 4. Dietary & Allergens
  if (norm.includes('uu tien mon chay') || norm.includes('uu tien chay')) {
    base.preferVegetarian = true;
    base.strictVegetarian = false;
  } else if (norm.includes('chi an chay') || norm.includes('mon chay') || norm.includes('phan chay') || norm.includes('an chay')) {
    base.strictVegetarian = true;
  }
  if (norm.includes('com ga') || norm.includes('thit') || norm.includes('hai san')) {
    base.strictVegetarian = false;
  }

  for (const a of ALLERGEN_KEYWORDS) {
    const mentioned = a.patterns.some((p) => norm.includes(p));
    if (mentioned && (norm.includes('khong') || norm.includes('di ung') || norm.includes('tranh'))) {
      if (!base.excludeAllergens.includes(a.key)) {
        base.excludeAllergens.push(a.key);
      }
    }
  }

  // 5. Category
  const matchedCats = [];
  for (const c of CATEGORY_KEYWORDS) {
    if (c.patterns.some((p) => norm.includes(p))) {
      matchedCats.push(c.cat);
    }
  }
  if (norm.includes('chi xem') || norm.includes('hom nay chi')) {
    if (matchedCats.length > 0) base.categoryFilter = matchedCats[0];
  } else if (matchedCats.length > 0) {
    base.preferredCategories = matchedCats;
  }

  // 6. Time parsing ("lấy trước 18:45", "chậm nhất 18:45", "sau 18:00", ambiguous "lúc 7 giờ")
  base.ambiguousTimePrompt = null;
  const beforeMatch = norm.match(/(?:lay\s*)?(truoc|cham nhat)\s*(\d{1,2})(?:[:h](\d{2})|\s*gio(?:\s*(\d{1,2}))?)?/);
  if (beforeMatch) {
    const isStrict = beforeMatch[1] === 'truoc';
    const hh = String(Math.min(23, Number(beforeMatch[2]))).padStart(2, '0');
    const mm = String(Math.min(59, Number(beforeMatch[3] || beforeMatch[4] || 0))).padStart(2, '0');
    let targetDt = buildDateInVnTz(now, `${hh}:${mm}`, 0);
    if (targetDt && targetDt.getTime() < now.getTime() - 12 * 3600000) {
      targetDt = buildDateInVnTz(now, `${hh}:${mm}`, 1);
    }
    base.pickupBefore = targetDt ? targetDt.toISOString() : null;
    base.strictDeadline = isStrict;
  }

  const afterMatch = norm.match(/(?:lay\s*)?sau\s*(\d{1,2})(?:[:h](\d{2})|\s*gio(?:\s*(\d{1,2}))?)?/);
  if (afterMatch) {
    const hh = String(Math.min(23, Number(afterMatch[1]))).padStart(2, '0');
    const mm = String(Math.min(59, Number(afterMatch[2] || afterMatch[3] || 0))).padStart(2, '0');
    const targetDt = buildDateInVnTz(now, `${hh}:${mm}`, 0);
    base.pickupAfter = targetDt ? targetDt.toISOString() : null;
  }

  const ambiguousHourMatch = norm.match(/luc\s*(\d{1,2})\s*(?:gio|h)\b/);
  if (
    ambiguousHourMatch &&
    !norm.includes('sang') &&
    !norm.includes('chieu') &&
    !norm.includes('toi') &&
    !norm.includes('dem') &&
    Number(ambiguousHourMatch[1]) >= 1 &&
    Number(ambiguousHourMatch[1]) <= 12
  ) {
    const hr = Number(ambiguousHourMatch[1]);
    base.ambiguousTimePrompt = `Bạn muốn nhận lúc ${hr}:00 sáng hay ${hr + 12}:00 (${hr} giờ tối) ạ?`;
  }

  if (isFollowUpModification && prevConstraints) {
    const radiusRel = norm.match(/(?:ban kinh|mo rong)\s*(\d+)\s*km/);
    if (radiusRel) {
      base.radiusKm = Math.max(1, Number(radiusRel[1]));
    }
    const acceptBudgetMatch = norm.match(/chap nhan muc\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|d|vnd)?/);
    if (acceptBudgetMatch) {
      const amt = parseMoneyAmount(acceptBudgetMatch[1], acceptBudgetMatch[2] || 'd');
      if (amt !== null) {
        base.maxTotalPrice = amt;
        base.ltTotalPrice = null;
      }
    }
    if (norm.includes('noi ngan sach') && (base.maxTotalPrice || base.ltTotalPrice)) {
      const addK = norm.match(/(\d+)\s*k/);
      const delta = addK ? Number(addK[1]) * 1000 : 10000;
      if (base.ltTotalPrice) {
        base.ltTotalPrice = base.ltTotalPrice + delta;
      } else if (base.maxTotalPrice) {
        base.maxTotalPrice = base.maxTotalPrice + delta;
      }
    }
  }

  // Time-of-day hints ("toi nay", "chieu nay", "trua nay")
  if (!base.pickupAfter && !base.pickupBefore) {
    if (norm.includes('toi nay')) {
      const dt = buildDateInVnTz(now, 17, 0);
      base.pickupAfter = dt ? dt.toISOString() : now.toISOString();
    } else if (norm.includes('chieu nay')) {
      const dt = buildDateInVnTz(now, 14, 0);
      base.pickupAfter = dt ? dt.toISOString() : now.toISOString();
    } else if (norm.includes('trua nay')) {
      const dt = buildDateInVnTz(now, 11, 0);
      base.pickupAfter = dt ? dt.toISOString() : now.toISOString();
    }
  }

  return {
    constraints: base,
    selectedCardIndex,
    wantsOrderNow,
    wantsDifferentOptions,
    isAllergenVerifyQuestion
  };
}

/**
 * Determine whether a message should be routed to the Condition-Based Rescue Purchase Assistant.
 */
export function isRescuePurchaseQuery(message, hasPurchaseContext = false) {
  const norm = stripVN(message);

  // Never steal meal-planning / self-cooking requests
  if (
    norm.includes('thuc don') ||
    norm.includes('tu nau') ||
    norm.includes('cong thuc') ||
    /\b\d+\s*ngay\b/.test(norm)
  ) {
    return false;
  }

  if (
    norm.includes('giai cuu') ||
    norm.includes('can date') ||
    norm.includes('deal') ||
    norm.includes('gio vang') ||
    norm.includes('lay truoc') ||
    norm.includes('cham nhat') ||
    norm.includes('dau phong') ||
    norm.includes('di ung') ||
    norm.includes('dat giup luon') ||
    norm.includes('chon mon thu') ||
    norm.includes('gan toi')
  ) {
    return true;
  }

  const hasExplicitArea = Boolean(extractExplicitAreaFromMessage(message));
  const hasBudgetSignal =
    /(?:duoi|toi da|khong qua|tam|khoang|<|<=)\s*\d+(?:[.,]\d+)?\s*(?:k|nghin|ngan|d|vnd)?/.test(norm) ||
    /\b\d+(?:[.,]\d+)?\s*(?:k|nghin|ngan)\b/.test(norm);
  const hasSearchVerbOrTime =
    norm.includes('co gi') ||
    norm.includes('mon nao') ||
    norm.includes('quan nao') ||
    norm.includes('tim') ||
    norm.includes('toi nay') ||
    norm.includes('chieu nay') ||
    norm.includes('trua nay');

  if ((hasExplicitArea && (hasBudgetSignal || hasSearchVerbOrTime)) || (hasBudgetSignal && hasSearchVerbOrTime)) {
    return true;
  }

  const hasPortionAndBudget =
    /(\d+|hai|ba|bon)\s*(?:phan|suat|nguoi)/.test(norm) &&
    (/(\d+)\s*(?:k|nghin|ngan)/.test(norm) || norm.includes('chay') || norm.includes('truoc') || norm.includes('lay'));

  if (hasPortionAndBudget) return true;

  if (
    hasPurchaseContext &&
    (norm.includes('nhu luc nay') ||
      norm.includes('cung duoc') ||
      norm.includes('co gi khac khong') ||
      norm.includes('chi con') ||
      norm.includes('mo rong ban kinh') ||
      norm.includes('chap nhan muc') ||
      norm.includes('noi ngan sach') ||
      norm.includes('co chac'))
  ) {
    return true;
  }

  return false;
}

/**
 * Execute the Condition-Based Vietnamese Purchase Assistant pipeline.
 * Works identically with or without LLM (uses DiscoveryService directly).
 */
export async function handleRescuePurchaseFlow({
  message,
  userId = null,
  sessionId,
  user = null,
  location = null,
  sessionState = {},
  now = new Date()
}) {
  const prevState = sessionState.purchaseState || null;
  const parsed = parseVietnamesePurchaseConstraints(message, prevState?.constraints || null, now);
  const { constraints, selectedCardIndex, wantsOrderNow, wantsDifferentOptions, isAllergenVerifyQuestion } = parsed;

  // Check saved UserPreference for allergy conflict (Spec 1.1)
  let savedPrefs = null;
  let userProfile = null;
  if (userId) {
    [savedPrefs, userProfile] = await Promise.all([
      prisma.userPreference.findUnique({ where: { userId } }),
      prisma.userProfile.findUnique({ where: { userId } })
    ]);
  }

  // Handle ambiguous time question first
  if (constraints.ambiguousTimePrompt) {
    return {
      intent: 'RESCUE_PURCHASE_CLARIFY',
      replyText: constraints.ambiguousTimePrompt,
      richCards: null,
      quickSuggestions: ['19:00 tối nay', '07:00 sáng mai'],
      nextPurchaseState: { ...(prevState || {}), constraints }
    };
  }

  // Handle allergen verification question about an existing recommended card (Spec 4.1)
  if (isAllergenVerifyQuestion && prevState?.lastCards?.length > 0) {
    const targetCard = prevState.lastCards[selectedCardIndex ?? 0];
    const liveListing = await prisma.listing.findUnique({
      where: { id: targetCard.id },
      include: { partner: true }
    });
    const info = liveListing?.allergenInfo;
    let replyText = '';
    if (!info || info.verified !== true) {
      replyText = `Hiện tại quán "${liveListing?.partner?.businessName || targetCard.partnerName}" chưa xác nhận đầy đủ thông tin dị nguyên / nguy cơ tiếp xúc chéo cho món "${targetCard.title}". Trạng thái hiện tại: **Chưa đủ thông tin dị ứng** — bạn nên nhắn hỏi quán trực tiếp trước khi đặt.`;
    } else if (info.crossContaminationRisk) {
      replyText = `Quán xác nhận món "${targetCard.title}" có **nguy cơ tiếp xúc chéo** trong bếp. Nếu bạn dị ứng nghiêm trọng, mình không khuyến nghị đặt món này.`;
    } else {
      const freeList = Array.isArray(info.freeFrom) && info.freeFrom.length > 0 ? info.freeFrom.join(', ') : 'không ghi nhận rõ';
      const containsList = Array.isArray(info.contains) && info.contains.length > 0 ? info.contains.join(', ') : 'không có';
      replyText = `Theo thông tin quán "${liveListing.partner.businessName}" đã khai báo: món "${liveListing.title}" được xác nhận không chứa [${freeList}] (thành phần ghi nhận: ${containsList}, tiếp xúc chéo: không).`;
    }

    return {
      intent: 'RESCUE_PURCHASE_ALLERGEN_CHECK',
      replyText,
      richCards: {
        type: 'rescue_purchase_cards',
        data: {
          cards: prevState.lastCards,
          constraints,
          requestId: prevState.lastRequestId
        }
      },
      quickSuggestions: ['Đặt giúp luôn', 'Có gì khác không?'],
      nextPurchaseState: prevState
    };
  }

  // Handle card selection ("Chọn món thứ hai" / "Đặt giúp luôn") -> live stock & price check (Spec 4 & 4.1)
  if (wantsOrderNow && prevState?.lastCards?.length > 0) {
    const idx = selectedCardIndex !== null ? selectedCardIndex : 0;
    const chosenCard = prevState.lastCards[idx];
    if (!chosenCard) {
      return {
        intent: 'RESCUE_PURCHASE_SEARCH',
        replyText: `Lần gợi ý trước chỉ có ${prevState.lastCards.length} lựa chọn, không có thẻ thứ ${idx + 1}. Bạn muốn xem lại danh sách mới không?`,
        richCards: null,
        quickSuggestions: ['Tìm lại món phù hợp'],
        nextPurchaseState: prevState
      };
    }

    const liveListing = await prisma.listing.findUnique({
      where: { id: chosenCard.id },
      include: { partner: true }
    });

    const requestedQty = constraints.quantity || chosenCard.quantityRequested || 1;
    const isAvailable =
      liveListing &&
      ['AVAILABLE', 'EXPIRING_SOON'].includes(liveListing.status) &&
      new Date(liveListing.expiryAt) > now &&
      Number(liveListing.quantity) >= requestedQty;

    if (!isAvailable) {
      // Spec 4.1: Do NOT silently substitute another card at position 2; report out of stock & re-query
      const refreshFeed = await runDiscoveryForChat({
        constraints,
        user,
        location,
        userProfile,
        excludeListingIds: [chosenCard.id],
        sessionId,
        now
      });
      const newCards = formatPurchaseCards(refreshFeed, constraints);
      return {
        intent: 'RESCUE_PURCHASE_OUT_OF_STOCK',
        replyText: `Rất tiếc, món **${chosenCard.title}** (lựa chọn thứ ${idx + 1}) vừa hết hàng hoặc không còn đủ ${requestedQty} phần. Mình đã tìm lại ${newCards.length} phương án khác đang còn hàng theo đúng điều kiện của bạn:`,
        richCards: {
          type: 'rescue_purchase_cards',
          data: {
            cards: newCards,
            constraints,
            requestId: refreshFeed.requestId,
            relaxationSuggestions: refreshFeed.relaxationSuggestions
          }
        },
        quickSuggestions: newCards.length > 0 ? ['Chọn món thứ nhất', 'Có gì khác không?'] : ['Nới ngân sách thêm 5k', 'Mở rộng bán kính'],
        nextPurchaseState: {
          constraints,
          lastCards: newCards,
          lastRequestId: refreshFeed.requestId,
          shownListingIds: [...(prevState.shownListingIds || []), ...newCards.map((c) => c.id)]
        }
      };
    }

    // Check if price changed since card was shown
    const liveUnitPrice = Number(liveListing.discountPrice);
    const oldUnitPrice = Number(chosenCard.unitPrice);
    const priceChanged = liveUnitPrice !== oldUnitPrice;
    const liveTotal = liveUnitPrice * requestedQty;

    await DiscoveryService.recordEvents({
      requestId: prevState.lastRequestId || `chat_req_${Date.now()}`,
      sessionKey: sessionId,
      userId,
      surface: 'CHAT',
      events: [{ listingId: liveListing.id, rank: idx + 1, eventType: 'CLICK' }]
    }).catch(() => {});

    const checkoutUrl = `/checkout/${liveListing.id}?qty=${requestedQty}&reqId=${encodeURIComponent(
      prevState.lastRequestId || ''
    )}&surface=CHAT&seenPrice=${oldUnitPrice}`;

    return {
      intent: 'RESCUE_PURCHASE_CONFIRM',
      replyText: priceChanged
        ? `Mình đã kiểm tra lại **${liveListing.title}**: giá vừa cập nhật từ **${oldUnitPrice.toLocaleString('vi-VN')}đ** sang **${liveUnitPrice.toLocaleString('vi-VN')}đ/phần** (tổng ${requestedQty} phần: **${liveTotal.toLocaleString('vi-VN')}đ**). Bạn xác nhận đặt tại bước thanh toán nhé.`
        : `Mình đã kiểm tra tồn kho thực tế cho **${liveListing.title}**: còn đủ ${liveListing.quantity} phần, tổng **${requestedQty} phần = ${liveTotal.toLocaleString('vi-VN')}đ** tại **${liveListing.partner.businessName}**. Bấm nút bên dưới để xác nhận đặt hàng nhé!`,
      richCards: {
        type: 'rescue_checkout_confirm',
        data: {
          listingId: liveListing.id,
          title: liveListing.title,
          partnerName: liveListing.partner.businessName,
          pickupAddress: liveListing.pickupAddress,
          pickupWindow: `${liveListing.metadata?.pickupStartTimeStr || '18:00'} - ${liveListing.metadata?.pickupEndTimeStr || '21:30'}`,
          quantity: requestedQty,
          unitPrice: liveUnitPrice,
          oldUnitPrice: priceChanged ? oldUnitPrice : null,
          priceChanged,
          totalPayable: liveTotal,
          checkoutUrl
        }
      },
      quickSuggestions: ['Chọn món khác', 'Có gì khác không?'],
      nextPurchaseState: prevState
    };
  }

  // Check if saved allergy conflicts with search text (Spec 1.1)
  const savedAllergens = Array.isArray(savedPrefs?.allergens) ? savedPrefs.allergens : [];
  if (savedAllergens.length > 0 && !stripVN(message).includes('cho ban') && !stripVN(message).includes('mua ho')) {
    const norm = stripVN(message);
    for (const a of ALLERGEN_KEYWORDS) {
      if (savedAllergens.includes(a.key) && a.patterns.some((p) => norm.includes(p)) && !norm.includes('khong')) {
        return {
          intent: 'RESCUE_PURCHASE_ALLERGY_CONFLICT',
          replyText: `Hồ sơ của bạn đang ghi nhận tránh **${a.label}**. Món bạn vừa nhắc có thể chứa thành phần này — bạn đang tìm cho mình hay mua hộ cho người khác, và có muốn tiếp tục áp dụng điều kiện tránh ${a.label} cho lần tìm này không?`,
          richCards: null,
          quickSuggestions: [`Vẫn tránh ${a.label}`, 'Mua hộ bạn, tạm bỏ điều kiện này'],
          nextPurchaseState: { ...(prevState || {}), constraints }
        };
      }
    }
  }

  // Resolve origin location strictly via Section 1 priority (including saved preferred_area)
  const resolvedLoc = resolveChatLocation({
    message,
    requestLocation: location,
    sessionConfirmedLocation: prevState?.confirmedLocation || null,
    userProfile,
    savedPrefs
  });

  if (resolvedLoc.status === 'MISSING' || resolvedLoc.status === 'AMBIGUOUS') {
    return {
      intent: 'RESCUE_PURCHASE_ASK_LOCATION',
      replyText: resolvedLoc.question,
      richCards: null,
      quickSuggestions: ['Khu vực Hải Châu', 'Khu vực Liên Chiểu', 'Khu vực Sơn Trà'],
      nextPurchaseState: { ...(prevState || {}), constraints }
    };
  }

  const nextConfirmedLocation = resolvedLoc.isOneOff
    ? prevState?.confirmedLocation || null
    : {
        lat: resolvedLoc.lat,
        lng: resolvedLoc.lng,
        areaKey: resolvedLoc.areaKey,
        address: resolvedLoc.address,
        source: resolvedLoc.source
      };

  const excludeListingIds = wantsDifferentOptions ? prevState?.shownListingIds || [] : [];
  let feed;
  try {
    feed = await runDiscoveryForChat({
      constraints,
      user,
      location: resolvedLoc,
      userProfile,
      excludeListingIds,
      sessionId,
      now
    });
  } catch (err) {
    return {
      intent: 'RESCUE_PURCHASE_ERROR',
      replyText: 'Xin lỗi, hệ thống tra cứu suất ăn đang gặp sự cố tạm thời. Bạn vui lòng bấm thử lại nhé!',
      richCards: null,
      quickSuggestions: ['Thử tìm lại'],
      nextPurchaseState: { ...(prevState || {}), constraints, confirmedLocation: nextConfirmedLocation }
    };
  }

  let cards = formatPurchaseCards(feed, constraints);
  let softBudgetNote = '';

  // Handle soft budget ("tầm 80k") only when user explicitly used soft phrasing ("tầm"/"khoảng")
  if (cards.length === 0 && constraints.softBudget && !constraints.ltTotalPrice && !constraints.maxTotalPrice) {
    try {
      const softFeed = await runDiscoveryForChat({
        constraints: { ...constraints, maxTotalPrice: Math.round(constraints.softBudget * 1.2), softBudget: null },
        user,
        location: resolvedLoc,
        userProfile,
        excludeListingIds,
        sessionId,
        now
      });
      if (softFeed.items.length > 0) {
        cards = formatPurchaseCards(softFeed, constraints).map((c) => ({
          ...c,
          overBudgetVnd: Math.max(0, c.totalPayable - constraints.softBudget)
        }));
        softBudgetNote = ` (mức mục tiêu ${constraints.softBudget.toLocaleString('vi-VN')}đ không có món khớp, các phương án dưới đây có ghi rõ phần chênh lệch).`;
      }
    } catch {
      // ignore soft fallback failure
    }
  }

  const assumptionNote = constraints.inferredFromPeople
    ? `Mình đang tìm theo giả định **${constraints.quantity} phần** cho ${constraints.quantity} người (bạn có thể đổi số phần nếu muốn). `
    : '';

  if (cards.length === 0) {
    const reasonsText =
      feed.relaxationSuggestions?.length > 0
        ? feed.relaxationSuggestions.map((s) => `- ${s.message}`).join('\n')
        : '- Không có lô món nào đáp ứng đủ toàn bộ điều kiện cùng lúc trong khu vực hiện tại.';

    const quickBtns = [];
    for (const s of feed.relaxationSuggestions || []) {
      if (s.type === 'RELAX_BUDGET') quickBtns.push(`Chấp nhận mức ${s.suggestedValue.toLocaleString('vi-VN')}đ`);
      if (s.type === 'RELAX_RADIUS') quickBtns.push(`Mở rộng bán kính ${s.suggestedValue}km`);
    }
    if (quickBtns.length === 0) quickBtns.push('Mở rộng bán kính 10km', 'Tìm tất cả món gần đây');

    const condParts = [`khu vực **${resolvedLoc.address}**`, `bán kính ${constraints.radiusKm || 5}km`, `${constraints.quantity || 1} phần`];
    if (constraints.ltTotalPrice) condParts.push(`dưới ${constraints.ltTotalPrice.toLocaleString('vi-VN')}đ`);
    else if (constraints.maxTotalPrice) condParts.push(`tối đa ${constraints.maxTotalPrice.toLocaleString('vi-VN')}đ`);

    return {
      intent: 'RESCUE_PURCHASE_EMPTY',
      replyText: `${assumptionNote}Hiện chưa có suất ăn nào phù hợp tại ${condParts.join(', ')}:\n${reasonsText}\nBạn muốn nới bán kính, đổi ngân sách hay gợi ý món tự nấu?`,
      richCards: {
        type: 'rescue_purchase_cards',
        data: {
          cards: [],
          constraints,
          location: resolvedLoc,
          requestId: feed.requestId,
          relaxationSuggestions: feed.relaxationSuggestions
        }
      },
      quickSuggestions: quickBtns,
      nextPurchaseState: {
        constraints,
        confirmedLocation: nextConfirmedLocation,
        lastCards: [],
        lastRequestId: feed.requestId,
        shownListingIds: prevState?.shownListingIds || []
      }
    };
  }

  const lines = cards.map((c, idx) => {
    const completeStr = c.handoverCompleteAt
      ? new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' }).format(
          new Date(c.handoverCompleteAt)
        )
      : c.pickupEndTime;
    const vegStr = constraints.strictVegetarian ? ' Quán xác nhận món chay.' : '';
    const distStr = c.distanceKm !== undefined ? ` (~${c.distanceKm} km)` : '';
    const overStr = c.overBudgetVnd ? ` (vượt mục tiêu ${c.overBudgetVnd.toLocaleString('vi-VN')}đ)` : '';
    return `${idx + 1}. **${c.title}** (${c.partnerName}${distStr}) — ${c.quantityRequested} phần, tổng **${c.totalPayable.toLocaleString('vi-VN')}đ**${overStr}, còn ${c.remainingQty} phần.${vegStr} Địa chỉ: ${c.pickupAddress}. Hạn lấy: ${c.pickupEndTime} (dự kiến xong ${completeStr}).`;
  });

  const replyText = `${assumptionNote}Mình tìm được ${cards.length} suất tại **${resolvedLoc.address}**${softBudgetNote}:\n${lines.join('\n')}\nBạn có thể bấm **Đặt giữ** trên thẻ hoặc nhắn "Chọn món thứ nhất / thứ hai" nhé.`;

  const shownIds = [...new Set([...(prevState?.shownListingIds || []), ...cards.map((c) => c.id)])];

  return {
    intent: 'RESCUE_PURCHASE_SEARCH',
    replyText,
    richCards: {
      type: 'rescue_purchase_cards',
      data: {
        cards,
        constraints,
        location: resolvedLoc,
        requestId: feed.requestId,
        locationMeta: feed.locationMeta
      }
    },
    quickSuggestions: ['Chọn món thứ nhất', 'Có gì khác không?', 'Đặt giúp luôn'],
    nextPurchaseState: {
      constraints,
      confirmedLocation: nextConfirmedLocation,
      lastCards: cards,
      lastRequestId: feed.requestId,
      shownListingIds: shownIds
    }
  };
}

async function runDiscoveryForChat({ constraints, user, location, userProfile, excludeListingIds, sessionId, now }) {
  const lat = location?.lat ?? (userProfile?.defaultLat ? Number(userProfile.defaultLat) : undefined);
  const lng = location?.lng ?? (userProfile?.defaultLng ? Number(userProfile.defaultLng) : undefined);

  return DiscoveryService.getFeed(
    {
      now,
      surface: 'CHAT',
      sortBy: 'FOR_YOU',
      sessionKey: sessionId,
      lat,
      lng,
      areaKey: location?.areaKey || undefined,
      radiusKm: constraints.radiusKm || 5,
      quantity: constraints.quantity || 1,
      category: constraints.categoryFilter || undefined,
      preferredCategories: constraints.preferredCategories,
      maxTotalPrice: constraints.maxTotalPrice ?? constraints.softBudget ?? undefined,
      ltTotalPrice: constraints.ltTotalPrice ?? undefined,
      maxUnitPrice: constraints.maxUnitPrice ?? undefined,
      strictVegetarian: constraints.strictVegetarian,
      preferVegetarian: constraints.preferVegetarian,
      excludeAllergens: constraints.excludeAllergens,
      pickupAfter: constraints.pickupAfter || undefined,
      pickupBefore: constraints.pickupBefore || undefined,
      strictDeadline: constraints.strictDeadline,
      etaMinutes: location?.etaMinutes,
      excludeListingIds,
      limit: 3,
      page: 1
    },
    user
  );
}

function formatPurchaseCards(feed, constraints) {
  return (feed.items || []).slice(0, 3).map((item) => ({
    id: item.id,
    title: item.title,
    partnerId: item.partnerId,
    partnerName: item.partnerName,
    pickupAddress: item.pickupAddress,
    unitPrice: item.discountPrice,
    originalPrice: item.originalPrice,
    quantityRequested: constraints.quantity || 1,
    availableQty: item.quantity,
    totalPayable: item.totalPayable,
    pickupStartTime: item.pickupStartTime,
    pickupEndTime: item.pickupEndTime,
    handoverCompleteAt: item.handoverCompleteAt,
    distanceKm: item.distanceKm,
    etaMinutes: item.etaMinutes,
    isEstimatedEta: item.isEstimatedEta,
    isVegetarianVerified: item.isVegetarianVerified,
    allergenInfo: item.allergenInfo,
    reasons: item.reasons,
    imageUrl: item.imageUrls?.[0] || null,
    requestId: feed.requestId,
    checkoutUrl: `/checkout/${item.id}?qty=${constraints.quantity || 1}&reqId=${encodeURIComponent(
      feed.requestId
    )}&surface=CHAT&seenPrice=${item.discountPrice}`
  }));
}
