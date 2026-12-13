/**
 * Vietnamese-aware smart search, fuzzy matching, synonym expansion,
 * and autocomplete suggestion builder for FoodSaver Discovery.
 */

export function normalizeVietnamese(input = '') {
  return String(input || '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeNormalized(normStr = '') {
  if (!normStr) return [];
  return normStr.split(' ').filter((t) => t.length >= 1);
}

/**
 * Fast bounded Levenshtein distance (early exit if > maxDist).
 */
export function boundedLevenshtein(a, b, maxDist = 2) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb];
}

const CATEGORY_META = {
  BAKERY: {
    label: 'Bánh mì & Bakery',
    keywords: 'bakery tiem banh banh ngot'
  },
  COOKED_MEAL: {
    label: 'Cơm & Món nóng',
    keywords: 'mon nong do an chin bua trua bua toi'
  },
  DRINKS: {
    label: 'Đồ uống & Trà',
    keywords: 'do uong nuoc uong giai khat'
  },
  FRUITS: {
    label: 'Trái cây tươi',
    keywords: 'trai cay hoa qua'
  },
  GROCERIES: {
    label: 'Thịt cá, Rau củ & Đồ hộp',
    keywords: 'thuc pham tap hoa sieu thi nguyen lieu tuoi song'
  },
  OTHER: {
    label: 'Khác',
    keywords: 'khac'
  }
};

// Bidirectional / directional synonym & typo groups (all normalized ASCII Vietnamese)
const SYNONYM_MAP = {
  'suc xich': ['xuc xich', 'thit nguoi'],
  'xuc xich': ['xuc xich', 'thit nguoi', 'sausage'],
  'sausage': ['xuc xich'],
  'banh my': ['banh mi', 'baguette', 'sourdough'],
  'banh mi': ['banh mi', 'baguette', 'sourdough', 'croissant', 'sung trau'],
  'banh ngot': ['croissant', 'tiramisu', 'cheesecake', 'donut', 'cupcake', 'banh kem'],
  'croisant': ['croissant', 'sung trau'],
  'piza': ['pizza'],
  'susi': ['sushi'],
  'hamburger': ['burger'],
  'bogo': ['burger'],
  'bo go': ['burger'],
  'cafe': ['ca phe', 'cold brew'],
  'coffee': ['ca phe', 'cold brew'],
  'tra sua': ['tra', 'matcha', 'do uong'],
  'do uong': ['tra', 'ca phe', 'sinh to', 'nuoc ep', 'matcha'],
  'nuoc uong': ['tra', 'ca phe', 'sinh to', 'nuoc ep', 'matcha'],
  'thit': ['thit bo', 'thit heo', 'suon', 'uc ga', 'ga ta', 'thit nguoi', 'xuc xich', 'bo bit tet'],
  'thit lon': ['thit heo', 'suon cot let', 'suon heo'],
  'thit heo': ['thit heo', 'suon cot let', 'suon heo'],
  'thit bo': ['than bo', 'bo bit tet', 'pho bo', 'mi y', 'burger bo', 'thit bo'],
  'thit ga': ['uc ga', 'ga ta', 'ga nuong', 'ga chien', 'ga vien', 'ca ri ga', 'com ga'],
  'ca': ['ca hoi', 'ca bien', 'hai san'],
  'ca hoi': ['ca hoi', 'salmon', 'sushi ca hoi'],
  'salmon': ['ca hoi'],
  'hai san': ['ca hoi', 'ca bien', 'tom', 'hai san', 'sushi'],
  'tom': ['tom bien', 'tom su', 'pad thai tom', 'ramen tom', 'hai san'],
  'do hop': ['do hop', 'dong hop', 'lon', 'sup ga'],
  'dong hop': ['do hop', 'dong hop', 'lon'],
  'ca hop': ['do hop', 'dong hop'],
  'thit hop': ['do hop', 'dong hop'],
  'nuoc mam': ['nuoc mam', 'gia vi'],
  'gia vi': ['gia vi', 'nuoc mam', 'dau an', 'dau o liu'],
  'dau an': ['dau an', 'dau o liu'],
  'rau': ['rau cu', 'rau xanh', 'cai bo xoi', 'ca chua', 'ca rot', 'khoai tay', 'salad'],
  'rau cu': ['rau cu', 'ca chua', 'ca rot', 'khoai tay', 'cai bo xoi', 'salad', 'huu co'],
  'hoa qua': ['trai cay', 'dau tay', 'tao do', 'gio trai cay'],
  'trai cay': ['trai cay', 'dau tay', 'tao do', 'gio trai cay', 'vitamin mix'],
  'chay': ['chay', 'thuan chay', 'salad chay', 'ha cao', 'huu co'],
  'vegan': ['chay', 'thuan chay'],
  'trung': ['trung ga', 'trung long dao', 'trung luoc'],
  'mi': ['mi y', 'ramen', 'pad thai'],
  'my': ['mi y', 'ramen', 'pad thai'],
  'spaghetti': ['mi y', 'fettuccine', 'penne'],
  'pasta': ['mi y', 'fettuccine', 'penne'],
  'com': ['com chien', 'com ga', 'com bo', 'com tom', 'com salad', 'com gao lut']
};

