import { Router } from 'express';
import { AdminStatsController } from './admin.controller.js';
import { authenticate, authorize } from '../../shared/middlewares/auth.js';

const router = Router();

// Toàn bộ API Thống kê Quản trị yêu cầu quyền ADMIN hoặc SYS_ADMIN
router.use(authenticate, authorize('ADMIN', 'SYS_ADMIN'));

router.get('/dashboard', AdminStatsController.getDashboardMetrics);
router.get('/reports', AdminStatsController.getESGReports);
router.get('/reports/export', AdminStatsController.exportESGReportsCsv);
router.get('/settings', AdminStatsController.getSystemSettings);
router.put('/settings', AdminStatsController.updateSystemSettings);

export const adminStatsRoutes = router;
