import { AdminAnalyticsService } from './analytics.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';

export const AdminAnalyticsController = {
  getDiscoveryMetrics: asyncHandler(async (req, res) => {
    const data = await AdminAnalyticsService.getDiscoveryMetrics(req.query);
    return ApiResponse.success(res, {
      message: 'Lấy báo cáo hiệu quả khám phá & đối soát thành công',
      data
    });
  }),

  runAbBenchmark: asyncHandler(async (req, res) => {
    const data = await AdminAnalyticsService.runAbBenchmark(req.body || {});
    return ApiResponse.success(res, {
      message: 'Chạy thí nghiệm đối chứng A/B/C hoàn tất',
      data
    });
  }),

  getRescueAudit: asyncHandler(async (req, res) => {
    const result = await AdminAnalyticsService.getRescueProposalAudit(req.query);
    return ApiResponse.success(res, {
      message: 'Lấy lịch sử kiểm toán đề xuất cứu tồn thành công',
      data: result.proposals,
      meta: result.meta
    });
  })
};
