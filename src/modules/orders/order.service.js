import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { emitToUser, emitToPartner } from '../../config/socket.js';
import { TelegramService } from '../telegram/telegram.service.js';
import { OrderStateMachine } from './orderStateMachine.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { FINANCE_TX_OPTIONS } from '../ledger/partnerWalletPolicy.js';
import { TrustService } from '../trust/trust.service.js';
import { DiscoveryService } from '../discovery/discovery.service.js';
import { AdminStatsService } from '../admin/admin.service.js';
import { randomInt, randomUUID } from 'node:crypto';

function isPeakShippingHour(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    hourCycle: 'h23'
  }).format(date));
  return (hour >= 11 && hour <= 13) || (hour >= 17 && hour <= 19);
}

export function calculateEstimatedShippingFee(distanceKm, date = new Date()) {
  const distance = Math.min(20, Math.max(0.5, Number(distanceKm) || 1));
  let fee = 15000;
  if (distance > 2) {
    fee += Math.ceil(distance - 2) * 5000;
  }
  if (isPeakShippingHour(date)) {
    fee += 5000;
  }
  return Math.min(60000, fee);
}

const ACTIVE_COUPONS = {
  FOODSAVER10: { type: 'PERCENT', value: 10, maxDiscount: 20000, description: 'Giảm 10% tối đa 20.000đ cho đơn hàng' },
  FREESHIP: { type: 'SHIPPING', value: 15000, maxDiscount: 15000, description: 'Giảm 15.000đ phí giao hàng' },
  SAVEGREEN: { type: 'FIXED', value: 10000, maxDiscount: 10000, description: 'Giảm ngay 10.000đ chung tay bảo vệ môi trường' },
  WELCOME: { type: 'PERCENT', value: 20, maxDiscount: 30000, description: 'Giảm 20% tối đa 30.000đ cho thành viên mới' }
};

export function verifyCoupon(code, subtotal) {
  const upperCode = (code || '').trim().toUpperCase();
  const coupon = Object.hasOwn(ACTIVE_COUPONS, upperCode) ? ACTIVE_COUPONS[upperCode] : null;
  if (!coupon) {
    throw ApiError.badRequest(`Mã giảm giá "${code}" không tồn tại hoặc đã hết hạn.`);
  }

  let discountAmount = 0;
  if (coupon.type === 'PERCENT') {
    discountAmount = Math.min(coupon.maxDiscount, Math.round((Number(subtotal) * coupon.value) / 100));
  } else if (coupon.type === 'SHIPPING') {
    discountAmount = coupon.value;
  } else if (coupon.type === 'FIXED') {
    discountAmount = Math.min(Number(subtotal), coupon.value);
  }

  return {
    code: upperCode,
    discountAmount,
    description: coupon.description
  };
}

async function claimOrderTransition(tx, order, status) {
  const claimed = await tx.order.updateMany({
    where: { id: order.id, status: order.status, paymentStatus: order.paymentStatus },
    data: { status }
  });
  if (claimed.count !== 1) {
    throw ApiError.conflict('Đơn hàng đã thay đổi. Vui lòng tải lại và thử lại');
  }
}

