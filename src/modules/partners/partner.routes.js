import { Router } from 'express';
import { PartnerController } from './partner.controller.js';
import { OrderController } from '../orders/order.controller.js';
import { validate } from '../../shared/middlewares/validate.js';
import { authenticate, optionalAuth, authorize } from '../../shared/middlewares/auth.js';
import {
  applyPartnerSchema,
  verifyPartnerSchema,
  suspendPartnerSchema,
  restorePartnerSchema,
  createBranchSchema,
  updateBranchSchema
} from './partner.validation.js';

const router = Router();

// Partner: Xem và phản hồi đánh giá của chính quán mình (phải đặt trước /:id/reviews)
router.get('/me/reviews', authenticate, PartnerController.getMyReviews);
router.post('/me/reviews/:reviewId/reply', authenticate, PartnerController.replyReview);

// Public: Xem đánh giá chất lượng của quán
router.get('/:id/reviews', OrderController.getPartnerReviews);
router.get('/:id/follow-status', optionalAuth, PartnerController.getFollowStatus);

// Yêu cầu xác thực JWT cho tất cả các route của đối tác
router.use(authenticate);

// User: Theo dõi quán & xem danh sách quán đã theo dõi
router.get('/me/followed', PartnerController.getFollowedPartners);
router.post('/:id/follow', PartnerController.toggleFollow);

// User: Nộp hồ sơ & xem hồ sơ của chính mình
router.post('/apply', validate(applyPartnerSchema), PartnerController.apply);
router.get('/me', PartnerController.getMyProfile);
router.put('/me', PartnerController.updateMyProfile);
router.post('/me/branches', validate(createBranchSchema), PartnerController.addMyBranch);
router.patch('/me/branches/:branchId', validate(updateBranchSchema), PartnerController.updateMyBranch);
router.delete('/me/branches/:branchId', PartnerController.deleteMyBranch);

// Admin: Thẩm định hồ sơ đối tác & Hậu kiểm
router.get('/', authorize('ADMIN', 'SYS_ADMIN'), PartnerController.getAllPartners);
router.get('/pending', authorize('ADMIN', 'SYS_ADMIN'), PartnerController.getPendingPartners);
router.patch('/:id/verify', authorize('ADMIN', 'SYS_ADMIN'), validate(verifyPartnerSchema), PartnerController.verifyPartner);
router.patch('/:id/suspend', authorize('ADMIN', 'SYS_ADMIN'), validate(suspendPartnerSchema), PartnerController.suspendPartner);
router.patch('/:id/restore', authorize('ADMIN', 'SYS_ADMIN'), validate(restorePartnerSchema), PartnerController.restorePartner);

export const partnerRoutes = router;
