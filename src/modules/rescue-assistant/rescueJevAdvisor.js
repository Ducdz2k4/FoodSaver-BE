import { env } from '../../config/env.js';
import { generateLLMResponse } from '../chat/llmClient.js';

const ALLOWED_REASON_CODES = new Set([
  'SELLOUT_ON_TRACK',
  'LOW_IMPRESSIONS',
  'LOW_CONVERSION',
  'LOW_DATA_CONFLICT',
  'TRADE_OFF_REVENUE',
  'INSUFFICIENT_DATA'
]);

/**
 * Deterministic grounded explanation strictly matching calculator metrics (used when JEV/LLM unavailable).
 */
export function buildDeterministicRescueExplanation(metrics) {
  const ev = metrics.reasonEvidence;
  const refText =
    ev.referenceShiftCount >= 3
      ? `${ev.referenceShiftCount} ca tương tự (${ev.referenceSource === 'PARTNER_SHIFTS' ? 'của quán' : 'tham chiếu khu vực'})`
      : 'dữ kiện hiện có';

  switch (metrics.reasonCode) {
    case 'SELLOUT_ON_TRACK':
      return `Với ${refText}, dự kiến bán ${ev.baselineSoldQty}/${ev.availableQty} phần trong ${ev.minutesRemaining} phút còn lại. Nên giữ giá ${ev.currentPrice.toLocaleString('vi-VN')}đ.`;
    case 'LOW_IMPRESSIONS':
      return `Lô có ${ev.impressions} lượt thấy so với trung vị ${ev.referenceMedianImpressions} của ${refText}. Còn ${ev.availableQty} phần và ${ev.minutesRemaining} phút nhận, có thể thử tăng hiển thị ở giá hiện tại.`;
    case 'LOW_CONVERSION':
      return `Lô đạt ${ev.impressions} lượt thấy nhưng chỉ có ${ev.ordersCount} đơn (tỷ lệ đặt ${ev.currentConversionRate}%). Giảm 1 bậc còn ${metrics.discountScenario?.unitPrice.toLocaleString('vi-VN')}đ cần bán ${ev.breakevenQty} phần để hòa vốn và ${ev.surpassQty || ev.breakevenQty} phần để vượt giữ giá.`;
    case 'LOW_DATA_CONFLICT':
      return `Lô vừa ít lượt thấy (${ev.impressions}) vừa ít đơn (${ev.ordersCount}), chưa đủ bằng chứng kết luận do giá. Nên tăng hiển thị trước rồi đánh giá lại.`;
    case 'TRADE_OFF_REVENUE':
      if (metrics.discountScenario?.cannotBreakEven) {
        return `Giảm giá không hòa vốn ngay cả khi bán hết ${ev.availableQty} phần (chênh lệch ${metrics.discountScenario.maxTradeOffLoss.toLocaleString('vi-VN')}đ). Mặc định giữ giá, quán có thể chủ động chọn giảm nếu ưu tiên cứu tồn.`;
      }
      return `Còn ${ev.availableQty} phần, dự kiến bán ${ev.baselineSoldQty} phần ở giá ${ev.currentPrice.toLocaleString('vi-VN')}đ trong ${ev.minutesRemaining} phút. Cần bán ${ev.breakevenQty || '?'} phần ở giá giảm để hòa vốn.`;
    default:
      return `Chưa đủ 3 ca tham chiếu để dự báo chắc chắn (còn ${ev.availableQty} phần, ${ev.minutesRemaining} phút nhận). Quán có thể giữ giá hoặc thay đổi giả định số bán trên bảng so sánh.`;
  }
}

/**
 * Resilient JEV + LLM advisor: never alters calculated numbers and always falls back cleanly.
 */
