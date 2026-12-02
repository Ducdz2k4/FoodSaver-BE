import { stripVN } from './jevEngine.js';

const KNOWN_AREAS = [
  { areaKey: 'hai_chau', label: 'Hải Châu (Đà Nẵng)', lat: 16.0678, lng: 108.2208, patterns: ['hai chau'] },
  { areaKey: 'son_tra', label: 'Sơn Trà (Đà Nẵng)', lat: 16.0908, lng: 108.2464, patterns: ['son tra'] },
  { areaKey: 'thanh_khe', label: 'Thanh Khê (Đà Nẵng)', lat: 16.0631, lng: 108.1843, patterns: ['thanh khe'] },
  { areaKey: 'lien_chieu', label: 'Liên Chiểu (Đà Nẵng)', lat: 16.052, lng: 108.1615, patterns: ['lien chieu', 'hoa khanh'] },
  { areaKey: 'ngu_hanh_son', label: 'Ngũ Hành Sơn (Đà Nẵng)', lat: 16.0176, lng: 108.2496, patterns: ['ngu hanh son'] },
  { areaKey: 'cam_le', label: 'Cẩm Lệ (Đà Nẵng)', lat: 16.0174, lng: 108.1981, patterns: ['cam le'] },
  { areaKey: 'quan_1', label: 'Quận 1 (TP.HCM)', lat: 10.7756, lng: 106.7019, patterns: ['quan 1', 'q1', 'ben thanh'] },
  { areaKey: 'quan_3', label: 'Quận 3 (TP.HCM)', lat: 10.7843, lng: 106.6844, patterns: ['quan 3', 'q3'] },
  { areaKey: 'binh_thanh', label: 'Bình Thạnh (TP.HCM)', lat: 10.8105, lng: 106.7091, patterns: ['binh thanh'] },
  { areaKey: 'cau_giay', label: 'Cầu Giấy (Hà Nội)', lat: 21.0362, lng: 105.7906, patterns: ['cau giay'] },
  { areaKey: 'dong_da', label: 'Đống Đa (Hà Nội)', lat: 21.0181, lng: 105.8292, patterns: ['dong da'] }
];

const AMBIGUOUS_PLACES = [
  { pattern: 'trung tam', hint: 'Bạn muốn tìm ở trung tâm quận/thành phố nào (VD: Hải Châu, Quận 1)?' },
  { pattern: 'gan truong', hint: 'Bạn đang ở gần trường nào (VD: ĐH Duy Tân Hòa Khánh, ĐH Bách Khoa...)?' },
  { pattern: 'phu my', hint: 'Có nhiều khu vực tên Phú Mỹ (Đà Nẵng, TP.HCM, Bà Rịa). Bạn muốn tìm ở tỉnh/quận nào?' }
];

/**
 * Match any free-text area string (e.g. saved preferred_area = "Hải Châu") to known coordinates.
 */
export function resolveKnownAreaByText(text) {
  const norm = stripVN(text);
  if (!norm) return null;
  for (const area of KNOWN_AREAS) {
    if (area.patterns.some((p) => norm.includes(p))) {
      return {
        areaKey: area.areaKey,
        label: area.label,
        lat: area.lat,
        lng: area.lng
      };
    }
  }
  return null;
}

/**
 * Dynamic geocoding for arbitrary Vietnamese addresses/districts/cities
 * Falls back to Nominatim (OSM) when not in fast local cache.
 */
export async function geocodeAreaAsync(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const local = resolveKnownAreaByText(raw);
  if (local) return local;

  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'json');
    url.searchParams.set('countrycodes', 'vn');
    url.searchParams.set('limit', '1');
    url.searchParams.set('q', raw);

    const res = await fetch(url.toString(), {
      headers: { 'User-Agent': 'FoodSaver/1.0 (location-resolver)' },
      signal: AbortSignal.timeout(2200)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const hit = Array.isArray(data) ? data[0] : null;
    if (!hit) return null;
    const lat = Number(hit.lat);
    const lng = Number(hit.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return {
      areaKey: stripVN(raw).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''),
      label: hit.display_name?.split(',').slice(0, 2).join(', ').trim() || raw,
      lat,
      lng
    };
  } catch {
    return null;
  }
}

/**
 * Extracts explicit area mention in current user message.
 */
export function extractExplicitAreaFromMessage(message) {
  const norm = stripVN(message);
  if (!norm) return null;

  const isForSomeoneElse =
    norm.includes('cho ban') ||
    norm.includes('tim ho') ||
    norm.includes('mua ho') ||
    norm.includes('gui cho ban');

  for (const area of KNOWN_AREAS) {
    if (area.patterns.some((p) => norm.includes(p))) {
      return {
        status: 'RESOLVED',
        areaKey: area.areaKey,
        label: area.label,
        lat: area.lat,
        lng: area.lng,
        source: isForSomeoneElse ? 'message_oneoff' : 'message_explicit',
        isOneOff: isForSomeoneElse
      };
    }
  }

  // Check ambiguous landmark mentions when user asks "ở X" without a known area
  const explicitAtMatch = norm.match(/(?:o|tai|khu vuc|gan)\s+([a-z0-9\s]{3,30})/);
  if (explicitAtMatch) {
    for (const amb of AMBIGUOUS_PLACES) {
      if (explicitAtMatch[1].includes(amb.pattern)) {
        return {
          status: 'AMBIGUOUS',
          hint: amb.hint,
          rawMention: explicitAtMatch[1].trim()
        };
      }
    }
  }

  return null;
}

