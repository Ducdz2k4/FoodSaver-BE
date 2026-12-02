import { prisma } from '../../config/database.js';

const SAFE_USER_SELECT = {
  id: true,
  email: true,
  fullName: true,
  phone: true,
  avatar: true,
  role: true,
  status: true,
  googleId: true,
  emailVerified: true,
  passwordSetupRequired: true,
  address: true,
  bio: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  partnerProfile: {
    select: {
      id: true,
      businessName: true,
      verificationStatus: true,
      businessType: true,
      isSuspended: true,
      suspendedReason: true,
      suspendedScope: true,
      isOpen: true
    }
  }
};

export function formatUserWithCapability(user) {
  if (!user) return null;
  const { partnerProfile, ...rest } = user;
  return {
    ...rest,
    partnerCapability: partnerProfile?.verificationStatus || 'NONE',
    partnerProfileId: partnerProfile?.id || null,
    partnerProfile: partnerProfile || null
  };
}

export const UserModel = {
  /**
   * Prisma ORM: Find all users with pagination, filters and search
   */
  async findAll({ page = 1, limit = 10, search, role, status, partnerCapability } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;
    const where = {};

    if (role) where.role = role;
    if (status) where.status = status;
    if (partnerCapability) {
      if (partnerCapability === 'NONE') {
        where.partnerProfile = { is: null };
      } else {
        where.partnerProfile = { is: { verificationStatus: partnerCapability } };
      }
    }
    if (search) {
      where.OR = [
        { fullName: { contains: search } },
        { email: { contains: search } }
      ];
    }

    const [
      users,
      total,
      globalTotal,
      customersCount,
      verifiedPartnersCount,
      adminStaffCount,
      bannedOrInactiveCount
    ] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' },
        select: SAFE_USER_SELECT
      }),
      prisma.user.count({ where }),
      prisma.user.count(),
      prisma.user.count({ where: { role: 'USER' } }),
      prisma.partnerProfile.count({ where: { verificationStatus: 'VERIFIED' } }),
      prisma.user.count({ where: { role: { in: ['ADMIN', 'SYS_ADMIN'] } } }),
      prisma.user.count({ where: { status: { in: ['BANNED', 'INACTIVE'] } } })
    ]);

    return {
      users: users.map(formatUserWithCapability),
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
      stats: {
        total: globalTotal,
        customersCount,
        verifiedPartnersCount,
        adminStaffCount,
        bannedOrInactiveCount
      }
    };
  },

  /**
   * Prisma ORM: Find single user by ID (excludes password)
   */
  async findById(id) {
    const user = await prisma.user.findUnique({
      where: { id },
      select: SAFE_USER_SELECT
    });
    return formatUserWithCapability(user);
  },

  /**
   * Prisma ORM: Find single user with password (internal use for authentication)
   */
  async findByIdWithPassword(id) {
    return prisma.user.findUnique({
      where: { id },
      include: {
        partnerProfile: {
          select: {
            id: true,
            businessName: true,
            verificationStatus: true,
            businessType: true
          }
        }
      }
    });
  },

  /**
   * Prisma ORM: Find user by email (excludes password)
   */
  async findByEmail(email) {
    const user = await prisma.user.findUnique({
      where: { email },
      select: SAFE_USER_SELECT
    });
    return formatUserWithCapability(user);
  },

  /**
   * Prisma ORM: Find user by email including password
   */
  async findByEmailWithPassword(email) {
    return prisma.user.findUnique({
      where: { email },
      include: {
        partnerProfile: {
          select: {
            id: true,
            businessName: true,
            verificationStatus: true,
            businessType: true
          }
        }
      }
    });
  },

  /**
   * Prisma ORM: Create new user
   */
  async create(data) {
    const user = await prisma.user.create({
      data,
      select: SAFE_USER_SELECT
    });
    return formatUserWithCapability(user);
  },

  /**
   * Prisma ORM: Update existing user by ID
   */
  async update(id, data, db = prisma) {
    const user = await db.user.update({
      where: { id },
      data,
      select: SAFE_USER_SELECT
    });
    return formatUserWithCapability(user);
  },

  /**
   * Prisma ORM: Delete user by ID
   */
  async delete(id, db = prisma) {
    return db.user.delete({
      where: { id },
      select: { id: true, email: true }
    });
  }
};