export const OrderService = {
  verifyCoupon(code, subtotal) {
    return verifyCoupon(code, subtotal);
  },
  estimateShipping(distanceKm) {
    const defaultFee = calculateEstimatedShippingFee(distanceKm);
    return {
      distanceKm: Number(distanceKm),
      defaultFee,
      maxFee: 60000,
      isPeakHour: isPeakShippingHour()
    };
  },

  /**
   * Tạo đơn hàng với Reserve Inventory nguyên tử, tính Service Fee từ FeeRule, tạo mã OTP lấy hàng
   */
  async createOrder(userId, data) {
    const {
      listingId,
      quantity,
      fulfillmentType = 'PICKUP',
      paymentMethod = 'COD',
      deliveryAddress,
      deliveryDistance,
      shippingFee = 0,
      negotiatedShippingFee,
      discountCode,
      pickupTimeWindow,
      customerNotes,
      customerPhone,
      sourceRequestId,
      sourceSessionKey,
      sourceSurface
    } = data;

    // 0. Kiểm tra trạng thái tài khoản & chế độ bảo trì
    const buyer = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true }
    });
    if (!buyer || buyer.status !== 'ACTIVE') {
      throw ApiError.forbidden('Tài khoản của bạn hiện đang bị tạm khóa hoặc chưa kích hoạt, không thể tạo đơn mới.');
    }

    const activePolicy = await AdminStatsService.getEffectivePolicy();
    if (activePolicy.maintenanceMode) {
      throw ApiError.serviceUnavailable(
        'Hệ thống đang tạm bảo trì nâng cấp, tạm ngừng tiếp nhận đơn mới. Các đơn hàng đã có vẫn được xử lý bình thường.'
      );
    }

    // 1. Kiểm tra Trust Level của khách
    const eligibility = await TrustService.checkReservationEligibility(userId);
    const normalizedPayment = paymentMethod.toUpperCase();
    const isCashPayment = normalizedPayment === 'COD' || normalizedPayment === 'CASH';

    if (isCashPayment && !eligibility.allowCashOnPickup) {
      throw ApiError.badRequest(
        'Tài khoản của bạn có điểm uy tín thấp do từng quá hạn giữ món (No-Show). Vui lòng chọn thanh toán trực tuyến (ONLINE)!'
      );
    }

    const orderNumber = `FS${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
    const pickupOtp = randomInt(100000, 1000000).toString();
    const pickupQrCode = `FS_HANDOVER_${orderNumber}_${pickupOtp}`;

    // 2. ACID Transaction
    const newOrder = await prisma.$transaction(async (tx) => {
      // a. Lấy fee rule đang hiệu lực tại thời điểm tạo đơn
      const feeRule = await AdminStatsService.getEffectiveFeeRule(tx, new Date());
      const feePercent = feeRule ? Number(feeRule.percentage) : 10;

      // b. Reserve hàng nguyên tử (chống race condition)
      const reservation = await InventoryService.reserveStock(tx, {
        listingId,
        quantity,
        orderId: null,
        isCashPayment,
        reservationMinutes: eligibility.reservationMinutes || 30
      });

      // c. Lấy thông tin listing
      const listing = await tx.listing.findUnique({
        where: { id: listingId },
        include: { partner: true }
      });

      // d. Tính toán tài chính
      const merchandiseTotal = Number(listing.discountPrice) * Number(quantity);
      const serviceFee = Math.round((merchandiseTotal * feePercent) / 100);

      let finalShippingFee = 0;
      const isDelivery = fulfillmentType === 'DELIVERY' || fulfillmentType === 'PARTNER_DELIVERY';
      if (isDelivery) {
        finalShippingFee = Math.min(60000, Math.max(0, Number(shippingFee)));
      }

      let discountAmount = 0;
      if (discountCode) {
        const verified = verifyCoupon(discountCode, merchandiseTotal);
        discountAmount = verified.code === 'FREESHIP'
          ? Math.min(finalShippingFee, verified.discountAmount)
          : verified.discountAmount;
      }

      const totalPrice = Math.max(0, merchandiseTotal + finalShippingFee - discountAmount);

      // e. Tạo Order
      const order = await tx.order.create({
        data: {
          orderNumber,
          listingId,
          customerId: userId,
          quantity: Number(quantity),
          unitPrice: listing.discountPrice,
          originalPriceSnapshot: listing.originalPrice,
          merchandiseTotal,
          serviceFee,
          serviceFeePercentage: feePercent,
          totalPrice,
          status: 'PENDING',
          paymentStatus: 'PENDING',
          reservationStatus: 'RESERVED',
          fulfillmentType: isDelivery ? 'DELIVERY' : 'PICKUP',
          paymentMethod: isCashPayment ? 'COD' : 'SYSTEM_QR',
          deliveryAddress: deliveryAddress || null,
          deliveryDistance: deliveryDistance !== undefined ? Number(deliveryDistance) : null,
          shippingFee: finalShippingFee,
          negotiatedShippingFee: negotiatedShippingFee !== undefined ? Number(negotiatedShippingFee) : null,
          discountCode: discountCode ? discountCode.trim().toUpperCase() : null,
          discountAmount,
          pickupTimeWindow,
          pickupStartAt: data.pickupStartAt ? new Date(data.pickupStartAt) : listing.pickupStartTime,
          pickupEndAt: data.pickupEndAt ? new Date(data.pickupEndAt) : listing.pickupEndTime,
          pickupOtp,
          pickupQrCode,
          customerNotes: customerNotes || null,
          customerPhone: customerPhone || null,
          sourceRequestId: sourceRequestId || null,
          sourceSessionKey: sourceSessionKey || null,
          sourceSurface: sourceSurface || null
        },
        include: {
          listing: { include: { partner: true } },
          customer: { select: { id: true, fullName: true, phone: true } }
        }
      });

      // e2. Ghi nhận quy nguồn đơn hàng (1 đơn -> tối đa 1 nguồn gợi ý trong 24h, hoặc DIRECT)
      await DiscoveryService.attributeOrder(tx, {
        orderId: order.id,
        userId,
        listingId,
        sessionKey: sourceSessionKey || null,
        sourceRequestId: sourceRequestId || null,
        sourceSurface: sourceSurface || null
      });

      // f. Gán orderId vào reservation
      await tx.inventoryReservation.update({
        where: { id: reservation.id },
        data: { orderId: order.id }
      });

      // g. Tạo bản ghi Payment
      await tx.payment.create({
        data: {
          orderId: order.id,
          amount: totalPrice,
          method: isCashPayment ? 'CASH' : 'ONLINE',
          status: 'PENDING',
          idempotencyKey: `pay_${order.id}_${Date.now()}`
        }
      });

      // h. Lưu lịch sử trạng thái
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          newStatus: 'PENDING',
          changedBy: userId,
          note: `Khách tạo đơn (${isDelivery ? 'Quán tự giao' : 'Tới quán lấy'} - ${isCashPayment ? 'Tiền mặt' : 'Online'}). Mã OTP lấy hàng: ${pickupOtp}`
        }
      });

      // i. Tạo thông báo cho đối tác
      await tx.notification.create({
        data: {
          userId: listing.partner.userId,
          type: 'ORDER_STATUS_UPDATED',
          title: `Đơn giữ món mới #${orderNumber}!`,
          message: `Khách hàng vừa đặt ${quantity} phần "${listing.title}". Hình thức: ${
            isDelivery ? 'Quán tự giao hàng' : 'Khách tới quán lấy'
          }. Đã giữ hàng trong ${eligibility.reservationMinutes || 30} phút.`
        }
      });

      return order;
    });

    // Realtime Socket
    emitToPartner(newOrder.listing.partnerId, 'NEW_ORDER', {
      orderId: newOrder.id,
      orderNumber: newOrder.orderNumber,
      quantity: newOrder.quantity,
      listingTitle: newOrder.listing.title,
      customerName: newOrder.customer?.fullName || 'Khách hàng',
      fulfillmentType: newOrder.fulfillmentType,
      paymentMethod: newOrder.paymentMethod,
      shippingFee: Number(newOrder.shippingFee),
      totalPrice: Number(newOrder.totalPrice),
      pickupTimeWindow: newOrder.pickupTimeWindow,
      pickupOtp: newOrder.pickupOtp
    });

    if (newOrder.status === 'PENDING') {
      void TelegramService.notifyPartnerNewOrder(newOrder.listing.partnerId, newOrder);
    }

    return formatOrderResponse(newOrder);
  },

  /**
   * Đối tác: Xác nhận bàn giao món ăn (Handover Confirmation)
   * Với STORE_PICKUP: Bắt buộc đối tác nhập đúng mã 6 số OTP của khách (hoặc scan QR)
   * Với CASH: Ghi nhận nợ phí dịch vụ vào Ledger (partner_receivable)
   */
  async confirmHandover(userId, orderId, { otp, note } = {}) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        customer: true,
        payments: true
      }
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng');
    }

    if (order.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền quản lý đơn hàng này');
    }

    // 1. Kiểm tra hình thức và mã OTP
    const isPickup = order.fulfillmentType === 'PICKUP' || order.fulfillmentType === 'STORE_PICKUP';
    if (isPickup) {
      if (!otp || String(otp).trim() !== String(order.pickupOtp)) {
        throw ApiError.badRequest(
          'Mã xác nhận lấy hàng (OTP) không chính xác! Vui lòng nhờ khách đọc đúng 6 số trên màn hình đơn hàng.'
        );
      }
    }

    // 2. Validate state machine
    OrderStateMachine.validateTransition(order.status, 'HANDED_OVER');
    if (order.status === 'HANDED_OVER') return formatOrderResponse(order);
    if (!['COD', 'CASH'].includes(order.paymentMethod) && order.paymentStatus !== 'PAID') {
      throw ApiError.badRequest('Đơn hàng trực tuyến chưa được thanh toán');
    }

    const updated = await prisma.$transaction(async (tx) => {
      await claimOrderTransition(tx, order, 'HANDED_OVER');
      const now = new Date();
      const isCash = order.paymentMethod === 'COD' || order.paymentMethod === 'CASH';

      // a. Cập nhật Order
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status: 'HANDED_OVER',
          handedOverAt: now,
          partnerConfirmedAt: now,
          paymentStatus: isCash ? 'PAID' : order.paymentStatus
        },
        include: {
          listing: { include: { partner: true } },
          customer: true
        }
      });

      // b. Nếu là Tiền mặt (CASH), cập nhật Payment sang PAID & ghi sổ nợ phí dịch vụ
      if (isCash) {
        await tx.payment.updateMany({
          where: { orderId: order.id, status: 'PENDING' },
          data: { status: 'PAID', paidAt: now }
        });

        // Ghi sổ kế toán kép: Dr partner_receivable / Cr platform_revenue
        await LedgerService.recordCashReceivableBooking({
          orderId: order.id,
          partnerId: order.listing.partnerId,
          merchandiseTotal: order.merchandiseTotal,
          serviceFee: order.serviceFee,
          idempotencyKey: `cash_rec_${order.id}`
        }, tx);
      }

      // c. Cập nhật reservation status sang CONFIRMED
      await tx.inventoryReservation.updateMany({
        where: { orderId: order.id },
        data: { status: 'CONFIRMED' }
      });

      // d. Lưu lịch sử
      await tx.orderStatusHistory.create({
        data: {
          orderId,
          oldStatus: order.status,
          newStatus: 'HANDED_OVER',
          changedBy: userId,
          note: note || (isPickup ? 'Quán xác thực OTP và bàn giao món thành công' : 'Quán bắt đầu giao hàng tới khách')
        }
      });

      // e. Thông báo cho khách hàng
      await tx.notification.create({
        data: {
          userId: order.customerId,
          type: 'ORDER_STATUS_UPDATED',
          title: `Đơn hàng #${order.orderNumber} đã được bàn giao!`,
          message: `Quán đã xác nhận bàn giao món cho bạn. Vui lòng kiểm tra và bấm "Đã nhận đủ món" để hoàn tất đơn nhé.`
        }
      });

      return updatedOrder;
    }, FINANCE_TX_OPTIONS);

    emitToUser(order.customerId, 'ORDER_HANDED_OVER', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: 'HANDED_OVER'
    });

    return formatOrderResponse(updated);
  },

  /**
   * Khách hàng: Xác nhận đã nhận đủ hàng (Two-Party Confirmation)
   * Hoàn tất đơn hàng và kích hoạt đối soát doanh thu (Settlement)
   */
  async customerConfirmReceipt(userId, orderId, { note } = {}) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        customer: true,
        payments: true
      }
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng');
    }

    if (order.customerId !== userId) {
      throw ApiError.forbidden('Bạn không phải chủ đơn hàng này');
    }

    if (order.status === 'COMPLETED') {
      return formatOrderResponse(order);
    }
    if (order.status !== 'HANDED_OVER' || order.paymentStatus !== 'PAID') {
      throw ApiError.badRequest('Chỉ có thể xác nhận đơn đã bàn giao và thanh toán');
    }

    const updated = await prisma.$transaction(async (tx) => {
      await claimOrderTransition(tx, order, 'COMPLETED');
      const now = new Date();

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status: 'COMPLETED',
          customerConfirmedAt: now,
          completedAt: now
        },
        include: {
          listing: { include: { partner: true } },
          customer: true
        }
      });

      // Nếu là ONLINE, kích hoạt Settlement từ Escrow sang Partner Pending & Platform Revenue
      const isOnline = order.paymentMethod === 'SYSTEM_QR' || order.paymentMethod === 'ONLINE';
      if (isOnline) {
        await LedgerService.recordOrderSettlement({
          orderId: order.id,
          partnerId: order.listing.partnerId,
          merchandiseTotal: order.merchandiseTotal,
          serviceFee: order.serviceFee,
          shippingFee: order.shippingFee,
          discountAmount: order.discountAmount,
          idempotencyKey: `settle_complete_${order.id}`
        }, tx);
      }

      // Thưởng điểm tín nhiệm cho khách
      await TrustService.recordEvent(userId, 'ORDER_COMPLETED', {
        orderId: order.id,
        note: `Hoàn tất đơn hàng #${order.orderNumber}`
      }, tx);

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          oldStatus: order.status,
          newStatus: 'COMPLETED',
          changedBy: userId,
          note: note || 'Khách hàng xác nhận đã nhận đủ món ăn hài lòng'
        }
      });

      // Thông báo cho Quán
      await tx.notification.create({
        data: {
          userId: order.listing.partner.userId,
          type: 'ORDER_STATUS_UPDATED',
          title: `Đơn hàng #${order.orderNumber} hoàn tất thành công!`,
          message: `Khách hàng đã xác nhận nhận món. Tiền đã được ghi nhận vào doanh thu của quán.`
        }
      });

      return updatedOrder;
    }, FINANCE_TX_OPTIONS);

    emitToPartner(order.listing.partnerId, 'ORDER_COMPLETED', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: 'COMPLETED'
    });

    return formatOrderResponse(updated);
  },

  /**
   * Hủy đơn hàng (Cancel Order)
   * Tự động giải phóng Reservation và hoàn tiền Escrow nếu đã thanh toán Online
   */
  async cancelOrder(userId, orderId, reason, targetStatus = 'CANCELLED') {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        reservations: true
      }
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng');
    }

    if (order.customerId !== userId && order.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền thao tác trên đơn hàng này');
    }

    if (order.status === 'COMPLETED' || order.status === 'HANDED_OVER') {
      throw ApiError.badRequest('Đơn hàng đã bàn giao hoặc hoàn tất, không thể tự ý hủy.');
    }

    if (order.status === targetStatus) return formatOrderResponse(order);
    OrderStateMachine.validateTransition(order.status, targetStatus);

    const updated = await prisma.$transaction(async (tx) => {
      await claimOrderTransition(tx, order, targetStatus);
      // 1. Giải phóng tồn kho reservation
      for (const res of order.reservations) {
        if (res.status === 'RESERVED') {
          await InventoryService.releaseReservation(tx, res.id, reason || 'Khách hàng/Quán hủy đơn');
        }
      }

      // 2. Nếu đã thanh toán Online -> Hoàn tiền từ Escrow
      if (order.paymentStatus === 'PAID' && (order.paymentMethod === 'SYSTEM_QR' || order.paymentMethod === 'ONLINE')) {
        await LedgerService.recordRefund({
          orderId: order.id,
          amount: order.totalPrice,
          isPreSettlement: true,
          idempotencyKey: `refund_cancel_${order.id}`
        }, tx);

        await tx.payment.updateMany({
          where: { orderId: order.id, status: 'PAID' },
          data: { status: 'REFUNDED', refundedAt: new Date() }
        });
      }

      // 3. Cập nhật Order status
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status: targetStatus,
          paymentStatus: order.paymentStatus === 'PAID' ? 'REFUNDED' : order.paymentStatus,
          reservationStatus: 'RELEASED',
          cancellationReason: reason || 'Hủy đơn hàng'
        },
        include: {
          listing: { include: { partner: true } },
          customer: true
        }
      });

      // 4. Ghi nhận trust event nếu khách chủ động hủy sau khi đã khóa
      if (userId === order.customerId && order.isLocked) {
        await TrustService.recordEvent(userId, 'CANCELLED', {
          orderId: order.id,
          note: 'Hủy đơn hàng sau khi đã xác nhận'
        }, tx);
      }

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          oldStatus: order.status,
          newStatus: targetStatus,
          changedBy: userId,
          note: reason || 'Hủy đơn hàng'
        }
      });

      return updatedOrder;
    });

    emitToPartner(order.listing.partnerId, 'ORDER_STATUS_CHANGED', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: targetStatus
    });

    emitToUser(order.customerId, 'ORDER_STATUS_CHANGED', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: targetStatus
    });

    return formatOrderResponse(updated);
  },

  async bargainShippingFee(userId, orderId, proposedFee) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        customer: true
      }
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng');
    }
    if (order.customerId !== userId) {
      throw ApiError.forbidden('Bạn không phải chủ đơn hàng');
    }
    if (order.isLocked) {
      throw ApiError.badRequest('Đơn hàng đã chốt sau 5s, không thể thương lượng phí ship nữa');
    }

    const cappedFee = Math.min(60000, Math.max(0, Number(proposedFee)));

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: { negotiatedShippingFee: cappedFee },
      include: {
        listing: { include: { partner: true } },
        customer: true
      }
    });

    emitToPartner(order.listing.partnerId, 'RECEIVE_BARGAIN_REQUEST', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      customerName: order.customer?.fullName || 'Khách hàng',
      defaultFee: Number(order.shippingFee),
      proposedFee: cappedFee,
      distanceKm: Number(order.deliveryDistance || 2)
    });

    return formatOrderResponse(updated);
  },

  async respondBargain(userId, orderId, { accepted, finalFee, message }) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        customer: true
      }
    });

    if (!order) throw ApiError.notFound('Không tìm thấy đơn hàng');
    if (order.listing.partner.userId !== userId) throw ApiError.forbidden('Bạn không có quyền quản lý đơn hàng này');

    let updatedShippingFee = Number(order.shippingFee);
    if (accepted) {
      updatedShippingFee = Math.min(60000, Math.max(0, Number(order.negotiatedShippingFee || order.shippingFee)));
    } else if (finalFee !== undefined) {
      updatedShippingFee = Math.min(60000, Math.max(0, Number(finalFee)));
    }

    const itemSubtotal = Number(order.unitPrice) * order.quantity;
    const newTotalPrice = itemSubtotal + updatedShippingFee - Number(order.discountAmount || 0);

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: {
        shippingFee: updatedShippingFee,
        totalPrice: newTotalPrice
      },
      include: {
        listing: { include: { partner: true } },
        customer: true
      }
    });

    emitToUser(order.customerId, 'RECEIVE_BARGAIN_RESPONSE', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      accepted,
      finalFee: updatedShippingFee,
      newTotalPrice,
      message: message || (accepted ? 'Quán đã đồng ý giá chém của bạn!' : 'Quán đưa ra giá chốt khác')
    });

    return formatOrderResponse(updated);
  },

  async lockOrder(userId, orderId) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { listing: { include: { partner: true } } }
    });

    if (!order) throw ApiError.notFound('Không tìm thấy đơn hàng');
    if (order.customerId !== userId && order.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền thao tác trên đơn hàng này');
    }
    if (order.isLocked) return formatOrderResponse(order);

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: { isLocked: true, lockedAt: new Date() },
      include: {
        listing: { include: { partner: true } },
        customer: true
      }
    });

    await prisma.orderStatusHistory.create({
      data: {
        orderId,
        oldStatus: order.status,
        newStatus: order.status,
        changedBy: userId,
        note: 'Đơn hàng đã khóa sau 5s chốt giá'
      }
    });

    emitToPartner(order.listing.partnerId, 'ORDER_LOCKED', { orderId: order.id, orderNumber: order.orderNumber });
    emitToUser(order.customerId, 'ORDER_LOCKED', { orderId: order.id, orderNumber: order.orderNumber });

    return formatOrderResponse(updated);
  },

  async getMyOrders(userId, { page = 1, limit = 20 } = {}) {
    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 20;
    const skip = (pageNum - 1) * limitNum;
    const where = { customerId: userId };

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          listing: { include: { partner: true } },
          customer: { select: { fullName: true, phone: true } }
        }
      }),
      prisma.order.count({ where })
    ]);

    return {
      orders: orders.map(formatOrderResponse),
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum)
    };
  },

  async getOrderById(userId, orderId) {
    const o = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        customer: { select: { fullName: true, phone: true } },
        payments: true,
        reservations: true,
        review: true
      }
    });

    if (!o) throw ApiError.notFound('Không tìm thấy đơn hàng');
    if (o.customerId !== userId && o.listing.partner.userId !== userId) {
      throw ApiError.forbidden('Bạn không có quyền truy cập đơn hàng này');
    }

    return formatOrderResponse(o);
  },

  async getPartnerDashboardStats(userId, { period = 'today' } = {}) {
    const partnerProfile = await prisma.partnerProfile.findUnique({
      where: { userId },
      select: { id: true }
    });
    if (!partnerProfile) throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác');

    const now = new Date();
    // Compute Vietnam (UTC+7) start of day
    const vnOffsetMs = 7 * 60 * 60 * 1000;
    const vnNow = new Date(now.getTime() + vnOffsetMs);
    const vnStartOfDay = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate(), 0, 0, 0) - vnOffsetMs);

    let periodStart = null;
    if (period === 'today') {
      periodStart = vnStartOfDay;
    } else if (period === '7d') {
      periodStart = new Date(vnStartOfDay.getTime() - 6 * 24 * 60 * 60 * 1000);
    } else if (period === '30d') {
      periodStart = new Date(vnStartOfDay.getTime() - 29 * 24 * 60 * 60 * 1000);
    }

    const baseOrderWhere = { listing: { partnerId: partnerProfile.id } };
    const completedWhere = {
      ...baseOrderWhere,
      status: 'COMPLETED',
      ...(periodStart ? { OR: [{ completedAt: { gte: periodStart } }, { completedAt: null, updatedAt: { gte: periodStart } }] } : {})
    };

    const twoHoursLater = new Date(now.getTime() + 2 * 60 * 60 * 1000);

    const [
      pendingOrdersCount,
      preparingOrdersCount,
      readyOrdersCount,
      deliveringOrdersCount,
      closingSoonListingsCount,
      completedAgg
    ] = await Promise.all([
      prisma.order.count({ where: { ...baseOrderWhere, status: { in: ['PENDING', 'PAID'] } } }),
      prisma.order.count({ where: { ...baseOrderWhere, status: { in: ['ACCEPTED', 'PREPARING'] } } }),
      prisma.order.count({ where: { ...baseOrderWhere, status: 'READY' } }),
      prisma.order.count({ where: { ...baseOrderWhere, status: 'HANDED_OVER' } }),
      prisma.listing.count({
        where: {
          partnerId: partnerProfile.id,
          status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
          hiddenByAdmin: false,
          safetySuspended: false,
          quantity: { gt: 0 },
          expiryAt: { gt: now, lte: twoHoursLater }
        }
      }),
      prisma.order.aggregate({
        where: completedWhere,
        _count: { _all: true },
        _sum: {
          quantity: true,
          merchandiseTotal: true,
          serviceFee: true
        }
      })
    ]);

    const gmv = Number(completedAgg._sum.merchandiseTotal || 0);
    const platformFee = Number(completedAgg._sum.serviceFee || 0);
    const netRevenue = Math.max(0, gmv - platformFee);
    const totalSavedPortions = Number(completedAgg._sum.quantity || 0);
    const completedOrdersCount = Number(completedAgg._count._all || 0);

    return {
      period,
      asOf: now.toISOString(),
      current: {
        pendingOrdersCount,
        preparingOrdersCount,
        readyOrdersCount,
        deliveringOrdersCount,
        closingSoonListingsCount
      },
      periodStats: {
        completedOrdersCount,
        totalSavedPortions,
        gmv,
        platformFee,
        netRevenue,
        co2AvoidedKg: Math.round(totalSavedPortions * 2.5)
      }
    };
  },

  async getPartnerRevenueAnalytics(userId, { period = '30d' } = {}) {
    const partnerProfile = await prisma.partnerProfile.findUnique({
      where: { userId },
      select: { id: true, businessName: true }
    });
    if (!partnerProfile) throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác');

    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    const now = new Date();
    const vnOffsetMs = 7 * 60 * 60 * 1000;
    const vnNow = new Date(now.getTime() + vnOffsetMs);
    const vnTodayStart = new Date(Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate(), 0, 0, 0) - vnOffsetMs);
    const periodStart = new Date(vnTodayStart.getTime() - (days - 1) * 24 * 60 * 60 * 1000);

    const completedOrders = await prisma.order.findMany({
      where: {
        listing: { partnerId: partnerProfile.id },
        status: 'COMPLETED',
        OR: [
          { completedAt: { gte: periodStart } },
          { completedAt: null, updatedAt: { gte: periodStart } }
        ]
      },
      select: {
        id: true,
        quantity: true,
        merchandiseTotal: true,
        serviceFee: true,
        paymentMethod: true,
        completedAt: true,
        updatedAt: true,
        listingId: true,
        listing: { select: { title: true } }
      },
      orderBy: { createdAt: 'asc' }
    });

    // Build continuous daily buckets in Vietnam timezone
    const dailyMap = new Map();
    for (let i = 0; i < days; i++) {
      const dayUtc = new Date(periodStart.getTime() + i * 24 * 60 * 60 * 1000 + vnOffsetMs);
      const yyyy = dayUtc.getUTCFullYear();
      const mm = String(dayUtc.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(dayUtc.getUTCDate()).padStart(2, '0');
      const key = `${yyyy}-${mm}-${dd}`;
      dailyMap.set(key, {
        date: key,
        label: `${dd}/${mm}`,
        gmv: 0,
        platformFee: 0,
        netRevenue: 0,
        ordersCount: 0,
        portionsCount: 0
      });
    }

    let totalGmv = 0;
    let totalPlatformFee = 0;
    let totalPortions = 0;
    let onlineGmv = 0;
    let onlineOrders = 0;
    let codGmv = 0;
    let codOrders = 0;
    const byListing = new Map();

    for (const o of completedOrders) {
      const refDate = o.completedAt || o.updatedAt;
      const vnRef = new Date(new Date(refDate).getTime() + vnOffsetMs);
      const key = `${vnRef.getUTCFullYear()}-${String(vnRef.getUTCMonth() + 1).padStart(2, '0')}-${String(vnRef.getUTCDate()).padStart(2, '0')}`;

      const gmv = Number(o.merchandiseTotal || 0);
      const fee = Number(o.serviceFee || 0);
      const net = Math.max(0, gmv - fee);
      const qty = Number(o.quantity || 0);

      totalGmv += gmv;
      totalPlatformFee += fee;
      totalPortions += qty;

      if (['COD', 'CASH'].includes(o.paymentMethod)) {
        codGmv += gmv;
        codOrders += 1;
      } else {
        onlineGmv += gmv;
        onlineOrders += 1;
      }

      const bucket = dailyMap.get(key);
      if (bucket) {
        bucket.gmv += gmv;
        bucket.platformFee += fee;
        bucket.netRevenue += net;
        bucket.ordersCount += 1;
        bucket.portionsCount += qty;
      }

      const prevL = byListing.get(o.listingId) || {
        listingId: o.listingId,
        title: o.listing?.title || 'Món giải cứu',
        ordersCount: 0,
        portionsCount: 0,
        gmv: 0,
        netRevenue: 0
      };
      prevL.ordersCount += 1;
      prevL.portionsCount += qty;
      prevL.gmv += gmv;
      prevL.netRevenue += net;
      byListing.set(o.listingId, prevL);
    }

    const totalNetRevenue = Math.max(0, totalGmv - totalPlatformFee);
    const totalOrders = completedOrders.length;
    const topListings = Array.from(byListing.values())
      .sort((a, b) => b.netRevenue - a.netRevenue)
      .slice(0, 5);

    return {
      period: `${days}d`,
      asOf: now.toISOString(),
      summary: {
        totalGmv,
        totalPlatformFee,
        totalNetRevenue,
        totalOrders,
        totalPortions,
        avgOrderValue: totalOrders > 0 ? Math.round(totalGmv / totalOrders) : 0
      },
      paymentBreakdown: {
        onlineGmv,
        onlineOrders,
        codGmv,
        codOrders
      },
      dailySeries: Array.from(dailyMap.values()),
      topListings
    };
  },

  async getPartnerOrders(userId, { status, search, fulfillmentType, page = 1, limit = 20 } = {}) {
    const partnerProfile = await prisma.partnerProfile.findUnique({
      where: { userId }
    });
    if (!partnerProfile) throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác');

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;
    const where = { listing: { partnerId: partnerProfile.id } };

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (fulfillmentType && fulfillmentType !== 'ALL') {
      where.fulfillmentType = fulfillmentType;
    }

    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { orderNumber: { contains: q } },
        { customer: { fullName: { contains: q } } },
        { customer: { phone: { contains: q } } },
        { listing: { title: { contains: q } } }
      ];
    }

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          listing: true,
          customer: { select: { fullName: true, phone: true } }
        }
      }),
      prisma.order.count({ where })
    ]);

    return {
      orders: orders.map((o) => ({
        ...formatOrderResponse(o),
        partnerName: partnerProfile.businessName
      })),
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum)
    };
  },


  async proposeAdjustment(partnerUserId, orderId, { newQuantity, reason }) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { listing: { include: { partner: true } }, customer: true }
    });

    if (!order) throw ApiError.notFound("Không tìm thấy đơn hàng");
    if (order.listing.partner.userId !== partnerUserId) {
      throw ApiError.forbidden("Bạn không có quyền quản lý đơn hàng này");
    }

    const unmodifiable = ["COMPLETED", "CANCELLED", "REJECTED", "EXPIRED"];
    if (unmodifiable.includes(order.status)) {
      throw ApiError.badRequest(`Không thể điều chỉnh đơn hàng ở trạng thái "${order.status}"!`);
    }

    const newQty = parseInt(newQuantity, 10);
    if (isNaN(newQty) || newQty <= 0) {
      throw ApiError.badRequest("Số lượng mới phải lớn hơn 0");
    }

    const unitPrice = Number(order.unitPrice);
    const newMerchandiseTotal = unitPrice * newQty;
    const feePercent = Number(order.serviceFeePercentage || 10);
    const newServiceFee = Math.round((newMerchandiseTotal * feePercent) / 100);
    const newTotalPrice = Math.max(0, newMerchandiseTotal + Number(order.shippingFee || 0) - Number(order.discountAmount || 0));

    emitToUser(order.customerId, "ORDER_ADJUSTMENT_PROPOSED", {
      orderId: order.id,
      orderNumber: order.orderNumber,
      oldQuantity: order.quantity,
      newQuantity: newQty,
      newTotalPrice,
      reason: reason || "Điều chỉnh tại quầy"
    });

    return {
      orderId: order.id,
      oldQuantity: order.quantity,
      newQuantity: newQty,
      newTotalPrice,
      reason
    };
  },

  async respondAdjustment(customerUserId, orderId, { accepted, newQuantity, reason }) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { listing: { include: { partner: true } }, customer: true }
    });

    if (!order) throw ApiError.notFound("Không tìm thấy đơn hàng");
    if (order.customerId !== customerUserId) {
      throw ApiError.forbidden("Bạn không phải chủ đơn hàng");
    }

    if (!accepted) {
      emitToPartner(order.listing.partnerId, "ORDER_ADJUSTMENT_DECLINED", {
        orderId: order.id,
        orderNumber: order.orderNumber,
        message: "Khách hàng từ chối điều chỉnh số lượng"
      });
      return formatOrderResponse(order);
    }

    const newQty = parseInt(newQuantity, 10);
    if (isNaN(newQty) || newQty <= 0) {
      throw ApiError.badRequest("Số lượng mới phải lớn hơn 0");
    }

    const diff = newQty - order.quantity;

    const updated = await prisma.$transaction(async (tx) => {
      if (diff > 0) {
        const listing = await tx.listing.findUnique({ where: { id: order.listingId } });
        if (listing.quantity < diff) {
          throw ApiError.badRequest(`Không đủ tồn kho để tăng số lượng (Còn lại: ${listing.quantity})`);
        }
        await tx.listing.update({
          where: { id: order.listingId },
          data: {
            quantity: { decrement: diff },
            status: listing.quantity === diff ? "SOLD_OUT" : listing.status
          }
        });
      } else if (diff < 0) {
        await tx.listing.update({
          where: { id: order.listingId },
          data: {
            quantity: { increment: Math.abs(diff) },
            status: "AVAILABLE"
          }
        });
      }

      const unitPrice = Number(order.unitPrice);
      const newMerchandiseTotal = unitPrice * newQty;
      const feePercent = Number(order.serviceFeePercentage || 10);
      const newServiceFee = Math.round((newMerchandiseTotal * feePercent) / 100);
      const newTotalPrice = Math.max(0, newMerchandiseTotal + Number(order.shippingFee || 0) - Number(order.discountAmount || 0));

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          quantity: newQty,
          merchandiseTotal: newMerchandiseTotal,
          serviceFee: newServiceFee,
          totalPrice: newTotalPrice
        },
        include: {
          listing: { include: { partner: true } },
          customer: true
        }
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          oldStatus: order.status,
          newStatus: order.status,
          changedBy: customerUserId,
          note: `Khách đồng ý điều chỉnh số lượng sang ${newQty} phần: ${reason || "Xác nhận tại quầy"}`
        }
      });

      return updatedOrder;
    });

    emitToPartner(order.listing.partnerId, "ORDER_ADJUSTMENT_ACCEPTED", {
      orderId: order.id,
      orderNumber: order.orderNumber,
      newQuantity: newQty,
      newTotalPrice: updated.totalPrice
    });

    return formatOrderResponse(updated);
  },

  async adjustOrderQuantity(partnerUserId, orderId, { newQuantity, reason }) {
    return this.proposeAdjustment(partnerUserId, orderId, { newQuantity, reason });
  },

  async updatePartnerOrderStatus(userId, orderId, status) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { listing: { include: { partner: true } } }
    });

    if (!order) throw ApiError.notFound('Không tìm thấy đơn hàng');
    if (order.listing.partner.userId !== userId) throw ApiError.forbidden('Bạn không có quyền quản lý đơn hàng này');

    if (status === 'REJECTED' || status === 'CANCELLED') {
      return this.cancelOrder(userId, orderId, 'Đối tác từ chối hoặc hủy đơn', status);
    }
    if (status === 'HANDED_OVER' || status === 'COMPLETED') {
      throw ApiError.badRequest('Vui lòng dùng xác nhận bàn giao và để khách xác nhận nhận hàng');
    }
    if (order.status === status) return formatOrderResponse(order);
    if (!['COD', 'CASH'].includes(order.paymentMethod) && order.paymentStatus !== 'PAID') {
      throw ApiError.badRequest('Đơn hàng trực tuyến chưa được thanh toán');
    }

    OrderStateMachine.validateTransition(order.status, status);

    const updated = await prisma.$transaction(async (tx) => {
      await claimOrderTransition(tx, order, status);

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status,
          partnerConfirmedAt: status === 'ACCEPTED' ? new Date() : order.partnerConfirmedAt
        },
        include: {
          listing: { include: { partner: true } },
          customer: true
        }
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          oldStatus: order.status,
          newStatus: status,
          changedBy: userId,
          note: `Đối tác cập nhật sang ${status}`
        }
      });

      return updatedOrder;
    });

    emitToUser(order.customerId, 'ORDER_STATUS_CHANGED', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status
    });

    return formatOrderResponse(updated);
  },

  /**
   * Khách hàng: Gửi đánh giá sau khi nhận hàng (Order Review)
   */
  async createOrderReview(userId, orderId, { rating, comment, packagingClean } = {}) {
    const numRating = Number(rating);
    if (!Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
      throw ApiError.badRequest('Điểm đánh giá phải từ 1 đến 5 sao');
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
        customer: true,
      },
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng');
    }

    if (order.customerId !== userId) {
      throw ApiError.forbidden('Chỉ khách hàng sở hữu đơn mới có quyền gửi đánh giá');
    }

    if (order.listing?.partner?.userId === userId) {
      throw ApiError.badRequest('Đối tác không thể tự đánh giá đơn hàng của chính mình');
    }

    if (order.status !== 'COMPLETED') {
      throw ApiError.badRequest('Chỉ có thể đánh giá sau khi đơn hàng đã hoàn tất nhận hàng (COMPLETED)');
    }

    const existingReview = await prisma.orderReview.findUnique({
      where: { orderId },
    });

    if (existingReview) {
      throw ApiError.conflict('Đơn hàng này đã được đánh giá trước đó');
    }

    const review = await prisma.orderReview.create({
      data: {
        orderId,
        customerId: userId,
        partnerId: order.listing.partnerId,
        listingId: order.listingId,
        rating: numRating,
        comment: comment?.trim() || null,
        packagingClean: typeof packagingClean === 'boolean' ? packagingClean : null,
        isPublic: true,
        moderationStatus: 'APPROVED',
      },
      include: {
        customer: { select: { id: true, fullName: true, avatar: true } },
        listing: { select: { id: true, title: true } },
      },
    });

    return review;
  },

  /**
   * Lấy đánh giá của đơn hàng
   */
  async getOrderReview(userId, orderId) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        listing: { include: { partner: true } },
      },
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng');
    }

    const isCustomer = order.customerId === userId;
    const isPartner = order.listing?.partner?.userId === userId;

    if (!isCustomer && !isPartner) {
      throw ApiError.forbidden('Bạn không có quyền xem đánh giá của đơn hàng này');
    }

    const review = await prisma.orderReview.findUnique({
      where: { orderId },
      include: {
        customer: { select: { id: true, fullName: true, avatar: true } },
      },
    });

    return review;
  },

  /**
   * Lấy danh sách đánh giá công khai của đối tác
   */
  async getPartnerReviews(partnerId, { page = 1, limit = 10 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));

    const where = {
      partnerId,
      isPublic: true,
      moderationStatus: 'APPROVED',
    };

    const [total, reviews, stats] = await Promise.all([
      prisma.orderReview.count({ where }),
      prisma.orderReview.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        include: {
          customer: { select: { id: true, fullName: true, avatar: true } },
          listing: { select: { id: true, title: true } },
        },
      }),
      prisma.orderReview.aggregate({
        where,
        _avg: { rating: true },
        _count: { id: true },
      }),
    ]);

    const cleanPackagingCount = await prisma.orderReview.count({
      where: {
        ...where,
        packagingClean: true,
      },
    });

    return {
      reviews,
      summary: {
        averageRating: Number(stats._avg?.rating || 0).toFixed(1),
        totalReviews: total,
        packagingCleanPercentage: total > 0 ? Math.round((cleanPackagingCount / total) * 100) : 100,
      },
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    };
  }
};