/**
 * Resolves location strictly following Section 1 priority:
 * 1. Explicit location in current message
 * 2. Confirmed location in ongoing search session state
 * 3. Active app selector location (with non-default source & valid coordinates)
 * 4. Reliable user profile coordinates
 * 5. Ask once (MISSING_LOCATION / AMBIGUOUS_LOCATION) — never fabricate default city coordinates.
 */
export function resolveChatLocation({
  message = '',
  requestLocation = null,
  sessionConfirmedLocation = null,
  userProfile = null,
  savedPrefs = null,
  profileFacts = null
}) {
  // 1. Explicit area in current message
  const msgArea = extractExplicitAreaFromMessage(message);
  if (msgArea) {
    if (msgArea.status === 'AMBIGUOUS') {
      return {
        status: 'AMBIGUOUS',
        question: msgArea.hint,
        source: 'message_ambiguous'
      };
    }
    return {
      status: 'RESOLVED',
      lat: msgArea.lat,
      lng: msgArea.lng,
      areaKey: msgArea.areaKey,
      address: msgArea.label,
      source: msgArea.source,
      isOneOff: msgArea.isOneOff
    };
  }

  // 2. Confirmed location in ongoing search
  if (
    sessionConfirmedLocation &&
    Number.isFinite(Number(sessionConfirmedLocation.lat)) &&
    Number.isFinite(Number(sessionConfirmedLocation.lng))
  ) {
    return {
      status: 'RESOLVED',
      lat: Number(sessionConfirmedLocation.lat),
      lng: Number(sessionConfirmedLocation.lng),
      areaKey: sessionConfirmedLocation.areaKey || undefined,
      address: sessionConfirmedLocation.address || 'Vị trí đã xác nhận',
      source: 'session_confirmed',
      isOneOff: false
    };
  }

  // 3. Active app selector location (exclude unconfirmed default fallback)
  const reqSource = requestLocation?.source || 'app_selector';
  const hasReqCoords =
    requestLocation &&
    Number.isFinite(Number(requestLocation.lat)) &&
    Number.isFinite(Number(requestLocation.lng)) &&
    reqSource !== 'default' &&
    reqSource !== 'DEFAULT_FALLBACK';

  if (hasReqCoords) {
    return {
      status: 'RESOLVED',
      lat: Number(requestLocation.lat),
      lng: Number(requestLocation.lng),
      areaKey: requestLocation.areaKey || undefined,
      address: requestLocation.address || 'Vị trí đang chọn',
      source: reqSource,
      isOneOff: false
    };
  }

  // 4. Reliable user profile coordinates
  if (
    userProfile &&
    userProfile.defaultLat != null &&
    userProfile.defaultLng != null &&
    Number.isFinite(Number(userProfile.defaultLat)) &&
    Number.isFinite(Number(userProfile.defaultLng))
  ) {
    return {
      status: 'RESOLVED',
      lat: Number(userProfile.defaultLat),
      lng: Number(userProfile.defaultLng),
      areaKey: undefined,
      address: userProfile.address || 'Địa chỉ hồ sơ',
      source: 'profile',
      isOneOff: false
    };
  }

  // 4b. Saved preferred_area in AI memory / UserPreference.chatFacts or UserProfile.address
  const savedAreaText =
    profileFacts?.preferred_area ||
    savedPrefs?.chatFacts?.explicitFacts?.preferred_area?.value ||
    userProfile?.address ||
    '';
  const matchedSavedArea = resolveKnownAreaByText(savedAreaText);
  if (matchedSavedArea) {
    return {
      status: 'RESOLVED',
      lat: matchedSavedArea.lat,
      lng: matchedSavedArea.lng,
      areaKey: matchedSavedArea.areaKey,
      address: matchedSavedArea.label,
      source: 'saved_memory',
      isOneOff: false
    };
  }

  // 4c. If requestLocation had an explicit areaKey (even without lat/lng)
  if (requestLocation?.areaKey) {
    return {
      status: 'RESOLVED',
      lat: undefined,
      lng: undefined,
      areaKey: requestLocation.areaKey,
      address: requestLocation.address || requestLocation.areaKey,
      source: reqSource,
      isOneOff: false
    };
  }

  // 5. Missing location -> ask once
  return {
    status: 'MISSING',
    question:
      'Mình chưa rõ khu vực bạn muốn tìm suất ăn. Bạn vui lòng chọn vị trí trên thanh địa chỉ hoặc nhắn tên quận/khu vực (VD: Hải Châu, Sơn Trà, Quận 1...) nhé!',
    source: 'missing'
  };
}
