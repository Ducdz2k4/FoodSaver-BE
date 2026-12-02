import { RescueService } from './rescue.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';

export const RescueController = {
  getOverview: asyncHandler(async (req, res) => {
    const includeAll = req.query.includeAll !== 'false';
    const data = await RescueService.getPartnerOverview(req.user.id, { includeAll });
    return ApiResponse.success(res, {
      message: 'Lấy bảng trợ lý cứu tồn cuối ca thành công',
      data
    });
  }),

  evaluateListing: asyncHandler(async (req, res) => {
    const { whatIfSoldQty } = req.body || {};
    const data = await RescueService.evaluateListing(req.user.id, req.params.listingId, {
      whatIfSoldQty: whatIfSoldQty !== undefined ? Number(whatIfSoldQty) : null
    });
    return ApiResponse.success(res, {
      message: 'Đã tính toán phương án cứu tồn cho lô món ăn',
      data
    });
  }),

  decideProposal: asyncHandler(async (req, res) => {
    const data = await RescueService.decideProposal(req.user.id, req.params.id, req.body);
    return ApiResponse.success(res, {
      message: 'Đã ghi nhận quyết định cho đề xuất cứu tồn',
      data
    });
  }),

  endBoost: asyncHandler(async (req, res) => {
    const data = await RescueService.endBoost(req.user.id, req.params.id);
    return ApiResponse.success(res, {
      message: 'Đã kết thúc ưu tiên hiển thị cho lô món ăn',
      data
    });
  }),

  updatePricingPolicy: asyncHandler(async (req, res) => {
    const data = await RescueService.updateListingPricingPolicy(
      req.user.id,
      req.params.listingId,
      req.body
    );
    return ApiResponse.success(res, {
      message: 'Đã cập nhật giá sàn và bước giảm giá',
      data
    });
  }),

  getReconciliation: asyncHandler(async (req, res) => {
    const data = await RescueService.getProposalReconciliation(req.user.id, req.params.id);
    return ApiResponse.success(res, {
      message: 'Lấy bảng đối chiếu cuối ca thành công',
      data
    });
  })
};
