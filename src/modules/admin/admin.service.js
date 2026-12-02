import { prisma } from '../../config/database.js';
import { getIO } from '../../config/socket.js';
import { env } from '../../config/env.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { openPartnerSalesWhere } from '../../shared/utils/partnerSales.js';

const ESG_KG_PER_PORTION = 0.85;
const ESG_CO2_PER_KG = 2.5;
const ESG_TREES_CO2_DIVIDER_KG = 10;
const ESG_METHODOLOGY_VERSION = 'esg-v1.1';

export function getVnDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(date));
}

export function getVnMonthKey(date = new Date()) {
  return getVnDateKey(date).slice(0, 7);
}

function normalizeSettingsResponse(feeRule) {
  const metadata = (feeRule?.metadata && typeof feeRule.metadata === 'object') ? feeRule.metadata : {};
  return {
    appName: metadata.appName || 'FoodSaver Vietnam',
    adminEmail: metadata.adminEmail || 'admin@foodsaver.vn',
    supportHotline: metadata.supportHotline || '1900 6868',
    platformFeePercentage: feeRule ? Number(feeRule.percentage) : 10.0,
    minPayoutAmount: metadata.minPayoutAmount !== undefined ? Number(metadata.minPayoutAmount) : 50000,
    maintenanceMode: Boolean(metadata.maintenanceMode),
    partnerWalletAutomation: metadata.partnerWalletAutomation === true,
    version: feeRule?.version ?? 1,
    effectiveFrom: feeRule?.effectiveFrom ? feeRule.effectiveFrom.toISOString() : null,
    updatedBy: feeRule?.updatedBy || null,
    updatedAt: feeRule?.updatedAt ? feeRule.updatedAt.toISOString() : null
  };
}

