import { Router } from 'express';
import { authenticate, authorize } from '../../shared/middlewares/auth.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { PartnerPortfolioService } from './partnerPortfolio.service.js';

export const adminPartnerPortfolioRoutes = Router();
adminPartnerPortfolioRoutes.get('/portfolio', authenticate, authorize('ADMIN', 'SYS_ADMIN'), asyncHandler(async (req, res) =>
  ApiResponse.success(res, { data: await PartnerPortfolioService.getPortfolio(req.query) })
));
adminPartnerPortfolioRoutes.get('/:id/insights', authenticate, authorize('ADMIN', 'SYS_ADMIN'), asyncHandler(async (req, res) =>
  ApiResponse.success(res, { data: await PartnerPortfolioService.getInsights(req.params.id, req.query) })
));
