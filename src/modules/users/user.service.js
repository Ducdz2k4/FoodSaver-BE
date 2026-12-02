import bcrypt from 'bcryptjs';
import { prisma } from '../../config/database.js';
import { UserModel } from './user.model.js';
import { ApiError } from '../../shared/utils/apiError.js';

const ADMIN_ROLES = ['ADMIN', 'SYS_ADMIN'];

function ensureCanManageRole(actor, targetCurrentRole, targetNextRole) {
  if (!actor) throw ApiError.unauthorized('Thiếu thông tin người thao tác');
  if (actor.role === 'SYS_ADMIN') return;
  if (ADMIN_ROLES.includes(targetCurrentRole) || (targetNextRole && ADMIN_ROLES.includes(targetNextRole))) {
    throw ApiError.forbidden(
      'Chỉ Quản trị hệ thống (SYS_ADMIN) mới có quyền tạo, chỉnh sửa hoặc thay đổi quyền quản trị (ADMIN / SYS_ADMIN).'
    );
  }
}

async function persistAccountChange(targetId, actor, nextRole, nextStatus, persist) {
  return prisma.$transaction(async (tx) => {
    const target = await tx.user.findUnique({
      where: { id: targetId },
      select: { role: true, status: true }
    });
    if (!target) throw ApiError.notFound('Không tìm thấy tài khoản.');
    ensureCanManageRole(actor, target.role, nextRole);

    const removesActiveSysAdmin = target.role === 'SYS_ADMIN' && target.status === 'ACTIVE' &&
      ((nextRole !== undefined && nextRole !== 'SYS_ADMIN') || (nextStatus !== undefined && nextStatus !== 'ACTIVE'));
    if (removesActiveSysAdmin) {
      const others = await tx.user.count({
        where: { role: 'SYS_ADMIN', status: 'ACTIVE', id: { not: targetId } }
      });
      if (others === 0) {
        throw ApiError.badRequest('Không thể hạ quyền, khóa hoặc xóa SYS_ADMIN hoạt động cuối cùng của hệ thống.');
      }
    }
    return persist(tx);
  }, { isolationLevel: 'Serializable' }).catch((err) => {
    if (err.code === 'P2034') {
      throw ApiError.conflict('Quyền quản trị vừa thay đổi đồng thời. Vui lòng tải lại và thử lại.');
    }
    throw err;
  });
}

