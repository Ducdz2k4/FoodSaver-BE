import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { TrustService } from '../trust/trust.service.js';
import { blocksAllSales, blocksCashOrders, openPartnerSalesWhere } from '../../shared/utils/partnerSales.js';
import { emitToUser, emitToPartner } from '../../config/socket.js';

export const InventoryService = {
  /**
   * Giữ hàng nguyên tử (Atomic Inventory Reservation)
   * Ngăn chặn race condition khi nhiều người cùng giữ món cuối
   */
  async reserveStock(tx, { listingId, quantity, orderId, isCashPayment = false, reservationMinutes = 30 }) {
    const qty = Number(quantity);
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      throw ApiError.badRequest('Số lượng đặt giữ phải lớn hơn 0');
    }

    // 1. Kiểm tra tồn kho và điều kiện mở bán của listing & partner
    const listing = await tx.listing.findUnique({
      where: { id: listingId },
      include: {
        branch: {
          select: { id: true, branchName: true, isOpen: true, isActive: true }
        },
        partner: {
          select: {
            id: true,
            verificationStatus: true,
            isOpen: true,
            isSuspended: true,
            suspendedScope: true,
            receivable: { select: { debtBalance: true, debtLimit: true } }
          }
        }
      }
    });

    if (!listing) {
      throw ApiError.notFound('Không tìm thấy sản phẩm');
    }

    if (listing.hiddenByAdmin || listing.safetySuspended) {
      throw ApiError.badRequest('Món ăn này hiện đang bị gỡ hoặc tạm đình chỉ an toàn thực phẩm, không thể đặt giữ mới');
    }

    if (!listing.partner || listing.partner.verificationStatus !== 'VERIFIED' || listing.partner.isOpen === false || blocksAllSales(listing.partner)) {
      throw ApiError.badRequest('Cửa hàng hiện đang tạm ngừng nhận đơn mới');
    }

    if (listing.branch && (listing.branch.isOpen === false || listing.branch.isActive === false)) {
      throw ApiError.badRequest(`Chi nhánh "${listing.branch.branchName}" hiện đang tạm ngừng nhận đơn mới`);
    }

    if (isCashPayment && blocksCashOrders(listing.partner)) {
      throw ApiError.badRequest('Quán đang tạm ngừng nhận COD. Vui lòng chọn thanh toán trực tuyến.');
    }

    if (listing.status !== 'AVAILABLE' && listing.status !== 'EXPIRING_SOON') {
      throw ApiError.badRequest('Sản phẩm hiện không khả dụng để giữ');
    }

    if (new Date(listing.expiryAt) <= new Date()) {
      throw ApiError.badRequest('Sản phẩm đã hết hạn sử dụng / hết giờ giải cứu');
    }

    if (listing.quantity < qty) {
      throw ApiError.badRequest(
        `Số lượng còn lại không đủ! Quán chỉ còn ${listing.quantity} ${listing.unit}.`
      );
    }

    // 2. Trừ tồn kho listing nguyên tử
    const remainingQty = listing.quantity - qty;
    const stockUpdate = await tx.listing.updateMany({
      where: {
        id: listingId,
        quantity: listing.quantity,
        status: listing.status,
        hiddenByAdmin: false,
        safetySuspended: false,
        expiryAt: { gt: new Date() },
        partner: openPartnerSalesWhere({ cash: isCashPayment })
      },
      data: {
        quantity: remainingQty,
        status: remainingQty === 0 ? 'SOLD_OUT' : listing.status
      }
    });

    if (stockUpdate.count !== 1) {
      throw ApiError.conflict('Tồn kho đã thay đổi. Vui lòng thử đặt hàng lại.');
    }

    // 3. Tạo bản ghi InventoryReservation với thời gian hết hạn
    const expiresAt = new Date(Date.now() + reservationMinutes * 60 * 1000);

    const reservation = await tx.inventoryReservation.create({
      data: {
        orderId,
        listingId,
        quantity: qty,
        expiresAt,
        status: 'RESERVED',
        note: `Giữ hàng trong ${reservationMinutes} phút`
      }
    });

    await tx.listingInventoryAdjustment.create({
      data: {
        listingId,
        type: 'RESERVE',
        beforeQty: listing.quantity,
        deltaQty: -qty,
        afterQty: remainingQty,
        note: `Giữ tồn cho đơn ${orderId || 'pending'}`
      }
    });

    return reservation;
  },

  /**
   * Trả lại tồn kho (Release Reservation)
   * Nếu sản phẩm đã hết date hoặc quá giờ nhận trong lúc giữ, KHÔNG đưa về AVAILABLE mà mark EXPIRED!
   */
  async releaseReservation(tx, reservationId, note = 'Giải phóng giữ món') {
    const res = await tx.inventoryReservation.findUnique({
      where: { id: reservationId },
      include: { listing: true }
    });

    if (!res || res.status !== 'RESERVED') {
      return null;
    }

    // Cập nhật reservation status sang RELEASED
    const released = await tx.inventoryReservation.updateMany({
      where: { id: reservationId, status: 'RESERVED' },
      data: {
        status: 'RELEASED',
        releasedAt: new Date(),
        note
      }
    });

    if (released.count !== 1) return null;

    // Kiểm tra date và hạn nhận của sản phẩm (Spec 6.1)
    const now = new Date();
    const isPastCutoff =
      new Date(res.listing.expiryAt) <= now ||
      (res.listing.pickupEndTime && new Date(res.listing.pickupEndTime) <= now);

    if (isPastCutoff) {
      // Hàng đã hết date hoặc quá giờ đóng nhận -> thuộc tồn cuối ca, không quay lại feed
      await tx.listing.update({
        where: { id: res.listingId },
        data: {
          status: 'EXPIRED',
          boostedUntil: null
        }
      });
      await tx.listingInventoryAdjustment.create({
        data: {
          listingId: res.listingId,
          type: 'REVOKE',
          beforeQty: res.listing.quantity,
          deltaQty: 0,
          afterQty: res.listing.quantity,
          note: `${note} (quá hạn nhận -> không quay lại feed)`
        }
      });
    } else {
      // Hàng còn date và còn giờ nhận -> hoàn lại số lượng khả dụng
      const restoredQty = Number(res.listing.quantity) + Number(res.quantity);
      await tx.listing.update({
        where: { id: res.listingId },
        data: {
          quantity: { increment: res.quantity },
          status: 'AVAILABLE'
        }
      });
      await tx.listingInventoryAdjustment.create({
        data: {
          listingId: res.listingId,
          type: 'RELEASE',
          beforeQty: res.listing.quantity,
          deltaQty: res.quantity,
          afterQty: restoredQty,
          note
        }
      });
    }

    return res;
  },

  /**
   * Background Worker Job: Quét các đơn đặt giữ món đã quá hạn (Sweep Expired Reservations)
   * Tự động giải phóng tồn kho + Ghi nhận Customer No-Show
   */
  async sweepExpiredReservations() {
    const now = new Date();
    const expiredReservations = await prisma.inventoryReservation.findMany({
      where: {
        status: 'RESERVED',
        expiresAt: { lte: now }
      },
      include: {
        listing: { include: { partner: true } },
        order: { include: { customer: true } }
      }
    });

    if (expiredReservations.length === 0) return { sweptCount: 0 };

    let sweptCount = 0;

    for (const res of expiredReservations) {
      try {
        const swept = await prisma.$transaction(async (tx) => {
          if (res.order && !['PENDING', 'AWAITING_PAYMENT'].includes(res.order.status)) return false;
          if (res.order) {
            const expiredOrder = await tx.order.updateMany({
              where: { id: res.order.id, status: res.order.status, paymentStatus: res.order.paymentStatus },
              data: { status: 'EXPIRED' }
            });
            if (expiredOrder.count !== 1) return false;
          }
          // 1. Đổi trạng thái reservation sang EXPIRED
          const expired = await tx.inventoryReservation.updateMany({
            where: { id: res.id, status: 'RESERVED', expiresAt: { lte: now } },
            data: {
              status: 'EXPIRED',
              releasedAt: now,
              note: 'Hết hạn giữ món (Customer No-Show)'
            }
          });
          if (expired.count !== 1) throw ApiError.conflict('Reservation đã thay đổi trong khi quét hết hạn');

          // 2. Hoàn lại tồn kho nếu listing chưa hết date
          const isListingExpired = new Date(res.listing.expiryAt) <= now;
          if (!isListingExpired) {
            await tx.listing.update({
              where: { id: res.listingId },
              data: {
                quantity: { increment: res.quantity },
                status: 'AVAILABLE'
              }
            });
          } else {
            await tx.listing.update({
              where: { id: res.listingId },
              data: { status: 'EXPIRED' }
            });
          }

          // 3. Nếu có order liên kết và đang ở trạng thái PENDING / AWAITING_PAYMENT
          if (res.order && (res.order.status === 'PENDING' || res.order.status === 'AWAITING_PAYMENT')) {
            await tx.order.update({
              where: { id: res.order.id },
              data: {
                status: 'EXPIRED',
                reservationStatus: 'EXPIRED',
                cancellationReason: 'Khách hàng không tới nhận món đúng thời hạn hẹn (No-Show)'
              }
            });

            await tx.orderStatusHistory.create({
              data: {
                orderId: res.order.id,
                oldStatus: res.order.status,
                newStatus: 'EXPIRED',
                changedBy: 'SYSTEM_SWEEPER',
                note: 'Tự động hủy đơn do quá hạn giữ món (No-Show)'
              }
            });

            // 4. Phạt điểm tín nhiệm khách hàng (Trust Penalty)
            await TrustService.recordEvent(res.order.customerId, 'CUSTOMER_NO_SHOW', {
              orderId: res.order.id,
              note: `Không đến lấy món #${res.order.orderNumber} trước ${res.expiresAt.toLocaleTimeString('vi-VN')}`
            }, tx);

            // Gửi thông báo cho đối tác
            await tx.notification.create({
              data: {
                userId: res.listing.partner.userId,
                type: 'ORDER_STATUS_UPDATED',
                title: `Quá hạn giữ món #${res.order.orderNumber}`,
                message: `Khách hàng không đến nhận phần ăn "${res.listing.title}". Hệ thống đã tự động trả lại ${res.quantity} phần vào kho để bạn tiếp tục bán.`
              }
            });

            // Thông báo cho khách hàng
            await tx.notification.create({
              data: {
                userId: res.order.customerId,
                type: 'ORDER_STATUS_UPDATED',
                title: `Đơn giữ món #${res.order.orderNumber} đã hết hạn`,
                message: `Bạn đã không đến lấy phần ăn trong thời gian giữ món cam kết. Điểm uy tín của bạn bị trừ 15 điểm.`
              }
            });
          }
          return true;
        });

        if (swept) sweptCount++;
      } catch (err) {
        console.error(`[Inventory Sweeper Error for Res ${res.id}]:`, err.message);
      }
    }

    return { sweptCount };
  }
};
