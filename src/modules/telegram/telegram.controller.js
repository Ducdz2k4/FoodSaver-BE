import { TelegramService } from './telegram.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';

export const TelegramController = {
  // Public webhook called by Telegram servers (verified via X-Telegram-Bot-Api-Secret-Token)
  webhook: asyncHandler(async (req, res) => {
    const secretHeader = req.get('X-Telegram-Bot-Api-Secret-Token') || '';
    const result = await TelegramService.handleWebhookUpdate(req.body, secretHeader);
    return res.status(200).json(result);
  }),

  // Partner: Get current Telegram connection status & 1-click deep-link
  getPartnerStatus: asyncHandler(async (req, res) => {
    const data = await TelegramService.getPartnerTelegramStatus(req.user.id);
    return ApiResponse.success(res, {
      message: 'Trạng thái kết nối Telegram của quán',
      data
    });
  }),

  // Partner: Regenerate 1-click connect token
  regenerateToken: asyncHandler(async (req, res) => {
    const data = await TelegramService.regenerateConnectToken(req.user.id);
    return ApiResponse.success(res, {
      message: 'Đã tạo liên kết kết nối Telegram mới',
      data
    });
  }),

  // Partner: Pause/resume Telegram notifications
  toggleNotify: asyncHandler(async (req, res) => {
    const data = await TelegramService.toggleNotifyEnabled(req.user.id, req.body?.enabled);
    return ApiResponse.success(res, {
      message: data.notifyEnabled ? 'Đã bật thông báo đơn mới qua Telegram' : 'Đã tạm tắt thông báo Telegram',
      data
    });
  }),

  // Partner: Send a test ping
  sendTest: asyncHandler(async (req, res) => {
    const data = await TelegramService.sendTestMessage(req.user.id);
    return ApiResponse.success(res, {
      message: 'Đã gửi tin nhắn kiểm tra đến Telegram của quán!',
      data
    });
  }),

  // Partner: Disconnect Telegram
  disconnect: asyncHandler(async (req, res) => {
    const data = await TelegramService.disconnect(req.user.id);
    return ApiResponse.success(res, {
      message: 'Đã ngắt kết nối Telegram',
      data
    });
  }),

  // Admin: Register production HTTPS webhook with Telegram Bot API
  setupWebhook: asyncHandler(async (req, res) => {
    const data = await TelegramService.setupProductionWebhook(req.body || {});
    return ApiResponse.success(res, {
      message: 'Đã đăng ký Telegram Webhook thành công',
      data
    });
  })
};