export const UserService = {
  async getAllUsers(filters) {
    return UserModel.findAll(filters);
  },

  async getUserById(id) {
    const user = await UserModel.findById(id);
    if (!user) {
      throw ApiError.notFound(`Không tìm thấy người dùng với mã ID: ${id}`);
    }
    return user;
  },

  async getUserAuditLogs(userId) {
    await this.getUserById(userId);
    return prisma.auditLog.findMany({
      where: { targetType: 'USER', targetId: userId },
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: {
        actor: { select: { id: true, fullName: true, email: true, role: true } }
      }
    });
  },

  async createUser(userData, actor) {
    ensureCanManageRole(actor, 'USER', userData.role || 'USER');

    const existing = await UserModel.findByEmail(userData.email);
    if (existing) {
      throw ApiError.conflict('Email này đã được sử dụng bởi một tài khoản khác');
    }

    const { reason, ...createFields } = userData;
    const hashedPassword = await bcrypt.hash(createFields.password, 10);
    const created = await UserModel.create({
      ...createFields,
      password: hashedPassword
    });

    if (actor?.id) {
      await prisma.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'USER_CREATED',
          targetType: 'USER',
          targetId: created.id,
          beforeData: null,
          afterData: { email: created.email, role: created.role, status: created.status },
          reason: reason?.trim() || 'Quản trị viên tạo tài khoản mới'
        }
      }).catch(() => {});
    }

    return created;
  },

  async updateUser(id, updateData, actor) {
    const existing = await this.getUserById(id);
    const { reason, ...fields } = updateData;

    ensureCanManageRole(actor, existing.role, fields.role);

    if (id === actor?.id) {
      if (fields.status && fields.status !== 'ACTIVE') {
        throw ApiError.badRequest('Bạn không thể tự khóa hoặc vô hiệu hóa tài khoản của chính mình');
      }
      if (fields.role && fields.role !== existing.role) {
        throw ApiError.badRequest('Bạn không thể tự thay đổi vai trò của chính mình');
      }
    }

    if (fields.email) {
      const emailOwner = await UserModel.findByEmail(fields.email);
      if (emailOwner && emailOwner.id !== id) {
        throw ApiError.conflict('Email này đã thuộc về người dùng khác');
      }
    }

    const updated = await persistAccountChange(id, actor, fields.role, fields.status, (tx) => UserModel.update(id, fields, tx));

    if (actor?.id) {
      await prisma.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'USER_UPDATED',
          targetType: 'USER',
          targetId: id,
          beforeData: {
            fullName: existing.fullName,
            role: existing.role,
            status: existing.status,
            phone: existing.phone
          },
          afterData: {
            fullName: updated.fullName,
            role: updated.role,
            status: updated.status,
            phone: updated.phone
          },
          reason: reason?.trim() || 'Cập nhật hồ sơ người dùng'
        }
      }).catch(() => {});
    }

    return updated;
  },

  async updateStatus(id, status, actor, reason) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    const actorObj = typeof actor === 'string' ? { id: actor, role: 'SYS_ADMIN' } : actor;

    if (id === actorId && status !== 'ACTIVE') {
      throw ApiError.badRequest('Bạn không thể tự khóa hoặc vô hiệu hóa tài khoản của chính mình');
    }

    const existing = await this.getUserById(id);
    ensureCanManageRole(actorObj, existing.role, existing.role);
    const updated = await persistAccountChange(id, actorObj, undefined, status, (tx) => UserModel.update(id, { status }, tx));

    if (actorId) {
      await prisma.auditLog.create({
        data: {
          actorId,
          action: 'USER_STATUS_CHANGED',
          targetType: 'USER',
          targetId: id,
          beforeData: { status: existing.status },
          afterData: { status: updated.status },
          reason: reason?.trim() || `Thay đổi trạng thái từ ${existing.status} sang ${status}`
        }
      }).catch(() => {});
    }

    return updated;
  },

  async updateRole(id, role, actor, reason) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    const actorObj = typeof actor === 'string' ? { id: actor, role: 'SYS_ADMIN' } : actor;

    const existing = await this.getUserById(id);
    if (id === actorId && role !== existing.role) {
      throw ApiError.badRequest('Bạn không thể tự thay đổi vai trò quản trị viên của chính mình');
    }

    ensureCanManageRole(actorObj, existing.role, role);
    const updated = await persistAccountChange(id, actorObj, role, undefined, (tx) => UserModel.update(id, { role }, tx));

    if (actorId) {
      await prisma.auditLog.create({
        data: {
          actorId,
          action: 'USER_ROLE_CHANGED',
          targetType: 'USER',
          targetId: id,
          beforeData: { role: existing.role },
          afterData: { role: updated.role },
          reason: reason?.trim() || `Chuyển vai trò từ ${existing.role} sang ${role}`
        }
      }).catch(() => {});
    }

    return updated;
  },

  async deleteUser(id, actor, reason) {
    const actorId = typeof actor === 'string' ? actor : actor?.id;
    const actorObj = typeof actor === 'string' ? { id: actor, role: 'SYS_ADMIN' } : actor;

    if (id === actorId) {
      throw ApiError.badRequest('Bạn không thể xóa tài khoản của chính mình đang đăng nhập');
    }

    const existing = await this.getUserById(id);
    ensureCanManageRole(actorObj, existing.role, existing.role);

    // Kiểm tra bản ghi tham chiếu (đơn, quán/sổ cái, sự cố, lịch sử kiểm toán)
    const [ordersCount, reportsCount, partnerProfile] = await Promise.all([
      prisma.order.count({ where: { customerId: id } }),
      prisma.foodSafetyReport.count({ where: { customerId: id } }),
      prisma.partnerProfile.findUnique({
        where: { userId: id },
        select: { id: true, payouts: { take: 1 } }
      })
    ]);

    const hasLinkedData = ordersCount > 0 || reportsCount > 0 || Boolean(partnerProfile);
    if (hasLinkedData) {
      const deactivated = await persistAccountChange(id, actorObj, undefined, 'INACTIVE', (tx) => UserModel.update(id, { status: 'INACTIVE' }, tx));
      if (actorId) {
        await prisma.auditLog.create({
          data: {
            actorId,
            action: 'USER_SOFT_DEACTIVATED',
            targetType: 'USER',
            targetId: id,
            beforeData: { status: existing.status },
            afterData: { status: 'INACTIVE' },
            reason:
              reason?.trim() ||
              'Vô hiệu hóa thay cho xóa cứng để bảo toàn đơn hàng, sổ cái và hồ sơ liên quan'
          }
        }).catch(() => {});
      }
      return {
        id,
        softDeleted: true,
        user: deactivated,
        message:
          'Tài khoản đã phát sinh đơn hàng, hồ sơ quán hoặc giao dịch sổ cái nên được chuyển sang Vô hiệu hóa (INACTIVE) thay cho xóa cứng.'
      };
    }

    await persistAccountChange(id, actorObj, undefined, 'INACTIVE', (tx) => UserModel.delete(id, tx));
    return { id, softDeleted: false, message: 'Đã xóa người dùng khỏi hệ thống thành công' };
  }
};