export const AdminStatsService = {
  /**
   * Read-only lookup for current effective policy (never mutates DB on read).
   */
  async getEffectiveFeeRule(tx = prisma, now = new Date()) {
    return tx.feeRule.findFirst({
      where: {
        isActive: true,
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }]
      },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }]
    });
  },

  async getEffectivePolicy(tx = prisma) {
    const rule = await this.getEffectiveFeeRule(tx);
    return normalizeSettingsResponse(rule);
  },

  async getPublicSettings() {
    const policy = await this.getEffectivePolicy();
    return {
      appName: policy.appName,
      adminEmail: policy.adminEmail,
      supportHotline: policy.supportHotline,
      maintenanceMode: policy.maintenanceMode,
      minPayoutAmount: policy.minPayoutAmount
    };
  },

  /**
   * Tính toán KPI tổng thể cho Dashboard Quản trị (tách biệt GMV / phí nền tảng / khách thanh toán, múi giờ VN, báo lỗi từng khối).
   */
  async getDashboardMetrics() {
    const now = new Date();
    const businessDateVn = getVnDateKey(now);

    const [
      ordersRes,
      ledgerRes,
      usersRes,
      partnersRes,
      listingsRes,
      queuesRes,
      recentRes
    ] = await Promise.allSettled([
      prisma.order.findMany({
        where: { status: 'COMPLETED' },
        select: {
          id: true,
          quantity: true,
          unitPrice: true,
          originalPriceSnapshot: true,
          merchandiseTotal: true,
          shippingFee: true,
          discountAmount: true,
          serviceFee: true,
          totalPrice: true
        }
      }),
      (async () => {
        const account = await prisma.ledgerAccount.findUnique({
          where: { code: 'platform_revenue' }
        });
        if (!account) return { creditTotal: 0, debitTotal: 0, netFee: 0 };
        const entries = await prisma.ledgerEntry.findMany({
          where: { accountId: account.id },
          select: { entryType: true, amount: true }
        });
        let creditTotal = 0;
        let debitTotal = 0;
        for (const e of entries) {
          if (e.entryType === 'CREDIT') creditTotal += Number(e.amount);
          else debitTotal += Number(e.amount);
        }
        return { creditTotal, debitTotal, netFee: creditTotal - debitTotal };
      })(),
      prisma.user.count(),
      Promise.all([
        prisma.partnerProfile.count({ where: { verificationStatus: 'VERIFIED', isSuspended: false } }),
        prisma.partnerProfile.count({ where: { verificationStatus: 'VERIFIED', isSuspended: true } }),
        prisma.partnerProfile.count({ where: { verificationStatus: 'PENDING' } })
      ]),
      prisma.listing.count({
        where: {
          status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
          expiryAt: { gt: now },
          quantity: { gt: 0 },
          hiddenByAdmin: false,
          safetySuspended: false,
          partner: openPartnerSalesWhere()
        }
      }),
      Promise.all([
        prisma.partnerProfile.count({ where: { verificationStatus: 'PENDING' } }),
        prisma.foodSafetyReport.count({ where: { status: { in: ['OPEN', 'REVIEWING'] } } }),
        prisma.payout.count({ where: { status: { in: ['REQUESTED', 'PROCESSING', 'RECONCILING'] } } })
      ]),
      prisma.order.findMany({
        take: 5,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { fullName: true, email: true, avatar: true } },
          listing: { select: { title: true, imageUrls: true } }
        }
      })
    ]);

    const errors = {};

    let gmv = 0;
    let customerPaidTotal = 0;
    let shippingFeeTotal = 0;
    let discountTotal = 0;
    let totalMealsRescued = 0;
    let completedOrdersCount = 0;
    let totalSavedByUsers = 0;
    let missingReferencePriceCount = 0;

    if (ordersRes.status === 'fulfilled') {
      const completedOrders = ordersRes.value;
      completedOrdersCount = completedOrders.length;
      for (const o of completedOrders) {
        const merch = Number(o.merchandiseTotal || 0) > 0
          ? Number(o.merchandiseTotal)
          : Number(o.unitPrice) * o.quantity;
        gmv += merch;
        customerPaidTotal += Number(o.totalPrice || 0);
        shippingFeeTotal += Number(o.shippingFee || 0);
        discountTotal += Number(o.discountAmount || 0);
        totalMealsRescued += o.quantity;
        if (o.originalPriceSnapshot != null) {
          totalSavedByUsers += Math.max(
            0,
            (Number(o.originalPriceSnapshot) - Number(o.unitPrice)) * o.quantity
          );
        } else {
          missingReferencePriceCount += 1;
        }
      }
    } else {
      errors.orders = ordersRes.reason?.message || 'Không thể tải số liệu đơn hoàn tất';
    }

    let platformFeeNet = 0;
    if (ledgerRes.status === 'fulfilled') {
      platformFeeNet = Math.round(ledgerRes.value.netFee);
    } else {
      errors.ledger = ledgerRes.reason?.message || 'Không thể tải số liệu phí nền tảng từ sổ cái';
    }

    let totalUsersCount = 0;
    if (usersRes.status === 'fulfilled') {
      totalUsersCount = usersRes.value;
    } else {
      errors.users = usersRes.reason?.message || 'Không thể tải số lượng người dùng';
    }

    let verifiedPartnersCount = 0;
    let suspendedPartnersCount = 0;
    let pendingPartnersCount = 0;
    if (partnersRes.status === 'fulfilled') {
      [verifiedPartnersCount, suspendedPartnersCount, pendingPartnersCount] = partnersRes.value;
    } else {
      errors.partners = partnersRes.reason?.message || 'Không thể tải thống kê đối tác';
    }

    let activeListingsCount = 0;
    if (listingsRes.status === 'fulfilled') {
      activeListingsCount = listingsRes.value;
    } else {
      errors.listings = listingsRes.reason?.message || 'Không thể tải số lô đang mở bán';
    }

    let openSafetyReportsCount = 0;
    let pendingPayoutsCount = 0;
    if (queuesRes.status === 'fulfilled') {
      [pendingPartnersCount, openSafetyReportsCount, pendingPayoutsCount] = queuesRes.value;
    } else {
      errors.queues = queuesRes.reason?.message || 'Không thể tải hàng chờ duyệt';
    }

    let recentActivity = [];
    if (recentRes.status === 'fulfilled') {
      recentActivity = recentRes.value.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        customerName: o.customer?.fullName || 'Khách hàng',
        customerEmail: o.customer?.email || '',
        listingTitle: o.listing?.title || 'Suất ăn giải cứu',
        listingImage: Array.isArray(o.listing?.imageUrls) ? o.listing.imageUrls[0] ?? null : null,
        amount: Number(o.totalPrice),
        merchandiseTotal: Number(o.merchandiseTotal || Number(o.unitPrice) * o.quantity),
        serviceFee: Number(o.serviceFee || 0),
        shippingFee: Number(o.shippingFee || 0),
        status: o.status,
        createdAt: o.createdAt.toISOString(),
        businessDateVn: getVnDateKey(o.createdAt)
      }));
    } else {
      errors.recentActivity = recentRes.reason?.message || 'Không thể tải hoạt động đơn hàng gần đây';
    }

    return {
      periodLabel: 'Từ trước đến nay',
      businessDateVn,
      timezone: 'Asia/Ho_Chi_Minh',
      asOf: now.toISOString(),
      errors,
      kpi: {
        gmv: Math.round(gmv),
        platformFeeNet,
        customerPaidTotal: Math.round(customerPaidTotal),
        shippingFeeTotal: Math.round(shippingFeeTotal),
        discountTotal: Math.round(discountTotal),
        totalRevenue: Math.round(gmv),
        totalMealsRescued,
        completedOrdersCount,
        totalSavedByUsers: Math.round(totalSavedByUsers),
        missingReferencePriceCount,
        activeListingsCount,
        verifiedPartnersCount,
        suspendedPartnersCount,
        pendingPartnersCount,
        openSafetyReportsCount,
        pendingPayoutsCount,
        totalUsersCount
      },
      recentActivity
    };
  },

  /**
   * Tính toán Báo cáo Môi trường & Xã hội (ESG Impact Reports)
   * Theo ngày hoàn tất (completedAt) múi giờ Việt Nam, dùng snapshot giá tại thời điểm đơn,
   * tách riêng đơn thiếu giá tham chiếu, chỉ làm tròn ở kết quả cuối cùng.
   */
  async getESGReports({ year, fromMonth, toMonth } = {}) {
    const snapshotAt = new Date().toISOString();
    const completedOrders = await prisma.order.findMany({
      where: { status: 'COMPLETED' },
      select: {
        id: true,
        quantity: true,
        unitPrice: true,
        originalPriceSnapshot: true,
        completedAt: true,
        updatedAt: true,
        createdAt: true
      }
    });

    let exactPortions = 0;
    let exactKg = 0;
    let exactCo2 = 0;
    let exactSaved = 0;
    let filteredOrdersCount = 0;
    let missingReferencePriceCount = 0;
    let missingReferencePortions = 0;

    const monthlyTotals = new Map();

    for (const order of completedOrders) {
      const completionDate = order.completedAt || order.updatedAt || order.createdAt;
      const monthKey = getVnMonthKey(completionDate);

      if (year && year !== 'ALL' && !monthKey.startsWith(`${year}-`)) continue;
      if (fromMonth && monthKey < fromMonth) continue;
      if (toMonth && monthKey > toMonth) continue;

      filteredOrdersCount += 1;
      const quantity = Number(order.quantity || 0);
      const kg = quantity * ESG_KG_PER_PORTION;
      const co2 = kg * ESG_CO2_PER_KG;

      let saved = 0;
      let orderMissingRef = 0;
      if (order.originalPriceSnapshot != null) {
        saved = Math.max(0, (Number(order.originalPriceSnapshot) - Number(order.unitPrice)) * quantity);
      } else {
        missingReferencePriceCount += 1;
        missingReferencePortions += quantity;
        orderMissingRef = 1;
      }

      exactPortions += quantity;
      exactKg += kg;
      exactCo2 += co2;
      exactSaved += saved;

      const current = monthlyTotals.get(monthKey) || {
        ordersCount: 0,
        portions: 0,
        kg: 0,
        co2: 0,
        saved: 0,
        missingRefOrders: 0
      };
      monthlyTotals.set(monthKey, {
        ordersCount: current.ordersCount + 1,
        portions: current.portions + quantity,
        kg: current.kg + kg,
        co2: current.co2 + co2,
        saved: current.saved + saved,
        missingRefOrders: current.missingRefOrders + orderMissingRef
      });
    }

    const totalKgRescued = Math.round(exactKg * 100) / 100;
    const totalCo2Avoided = Math.round(exactCo2 * 100) / 100;
    const totalSavedMoney = Math.round(exactSaved);
    const treesEquivalent = Math.round(exactCo2 / ESG_TREES_CO2_DIVIDER_KG);

    const monthlyBreakdown = [...monthlyTotals.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([month, values]) => {
        const roundedCo2 = Math.round(values.co2 * 100) / 100;
        return {
          month,
          ordersCount: values.ordersCount,
          portions: values.portions,
          kg: Math.round(values.kg * 100) / 100,
          co2: roundedCo2,
          treesEquivalent: Math.round(values.co2 / ESG_TREES_CO2_DIVIDER_KG),
          saved: Math.round(values.saved),
          missingReferencePriceCount: values.missingRefOrders
        };
      });

    return {
      snapshotAt,
      timezone: 'Asia/Ho_Chi_Minh',
      filters: {
        year: year || 'ALL',
        fromMonth: fromMonth || null,
        toMonth: toMonth || null
      },
      summary: {
        completedOrdersCount: filteredOrdersCount,
        totalPortions: exactPortions,
        totalKgRescued,
        totalCo2Avoided,
        totalSavedMoney,
        treesEquivalent,
        missingReferencePriceCount,
        missingReferencePortions
      },
      assumptions: {
        version: ESG_METHODOLOGY_VERSION,
        kgPerPortion: ESG_KG_PER_PORTION,
        co2KgPerKg: ESG_CO2_PER_KG,
        treesCo2DividerKg: ESG_TREES_CO2_DIVIDER_KG,
        roundingRule: 'Cộng chính xác ở cấp đơn hàng, chỉ làm tròn 2 chữ số thập phân (kg, CO2e) và làm tròn đồng (VND) khi kết xuất.',
        note: 'Thống kê theo ngày hoàn tất tại Việt Nam (UTC+7). Tiền tiết kiệm dùng giá tham chiếu gốc tại thời điểm đặt đơn.'
      },
      monthlyBreakdown
    };
  },

  /**
   * Xuất báo cáo ESG dạng file CSV đồng nhất kỳ, bộ lọc, đơn vị và thời điểm chốt với màn hình.
   */
  async exportESGReportsCsv(filters = {}) {
    const esg = await this.getESGReports(filters);
    const rows = [
      ['# Báo cáo ESG FoodSaver', `Múi giờ: ${esg.timezone}`, `Chốt lúc: ${esg.snapshotAt}`, `Phiên bản hệ số: ${esg.assumptions.version}`],
      ['Kỳ báo cáo (VN)', 'Đơn hoàn tất', 'Số phần ăn', 'Khối lượng giải cứu (kg)', 'CO2 giảm phát thải (kg CO2e)', 'Cây xanh tương đương', 'Giá trị tiết kiệm (VND)', 'Đơn thiếu giá tham chiếu']
    ];

    for (const item of esg.monthlyBreakdown) {
      rows.push([
        item.month,
        item.ordersCount,
        item.portions,
        item.kg,
        item.co2,
        item.treesEquivalent,
        item.saved,
        item.missingReferencePriceCount
      ]);
    }

    rows.push([]);
    rows.push([
      'TỔNG CỘNG',
      esg.summary.completedOrdersCount,
      esg.summary.totalPortions,
      esg.summary.totalKgRescued,
      esg.summary.totalCo2Avoided,
      esg.summary.treesEquivalent,
      esg.summary.totalSavedMoney,
      esg.summary.missingReferencePriceCount
    ]);

    return '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  },

  /**
   * Lấy cấu hình hệ thống (Read-only, kèm lịch sử phiên bản FeeRule)
   */
  async getSystemSettings() {
    const [activeRule, history] = await Promise.all([
      this.getEffectiveFeeRule(),
      prisma.feeRule.findMany({
        orderBy: { createdAt: 'desc' },
        take: 15
      })
    ]);

    const current = normalizeSettingsResponse(activeRule);

    return {
      ...current,
      history: history.map((r) => ({
        id: r.id,
        name: r.name,
        percentage: Number(r.percentage),
        isActive: r.isActive,
        version: r.version,
        effectiveFrom: r.effectiveFrom.toISOString(),
        effectiveTo: r.effectiveTo ? r.effectiveTo.toISOString() : null,
        updatedBy: r.updatedBy,
        changeReason: r.changeReason,
        minPayoutAmount: r.metadata?.minPayoutAmount ?? 50000,
        maintenanceMode: Boolean(r.metadata?.maintenanceMode),
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString()
      }))
    };
  },

  /**
   * Cập nhật cấu hình hệ thống và tỷ lệ hoa hồng nền tảng (chỉ SYS_ADMIN, có optimistic locking & audit log).
   */
  async updateSystemSettings(actorId, {
    appName,
    adminEmail,
    supportHotline,
    platformFeePercentage,
    minPayoutAmount,
    maintenanceMode,
    partnerWalletAutomation,
    walletPreviewConfirmed,
    changeReason,
    expectedVersion
  } = {}) {
    if (partnerWalletAutomation !== undefined && (
      typeof partnerWalletAutomation !== 'boolean' ||
      typeof changeReason !== 'string' || !changeReason.trim() || changeReason.trim().length > 255 ||
      !Number.isInteger(expectedVersion) ||
      (partnerWalletAutomation && walletPreviewConfirmed !== true)
    )) {
      throw ApiError.badRequest('Vui lòng dùng phiên bản hiện tại, ghi lý do và xác nhận đã xem đối chiếu trước khi bật cấn phí COD.');
    }
    if (platformFeePercentage !== undefined) {
      const p = Number(platformFeePercentage);
      if (!Number.isFinite(p) || p < 0 || p > 50) {
        throw ApiError.badRequest('Tỷ lệ phí nền tảng phải nằm trong khoảng 0% đến 50%');
      }
    }

    if (minPayoutAmount !== undefined) {
      const mp = Number(minPayoutAmount);
      if (!Number.isFinite(mp) || mp < 10000) {
        throw ApiError.badRequest('Ngưỡng rút tiền tối thiểu không được dưới 10.000đ');
      }
    }

    if (adminEmail !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(adminEmail).trim())) {
      throw ApiError.badRequest('Email quản trị viên không hợp lệ');
    }

    const updatedRule = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const currentRule = await this.getEffectiveFeeRule(tx, now);

      if (currentRule && expectedVersion !== undefined && Number(expectedVersion) !== Number(currentRule.version)) {
        throw ApiError.conflict(
          `Cấu hình hệ thống đã được cập nhật ở phiên bản v${currentRule.version}. Vui lòng tải lại để tránh ghi đè.`
        );
      }

      const beforeData = normalizeSettingsResponse(currentRule);
      const existingMeta = (currentRule?.metadata && typeof currentRule.metadata === 'object') ? currentRule.metadata : {};
      const nextPercentage = platformFeePercentage !== undefined
        ? Number(platformFeePercentage)
        : (currentRule ? Number(currentRule.percentage) : 10.0);

      const updatedMetadata = {
        ...existingMeta,
        ...(appName !== undefined ? { appName: String(appName).trim() } : {}),
        ...(adminEmail !== undefined ? { adminEmail: String(adminEmail).trim() } : {}),
        ...(supportHotline !== undefined ? { supportHotline: String(supportHotline).trim() } : {}),
        ...(minPayoutAmount !== undefined ? { minPayoutAmount: Number(minPayoutAmount) } : {}),
        ...(maintenanceMode !== undefined ? { maintenanceMode: Boolean(maintenanceMode) } : {}),
        ...(partnerWalletAutomation !== undefined ? { partnerWalletAutomation } : {})
      };

      const percentageChanged = !currentRule || Math.abs(Number(currentRule.percentage) - nextPercentage) > 1e-6;
      const reasonText = changeReason ? String(changeReason).trim() : 'Cập nhật cấu hình hệ thống';
      let savedRule;

      if (percentageChanged) {
        if (currentRule) {
          const deactivated = await tx.feeRule.updateMany({
            where: { id: currentRule.id, version: currentRule.version, isActive: true },
            data: { isActive: false, effectiveTo: now }
          });
          if (deactivated.count !== 1) {
            throw ApiError.conflict('Cấu hình vừa thay đổi đồng thời. Vui lòng tải lại.');
          }
        }
        savedRule = await tx.feeRule.create({
          data: {
            name: `Phí dịch vụ nền tảng (${nextPercentage}%)`,
            feeType: 'PERCENTAGE',
            percentage: nextPercentage,
            isActive: true,
            effectiveFrom: now,
            updatedBy: actorId,
            changeReason: reasonText,
            version: (currentRule?.version || 0) + 1,
            metadata: updatedMetadata
          }
        });
      } else {
        const claimed = await tx.feeRule.updateMany({
          where: { id: currentRule.id, version: currentRule.version },
          data: {
            metadata: updatedMetadata,
            updatedBy: actorId,
            changeReason: reasonText,
            version: { increment: 1 }
          }
        });
        if (claimed.count !== 1) {
          throw ApiError.conflict('Cấu hình vừa thay đổi đồng thời. Vui lòng tải lại.');
        }
        savedRule = await tx.feeRule.findUnique({ where: { id: currentRule.id } });
      }

      const afterData = normalizeSettingsResponse(savedRule);

      if (actorId) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'SYSTEM_SETTINGS_UPDATED',
            targetType: 'FEE_RULE',
            targetId: savedRule.id,
            beforeData,
            afterData,
            reason: reasonText,
            metadata: { before: beforeData, after: afterData, reason: reasonText }
          }
        });
      }

      return savedRule;
    });

    return this.getSystemSettings().then((full) => ({
      ...normalizeSettingsResponse(updatedRule),
      history: full.history
    }));
  },

  /**
   * Kiểm tra sức khỏe thực tế của các dịch vụ hệ thống (không tự tô xanh giả tạo, không lộ secrets)
   */
  async getSystemHealth() {
    const observedAt = new Date().toISOString();
    const services = [];

    // 1. Express API
    services.push({
      key: 'api',
      name: 'Backend Express Server',
      status: 'HEALTHY',
      statusLabel: 'Hoạt động',
      latencyMs: 0,
      observedAt,
      message: `API đang phản hồi bình thường (Uptime: ${Math.round(process.uptime())}s)`,
      impactedCapabilities: []
    });

    // 2. MySQL via Prisma
    const dbStart = Date.now();
    try {
      await prisma.$queryRaw`SELECT 1`;
      services.push({
        key: 'database',
        name: 'MySQL 8.0 Database (Prisma)',
        status: 'HEALTHY',
        statusLabel: 'Hoạt động',
        latencyMs: Date.now() - dbStart,
        observedAt,
        message: 'Kết nối và truy vấn MySQL thành công.',
        impactedCapabilities: []
      });
    } catch {
      services.push({
        key: 'database',
        name: 'MySQL 8.0 Database (Prisma)',
        status: 'UNAVAILABLE',
        statusLabel: 'Không sẵn sàng',
        latencyMs: Date.now() - dbStart,
        observedAt,
        message: 'Không thể truy vấn cơ sở dữ liệu MySQL.',
        impactedCapabilities: [
          'Người dùng chưa thể đặt đơn mới',
          'Không thể cập nhật tồn kho, đối soát ví hoặc duyệt hồ sơ'
        ]
      });
    }

    // 3. Socket.IO Realtime
    const io = getIO();
    if (io) {
      services.push({
        key: 'socket',
        name: 'Socket.IO Realtime',
        status: 'HEALTHY',
        statusLabel: 'Hoạt động',
        latencyMs: 0,
        observedAt,
        message: `Đang mở kết nối realtime (${io.engine?.clientsCount ?? 0} client đang kết nối).`,
        impactedCapabilities: []
      });
    } else {
      services.push({
        key: 'socket',
        name: 'Socket.IO Realtime',
        status: 'UNAVAILABLE',
        statusLabel: 'Không sẵn sàng',
        latencyMs: null,
        observedAt,
        message: 'Socket.IO instance chưa được khởi tạo trên tiến trình hiện tại.',
        impactedCapabilities: [
          'Thông báo đơn hàng mới, cập nhật bàn giao và thương lượng phí ship không đẩy tức thời'
        ]
      });
    }

    // 4. AI Decision Engine (JEV + rule fallback)
    if (process.env.FORCE_AI_OFFLINE === 'true' || !env.jev?.apiKey || !env.jev?.apiUrl) {
      services.push({
        key: 'ai',
        name: 'AI Decision Engine (JEV)',
        status: 'DEGRADED',
        statusLabel: 'Suy giảm (Gợi ý theo quy tắc)',
        latencyMs: null,
        observedAt,
        message: 'Chưa kết nối JEV API — hệ thống tự động dùng gợi ý theo quy tắc dự phòng (rule-fallback-v1).',
        impactedCapabilities: [
          'Gợi ý và chấm điểm rủi ro cứu tồn đang chạy bằng quy tắc định lượng thay cho mô hình AI từ xa'
        ]
      });
    } else {
      const aiStart = Date.now();
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2000);
        const res = await fetch(env.jev.apiUrl, {
          method: 'OPTIONS',
          signal: controller.signal
        });
        clearTimeout(timeoutId);
        const latencyMs = Date.now() - aiStart;
        if (res.status < 500) {
          services.push({
            key: 'ai',
            name: 'AI Decision Engine (JEV)',
            status: 'HEALTHY',
            statusLabel: 'Hoạt động',
            latencyMs,
            observedAt,
            message: `Cổng JEV phản hồi HTTP ${res.status}.`,
            impactedCapabilities: []
          });
        } else {
          services.push({
            key: 'ai',
            name: 'AI Decision Engine (JEV)',
            status: 'DEGRADED',
            statusLabel: 'Suy giảm (Gợi ý theo quy tắc)',
            latencyMs,
            observedAt,
            message: `Cổng JEV trả về HTTP ${res.status} — đang dùng gợi ý theo quy tắc.`,
            impactedCapabilities: ['Chấm điểm AI dùng quy tắc dự phòng']
          });
        }
      } catch {
        services.push({
          key: 'ai',
          name: 'AI Decision Engine (JEV)',
          status: 'DEGRADED',
          statusLabel: 'Suy giảm (Gợi ý theo quy tắc)',
          latencyMs: Date.now() - aiStart,
          observedAt,
          message: 'Không kết nối được cổng JEV trong 2 giây — đang dùng gợi ý theo quy tắc dự phòng.',
          impactedCapabilities: ['Chấm điểm AI và tư vấn cứu tồn dùng quy tắc dự phòng']
        });
      }
    }

    const overallStatus = services.some((s) => s.status === 'UNAVAILABLE')
      ? 'UNAVAILABLE'
      : services.some((s) => s.status === 'DEGRADED')
      ? 'DEGRADED'
      : services.some((s) => s.status === 'UNMEASURED')
      ? 'UNMEASURED'
      : 'HEALTHY';

    return {
      overallStatus,
      observedAt,
      uptimeSeconds: Math.round(process.uptime()),
      services
    };
  },

  /**
   * Tra cứu danh sách đơn cho Admin
   */
  async searchAdminOrders({ search, status, page = 1, limit = 15 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 15));
    const where = {};
    if (status && status !== 'ALL') where.status = status;
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { orderNumber: { contains: q } },
        { id: { contains: q } },
        { customer: { fullName: { contains: q } } },
        { customer: { email: { contains: q } } },
        { listing: { title: { contains: q } } },
        { listing: { partner: { businessName: { contains: q } } } }
      ];
    }

    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, fullName: true, email: true, phone: true } },
          listing: {
            select: {
              id: true,
              title: true,
              partner: { select: { id: true, businessName: true } }
            }
          }
        }
      })
    ]);

    return {
      orders: orders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        paymentStatus: o.paymentStatus,
        paymentMethod: o.paymentMethod,
        quantity: o.quantity,
        merchandiseTotal: Number(o.merchandiseTotal || Number(o.unitPrice) * o.quantity),
        serviceFee: Number(o.serviceFee || 0),
        shippingFee: Number(o.shippingFee || 0),
        discountAmount: Number(o.discountAmount || 0),
        totalPrice: Number(o.totalPrice),
        customer: o.customer,
        listingTitle: o.listing?.title || '',
        partnerName: o.listing?.partner?.businessName || '',
        createdAt: o.createdAt.toISOString(),
        completedAt: o.completedAt ? o.completedAt.toISOString() : null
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
   * Dòng thời gian hợp nhất của 1 đơn hàng: đơn, giữ chỗ, thanh toán, bàn giao, sự cố ATTP,
   * quy nguồn và bút toán thực tế trong Sổ cái kép.
   */
  async getOrderTimeline(idOrOrderNumber) {
    const order = await prisma.order.findFirst({
      where: {
        OR: [{ id: idOrOrderNumber }, { orderNumber: idOrOrderNumber }]
      },
      include: {
        customer: { select: { id: true, fullName: true, email: true, phone: true, status: true } },
        listing: {
          select: {
            id: true,
            title: true,
            imageUrls: true,
            status: true,
            hiddenByAdmin: true,
            safetySuspended: true,
            partner: {
              select: {
                id: true,
                businessName: true,
                verificationStatus: true,
                isSuspended: true,
                phone: true
              }
            }
          }
        },
        reservations: { orderBy: { createdAt: 'asc' } },
        payments: { orderBy: { createdAt: 'asc' } },
        history: { orderBy: { createdAt: 'asc' } },
        foodSafetyReports: { orderBy: { createdAt: 'asc' } },
        attribution: true
      }
    });

    if (!order) {
      throw ApiError.notFound('Không tìm thấy đơn hàng yêu cầu');
    }

    const [ledgerTransactions, bankTransactions, auditLogs] = await Promise.all([
      prisma.ledgerTransaction.findMany({
        where: { orderId: order.id },
        orderBy: { createdAt: 'asc' },
        include: {
          entries: {
            include: {
              account: { select: { code: true, type: true, name: true } }
            }
          }
        }
      }),
      prisma.bankTransaction.findMany({
        where: { matchedEntityType: { in: ['ORDER', 'ORDER_REFUND'] }, matchedEntityId: order.id },
        orderBy: { transactionDate: 'asc' }
      }),
      prisma.auditLog.findMany({
        where: {
          OR: [
            { targetType: 'ORDER', targetId: order.id },
            { targetType: 'LISTING', targetId: order.listingId },
            ...(order.listing?.partner?.id ? [{ targetType: 'PARTNER', targetId: order.listing.partner.id }] : [])
          ]
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
        include: { actor: { select: { id: true, fullName: true, email: true, role: true } } }
      })
    ]);

    return {
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        reservationStatus: order.reservationStatus,
        fulfillmentType: order.fulfillmentType,
        quantity: order.quantity,
        unitPrice: Number(order.unitPrice),
        originalPriceSnapshot: order.originalPriceSnapshot != null ? Number(order.originalPriceSnapshot) : null,
        merchandiseTotal: Number(order.merchandiseTotal || Number(order.unitPrice) * order.quantity),
        serviceFee: Number(order.serviceFee || 0),
        serviceFeePercentage: Number(order.serviceFeePercentage || 0),
        shippingFee: Number(order.shippingFee || 0),
        discountCode: order.discountCode || null,
        discountAmount: Number(order.discountAmount || 0),
        totalPrice: Number(order.totalPrice),
        pickupTimeWindow: order.pickupTimeWindow,
        cancellationReason: order.cancellationReason,
        handedOverAt: order.handedOverAt ? order.handedOverAt.toISOString() : null,
        completedAt: order.completedAt ? order.completedAt.toISOString() : null,
        disputedAt: order.disputedAt ? order.disputedAt.toISOString() : null,
        createdAt: order.createdAt.toISOString()
      },
      customer: order.customer,
      listing: order.listing,
      partner: order.listing?.partner || null,
      reservations: order.reservations.map((r) => ({
        id: r.id,
        quantity: r.quantity,
        status: r.status,
        expiresAt: r.expiresAt.toISOString(),
        releasedAt: r.releasedAt ? r.releasedAt.toISOString() : null,
        note: r.note,
        createdAt: r.createdAt.toISOString()
      })),
      payments: order.payments.map((p) => ({
        id: p.id,
        amount: Number(p.amount),
        method: p.method,
        status: p.status,
        gatewayTransactionId: p.gatewayTransactionId,
        paidAt: p.paidAt ? p.paidAt.toISOString() : null,
        refundedAt: p.refundedAt ? p.refundedAt.toISOString() : null,
        createdAt: p.createdAt.toISOString()
      })),
      statusHistory: order.history.map((h) => ({
        id: h.id,
        oldStatus: h.oldStatus,
        newStatus: h.newStatus,
        changedBy: h.changedBy,
        note: h.note,
        createdAt: h.createdAt.toISOString()
      })),
      safetyReports: order.foodSafetyReports.map((s) => ({
        id: s.id,
        reportNumber: s.reportNumber,
        issueType: s.issueType,
        status: s.status,
        customerMessage: s.customerMessage || s.resolution,
        notificationStatus: s.notificationStatus,
        createdAt: s.createdAt.toISOString(),
        resolvedAt: s.resolvedAt ? s.resolvedAt.toISOString() : null
      })),
      attribution: order.attribution,
      bankTransactions: bankTransactions.map((b) => ({
        id: b.id,
        externalId: b.externalId,
        direction: b.direction,
        amount: Number(b.amount),
        matchStatus: b.matchStatus,
        transactionDate: b.transactionDate.toISOString()
      })),
      ledgerTransactions: ledgerTransactions.map((tx) => ({
        id: tx.id,
        transactionNo: tx.transactionNo,
        type: tx.type,
        amount: Number(tx.amount),
        description: tx.description,
        createdAt: tx.createdAt.toISOString(),
        entries: tx.entries.map((e) => ({
          id: e.id,
          entryType: e.entryType,
          amount: Number(e.amount),
          accountCode: e.account?.code,
          accountType: e.account?.type,
          accountName: e.account?.name
        }))
      })),
      auditLogs: auditLogs.map((a) => ({
        id: a.id,
        action: a.action,
        targetType: a.targetType,
        targetId: a.targetId,
        reason: a.reason,
        actor: a.actor,
        createdAt: a.createdAt.toISOString()
      }))
    };
  }
};
