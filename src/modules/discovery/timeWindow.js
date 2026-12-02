export const HANDOVER_BUFFER_MINUTES = 5;

export const TRAVEL_SPEED_KMH = {
  WALKING: 4.5,
  BICYCLE: 12,
  MOTORBIKE: 25,
  DRIVING: 25
};

/**
 * Extract HH:mm in a target timezone (default Asia/Ho_Chi_Minh).
 */
export function getHmInTimezone(date, timeZone = 'Asia/Ho_Chi_Minh') {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute)
  };
}

/**
 * Parse "HH:mm" string onto a reference date in UTC+7 (Asia/Ho_Chi_Minh).
 */
export function buildDateInVnTz(refDate, hmStr, dayOffset = 0) {
  if (!hmStr || typeof hmStr !== 'string') return null;
  const match = hmStr.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  const { year, month, day } = getHmInTimezone(refDate, 'Asia/Ho_Chi_Minh');
  // Asia/Ho_Chi_Minh is fixed UTC+7 (no DST)
  const utcMs = Date.UTC(year, month - 1, day + dayOffset, hour - 7, minute, 0, 0);
  return new Date(utcMs);
}

/**
 * Normalize pickup window start/end timestamps, handling overnight shifts (e.g., 22:00-00:30).
 */
export function parsePickupWindow(listing, now = new Date()) {
  const tz = listing.pickupTimezone || listing.partner?.timezone || 'Asia/Ho_Chi_Minh';
  const startStr = listing.metadata?.pickupStartTimeStr;
  const endStr = listing.metadata?.pickupEndTimeStr;

  let startAt = listing.pickupStartTime ? new Date(listing.pickupStartTime) : null;
  let endAt = listing.pickupEndTime ? new Date(listing.pickupEndTime) : null;
  const expiryAt = listing.expiryAt ? new Date(listing.expiryAt) : null;

  let isOvernight = false;

  if (startStr && endStr) {
    const startMatch = startStr.match(/^(\d{1,2}):(\d{2})$/);
    const endMatch = endStr.match(/^(\d{1,2}):(\d{2})$/);
    if (startMatch && endMatch) {
      const startMins = Number(startMatch[1]) * 60 + Number(startMatch[2]);
      const endMins = Number(endMatch[1]) * 60 + Number(endMatch[2]);
      isOvernight = endMins <= startMins;

      // If stored DateTimes look missing or identical to createdAt/expiryAt, resolve from strings carefully
      if (!startAt || !endAt || endAt <= startAt) {
        const anchor = expiryAt && expiryAt > now ? expiryAt : now;
        const candidateStart = buildDateInVnTz(anchor, startStr, isOvernight ? -1 : 0);
        const candidateEnd = buildDateInVnTz(anchor, endStr, 0);
        if (candidateStart && candidateEnd) {
          startAt = candidateStart;
          endAt = candidateEnd;
        }
      }
    }
  }

  if (!startAt) startAt = now;
  if (!endAt) endAt = expiryAt || new Date(now.getTime() + 2 * 3600000);

  // If overnight shift had endAt <= startAt in raw DB, advance endAt by 1 day
  if (endAt <= startAt) {
    endAt = new Date(endAt.getTime() + 24 * 3600000);
    isOvernight = true;
  }

  const isConfirmed = listing.pickupScheduleConfirmed !== false;

  return {
    timezone: tz,
    startAt,
    endAt,
    expiryAt,
    isOvernight,
    isConfirmed,
    pickupStartStr: startStr || formatHmStr(startAt, tz),
    pickupEndStr: endStr || formatHmStr(endAt, tz)
  };
}

