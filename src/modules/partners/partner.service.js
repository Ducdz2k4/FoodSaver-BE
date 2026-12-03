import ngeohash from 'ngeohash';
import { prisma } from '../../config/database.js';
import { ApiError } from '../../shared/utils/apiError.js';
import { blocksAllSales } from '../../shared/utils/partnerSales.js';

function normalizeBranchInputs(data) {
  const rawBranches = Array.isArray(data.branches) && data.branches.length > 0
    ? data.branches
    : [
        {
          branchName: `${data.businessName} - Cơ sở chính`,
          phone: data.phone,
          address: data.address,
          lat: data.lat,
          lng: data.lng,
          businessLicenseUrl: null,
          foodSafetyCertUrl: null,
          isHeadquarters: true,
          isOpen: true
        }
      ];

  let hasHq = rawBranches.some((b) => b.isHeadquarters);
  return rawBranches.map((b, idx) => {
    const lat = Number(b.lat);
    const lng = Number(b.lng);
    const isHq = hasHq ? Boolean(b.isHeadquarters) : idx === 0;
    if (!hasHq && idx === 0) hasHq = true;
    return {
      branchName: String(b.branchName || '').trim() || `${data.businessName} - Chi nhánh ${idx + 1}`,
      phone: String(b.phone || data.phone).trim(),
      address: String(b.address || data.address).trim(),
      lat,
      lng,
      geohash: ngeohash.encode(lat, lng, 7),
      businessLicenseUrl: b.businessLicenseUrl || null,
      foodSafetyCertUrl: b.foodSafetyCertUrl || null,
      isHeadquarters: isHq,
      isOpen: b.isOpen !== undefined ? Boolean(b.isOpen) : true,
      isActive: true
    };
  });
}

