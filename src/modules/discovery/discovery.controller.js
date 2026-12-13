import { DiscoveryService } from './discovery.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';

export const DiscoveryController = {
  getFeed: asyncHandler(async (req, res) => {
    const result = await DiscoveryService.getFeed(req.query, req.user || null);
    return ApiResponse.success(res, {
      message: 'Lấy danh sách gợi ý khám phá thành công',
      data: result
    });
  }),

  getSuggestions: asyncHandler(async (req, res) => {
    const result = await DiscoveryService.getSuggestions(req.query);
    return ApiResponse.success(res, {
      message: 'Lấy gợi ý tìm kiếm thành công',
      data: result
    });
  }),

  recordEvents: asyncHandler(async (req, res) => {
    const result = await DiscoveryService.recordEvents({
      ...req.body,
      userId: req.user?.id || null
    });
    return ApiResponse.success(res, {
      message: 'Đã ghi nhận sự kiện khám phá',
      data: result
    });
  }),

  getPreferences: asyncHandler(async (req, res) => {
    const prefs = await DiscoveryService.getPreferences(req.user.id);
    return ApiResponse.success(res, {
      message: 'Lấy sở thích cá nhân hóa thành công',
      data: prefs
    });
  }),

  updatePreferences: asyncHandler(async (req, res) => {
    const prefs = await DiscoveryService.updatePreferences(req.user.id, req.body);
    return ApiResponse.success(res, {
      message: 'Đã lưu sở thích cá nhân hóa',
      data: prefs
    });
  }),

  resetPreferences: asyncHandler(async (req, res) => {
    const prefs = await DiscoveryService.resetPreferences(req.user.id);
    return ApiResponse.success(res, {
      message: 'Đã xóa sở thích cá nhân hóa',
      data: prefs
    });
  })
};