export const POPULAR_KEYWORDS = [
  { query: 'Bánh mì', label: 'Bánh mì & Croissant', category: 'BAKERY' },
  { query: 'Cá hồi', label: 'Cá hồi tươi & áp chảo', category: 'GROCERIES' },
  { query: 'Thịt bò', label: 'Thịt bò & Sườn heo', category: 'GROCERIES' },
  { query: 'Xúc xích', label: 'Xúc xích & Đồ nguội', category: 'GROCERIES' },
  { query: 'Đồ hộp', label: 'Đồ hộp cận date', category: 'GROCERIES' },
  { query: 'Nước mắm', label: 'Nước mắm & Gia vị', category: 'GROCERIES' },
  { query: 'Rau củ', label: 'Rau củ hữu cơ Đà Lạt', category: 'GROCERIES' },
  { query: 'Phở bò', label: 'Phở bò & Mì Ramen', category: 'COOKED_MEAL' },
  { query: 'Pizza', label: 'Pizza & Mì Ý', category: 'COOKED_MEAL' },
  { query: 'Trà & Cà phê', label: 'Cà phê, Trà & Nước ép', category: 'DRINKS' },
  { query: 'Trái cây', label: 'Trái cây tươi sạch', category: 'FRUITS' },
  { query: 'Salad chay', label: 'Món chay & Eat clean', category: 'COOKED_MEAL' }
];

function getExpandedPhrases(normQuery) {
  const expanded = new Set();
  if (SYNONYM_MAP[normQuery]) {
    for (const s of SYNONYM_MAP[normQuery]) expanded.add(s);
  }
  const tokens = tokenizeNormalized(normQuery);
  // Only expand single-word synonyms when the user typed a 1-word query
  if (tokens.length === 1 && SYNONYM_MAP[tokens[0]]) {
    for (const s of SYNONYM_MAP[tokens[0]]) expanded.add(s);
  }
  // Check 2-word bigrams for phrases like "suc xich", "ca hoi", "nuoc mam"
  for (let i = 0; i < tokens.length - 1; i++) {
    const bg = `${tokens[i]} ${tokens[i + 1]}`;
    if (SYNONYM_MAP[bg]) {
      for (const s of SYNONYM_MAP[bg]) expanded.add(s);
    }
  }
  return Array.from(expanded);
}

function tokenMatchesWordList(token, words) {
  if (!token) return { hit: false, exact: false };
  for (const w of words) {
    if (w === token) return { hit: true, exact: true };
    if (token.length >= 3 && w.startsWith(token)) return { hit: true, exact: true };
  }
  // Fuzzy match for tokens >= 4 chars (avoids false positives on 2-3 char Vietnamese syllables like "pho", "hoi", "suc")
  if (token.length >= 4) {
    const maxDist = token.length <= 6 ? 1 : 2;
    for (const w of words) {
      if (Math.abs(w.length - token.length) > maxDist) continue;
      if (boundedLevenshtein(token, w, maxDist) <= maxDist) {
        return { hit: true, exact: false };
      }
    }
  }
  return { hit: false, exact: false };
}

function hasPhraseMatch(haystackNorm, phraseNorm) {
  if (!haystackNorm || !phraseNorm) return false;
  if (phraseNorm.length <= 3 && !phraseNorm.includes(' ')) {
    const paddedHay = ` ${haystackNorm} `;
    return paddedHay.includes(` ${phraseNorm} `);
  }
  return haystackNorm.includes(phraseNorm);
}

/**
 * Score a listing against a user search query.
 * Supports:
 * - Vietnamese diacritic-insensitive matching ("banh mi" <-> "Bánh Mì")
 * - Accent-exact priority ("cá" ranks "Cá Hồi / Cá Biển" above "Cà Rốt / Cà Chua")
 * - Word-boundary matching for short syllables ("ca" won't match "cận date" or "cam")
 * - Multi-word non-contiguous token matching ("com ca" <-> "Tô Cơm Salad Cá Hồi")
 * - Fuzzy typo tolerance ("suc xich" <-> "Xúc Xích", "piza" <-> "Pizza")
 * - Semantic synonym & category expansion ("hai san", "do uong", "thit")
 */
