import { ApiError } from '../utils/apiError.js';
import { blocksAllSales } from '../utils/partnerSales.js';

/**
 * Middleware bảo vệ các tài nguyên chỉ dành cho đối tác F&B đã được Admin phê duyệt (B2C thuần túy)
 */
export const requireVerifiedPartner = (req, _res, next) => {
  if (!req.user) {
    return next(ApiError.unauthorized('Vui lòng đăng nhập trước khi thực hiện'));
  }

  const partnerStatus = req.user.partnerCapability || req.user.partnerProfile?.verificationStatus;

  if (partnerStatus !== 'VERIFIED') {
    return next(
      ApiError.forbidden(
        'Chỉ đối tác kinh doanh đã được Ban Quản Trị xác thực (VERIFIED) mới có quyền thực hiện hành động này'
      )
    );
  }

  next();
};

/**
 * Chặn thao tác mở bán / đăng lô mới khi quán đang bị đình chỉ hậu kiểm
 */
export const requireActivePartnerSales = (req, _res, next) => {
  if (blocksAllSales(req.user?.partnerProfile)) {
    const reason = req.user.partnerProfile.suspendedReason
      ? ` Lý do: ${req.user.partnerProfile.suspendedReason}`
      : '';
    return next(
      ApiError.forbidden(
        `Cửa hàng đang bị tạm đình chỉ quyền bán sau hậu kiểm.${reason} Bạn vẫn có thể xem đơn đang giữ và đối soát tài chính.`
      )
    );
  }
  next();
};
