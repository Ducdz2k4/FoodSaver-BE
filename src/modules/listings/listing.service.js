import ngeohash from 'ngeohash';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { evaluateListingWithJev } from '../../shared/utils/jev.js';
import { broadcastEvent, emitToUser } from '../../config/socket.js';
import { buildDateInVnTz } from '../discovery/timeWindow.js';
import { DiscoveryService } from '../discovery/discovery.service.js';
import { blocksAllSales, blocksCashOrders, blocksNewListings, openPartnerSalesWhere } from '../../shared/utils/partnerSales.js';

function resolveNormalizedPickupDatetimes(startStr, endStr, expiryAt) {
  const exp = new Date(expiryAt);
  let startDt = buildDateInVnTz(exp, startStr, 0) || new Date();
  let endDt = buildDateInVnTz(exp, endStr, 0) || exp;

  if (endDt <= startDt) {
    // Ca qua nửa đêm (ví dụ 22:00 - 00:30 hôm sau)
    endDt = new Date(endDt.getTime() + 24 * 3600000);
    if (exp.getTime() < startDt.getTime()) {
      startDt = new Date(startDt.getTime() - 24 * 3600000);
      endDt = new Date(endDt.getTime() - 24 * 3600000);
    }
  }
  return { startDt, endDt };
}

// Haversine distance calculator between 2 points (lat, lng) in km
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((R * c).toFixed(1));
}

