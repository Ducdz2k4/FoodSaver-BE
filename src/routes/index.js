import { Router } from 'express';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { userRoutes } from '../modules/users/user.routes.js';
import { partnerRoutes } from '../modules/partners/partner.routes.js';
import { uploadRoutes } from '../modules/upload/upload.routes.js';
import {
  listingRoutes,
  partnerListingRoutes,
  adminListingRoutes
} from '../modules/listings/listing.routes.js';
import {
  orderRoutes,
  partnerOrderRoutes
} from '../modules/orders/order.routes.js';
import { notificationRoutes } from '../modules/notifications/notification.routes.js';
import { favoriteRoutes } from '../modules/favorites/favorite.routes.js';
import { adminStatsRoutes } from '../modules/admin/admin.routes.js';
import { adminPartnerPortfolioRoutes } from '../modules/admin/partnerPortfolio.routes.js';
import { AdminStatsController } from '../modules/admin/admin.controller.js';
import { adminAnalyticsRoutes } from '../modules/admin/analytics.routes.js';
import { adminSafetyReportRoutes } from '../modules/safety-reports/safetyReport.routes.js';
import { discoveryRoutes } from '../modules/discovery/discovery.routes.js';
import { rescueProposalRoutes } from '../modules/rescue-assistant/rescue.routes.js';
import { recipeRoutes } from '../modules/recipes/recipe.routes.js';
import { mealPlanRoutes } from '../modules/meal-plans/mealPlan.routes.js';
import { communityRoutes } from '../modules/community/community.routes.js';
import { chatRoutes } from '../modules/chat/chat.routes.js';
import { paymentRoutes } from '../modules/payments/payment.routes.js';
import { ledgerRoutes } from '../modules/ledger/ledger.routes.js';
import { adminPayoutRoutes } from '../modules/ledger/ledgerAdmin.routes.js';
import { communicationRoutes } from '../modules/communication/communication.routes.js';
import { telegramRoutes } from '../modules/telegram/telegram.routes.js';

const router = Router();

// Mount domain routes
router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/partners', partnerRoutes);
router.use('/admin/partners', adminPartnerPortfolioRoutes);
router.use('/admin/partners', partnerRoutes);
router.use('/upload', uploadRoutes);

// Listing routes (Public, Partner, Admin)
router.use('/listings', listingRoutes);
router.use('/partner/listings', partnerListingRoutes);
router.use('/admin/listings', adminListingRoutes);

// Discovery & Ranking routes + Partner Rescue Proposals
router.use('/discovery', discoveryRoutes);
router.use('/partner/rescue-proposals', rescueProposalRoutes);

// Order routes (Customer & Partner)
router.use('/orders', orderRoutes);
router.use('/partner/orders', partnerOrderRoutes);

// Payment & Ledger routes
router.use('/payments', paymentRoutes);
router.use('/partner/finance', ledgerRoutes);

// Order Communication (Chat & Call)
router.use('/communication', communicationRoutes);

// Notification & Telegram Webhook routes
router.use('/notifications', notificationRoutes);
router.use('/telegram', telegramRoutes);
router.use('/favorites', favoriteRoutes);

// Meal Planner domain routes
router.use('/recipes', recipeRoutes);
router.use('/meal-plans', mealPlanRoutes);
router.use('/community', communityRoutes);

// AI Chatbot Agent + JEV
router.use('/chat', chatRoutes);

// Public system config (appName, supportHotline, adminEmail, maintenanceMode, minPayoutAmount)
router.get('/public/settings', AdminStatsController.getPublicSettings);

// Admin Analytics, ESG Reports, Moderation & Payout Settlement
router.use('/admin', adminStatsRoutes);
router.use('/admin/analytics', adminAnalyticsRoutes);
router.use('/admin/safety-reports', adminSafetyReportRoutes);
router.use('/admin/payouts', adminPayoutRoutes);

export const appRouter = router;
