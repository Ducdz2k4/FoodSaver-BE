import { env } from '../../config/env.js';
import { prisma } from '../../config/database.js';
import { PaymentService } from './payment.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { ApiError } from '../../shared/utils/apiError.js';

const MAX_SYNC_PAGES = 20;
const foodSaverTransactionWhere = {
  matchedEntityId: { not: null },
  OR: [
    { direction: 'IN', matchedEntityType: 'ORDER' },
    { direction: 'OUT', matchedEntityType: { in: ['PAYOUT', 'ORDER_REFUND'] } }
  ]
};

const orderNumberPattern = /\bFS[A-Z0-9]{4,20}\b/i;
const orderIdPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

async function findOrderByTransferMemo(content) {
  const orderNumber = content.match(orderNumberPattern)?.[0].toUpperCase();
  const orderId = content.match(orderIdPattern)?.[0];
  if (orderNumber) {
    const order = await prisma.order.findUnique({ where: { orderNumber } });
    if (order) return order;
  }
  return orderId ? prisma.order.findUnique({ where: { id: orderId } }) : null;
}

async function findPayoutByBankReference(externalId, memo) {
  const byReference = await prisma.payout.findMany({ where: { bankReferenceCode: externalId }, take: 2 });
  if (byReference.length > 0) return byReference.length === 1 ? byReference[0] : null;

  const payoutNumber = memo.match(/\bPO\d{8}\b/)?.[0];
  if (payoutNumber) return prisma.payout.findUnique({ where: { payoutNumber } });

  // Older FoodSaver payout QR codes contain only the first 8 characters of the ID.
  const legacyId = memo.match(/\bRUT TIEN FS\s+([0-9A-F]{8})\b/)?.[1];
  if (!legacyId) return null;
  const byPrefix = await prisma.payout.findMany({ where: { id: { startsWith: legacyId } }, take: 2 });
  return byPrefix.length === 1 ? byPrefix[0] : null;
}

async function saveBankDisposition(bankTx, data) {
  const { count } = await prisma.bankTransaction.updateMany({
    where: { id: bankTx.id, matchStatus: bankTx.matchStatus, updatedAt: bankTx.updatedAt },
    data
  });
  if (count !== 1) throw ApiError.conflict('Giao dịch đã thay đổi trạng thái đối soát. Vui lòng tải lại.');
  return prisma.bankTransaction.findUnique({ where: { id: bankTx.id } });
}

