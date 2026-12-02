import { z } from 'zod';

const RoleEnum = z.enum(['USER', 'ADMIN', 'SYS_ADMIN']);
const StatusEnum = z.enum(['ACTIVE', 'INACTIVE', 'BANNED']);

export const listUsersSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    search: z.string().trim().optional(),
    role: RoleEnum.optional(),
    status: StatusEnum.optional(),
    partnerCapability: z.enum(['NONE', 'PENDING', 'VERIFIED', 'REJECTED']).optional()
  })
};

export const userIdParamSchema = {
  params: z.object({
    id: z.string().min(1, 'ID người dùng là bắt buộc')
  })
};

export const createUserSchema = {
  body: z.object({
    fullName: z.string().trim().min(2, 'Họ và tên ít nhất 2 ký tự').max(100),
    email: z.string().trim().email('Email không đúng định dạng'),
    password: z.string().min(6, 'Mật khẩu ít nhất 6 ký tự'),
    phone: z.string().trim().optional(),
    role: RoleEnum.default('USER'),
    status: StatusEnum.default('ACTIVE'),
    address: z.string().optional(),
    reason: z.string().trim().optional()
  })
};

export const updateUserSchema = {
  params: z.object({
    id: z.string().min(1, 'ID người dùng là bắt buộc')
  }),
  body: z.object({
    fullName: z.string().trim().min(2).max(100).optional(),
    phone: z.string().trim().optional(),
    address: z.string().optional(),
    bio: z.string().max(500).optional(),
    avatar: z.string().url().optional(),
    role: RoleEnum.optional(),
    status: StatusEnum.optional(),
    reason: z.string().trim().optional()
  })
};

export const updateStatusSchema = {
  params: z.object({
    id: z.string().min(1, 'ID người dùng là bắt buộc')
  }),
  body: z.object({
    status: StatusEnum,
    reason: z.string().trim().optional()
  })
};

export const updateRoleSchema = {
  params: z.object({
    id: z.string().min(1, 'ID người dùng là bắt buộc')
  }),
  body: z.object({
    role: RoleEnum,
    reason: z.string().trim().optional()
  })
};