export function scoreListingSearch(listing, rawQuery) {
  const rawLower = String(rawQuery || '').trim().toLowerCase();
  const normQ = normalizeVietnamese(rawLower);
  if (!normQ) {
    return { matched: true, score: 1, matchType: 'NONE' };
  }

  const titleRawLower = String(listing.title || '').toLowerCase();
  const hasAccents = rawLower !== normQ;
  const accentBonus =
    hasAccents && (` ${titleRawLower} `.includes(` ${rawLower} `) || titleRawLower.includes(rawLower))
      ? 12
      : 0;

  const titleNorm = normalizeVietnamese(listing.title || '');
  const descNorm = normalizeVietnamese(listing.description || '');
  const partnerNorm = normalizeVietnamese(listing.partner?.businessName || '');
  const branchNorm = normalizeVietnamese(listing.branch?.branchName || '');
  const addrNorm = normalizeVietnamese(listing.pickupAddress || listing.branch?.address || '');
  const catKeywords = CATEGORY_META[listing.category]?.keywords || '';

  const fullHay = `${titleNorm} ${descNorm} ${partnerNorm} ${branchNorm} ${addrNorm}`.trim();
  const titleWords = tokenizeNormalized(titleNorm);
  const hayWords = tokenizeNormalized(fullHay);
  const qTokens = tokenizeNormalized(normQ);

  // 1. Direct normalized phrase in title (highest priority)
  if (hasPhraseMatch(titleNorm, normQ)) {
    const isPrefix = titleNorm.startsWith(`${normQ} `) || titleNorm === normQ;
    return {
      matched: true,
      score: (isPrefix ? 100 : 92) + accentBonus,
      matchType: isPrefix ? 'PREFIX_TITLE' : 'EXACT_TITLE'
    };
  }

  // 2. All query tokens match title words (exact or prefix)
  if (qTokens.length > 0) {
    let exactTitleHits = 0;
    let fuzzyTitleHits = 0;
    for (const tok of qTokens) {
      const m = tokenMatchesWordList(tok, titleWords);
      if (m.hit) {
        if (m.exact) exactTitleHits++;
        else fuzzyTitleHits++;
      }
    }
    if (exactTitleHits === qTokens.length) {
      return { matched: true, score: 86 + accentBonus, matchType: 'TOKEN_TITLE' };
    }
    if (exactTitleHits + fuzzyTitleHits === qTokens.length) {
      return { matched: true, score: 78 + accentBonus, matchType: 'FUZZY' };
    }
  }

  // 3. Direct normalized phrase in description / partner / branch / address
  if (hasPhraseMatch(fullHay, normQ)) {
    return { matched: true, score: 74 + accentBonus, matchType: 'EXACT_DESC' };
  }

  // 4. All query tokens match anywhere in haystack (with fuzzy tolerance)
  if (qTokens.length > 0) {
    let exactHayHits = 0;
    let fuzzyHayHits = 0;
    for (const tok of qTokens) {
      const m = tokenMatchesWordList(tok, hayWords);
      if (m.hit) {
        if (m.exact) exactHayHits++;
        else fuzzyHayHits++;
      }
    }
    if (exactHayHits === qTokens.length) {
      return { matched: true, score: 68, matchType: 'TOKEN_HAY' };
    }
    if (exactHayHits + fuzzyHayHits === qTokens.length) {
      return { matched: true, score: 60, matchType: 'FUZZY' };
    }

    // Partial match only for longer multi-word queries (>= 3 words, at least 67% matched)
    const totalHits = exactHayHits + fuzzyHayHits;
    if (qTokens.length >= 3 && totalHits / qTokens.length >= 0.67 && totalHits >= 2) {
      return { matched: true, score: 42 + Math.round((totalHits / qTokens.length) * 12), matchType: 'PARTIAL' };
    }
  }

  // 5. Synonym / near-meaning expansion
  const synonyms = getExpandedPhrases(normQ);
  for (const syn of synonyms) {
    if (titleNorm.includes(syn)) {
      return { matched: true, score: 64, matchType: 'SYNONYM' };
    }
    if (fullHay.includes(syn)) {
      return { matched: true, score: 52, matchType: 'SYNONYM' };
    }
  }

  // 6. Category-level intent fallback (e.g. searching "tap hoa" or "sieu thi" or "bakery")
  if (catKeywords && qTokens.length > 0) {
    const catWords = tokenizeNormalized(catKeywords);
    const allInCat = qTokens.every((tok) => tokenMatchesWordList(tok, catWords).hit);
    if (allInCat) {
      return { matched: true, score: 38, matchType: 'CATEGORY' };
    }
  }

  return { matched: false, score: 0, matchType: 'NONE' };
}

