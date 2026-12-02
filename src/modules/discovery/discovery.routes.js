import { Router } from 'express';
import { DiscoveryController } from './discovery.controller.js';
import { optionalAuth } from '../../shared/middlewares/auth.js';

const router = Router();

router.get('/feed', optionalAuth, DiscoveryController.getFeed);
router.post('/events', optionalAuth, DiscoveryController.recordEvents);

export const discoveryRoutes = router;
