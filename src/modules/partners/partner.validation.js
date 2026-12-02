import { z } from 'zod';

const optionalUrlSchema = z
  .string()
  .trim()
  .max(500)
  .optional()
  .nullable()
  .transform((v) => (v && v.length > 0 ? v : null));

export const branchInputSchema = z.object({
  id: z.string().trim().optional(),
  branchName: z.string().trim().min(2, 'Tên chi nhánh phải từ 2 ký tự').max(150),
  phone: z.string().trim().min(8, 'Số điện thoại chi nhánh tối thiểu 8 chữ số').max(20),
  address: z.string().trim().min(5, 'Địa chỉ chi nhánh phải từ 5 ký tự').max(255),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  businessLicenseUrl: optionalUrlSchema,
  foodSafetyCertUrl: optionalUrlSchema,
  isHeadquarters: z.boolean().optional(),
  isOpen: z.boolean().optional()
});

export const applyPartnerSchema = {
  body: z.object({
    businessName: z.string().trim().min(2, 'Tên doanh nghiệp/quán ăn phải từ 2 ký tự').max(150),
    businessLicenseNo: z.string().trim().min(3, 'Mã số ĐKKD/MST phải từ 3 ký tự').max(100),
    businessLicenseUrl: z.string().trim().min(1, 'Link ảnh GPKD không được để trống').max(500),
    foodSafetyCertUrl: z.string().trim().min(1, 'Link ảnh Chứng nhận ATTP không được để trống').max(500),
    businessType: z
      .enum(['CONVENIENCE_STORE', 'BAKERY', 'RESTAURANT', 'SUPERMARKET', 'OTHER'])
      .default('OTHER'),
    customBusinessType: z.string().trim().max(100).optional(),
    address: z.string().trim().min(5, 'Địa chỉ chi tiết phải từ 5 ký tự').max(255),
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
    phone: z.string().trim().min(8, 'Số điện thoại tối thiểu 8 chữ số').max(20),
    branches: z.array(branchInputSchema).min(1).max(30).optional()
  })
};

export const createBranchSchema = {
  body: branchInputSchema
};

export const updateBranchSchema = {
  params: z.object({
    branchId: z.string().trim().min(1, 'ID chi nhánh không hợp lệ')
  }),
  body: branchInputSchema.partial()
};

export const verifyPartnerSchema = {
  params: z.object({
    id: z.string().trim().min(1, 'ID đối tác không được để trống')
  }),
  body: z.object({
    status: z.enum(['VERIFIED', 'REJECTED'], {
      required_error: 'Trạng thái thẩm định (status) bắt buộc là VERIFIED hoặc REJECTED'
    }),
    rejectionReason: z.string().trim().optional(),
    requiredFixFields: z.array(z.string().trim()).optional(),
    expectedVersion: z.coerce.number().int().min(1).optional()
  })
};

export const suspendPartnerSchema = {
  params: z.object({
    id: z.string().trim().min(1, 'ID đối tác không được để trống')
  }),
  body: z.object({
    reason: z.string().trim().min(3, 'Vui lòng nêu rõ lý do đình chỉ bán sau hậu kiểm'),
    scope: z.enum(['ALL_SALES', 'NEW_LISTINGS', 'CASH_ORDERS']).default('ALL_SALES'),
    canRestoreRole: z.enum(['ADMIN', 'SYS_ADMIN']).default('ADMIN'),
    expectedVersion: z.coerce.number().int().min(1).optional()
  })
};

export const restorePartnerSchema = {
  params: z.object({
    id: z.string().trim().min(1, 'ID đối tác không được để trống')
  }),
  body: z.object({
    reason: z.string().trim().optional(),
    expectedVersion: z.coerce.number().int().min(1).optional()
  })
};
