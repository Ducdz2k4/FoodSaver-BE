import { Router } from 'express';
import { ListingController } from './listing.controller.js';
import { validate } from '../../shared/middlewares/validate.js';
import { authenticate, authorize, optionalAuth } from '../../shared/middlewares/auth.js';
import { requireVerifiedPartner, requireActivePartnerSales } from '../../shared/middlewares/partnerGuard.js';
import {
  createListingSchema,
  updateListingSchema,
  updateListingStatusSchema,
  adminTakedownListingSchema,
  adminRestoreListingSchema,
  queryListingsSchema
} from './listing.validation.js';

const publicRouter = Router();
const partnerRouter = Router();
const adminRouter = Router();

// ==========================================
// 1. PUBLIC ROUTES (Customer Discovery)
// ==========================================
publicRouter.get('/', optionalAuth, validate(queryListingsSchema), ListingController.getPublicListings);
publicRouter.get('/:id', ListingController.getListingById);

// ==========================================
// 2. PARTNER ROUTES (Merchant Center)
// ==========================================
partnerRouter.use(authenticate, requireVerifiedPartner);

partnerRouter.post('/', requireActivePartnerSales, validate(createListingSchema), ListingController.create);
partnerRouter.get('/', ListingController.getPartnerListings);
partnerRouter.put('/:id', requireActivePartnerSales, validate(updateListingSchema), ListingController.update);
partnerRouter.patch('/:id/status', requireActivePartnerSales, validate(updateListingStatusSchema), ListingController.toggleStatus);
partnerRouter.delete('/:id', ListingController.delete);

// ==========================================
// 3. ADMIN ROUTES (Platform Moderation)
// ==========================================
adminRouter.use(authenticate, authorize('ADMIN', 'SYS_ADMIN'));

adminRouter.get('/', ListingController.getAdminListings);
adminRouter.post('/:id/takedown', validate(adminTakedownListingSchema), ListingController.adminTakedown);
adminRouter.post('/:id/restore', validate(adminRestoreListingSchema), ListingController.adminRestore);

export { publicRouter as listingRoutes, partnerRouter as partnerListingRoutes, adminRouter as adminListingRoutes };