export const ListingService = {
  /**
   * Tạo món ăn giải cứu mới bởi đối tác đã verified
   */
  async createListing(userId, data) {
    const partnerProfile = await prisma.partnerProfile.findUnique({
      where: { userId },
      include: {
        branches: {
          where: { isActive: true },
          orderBy: [{ isHeadquarters: 'desc' }, { createdAt: 'asc' }]
        }
      }
    });

    if (!partnerProfile || partnerProfile.verificationStatus !== 'VERIFIED') {
      throw ApiError.forbidden('Chỉ đối tác đã được xác thực (VERIFIED) mới có quyền đăng món ăn');
    }

    if (blocksNewListings(partnerProfile)) {
      throw ApiError.forbidden(`Cửa hàng đang bị tạm đình chỉ quyền đăng bán sau hậu kiểm: ${partnerProfile.suspendedReason || 'Liên hệ BQT'}`);
    }

    let selectedBranch = null;
    if (data.branchId) {
      selectedBranch = partnerProfile.branches?.find((b) => b.id === data.branchId) || null;
      if (!selectedBranch) {
        throw ApiError.badRequest('Chi nhánh được chọn không hợp lệ hoặc không thuộc cửa hàng của bạn');
      }
    } else if (partnerProfile.branches?.length > 0) {
      selectedBranch = partnerProfile.branches[0];
    }

    const lat = data.lat !== undefined ? data.lat : Number(selectedBranch ? selectedBranch.lat : partnerProfile.lat);
    const lng = data.lng !== undefined ? data.lng : Number(selectedBranch ? selectedBranch.lng : partnerProfile.lng);
    const geohash = ngeohash.encode(lat, lng, 7);
    const pickupAddress = data.pickupAddress || (selectedBranch ? selectedBranch.address : partnerProfile.address);

    // Chấm điểm và phân loại rủi ro thông minh bằng AI Jev (graceful fallback khi JEV gián đoạn)
    const jevEvaluation = await evaluateListingWithJev({
      ...data,
      lat,
      lng
    });

    const { startDt, endDt } = resolveNormalizedPickupDatetimes(
      data.pickupStartTime,
      data.pickupEndTime,
      data.expiryAt
    );

    const floorPrice =
      data.floorPrice !== undefined
        ? Number(data.floorPrice)
        : Math.max(1000, Math.round(Number(data.discountPrice) * Number(partnerProfile.defaultFloorRatio || 0.5)));
    const discountStep =
      data.discountStep !== undefined
        ? Number(data.discountStep)
        : Number(partnerProfile.defaultDiscountStep || 5000);

    const listing = await prisma.listing.create({
      data: {
        partnerId: partnerProfile.id,
        branchId: selectedBranch ? selectedBranch.id : null,
        title: data.title,
        description: data.description || null,
        category: data.category,
        originalPrice: data.originalPrice,
        discountPrice: data.discountPrice,
        floorPrice,
        discountStep,
        quantity: data.quantity,
        initialQuantity: data.quantity,
        unit: data.unit || 'phần',
        expiryAt: new Date(data.expiryAt),
        pickupStartTime: startDt,
        pickupEndTime: endDt,
        pickupAddress,
        lat,
        lng,
        geohash,
        imageUrls: data.imageUrls,
        safetyNotes: data.safetyNotes || null,
        isVegetarianVerified: Boolean(data.isVegetarianVerified),
        allergenInfo: data.allergenInfo || { verified: false, freeFrom: [], contains: [] },
        pickupTimezone: partnerProfile.timezone || 'Asia/Ho_Chi_Minh',
        pickupScheduleConfirmed: true,
        status: 'AVAILABLE',
        urgencyScore: jevEvaluation.urgencyScore,
        wasteRisk: jevEvaluation.wasteRisk,
        metadata: {
          pickupStartTimeStr: data.pickupStartTime,
          pickupEndTimeStr: data.pickupEndTime,
          shouldDeepDiscount: jevEvaluation.shouldDeepDiscount,
          confidence: jevEvaluation.confidence,
          aiModel: jevEvaluation.modelUsed || 'jev-1.13.0',
          aiStatus: jevEvaluation.aiStatus || 'OK'
        }
      },
      include: {
        partner: {
          select: {
            id: true,
            businessName: true,
            address: true,
            foodSafetyCertUrl: true,
            phone: true
          }
        }
      }
    });

    // Bắn realtime event
    broadcastEvent('LISTING_UPDATED', { id: listing.id, action: 'CREATED' });

    // Gửi thông báo cho khách hàng đang theo dõi quán (Partner Follow)
    notifyFollowersOfNewListing(listing, partnerProfile).catch(() => {});

    return listing;
  },

  /**
   * Lấy danh sách món ăn của đối tác đăng nhập
   */
  async getPartnerListings(userId, { status, search, blockReason, page = 1, limit = 20 } = {}) {
    const partnerProfile = await prisma.partnerProfile.findUnique({
      where: { userId }
    });

    if (!partnerProfile) {
      throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác của bạn');
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const where = {
      partnerId: partnerProfile.id
    };

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { title: { contains: q } },
        { id: { contains: q } }
      ];
    }

    if (blockReason === 'ADMIN_HIDDEN') {
      where.hiddenByAdmin = true;
    } else if (blockReason === 'SAFETY_SUSPENDED') {
      where.safetySuspended = true;
    } else if (blockReason === 'NONE') {
      where.hiddenByAdmin = false;
      where.safetySuspended = false;
    }

    const [listings, total] = await Promise.all([
      prisma.listing.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          partner: {
            select: {
              businessName: true,
              address: true,
              foodSafetyCertUrl: true
            }
          }
        }
      }),
      prisma.listing.count({ where })
    ]);

    const listingIds = listings.map((l) => l.id);
    const reservedByListing = new Map();
    if (listingIds.length > 0) {
      const activeReservations = await prisma.order.groupBy({
        by: ['listingId'],
        where: {
          listingId: { in: listingIds },
          status: {
            in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER']
          }
        },
        _sum: { quantity: true }
      });
      for (const row of activeReservations) {
        reservedByListing.set(row.listingId, row._sum.quantity || 0);
      }
    }

    return {
      listings: listings.map((l) => ({
        ...l,
        reservedQuantity: reservedByListing.get(l.id) || 0,
        pickupStartTime: l.metadata?.pickupStartTimeStr || '18:00',
        pickupEndTime: l.metadata?.pickupEndTimeStr || '21:30'
      })),
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum)
    };
  },

  /**
   * Cập nhật món ăn
   */
  async updateListing(userId, id, data) {
    const listing = await prisma.listing.findUnique({
      where: { id },
      include: { partner: true }
    });

    if (!listing) {
      throw ApiError.notFound('Không tìm thấy món ăn');
    }

    if (listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền chỉnh sửa món ăn này');
    }

    if (data.expectedVersion !== undefined && Number(data.expectedVersion) !== Number(listing.version)) {
      throw ApiError.conflict('Dữ liệu lô món ăn đã thay đổi (có thể vừa có khách giữ chỗ). Vui lòng tải lại trước khi lưu.');
    }

    const updateData = { ...data };
    delete updateData.quantityDelta;
    delete updateData.stockAdjustmentReason;
    delete updateData.expectedVersion;

    // Atomic stock adjustment (nhập thêm / thu hồi phần chưa giữ) without overwriting concurrent reservations
    let adjustedAfterQty = listing.quantity;
    let stockDelta = 0;
    if (data.quantityDelta !== undefined && Number(data.quantityDelta) !== 0) {
      stockDelta = Number(data.quantityDelta);
      adjustedAfterQty = Number(listing.quantity) + stockDelta;
      if (adjustedAfterQty < 0) {
        throw ApiError.badRequest(`Không thể thu hồi vượt quá số phần khả dụng hiện tại (${listing.quantity} phần).`);
      }
      updateData.quantity = adjustedAfterQty;
    } else if (data.quantity !== undefined && Number(data.quantity) !== Number(listing.quantity)) {
      stockDelta = Number(data.quantity) - Number(listing.quantity);
      adjustedAfterQty = Number(data.quantity);
    }

    if (data.branchId) {
      const branch = await prisma.partnerBranch.findFirst({
        where: { id: data.branchId, partnerId: listing.partnerId, isActive: true }
      });
      if (!branch) {
        throw ApiError.badRequest('Chi nhánh được chọn không hợp lệ hoặc không thuộc cửa hàng của bạn');
      }
      updateData.branchId = branch.id;
      if (!data.pickupAddress) updateData.pickupAddress = branch.address;
      if (data.lat === undefined) updateData.lat = Number(branch.lat);
      if (data.lng === undefined) updateData.lng = Number(branch.lng);
      updateData.geohash = ngeohash.encode(Number(updateData.lat ?? branch.lat), Number(updateData.lng ?? branch.lng), 7);
    }

    if (data.expiryAt) {
      updateData.expiryAt = new Date(data.expiryAt);
    }
    if (data.lat && data.lng) {
      updateData.geohash = ngeohash.encode(data.lat, data.lng, 7);
    }

    if (data.pickupStartTime || data.pickupEndTime || data.expiryAt) {
      const startStr = data.pickupStartTime || listing.metadata?.pickupStartTimeStr || '18:00';
      const endStr = data.pickupEndTime || listing.metadata?.pickupEndTimeStr || '21:30';
      const expTarget = data.expiryAt || listing.expiryAt;
      const { startDt, endDt } = resolveNormalizedPickupDatetimes(startStr, endStr, expTarget);
      updateData.pickupStartTime = startDt;
      updateData.pickupEndTime = endDt;
      updateData.pickupScheduleConfirmed = true;
      updateData.metadata = {
        ...(listing.metadata || {}),
        pickupStartTimeStr: startStr,
        pickupEndTimeStr: endStr
      };
    }

    // Kiểm tra đổi giờ đóng nhận khi đã có đơn giữ chỗ -> đánh dấu cảnh báo xung đột cho đơn hiện hành (Spec 6.1)
    if (data.pickupEndTime || data.expiryAt) {
      await prisma.order.updateMany({
        where: {
          listingId: id,
          status: { in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY'] }
        },
        data: { pickupDeadlineWarning: true }
      });
    }

    // Nếu thay đổi hạn dùng, giá, giá sàn hoặc số lượng -> tăng version & vô hiệu đề xuất chờ duyệt cũ
    const criticalFieldChanged =
      data.expiryAt !== undefined ||
      data.discountPrice !== undefined ||
      data.floorPrice !== undefined ||
      data.discountStep !== undefined ||
      data.quantity !== undefined ||
      data.pickupEndTime !== undefined;

    if (criticalFieldChanged) {
      updateData.version = { increment: 1 };
      await prisma.rescueProposal.updateMany({
        where: { listingId: id, status: 'PENDING' },
        data: { status: 'SUPERSEDED' }
      });
    }

    if (stockDelta !== 0) {
      await prisma.listingInventoryAdjustment.create({
        data: {
          listingId: id,
          type: stockDelta > 0 ? 'RESTOCK' : 'RECLAIM',
          beforeQty: listing.quantity,
          deltaQty: stockDelta,
          afterQty: adjustedAfterQty,
          actorId: userId,
          note: data.stockAdjustmentReason || (stockDelta > 0 ? 'Đối tác nhập thêm tồn kho' : 'Đối tác thu hồi phần chưa giữ')
        }
      });
    }

    // Nếu thay đổi hạn dùng, giá hoặc số lượng -> gọi Jev đánh giá lại
    if (data.expiryAt || data.discountPrice || data.quantity) {
      try {
        const jevEvaluation = await evaluateListingWithJev({
          title: data.title || listing.title,
          category: data.category || listing.category,
          originalPrice: data.originalPrice || listing.originalPrice,
          discountPrice: data.discountPrice || listing.discountPrice,
          quantity: data.quantity !== undefined ? data.quantity : listing.quantity,
          expiryAt: data.expiryAt || listing.expiryAt,
          pickupStartTime: data.pickupStartTime || listing.metadata?.pickupStartTimeStr || '18:00',
          pickupEndTime: data.pickupEndTime || listing.metadata?.pickupEndTimeStr || '21:30'
        });
        updateData.urgencyScore = jevEvaluation.urgencyScore;
        updateData.wasteRisk = jevEvaluation.wasteRisk;
      } catch {
        // Continue with update
      }
    }

    delete updateData.pickupStartTime;
    delete updateData.pickupEndTime;

    // Re-assign normalized dates because delete removed string inputs; restore Date objects if computed
    if (data.pickupStartTime || data.pickupEndTime || data.expiryAt) {
      const startStr = data.pickupStartTime || listing.metadata?.pickupStartTimeStr || '18:00';
      const endStr = data.pickupEndTime || listing.metadata?.pickupEndTimeStr || '21:30';
      const expTarget = data.expiryAt || listing.expiryAt;
      const { startDt, endDt } = resolveNormalizedPickupDatetimes(startStr, endStr, expTarget);
      updateData.pickupStartTime = startDt;
      updateData.pickupEndTime = endDt;
    }

    const updated = await prisma.listing.update({
      where: { id },
      data: updateData,
      include: {
        partner: {
          select: {
            businessName: true,
            address: true,
            foodSafetyCertUrl: true
          }
        }
      }
    });

    broadcastEvent('LISTING_UPDATED', { id: updated.id, action: 'UPDATED' });
    return updated;
  },

  /**
   * Bật/Tắt trạng thái hiển thị của quán
   */
  async toggleStatus(userId, id, status) {
    const listing = await prisma.listing.findUnique({
      where: { id },
      include: { partner: true }
    });

    if (!listing) {
      throw ApiError.notFound('Không tìm thấy món ăn');
    }

    if (listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền thay đổi trạng thái món ăn này');
    }

    if (['AVAILABLE', 'EXPIRING_SOON'].includes(status)) {
      if (listing.hiddenByAdmin) {
        throw ApiError.forbidden(
          `Món ăn này đã bị Ban Quản Trị gỡ (${listing.adminTakedownPublicReason || 'vi phạm chính sách'}). Bạn không thể tự mở bán lại.`
        );
      }
      if (listing.safetySuspended) {
        throw ApiError.forbidden(
          'Món ăn đang bị đình chỉ do sự cố an toàn thực phẩm. Vui lòng chờ Ban Quản Trị thẩm định xong.'
        );
      }
      if (blocksAllSales(listing.partner)) {
        throw ApiError.forbidden('Cửa hàng đang bị tạm đình chỉ sau hậu kiểm, không thể mở bán lại.');
      }
      if (listing.partner.isOpen === false) {
        throw ApiError.badRequest('Cửa hàng đang tạm đóng cửa. Vui lòng mở cửa quán trước khi mở bán lô.');
      }
      if (listing.status === 'EXPIRED' || new Date(listing.expiryAt) <= new Date()) {
        throw ApiError.badRequest('Lô đã hết hạn dùng, không thể mở bán lại bằng nút nguồn. Vui lòng dùng Sửa hoặc Đăng lại.');
      }
      if (listing.quantity <= 0 || listing.status === 'SOLD_OUT') {
        throw ApiError.badRequest('Lô đã hết hàng (tồn = 0), không thể mở bán lại bằng nút nguồn. Vui lòng nhập thêm tồn hoặc Đăng lại.');
      }
    }

    const toggleData = { status, version: { increment: 1 } };
    if (status === 'UNAVAILABLE' || status === 'EXPIRED' || status === 'SOLD_OUT') {
      toggleData.boostedUntil = null;
    }

    const updated = await prisma.listing.update({
      where: { id },
      data: toggleData
    });

    broadcastEvent('LISTING_UPDATED', { id: updated.id, action: 'STATUS_CHANGED', status });
    return updated;
  },

  /**
   * Admin: Gỡ lô món ăn theo quyền quản trị (lưu lý do công khai, ghi chú nội bộ, optimistic version, audit log)
   */
  async adminTakedownListing(adminId, id, { reasonCode, publicReason, internalNote, expectedVersion }) {
    if (!reasonCode || !publicReason || !publicReason.trim()) {
      throw ApiError.badRequest('Vui lòng chọn mã lý do và nhập lý do công khai gửi quán');
    }

    const existing = await prisma.listing.findUnique({
      where: { id },
      include: { partner: true }
    });

    if (!existing) {
      throw ApiError.notFound('Không tìm thấy lô món ăn');
    }

    if (existing.hiddenByAdmin) {
      throw ApiError.conflict('Lô món ăn này đã được gỡ bởi quản trị viên trước đó');
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : existing.version;
    const now = new Date();

    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.listing.updateMany({
        where: {
          id,
          hiddenByAdmin: false,
          version: versionToCheck
        },
        data: {
          status: 'UNAVAILABLE',
          hiddenByAdmin: true,
          boostedUntil: null,
          adminTakedownReasonCode: reasonCode,
          adminTakedownPublicReason: publicReason.trim(),
          adminTakedownInternalNote: internalNote ? internalNote.trim() : null,
          adminTakedownBy: adminId,
          adminTakedownAt: now,
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict(
          'Lô món ăn vừa được xử lý bởi quản trị viên khác hoặc đã thay đổi trạng thái. Vui lòng tải lại.'
        );
      }

      const fresh = await tx.listing.findUnique({
        where: { id },
        include: { partner: { select: { id: true, userId: true, businessName: true } } }
      });

      await tx.auditLog.create({
        data: {
          actorId: adminId,
          action: 'LISTING_ADMIN_TAKEDOWN',
          targetType: 'LISTING',
          targetId: id,
          beforeData: {
            status: existing.status,
            hiddenByAdmin: existing.hiddenByAdmin,
            version: existing.version
          },
          afterData: {
            status: fresh.status,
            hiddenByAdmin: true,
            reasonCode,
            publicReason: publicReason.trim(),
            version: fresh.version
          },
          reason: publicReason.trim(),
          metadata: { internalNote: internalNote ? internalNote.trim() : null }
        }
      }).catch(() => {});

      await tx.notification.create({
        data: {
          userId: existing.partner.userId,
          type: 'SYSTEM',
          title: `Lô món "${existing.title}" đã bị gỡ khỏi sàn`,
          message: `Quản trị viên đã tạm gỡ món "${existing.title}". Lý do: ${publicReason.trim()}. Bạn không thể tự mở lại cho đến khi BQT kiểm tra và khôi phục.`,
          payload: {
            listingId: id,
            reasonCode,
            actionUrl: '/partner/listings'
          }
        }
      });

      return fresh;
    });

    broadcastEvent('LISTING_UPDATED', { id: updated.id, action: 'ADMIN_TAKEDOWN', status: 'UNAVAILABLE' });
    return updated;
  },

  /**
   * Admin: Khôi phục quyền hiển thị của Admin (chỉ gỡ hiddenByAdmin, kiểm tra lại ATTP, hạn, tồn, trạng thái quán và đơn đang mở)
   */
  async adminRestoreListing(adminId, id, { note, expectedVersion } = {}) {
    const existing = await prisma.listing.findUnique({
      where: { id },
      include: { partner: true }
    });

    if (!existing) {
      throw ApiError.notFound('Không tìm thấy lô món ăn');
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : existing.version;
    const now = new Date();
    const twoHoursLater = new Date(now.getTime() + 2 * 3600000);

    const [activeSafetyReportsCount, openOrders] = await Promise.all([
      prisma.foodSafetyReport.count({
        where: { listingId: id, status: { in: ['OPEN', 'REVIEWING'] } }
      }),
      prisma.order.findMany({
        where: {
          listingId: id,
          status: { in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER'] }
        },
        select: { id: true, orderNumber: true, status: true }
      })
    ]);

    const remainingBlockers = [];
    if (existing.safetySuspended || activeSafetyReportsCount > 0) {
      remainingBlockers.push({ code: 'SAFETY_SUSPENDED', label: 'Đình chỉ ATTP (Chờ màn Sự cố ATTP giải quyết)' });
    }
    if (new Date(existing.expiryAt) <= now) {
      remainingBlockers.push({ code: 'EXPIRED', label: 'Hết hạn sử dụng' });
    }
    if (existing.quantity <= 0) {
      remainingBlockers.push({ code: 'SOLD_OUT', label: 'Hết tồn kho' });
    }
    if (existing.partner?.isOpen === false) {
      remainingBlockers.push({ code: 'PARTNER_CLOSED', label: 'Quán đang tạm ngừng mở cửa' });
    }
    if (blocksAllSales(existing.partner)) {
      remainingBlockers.push({ code: 'PARTNER_SUSPENDED', label: 'Quán đang bị đình chỉ hậu kiểm' });
    }

    let targetStatus = existing.status;
    if (remainingBlockers.length === 0) {
      targetStatus = new Date(existing.expiryAt) <= twoHoursLater ? 'EXPIRING_SOON' : 'AVAILABLE';
    } else if (remainingBlockers.some((b) => b.code === 'EXPIRED')) {
      targetStatus = 'EXPIRED';
    } else if (remainingBlockers.some((b) => b.code === 'SOLD_OUT')) {
      targetStatus = 'SOLD_OUT';
    } else if (remainingBlockers.some((b) => b.code === 'SAFETY_SUSPENDED')) {
      targetStatus = 'UNAVAILABLE';
    }

    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.listing.updateMany({
        where: { id, version: versionToCheck },
        data: {
          hiddenByAdmin: false,
          status: targetStatus,
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict('Lô món ăn vừa thay đổi trạng thái (có thể từ màn ATTP hoặc đối tác). Vui lòng tải lại.');
      }

      const fresh = await tx.listing.findUnique({ where: { id } });

      await tx.auditLog.create({
        data: {
          actorId: adminId,
          action: 'LISTING_ADMIN_RESTORE',
          targetType: 'LISTING',
          targetId: id,
          beforeData: {
            status: existing.status,
            hiddenByAdmin: existing.hiddenByAdmin,
            version: existing.version
          },
          afterData: {
            status: fresh.status,
            hiddenByAdmin: false,
            remainingBlockers: remainingBlockers.map((b) => b.code),
            version: fresh.version
          },
          reason: note?.trim() || 'Gỡ rào cản Admin đối với lô món ăn'
        }
      }).catch(() => {});

      await tx.notification.create({
        data: {
          userId: existing.partner.userId,
          type: 'SYSTEM',
          title: `Cập nhật kiểm duyệt món "${existing.title}"`,
          message:
            remainingBlockers.length === 0
              ? `Ban Quản Trị đã khôi phục quyền hiển thị cho món "${existing.title}".`
              : `Ban Quản Trị đã gỡ lệnh ẩn Admin cho món "${existing.title}", nhưng món vẫn chưa mở bán do: ${remainingBlockers.map((b) => b.label).join(', ')}.`,
          payload: {
            listingId: id,
            actionUrl: '/partner/listings'
          }
        }
      });

      return fresh;
    });

    broadcastEvent('LISTING_UPDATED', { id: updated.id, action: 'ADMIN_RESTORE', status: updated.status });
    return {
      listing: updated,
      restoredToSale: remainingBlockers.length === 0,
      remainingBlockers,
      openOrdersCount: openOrders.length,
      openOrders: openOrders.slice(0, 10)
    };
  },

  /**
   * Xóa món ăn nếu chưa có đơn hàng liên quan
   */
  async deleteListing(userId, id) {
    const listing = await prisma.listing.findUnique({
      where: { id },
      include: { partner: true, orders: true }
    });

    if (!listing) {
      throw ApiError.notFound('Không tìm thấy món ăn');
    }

    if (listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền xóa món ăn này');
    }

    if (listing.orders && listing.orders.length > 0) {
      // Đã có đơn hàng liên quan, chuyển sang UNAVAILABLE thay vì xóa cứng
      return prisma.listing.update({
        where: { id },
        data: { status: 'UNAVAILABLE' }
      });
    }

    return prisma.listing.delete({ where: { id } });
  },

  /**
   * Khách hàng: Tìm kiếm và khám phá món ăn lân cận tối ưu Geohash
   */
  async getPublicListings(query = {}, user = null) {
    const feed = await DiscoveryService.getFeed(
      {
        ...query,
        sortBy: query.sortBy || 'EXPIRY',
        surface: query.surface || 'SEARCH',
        skipLog: true
      },
      user
    );
    return {
      listings: feed.items,
      total: feed.meta.total,
      page: feed.meta.page,
      limit: feed.meta.limit,
      totalPages: feed.meta.totalPages
    };
  },

  /**
   * Xem chi tiết món ăn công khai
   */
  async getListingById(id, userLat, userLng) {
    const l = await prisma.listing.findUnique({
      where: { id },
      include: {
        branch: true,
        partner: {
          select: {
            id: true,
            businessName: true,
            businessLicenseNo: true,
            address: true,
            foodSafetyCertUrl: true,
            phone: true,
            lat: true,
            lng: true,
            isOpen: true,
            isSuspended: true,
            suspendedScope: true,
            receivable: { select: { debtBalance: true, debtLimit: true } },
            verificationStatus: true
          }
        }
      }
    });

    if (!l) {
      throw ApiError.notFound('Không tìm thấy thông tin món ăn');
    }

    let distanceKm = undefined;
    if (userLat !== undefined && userLng !== undefined) {
      distanceKm = calculateDistance(userLat, userLng, Number(l.lat), Number(l.lng));
    }

    const now = new Date();
    const blockReasons = [];
    if (l.hiddenByAdmin) blockReasons.push('ADMIN_HIDDEN');
    if (l.safetySuspended) blockReasons.push('SAFETY_SUSPENDED');
    if (blocksAllSales(l.partner)) blockReasons.push('PARTNER_SUSPENDED');
    if (l.partner?.isOpen === false || l.branch?.isOpen === false) blockReasons.push('PARTNER_CLOSED');
    if (l.partner?.verificationStatus !== 'VERIFIED') blockReasons.push('PARTNER_UNVERIFIED');
    if (l.quantity <= 0 || l.status === 'SOLD_OUT') blockReasons.push('SOLD_OUT');
    if (new Date(l.expiryAt) <= now || l.status === 'EXPIRED') blockReasons.push('EXPIRED');
    if (!['AVAILABLE', 'EXPIRING_SOON'].includes(l.status)) blockReasons.push('UNAVAILABLE');

    const isPurchasable = blockReasons.length === 0;

    return {
      id: l.id,
      partnerId: l.partnerId,
      branchId: l.branchId || null,
      branchName: l.branch?.branchName || null,
      partnerName: l.branch?.branchName ? `${l.partner.businessName} (${l.branch.branchName})` : l.partner.businessName,
      partnerLicenseNo: l.partner.businessLicenseNo,
      partnerAddress: l.pickupAddress || l.branch?.address || l.partner.address,
      partnerPhone: l.branch?.phone || l.partner.phone,
      foodSafetyCertUrl: l.branch?.foodSafetyCertUrl || l.partner.foodSafetyCertUrl,
      title: l.title,
      description: l.description || '',
      category: l.category,
      originalPrice: Number(l.originalPrice),
      discountPrice: Number(l.discountPrice),
      quantity: l.quantity,
      unit: l.unit,
      expiryAt: l.expiryAt.toISOString(),
      pickupStartTime: l.metadata?.pickupStartTimeStr || '18:00',
      pickupEndTime: l.metadata?.pickupEndTimeStr || '21:30',
      pickupAddress: l.pickupAddress,
      lat: Number(l.lat),
      lng: Number(l.lng),
      distanceKm,
      imageUrls: l.imageUrls,
      safetyNotes: l.safetyNotes || '',
      isVegetarianVerified: Boolean(l.isVegetarianVerified),
      allergenInfo: l.allergenInfo || { verified: false, freeFrom: [], contains: [] },
      floorPrice: l.floorPrice ? Number(l.floorPrice) : null,
      discountStep: l.discountStep ? Number(l.discountStep) : null,
      version: l.version || 1,
      boostedUntil: l.boostedUntil ? l.boostedUntil.toISOString() : null,
      status: l.status,
      hiddenByAdmin: Boolean(l.hiddenByAdmin),
      safetySuspended: Boolean(l.safetySuspended),
      partnerIsOpen: Boolean(l.partner?.isOpen && (l.branch ? l.branch.isOpen : true)),
      partnerIsSuspended: blocksAllSales(l.partner),
      partnerCashOrdersBlocked: blocksCashOrders(l.partner),
      isPurchasable,
      blockReasons: [...new Set(blockReasons)],
      urgencyScore: l.urgencyScore,
      wasteRisk: l.wasteRisk,
      createdAt: l.createdAt.toISOString()
    };
  },

  /**
   * Admin: Quản lý danh sách tất cả món ăn (lọc toàn bộ trước phân trang, phân biệt nguyên nhân chặn)
   */
  async getAdminListings({ search, status, category, blockReason, partnerId, page = 1, limit = 20 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;
    const now = new Date();

    const where = {};
    if (status && status !== 'ALL') where.status = status;
    if (category && category !== 'ALL') where.category = category;
    if (partnerId) where.partnerId = partnerId;
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { id: { contains: q } },
        { title: { contains: q } },
        { partner: { businessName: { contains: q } } }
      ];
    }
    if (blockReason && blockReason !== 'ALL') {
      if (blockReason === 'ADMIN_HIDDEN') where.hiddenByAdmin = true;
      else if (blockReason === 'SAFETY_SUSPENDED') where.safetySuspended = true;
      else if (blockReason === 'PARTNER_CLOSED') where.partner = { isOpen: false };
      else if (blockReason === 'PARTNER_SUSPENDED') where.partner = { isSuspended: true };
      else if (blockReason === 'SOLD_OUT') where.AND = [...(where.AND || []), { OR: [{ status: 'SOLD_OUT' }, { quantity: { lte: 0 } }] }];
      else if (blockReason === 'EXPIRED') where.AND = [...(where.AND || []), { OR: [{ status: 'EXPIRED' }, { expiryAt: { lte: now } }] }];
    }

    const [
      listings,
      total,
      globalTotal,
      globalAvailable,
      globalExpiring,
      globalBlocked
    ] = await Promise.all([
      prisma.listing.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          partner: {
            select: {
              id: true,
              businessName: true,
              address: true,
              phone: true,
              isOpen: true,
              isSuspended: true,
              verificationStatus: true
            }
          }
        }
      }),
      prisma.listing.count({ where }),
      prisma.listing.count(),
      prisma.listing.count({
        where: {
          status: 'AVAILABLE',
          expiryAt: { gt: now },
          quantity: { gt: 0 },
          hiddenByAdmin: false,
          safetySuspended: false,
          partner: openPartnerSalesWhere()
        }
      }),
      prisma.listing.count({
        where: {
          status: 'EXPIRING_SOON',
          expiryAt: { gt: now },
          quantity: { gt: 0 },
          hiddenByAdmin: false,
          safetySuspended: false,
          partner: openPartnerSalesWhere()
        }
      }),
      prisma.listing.count({
        where: {
          OR: [{ hiddenByAdmin: true }, { safetySuspended: true }, { status: 'UNAVAILABLE' }]
        }
      })
    ]);

    const listingIds = listings.map((l) => l.id);
    const openOrdersMap = new Map();
    const activeSafetyMap = new Map();

    if (listingIds.length > 0) {
      const [openOrders, activeSafety] = await Promise.all([
        prisma.order.groupBy({
          by: ['listingId'],
          where: {
            listingId: { in: listingIds },
            status: { in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER'] }
          },
          _count: { _all: true }
        }),
        prisma.foodSafetyReport.groupBy({
          by: ['listingId'],
          where: {
            listingId: { in: listingIds },
            status: { in: ['OPEN', 'REVIEWING'] }
          },
          _count: { _all: true }
        })
      ]);
      for (const row of openOrders) openOrdersMap.set(row.listingId, row._count._all);
      for (const row of activeSafety) activeSafetyMap.set(row.listingId, row._count._all);
    }

    const formatted = listings.map((l) => {
      const reasons = [];
      if (l.partner?.isSuspended) reasons.push({ code: 'PARTNER_SUSPENDED', label: 'Quán đình chỉ hậu kiểm' });
      if (l.partner?.isOpen === false) reasons.push({ code: 'PARTNER_CLOSED', label: 'Quán tạm ngừng' });
      if (l.hiddenByAdmin) reasons.push({ code: 'ADMIN_HIDDEN', label: 'Admin gỡ' });
      if (l.safetySuspended) reasons.push({ code: 'SAFETY_SUSPENDED', label: 'Đình chỉ ATTP' });
      if (l.quantity <= 0 || l.status === 'SOLD_OUT') reasons.push({ code: 'SOLD_OUT', label: 'Hết tồn' });
      if (new Date(l.expiryAt) <= now || l.status === 'EXPIRED') reasons.push({ code: 'EXPIRED', label: 'Hết hạn' });

      return {
        ...l,
        originalPrice: Number(l.originalPrice),
        discountPrice: Number(l.discountPrice),
        partnerName: l.partner?.businessName || '',
        partnerAddress: l.pickupAddress || l.partner?.address || '',
        pickupStartTime: l.metadata?.pickupStartTimeStr || '18:00',
        pickupEndTime: l.metadata?.pickupEndTimeStr || '21:30',
        blockReasons: reasons,
        openOrdersCount: openOrdersMap.get(l.id) || 0,
        activeSafetyReportsCount: activeSafetyMap.get(l.id) || 0
      };
    });

    return {
      listings: formatted,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
      stats: {
        total: globalTotal,
        available: globalAvailable,
        expiringSoon: globalExpiring,
        blocked: globalBlocked
      }
    };
  }
};

