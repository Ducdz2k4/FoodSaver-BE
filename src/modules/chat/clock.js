const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Returns current Date (supports injectable clock for deterministic tests).
 */
export function getNow(clock = null) {
  if (typeof clock === 'function') {
    const val = clock();
    return val instanceof Date ? val : new Date(val);
  }
  if (clock instanceof Date) return new Date(clock.getTime());
  if (typeof clock === 'string' || typeof clock === 'number') return new Date(clock);
  return new Date();
}

/**
 * Extracts calendar components in Asia/Ho_Chi_Minh (UTC+7).
 */
export function getVnDateParts(dateInput = new Date()) {
  const base = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const vnShifted = new Date(base.getTime() + VN_OFFSET_MS);
  const year = vnShifted.getUTCFullYear();
  const month = vnShifted.getUTCMonth() + 1;
  const day = vnShifted.getUTCDate();
  const hour = vnShifted.getUTCHours();
  const minute = vnShifted.getUTCMinutes();
  const second = vnShifted.getUTCSeconds();
  const weekday = vnShifted.getUTCDay(); // 0 = Sun .. 6 = Sat
  const isoDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, hour, minute, second, weekday, isoDate };
}

/**
 * Adds N calendar days to a YYYY-MM-DD string safely.
 */
export function addDaysToIsoDate(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return utc.toISOString().slice(0, 10);
}

/**
 * Builds list of N consecutive YYYY-MM-DD dates starting at startIso.
 */
export function buildDateRange(startIso, days) {
  const list = [];
  const count = Math.max(1, Number(days || 1));
  for (let i = 0; i < count; i++) {
    list.push(addDaysToIsoDate(startIso, i));
  }
  return list;
}

export function formatIsoDateVN(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return '';
  const parts = isoDate.split('-');
  if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
  return isoDate;
}

function stripVN(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolves Vietnamese relative or explicit date phrases in Asia/Ho_Chi_Minh timezone.
 * Returns null if the text contains NO date phrase (so callers can inherit proposal/session dates).
 */
export function resolveVietnameseDate(text, { clock = null } = {}) {
  const norm = stripVN(text);
  if (!norm) return null;

  const nowParts = getVnDateParts(getNow(clock));
  const todayIso = nowParts.isoDate;

  // Explicit YYYY-MM-DD
  const isoMatch = norm.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  // Explicit DD/MM/YYYY or DD-MM-YYYY
  const fullVnMatch = norm.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](20\d{2})\b/);
  if (fullVnMatch) {
    const [, d, m, y] = fullVnMatch;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  // Explicit DD/MM (roll over to next year if already passed > 30 days? keep current year unless explicitly past)
  const shortVnMatch = norm.match(/\b(\d{1,2})[\/\-](\d{1,2})\b/);
  if (shortVnMatch) {
    const dayNum = Number(shortVnMatch[1]);
    const monthNum = Number(shortVnMatch[2]);
    if (dayNum >= 1 && dayNum <= 31 && monthNum >= 1 && monthNum <= 12) {
      let targetYear = nowParts.year;
      const candidate = `${targetYear}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      if (candidate < todayIso && (nowParts.month - monthNum) > 6) {
        targetYear += 1;
      }
      return `${targetYear}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    }
  }

  // Relative phrases
  if (norm.includes('ngay kia') || norm.includes('ngay mot')) {
    return addDaysToIsoDate(todayIso, 2);
  }
  if (norm.includes('ngay mai') || norm.includes('ngay tiep theo') || /\bmai\b/.test(norm)) {
    return addDaysToIsoDate(todayIso, 1);
  }
  if (norm.includes('hom nay') || /\btoi nay\b/.test(norm) || /\bchieu nay\b/.test(norm) || /\btrua nay\b/.test(norm) || /\bsang nay\b/.test(norm)) {
    return todayIso;
  }

  // Weekday in week ("thu 2".."thu 7", "chu nhat")
  const weekdayMap = [
    { re: /\b(?:chu nhat|cn)\b/, day: 0 },
    { re: /\b(?:thu 2|thu hai|t2)\b/, day: 1 },
    { re: /\b(?:thu 3|thu ba|t3)\b/, day: 2 },
    { re: /\b(?:thu 4|thu tu|t4)\b/, day: 3 },
    { re: /\b(?:thu 5|thu nam|t5)\b/, day: 4 },
    { re: /\b(?:thu 6|thu sau|t6)\b/, day: 5 },
    { re: /\b(?:thu 7|thu bay|t7)\b/, day: 6 }
  ];
  for (const item of weekdayMap) {
    if (item.re.test(norm)) {
      let diff = (item.day - nowParts.weekday + 7) % 7;
      if (norm.includes('tuan sau') || norm.includes('tuan toi')) {
        diff += 7;
      } else if (diff === 0 && !norm.includes('nay')) {
        diff = 7;
      }
      return addDaysToIsoDate(todayIso, diff);
    }
  }

  return null;
}