/**
 * Extract a concise, user-friendly Vietnamese keyword suggestion from a listing title.
 */
function extractConciseKeyword(title = '') {
  const cleaned = String(title || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/^(combo|set|túi|hộp|khay|tô|gói|chai|vỉ|bó|đĩa|mẹt|ổ)\s+\d*\s*/i, '')
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  return words.slice(0, 4).join(' ');
}

/**
 * Build rich autocomplete suggestions (keywords + categories + matching listings)
 * from active candidate listings.
 */
export function buildSearchSuggestions(listings = [], rawQuery = '', { limitListings = 6, limitKeywords = 6 } = {}) {
  const trimmed = String(rawQuery || '').trim();
  const normQ = normalizeVietnamese(trimmed);

  // Empty query -> popular keywords + featured listings
  if (!normQ) {
    const popular = POPULAR_KEYWORDS.map((p) => {
      const count = listings.filter((l) => scoreListingSearch(l, p.query).matched).length;
      return { ...p, matchCount: count };
    })
      .filter((p) => p.matchCount > 0)
      .slice(0, 8);

    return {
      query: '',
      didYouMean: null,
      keywords: popular.map((p) => ({
        text: p.query,
        label: p.label,
        matchCount: p.matchCount,
        type: 'POPULAR'
      })),
      categories: Object.entries(CATEGORY_META)
        .filter(([key]) => key !== 'OTHER')
        .map(([key, meta]) => ({
          id: key,
          label: meta.label,
          matchCount: listings.filter((l) => l.category === key).length
        }))
        .filter((c) => c.matchCount > 0),
      listings: listings.slice(0, limitListings)
    };
  }

  // Score all listings
  const scored = [];
  for (const l of listings) {
    const res = scoreListingSearch(l, trimmed);
    if (res.matched) {
      scored.push({ listing: l, ...res });
    }
  }

  // Sort by search relevance score desc, then distanceKm asc if available
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const da = a.listing.distanceKm ?? 999;
    const db = b.listing.distanceKm ?? 999;
    return da - db;
  });

  // Build deduplicated keyword suggestions
  const kwMap = new Map();

  // Include matching popular keywords first
  for (const p of POPULAR_KEYWORDS) {
    const pNorm = normalizeVietnamese(p.query);
    if (
      pNorm.includes(normQ) ||
      normQ.includes(pNorm) ||
      getExpandedPhrases(normQ).some((s) => pNorm.includes(s) || s.includes(pNorm))
    ) {
      const cnt = listings.filter((l) => scoreListingSearch(l, p.query).matched).length;
      if (cnt > 0 && !kwMap.has(pNorm)) {
        kwMap.set(pNorm, {
          text: p.query,
          label: p.label,
          matchCount: cnt,
          type: 'SUGGESTION'
        });
      }
    }
  }

  // Extract concise phrases from top matching listing titles
  for (const item of scored) {
    if (kwMap.size >= limitKeywords) break;
    const concise = extractConciseKeyword(item.listing.title);
    const cNorm = normalizeVietnamese(concise);
    if (!concise || cNorm.length < 2 || kwMap.has(cNorm)) continue;
    kwMap.set(cNorm, {
      text: concise,
      label: item.listing.title,
      matchCount: 1,
      type: item.matchType === 'FUZZY' || item.matchType === 'SYNONYM' ? 'NEAR_MATCH' : 'SUGGESTION'
    });
  }

  // Detect "Did you mean" when query had typos/no diacritics and top match was fuzzy/synonym
  let didYouMean = null;
  if (scored.length > 0) {
    const topKw = Array.from(kwMap.values())[0];
    if (topKw && normalizeVietnamese(topKw.text) !== normQ) {
      didYouMean = topKw.text;
    } else if (topKw && topKw.text.toLowerCase() !== trimmed.toLowerCase()) {
      // Same ASCII but accented Vietnamese version
      didYouMean = topKw.text;
    }
  }

  // Matching categories
  const catCounts = new Map();
  for (const item of scored) {
    const c = item.listing.category;
    catCounts.set(c, (catCounts.get(c) || 0) + 1);
  }
  const categories = Array.from(catCounts.entries())
    .map(([id, matchCount]) => ({
      id,
      label: CATEGORY_META[id]?.label || id,
      matchCount
    }))
    .sort((a, b) => b.matchCount - a.matchCount)
    .slice(0, 4);

  return {
    query: trimmed,
    didYouMean,
    totalMatches: scored.length,
    keywords: Array.from(kwMap.values()).slice(0, limitKeywords),
    categories,
    listings: scored.slice(0, limitListings).map((s) => ({
      ...s.listing,
      matchScore: s.score,
      matchType: s.matchType
    }))
  };
}