export const XGateService = {
  /**
   * Lấy cấu hình thông tin ngân hàng FoodSaver
   */
  getBankConfig() {
    return {
      bankName: env.xgate.bankName,
      bankCode: env.xgate.bankCode,
      accountNumber: env.xgate.bankAccount,
      accountName: env.xgate.accountName,
      qrTemplate: 'compact2'
    };
  },

  /**
   * Sinh link ảnh mã VietQR thanh toán tự động cho đơn hàng
   * @param {Object} param0
   * @param {number} param0.amount - Số tiền đơn hàng
   * @param {string} param0.orderNumber - Mã đơn hàng (VD: FS280984)
   * @param {string} [param0.accountName] - Tên chủ tài khoản
   */
  generateVietQrUrl({ amount, orderNumber, accountName }) {
    const bank = env.xgate.bankCode || 'bidv';
    const account = env.xgate.bankAccount || '6240247363';
    const name = encodeURIComponent(accountName || env.xgate.accountName || 'FOODSAVER');
    const memo = encodeURIComponent(orderNumber);
    return `https://img.vietqr.io/image/${bank}-${account}-compact2.png?amount=${Math.round(amount)}&addInfo=${memo}&accountName=${name}`;
  },

  /**
   * Sinh link ảnh mã VietQR để Admin quét chuyển tiền cho Đối tác khi rút tiền
   */
  generatePayoutQrUrl({ partnerBank, partnerAccount, amount, payoutId, partnerName }) {
    const bank = (partnerBank || 'bidv').toLowerCase().trim();
    const account = (partnerAccount || '').trim();
    const name = encodeURIComponent(partnerName || 'DOI TAC FOODSAVER');
    const memo = encodeURIComponent(`RUT TIEN FS ${payoutId ? payoutId.slice(0, 8).toUpperCase() : ''}`);
    return `https://img.vietqr.io/image/${bank}-${account}-compact2.png?amount=${Math.round(amount)}&addInfo=${memo}&accountName=${name}`;
  },

  /**
   * Gọi REST API xGate lấy danh sách lịch sử giao dịch ngân hàng
   */
  async fetchTransactions(queryParams = {}) {
    const {
      limit = 50,
      page = 1,
      type, // 'in' or 'out'
      bank,
      account,
      name,
      content,
      amount_min,
      amount_max,
      date_from,
      date_to,
      sort = 'date_desc'
    } = queryParams;

    const url = new URL(`${env.xgate.apiUrl}/transactions`);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('page', String(page));
    url.searchParams.set('sort', sort);

    if (type) url.searchParams.set('type', type);
    if (bank) url.searchParams.set('bank', bank);
    if (account) url.searchParams.set('account', account);
    if (name) url.searchParams.set('name', name);
    if (content) url.searchParams.set('content', content);
    if (amount_min) url.searchParams.set('amount_min', String(amount_min));
    if (amount_max) url.searchParams.set('amount_max', String(amount_max));
    if (date_from) url.searchParams.set('date_from', date_from);
    if (date_to) url.searchParams.set('date_to', date_to);

    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'X-API-Key': env.xgate.apiKey,
        'Accept': 'application/json'
      }
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`xGate API Error (${response.status}): ${errText}`);
    }

    const data = await response.json();
    return data;
  },

  /**
   * Đối soát một giao dịch ngân hàng đơn lẻ & lưu vào BankTransaction (Idempotent theo externalId).
   * Không tự động đánh dấu giao dịch tiền ra ('out') là payout đã chi.
   */
  async upsertAndClassifyBankTransaction(txItem) {
    const externalId = String(txItem.id || txItem.referenceCode || '').trim();
    if (!externalId) return null;

    const direction = String(txItem.type || (Number(txItem.amount_out) > 0 ? 'out' : 'in')).toLowerCase() === 'out' ? 'OUT' : 'IN';
    const amount = Number(txItem.amount ?? (direction === 'OUT' ? txItem.amount_out : txItem.amount_in));
    const content = String(txItem.content ?? txItem.transaction_content ?? '');
    const parsedDate = txItem.transaction_date ? new Date(txItem.transaction_date) : new Date();
    const txDate = Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date();
    if (!Number.isFinite(amount) || amount <= 0) return null;

    const existing = await prisma.bankTransaction.findUnique({ where: { externalId } });
    if (existing?.matchedEntityId && ['PROCESSED', 'MATCHED', 'IGNORED'].includes(existing.matchStatus)) {
      const linkedPayment = direction === 'IN' && existing.matchStatus !== 'IGNORED'
        ? await prisma.payment.findUnique({ where: { gatewayTransactionId: externalId } }) : null;
      if (direction !== 'IN' || existing.matchStatus === 'IGNORED' ||
          (linkedPayment?.orderId === existing.matchedEntityId && Number(linkedPayment?.amount) === amount &&
           ['PAID', 'REFUNDED'].includes(linkedPayment?.status))) {
        return { record: existing, newlyMatched: false };
      }
    }

    let matchStatus = 'UNMATCHED';
    let matchedEntityType = null;
    let matchedEntityId = null;
    let reconcileNote = null;
    let processedAt = null;
    let newlyMatched = false;

    if (direction === 'IN') {
      const existingPayment = await prisma.payment.findUnique({
        where: { gatewayTransactionId: externalId }
      });

      if (existingPayment && ['PAID', 'REFUNDED'].includes(existingPayment.status)) {
        matchStatus = Number(existingPayment.amount) === amount ? 'PROCESSED' : 'AMOUNT_MISMATCH';
        matchedEntityType = 'ORDER';
        matchedEntityId = existingPayment.orderId;
        if (matchStatus === 'PROCESSED') processedAt = existingPayment.paidAt || new Date();
        else reconcileNote = 'Số tiền ngân hàng khác số tiền đã ghi cho giao dịch này.';
      } else {
        const order = await findOrderByTransferMemo(content);
        if (!order) return null;

        matchedEntityType = 'ORDER';
        matchedEntityId = order.id;

        if (amount !== Number(order.totalPrice)) {
          matchStatus = 'AMOUNT_MISMATCH';
          reconcileNote = `Số tiền giao dịch (${amount.toLocaleString('vi-VN')}đ) khác giá trị đơn #${order.orderNumber} (${Number(order.totalPrice).toLocaleString('vi-VN')}đ)`;
        } else if (['PAID', 'REFUNDED'].includes(order.paymentStatus) || order.paymentMethod !== 'SYSTEM_QR') {
          matchStatus = 'AMBIGUOUS';
          reconcileNote = 'Giao dịch mới trùng mã đơn đã thanh toán, đã hoàn hoặc dùng phương thức khác. Cần đối soát thủ công.';
        } else {
          try {
            await PaymentService.processOnlineWebhook({
              orderId: order.id,
              gatewayTransactionId: externalId,
              amount,
              idempotencyKey: `xgate_${externalId}`
            });
            matchStatus = 'MATCHED';
            processedAt = new Date();
            newlyMatched = true;
          } catch (err) {
            if (![400, 409].includes(err.statusCode) && err.code !== 'P2002') throw err;
            const recorded = await prisma.payment.findUnique({ where: { gatewayTransactionId: externalId } });
            if (recorded?.orderId === order.id && Number(recorded.amount) === amount &&
                ['PAID', 'REFUNDED'].includes(recorded.status)) {
              matchStatus = 'PROCESSED';
              processedAt = recorded.paidAt || new Date();
            } else {
              matchStatus = 'AMBIGUOUS';
              reconcileNote = 'Trạng thái thanh toán đã thay đổi. Cần đối soát khoản chuyển này.';
            }
          }
        }
      }
    } else {
      const memo = content.normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase();
      const payout = await findPayoutByBankReference(externalId, memo);
      if (payout) {
        matchedEntityType = 'PAYOUT';
        matchedEntityId = payout.id;
        const receiverMatches = !txItem.receiver_account || String(txItem.receiver_account) === payout.bankAccountNo;
        if (Number(payout.amount) !== amount || !receiverMatches) {
          matchStatus = 'AMOUNT_MISMATCH';
          reconcileNote = 'Số tiền hoặc tài khoản nhận không khớp lệnh rút.';
        } else if (payout.status === 'COMPLETED' && payout.bankReferenceCode?.toUpperCase() === externalId.toUpperCase()) {
          matchStatus = 'PROCESSED';
          processedAt = payout.processedAt || new Date();
        } else {
          reconcileNote = 'Đã nhận diện mã rút tiền FoodSaver. Xác nhận khoản chi ở trang duyệt rút tiền.';
        }
      } else if (/\b(?:HOAN\s+TIEN|REFUND)\b/.test(memo)) {
        const order = await findOrderByTransferMemo(memo);
        if (!order) return null;
        matchedEntityType = 'ORDER_REFUND';
        matchedEntityId = order.id;
        reconcileNote = 'Đã nhận diện mã đơn hoàn tiền. Cần đối chiếu khoản chi.';
      } else {
        return null;
      }
    }

    const record = await prisma.bankTransaction.upsert({
      where: { externalId },
      update: {
        matchStatus,
        matchedEntityType,
        matchedEntityId,
        reconcileNote,
        processedAt,
        syncedAt: new Date()
      },
      create: {
        externalId,
        direction,
        amount,
        content,
        senderAccount: txItem.sender_account || null,
        senderBank: txItem.sender_bank_name || null,
        receiverAccount: txItem.receiver_account || null,
        receiverBank: txItem.receiver_bank_name || null,
        transactionDate: txDate,
        matchStatus,
        matchedEntityType,
        matchedEntityId,
        reconcileNote,
        processedAt
      }
    });

    return { record, newlyMatched };
  },

  /**
   * Đồng bộ phân trang toàn bộ giao dịch từ xGate (không giới hạn 50 dòng trang đầu).
   * Nếu trang sau lỗi, vẫn giữ an toàn các trang trước đã đối chiếu và lưu mốc đồng bộ thành công gần nhất.
   */
  async reconcileIncomingTransactions({ fetcher } = {}) {
    const now = new Date();
    await prisma.bankSyncState.upsert({
      where: { id: 'xgate-default' },
      update: { lastAttemptAt: now },
      create: { id: 'xgate-default', lastAttemptAt: now }
    });

    const fetchFn = fetcher || ((params) => this.fetchTransactions(params));
    let page = 1;
    let totalPages = 1;
    let syncedCount = 0;
    let matchedCount = 0;
    const matchedOrders = [];

    try {
      while (page <= totalPages && page <= MAX_SYNC_PAGES) {
        const xgateRes = await fetchFn({ limit: 50, page, sort: 'date_desc' });
        const payload = xgateRes?.data || xgateRes || {};
        const transactions = payload.transactions || [];
        const pagination = payload.pagination || {};
        totalPages = Number(pagination.total_pages || pagination.totalPages || 1);

        for (const txItem of transactions) {
          const res = await this.upsertAndClassifyBankTransaction(txItem);
          if (res) {
            syncedCount += 1;
            if (res.newlyMatched) {
              matchedCount += 1;
              matchedOrders.push({
                orderId: res.record.matchedEntityId,
                amount: Number(res.record.amount),
                txId: res.record.externalId
              });
            }
          }
        }

        if (transactions.length < 50) break;
        page += 1;
      }

      const syncState = await prisma.bankSyncState.upsert({
        where: { id: 'xgate-default' },
        update: {
          lastSuccessfulSyncAt: new Date(),
          lastError: null,
          lastSyncedCount: syncedCount
        },
        create: {
          id: 'xgate-default',
          lastAttemptAt: now,
          lastSuccessfulSyncAt: new Date(),
          lastError: null,
          lastSyncedCount: syncedCount
        }
      });

      return {
        partial: false,
        syncedCount,
        matched: matchedCount,
        matchedOrders,
        syncState,
        message: `Đã đồng bộ ${syncedCount} giao dịch FoodSaver và khớp tự động ${matchedCount} đơn hàng qua xGate.`
      };
    } catch (error) {
      const errMsg = error?.message || 'Lỗi kết nối cổng ngân hàng xGate';
      const syncState = await prisma.bankSyncState.upsert({
        where: { id: 'xgate-default' },
        update: {
          lastError: errMsg,
          lastSyncedCount: syncedCount
        },
        create: {
          id: 'xgate-default',
          lastAttemptAt: now,
          lastError: errMsg,
          lastSyncedCount: syncedCount
        }
      });

      if (syncedCount > 0) {
        return {
          partial: true,
          error: errMsg,
          syncedCount,
          matched: matchedCount,
          matchedOrders,
          syncState,
          message: `Đồng bộ gián đoạn tại trang ${page} (${errMsg}). Đã giữ an toàn ${syncedCount} giao dịch từ các trang trước.`
        };
      }
      throw error;
    }
  },

  /**
   * ADMIN: Truy vấn sổ giao dịch ngân hàng đã đồng bộ kèm tổng kỳ (toàn kỳ, không bị cắt theo trang 50 dòng)
   */
  async getAdminBankTransactions({
    direction,
    matchStatus,
    search,
    dateFrom,
    dateTo,
    page = 1,
    limit = 50
  } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const basePeriodWhere = { AND: [foodSaverTransactionWhere] };
    if (dateFrom || dateTo) {
      basePeriodWhere.transactionDate = {};
      if (dateFrom) basePeriodWhere.transactionDate.gte = new Date(dateFrom);
      if (dateTo) basePeriodWhere.transactionDate.lte = new Date(`${dateTo}T23:59:59.999Z`);
    }
    if (search && search.trim()) {
      const q = search.trim();
      basePeriodWhere.OR = [
        { externalId: { contains: q } },
        { content: { contains: q } },
        { senderAccount: { contains: q } },
        { receiverAccount: { contains: q } }
      ];
    }

    const listWhere = { ...basePeriodWhere };
    if (direction && ['IN', 'OUT', 'in', 'out'].includes(direction)) {
      listWhere.direction = direction.toUpperCase();
    }
    if (matchStatus && matchStatus !== 'ALL') {
      listWhere.matchStatus = matchStatus;
    }

    const [
      total,
      items,
      inAgg,
      outAgg,
      matchedCount,
      unmatchedCount,
      ambiguousCount,
      mismatchCount,
      processedCount,
      syncState
    ] = await Promise.all([
      prisma.bankTransaction.count({ where: listWhere }),
      prisma.bankTransaction.findMany({
        where: listWhere,
        orderBy: { transactionDate: 'desc' },
        skip,
        take: limitNum
      }),
      prisma.bankTransaction.aggregate({
        where: { ...basePeriodWhere, direction: 'IN' },
        _sum: { amount: true },
        _count: { _all: true }
      }),
      prisma.bankTransaction.aggregate({
        where: { ...basePeriodWhere, direction: 'OUT' },
        _sum: { amount: true },
        _count: { _all: true }
      }),
      prisma.bankTransaction.count({ where: { ...basePeriodWhere, matchStatus: 'MATCHED' } }),
      prisma.bankTransaction.count({ where: { ...basePeriodWhere, matchStatus: 'UNMATCHED' } }),
      prisma.bankTransaction.count({ where: { ...basePeriodWhere, matchStatus: 'AMBIGUOUS' } }),
      prisma.bankTransaction.count({ where: { ...basePeriodWhere, matchStatus: 'AMOUNT_MISMATCH' } }),
      prisma.bankTransaction.count({ where: { ...basePeriodWhere, matchStatus: 'PROCESSED' } }),
      prisma.bankSyncState.findUnique({ where: { id: 'xgate-default' } })
    ]);

    const orderIds = items.filter((i) => ['ORDER', 'ORDER_REFUND'].includes(i.matchedEntityType) && i.matchedEntityId).map((i) => i.matchedEntityId);
    const payoutIds = items.filter((i) => i.matchedEntityType === 'PAYOUT' && i.matchedEntityId).map((i) => i.matchedEntityId);

    const [ordersMap, payoutsMap] = await Promise.all([
      orderIds.length > 0
        ? prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: { id: true, orderNumber: true, totalPrice: true, status: true, paymentStatus: true }
          }).then((rows) => new Map(rows.map((r) => [r.id, r])))
        : Promise.resolve(new Map()),
      payoutIds.length > 0
        ? prisma.payout.findMany({
            where: { id: { in: payoutIds } },
            select: { id: true, payoutNumber: true, amount: true, status: true }
          }).then((rows) => new Map(rows.map((r) => [r.id, r])))
        : Promise.resolve(new Map())
    ]);

    return {
      transactions: items.map((t) => ({
        ...t,
        amount: Number(t.amount),
        transactionDate: t.transactionDate.toISOString(),
        syncedAt: t.syncedAt.toISOString(),
        processedAt: t.processedAt ? t.processedAt.toISOString() : null,
        matchedOrder: ['ORDER', 'ORDER_REFUND'].includes(t.matchedEntityType) && t.matchedEntityId ? ordersMap.get(t.matchedEntityId) || null : null,
        matchedPayout: t.matchedEntityType === 'PAYOUT' && t.matchedEntityId ? payoutsMap.get(t.matchedEntityId) || null : null
      })),
      pagination: {
        limit: limitNum,
        page: pageNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1
      },
      periodSummary: {
        totalInflow: Number(inAgg._sum.amount || 0),
        inCount: inAgg._count._all || 0,
        totalOutflow: Number(outAgg._sum.amount || 0),
        outCount: outAgg._count._all || 0,
        netBalance: Number(inAgg._sum.amount || 0) - Number(outAgg._sum.amount || 0),
        matchedCount,
        unmatchedCount,
        ambiguousCount,
        mismatchCount,
        processedCount
      },
      syncState: syncState || null
    };
  },

  /**
   * ADMIN: Đối soát thủ công một dòng giao dịch ngân hàng (gắn đơn hàng / payout / bỏ qua)
   */
  async resolveBankTransaction(adminId, id, { action, orderId, payoutId, note }) {
    const bankTx = await prisma.bankTransaction.findFirst({ where: { id, ...foodSaverTransactionWhere } });
    if (!bankTx) {
      throw ApiError.notFound('Không tìm thấy giao dịch ngân hàng');
    }

    if (['PROCESSED', 'MATCHED', 'IGNORED'].includes(bankTx.matchStatus)) {
      throw ApiError.conflict('Giao dịch đã có kết quả đối soát. Vui lòng tải lại.');
    }

    if (action === 'CONFIRM_ORDER_REFUND' && orderId) {
      return this.confirmOrderRefund(adminId, bankTx, orderId, note);
    }

    if (action === 'IGNORE') {
      const updated = await saveBankDisposition(bankTx, {
        matchStatus: 'IGNORED',
        reconcileNote: note?.trim() || 'Admin đánh dấu bỏ qua giao dịch ngoại lệ',
        processedAt: new Date()
      });
      await prisma.auditLog.create({
        data: {
          actorId: adminId,
          action: 'BANK_TX_IGNORED',
          targetType: 'BANK_TRANSACTION',
          targetId: id,
          reason: note?.trim() || 'Bỏ qua giao dịch'
        }
      }).catch(() => {});
      return updated;
    }

    if (action === 'MATCH_ORDER' && orderId) {
      if (bankTx.matchedEntityType !== 'ORDER' || bankTx.matchedEntityId !== orderId) {
        throw ApiError.badRequest('Mã giao dịch không thuộc đơn hàng được chọn.');
      }
      const order = await prisma.order.findUnique({ where: { id: orderId } });
      if (!order) throw ApiError.notFound('Không tìm thấy đơn hàng để đối soát');
      if (bankTx.direction !== 'IN') throw ApiError.badRequest('Chỉ giao dịch tiền vào mới gắn với thanh toán đơn hàng');

      if (Number(bankTx.amount) !== Number(order.totalPrice)) {
        throw ApiError.badRequest(
          `Số tiền giao dịch (${Number(bankTx.amount).toLocaleString('vi-VN')}đ) không khớp tổng đơn (${Number(order.totalPrice).toLocaleString('vi-VN')}đ)`
        );
      }

      await PaymentService.processOnlineWebhook({
        orderId: order.id,
        gatewayTransactionId: bankTx.externalId,
        amount: Number(bankTx.amount),
        idempotencyKey: `xgate_${bankTx.externalId}`
      });

      const updated = await saveBankDisposition(bankTx, {
        matchStatus: 'MATCHED',
        matchedEntityType: 'ORDER',
        matchedEntityId: order.id,
        reconcileNote: note?.trim() || `Đối soát thủ công với đơn #${order.orderNumber}`,
        processedAt: new Date()
      });

      await prisma.auditLog.create({
        data: {
          actorId: adminId,
          action: 'BANK_TX_MATCHED_ORDER',
          targetType: 'BANK_TRANSACTION',
          targetId: id,
          afterData: { orderId: order.id, orderNumber: order.orderNumber },
          reason: note?.trim() || 'Đối soát thủ công giao dịch ngân hàng'
        }
      }).catch(() => {});

      return updated;
    }

    if (action === 'LINK_PAYOUT' && payoutId) {
      if (bankTx.matchedEntityType !== 'PAYOUT' || bankTx.matchedEntityId !== payoutId) {
        throw ApiError.badRequest('Mã giao dịch không thuộc yêu cầu rút tiền được chọn.');
      }
      const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
      if (!payout) throw ApiError.notFound('Không tìm thấy yêu cầu rút tiền');
      if (bankTx.direction !== 'OUT') throw ApiError.badRequest('Chỉ giao dịch tiền ra mới liên kết với lệnh rút tiền');
      if (Number(bankTx.amount) !== Number(payout.amount) ||
          (bankTx.receiverAccount && bankTx.receiverAccount !== payout.bankAccountNo)) {
        throw ApiError.badRequest('Số tiền hoặc tài khoản nhận không khớp lệnh rút.');
      }

      const updated = await saveBankDisposition(bankTx, {
        matchStatus: 'MATCHED',
        matchedEntityType: 'PAYOUT',
        matchedEntityId: payout.id,
        reconcileNote: note?.trim() || `Liên kết đối soát với yêu cầu rút #${payout.payoutNumber}`,
        processedAt: new Date()
      });

      await prisma.auditLog.create({
        data: {
          actorId: adminId,
          action: 'BANK_TX_LINKED_PAYOUT',
          targetType: 'BANK_TRANSACTION',
          targetId: id,
          afterData: { payoutId: payout.id, payoutNumber: payout.payoutNumber },
          reason: note?.trim() || 'Liên kết đối soát giao dịch tiền ra với Payout'
        }
      }).catch(() => {});

      return updated;
    }

    throw ApiError.badRequest('Thao tác đối soát không hợp lệ');
  },

  async confirmOrderRefund(adminId, bankTx, orderId, note) {
    const evidence = typeof note === 'string' ? note.trim() : '';
    if (bankTx.direction !== 'OUT' || bankTx.matchedEntityType !== 'ORDER_REFUND' || bankTx.matchedEntityId !== orderId || !evidence) {
      throw ApiError.badRequest('Chọn giao dịch tiền ra và ghi căn cứ đã xác nhận đúng người nhận hoàn tiền.');
    }

    return prisma.$transaction(async (tx) => {
      const [order] = await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
      if (!order) throw ApiError.notFound('Không tìm thấy đơn cần đối soát hoàn tiền.');
      const settlementKey = `refund_paid_${orderId}`;
      const existing = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: settlementKey } });
      if (existing) throw ApiError.conflict('Đơn đã có giao dịch hoàn tiền được xác nhận.');

      const payable = await tx.ledgerEntry.aggregate({
        where: {
          account: { code: 'refund_payable' },
          entryType: 'CREDIT',
          transaction: { orderId, type: 'REFUND_TRANSACTION' }
        },
        _sum: { amount: true }
      });
      const amount = Number(bankTx.amount);
      if (amount <= 0 || amount !== Number(payable._sum.amount)) {
        throw ApiError.badRequest('Số tiền chuyển ra phải khớp toàn bộ khoản hoàn đang chờ chi của đơn.');
      }

      const claimed = await tx.bankTransaction.updateMany({
        where: {
          id: bankTx.id,
          direction: 'OUT',
          matchStatus: { in: ['UNMATCHED', 'AMBIGUOUS', 'AMOUNT_MISMATCH'] },
          matchedEntityType: 'ORDER_REFUND',
          matchedEntityId: orderId
        },
        data: { matchStatus: 'PROCESSED', matchedEntityType: 'ORDER_REFUND', matchedEntityId: orderId, reconcileNote: evidence, processedAt: new Date() }
      });
      if (claimed.count !== 1) throw ApiError.conflict('Giao dịch tiền ra đã được gắn hoặc xử lý.');

      await LedgerService.createDoubleEntryTransaction(tx, {
        orderId, amount, type: 'REFUND_PAID', idempotencyKey: settlementKey,
        description: `Chi hoàn tiền đã đối soát, mã ngân hàng ${bankTx.externalId}`,
        entries: [
          { accountCode: 'refund_payable', accountType: 'REFUND_PAYABLE', entryType: 'DEBIT', amount },
          { accountCode: 'gateway_clearing', accountType: 'GATEWAY_CLEARING', entryType: 'CREDIT', amount }
        ]
      });
      await tx.auditLog.create({ data: {
        actorId: adminId, action: 'BANK_TX_REFUND_CONFIRMED', targetType: 'BANK_TRANSACTION', targetId: bankTx.id,
        afterData: { orderId, amount, externalId: bankTx.externalId }, reason: evidence
      } });
      return tx.bankTransaction.findUnique({ where: { id: bankTx.id } });
    });
  },

  /**
   * Kiểm tra và xác thực thanh toán tức thì cho một đơn hàng cụ thể
   */
  async verifyOrderPayment(orderId) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { listing: true, payments: true }
    });

    if (!order) {
      throw new Error('Không tìm thấy đơn hàng cần xác thực');
    }

    if (order.paymentStatus === 'PAID') {
      return { success: true, verified: true, message: 'Đơn hàng đã được thanh toán trước đó', order };
    }

    // Tra cứu xGate theo mã đơn hàng trong content
    const res = await this.fetchTransactions({
      type: 'in',
      content: order.orderNumber,
      limit: 10
    });

    const transactions = res?.data?.transactions || [];
    const matchedTx = transactions.find(
      (tx) => Number(tx.amount) >= Number(order.totalPrice)
    );

    if (matchedTx) {
      console.log(`[xGate Instant Verify] Found matching payment for Order #${order.orderNumber}`);
      const result = await PaymentService.processOnlineWebhook({
        orderId: order.id,
        gatewayTransactionId: matchedTx.id,
        amount: Number(matchedTx.amount),
        idempotencyKey: `xgate_${matchedTx.id}`
      });
      return { success: true, verified: true, message: 'Thanh toán đã được ghi nhận thành công!', result };
    }

    return {
      success: false,
      verified: false,
      message: 'Chưa tìm thấy giao dịch chuyển khoản phù hợp trên hệ thống ngân hàng BIDV. Vui lòng kiểm tra lại sau 10-30 giây.'
    };
  },

  /**
   * Tìm giao dịch chuyển tiền ra ('out') từ xGate khớp với lệnh rút tiền của đối tác
   */
  async findMatchingPayoutTransfer(payout) {
    const res = await this.fetchTransactions({
      type: 'out',
      limit: 30,
      sort: 'date_desc'
    });

    const transactions = res?.data?.transactions || [];
    const targetAmount = Number(payout.amount);
    const partnerAccount = (payout.partner?.partnerProfile?.bankAccountNumber || payout.partner?.bankAccountNumber || '').trim();

    const matched = transactions.find((tx) => {
      const txAmount = Number(tx.amount);
      const receiverAcc = (tx.receiver_account || '').trim();
      const content = String(tx.content || '').toUpperCase();

      const amountMatches = Math.abs(txAmount - targetAmount) < 1;
      const accountMatches = partnerAccount && receiverAcc.includes(partnerAccount);
      const memoMatches = content.includes(payout.id.slice(0, 8).toUpperCase());

      return (amountMatches && accountMatches) || (amountMatches && memoMatches);
    });

    return matched || null;
  }
};