async function notifyFollowersOfNewListing(listing, partnerProfile) {
  try {
    const followers = await prisma.partnerFollow.findMany({
      where: {
        partnerId: partnerProfile.id,
        notifyNewListing: true,
      },
    });

    for (const f of followers) {
      if (f.userId === partnerProfile.userId) continue;

      // Idempotency: verify no notification sent yet for this listing to this user
      const existing = await prisma.notification.findFirst({
        where: {
          userId: f.userId,
          type: 'NEW_LISTING_FOLLOWED',
          message: { contains: listing.id },
        },
      });

      if (!existing) {
        const notif = await prisma.notification.create({
          data: {
            userId: f.userId,
            type: 'NEW_LISTING_FOLLOWED',
            title: `🍲 ${partnerProfile.businessName} vừa có món mới!`,
            message: `Quán vừa đăng suất cứu trợ mới: "${listing.title}" chỉ với ${Number(listing.discountPrice).toLocaleString('vi-VN')}đ. (Mã món: ${listing.id})`,
            payload: {
              listingId: listing.id,
              partnerId: partnerProfile.id,
              partnerName: partnerProfile.businessName,
              actionUrl: `/listings/${listing.id}`,
            },
          },
        });
        emitToUser(f.userId, 'NEW_NOTIFICATION', notif);
      }
    }
  } catch (err) {
    console.error('[Notify Followers Error]:', err.message);
  }
}
