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

  getESGReports: asyncHandler(async (_req, res) => {
    const data = await AdminStatsService.getESGReports();
    return ApiResponse.success(res, {
      message: 'Lấy dữ liệu báo cáo tác động ESG thành công',
      data
    });
  }),

  exportESGReportsCsv: asyncHandler(async (_req, res) => {
    const csvData = await AdminStatsService.exportESGReportsCsv();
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

  updateSystemSettings: asyncHandler(async (req, res) => {
    const data = await AdminStatsService.updateSystemSettings(req.body || {});
    return ApiResponse.success(res, {
      message: 'Cập nhật cấu hình hệ thống thành công',
      data
    });
  })
};
