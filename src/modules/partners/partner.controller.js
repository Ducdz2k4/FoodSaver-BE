import { PartnerService } from './partner.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';

export const PartnerController = {
  apply: asyncHandler(async (req, res) => {
    const result = await PartnerService.applyPartner(req.user.id, req.body);
    return ApiResponse.created(res, {
      message: 'Nộp hồ sơ đối tác thành công. Vui lòng chờ Ban Quản Trị xét duyệt trong 2-24 giờ',
      data: result
    });
  }),

  getMyProfile: asyncHandler(async (req, res) => {
    const result = await PartnerService.getMyPartnerProfile(req.user.id);
    return ApiResponse.success(res, {
      message: 'Lấy thông tin hồ sơ đối tác thành công',
      data: result
    });
  }),

  getPendingPartners: asyncHandler(async (_req, res) => {
    const result = await PartnerService.getPendingPartners();
    return ApiResponse.success(res, {
      message: 'Lấy danh sách hồ sơ đối tác chờ duyệt thành công',
      data: result
    });
  }),

  getAllPartners: asyncHandler(async (req, res) => {
    const result = await PartnerService.getPartners({
      status: req.query.status,
      suspended: req.query.suspended,
      search: req.query.search
    });
    return ApiResponse.success(res, {
      message: 'Lấy danh sách hồ sơ đối tác thành công',
      data: result.partners,
      meta: result.meta
    });
  }),

  verifyPartner: asyncHandler(async (req, res) => {
    const result = await PartnerService.verifyPartner(req.params.id, req.user.id, req.body);
    const actionLabel = req.body.status === 'VERIFIED' ? 'Phê duyệt' : 'Từ chối';
    return ApiResponse.success(res, {
      message: `${actionLabel} hồ sơ đối tác thành công`,
      data: result
    });
  }),

  suspendPartner: asyncHandler(async (req, res) => {
    const result = await PartnerService.suspendPartner(req.params.id, req.user, req.body);
    return ApiResponse.success(res, {
      message: 'Đã tạm đình chỉ quyền bán của cơ sở sau hậu kiểm',
      data: result
    });
  }),

  restorePartner: asyncHandler(async (req, res) => {
    const result = await PartnerService.restorePartner(req.params.id, req.user, req.body || {});
    return ApiResponse.success(res, {
      message: 'Đã khôi phục quyền bán cho cơ sở đối tác',
      data: result
    });
  }),

  toggleFollow: asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await PartnerService.toggleFollowPartner(req.user.id, id);
    return ApiResponse.success(res, {
      message: result.isFollowing ? 'Đã theo dõi cửa hàng thành công' : 'Đã bỏ theo dõi cửa hàng',
      data: result
    });
  }),

  getFollowStatus: asyncHandler(async (req, res) => {
    const { id } = req.params;
    const userId = req.user?.id || null;
    const result = await PartnerService.getFollowStatus(userId, id);
    return ApiResponse.success(res, {
      message: 'Trạng thái theo dõi cửa hàng',
      data: result
    });
  }),

  getFollowedPartners: asyncHandler(async (req, res) => {
    const result = await PartnerService.getFollowedPartners(req.user.id);
    return ApiResponse.success(res, {
      message: 'Danh sách quán đang theo dõi',
      data: result
    });
  }),

  updateMyProfile: asyncHandler(async (req, res) => {
    const result = await PartnerService.updateMyPartnerProfile(req.user.id, req.body);
    return ApiResponse.success(res, {
      message: 'Cập nhật cài đặt cửa hàng thành công',
      data: result
    });
  }),

  addMyBranch: asyncHandler(async (req, res) => {
    const result = await PartnerService.addMyBranch(req.user.id, req.body);
    return ApiResponse.created(res, {
      message: 'Đã thêm chi nhánh mới thành công',
      data: result
    });
  }),

  updateMyBranch: asyncHandler(async (req, res) => {
    const result = await PartnerService.updateMyBranch(req.user.id, req.params.branchId, req.body);
    return ApiResponse.success(res, {
      message: 'Cập nhật thông tin chi nhánh thành công',
      data: result
    });
  }),

  deleteMyBranch: asyncHandler(async (req, res) => {
    const result = await PartnerService.deleteMyBranch(req.user.id, req.params.branchId);
    return ApiResponse.success(res, {
      message: 'Đã ngưng hoạt động chi nhánh thành công',
      data: result
    });
  }),

  getMyReviews: asyncHandler(async (req, res) => {
    const result = await PartnerService.getMyPartnerReviews(req.user.id, req.query);
    return ApiResponse.success(res, {
      message: 'Lấy danh sách đánh giá của quán thành công',
      data: result
    });
  }),

  replyReview: asyncHandler(async (req, res) => {
    const { reviewId } = req.params;
    const { replyText } = req.body;
    const result = await PartnerService.replyReview(req.user.id, reviewId, { replyText });
    return ApiResponse.success(res, {
      message: 'Gửi phản hồi đánh giá thành công',
      data: result
    });
  }),
};
