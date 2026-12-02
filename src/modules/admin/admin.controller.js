import { AdminStatsService } from './admin.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';

export const AdminStatsController = {
  getDashboardMetrics: asyncHandler(async (_req, res) => {
    const data = await AdminStatsService.getDashboardMetrics();
    return ApiResponse.success(res, {
      message: 'Lấy dữ liệu thống kê tổng thể thành công',
      data
    });
  }),

  getESGReports: asyncHandler(async (req, res) => {
    const { year, fromMonth, toMonth } = req.query;
    const data = await AdminStatsService.getESGReports({ year, fromMonth, toMonth });
    return ApiResponse.success(res, {
      message: 'Lấy dữ liệu báo cáo tác động ESG thành công',
      data
    });
  }),

  exportESGReportsCsv: asyncHandler(async (req, res) => {
    const { year, fromMonth, toMonth } = req.query;
    const csvData = await AdminStatsService.exportESGReportsCsv({ year, fromMonth, toMonth });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="foodsaver-esg-report.csv"');
    return res.status(200).send(csvData);
  }),

  getSystemSettings: asyncHandler(async (_req, res) => {
    const data = await AdminStatsService.getSystemSettings();
    return ApiResponse.success(res, {
      message: 'Lấy cấu hình hệ thống thành công',
      data
    });
  }),

  getPublicSettings: asyncHandler(async (_req, res) => {
    const data = await AdminStatsService.getPublicSettings();
    return ApiResponse.success(res, {
      message: 'Lấy thông tin cấu hình công khai thành công',
      data
    });
  }),

  updateSystemSettings: asyncHandler(async (req, res) => {
    const data = await AdminStatsService.updateSystemSettings(req.user.id, req.body || {});
    return ApiResponse.success(res, {
      message: 'Cập nhật cấu hình hệ thống thành công',
      data
    });
  }),

  getSystemHealth: asyncHandler(async (_req, res) => {
    const data = await AdminStatsService.getSystemHealth();
    return ApiResponse.success(res, {
      message: 'Kiểm tra sức khỏe dịch vụ hệ thống hoàn tất',
      data
    });
  }),

  searchOrders: asyncHandler(async (req, res) => {
    const result = await AdminStatsService.searchAdminOrders(req.query);
    return ApiResponse.success(res, {
      message: 'Tra cứu danh sách đơn hàng thành công',
      data: result.orders,
      meta: result.meta
    });
  }),

  getOrderTimeline: asyncHandler(async (req, res) => {
    const data = await AdminStatsService.getOrderTimeline(req.params.idOrNumber);
    return ApiResponse.success(res, {
      message: 'Lấy dòng thời gian đơn hàng thành công',
      data
    });
  })
};
