import { env } from '../../config/env.js';
import { ApiError } from './apiError.js';

/**
 * Đánh giá món ăn cận date bằng mô hình AI System One: Jev (TypeSafe AI)
 * @param {Object} listing - Thông tin món ăn
 * @returns {Promise<{ urgencyScore: number, wasteRisk: string, shouldDeepDiscount: boolean, confidence: number }>}
 */
export async function evaluateListingWithJev(listing) {
  const hoursRemaining = Math.max(
    0.1,
    (new Date(listing.expiryAt).getTime() - Date.now()) / 3600000
  );

  const deterministicFallback = () => {
    let wasteRisk = 'LOW';
    let urgencyScore = 0.25;
    if (hoursRemaining <= 2) {
      wasteRisk = 'CRITICAL';
      urgencyScore = 0.92;
    } else if (hoursRemaining <= 4) {
      wasteRisk = 'HIGH';
      urgencyScore = 0.72;
    } else if (hoursRemaining <= 8) {
      wasteRisk = 'MEDIUM';
      urgencyScore = 0.48;
    }
    const orig = Number(listing.originalPrice || 0);
    const disc = Number(listing.discountPrice || 0);
    const discountRatio = orig > 0 ? (orig - disc) / orig : 0;
    const shouldDeepDiscount = hoursRemaining <= 2 && Number(listing.quantity || 0) >= 5 && discountRatio < 0.7;

    return {
      urgencyScore,
      wasteRisk,
      shouldDeepDiscount,
      confidence: 0.75,
      modelUsed: 'rule-fallback-v1',
      aiStatus: 'FALLBACK'
    };
  };

  if (!env.jev.apiKey || !env.jev.apiUrl) {
    return deterministicFallback();
  }

  const payload = {
    model: env.jev.model || 'jev-latest',
    state: {
      title: listing.title,
      category: listing.category,
      hours_until_expiry: Number(hoursRemaining.toFixed(2)),
      quantity_remaining: listing.quantity,
      original_price_vnd: Number(listing.originalPrice),
      discount_price_vnd: Number(listing.discountPrice),
      pickup_window: `${listing.pickupStartTime} - ${listing.pickupEndTime}`
    },
    questions: {
      waste_risk: {
        type: 'choice',
        instructions:
          'Evaluate the risk of this surplus food becoming waste based on expiry hours remaining, quantity, and food category perishability.',
        criteria: {
          LOW: 'Surplus food has plenty of time remaining (>8h) and very low waste risk',
          MEDIUM: 'Surplus food has moderate time (4h-8h) with normal risk',
          HIGH: 'Surplus food has tight time window (2h-4h) with considerable waste risk',
          CRITICAL: 'Surplus food expires in under 2 hours with extreme risk of food waste'
        }
      },
      urgency_score: {
        type: 'score',
        instructions:
          'Rate the urgency of rescue intervention from level 0 (not urgent) to level 4 (critical emergency rescue needed)',
        criteria: [
          'Level 0: Not urgent at all',
          'Level 1: Low urgency',
          'Level 2: Moderate urgency',
          'Level 3: High urgency',
          'Level 4: Critical emergency rescue within 2 hours'
        ]
      },
      should_deep_discount: {
        type: 'noul',
        instructions:
          'Should the merchant apply a deep clearance discount of 70% or more to guarantee complete sellout before closing?'
      }
    }
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);
    const response = await fetch(env.jev.apiUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.jev.apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'FoodSaver-SystemOne/1.0'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      const errText = await response.text();
      console.warn(`[Jev AI Fallback] Status ${response.status}: ${errText}`);
      return deterministicFallback();
    }

    const data = await response.json();
    const answers = data.answers || {};

    const rawScore = answers.urgency_score?.score ?? 2.0; // scale 0-4
    const normalizedScore = Number(Math.min(1.0, Math.max(0.0, rawScore / 4)).toFixed(2));
    const wasteRisk = answers.waste_risk?.choice || 'MEDIUM';
    const confidence = answers.waste_risk?.confidence ?? 0.8;
    const shouldDeepDiscount = (answers.should_deep_discount?.noul ?? 0.5) >= 0.5;

    return {
      urgencyScore: normalizedScore,
      wasteRisk,
      shouldDeepDiscount,
      confidence,
      modelUsed: data.model,
      aiStatus: 'OK'
    };
  } catch (error) {
    console.warn('[Jev AI Fallback - network/timeout]:', error.message);
    return deterministicFallback();
  }
}
