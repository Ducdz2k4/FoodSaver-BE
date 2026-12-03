import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { broadcastEvent } from '../../config/socket.js';
import {
  evaluateRescueProposalMetrics,
  computeMoneyMetrics,
  RESCUE_RUBRIC_VERSION
} from './rescueCalculator.js';
import { generateRescueAdvisorExplanation } from './rescueJevAdvisor.js';

const PROPOSAL_TTL_MINUTES = 15;

export const RescueService = {
  /**
   * List eligible listings (within 120m or all active if requested) and current proposals for Partner.
   */
  async getPartnerOverview(userId, { includeAll = true, now: nowInput } = {}) {
    const now = nowInput ? new Date(nowInput) : new Date();
    const partner = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!partner) {
      throw ApiError.forbidden('Không tìm thấy hồ sơ đối tác');
    }

    // Auto-expire overdue pending proposals
    await prisma.rescueProposal.updateMany({
      where: {
        partnerId: partner.id,
        status: 'PENDING',
        expiresAt: { lte: now }
      },
      data: { status: 'EXPIRED' }
    });

    const listings = await prisma.listing.findMany({
      where: {
        partnerId: partner.id,
        status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
        expiryAt: { gt: now },
        quantity: { gt: 0 },
        hiddenByAdmin: false,
        safetySuspended: false
      },
      include: {
        partner: true,
        reservations: { where: { status: 'RESERVED' } }
      },
      orderBy: { pickupEndTime: 'asc' }
    });

    const filteredListings = includeAll
      ? listings
      : listings.filter((l) => {
          const endAt = new Date(l.pickupEndTime || l.expiryAt);
          const minsLeft = (endAt.getTime() - now.getTime()) / 60000;
          return minsLeft <= 120 && minsLeft > 0;
        });

    const proposalQuery = {
      orderBy: [{ computedAt: 'desc' }, { id: 'desc' }],
      include: {
        listing: {
          select: {
            id: true,
            title: true,
            quantity: true,
            discountPrice: true,
            originalPrice: true,
            floorPrice: true,
            discountStep: true,
            pickupEndTime: true,
            expiryAt: true,
            boostedUntil: true,
            version: true,
            status: true
          }
        }
      }
    };
    const [pending, history] = await Promise.all([
      prisma.rescueProposal.findMany({
        ...proposalQuery,
        where: { partnerId: partner.id, status: 'PENDING', listingId: { in: listings.map((l) => l.id) } }
      }),
      prisma.rescueProposal.findMany({
        ...proposalQuery,
        where: { partnerId: partner.id, status: { not: 'PENDING' } },
        take: 30
      })
    ]);
    const proposals = [...pending, ...history].sort((a, b) => b.computedAt - a.computedAt);

    return {
      partner: {
        id: partner.id,
        businessName: partner.businessName,
        defaultFloorRatio: partner.defaultFloorRatio,
        defaultDiscountStep: Number(partner.defaultDiscountStep)
      },
      eligibleListings: filteredListings.map((l) => {
        const endAt = new Date(l.pickupEndTime || l.expiryAt);
        const reservedQty = l.reservations.reduce((sum, r) => sum + Number(r.quantity), 0);
        return {
          id: l.id,
          title: l.title,
          category: l.category,
          quantity: l.quantity,
          initialQuantity: l.initialQuantity || l.quantity,
          reservedQty,
          unit: l.unit,
          originalPrice: Number(l.originalPrice),
          discountPrice: Number(l.discountPrice),
          floorPrice: l.floorPrice ? Number(l.floorPrice) : null,
          discountStep: l.discountStep ? Number(l.discountStep) : null,
          pickupEndTime: endAt.toISOString(),
          expiryAt: l.expiryAt.toISOString(),
          minutesRemaining: Math.max(0, Math.round((endAt.getTime() - now.getTime()) / 60000)),
          boostedUntil: l.boostedUntil ? l.boostedUntil.toISOString() : null,
          boostedByProposalId: l.boostedByProposalId ?? null,
          version: l.version,
          status: l.status
        };
      }),
      proposals: proposals.map(formatProposalResponse)
    };
  },

  /**
   * Evaluate or recompute a RescueProposal for a listing (valid for 15 mins or until pickupEndTime).
   */
  async evaluateListing(userId, listingId, { now: nowInput, whatIfSoldQty = null } = {}) {
    const now = nowInput ? new Date(nowInput) : new Date();
    const listing = await prisma.listing.findUnique({
      where: { id: listingId },
      include: {
        partner: true,
        reservations: { where: { status: 'RESERVED' } }
      }
    });

    if (!listing) throw ApiError.notFound('Không tìm thấy lô món ăn');
    if (listing.partner.userId !== userId) {
      throw ApiError.forbidden('Chỉ chủ quán tương ứng mới có quyền đánh giá lô món này');
    }
    if (!['AVAILABLE', 'EXPIRING_SOON'].includes(listing.status) || listing.quantity <= 0 || listing.expiryAt <= now) {
      throw ApiError.badRequest('Lô món hiện không còn bán hoặc đã hết hạn');
    }

    const shiftWindowStart = new Date(listing.pickupStartTime || listing.createdAt);
    const cutoff28d = new Date(now.getTime() - 28 * 86400000);

    const [impressions, clicks, ordersCount, feeRule, allSnapshots] = await Promise.all([
      prisma.discoveryEvent.count({
        where: { listingId, eventType: 'IMPRESSION', eventAt: { gte: shiftWindowStart } }
      }),
      prisma.discoveryEvent.count({
        where: { listingId, eventType: { in: ['CLICK', 'FAST_CLICK'] }, eventAt: { gte: shiftWindowStart } }
      }),
      prisma.order.count({
        where: {
          listingId,
          createdAt: { gte: shiftWindowStart },
          status: { notIn: ['CANCELLED', 'REJECTED', 'EXPIRED'] }
        }
      }),
      prisma.feeRule.findFirst({ where: { isActive: true }, orderBy: { createdAt: 'asc' } }),
      prisma.listingShiftSnapshot.findMany({
        where: { closedAt: { not: null, gte: cutoff28d } },
        orderBy: { closedAt: 'desc' }
      })
    ]);

    const reservedQty = listing.reservations.reduce((s, r) => s + Number(r.quantity), 0);
    const feePercent = feeRule ? Number(feeRule.percentage) : 10;

    const metrics = evaluateRescueProposalMetrics({
      listing,
      reservedQty,
      impressions,
      clicks,
      ordersCount,
      allSnapshots,
      feePercent,
      now,
      whatIfSoldQty
    });

    const aiAdvisor = await generateRescueAdvisorExplanation(listing, metrics);

    // Supersede any existing PENDING proposals for this listing (Spec 3.3: max 1 active PENDING proposal per lot)
    await prisma.rescueProposal.updateMany({
      where: { listingId, status: 'PENDING' },
      data: { status: 'SUPERSEDED' }
    });

    const pickupEndAt = new Date(listing.pickupEndTime || listing.expiryAt);
    const ttl15m = new Date(now.getTime() + PROPOSAL_TTL_MINUTES * 60000);
    const expiresAt = pickupEndAt < ttl15m ? pickupEndAt : ttl15m;

    const proposal = await prisma.rescueProposal.create({
      data: {
        listingId,
        partnerId: listing.partnerId,
        status: 'PENDING',
        recommendedAction: metrics.recommendedAction,
        reasonCode: metrics.reasonCode,
        reasonEvidence: metrics.reasonEvidence,
        aiExplanation: aiAdvisor.explanation,
        aiModelUsed: aiAdvisor.aiModelUsed,
        aiStatus: aiAdvisor.aiStatus,
        rubricVersion: RESCUE_RUBRIC_VERSION,
        currentPrice: metrics.currentPrice,
        proposedPrice: metrics.discountScenario?.unitPrice ?? null,
        floorPrice: metrics.floorPrice,
        discountStep: metrics.discountStep,
        availableQty: metrics.availableQty,
        minutesRemaining: metrics.minutesRemaining,
        baselineForecastQty: metrics.keepScenario.projectedSoldQty,
        baselineRevenue: metrics.keepScenario.gmv,
        baselineFee: metrics.keepScenario.platformFee,
        baselinePartnerNet: metrics.keepScenario.partnerNet,
        scenariosJson: {
          keep: metrics.keepScenario,
          boost: metrics.boostScenario,
          discount: metrics.discountScenario
        },
        breakevenQty: metrics.discountScenario?.breakevenQty ?? null,
        surpassQty: metrics.discountScenario?.surpassQty ?? null,
        referenceSource: metrics.keepForecast.source,
        referenceShiftCount: metrics.keepForecast.referenceShiftCount,
        expectedListingVersion: listing.version || 1,
        computedAt: now,
        expiresAt
      },
      include: {
        listing: {
          select: {
            id: true,
            title: true,
            quantity: true,
            discountPrice: true,
            originalPrice: true,
            floorPrice: true,
            discountStep: true,
            pickupEndTime: true,
            expiryAt: true,
            boostedUntil: true,
            version: true,
            status: true
          }
        }
      }
    });

    return formatProposalResponse(proposal);
  },

  /**
   * Partner approves or dismisses a RescueProposal with optimistic version lock & concurrency safety.
   */
  async decideProposal(userId, proposalId, { action, expectedListingVersion, now: nowInput } = {}) {
    const now = nowInput ? new Date(nowInput) : new Date();
    const proposal = await prisma.rescueProposal.findUnique({
      where: { id: proposalId },
      include: {
        listing: { include: { partner: true } }
      }
    });

    if (!proposal) throw ApiError.notFound('Không tìm thấy đề xuất');
    if (proposal.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Chỉ chủ quán tương ứng mới được quyết định đề xuất này');
    }

    const normalizedAction = String(action || '').toUpperCase();
    const validActions = ['KEEP_PRICE', 'BOOST_VISIBILITY', 'DISCOUNT_ONE_STEP', 'DISMISS'];
    if (!validActions.includes(normalizedAction)) {
      throw ApiError.badRequest('Hành động quyết định không hợp lệ');
    }

    // Spec 3.3: Idempotency & concurrent two-device click handling
    if (proposal.status !== 'PENDING') {
      const sameAction =
        (normalizedAction === 'DISMISS' && proposal.status === 'DISMISSED') ||
        (normalizedAction !== 'DISMISS' && proposal.decisionAction === normalizedAction);

      if (sameAction) {
        return {
          ...formatProposalResponse(proposal),
          alreadyApplied: true,
          message: `Quyết định đã được áp dụng trước đó bởi ${proposal.decidedBy || 'chủ quán'}. Giá hiệu lực: ${Number(proposal.listing.discountPrice).toLocaleString('vi-VN')}đ.`
        };
      }

      if (proposal.status === 'EXPIRED') {
        throw ApiError.conflict('Đề xuất đã quá hạn hiệu lực. Vui lòng tính lại phương án mới.');
      }

      throw ApiError.conflict(
        `Đề xuất đã ở trạng thái ${proposal.status} (người duyệt: ${proposal.decidedBy || 'hệ thống'}, giá hiệu lực: ${Number(proposal.listing.discountPrice).toLocaleString('vi-VN')}đ).`
      );
    }

    if (new Date(proposal.expiresAt) <= now) {
      await prisma.rescueProposal.updateMany({
        where: { id: proposalId, status: 'PENDING' },
        data: { status: 'EXPIRED' }
      });
      throw ApiError.conflict('Đề xuất đã hết hiệu lực 15 phút. Vui lòng tính lại phương án mới.');
    }

    // Check listing state & version lock (Spec 3: "Dữ liệu đã thay đổi")
    const listing = proposal.listing;
    if (
      (expectedListingVersion !== undefined && Number(expectedListingVersion) !== listing.version) ||
      listing.version !== proposal.expectedListingVersion ||
      listing.quantity !== proposal.availableQty ||
      Number(listing.discountPrice) !== Number(proposal.currentPrice)
    ) {
      await prisma.rescueProposal.updateMany({
        where: { id: proposalId, status: 'PENDING' },
        data: { status: 'SUPERSEDED' }
      });
      throw ApiError.conflict('Dữ liệu đã thay đổi (giá, tồn hoặc khung nhận vừa cập nhật). Vui lòng tính lại đề xuất mới.');
    }

    if (normalizedAction === 'DISCOUNT_ONE_STEP') {
      if (!proposal.proposedPrice) {
        throw ApiError.badRequest('Lô này không có phương án giảm giá hợp lệ.');
      }
      if (listing.floorPrice == null || listing.discountStep == null) {
        throw ApiError.badRequest('Vui lòng cấu hình giá sàn và bước giảm trước khi duyệt giảm giá.');
      }
      if (Number(proposal.proposedPrice) < Number(listing.floorPrice)) {
        throw ApiError.badRequest('Giá đề xuất thấp hơn giá sàn cho phép.');
      }
    }

    const nextProposalStatus =
      normalizedAction === 'DISMISS'
        ? 'DISMISSED'
        : normalizedAction === 'KEEP_PRICE'
        ? 'APPROVED_KEEP_PRICE'
        : normalizedAction === 'BOOST_VISIBILITY'
        ? 'APPROVED_BOOST_VISIBILITY'
        : 'APPROVED_DISCOUNT';

    const result = await prisma.$transaction(async (tx) => {
      // Atomic claim of PENDING proposal (first valid decision wins)
      const claimed = await tx.rescueProposal.updateMany({
        where: { id: proposalId, status: 'PENDING' },
        data: {
          status: nextProposalStatus,
          decidedAt: now,
          decidedBy: userId,
          decisionAction: normalizedAction === 'DISMISS' ? null : normalizedAction
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict('Đề xuất vừa được xử lý ở thiết bị khác. Vui lòng tải lại.');
      }

      if (normalizedAction === 'KEEP_PRICE') {
        // Spec 3.3: Choosing keep price ends any active boost from a prior decision
        if (listing.boostedUntil) {
          await tx.listing.update({
            where: { id: listing.id },
            data: { boostedUntil: null, boostedByProposalId: null }
          });
          await tx.listingInventoryAdjustment.create({
            data: {
              listingId: listing.id,
              type: 'BOOST_END',
              beforeQty: listing.quantity,
              deltaQty: 0,
              afterQty: listing.quantity,
              actorId: userId,
              proposalId,
              note: 'Kết thúc ưu tiên hiển thị do quán chọn giữ thứ tự tự nhiên'
            }
          });
        }
      } else if (normalizedAction === 'BOOST_VISIBILITY') {
        const boostEnd = new Date(listing.pickupEndTime || listing.expiryAt);
        const updatedListing = await tx.listing.updateMany({
          where: { id: listing.id, version: listing.version },
          data: {
            boostedUntil: boostEnd,
            boostedByProposalId: proposalId,
            version: { increment: 1 }
          }
        });
        if (updatedListing.count !== 1) {
          throw ApiError.conflict('Dữ liệu đã thay đổi trong khi duyệt tăng hiển thị.');
        }
        await tx.listingInventoryAdjustment.create({
          data: {
            listingId: listing.id,
            type: 'BOOST_START',
            beforeQty: listing.quantity,
            deltaQty: 0,
            afterQty: listing.quantity,
            actorId: userId,
            proposalId,
            note: `Kích hoạt tăng hiển thị đến ${boostEnd.toISOString()}`
          }
        });
      } else if (normalizedAction === 'DISCOUNT_ONE_STEP') {
        const newPrice = Number(proposal.proposedPrice);
        const updatedListing = await tx.listing.updateMany({
          where: { id: listing.id, version: listing.version },
          data: {
            discountPrice: newPrice,
            version: { increment: 1 }
          }
        });
        if (updatedListing.count !== 1) {
          throw ApiError.conflict('Dữ liệu đã thay đổi trong khi duyệt giảm giá.');
        }
        await tx.listingInventoryAdjustment.create({
          data: {
            listingId: listing.id,
            type: 'PRICE_CHANGE',
            beforeQty: listing.quantity,
            deltaQty: 0,
            afterQty: listing.quantity,
            beforePrice: listing.discountPrice,
            afterPrice: newPrice,
            actorId: userId,
            proposalId,
            note: `Duyệt giảm 1 bậc từ ${Number(listing.discountPrice)}đ -> ${newPrice}đ`
          }
        });
      }

      return tx.rescueProposal.findUnique({
        where: { id: proposalId },
        include: {
          listing: {
            select: {
              id: true,
              title: true,
              quantity: true,
              discountPrice: true,
              originalPrice: true,
              floorPrice: true,
              discountStep: true,
              pickupEndTime: true,
              expiryAt: true,
              boostedUntil: true,
              version: true,
              status: true
            }
          }
        }
      });
    });

    if (normalizedAction === 'DISCOUNT_ONE_STEP' || normalizedAction === 'BOOST_VISIBILITY' || normalizedAction === 'KEEP_PRICE') {
      broadcastEvent('LISTING_UPDATED', { id: listing.id, action: normalizedAction });
    }

    return formatProposalResponse(result);
  },

  /**
   * Manually stop active boost visibility early (Spec 3.3).
   */
  async endBoost(userId, proposalId) {
    const proposal = await prisma.rescueProposal.findUnique({
      where: { id: proposalId },
      include: { listing: { include: { partner: true } } }
    });
    if (!proposal) throw ApiError.notFound('Không tìm thấy đề xuất');
    if (proposal.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền thao tác đề xuất này');
    }

    await prisma.$transaction(async (tx) => {
      await tx.listing.update({
        where: { id: proposal.listingId },
        data: { boostedUntil: null, boostedByProposalId: null }
      });
      await tx.listingInventoryAdjustment.create({
        data: {
          listingId: proposal.listingId,
          type: 'BOOST_END',
          beforeQty: proposal.listing.quantity,
          deltaQty: 0,
          afterQty: proposal.listing.quantity,
          actorId: userId,
          proposalId,
          note: 'Quán chủ động kết thúc ưu tiên hiển thị'
        }
      });
    });

    broadcastEvent('LISTING_UPDATED', { id: proposal.listingId, action: 'BOOST_ENDED' });
    return { success: true, listingId: proposal.listingId };
  },

  /**
   * Update floor price & discount step settings on a listing.
   */
  async updateListingPricingPolicy(userId, listingId, { floorPrice, discountStep }) {
    const listing = await prisma.listing.findUnique({
      where: { id: listingId },
      include: { partner: true }
    });
    if (!listing) throw ApiError.notFound('Không tìm thấy món ăn');
    if (listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền sửa chính sách giá của món này');
    }

    const updated = await prisma.listing.update({
      where: { id: listingId },
      data: {
        ...(floorPrice !== undefined ? { floorPrice: Number(floorPrice) } : {}),
        ...(discountStep !== undefined ? { discountStep: Number(discountStep) } : {}),
        version: { increment: 1 }
      }
    });

    await prisma.rescueProposal.updateMany({
      where: { listingId, status: 'PENDING' },
      data: { status: 'SUPERSEDED' }
    });

    return {
      id: updated.id,
      floorPrice: updated.floorPrice ? Number(updated.floorPrice) : null,
      discountStep: updated.discountStep ? Number(updated.discountStep) : null,
      version: updated.version
    };
  },

  /**
   * End-of-shift reconciliation for a RescueProposal (Spec 3.3 & 6.1).
   */
  async getProposalReconciliation(userId, proposalId) {
    const proposal = await prisma.rescueProposal.findUnique({
      where: { id: proposalId },
      include: {
        listing: { include: { partner: true } }
      }
    });
    if (!proposal) throw ApiError.notFound('Không tìm thấy đề xuất');
    if (proposal.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền xem đối chiếu của đề xuất này');
    }

    const since = proposal.decidedAt || proposal.computedAt;
    const nextProposal = await prisma.rescueProposal.findFirst({
      where: {
        listingId: proposal.listingId,
        id: { not: proposal.id },
        status: 'APPROVED',
        decidedAt: { gt: since }
      },
      orderBy: { decidedAt: 'asc' },
      select: { decidedAt: true }
    });

    const candidateEnds = [
      nextProposal?.decidedAt,
      proposal.listing.closedAt,
      proposal.decisionAction === 'BOOST_VISIBILITY' ? proposal.listing.boostedUntil : null
    ].filter(Boolean);
    const until = candidateEnds.length > 0
      ? new Date(Math.min(...candidateEnds.map((d) => new Date(d).getTime())))
      : null;

    const createdAtRange = until ? { gte: since, lt: until } : { gte: since };

    const [adjustments, ordersSince] = await Promise.all([
      prisma.listingInventoryAdjustment.findMany({
        where: { listingId: proposal.listingId, createdAt: createdAtRange },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.order.findMany({
        where: { listingId: proposal.listingId, createdAt: createdAtRange }
      })
    ]);

    const restockedQty = adjustments
      .filter((a) => a.type === 'RESTOCK')
      .reduce((s, a) => s + Number(a.deltaQty), 0);
    const releasedHoldQty = adjustments
      .filter((a) => a.type === 'RELEASE')
      .reduce((s, a) => s + Number(a.deltaQty), 0);
    const revokedQty = adjustments
      .filter((a) => a.type === 'REVOKE')
      .reduce((s, a) => s + Math.abs(Number(a.deltaQty)), 0);
    const priceChangedAfterDecision = adjustments.some((a) => a.type === 'PRICE_CHANGE' && a.proposalId !== proposalId);

    const completedOrders = ordersSince.filter((o) => o.status === 'COMPLETED');
    const pendingOrders = ordersSince.filter((o) =>
      ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER', 'DISPUTED'].includes(o.status)
    );
    const cancelledOrders = ordersSince.filter((o) => ['CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.status));

    const newOrderedQty = ordersSince.reduce((s, o) => s + o.quantity, 0);
    const handedOverQty = completedOrders.reduce((s, o) => s + o.quantity, 0);
    const pendingQty = pendingOrders.reduce((s, o) => s + o.quantity, 0);

    const actualGmv = completedOrders.reduce((s, o) => s + Number(o.merchandiseTotal || Number(o.unitPrice) * o.quantity), 0);

    // Reconcile actual net platform fee from LedgerEntry
    const completedOrderIds = completedOrders.map((o) => o.id);
    let actualPlatformFee = 0;
    if (completedOrderIds.length > 0) {
      const ledgerEntries = await prisma.ledgerEntry.findMany({
        where: {
          account: { code: 'platform_revenue' },
          transaction: { orderId: { in: completedOrderIds } }
        }
      });
      actualPlatformFee = ledgerEntries.reduce(
        (sum, e) => sum + (e.entryType === 'CREDIT' ? Number(e.amount) : -Number(e.amount)),
        0
      );
    }

    const actualPartnerNet = actualGmv - actualPlatformFee;

    return {
      proposalId: proposal.id,
      listingId: proposal.listingId,
      listingTitle: proposal.listing.title,
      isForecastOnly: proposal.status !== 'APPROVED',
      windowStart: since.toISOString(),
      windowEnd: until ? until.toISOString() : null,
      decidedAt: proposal.decidedAt?.toISOString() || null,
      decisionAction: proposal.decisionAction,
      priceAtProposal: Number(proposal.currentPrice),
      appliedPrice: proposal.proposedPrice && proposal.decisionAction === 'DISCOUNT_ONE_STEP'
        ? Number(proposal.proposedPrice)
        : Number(proposal.currentPrice),
      baselineKeepPriceForecast: {
        projectedSoldQty: proposal.baselineForecastQty,
        gmv: Number(proposal.baselineRevenue),
        platformFee: Number(proposal.baselineFee),
        partnerNet: Number(proposal.baselinePartnerNet)
      },
      inventoryMovement: {
        availableAtDecision: proposal.availableQty,
        restockedQty,
        releasedHoldQty,
        newOrderedQty,
        handedOverQty,
        pendingOrdersQty: pendingQty,
        cancelledOrdersQty: cancelledOrders.reduce((s, o) => s + o.quantity, 0),
        revokedQty,
        remainingQty: proposal.listing.quantity,
        hasMixedRestockOrPriceChange: restockedQty > 0 || priceChangedAfterDecision
      },
      actualOutcome: {
        status: pendingQty > 0 ? 'PENDING_RESULTS' : 'SETTLED',
        handedOverQty,
        gmv: actualGmv,
        platformFee: actualPlatformFee,
        partnerNet: actualPartnerNet
      },
      note:
        restockedQty > 0 || priceChangedAfterDecision
          ? 'Lưu ý: Lô có phát sinh bổ sung tồn hoặc đổi giá thêm sau lúc duyệt, cần tách khi đánh giá tác động giảm giá.'
          : 'Không phát sinh biến động tồn/giá ngoài giao dịch mua bán.'
    };
  }
};

function formatProposalResponse(p) {
  return {
    id: p.id,
    listingId: p.listingId,
    listingTitle: p.listing?.title || '',
    partnerId: p.partnerId,
    status: p.status,
    recommendedAction: p.recommendedAction,
    reasonCode: p.reasonCode,
    reasonEvidence: p.reasonEvidence,
    aiExplanation: p.aiExplanation,
    aiModelUsed: p.aiModelUsed,
    aiStatus: p.aiStatus,
    rubricVersion: p.rubricVersion,
    currentPrice: Number(p.currentPrice),
    proposedPrice: p.proposedPrice != null ? Number(p.proposedPrice) : null,
    floorPrice: p.floorPrice != null ? Number(p.floorPrice) : null,
    discountStep: p.discountStep != null ? Number(p.discountStep) : null,
    availableQty: p.availableQty,
    minutesRemaining: p.minutesRemaining,
    baselineForecastQty: p.baselineForecastQty,
    baselineRevenue: Number(p.baselineRevenue),
    baselineFee: Number(p.baselineFee),
    baselinePartnerNet: Number(p.baselinePartnerNet),
    scenarios: p.scenariosJson,
    breakevenQty: p.breakevenQty,
    surpassQty: p.surpassQty,
    referenceSource: p.referenceSource,
    referenceShiftCount: p.referenceShiftCount,
    expectedListingVersion: p.expectedListingVersion,
    computedAt: p.computedAt.toISOString(),
    expiresAt: p.expiresAt.toISOString(),
    decidedAt: p.decidedAt ? p.decidedAt.toISOString() : null,
    decidedBy: p.decidedBy || null,
    decisionAction: p.decisionAction || null,
    listingSnapshot: p.listing
      ? {
          id: p.listing.id,
          quantity: p.listing.quantity,
          discountPrice: Number(p.listing.discountPrice),
          floorPrice: p.listing.floorPrice ? Number(p.listing.floorPrice) : null,
          discountStep: p.listing.discountStep ? Number(p.listing.discountStep) : null,
          boostedUntil: p.listing.boostedUntil ? p.listing.boostedUntil.toISOString() : null,
          version: p.listing.version,
          status: p.listing.status
        }
      : null
  };
}