export const PartnerService = {
  /**
   * Nộp hoặc cập nhật lại hồ sơ đối tác F&B (hỗ trợ đa chi nhánh)
   */
  async applyPartner(userId, data) {
    const applicant = await prisma.user.findUnique({
      where: { id: userId },
      select: { emailVerified: true }
    });

    if (!applicant?.emailVerified) {
      throw ApiError.forbidden('Vui lòng xác thực email trước khi gửi hồ sơ đối tác');
    }

    const normalizedBranches = normalizeBranchInputs(data);
    const primaryBranch = normalizedBranches.find((b) => b.isHeadquarters) || normalizedBranches[0];
    const geohash = primaryBranch.geohash;

    const existingProfile = await prisma.partnerProfile.findUnique({
      where: { userId }
    });

    if (existingProfile) {
      if (existingProfile.verificationStatus === 'VERIFIED') {
        throw ApiError.badRequest('Tài khoản của bạn đã là đối tác kinh doanh được xác thực');
      }

      if (existingProfile.verificationStatus === 'PENDING') {
        throw ApiError.badRequest('Hồ sơ của bạn đang trong tiến trình thẩm định, vui lòng chờ kết quả');
      }

      // Nếu bị REJECTED trước đó -> mở một lần xét mới, giữ lịch sử kết luận trước
      return prisma.$transaction(async (tx) => {
        const nextVersion = (existingProfile.version || 1) + 1;
        const now = new Date();
        const updated = await tx.partnerProfile.update({
          where: { userId },
          data: {
            businessName: data.businessName,
            businessLicenseNo: data.businessLicenseNo,
            businessLicenseUrl: data.businessLicenseUrl,
            foodSafetyCertUrl: data.foodSafetyCertUrl,
            businessType: data.businessType,
            ...(data.customBusinessType
              ? { metadata: { ...(existingProfile.metadata || {}), customBusinessType: data.customBusinessType } }
              : {}),
            address: primaryBranch.address,
            lat: primaryBranch.lat,
            lng: primaryBranch.lng,
            geohash,
            phone: primaryBranch.phone,
            verificationStatus: 'PENDING',
            rejectionReason: null,
            verifiedBy: null,
            verifiedAt: null,
            version: nextVersion,
            lastSubmittedAt: now,
            resubmissionCount: { increment: 1 }
          }
        });

        await tx.partnerBranch.deleteMany({ where: { partnerId: updated.id } });
        await tx.partnerBranch.createMany({
          data: normalizedBranches.map((b) => ({
            ...b,
            partnerId: updated.id
          }))
        });

        await tx.partnerVerificationHistory.create({
          data: {
            partnerId: updated.id,
            version: nextVersion,
            action: 'RESUBMITTED',
            actorId: userId,
            reason: 'Đối tác cập nhật hồ sơ và nộp lại thẩm định',
            documentsSnapshot: {
              businessName: data.businessName,
              businessLicenseNo: data.businessLicenseNo,
              businessLicenseUrl: data.businessLicenseUrl,
              foodSafetyCertUrl: data.foodSafetyCertUrl,
              address: primaryBranch.address,
              branchesCount: normalizedBranches.length,
              branches: normalizedBranches
            }
          }
        });

        return tx.partnerProfile.findUnique({
          where: { id: updated.id },
          include: { branches: { orderBy: [{ isHeadquarters: 'desc' }, { createdAt: 'asc' }] } }
        });
      });
    }

    return prisma.$transaction(async (tx) => {
      const now = new Date();
      const created = await tx.partnerProfile.create({
        data: {
          userId,
          businessName: data.businessName,
          businessLicenseNo: data.businessLicenseNo,
          businessLicenseUrl: data.businessLicenseUrl,
          foodSafetyCertUrl: data.foodSafetyCertUrl,
          businessType: data.businessType,
          ...(data.customBusinessType
            ? { metadata: { customBusinessType: data.customBusinessType } }
            : {}),
          address: primaryBranch.address,
          lat: primaryBranch.lat,
          lng: primaryBranch.lng,
          geohash,
          phone: primaryBranch.phone,
          verificationStatus: 'PENDING',
          version: 1,
          submittedAt: now,
          lastSubmittedAt: now,
          resubmissionCount: 0
        }
      });

      await tx.partnerBranch.createMany({
        data: normalizedBranches.map((b) => ({
          ...b,
          partnerId: created.id
        }))
      });

      await tx.partnerVerificationHistory.create({
        data: {
          partnerId: created.id,
          version: 1,
          action: 'SUBMITTED',
          actorId: userId,
          reason: 'Nộp hồ sơ đăng ký đối tác lần đầu',
          documentsSnapshot: {
            businessName: data.businessName,
            businessLicenseNo: data.businessLicenseNo,
            businessLicenseUrl: data.businessLicenseUrl,
            foodSafetyCertUrl: data.foodSafetyCertUrl,
            address: primaryBranch.address,
            branchesCount: normalizedBranches.length,
            branches: normalizedBranches
          }
        }
      });

      return tx.partnerProfile.findUnique({
        where: { id: created.id },
        include: { branches: { orderBy: [{ isHeadquarters: 'desc' }, { createdAt: 'asc' }] } }
      });
    });
  },

  /**
   * Lấy thông tin hồ sơ đối tác của user hiện tại (kèm lịch sử xét duyệt & tình trạng hậu kiểm)
   */
  async getMyPartnerProfile(userId) {
    const profile = await prisma.partnerProfile.findUnique({
      where: { userId },
      include: {
        branches: {
          where: { isActive: true },
          orderBy: [{ isHeadquarters: 'desc' }, { createdAt: 'asc' }]
        },
        verificationHistory: {
          orderBy: { createdAt: 'desc' },
          take: 10
        }
      }
    });

    if (!profile) {
      return {
        verificationStatus: 'NONE'
      };
    }

    const activeOpenOrdersCount = await prisma.order.count({
      where: {
        listing: { partnerId: profile.id },
        status: { in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER'] }
      }
    });

    return {
      ...profile,
      activeOpenOrdersCount
    };
  },

  /**
   * Admin: Lấy danh sách hồ sơ đối tác (hỗ trợ filter status, hậu kiểm suspended, tìm kiếm)
   */
  async getPartners({ status, suspended, search } = {}) {
    const where = {};
    if (status && ['PENDING', 'VERIFIED', 'REJECTED'].includes(status)) {
      where.verificationStatus = status;
    }
    if (suspended === 'true' || suspended === true) {
      where.isSuspended = true;
    } else if (suspended === 'false' || suspended === false) {
      where.isSuspended = false;
    }
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { businessName: { contains: q } },
        { businessLicenseNo: { contains: q } },
        { address: { contains: q } },
        { user: { email: { contains: q } } }
      ];
    }

    const [partners, pendingCount, verifiedCount, rejectedCount, suspendedCount] = await Promise.all([
      prisma.partnerProfile.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              fullName: true,
              phone: true,
              avatar: true,
              createdAt: true
            }
          },
          verificationHistory: {
            orderBy: { createdAt: 'desc' },
            take: 10
          },
          branches: {
            where: { isActive: true },
            orderBy: [{ isHeadquarters: 'desc' }, { createdAt: 'asc' }]
          }
        },
        orderBy: [{ verificationStatus: 'asc' }, { updatedAt: 'desc' }]
      }),
      prisma.partnerProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.partnerProfile.count({ where: { verificationStatus: 'VERIFIED' } }),
      prisma.partnerProfile.count({ where: { verificationStatus: 'REJECTED' } }),
      prisma.partnerProfile.count({ where: { isSuspended: true } })
    ]);

    const partnerIds = partners.map((p) => p.id);
    const activeOrdersMap = new Map();
    const blockedListingsMap = new Map();

    if (partnerIds.length > 0) {
      const [openOrders, blockedListings] = await Promise.all([
        prisma.order.findMany({
          where: {
            listing: { partnerId: { in: partnerIds } },
            status: { in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER'] }
          },
          select: {
            id: true,
            orderNumber: true,
            status: true,
            totalPrice: true,
            listing: { select: { partnerId: true } }
          }
        }),
        prisma.listing.findMany({
          where: {
            partnerId: { in: partnerIds },
            OR: [{ hiddenByAdmin: true }, { safetySuspended: true }]
          },
          select: { id: true, partnerId: true, title: true, hiddenByAdmin: true, safetySuspended: true }
        })
      ]);

      for (const o of openOrders) {
        const pid = o.listing?.partnerId;
        if (!pid) continue;
        if (!activeOrdersMap.has(pid)) activeOrdersMap.set(pid, []);
        activeOrdersMap.get(pid).push({
          id: o.id,
          orderNumber: o.orderNumber,
          status: o.status,
          totalPrice: Number(o.totalPrice)
        });
      }

      for (const l of blockedListings) {
        if (!blockedListingsMap.has(l.partnerId)) blockedListingsMap.set(l.partnerId, []);
        blockedListingsMap.get(l.partnerId).push(l);
      }
    }

    const enriched = partners.map((p) => {
      const openOrders = activeOrdersMap.get(p.id) || [];
      const blockedListings = blockedListingsMap.get(p.id) || [];
      return {
        ...p,
        activeOpenOrdersCount: openOrders.length,
        activeOpenOrders: openOrders.slice(0, 10),
        blockedListingsCount: blockedListings.length,
        blockedListings
      };
    });

    return {
      partners: enriched,
      meta: {
        counts: {
          total: pendingCount + verifiedCount + rejectedCount,
          pending: pendingCount,
          verified: verifiedCount,
          rejected: rejectedCount,
          suspended: suspendedCount
        }
      }
    };
  },

  /**
   * Admin: Lấy danh sách hồ sơ đối tác đang chờ thẩm định
   */
  async getPendingPartners() {
    const res = await this.getPartners({ status: 'PENDING' });
    return res.partners;
  },

  /**
   * Admin: Phê duyệt hoặc từ chối hồ sơ đối tác F&B (kiểm tra phiên bản hồ sơ, lưu lịch sử & audit log)
   */
  async verifyPartner(partnerId, adminId, { status, rejectionReason, requiredFixFields, expectedVersion }) {
    let existing = await prisma.partnerProfile.findUnique({
      where: { id: partnerId }
    });

    if (!existing) {
      existing = await prisma.partnerProfile.findUnique({
        where: { userId: partnerId }
      });
    }

    if (!existing) {
      throw ApiError.notFound('Không tìm thấy hồ sơ đối tác yêu cầu');
    }

    if (status === 'REJECTED' && (!rejectionReason || !rejectionReason.trim())) {
      throw ApiError.badRequest('Vui lòng nêu rõ lý do từ chối hồ sơ đối tác');
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : existing.version;
    const now = new Date();
    const fixList = Array.isArray(requiredFixFields) ? requiredFixFields.filter(Boolean) : [];

    const updatedProfile = await prisma.$transaction(async (tx) => {
      const claimed = await tx.partnerProfile.updateMany({
        where: { id: existing.id, version: versionToCheck },
        data: {
          verificationStatus: status,
          rejectionReason: status === 'REJECTED' ? rejectionReason.trim() : null,
          verifiedBy: adminId,
          verifiedAt: now,
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict(
          'Hồ sơ đối tác đã thay đổi sang phiên bản mới (do đối tác vừa bổ sung chứng từ hoặc quản trị viên khác đã kết luận). Vui lòng tải lại để xem bản mới nhất.'
        );
      }

      const fresh = await tx.partnerProfile.findUnique({ where: { id: existing.id } });

      await tx.partnerVerificationHistory.create({
        data: {
          partnerId: existing.id,
          version: fresh.version,
          action: status,
          actorId: adminId,
          reason: status === 'REJECTED' ? rejectionReason.trim() : 'Hồ sơ đạt chuẩn pháp lý & ATTP',
          requiredFixFields: fixList.length > 0 ? fixList : null,
          documentsSnapshot: {
            businessName: fresh.businessName,
            businessLicenseNo: fresh.businessLicenseNo,
            businessLicenseUrl: fresh.businessLicenseUrl,
            foodSafetyCertUrl: fresh.foodSafetyCertUrl,
            address: fresh.address
          }
        }
      });

      await tx.auditLog.create({
        data: {
          actorId: adminId,
          action: status === 'VERIFIED' ? 'PARTNER_VERIFIED' : 'PARTNER_REJECTED',
          targetType: 'PARTNER',
          targetId: existing.id,
          beforeData: {
            verificationStatus: existing.verificationStatus,
            version: existing.version
          },
          afterData: {
            verificationStatus: fresh.verificationStatus,
            version: fresh.version,
            requiredFixFields: fixList
          },
          reason: status === 'REJECTED' ? rejectionReason.trim() : 'Phê duyệt hồ sơ đối tác'
        }
      }).catch(() => {});

      const fixHint = fixList.length > 0 ? ` Các mục cần bổ sung: ${fixList.join(', ')}.` : '';
      await tx.notification.create({
        data: {
          userId: fresh.userId,
          type: status === 'VERIFIED' ? 'PARTNER_VERIFIED' : 'PARTNER_REJECTED',
          title:
            status === 'VERIFIED'
              ? 'Hồ sơ đối tác đã được phê duyệt!'
              : 'Hồ sơ đối tác cần bổ sung / bị từ chối xét duyệt',
          message:
            status === 'VERIFIED'
              ? 'Chúc mừng! Cơ sở của bạn đã được xác thực an toàn vệ sinh thực phẩm. Bạn có thể bắt đầu đăng bán thực phẩm cứu trợ ngay.'
              : `Hồ sơ bị từ chối với lý do: "${rejectionReason.trim()}".${fixHint} Bạn có thể chỉnh sửa và nộp lại hồ sơ bất kỳ lúc nào.`,
          payload: {
            partnerId: fresh.id,
            actionUrl: status === 'VERIFIED' ? '/partner/dashboard' : '/partner/apply/pending',
            requiredFixFields: fixList
          }
        }
      });

      return fresh;
    });

    return updatedProfile;
  },

  /**
   * Hậu kiểm: Tạm đình chỉ quyền bán của quán đã xác minh (tách khỏi verificationStatus)
   */
  async suspendPartner(partnerId, actor, { reason, scope = 'ALL_SALES', canRestoreRole = 'ADMIN', expectedVersion } = {}) {
    if (!reason || !reason.trim()) {
      throw ApiError.badRequest('Vui lòng nêu rõ lý do tạm đình chỉ quyền bán');
    }

    const existing = await prisma.partnerProfile.findUnique({ where: { id: partnerId } });
    if (!existing) {
      throw ApiError.notFound('Không tìm thấy hồ sơ đối tác');
    }
    if (existing.verificationStatus !== 'VERIFIED') {
      throw ApiError.badRequest('Chỉ có thể tạm đình chỉ hậu kiểm đối với cơ sở đã xác thực (VERIFIED)');
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : existing.version;
    const now = new Date();

    const result = await prisma.$transaction(async (tx) => {
      const claimed = await tx.partnerProfile.updateMany({
        where: { id: existing.id, version: versionToCheck },
        data: {
          isSuspended: true,
          suspendedReason: reason.trim(),
          suspendedScope: scope,
          suspendedBy: actor.id,
          suspendedAt: now,
          canRestoreBy: canRestoreRole,
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict('Hồ sơ quán vừa được cập nhật bởi thao tác khác. Vui lòng tải lại.');
      }

      const fresh = await tx.partnerProfile.findUnique({ where: { id: existing.id } });

      await tx.partnerVerificationHistory.create({
        data: {
          partnerId: existing.id,
          version: fresh.version,
          action: 'SUSPENDED',
          actorId: actor.id,
          reason: `[${scope}] ${reason.trim()}`
        }
      });

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'PARTNER_SUSPENDED',
          targetType: 'PARTNER',
          targetId: existing.id,
          beforeData: { isSuspended: existing.isSuspended, version: existing.version },
          afterData: { isSuspended: true, suspendedScope: scope, canRestoreBy: canRestoreRole, version: fresh.version },
          reason: reason.trim()
        }
      }).catch(() => {});

      await tx.notification.create({
        data: {
          userId: fresh.userId,
          type: 'SYSTEM',
          title: 'Cửa hàng bị tạm đình chỉ quyền bán sau hậu kiểm',
          message: `Cơ sở "${fresh.businessName}" đang tạm ngừng nhận bán mới (Phạm vi: ${scope}). Lý do: ${reason.trim()}. Bạn vẫn có thể xem kết luận và đối soát tiền đã phát sinh tại Partner Center.`,
          payload: {
            partnerId: fresh.id,
            scope,
            actionUrl: '/partner/apply/pending'
          }
        }
      });

      return fresh;
    });

    const activeOpenOrders = await prisma.order.findMany({
      where: {
        listing: { partnerId: existing.id },
        status: { in: ['PENDING', 'AWAITING_PAYMENT', 'PAID', 'ACCEPTED', 'PREPARING', 'READY', 'HANDED_OVER'] }
      },
      select: { id: true, orderNumber: true, status: true, totalPrice: true, createdAt: true }
    });

    return {
      partner: result,
      activeOpenOrdersCount: activeOpenOrders.length,
      activeOpenOrders
    };
  },

  /**
   * Hậu kiểm: Khôi phục quyền bán cho quán (kiểm tra người có quyền khôi phục & liệt kê lô còn bị khóa riêng)
   */
  async restorePartner(partnerId, actor, { reason, expectedVersion } = {}) {
    const existing = await prisma.partnerProfile.findUnique({ where: { id: partnerId } });
    if (!existing) {
      throw ApiError.notFound('Không tìm thấy hồ sơ đối tác');
    }
    if (!existing.isSuspended) {
      throw ApiError.badRequest('Cơ sở này hiện không ở trạng thái bị tạm đình chỉ');
    }
    if (existing.canRestoreBy === 'SYS_ADMIN' && actor.role !== 'SYS_ADMIN') {
      throw ApiError.forbidden('Quyết định đình chỉ này yêu cầu quyền SYS_ADMIN để khôi phục');
    }

    const versionToCheck = expectedVersion !== undefined ? Number(expectedVersion) : existing.version;

    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.partnerProfile.updateMany({
        where: { id: existing.id, version: versionToCheck, isSuspended: true },
        data: {
          isSuspended: false,
          version: { increment: 1 }
        }
      });

      if (claimed.count !== 1) {
        throw ApiError.conflict('Trạng thái quán vừa thay đổi đồng thời. Vui lòng tải lại.');
      }

      const fresh = await tx.partnerProfile.findUnique({ where: { id: existing.id } });
      const note = reason?.trim() || 'Khôi phục quyền mở bán sau hậu kiểm';

      await tx.partnerVerificationHistory.create({
        data: {
          partnerId: existing.id,
          version: fresh.version,
          action: 'RESTORED',
          actorId: actor.id,
          reason: note
        }
      });

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'PARTNER_RESTORED',
          targetType: 'PARTNER',
          targetId: existing.id,
          beforeData: { isSuspended: true, version: existing.version },
          afterData: { isSuspended: false, version: fresh.version },
          reason: note
        }
      }).catch(() => {});

      await tx.notification.create({
        data: {
          userId: fresh.userId,
          type: 'SYSTEM',
          title: 'Quyền mở bán của cửa hàng đã được khôi phục',
          message: `Cơ sở "${fresh.businessName}" đã được khôi phục quyền mở bán. Lưu ý các lô đang có lệnh đình chỉ riêng hoặc bị Admin gỡ vẫn cần xử lý độc lập.`,
          payload: {
            partnerId: fresh.id,
            actionUrl: '/partner/listings'
          }
        }
      });

      return fresh;
    });

    const remainingBlockedListings = await prisma.listing.findMany({
      where: {
        partnerId: existing.id,
        OR: [{ hiddenByAdmin: true }, { safetySuspended: true }]
      },
      select: { id: true, title: true, hiddenByAdmin: true, safetySuspended: true, status: true }
    });

    return {
      partner: updated,
      remainingBlockedListings
    };
  },

  /**
   * Theo dõi hoặc bỏ theo dõi quán yêu thích (Partner Follow)
   */
  async toggleFollowPartner(userId, partnerId) {
    const partner = await prisma.partnerProfile.findUnique({
      where: { id: partnerId },
    });

    if (!partner) {
      throw ApiError.notFound('Không tìm thấy đối tác này');
    }

    if (partner.userId === userId) {
      throw ApiError.badRequest('Bạn không thể tự theo dõi cửa hàng của chính mình');
    }

    const existing = await prisma.partnerFollow.findUnique({
      where: {
        userId_partnerId: {
          userId,
          partnerId,
        },
      },
    });

    if (existing) {
      await prisma.partnerFollow.delete({
        where: { id: existing.id },
      });
      const followerCount = await prisma.partnerFollow.count({
        where: { partnerId },
      });
      return { isFollowing: false, followerCount };
    } else {
      await prisma.partnerFollow.create({
        data: {
          userId,
          partnerId,
          notifyNewListing: true,
        },
      });
      const followerCount = await prisma.partnerFollow.count({
        where: { partnerId },
      });
      return { isFollowing: true, followerCount };
    }
  },

  /**
   * Kiểm tra trạng thái theo dõi quán
   */
  async getFollowStatus(userId, partnerId) {
    const followerCount = await prisma.partnerFollow.count({
      where: { partnerId },
    });

    if (!userId) {
      return { isFollowing: false, followerCount };
    }

    const existing = await prisma.partnerFollow.findUnique({
      where: {
        userId_partnerId: {
          userId,
          partnerId,
        },
      },
    });

    return { isFollowing: !!existing, followerCount };
  },

  /**
   * Danh sách quán đang theo dõi của người dùng
   */
  async getFollowedPartners(userId) {
    const follows = await prisma.partnerFollow.findMany({
      where: { userId },
      include: {
        partner: {
          select: {
            id: true,
            businessName: true,
            businessType: true,
            address: true,
            phone: true,
            lat: true,
            lng: true,
            verificationStatus: true,
            user: { select: { avatar: true } },
            listings: {
              where: {
                status: 'AVAILABLE',
                expiryAt: { gt: new Date() },
              },
              select: { id: true, title: true, discountPrice: true, expiryAt: true },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return follows.map((f) => ({
      followId: f.id,
      partnerId: f.partner.id,
      businessName: f.partner.businessName,
      businessType: f.partner.businessType,
      address: f.partner.address,
      phone: f.partner.phone,
      avatar: f.partner.user?.avatar || null,
      activeListingCount: f.partner.listings?.length || 0,
      activeListings: f.partner.listings || [],
      followedAt: f.createdAt,
    }));
  },

  /**
   * Cập nhật thông tin cài đặt cửa hàng của đối tác
   */
  async updateMyPartnerProfile(userId, data) {
    const profile = await prisma.partnerProfile.findUnique({
      where: { userId }
    });

    if (!profile) {
      throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác của bạn');
    }

    const updateData = {};
    if (data.businessName !== undefined) updateData.businessName = data.businessName;
    if (data.phone !== undefined) updateData.phone = data.phone;
    if (data.address !== undefined) updateData.address = data.address;
    if (data.lat !== undefined && data.lng !== undefined) {
      updateData.lat = data.lat;
      updateData.lng = data.lng;
      updateData.geohash = ngeohash.encode(data.lat, data.lng, 7);
    }

    if (data.isOpen !== undefined) {
      if (Boolean(data.isOpen) && blocksAllSales(profile)) {
        throw ApiError.forbidden('Cửa hàng đang bị tạm đình chỉ sau hậu kiểm, không thể tự mở bán lại. Vui lòng xem kết luận sự cố.');
      }
      updateData.isOpen = Boolean(data.isOpen);
    }

    // Gộp metadata (giờ lấy đồ, hướng dẫn nhận món, trạng thái mở quán)
    const currentMeta = (profile.metadata && typeof profile.metadata === 'object') ? profile.metadata : {};
    const newMeta = {
      ...currentMeta,
      defaultPickupStart: data.defaultPickupStart || currentMeta.defaultPickupStart || '18:00',
      defaultPickupEnd: data.defaultPickupEnd || currentMeta.defaultPickupEnd || '21:30',
      pickupInstructions: data.pickupInstructions !== undefined ? data.pickupInstructions : currentMeta.pickupInstructions,
      isOpen: data.isOpen !== undefined ? Boolean(data.isOpen) : (currentMeta.isOpen ?? profile.isOpen ?? true)
    };
    updateData.metadata = newMeta;

    const updatedProfile = await prisma.partnerProfile.update({
      where: { id: profile.id },
      data: updateData
    });

    if (data.isOpen === true) {
      const now = new Date();
      await Promise.all([
        prisma.listing.updateMany({
          where: {
            partnerId: profile.id,
            status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
            expiryAt: { lte: now }
          },
          data: { status: 'EXPIRED', boostedUntil: null }
        }),
        prisma.listing.updateMany({
          where: {
            partnerId: profile.id,
            status: { in: ['AVAILABLE', 'EXPIRING_SOON'] },
            quantity: { lte: 0 }
          },
          data: { status: 'SOLD_OUT', boostedUntil: null }
        })
      ]);
    }

    return updatedProfile;
  },

  async addMyBranch(userId, data) {
    const profile = await prisma.partnerProfile.findUnique({
      where: { userId },
      include: { branches: { where: { isActive: true } } }
    });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');
    if (profile.verificationStatus !== 'VERIFIED') {
      throw ApiError.forbidden('Chỉ đối tác đã xác thực mới có thể thêm chi nhánh vận hành');
    }
    const lat = Number(data.lat);
    const lng = Number(data.lng);
    return prisma.partnerBranch.create({
      data: {
        partnerId: profile.id,
        branchName: data.branchName.trim(),
        phone: data.phone.trim(),
        address: data.address.trim(),
        lat,
        lng,
        geohash: ngeohash.encode(lat, lng, 7),
        businessLicenseUrl: data.businessLicenseUrl || null,
        foodSafetyCertUrl: data.foodSafetyCertUrl || null,
        isHeadquarters: profile.branches.length === 0,
        isOpen: data.isOpen !== undefined ? Boolean(data.isOpen) : true,
        isActive: true
      }
    });
  },

  async updateMyBranch(userId, branchId, data) {
    const profile = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');
    const branch = await prisma.partnerBranch.findFirst({
      where: { id: branchId, partnerId: profile.id, isActive: true }
    });
    if (!branch) throw ApiError.notFound('Không tìm thấy chi nhánh thuộc cửa hàng của bạn');

    const lat = data.lat !== undefined ? Number(data.lat) : Number(branch.lat);
    const lng = data.lng !== undefined ? Number(data.lng) : Number(branch.lng);

    return prisma.partnerBranch.update({
      where: { id: branchId },
      data: {
        ...(data.branchName !== undefined && { branchName: data.branchName.trim() }),
        ...(data.phone !== undefined && { phone: data.phone.trim() }),
        ...(data.address !== undefined && { address: data.address.trim() }),
        ...(data.lat !== undefined && { lat }),
        ...(data.lng !== undefined && { lng }),
        ...((data.lat !== undefined || data.lng !== undefined) && { geohash: ngeohash.encode(lat, lng, 7) }),
        ...(data.businessLicenseUrl !== undefined && { businessLicenseUrl: data.businessLicenseUrl || null }),
        ...(data.foodSafetyCertUrl !== undefined && { foodSafetyCertUrl: data.foodSafetyCertUrl || null }),
        ...(data.isOpen !== undefined && { isOpen: Boolean(data.isOpen) })
      }
    });
  },

  async deleteMyBranch(userId, branchId) {
    const profile = await prisma.partnerProfile.findUnique({
      where: { userId },
      include: { branches: { where: { isActive: true } } }
    });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');
    const branch = profile.branches.find((b) => b.id === branchId);
    if (!branch) throw ApiError.notFound('Không tìm thấy chi nhánh');
    if (profile.branches.length <= 1) {
      throw ApiError.badRequest('Phải giữ lại ít nhất 1 chi nhánh hoạt động');
    }
    if (branch.isHeadquarters) {
      throw ApiError.badRequest('Không thể xóa chi nhánh chính. Bạn có thể chỉnh sửa thông tin chi nhánh này.');
    }
    return prisma.partnerBranch.update({
      where: { id: branchId },
      data: { isActive: false, isOpen: false }
    });
  },

  /**
   * Lấy danh sách đánh giá của quán đối tác hiện tại
   */
  async getMyPartnerReviews(userId, { page = 1, limit = 20, search = '', rating, unrepliedOnly } = {}) {
    const profile = await prisma.partnerProfile.findUnique({
      where: { userId }
    });

    if (!profile) {
      throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const baseWhere = { partnerId: profile.id };
    const filteredWhere = { ...baseWhere };

    if (rating !== undefined && rating !== '' && rating !== 'ALL') {
      const r = parseInt(rating, 10);
      if (r >= 1 && r <= 5) {
        filteredWhere.rating = r;
      }
    }

    if (unrepliedOnly === true || unrepliedOnly === 'true') {
      filteredWhere.replyText = null;
    }

    if (search && String(search).trim()) {
      const q = String(search).trim();
      filteredWhere.OR = [
        { comment: { contains: q } },
        { customer: { fullName: { contains: q } } },
        { order: { orderNumber: { contains: q } } },
        { order: { listing: { title: { contains: q } } } }
      ];
    }

    const [reviews, total, aggregate, cleanCount, totalAll, unrepliedCount, starGroups] = await Promise.all([
      prisma.orderReview.findMany({
        where: filteredWhere,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { fullName: true, avatar: true } },
          order: {
            select: {
              orderNumber: true,
              listing: { select: { title: true, imageUrls: true } }
            }
          }
        }
      }),
      prisma.orderReview.count({ where: filteredWhere }),
      prisma.orderReview.aggregate({
        where: baseWhere,
        _avg: { rating: true },
        _count: true
      }),
      prisma.orderReview.count({
        where: { ...baseWhere, packagingClean: true }
      }),
      prisma.orderReview.count({ where: baseWhere }),
      prisma.orderReview.count({ where: { ...baseWhere, replyText: null } }),
      prisma.orderReview.groupBy({
        by: ['rating'],
        where: baseWhere,
        _count: { rating: true }
      })
    ]);

    const ratingDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const g of starGroups) {
      if (g.rating >= 1 && g.rating <= 5) {
        ratingDistribution[g.rating] = g._count.rating;
      }
    }

    const packagingCleanPercentage = totalAll > 0 ? Math.round((cleanCount / totalAll) * 100) : null;

    return {
      reviews,
      total,
      avgRating: totalAll > 0 && aggregate._avg.rating !== null ? Number(aggregate._avg.rating.toFixed(2)) : null,
      totalReviews: totalAll,
      unrepliedCount,
      ratingDistribution,
      packagingCleanPercentage,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1
    };
  },

  /**
   * Phản hồi đánh giá của khách hàng (Store Reply)
   */
  async replyReview(userId, reviewId, { replyText }) {
    const profile = await prisma.partnerProfile.findUnique({
      where: { userId }
    });

    if (!profile) {
      throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');
    }

    if (!replyText || !replyText.trim()) {
      throw ApiError.badRequest('Vui lòng nhập nội dung phản hồi');
    }

    if (replyText.trim().length > 1000) {
      throw ApiError.badRequest('Nội dung phản hồi không được vượt quá 1000 ký tự');
    }

    const review = await prisma.orderReview.findUnique({
      where: { id: reviewId },
      include: {
        order: true
      }
    });

    if (!review) {
      throw ApiError.notFound('Không tìm thấy đánh giá này');
    }

    if (review.partnerId !== profile.id && review.order?.partnerId !== profile.id) {
      throw ApiError.forbidden('Bạn không có quyền phản hồi đánh giá của cửa hàng khác');
    }

    const updatedReview = await prisma.orderReview.update({
      where: { id: reviewId },
      data: {
        replyText: replyText.trim(),
        repliedAt: new Date()
      },
      include: {
        customer: { select: { fullName: true, avatar: true } },
        order: {
          select: {
            orderNumber: true,
            listing: { select: { title: true, imageUrls: true } }
          }
        }
      }
    });

    return updatedReview;
  }
};