function formatHmStr(date, timeZone = 'Asia/Ho_Chi_Minh') {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

/**
 * Compute travel ETA and pickup completion feasibility with 5-minute handover buffer.
 */
export function computePickupFeasibility({
  listing,
  now = new Date(),
  distanceKm = null,
  travelMode = 'DRIVING',
  etaMinutes = null,
  routeEtaMinutes = null,
  desiredStartAt = null,
  maxPickupAt = null,
  strictDeadline = false,
  requireExactEtaForHardDeadline = false,
  handoverBufferMinutes = HANDOVER_BUFFER_MINUTES
}) {
  const window = parsePickupWindow(listing, now);

  if (!window.isConfirmed) {
    return {
      feasible: false,
      reason: 'PICKUP_SCHEDULE_UNCONFIRMED',
      travelTimeStatus: 'NEEDS_PARTNER_CONFIRM',
      window
    };
  }

  let resolvedEtaMinutes = null;
  let isEstimatedEta = false;

  if (routeEtaMinutes !== null && routeEtaMinutes !== undefined && Number.isFinite(Number(routeEtaMinutes))) {
    resolvedEtaMinutes = Math.max(0, Number(routeEtaMinutes));
  } else if (etaMinutes !== null && etaMinutes !== undefined && Number.isFinite(Number(etaMinutes))) {
    resolvedEtaMinutes = Math.max(0, Number(etaMinutes));
  } else if (distanceKm !== null && distanceKm !== undefined && Number.isFinite(Number(distanceKm))) {
    const speed = TRAVEL_SPEED_KMH[travelMode] || TRAVEL_SPEED_KMH.DRIVING;
    resolvedEtaMinutes = Math.ceil((Number(distanceKm) / speed) * 60);
    isEstimatedEta = true;
  }

  // Spec 1.2: if user set a hard deadline and we only have straight-line distance (no route/explicit ETA)
  if (maxPickupAt && requireExactEtaForHardDeadline && isEstimatedEta) {
    return {
      feasible: false,
      reason: 'NEEDS_TRAVEL_TIME',
      travelTimeStatus: 'NEEDS_TRAVEL_TIME',
      etaMinutes: resolvedEtaMinutes,
      isEstimatedEta: true,
      window
    };
  }

  const effectiveEtaMin = resolvedEtaMinutes ?? 0;
  const arrivalAt = new Date(now.getTime() + effectiveEtaMin * 60000);

  let earliestPickupAt = new Date(Math.max(window.startAt.getTime(), arrivalAt.getTime()));
  if (desiredStartAt) {
    const desired = new Date(desiredStartAt);
    if (desired.getTime() > earliestPickupAt.getTime()) {
      earliestPickupAt = desired;
    }
  }

  const handoverCompleteAt = new Date(earliestPickupAt.getTime() + handoverBufferMinutes * 60000);
  const expiryAt = window.expiryAt || window.endAt;
  const effectiveStoreEndAt = new Date(Math.min(window.endAt.getTime(), expiryAt.getTime()));

  // Must finish handover strictly before expiryAt, and at or before store pickupEndAt
  if (handoverCompleteAt >= expiryAt) {
    return {
      feasible: false,
      reason: 'MISSED_EXPIRY_WITH_BUFFER',
      travelTimeStatus: resolvedEtaMinutes === null ? 'UNKNOWN_LOCATION' : isEstimatedEta ? 'ESTIMATED' : 'EXACT',
      etaMinutes: resolvedEtaMinutes,
      isEstimatedEta,
      earliestPickupAt,
      handoverCompleteAt,
      effectiveDeadlineAt: effectiveStoreEndAt,
      slackMinutes: Math.round((effectiveStoreEndAt.getTime() - handoverCompleteAt.getTime()) / 60000),
      window
    };
  }

  if (handoverCompleteAt > window.endAt) {
    return {
      feasible: false,
      reason: 'MISSED_PICKUP_WINDOW',
      travelTimeStatus: resolvedEtaMinutes === null ? 'UNKNOWN_LOCATION' : isEstimatedEta ? 'ESTIMATED' : 'EXACT',
      etaMinutes: resolvedEtaMinutes,
      isEstimatedEta,
      earliestPickupAt,
      handoverCompleteAt,
      effectiveDeadlineAt: effectiveStoreEndAt,
      slackMinutes: Math.round((effectiveStoreEndAt.getTime() - handoverCompleteAt.getTime()) / 60000),
      window
    };
  }

  let effectiveDeadlineAt = effectiveStoreEndAt;
  if (maxPickupAt) {
    const userMax = new Date(maxPickupAt);
    const missedUserDeadline = strictDeadline
      ? handoverCompleteAt.getTime() >= userMax.getTime()
      : handoverCompleteAt.getTime() > userMax.getTime();

    if (missedUserDeadline) {
      return {
        feasible: false,
        reason: 'MISSED_USER_DEADLINE',
        travelTimeStatus: resolvedEtaMinutes === null ? 'UNKNOWN_LOCATION' : isEstimatedEta ? 'ESTIMATED' : 'EXACT',
        etaMinutes: resolvedEtaMinutes,
        isEstimatedEta,
        earliestPickupAt,
        handoverCompleteAt,
        effectiveDeadlineAt: new Date(Math.min(effectiveStoreEndAt.getTime(), userMax.getTime())),
        slackMinutes: Math.round((userMax.getTime() - handoverCompleteAt.getTime()) / 60000),
        window
      };
    }

    if (userMax.getTime() < effectiveDeadlineAt.getTime()) {
      effectiveDeadlineAt = userMax;
    }
  }

  const slackMinutes = (effectiveDeadlineAt.getTime() - handoverCompleteAt.getTime()) / 60000;

  return {
    feasible: true,
    reason: null,
    travelTimeStatus: resolvedEtaMinutes === null ? 'UNKNOWN_LOCATION' : isEstimatedEta ? 'ESTIMATED' : 'EXACT',
    etaMinutes: resolvedEtaMinutes,
    isEstimatedEta,
    earliestPickupAt,
    handoverCompleteAt,
    effectiveDeadlineAt,
    slackMinutes,
    window
  };
}
