import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { HttpStatus } from '../../shared/constants/httpStatus.js';
import { emitToUser } from '../../config/socket.js';
import { blocksAllSales } from '../../shared/utils/partnerSales.js';

const confirmedRefundWhere = {
  direction: 'OUT',
  matchStatus: 'PROCESSED',
  matchedEntityType: 'ORDER_REFUND'
};

export const VALID_ISSUE_TYPES = [
  'EXPIRED_FOOD',
  'STRANGE_ODOR_MOLD',
  'DAMAGED_PACKAGING',
  'FOREIGN_OBJECT',
  'HEALTH_SYMPTOM',
  'OTHER',
];

export const VALID_SAFETY_STATUSES = ['OPEN', 'REVIEWING', 'RESOLVED', 'REJECTED'];

export const SafetyReportService = {
  /**
   * Khách hàng: Gửi báo cáo sự cố an toàn thực phẩm
   */
  async createReport(userId, orderId, { issueType, description, evidenceUrls } = {}) {
    if (!description || !description.trim()) {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'Vui lòng cung cấp mô tả chi tiết sự cố gặp phải');
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
      },
    });

    if (!order) {
      throw new ApiError(HttpStatus.NOT_FOUND, 'Không tìm thấy đơn hàng yêu cầu');
    }

    if (order.customerId !== userId) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'Chỉ khách hàng sở hữu đơn mới có quyền gửi báo cáo sự cố');
    }

    const allowedStatuses = ['HANDED_OVER', 'COMPLETED', 'DISPUTED'];
    if (!allowedStatuses.includes(order.status)) {
      throw new ApiError(
        HttpStatus.BAD_REQUEST,
        'Chỉ có thể báo cáo sự cố sau khi đã nhận món ăn từ cửa hàng'
      );
    }

    // Chống báo cáo trùng lặp khi đang xử lý
    const existingActive = await prisma.foodSafetyReport.findFirst({
      where: {
        orderId,
        status: { in: ['OPEN', 'REVIEWING'] },
      },
    });

    if (existingActive) {
      throw new ApiError(
        HttpStatus.CONFLICT,
        `Đơn hàng này đang có báo cáo sự cố #${existingActive.reportNumber} đang được tiếp nhận và xử lý`
      );
    }

    const reportNumber = `FSR-${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 900 + 100)}`;
    const validEvidence = Array.isArray(evidenceUrls)
      ? evidenceUrls.filter((u) => typeof u === 'string' && u.startsWith('http')).slice(0, 5)
      : [];

    const report = await prisma.$transaction(async (tx) => {
      const created = await tx.foodSafetyReport.create({
        data: {
          reportNumber,
          orderId,
          customerId: userId,
          partnerId: order.listing.partnerId,
          listingId: order.listingId,
          issueType: VALID_ISSUE_TYPES.includes(issueType) ? issueType : 'OTHER',
          description: description.trim(),
          evidenceUrls: validEvidence,
          status: 'OPEN',
        },
        include: {
          customer: { select: { id: true, fullName: true, phone: true } },
          listing: { select: { id: true, title: true } },
          partner: { select: { id: true, businessName: true } },
        },
      });

      // Chuyển đơn sang trạng thái DISPUTED nếu chưa phải
      if (order.status !== 'DISPUTED') {
        await tx.order.update({
          where: { id: orderId },
          data: {
            status: 'DISPUTED',
            disputedAt: new Date(),
          },
        });

        await tx.orderStatusHistory.create({
          data: {
            orderId,
            oldStatus: order.status,
            newStatus: 'DISPUTED',
            changedBy: userId,
            note: `Khách hàng gửi báo cáo sự cố ATTP #${reportNumber}`,
          },
        });
      }

      return created;
    });

    return report;
  },

  /**
   * Lấy báo cáo sự cố của đơn hàng (bảo vệ quyền riêng tư)
   */
  async getReportByOrder(userId, role, orderId) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
      },
    });

    if (!order) {
      throw new ApiError(HttpStatus.NOT_FOUND, 'Không tìm thấy đơn hàng');
    }

    const isCustomer = order.customerId === userId;
    const isPartner = order.listing?.partner?.userId === userId;
    const isAdmin = role === 'ADMIN' || role === 'SYS_ADMIN';

    if (!isCustomer && !isPartner && !isAdmin) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'Bạn không có quyền truy cập thông tin sự cố của đơn hàng này');
    }

    const report = await prisma.foodSafetyReport.findFirst({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
      include: {
        listing: { select: { id: true, title: true } },
        partner: { select: { id: true, businessName: true } },
        // Partner chỉ xem nội dung phân loại, không được xem PII khách hàng
        customer: isPartner
          ? false
          : { select: { id: true, fullName: true, phone: true } },
      },
    });

    return report;
  },

  /**
   * Admin: Danh sách hàng đợi xử lý sự cố ATTP (kèm thống kê toàn cục & thông tin đối chiếu)
   */
  async getAdminReports({ status, issueType, page = 1, limit = 20 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

    const where = {};
    if (status && status !== 'ALL') {
      where.status = status;
    }
    if (issueType && issueType !== 'ALL') {
      where.issueType = issueType;
    }

    const [total, reports, globalTotal, openCount, reviewingCount, resolvedCount, rejectedCount] = await Promise.all([
      prisma.foodSafetyReport.count({ where }),
      prisma.foodSafetyReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        include: {
          customer: { select: { id: true, fullName: true, phone: true, email: true } },
          partner: { select: { id: true, businessName: true, phone: true, address: true } },
          listing: { select: { id: true, title: true, status: true, expiryAt: true, safetySuspended: true, hiddenByAdmin: true } },
          order: {
            select: {
              id: true,
              orderNumber: true,
              totalPrice: true,
              paymentStatus: true,
              paymentMethod: true,
              createdAt: true,
              payments: { select: { id: true, status: true, amount: true, refundedAt: true } }
            }
          }
        }
      }),
      prisma.foodSafetyReport.count(),
      prisma.foodSafetyReport.count({ where: { status: 'OPEN' } }),
      prisma.foodSafetyReport.count({ where: { status: 'REVIEWING' } }),
      prisma.foodSafetyReport.count({ where: { status: 'RESOLVED' } }),
      prisma.foodSafetyReport.count({ where: { status: 'REJECTED' } })
    ]);

    const adminIds = [...new Set(reports.flatMap((r) => [r.assignedAdminId, r.resolvedBy]).filter(Boolean))];
    const adminMap = new Map();
    if (adminIds.length > 0) {
      const admins = await prisma.user.findMany({
        where: { id: { in: adminIds } },
        select: { id: true, fullName: true, email: true }
      });
      for (const a of admins) adminMap.set(a.id, a);
    }

    const refunds = reports.length ? await prisma.bankTransaction.findMany({
      where: { ...confirmedRefundWhere, matchedEntityId: { in: reports.map((r) => r.orderId) } },
      select: { matchedEntityId: true, amount: true }
    }) : [];
    const refundAmountByOrder = new Map(refunds.map((refund) => [refund.matchedEntityId, Number(refund.amount)]));
    const enrichedReports = reports.map((r) => ({
      ...r,
      customerMessage: r.customerMessage || r.resolution || null,
      internalNotes: r.internalNotes || r.adminNotes || null,
      assignedAdmin: r.assignedAdminId ? adminMap.get(r.assignedAdminId) || null : null,
      resolvedByUser: r.resolvedBy ? adminMap.get(r.resolvedBy) || null : null,
      refundVerified: (refundAmountByOrder.get(r.orderId) || 0) >= Number(r.order?.totalPrice) && Number(r.order?.totalPrice) > 0
    }));

    return {
      reports: enrichedReports,
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        stats: {
          total: globalTotal,
          open: openCount,
          reviewing: reviewingCount,
          resolved: resolvedCount,
          rejected: rejectedCount
        }
      }
    };
  },

  /**
   * Admin: Chi tiết một báo cáo sự cố
   */
  async getAdminReportById(id) {
    const report = await prisma.foodSafetyReport.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, fullName: true, phone: true, email: true } },
        partner: { select: { id: true, businessName: true, phone: true, address: true, foodSafetyCertUrl: true } },
        listing: { select: { id: true, title: true, status: true, expiryAt: true, imageUrls: true, safetySuspended: true, hiddenByAdmin: true } },
        order: {
          include: {
            history: { orderBy: { createdAt: 'desc' } },
            payments: true
          }
        }
      }
    });

    if (!report) {
      throw new ApiError(HttpStatus.NOT_FOUND, 'Không tìm thấy báo cáo sự cố này');
    }

    const otherActiveReportsCount = await prisma.foodSafetyReport.count({
      where: {
        listingId: report.listingId,
        id: { not: report.id },
        status: { in: ['OPEN', 'REVIEWING'] }
      }
    });

    return {
      ...report,
      otherActiveReportsCount
    };
  },

  /**
   * Admin: Cập nhật kết quả giải quyết sự cố ATTP (chống stale, đa sự cố, tách nội dung, kiểm tra hoàn tiền, thông báo độc lập)
   */
  async updateAdminReport(
    adminId,
    id,
    {
      status,
      resolution,
      customerMessage,
      partnerNotice,
      adminNotes,
      internalNotes,
      temporaryMeasure,
      actionOnListing,
      assignedAdminId,
      expectedVersion
    } = {}
  ) {
    const report = await prisma.foodSafetyReport.findUnique({
      where: { id },
      include: {
        listing: { include: { partner: true } },
        order: { include: { payments: true } }
      }
    });

    if (!report) {
      throw new ApiError(HttpStatus.NOT_FOUND, 'Không tìm thấy báo cáo sự cố này');
    }

    const nextStatus = VALID_SAFETY_STATUSES.includes(status) ? status : report.status;
    const isConcluded = report.status === 'RESOLVED' || report.status === 'REJECTED';

    if (isConcluded && (nextStatus === 'OPEN' || nextStatus === 'REVIEWING')) {
      throw new ApiError(
        HttpStatus.CONFLICT,
        `Hồ sơ #${report.reportNumber} đã có kết luận (${report.status}), không thể đưa ngược về ${nextStatus} từ phiên làm việc cũ.`
      );
    }

    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(report.version)) {
      throw new ApiError(
        HttpStatus.CONFLICT,
        'Hồ sơ sự cố vừa được cập nhật bởi quản trị viên khác. Vui lòng tải lại dữ liệu mới nhất.'
      );
    }

    const resolvedCustomerMsg = (customerMessage !== undefined ? customerMessage : resolution)?.trim() || report.customerMessage || report.resolution || '';
    const resolvedInternalNotes = (internalNotes !== undefined ? internalNotes : adminNotes)?.trim() || report.internalNotes || report.adminNotes || '';
    const resolvedPartnerNotice = partnerNotice !== undefined ? partnerNotice.trim() : report.partnerNotice || '';

    if ((nextStatus === 'RESOLVED' || nextStatus === 'REJECTED') && !resolvedCustomerMsg) {
      throw new ApiError(
        HttpStatus.BAD_REQUEST,
        'Bắt buộc ghi rõ căn cứ / kết luận gửi khách hàng khi kết thúc hoặc bác bỏ sự cố ATTP'
      );
    }

    // Kiểm tra đối chiếu giao dịch hoàn tiền nếu kết luận khẳng định đã hoàn tiền
    const claimsRefundPaid = /đã\s*hoàn\s*tiền|hoàn\s*tiền\s*100%/i.test(resolvedCustomerMsg);
    // Cancellation currently marks payments REFUNDED when it books REFUND_PAYABLE.
    // A confirmed outgoing transfer is required before telling a customer it was paid.
    const refundTransfer = claimsRefundPaid && await prisma.bankTransaction.findFirst({
      where: {
        ...confirmedRefundWhere,
        matchedEntityId: report.orderId,
        amount: { gte: report.order.totalPrice, gt: 0 }
      }
    });
    const refundVerified = Boolean(refundTransfer);

    if (claimsRefundPaid && !refundVerified) {
      throw new ApiError(
        HttpStatus.BAD_REQUEST,
        'Chưa tìm thấy giao dịch hoàn tiền tương ứng trên hệ thống thanh toán/sổ cái cho đơn này. Không thể ghi "đã hoàn tiền" khi chưa đối chiếu.'
      );
    }

    const shouldHideListing =
      actionOnListing === 'HIDE_LISTING' || temporaryMeasure === 'HIDE_LISTING_TEMP';
    const shouldReleaseSuspension = actionOnListing === 'RELEASE_SAFETY_SUSPENSION';

    const otherActiveReportsCount = await prisma.foodSafetyReport.count({
      where: {
        listingId: report.listingId,
        id: { not: report.id },
        status: { in: ['OPEN', 'REVIEWING'] }
      }
    });

    let releaseBlockedByOtherReports = 0;

    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.foodSafetyReport.updateMany({
        where: { id, version: report.version },
        data: {
          status: nextStatus,
          assignedAdminId: assignedAdminId !== undefined ? assignedAdminId || null : report.assignedAdminId || adminId,
          resolution: resolvedCustomerMsg || null,
          customerMessage: resolvedCustomerMsg || null,
          partnerNotice: resolvedPartnerNotice || null,
          adminNotes: resolvedInternalNotes || null,
          internalNotes: resolvedInternalNotes || null,
          temporaryMeasure: temporaryMeasure || report.temporaryMeasure || 'NONE',
          resolvedBy: nextStatus === 'RESOLVED' || nextStatus === 'REJECTED' ? adminId : report.resolvedBy,
          resolvedAt: nextStatus === 'RESOLVED' || nextStatus === 'REJECTED' ? new Date() : report.resolvedAt,
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw new ApiError(HttpStatus.CONFLICT, 'Báo cáo sự cố vừa thay đổi đồng thời. Vui lòng tải lại.');
      }

      if (shouldHideListing && report.listingId) {
        await tx.listing.update({
          where: { id: report.listingId },
          data: {
            status: 'UNAVAILABLE',
            safetySuspended: true,
            boostedUntil: null,
            version: { increment: 1 }
          }
        });
      } else if (shouldReleaseSuspension && report.listingId) {
        if (otherActiveReportsCount === 0) {
          const listing = await tx.listing.findUnique({
            where: { id: report.listingId },
            include: { partner: true }
          });
          const now = new Date();
          const canSellAgain =
            listing &&
            !listing.hiddenByAdmin &&
            listing.quantity > 0 &&
            new Date(listing.expiryAt) > now &&
            listing.partner?.isOpen &&
            !blocksAllSales(listing.partner);
          await tx.listing.update({
            where: { id: report.listingId },
            data: {
              safetySuspended: false,
              ...(canSellAgain ? { status: 'AVAILABLE' } : {}),
              version: { increment: 1 }
            }
          });
        } else {
          releaseBlockedByOtherReports = otherActiveReportsCount;
        }
      }

      await tx.auditLog.create({
        data: {
          actorId: adminId,
          action: 'SAFETY_REPORT_UPDATED',
          targetType: 'SAFETY_REPORT',
          targetId: id,
          beforeData: { status: report.status, version: report.version },
          afterData: {
            status: nextStatus,
            temporaryMeasure: temporaryMeasure || report.temporaryMeasure,
            actionOnListing: actionOnListing || 'KEEP',
            refundVerified
          },
          reason: resolvedCustomerMsg || resolvedInternalNotes || 'Cập nhật thẩm định sự cố ATTP'
        }
      }).catch(() => {});

      return tx.foodSafetyReport.findUnique({ where: { id } });
    });

    // Gửi thông báo độc lập sau khi đã chốt kết luận vào DB
    const statusLabel =
      nextStatus === 'RESOLVED'
        ? 'Đã xử lý & giải quyết xong'
        : nextStatus === 'REJECTED'
        ? 'Đã bác bỏ khiếu nại'
        : 'Đang trong tiến trình thẩm định';

    let notificationStatus = 'SENT';
    let notificationError = null;

    try {
      if (process.env.FORCE_NOTIFICATION_FAILURE === 'true') {
        throw new Error('Kênh gửi thông báo tạm thời gián đoạn');
      }

      const notif = await prisma.notification.create({
        data: {
          userId: report.customerId,
          type: 'FOOD_SAFETY_UPDATE',
          title: '🛡️ Kết quả xử lý sự cố An Toàn Thực Phẩm',
          message: `Báo cáo sự cố #${report.reportNumber} đã cập nhật: [${statusLabel}]. ${resolvedCustomerMsg || 'Đã ghi nhận theo quy định FoodSaver.'}`,
          payload: {
            reportId: report.id,
            reportNumber: report.reportNumber,
            orderId: report.orderId,
            status: nextStatus,
            actionUrl: `/orders/${report.orderId}`
          }
        }
      });
      emitToUser(report.customerId, 'NEW_NOTIFICATION', notif);

      if (resolvedPartnerNotice && report.listing?.partner?.userId) {
        const partnerNotif = await prisma.notification.create({
          data: {
            userId: report.listing.partner.userId,
            type: 'FOOD_SAFETY_UPDATE',
            title: `Thông báo kiểm tra ATTP cho món "${report.listing.title}"`,
            message: `Mã sự cố #${report.reportNumber} [${statusLabel}]: ${resolvedPartnerNotice}`,
            payload: {
              reportId: report.id,
              listingId: report.listingId,
              actionUrl: '/partner/listings'
            }
          }
        });
        emitToUser(report.listing.partner.userId, 'NEW_NOTIFICATION', partnerNotif);
      }
    } catch (err) {
      notificationStatus = 'FAILED';
      notificationError = err?.message || 'Gửi thông báo thất bại';
    }

    const finalRecord = await prisma.foodSafetyReport.update({
      where: { id },
      data: {
        notificationStatus,
        notificationError,
        notifiedAt: notificationStatus === 'SENT' ? new Date() : updated.notifiedAt
      }
    });

    return {
      ...finalRecord,
      refundVerified,
      releaseBlockedByOtherReports
    };
  }
};