function formatOrderResponse(o) {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    listingId: o.listingId,
    listingTitle: o.listing?.title || '',
    listingImage: o.listing?.imageUrls?.[0] || '',
    partnerId: o.listing?.partnerId || '',
    partnerName: o.listing?.partner?.businessName || '',
    partnerAddress: o.listing?.pickupAddress || o.listing?.partner?.address || '',
    customerId: o.customerId,
    customerName: o.customer?.fullName || '',
    customerPhone: o.customerPhone || o.customer?.phone || '',
    quantity: o.quantity,
    unitPrice: Number(o.unitPrice),
    merchandiseTotal: Number(o.merchandiseTotal || (Number(o.unitPrice) * o.quantity)),
    serviceFee: Number(o.serviceFee || 0),
    serviceFeePercentage: Number(o.serviceFeePercentage || 10),
    shippingFee: Number(o.shippingFee || 0),
    negotiatedShippingFee: o.negotiatedShippingFee ? Number(o.negotiatedShippingFee) : null,
    discountCode: o.discountCode || null,
    discountAmount: Number(o.discountAmount || 0),
    totalPrice: Number(o.totalPrice),
    status: o.status,
    paymentStatus: o.paymentStatus || 'PENDING',
    reservationStatus: o.reservationStatus || 'RESERVED',
    fulfillmentType: o.fulfillmentType || 'PICKUP',
    paymentMethod: o.paymentMethod || 'COD',
    pickupOtp: o.pickupOtp || null,
    pickupQrCode: o.pickupQrCode || null,
    partnerConfirmedAt: o.partnerConfirmedAt ? o.partnerConfirmedAt.toISOString() : null,
    customerConfirmedAt: o.customerConfirmedAt ? o.customerConfirmedAt.toISOString() : null,
    handedOverAt: o.handedOverAt ? o.handedOverAt.toISOString() : null,
    completedAt: o.completedAt ? o.completedAt.toISOString() : null,
    deliveryAddress: o.deliveryAddress || null,
    deliveryDistance: o.deliveryDistance ? Number(o.deliveryDistance) : null,
    isLocked: !!o.isLocked,
    lockedAt: o.lockedAt ? o.lockedAt.toISOString() : null,
    pickupTimeWindow: o.pickupTimeWindow,
    pickupStartAt: o.pickupStartAt ? o.pickupStartAt.toISOString() : null,
    pickupEndAt: o.pickupEndAt ? o.pickupEndAt.toISOString() : null,
    review: o.review ? {
      id: o.review.id,
      rating: o.review.rating,
      comment: o.review.comment,
      packagingClean: o.review.packagingClean,
      createdAt: o.review.createdAt.toISOString()
    } : null,
    customerNotes: o.customerNotes,
    cancellationReason: o.cancellationReason,
    pickupDeadlineWarning: Boolean(o.pickupDeadlineWarning),
    sourceRequestId: o.sourceRequestId || null,
    sourceSurface: o.sourceSurface || null,
    createdAt: o.createdAt.toISOString()
  };
}
