import { Router } from 'express';
import { TelegramController } from './telegram.controller.js';
import { authenticate, authorize } from '../../shared/middlewares/auth.js';
import { requireVerifiedPartner } from '../../shared/middlewares/partnerGuard.js';

const router = Router();

// Public Telegram Bot Webhook endpoint (verified via secret token header)
router.post('/webhook', TelegramController.webhook);

// Partner endpoints
router.get('/partner/status', authenticate, requireVerifiedPartner, TelegramController.getPartnerStatus);
router.post('/partner/token', authenticate, requireVerifiedPartner, TelegramController.regenerateToken);
router.patch('/partner/toggle', authenticate, requireVerifiedPartner, TelegramController.toggleNotify);
router.post('/partner/test', authenticate, requireVerifiedPartner, TelegramController.sendTest);
router.delete('/partner/disconnect', authenticate, requireVerifiedPartner, TelegramController.disconnect);

// Admin endpoint to register/update production HTTPS webhook
router.post('/admin/setup-webhook', authenticate, authorize('SYS_ADMIN', 'ADMIN'), TelegramController.setupWebhook);

export const telegramRoutes = router;
