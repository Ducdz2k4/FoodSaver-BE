import { Router } from 'express';
import { RescueController } from './rescue.controller.js';
import { authenticate } from '../../shared/middlewares/auth.js';
import { requireVerifiedPartner } from '../../shared/middlewares/partnerGuard.js';

const router = Router();

router.use(authenticate, requireVerifiedPartner);

router.get('/', RescueController.getOverview);
router.post('/evaluate/:listingId', RescueController.evaluateListing);
router.post('/:id/decision', RescueController.decideProposal);
router.post('/:id/end-boost', RescueController.endBoost);
router.patch('/listings/:listingId/policy', RescueController.updatePricingPolicy);
router.get('/:id/reconciliation', RescueController.getReconciliation);

export const rescueProposalRoutes = router;