export async function generateRescueAdvisorExplanation(listing, metrics) {
  const fallbackText = buildDeterministicRescueExplanation(metrics);

  if (process.env.FORCE_AI_OFFLINE === 'true') {
    return {
      reasonCode: metrics.reasonCode,
      explanation: fallbackText,
      aiModelUsed: 'deterministic-calculator',
      aiStatus: 'UNAVAILABLE'
    };
  }

  let jevLabel = metrics.reasonCode;
  let modelUsed = 'deterministic-calculator';
  let aiStatus = 'FALLBACK';

  // 1. Optional JEV classification check (non-blocking)
  if (env.jev?.apiKey && env.jev?.apiUrl) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(env.jev.apiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.jev.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: env.jev.model || 'jev-latest',
          state: {
            listing_title: listing.title,
            available_qty: metrics.availableQty,
            minutes_remaining: metrics.minutesRemaining,
            impressions: metrics.reasonEvidence.impressions,
            reference_median_impressions: metrics.reasonEvidence.referenceMedianImpressions,
            orders_count: metrics.reasonEvidence.ordersCount,
            baseline_sold_qty: metrics.reasonEvidence.baselineSoldQty,
            breakeven_qty: metrics.reasonEvidence.breakevenQty,
            rule_reason_code: metrics.reasonCode
          },
          questions: {
            cause: {
              type: 'choice',
              instructions: 'Verify the primary diagnostic label from the observed lot metrics.',
              choices: [...ALLOWED_REASON_CODES]
            }
          }
        }),
        signal: controller.signal
      });
      clearTimeout(t);
      if (res.ok) {
        const data = await res.json();
        const c = data.answers?.cause?.choice;
        if (c && ALLOWED_REASON_CODES.has(c)) {
          jevLabel = c;
        }
        modelUsed = data.model || 'jev-latest';
        aiStatus = 'OK';
      }
    } catch {
      // Fall back cleanly
    }
  }

  // 2. Concise LLM explanation strictly grounded in metrics (max 2 sentences)
  if (env.groq?.apiKey) {
    try {
      const prompt = `Chỉ dùng đúng các con số sau để viết tối đa 2 câu tiếng Việt giải thích ngắn gọn cho chủ quán vì sao phương án "${metrics.recommendedAction}" đáng cân nhắc:
- Tồn khả dụng: ${metrics.availableQty} phần, còn ${metrics.minutesRemaining} phút nhận
- Lượt thấy: ${metrics.reasonEvidence.impressions}, trung vị tham chiếu: ${metrics.reasonEvidence.referenceMedianImpressions ?? 'chưa có'}, nguồn: ${metrics.reasonEvidence.referenceSource} (${metrics.reasonEvidence.referenceShiftCount} ca)
- Đơn đặt: ${metrics.reasonEvidence.ordersCount}, dự kiến bán giữ giá: ${metrics.reasonEvidence.baselineSoldQty} phần
- Giá hiện tại: ${metrics.currentPrice}đ${metrics.discountScenario ? `, giá giảm đề xuất: ${metrics.discountScenario.unitPrice}đ, hòa vốn: ${metrics.discountScenario.breakevenQty ?? 'không hòa vốn'} phần` : ''}
Không bịa thêm số mới.`;

      const text = await generateLLMResponse({
        systemPrompt: 'Bạn là trợ lý dữ liệu FoodSaver. Trả lời đúng 1-2 câu súc tích, trích số chính xác.',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 160,
        temperature: 0.2
      });

      if (text && text.length > 10) {
        return {
          reasonCode: metrics.reasonCode, // keep rule-calibrated code if JEV disagrees or align cleanly
          jevVerifiedLabel: jevLabel,
          explanation: text,
          aiModelUsed: env.groq.model || modelUsed,
          aiStatus: 'OK'
        };
      }
    } catch {
      // Fall back cleanly
    }
  }

  return {
    reasonCode: metrics.reasonCode,
    jevVerifiedLabel: jevLabel,
    explanation: fallbackText,
    aiModelUsed: modelUsed,
    aiStatus
  };
}
