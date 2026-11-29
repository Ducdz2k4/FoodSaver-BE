import { z } from 'zod';

const optionalTrimmedString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

export const registerSchema = {
  body: z.object({
    fullName: z.string().trim().min(2, 'Họ và tên phải có ít nhất 2 ký tự').max(100),
    email: z.string().trim().toLowerCase().email('Email không đúng định dạng'),
    password: z.string().min(6, 'Mật khẩu phải có ít nhất 6 ký tự'),
    phone: optionalTrimmedString,
    address: optionalTrimmedString
  })
};

export const loginSchema = {
  body: z.object({
    email: z.string().trim().toLowerCase().email('Email không đúng định dạng'),
    password: z.string().min(1, 'Mật khẩu không được để trống')
  })
};

export const googleLoginSchema = {
  body: z.object({
    idToken: z.string().min(1, 'Google ID Token là bắt buộc')
  })
};

export const verifyOtpSchema = {
  body: z.object({
    code: z.string().regex(/^\d{6}$/, 'Mã OTP phải gồm đúng 6 chữ số')
  })
};

export const setPasswordSchema = {
  body: z.object({
    password: z.string().min(6, 'Mật khẩu phải có ít nhất 6 ký tự')
  })
};

export const refreshTokenSchema = {
  body: z.object({
    refreshToken: z.string().min(1, 'Mã Refresh Token là bắt buộc')
  })
};

export const changePasswordSchema = {
  body: z.object({
    oldPassword: z.string().min(1, 'Mật khẩu cũ là bắt buộc'),
    newPassword: z.string().min(6, 'Mật khẩu mới phải có ít nhất 6 ký tự')
  })
};

export const updateProfileSchema = {
  body: z.object({
    fullName: z.string().trim().min(2).max(100).optional(),
    phone: z.string().trim().optional(),
    avatar: z.string().url('Avatar phải là URL hợp lệ').optional(),
    address: z.string().optional(),
    bio: z.string().max(500).optional()
  })
};
