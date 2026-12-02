import { Router } from 'express';
import { AdminAnalyticsController } from './analytics.controller.js';
import { authenticate, authorize } from '../../shared/middlewares/auth.js';

const router = Router();

router.use(authenticate, authorize('ADMIN', 'SYS_ADMIN'));

router.get('/discovery-metrics', AdminAnalyticsController.getDiscoveryMetrics);
router.post('/evaluate-ab', AdminAnalyticsController.runAbBenchmark);
router.get('/rescue-audit', AdminAnalyticsController.getRescueAudit);

export const adminAnalyticsRoutes = router;
