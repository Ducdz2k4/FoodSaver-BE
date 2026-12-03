import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { COD_OFFSET, WALLET_RELEASE, WALLET_RELEASE_DELAY_MS, FINANCE_TX_OPTIONS, lockPartnerWallet, readPartnerWallet, OPEN_PAYOUTS, OPEN_SAFETY_REPORT_STATUSES, WALLET_RELEASE_ORDER_STATUSES, WALLET_RELEASE_PAYMENT_METHODS } from './partnerWalletPolicy.js';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { AdminStatsService } from '../admin/admin.service.js';
import { emitToAdmins, emitToPartner } from '../../config/socket.js';

function maskBankAccount(accountNo) {
  if (!accountNo) return '';
  const str = String(accountNo).trim();
  if (str.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, str.length - 4))}${str.slice(-4)}`;
}

export const LedgerService = {
  /**
   * Đảm bảo các tài khoản kế toán tồn tại
   */
  async ensureAccount(code, type, partnerId = null, name = '') {
    let account = await prisma.ledgerAccount.findUnique({
      where: { code }
    });

    if (!account) {
      account = await prisma.ledgerAccount.create({
        data: {
          code,
          type,
          partnerId,
          name: name || code,
          currency: 'VND',
          balance: 0
        }
      });
    }

    return account;
  },

  /**
   * Tạo giao dịch kép (Double-Entry Transaction)
   * BẮT BUỘC: Tổng Debit === Tổng Credit
   */
  async createDoubleEntryTransaction(tx, {
    transactionNo,
    idempotencyKey,
    requireNew = false,
    orderId,
    partnerId,
    metadata,
    type,
    amount,
    description,
    entries // array of { accountCode, accountType, partnerId, entryType: 'DEBIT' | 'CREDIT', amount }
  }) {
    // 1. Kiểm tra idempotency
    if (idempotencyKey) {
      const existing = await tx.ledgerTransaction.findUnique({
        where: { idempotencyKey },
        include: { entries: { include: { account: true } } }
      });
      if (existing) {
        if (requireNew) throw ApiError.conflict('Mã ngân hàng đã được sử dụng để hoàn tất một yêu cầu rút khác.');
        return existing;
      }
    }

    // 2. Validate Tổng Nợ == Tổng Có
    let totalDebit = 0;
    let totalCredit = 0;

    for (const e of entries) {
      const val = Number(e.amount);
      if (e.entryType === 'DEBIT') {
        totalDebit += val;
      } else if (e.entryType === 'CREDIT') {
        totalCredit += val;
      } else {
        throw ApiError.badRequest(`Loại bút toán không hợp lệ: ${e.entryType}`);
      }
    }

    if (Math.round(totalDebit) !== Math.round(totalCredit)) {
      throw ApiError.internal(
        `Vi phạm nguyên tắc kế toán kép: Tổng Nợ (${totalDebit}) khác Tổng Có (${totalCredit})!`
      );
    }

    // 3. Tạo transaction record
    const ledgerTx = await tx.ledgerTransaction.create({
      data: {
        transactionNo: transactionNo || `LTX_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        idempotencyKey: idempotencyKey || null,
        orderId: orderId || null,
        partnerId: partnerId || null,
        ...(metadata ? { metadata } : {}),
        type,
        amount: totalDebit,
        description: description || ''
      }
    });

    // 4. Tạo các entry và cập nhật số dư account
    for (const e of entries) {
      // Tìm hoặc tạo account
      let account = await tx.ledgerAccount.findUnique({
        where: { code: e.accountCode }
      });

      if (!account) {
        account = await tx.ledgerAccount.create({
          data: {
            code: e.accountCode,
            type: e.accountType,
            partnerId: e.partnerId || null,
            name: e.accountName || e.accountCode,
            currency: 'VND',
            balance: 0
          }
        });
      }

      await tx.ledgerEntry.create({
        data: {
          transactionId: ledgerTx.id,
          accountId: account.id,
          entryType: e.entryType,
          amount: e.amount
        }
      });

      // Cập nhật balance account (Asset/Expense: Debit + / Credit -; Liability/Equity/Revenue: Credit + / Debit -)
      const isNormalDebit = ['GATEWAY_CLEARING', 'ESCROW', 'PARTNER_RECEIVABLE', 'REFUND_PAYABLE'].includes(e.accountType);
      const delta = e.entryType === 'DEBIT' ? (isNormalDebit ? Number(e.amount) : -Number(e.amount)) : (isNormalDebit ? -Number(e.amount) : Number(e.amount));

      await tx.ledgerAccount.update({
        where: { id: account.id },
        data: {
          balance: { increment: delta }
        }
      });
    }

    return ledgerTx;
  },

  /**
   * USE CASE 1: ONLINE PAYMENT (Khách thanh toán trực tuyến qua Gateway)
   * Tiền vào Escrow (Tạm giữ):
   * Dr gateway_clearing: [Total Amount]
   * Cr escrow:           [Total Amount]
   */
  async recordOnlineEscrow({ orderId, amount, idempotencyKey }, transactionClient) {
    const execute = async (tx) => {
      const amt = Number(amount);
      const entries = [
        {
          accountCode: 'gateway_clearing',
          accountType: 'GATEWAY_CLEARING',
          entryType: 'DEBIT',
          amount: amt,
          accountName: 'Tài khoản thanh toán cổng Gateway'
        },
        {
          accountCode: 'escrow',
          accountType: 'ESCROW',
          entryType: 'CREDIT',
          amount: amt,
          accountName: 'Tài khoản ký quỹ giữ hộ (Escrow)'
        }
      ];

      return this.createDoubleEntryTransaction(tx, {
        idempotencyKey: idempotencyKey || `escrow_${orderId}`,
        orderId,
        type: 'ONLINE_PAYMENT_ESCROW',
        amount: amt,
        description: `Ký quỹ tiền hàng đơn #${orderId} vào Escrow`,
        entries
      });
    };
    return transactionClient ? execute(transactionClient) : prisma.$transaction(execute);
  },

  /**
   * USE CASE 2: ONLINE SETTLEMENT (Đơn ONLINE hoàn tất)
   * Phân bổ từ Escrow:
   * Dr escrow:           [Total = merchandiseTotal + shippingFee]
   * Cr partner_pending:  [(merchandiseTotal - serviceFee) + shippingFee] (100% shipping thuộc partner)
   * Cr platform_revenue: [serviceFee] (Chỉ tính trên merchandise, KHÔNG tính trên shipping)
   */
  async recordOrderSettlement({ orderId, partnerId, merchandiseTotal, serviceFee, shippingFee = 0, discountAmount = 0, idempotencyKey }, transactionClient) {
    const execute = async (tx) => {
      await lockPartnerWallet(tx, partnerId);
      const key = idempotencyKey || `settle_${orderId}`;
      const existing = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: key } });
      if (existing) return existing;
      const merch = Number(merchandiseTotal);
      const fee = Number(serviceFee);
      const ship = Number(shippingFee);
      const discount = Number(discountAmount);
      const partnerEarnings = Math.max(0, merch - fee + ship);
      const totalEscrowRelease = merch + ship - discount;
      const platformRevenue = fee - discount;

      const entries = [
        {
          accountCode: 'escrow',
          accountType: 'ESCROW',
          entryType: 'DEBIT',
          amount: totalEscrowRelease,
          accountName: 'Tài khoản ký quỹ giữ hộ (Escrow)'
        },
        {
          accountCode: `partner_pending:${partnerId}`,
          accountType: 'PARTNER_PENDING',
          partnerId,
          entryType: 'CREDIT',
          amount: partnerEarnings,
          accountName: `Doanh thu chờ đối soát - Quán ${partnerId}`
        },
        {
          accountCode: 'platform_revenue',
          accountType: 'PLATFORM_REVENUE',
          entryType: platformRevenue >= 0 ? 'CREDIT' : 'DEBIT',
          amount: Math.abs(platformRevenue),
          accountName: 'Doanh thu phí dịch vụ nền tảng FoodSaver'
        }
      ];

      const ledgerTx = await this.createDoubleEntryTransaction(tx, {
        idempotencyKey: idempotencyKey || `settle_${orderId}`,
        orderId,
        partnerId,
        type: 'ORDER_SETTLEMENT',
        amount: totalEscrowRelease,
        description: `Đối soát hoàn thành đơn ONLINE #${orderId}`,
        entries
      });

      // Cập nhật Projection: PartnerWallet
      await tx.partnerWallet.upsert({
        where: { partnerId },
        update: {
          pendingBalance: { increment: partnerEarnings }
        },
        create: {
          partnerId,
          availableBalance: 0,
          pendingBalance: partnerEarnings
        }
      });

      return ledgerTx;
    };
    return transactionClient ? execute(transactionClient) : prisma.$transaction(execute);
  },

  /**
   * The caller holds the partner lock, including when this runs in an order transaction.
   */
  async offsetPartnerCodDebt(tx, partnerId, sourceKey, sourceOrderId) {
    if (!(await AdminStatsService.getEffectivePolicy(tx)).partnerWalletAutomation) return null;
    const state = await readPartnerWallet(tx, partnerId);
    if (state.offset.isZero()) return null;

    const key = `cod_offset_${createHash('sha256').update(sourceKey).digest('hex')}`;
    if (await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: key }, select: { id: true } })) return null;

    const debtAfter = state.debt.minus(state.offset);
    const availableAfter = state.available.minus(state.offset);
    const ledger = await this.createDoubleEntryTransaction(tx, {
      idempotencyKey: key, partnerId, orderId: sourceOrderId, type: COD_OFFSET,
      metadata: {
        sourceKey,
        availableBefore: state.available.toFixed(), availableAfter: availableAfter.toFixed(),
        debtBefore: state.debt.toFixed(), debtAfter: debtAfter.toFixed()
      },
      description: 'Cấn phí đơn COD từ ví khả dụng',
      entries: [
        { accountCode: state.codes.available, accountType: 'PARTNER_WALLET', partnerId, entryType: 'DEBIT', amount: state.offset },
        { accountCode: state.codes.receivable, accountType: 'PARTNER_RECEIVABLE', partnerId, entryType: 'CREDIT', amount: state.offset }
      ]
    });

    await tx.partnerWallet.update({ where: { partnerId }, data: { availableBalance: availableAfter } });
    await tx.partnerReceivable.update({
      where: { partnerId },
      data: { debtBalance: debtAfter, isSuspended: debtAfter.gte(state.partner.receivable.debtLimit) }
    });
    await tx.notification.create({ data: {
      userId: state.partner.userId,
      type: 'SYSTEM',
      title: 'Đã cấn phí COD từ ví khả dụng',
      message: `Đã cấn ${state.offset.toNumber().toLocaleString('vi-VN')}đ. Nợ còn lại ${debtAfter.toNumber().toLocaleString('vi-VN')}đ, ví khả dụng ${availableAfter.toNumber().toLocaleString('vi-VN')}đ.`,
      payload: { actionUrl: '/partner/dashboard', transactionNo: ledger.transactionNo }
    } });
    return ledger;
  },

  async releaseEligiblePartnerOrder(orderId, now = new Date()) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          listing: { select: { partnerId: true } },
          foodSafetyReports: { where: { status: { in: OPEN_SAFETY_REPORT_STATUSES } }, select: { id: true }, take: 1 }
        }
      });
      if (!order || order.walletReleasedAt || !WALLET_RELEASE_ORDER_STATUSES.includes(order.status) || order.paymentStatus !== 'PAID' ||
          !WALLET_RELEASE_PAYMENT_METHODS.includes(order.paymentMethod) || !order.completedAt ||
          now.getTime() - order.completedAt.getTime() < WALLET_RELEASE_DELAY_MS) return null;
      const partnerId = order.listing.partnerId;
      await lockPartnerWallet(tx, partnerId);
      if (!(await AdminStatsService.getEffectivePolicy(tx)).partnerWalletAutomation) return null;
      const hold = (reason) => tx.order.update({
        where: { id: orderId },
        data: { walletReleaseCheckedAt: now, walletReleaseHold: reason },
        select: { id: true }
      }).then(() => null);

      if (order.foodSafetyReports.length) return hold('OPEN_SAFETY_REPORT');
      const [settlements, released, refunds] = await Promise.all([
        tx.ledgerTransaction.findMany({
          where: { orderId, type: 'ORDER_SETTLEMENT' }, take: 2,
          include: { entries: { where: { entryType: 'CREDIT', account: { type: 'PARTNER_PENDING', partnerId } } } }
        }),
        tx.ledgerTransaction.findFirst({ where: { orderId, type: WALLET_RELEASE } }),
        tx.ledgerTransaction.groupBy({
          by: ['type'], where: { orderId, type: { in: ['REFUND_TRANSACTION', 'REFUND_PAID'] } },
          _sum: { amount: true }
        })
      ]);
      if (released) {
        await tx.order.update({ where: { id: orderId }, data: { walletReleasedAt: released.createdAt, walletReleaseHold: null } });
        return released;
      }
      const refundBooked = refunds.find((row) => row.type === 'REFUND_TRANSACTION')?._sum.amount ?? 0;
      const refundPaid = refunds.find((row) => row.type === 'REFUND_PAID')?._sum.amount ?? 0;
      // A prior refund needs reconciliation before the original settlement credit is released.
      if (Number(refundBooked) > 0 || Number(refundPaid) > 0) return hold('REFUND_RECONCILIATION');
      if (settlements.length !== 1) return hold('MISSING_OR_DUPLICATE_SETTLEMENT');
      const [settlement] = settlements;
      const state = await readPartnerWallet(tx, partnerId);
      const legacyRelease = await tx.ledgerEntry.findFirst({
        where: {
          entryType: 'DEBIT', account: { code: state.codes.pending },
          transaction: { type: WALLET_RELEASE, orderId: null, createdAt: { gte: settlement.createdAt } }
        },
        select: { id: true }
      });
      if (legacyRelease) return hold('LEGACY_RELEASE_UNALLOCATED');

      const amount = settlement.entries.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
      if (!state.pendingMatches || !state.walletMatches || !state.debtMatches || state.pending.lt(amount)) {
        return hold('WALLET_LEDGER_MISMATCH');
      }
      if (settlement.entries.length !== 1) return hold('MISSING_PARTNER_CREDIT');
      const ledger = await this.createDoubleEntryTransaction(tx, {
        idempotencyKey: `release_order_${orderId}`, orderId, partnerId, type: WALLET_RELEASE,
        description: `Giải phóng tiền đơn ${order.orderNumber}`,
        entries: [
          { accountCode: state.codes.pending, accountType: 'PARTNER_PENDING', partnerId, entryType: 'DEBIT', amount },
          { accountCode: state.codes.available, accountType: 'PARTNER_WALLET', partnerId, entryType: 'CREDIT', amount }
        ]
      });
      await tx.partnerWallet.update({
        where: { partnerId }, data: { pendingBalance: { decrement: amount }, availableBalance: { increment: amount } }
      });
      await tx.order.update({ where: { id: orderId }, data: { walletReleasedAt: now, walletReleaseHold: null } });
      await this.offsetPartnerCodDebt(tx, partnerId, ledger.id, orderId);
      return ledger;
    }, FINANCE_TX_OPTIONS);
  },

  /**
   * USE CASE 3: CASH ORDER (Thanh toán tiền mặt cho Partner)
   * Khách trả tiền mặt trực tiếp cho Quán, Marketplace không giữ tiền hàng.
   * Ghi nhận nợ phí dịch vụ:
   * Dr partner_receivable: [serviceFee]
   * Cr platform_revenue:   [serviceFee]
   */
  async recordCashReceivableBooking({ orderId, partnerId, merchandiseTotal, serviceFee, idempotencyKey }, transactionClient) {
    const execute = async (tx) => {
      await lockPartnerWallet(tx, partnerId);
      const key = idempotencyKey || `cash_fee_${orderId}`;
      const existing = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: key } });
      if (existing) return existing;
      const fee = Number(serviceFee);

      const entries = [
        {
          accountCode: `partner_receivable:${partnerId}`,
          accountType: 'PARTNER_RECEIVABLE',
          partnerId,
          entryType: 'DEBIT',
          amount: fee,
          accountName: `Khoản nợ phí dịch vụ tiền mặt - Quán ${partnerId}`
        },
        {
          accountCode: 'platform_revenue',
          accountType: 'PLATFORM_REVENUE',
          entryType: 'CREDIT',
          amount: fee,
          accountName: 'Doanh thu phí dịch vụ nền tảng FoodSaver'
        }
      ];

      const ledgerTx = await this.createDoubleEntryTransaction(tx, {
        idempotencyKey: idempotencyKey || `cash_fee_${orderId}`,
        orderId,
        partnerId,
        type: 'CASH_RECEIVABLE_BOOKING',
        amount: fee,
        description: `Ghi nhận nợ phí dịch vụ đơn tiền mặt #${orderId}`,
        entries
      });

      // Cập nhật Projection: PartnerReceivable
      const rec = await tx.partnerReceivable.upsert({
        where: { partnerId },
        update: {
          debtBalance: { increment: fee }
        },
        create: {
          partnerId,
          debtBalance: fee,
          debtLimit: 500000.00
        }
      });

      const suspended = rec.debtBalance.gte(rec.debtLimit);
      if (rec.isSuspended !== suspended) {
        await tx.partnerReceivable.update({ where: { partnerId }, data: { isSuspended: suspended } });
      }
      await this.offsetPartnerCodDebt(tx, partnerId, ledgerTx.id, orderId);
      return ledgerTx;
    };
    return transactionClient ? execute(transactionClient) : prisma.$transaction(execute);
  },

  /**
   * USE CASE 4: REFUND (Hoàn tiền cho khách hàng)
   */
  async recordRefund({ orderId, amount, isPreSettlement = true, idempotencyKey }, transactionClient) {
    const execute = async (tx) => {
      const amt = Number(amount);
      let entries = [];

      if (isPreSettlement) {
        // Hoàn tiền trước khi đối soát (từ Escrow)
        entries = [
          {
            accountCode: 'escrow',
            accountType: 'ESCROW',
            entryType: 'DEBIT',
            amount: amt,
            accountName: 'Tài khoản ký quỹ giữ hộ (Escrow)'
          },
          {
            accountCode: 'refund_payable',
            accountType: 'REFUND_PAYABLE',
            entryType: 'CREDIT',
            amount: amt,
            accountName: 'Phải trả hoàn tiền khách hàng'
          }
        ];
      }

      return this.createDoubleEntryTransaction(tx, {
        idempotencyKey: idempotencyKey || `refund_${orderId}`,
        orderId,
        type: 'REFUND_TRANSACTION',
        amount: amt,
        description: `Hoàn tiền đơn #${orderId}`,
        entries
      });
    };
    return transactionClient ? execute(transactionClient) : prisma.$transaction(execute);
  },

  /**
   * USE CASE 5: PAYOUT (Đối tác yêu cầu rút tiền về tài khoản ngân hàng)
   */
  async requestPayout(userId, { amount, bankName, bankAccountNo, bankAccountName, idempotencyKey }) {
    const partner = await prisma.partnerProfile.findUnique({
      where: { userId },
      include: {
        user: { select: { status: true } },
        wallet: true,
        receivable: true
      }
    });

    if (!partner) {
      throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác');
    }
    if (partner.user?.status !== 'ACTIVE') {
      throw ApiError.forbidden('Tài khoản đang bị khóa hoặc tạm ngừng');
    }

    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0 || !Number.isInteger(amt)) {
      throw ApiError.badRequest('Số tiền rút phải là số nguyên dương (VND)');
    }

    const policy = await AdminStatsService.getEffectivePolicy();
    const minPayout = Number(policy.minPayoutAmount || 50000);
    if (amt < minPayout) {
      throw ApiError.badRequest(`Số tiền rút tối thiểu là ${minPayout.toLocaleString('vi-VN')}đ theo chính sách hiện hành`);
    }

    if (!bankAccountNo || !String(bankAccountNo).trim() || !bankAccountName || !String(bankAccountName).trim()) {
      throw ApiError.badRequest('Vui lòng cung cấp đầy đủ số tài khoản và tên chủ tài khoản ngân hàng');
    }

    const outcome = await prisma.$transaction(async (tx) => {
      await lockPartnerWallet(tx, partner.id);
      if (idempotencyKey) {
        const existingPayout = await tx.payout.findUnique({ where: { idempotencyKey } });
        if (existingPayout) {
          if (existingPayout.partnerId !== partner.id) throw ApiError.conflict('Mã yêu cầu đã được sử dụng.');
          return { payout: existingPayout };
        }
      }
      if ((await AdminStatsService.getEffectivePolicy(tx)).partnerWalletAutomation) {
        const state = await readPartnerWallet(tx, partner.id);
        if (!state.walletMatches || !state.pendingMatches || !state.debtMatches) return { error: 'Ví hoặc công nợ đang cần đối soát.' };
        await this.offsetPartnerCodDebt(tx, partner.id, `before_payout_${partner.id}_${new Date().toISOString()}`);
      }

      const deducted = await tx.partnerWallet.updateMany({
        where: {
          partnerId: partner.id,
          availableBalance: { gte: amt }
        },
        data: {
          availableBalance: { decrement: amt }
        }
      });

      if (deducted.count !== 1) {
        const wallet = await tx.partnerWallet.findUnique({ where: { partnerId: partner.id } });
        return { error: `Số dư khả dụng không đủ sau đối soát (Hiện có: ${Number(wallet?.availableBalance || 0).toLocaleString('vi-VN')}đ)` };
      }

      // Tạo Ledger Transaction:
      // Dr partner_wallet:  [amount]
      // Cr payout_clearing: [amount]
      const entries = [
        {
          accountCode: `partner_wallet:${partner.id}`,
          accountType: 'PARTNER_WALLET',
          partnerId: partner.id,
          entryType: 'DEBIT',
          amount: amt
        },
        {
          accountCode: 'payout_clearing',
          accountType: 'PAYOUT_CLEARING',
          entryType: 'CREDIT',
          amount: amt,
          accountName: 'Tài khoản trung gian chi trả Payout'
        }
      ];

      await this.createDoubleEntryTransaction(tx, {
        idempotencyKey: idempotencyKey || `payout_${Date.now()}_${partner.id}`,
        partnerId: partner.id,
        type: 'PAYOUT_REQUEST',
        amount: amt,
        description: `Yêu cầu rút tiền đối tác ${partner.businessName}`,
        entries
      });

      const payout = await tx.payout.create({
        data: {
          payoutNumber: `PO${Date.now().toString().slice(-8)}`,
          partnerId: partner.id,
          amount: amt,
          bankName: bankName || 'Ngân hàng',
          bankAccountNo: String(bankAccountNo).trim(),
          bankAccountName: String(bankAccountName).trim().toUpperCase(),
          status: 'REQUESTED',
          version: 1,
          idempotencyKey: idempotencyKey || null
        }
      });

      return { payout };
    }, FINANCE_TX_OPTIONS);
    if (outcome.error) throw ApiError.badRequest(outcome.error);

    try {
      const admins = await prisma.user.findMany({
        where: { role: { in: ['ADMIN', 'SYS_ADMIN'] }, status: 'ACTIVE' },
        select: { id: true }
      });
      if (admins.length > 0) {
        const formattedAmount = Number(outcome.payout.amount).toLocaleString('vi-VN');
        await prisma.notification.createMany({
          data: admins.map((a) => ({
            userId: a.id,
            type: 'SYSTEM',
            title: `Yêu cầu rút tiền mới: ${outcome.payout.payoutNumber}`,
            message: `Đối tác vừa gửi yêu cầu rút ${formattedAmount}đ.`,
            payload: {
              payoutId: outcome.payout.id,
              payoutNumber: outcome.payout.payoutNumber,
              partnerId: outcome.payout.partnerId,
              amount: Number(outcome.payout.amount)
            }
          }))
        });
      }
      emitToAdmins('NEW_PAYOUT_REQUEST', {
        payoutId: outcome.payout.id,
        payoutNumber: outcome.payout.payoutNumber,
        partnerId: outcome.payout.partnerId,
        amount: Number(outcome.payout.amount),
        status: outcome.payout.status
      });
    } catch (notifyErr) {
      console.error('Failed to notify admins of new payout request:', notifyErr);
    }

    return outcome.payout;
  },

  /**
   * Lấy tổng quan tài chính minh bạch cho Đối tác (đồng nhất minPayoutAmount & trạng thái payout)
   */
  async getPartnerFinancialSummary(userId) {
    const [partner, policy] = await Promise.all([
      prisma.partnerProfile.findUnique({
        where: { userId },
        include: {
          wallet: true,
          receivable: true,
          payouts: { orderBy: { createdAt: 'desc' }, take: 15 }
        }
      }),
      AdminStatsService.getEffectivePolicy()
    ]);

    if (!partner) {
      throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác');
    }

    const [offsets, pendingPayoutAgg] = await Promise.all([
      prisma.ledgerTransaction.findMany({
        where: { partnerId: partner.id, type: COD_OFFSET },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 15
      }),
      prisma.payout.aggregate({
        where: { partnerId: partner.id, status: { in: OPEN_PAYOUTS } },
        _sum: { amount: true }
      })
    ]);
    const wallet = partner.wallet || { availableBalance: 0, pendingBalance: 0 };
    const receivable = partner.receivable || { debtBalance: 0, debtLimit: 500000, isSuspended: false };

    return {
      partnerId: partner.id,
      businessName: partner.businessName,
      isStoreSuspended: Boolean(partner.isSuspended),
      suspendedReason: partner.suspendedReason || null,
      minPayoutAmount: Number(policy.minPayoutAmount || 50000),
      availableBalance: Number(wallet.availableBalance || 0),
      pendingBalance: Number(wallet.pendingBalance || 0),
      pendingPayoutBalance: Number(pendingPayoutAgg._sum.amount || 0),
      cashDebtBalance: Number(receivable.debtBalance || 0),
      partnerWalletAutomation: policy.partnerWalletAutomation,
      recentCodOffsets: offsets.map((row) => ({
        id: row.id, transactionNo: row.transactionNo, amount: Number(row.amount),
        availableAfter: Number(row.metadata?.availableAfter ?? 0), debtAfter: Number(row.metadata?.debtAfter ?? 0),
        createdAt: row.createdAt
      })),
      debtLimit: Number(receivable.debtLimit || 500000),
      isSuspended: !!receivable.isSuspended,
      canAcceptCashOrders: Number(receivable.debtBalance || 0) < Number(receivable.debtLimit || 500000) &&
        !(partner.isSuspended && ['ALL_SALES','CASH_ORDERS'].includes(partner.suspendedScope || 'ALL_SALES')),
      recentPayouts: (partner.payouts || []).map((p) => ({
        id: p.id,
        payoutNumber: p.payoutNumber,
        amount: Number(p.amount),
        bankName: p.bankName,
        bankAccountNoMasked: maskBankAccount(p.bankAccountNo),
        bankReferenceCode: p.bankReferenceCode || null,
        rejectionReason: p.rejectionReason || null,
        reconcileNote: p.reconcileNote || null,
        status: p.status,
        processedAt: p.processedAt ? p.processedAt.toISOString() : null,
        createdAt: p.createdAt.toISOString()
      }))
    };
  },

  /**
   * Tra cứu danh sách yêu cầu rút tiền của chính đối tác (không giới hạn 10-15 dòng)
   */
  async getPartnerPayouts(userId, { search = '', status, fromDate, toDate, page = 1, limit = 15 } = {}) {
    const partner = await prisma.partnerProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!partner) {
      throw ApiError.forbidden('Chưa tìm thấy hồ sơ đối tác');
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 15));
    const skip = (pageNum - 1) * limitNum;

    const where = { partnerId: partner.id };
    if (status && status !== 'ALL') {
      where.status = status;
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { payoutNumber: { contains: q } },
        { bankReferenceCode: { contains: q } },
        { bankName: { contains: q } }
      ];
    }
    if (fromDate || toDate) {
      where.createdAt = {};
      if (fromDate) where.createdAt.gte = new Date(fromDate);
      if (toDate) where.createdAt.lte = new Date(toDate);
    }

    const [payouts, total] = await Promise.all([
      prisma.payout.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limitNum
      }),
      prisma.payout.count({ where })
    ]);

    return {
      payouts: payouts.map((p) => ({
        id: p.id,
        payoutNumber: p.payoutNumber,
        amount: Number(p.amount),
        bankName: p.bankName,
        bankAccountNoMasked: maskBankAccount(p.bankAccountNo),
        bankReferenceCode: p.bankReferenceCode || null,
        rejectionReason: p.rejectionReason || null,
        reconcileNote: p.reconcileNote || null,
        status: p.status,
        processedAt: p.processedAt ? p.processedAt.toISOString() : null,
        createdAt: p.createdAt.toISOString()
      })),
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1
      }
    };
  },

  /**
   * ADMIN: Lấy danh sách yêu cầu rút tiền (che bớt STK ở danh sách, thống kê toàn cục)
   */
  async getAdminPayouts({ status, page = 1, limit = 15, search = '' }) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 15));
    const skip = (pageNum - 1) * limitNum;

    const where = {};
    if (status && status !== 'ALL') {
      where.status = status;
    }
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { payoutNumber: { contains: q } },
        { bankAccountNo: { contains: q } },
        { bankAccountName: { contains: q } },
        { bankReferenceCode: { contains: q } },
        { partner: { businessName: { contains: q } } }
      ];
    }

    const [
      total,
      items,
      globalTotal,
      requestedCount,
      processingCount,
      reconcilingCount,
      completedCount,
      rejectedCount
    ] = await Promise.all([
      prisma.payout.count({ where }),
      prisma.payout.findMany({
        where,
        include: {
          partner: {
            select: {
              id: true,
              userId: true,
              businessName: true,
              phone: true,
              businessType: true,
              address: true,
              isSuspended: true,
              user: {
                select: {
                  id: true,
                  email: true,
                  fullName: true
                }
              }
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limitNum
      }),
      prisma.payout.count(),
      prisma.payout.count({ where: { status: 'REQUESTED' } }),
      prisma.payout.count({ where: { status: 'PROCESSING' } }),
      prisma.payout.count({ where: { status: 'RECONCILING' } }),
      prisma.payout.count({ where: { status: 'COMPLETED' } }),
      prisma.payout.count({ where: { status: 'REJECTED' } })
    ]);

    return {
      payouts: items.map((p) => ({
        id: p.id,
        payoutNumber: p.payoutNumber,
        partnerId: p.partnerId,
        amount: Number(p.amount),
        bankName: p.bankName,
        bankAccountNo: maskBankAccount(p.bankAccountNo),
        bankAccountNoMasked: maskBankAccount(p.bankAccountNo),
        bankAccountName: p.bankAccountName,
        bankReferenceCode: p.bankReferenceCode,
        transferEvidence: p.transferEvidence,
        reconcileNote: p.reconcileNote,
        status: p.status,
        version: p.version,
        rejectionReason: p.rejectionReason,
        processedAt: p.processedAt ? p.processedAt.toISOString() : null,
        createdAt: p.createdAt.toISOString(),
        partner: p.partner
      })),
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        stats: {
          total: globalTotal,
          requested: requestedCount,
          processing: processingCount,
          reconciling: reconcilingCount,
          completed: completedCount,
          rejected: rejectedCount
        }
      }
    };
  },

  /**
   * ADMIN: Chi tiết đầy đủ yêu cầu rút tiền (được phép xem STK đầy đủ để lập lệnh & đối soát)
   */
  async getAdminPayoutById(payoutId) {
    const payout = await prisma.payout.findUnique({
      where: { id: payoutId },
      include: {
        partner: {
          include: {
            wallet: true,
            receivable: true,
            user: { select: { id: true, email: true, fullName: true } }
          }
        }
      }
    });

    if (!payout) {
      throw ApiError.notFound('Không tìm thấy yêu cầu rút tiền');
    }

    const [auditLogs, recentOrders] = await Promise.all([
      prisma.auditLog.findMany({
        where: { targetType: 'PAYOUT', targetId: payout.id },
        orderBy: { createdAt: 'desc' },
        include: { actor: { select: { id: true, fullName: true, email: true } } }
      }),
      prisma.order.findMany({
        where: { listing: { partnerId: payout.partnerId }, status: 'COMPLETED' },
        take: 10,
        orderBy: { completedAt: 'desc' },
        select: {
          id: true,
          orderNumber: true,
          totalPrice: true,
          merchandiseTotal: true,
          serviceFee: true,
          paymentMethod: true,
          completedAt: true
        }
      })
    ]);

    return {
      id: payout.id,
      payoutNumber: payout.payoutNumber,
      partnerId: payout.partnerId,
      amount: Number(payout.amount),
      bankName: payout.bankName,
      bankAccountNo: payout.bankAccountNo,
      bankAccountNoMasked: maskBankAccount(payout.bankAccountNo),
      bankAccountName: payout.bankAccountName,
      bankReferenceCode: payout.bankReferenceCode,
      transferEvidence: payout.transferEvidence,
      reconcileNote: payout.reconcileNote,
      status: payout.status,
      version: payout.version,
      rejectionReason: payout.rejectionReason,
      processedAt: payout.processedAt ? payout.processedAt.toISOString() : null,
      createdAt: payout.createdAt.toISOString(),
      partner: {
        id: payout.partner.id,
        businessName: payout.partner.businessName,
        phone: payout.partner.phone,
        address: payout.partner.address,
        availableBalance: Number(payout.partner.wallet?.availableBalance || 0),
        pendingBalance: Number(payout.partner.wallet?.pendingBalance || 0),
        debtBalance: Number(payout.partner.receivable?.debtBalance || 0),
        user: payout.partner.user
      },
      auditLogs,
      recentCompletedOrders: recentOrders.map((o) => ({
        ...o,
        totalPrice: Number(o.totalPrice),
        merchandiseTotal: Number(o.merchandiseTotal),
        serviceFee: Number(o.serviceFee),
        completedAt: o.completedAt ? o.completedAt.toISOString() : null
      }))
    };
  },

  /**
   * ADMIN: Chuyển trạng thái yêu cầu rút tiền sang Đang xử lý (PROCESSING)
   */
  async processPayout(adminUserId, payoutId, { expectedVersion } = {}) {
    const payout = await prisma.payout.findUnique({
      where: { id: payoutId },
      include: { partner: true }
    });

    if (!payout) {
      throw ApiError.notFound('Không tìm thấy yêu cầu rút tiền');
    }

    if (payout.status !== 'REQUESTED') {
      throw ApiError.conflict(`Không thể tiếp nhận xử lý khi yêu cầu đang ở trạng thái ${payout.status}`);
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : payout.version;

    const claimed = await prisma.payout.updateMany({
      where: { id: payoutId, status: 'REQUESTED', version: versionToCheck },
      data: {
        status: 'PROCESSING',
        processedBy: adminUserId,
        version: { increment: 1 }
      }
    });

    if (claimed.count !== 1) {
      throw ApiError.conflict('Yêu cầu rút tiền vừa được quản trị viên khác xử lý. Vui lòng tải lại.');
    }

    const updated = await prisma.payout.findUnique({
      where: { id: payoutId },
      include: {
        partner: { select: { id: true, businessName: true, phone: true } }
      }
    });

    await prisma.auditLog.create({
      data: {
        actorId: adminUserId,
        action: 'PAYOUT_PROCESSING',
        targetType: 'PAYOUT',
        targetId: payout.id,
        beforeData: { status: payout.status, version: payout.version },
        afterData: { status: 'PROCESSING', version: updated.version },
        reason: 'Admin tiếp nhận xử lý lệnh rút tiền'
      }
    }).catch(() => {});

    const result = {
      ...updated,
      amount: Number(updated.amount)
    };
    const payoutEvent = {
      payoutId: result.id,
      payoutNumber: result.payoutNumber,
      partnerId: result.partnerId,
      amount: result.amount,
      status: result.status
    };
    emitToPartner(result.partnerId, 'PAYOUT_STATUS_UPDATED', payoutEvent);
    emitToAdmins('PAYOUT_STATUS_UPDATED', payoutEvent);
    return result;
  },

  /**
   * ADMIN: Đánh dấu Đang đối soát (RECONCILING) khi ngân hàng đã trừ tiền nhưng trạng thái chưa rõ,
   * ngăn chi lại hoặc hoàn tiền vào ví.
   */
  async markReconcilingPayout(adminUserId, payoutId, { reconcileNote, bankReferenceCode, expectedVersion } = {}) {
    if (!reconcileNote || !reconcileNote.trim()) {
      throw ApiError.badRequest('Vui lòng ghi rõ lý do/tình trạng cần đối soát với ngân hàng');
    }

    const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
    if (!payout) throw ApiError.notFound('Không tìm thấy yêu cầu rút tiền');
    if (payout.status !== 'PROCESSING') {
      throw ApiError.conflict(`Chỉ có thể giữ ở Đang đối soát từ trạng thái PROCESSING (hiện tại: ${payout.status})`);
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : payout.version;
    const claimed = await prisma.payout.updateMany({
      where: { id: payoutId, status: 'PROCESSING', version: versionToCheck },
      data: {
        status: 'RECONCILING',
        reconcileNote: reconcileNote.trim(),
        ...(bankReferenceCode ? { bankReferenceCode: bankReferenceCode.trim() } : {}),
        version: { increment: 1 }
      }
    });

    if (claimed.count !== 1) {
      throw ApiError.conflict('Trạng thái yêu cầu rút tiền vừa thay đổi đồng thời. Vui lòng tải lại.');
    }

    const updated = await prisma.payout.findUnique({ where: { id: payoutId } });
    await prisma.auditLog.create({
      data: {
        actorId: adminUserId,
        action: 'PAYOUT_RECONCILING',
        targetType: 'PAYOUT',
        targetId: payout.id,
        beforeData: { status: payout.status, version: payout.version },
        afterData: { status: 'RECONCILING', version: updated.version },
        reason: reconcileNote.trim()
      }
    }).catch(() => {});

    const result = { ...updated, amount: Number(updated.amount) };
    const payoutEvent = {
      payoutId: result.id,
      payoutNumber: result.payoutNumber,
      partnerId: result.partnerId,
      amount: result.amount,
      status: result.status
    };
    emitToPartner(result.partnerId, 'PAYOUT_STATUS_UPDATED', payoutEvent);
    emitToAdmins('PAYOUT_STATUS_UPDATED', payoutEvent);
    return result;
  },

  /**
   * ADMIN: Hoàn tất chuyển khoản rút tiền (COMPLETED) - Bắt buộc đã qua bước PROCESSING/RECONCILING & có mã GD
   */
  async completePayout(adminUserId, payoutId, { bankReferenceCode, transferEvidence, expectedVersion } = {}) {
    const reference = typeof bankReferenceCode === 'string' ? bankReferenceCode.trim() : '';
    const evidence = typeof transferEvidence === 'string' ? transferEvidence.trim() : '';
    if (!reference || reference.length > 100) {
      throw ApiError.badRequest('Vui lòng cung cấp mã giao dịch ngân hàng hợp lệ (tối đa 100 ký tự).');
    }

    return prisma.$transaction(async (tx) => {
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
        include: { partner: true }
      });

      if (!payout) {
        throw ApiError.notFound('Không tìm thấy yêu cầu rút tiền');
      }

      if (!['PROCESSING', 'RECONCILING'].includes(payout.status)) {
        throw ApiError.conflict(
          payout.status === 'REQUESTED'
            ? 'Vui lòng bấm "Nhận xử lý" (PROCESSING) trước khi xác nhận hoàn tất chuyển khoản'
            : `Yêu cầu rút tiền này đang ở trạng thái ${payout.status}, không thể hoàn tất`
        );
      }

      const existingCompletion = await tx.payout.findFirst({
        where: { status: 'COMPLETED', bankReferenceCode: reference, id: { not: payoutId } },
        select: { id: true }
      });
      if (existingCompletion) {
        throw ApiError.conflict('Mã ngân hàng đã được sử dụng để hoàn tất một yêu cầu rút khác.');
      }

      const bankTransfer = await tx.bankTransaction.findUnique({ where: { externalId: reference } });
      if (bankTransfer) {
        const transferClaim = await tx.bankTransaction.updateMany({
          where: {
            id: bankTransfer.id,
            direction: 'OUT',
            amount: payout.amount,
            matchStatus: { notIn: ['IGNORED', 'PROCESSED'] },
            AND: [
              { OR: [{ matchedEntityId: null }, { matchedEntityId: payout.id, matchedEntityType: 'PAYOUT' }] },
              { OR: [{ receiverAccount: null }, { receiverAccount: '' }, { receiverAccount: payout.bankAccountNo }] }
            ]
          },
          data: { matchStatus: 'PROCESSED', matchedEntityType: 'PAYOUT', matchedEntityId: payout.id, processedAt: new Date() }
        });
        if (transferClaim.count !== 1) {
          throw ApiError.conflict('Giao dịch tiền ra không khớp khoản chi hoặc đã được xử lý.');
        }
      } else if (!evidence) {
        throw ApiError.badRequest('Cần giao dịch tiền ra khớp trong sổ ngân hàng hoặc căn cứ chuyển khoản đã xác nhận.');
      }

      const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : payout.version;
      const claimed = await tx.payout.updateMany({
        where: {
          id: payoutId,
          status: { in: ['PROCESSING', 'RECONCILING'] },
          version: versionToCheck
        },
        data: {
          status: 'COMPLETED',
          bankReferenceCode: reference,
          transferEvidence: evidence || null,
          completedBy: adminUserId,
          processedAt: new Date(),
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict('Yêu cầu rút tiền vừa được quản trị viên khác quyết định. Vui lòng tải lại.');
      }

      const amt = Number(payout.amount);

      // Ledger Transaction:
      // Dr payout_clearing:  [amount]
      // Cr gateway_clearing: [amount]
      const entries = [
        {
          accountCode: 'payout_clearing',
          accountType: 'PAYOUT_CLEARING',
          entryType: 'DEBIT',
          amount: amt,
          accountName: 'Tài khoản trung gian chi trả Payout'
        },
        {
          accountCode: 'gateway_clearing',
          accountType: 'GATEWAY_CLEARING',
          entryType: 'CREDIT',
          amount: amt,
          accountName: 'Tài khoản thanh toán cổng Gateway / Tiền gửi'
        }
      ];

      await this.createDoubleEntryTransaction(tx, {
        idempotencyKey: `payout_bank_${createHash('sha256').update(reference.toUpperCase()).digest('hex')}`,
        requireNew: true,
        partnerId: payout.partnerId,
        metadata: { payoutId: payout.id },
        type: 'PAYOUT_COMPLETED',
        amount: amt,
        description: `Hoàn tất chi trả tiền rút #${payout.payoutNumber} cho đối tác ${payout.partner.businessName} (Mã GD: ${reference})`,
        entries
      });

      const updated = await tx.payout.findUnique({
        where: { id: payoutId },
        include: {
          partner: { select: { id: true, businessName: true, phone: true } }
        }
      });

      await tx.auditLog.create({
        data: {
          actorId: adminUserId,
          action: 'PAYOUT_COMPLETED',
          targetType: 'PAYOUT',
          targetId: payout.id,
          beforeData: { status: payout.status, version: payout.version },
          afterData: {
            status: 'COMPLETED',
            bankReferenceCode: reference,
            transferEvidence: evidence || null,
            version: updated.version
          },
          reason: `Chi trả thành công - Mã GD: ${reference}`
        }
      }).catch(() => {});

      await tx.notification.create({
        data: {
          userId: payout.partner.userId,
          title: 'Yêu cầu rút tiền đã được xử lý thành công',
          message: `Yêu cầu rút ${amt.toLocaleString('vi-VN')}đ (#${payout.payoutNumber}) đã được chuyển khoản thành công. Mã giao dịch ngân hàng: ${reference}`,
          type: 'SYSTEM',
          payload: { payoutId: payout.id, payoutNumber: payout.payoutNumber, actionUrl: '/partner/dashboard' }
        }
      }).catch(() => {});

      const result = { ...updated, amount: Number(updated.amount) };
      const payoutEvent = {
        payoutId: result.id,
        payoutNumber: result.payoutNumber,
        partnerId: result.partnerId,
        amount: result.amount,
        status: result.status
      };
      emitToPartner(result.partnerId, 'PAYOUT_STATUS_UPDATED', payoutEvent);
      emitToAdmins('PAYOUT_STATUS_UPDATED', payoutEvent);
      return result;
    }).catch((err) => {
      if (err.code === 'P2002' && String(err.meta?.target).includes('idempotencyKey')) {
        throw ApiError.conflict('Mã ngân hàng đã được sử dụng để hoàn tất một yêu cầu rút khác.');
      }
      throw err;
    });
  },

  /**
   * ADMIN: Từ chối yêu cầu rút tiền (REJECTED) + Bút toán đảo hoàn tiền khả dụng đúng 1 lần
   */
  async rejectPayout(adminUserId, payoutId, { rejectionReason, expectedVersion } = {}) {
    if (!rejectionReason || !rejectionReason.trim()) {
      throw ApiError.badRequest('Vui lòng nêu rõ lý do từ chối yêu cầu rút tiền');
    }

    return prisma.$transaction(async (tx) => {
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
        include: { partner: true }
      });

      if (!payout) {
        throw ApiError.notFound('Không tìm thấy yêu cầu rút tiền');
      }

      if (!['REQUESTED', 'PROCESSING'].includes(payout.status)) {
        throw ApiError.conflict(
          payout.status === 'RECONCILING'
            ? 'Yêu cầu đang ở trạng thái Đang đối soát với ngân hàng, không thể hoàn tiền về ví lúc này'
            : `Yêu cầu rút tiền này đang ở trạng thái ${payout.status}, không thể từ chối`
        );
      }

      const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : payout.version;
      const claimed = await tx.payout.updateMany({
        where: {
          id: payoutId,
          status: { in: ['REQUESTED', 'PROCESSING'] },
          version: versionToCheck
        },
        data: {
          status: 'REJECTED',
          rejectionReason: rejectionReason.trim(),
          rejectedBy: adminUserId,
          processedAt: new Date(),
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict('Yêu cầu rút tiền vừa được quản trị viên khác quyết định. Vui lòng tải lại.');
      }

      const amt = Number(payout.amount);

      const entries = [
        {
          accountCode: 'payout_clearing',
          accountType: 'PAYOUT_CLEARING',
          entryType: 'DEBIT',
          amount: amt,
          accountName: 'Tài khoản trung gian chi trả Payout'
        },
        {
          accountCode: `partner_wallet:${payout.partnerId}`,
          accountType: 'PARTNER_WALLET',
          partnerId: payout.partnerId,
          entryType: 'CREDIT',
          amount: amt,
          accountName: `Ví số dư khả dụng - Quán ${payout.partner.businessName}`
        }
      ];

      await lockPartnerWallet(tx, payout.partnerId);
      const reversal = await this.createDoubleEntryTransaction(tx, {
        idempotencyKey: `payout_reject_${payout.id}`,
        partnerId: payout.partnerId,
        type: 'PAYOUT_REVERSAL',
        amount: amt,
        description: `Bút toán đảo hoàn tiền rút #${payout.payoutNumber} do bị từ chối: ${rejectionReason.trim()}`,
        entries
      });

      await tx.partnerWallet.update({
        where: { partnerId: payout.partnerId },
        data: {
          availableBalance: { increment: amt }
        }
      });
      await this.offsetPartnerCodDebt(tx, payout.partnerId, reversal.id);

      const updated = await tx.payout.findUnique({
        where: { id: payoutId },
        include: {
          partner: { select: { id: true, businessName: true, phone: true } }
        }
      });

      await tx.auditLog.create({
        data: {
          actorId: adminUserId,
          action: 'PAYOUT_REJECTED',
          targetType: 'PAYOUT',
          targetId: payout.id,
          beforeData: { status: payout.status, version: payout.version },
          afterData: { status: 'REJECTED', version: updated.version },
          reason: rejectionReason.trim()
        }
      }).catch(() => {});

      await tx.notification.create({
        data: {
          userId: payout.partner.userId,
          title: 'Yêu cầu rút tiền bị từ chối',
          message: `Yêu cầu rút ${amt.toLocaleString('vi-VN')}đ (#${payout.payoutNumber}) đã bị từ chối. Lý do: ${rejectionReason.trim()}. Vui lòng xem số dư khả dụng sau đối soát ví.`,
          type: 'SYSTEM',
          payload: { payoutId: payout.id, payoutNumber: payout.payoutNumber, actionUrl: '/partner/dashboard' }
        }
      }).catch(() => {});

      const result = { ...updated, amount: Number(updated.amount) };
      const payoutEvent = {
        payoutId: result.id,
        payoutNumber: result.payoutNumber,
        partnerId: result.partnerId,
        amount: result.amount,
        status: result.status
      };
      emitToPartner(result.partnerId, 'PAYOUT_STATUS_UPDATED', payoutEvent);
      emitToAdmins('PAYOUT_STATUS_UPDATED', payoutEvent);
      return result;
    }, FINANCE_TX_OPTIONS);
  }
};
