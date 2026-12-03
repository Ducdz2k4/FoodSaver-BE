import crypto from 'crypto';
import QRCode from 'qrcode';
import { prisma } from '../../config/database.js';
import { env } from '../../config/env.js';
import { ApiError } from '../../shared/utils/apiError.js';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function maskChatId(chatId) {
  if (!chatId) return null;
  const s = String(chatId);
  if (s.length <= 4) return '****';
  return `${s.slice(0, 2)}***${s.slice(-3)}`;
}

async function callTelegramApi(method, payload) {
  if (!env.telegram.botToken) {
    return { ok: false, skipped: true, reason: 'TELEGRAM_BOT_TOKEN chưa được cấu hình' };
  }

  const url = `https://api.telegram.org/bot${env.telegram.botToken}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram API error (${res.status})`);
  }
  return data;
}

function buildDeepLinks(connectToken) {
  const botUsername = (env.telegram.botUsername || '').replace(/^@/, '').trim();
  if (!botUsername || !connectToken) {
    return { privateDeepLink: null, groupDeepLink: null };
  }
  return {
    privateDeepLink: `https://t.me/${botUsername}?start=${connectToken}`,
    groupDeepLink: `https://t.me/${botUsername}?startgroup=${connectToken}`
  };
}

export const TelegramService = {
  async ensureConnectToken(partnerProfile) {
    if (partnerProfile.telegramConnectToken) {
      return partnerProfile.telegramConnectToken;
    }
    const token = `fs_${crypto.randomBytes(12).toString('hex')}`;
    await prisma.partnerProfile.update({
      where: { id: partnerProfile.id },
      data: { telegramConnectToken: token }
    });
    return token;
  },

  async getPartnerTelegramStatus(userId) {
    const profile = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');

    const connectToken = profile.telegramChatId ? null : await this.ensureConnectToken(profile);
    const { privateDeepLink, groupDeepLink } = buildDeepLinks(connectToken);
    const qrDataUrl = privateDeepLink
      ? await QRCode.toDataURL(privateDeepLink, { width: 220, margin: 1 })
      : null;

    return {
      connected: Boolean(profile.telegramChatId),
      notifyEnabled: Boolean(profile.telegramNotifyEnabled),
      telegramChatIdMasked: maskChatId(profile.telegramChatId),
      telegramUsername: profile.telegramUsername || null,
      telegramChatTitle: profile.telegramChatTitle || null,
      telegramConnectedAt: profile.telegramConnectedAt ? profile.telegramConnectedAt.toISOString() : null,
      botConfigured: Boolean(env.telegram.botToken && env.telegram.botUsername),
      botUsername: (env.telegram.botUsername || '').replace(/^@/, '') || null,
      connectToken,
      privateDeepLink,
      groupDeepLink,
      qrDataUrl
    };
  },

  async regenerateConnectToken(userId) {
    const profile = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');

    const token = `fs_${crypto.randomBytes(12).toString('hex')}`;
    await prisma.partnerProfile.update({
      where: { id: profile.id },
      data: { telegramConnectToken: token }
    });

    const { privateDeepLink, groupDeepLink } = buildDeepLinks(token);
    const qrDataUrl = privateDeepLink
      ? await QRCode.toDataURL(privateDeepLink, { width: 220, margin: 1 })
      : null;
    return {
      connectToken: token,
      privateDeepLink,
      groupDeepLink,
      qrDataUrl
    };
  },

  async toggleNotifyEnabled(userId, enabled) {
    const profile = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');

    const updated = await prisma.partnerProfile.update({
      where: { id: profile.id },
      data: { telegramNotifyEnabled: Boolean(enabled) }
    });
    return { notifyEnabled: Boolean(updated.telegramNotifyEnabled) };
  },

  async disconnect(userId) {
    const profile = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');

    await prisma.partnerProfile.update({
      where: { id: profile.id },
      data: {
        telegramChatId: null,
        telegramChatTitle: null,
        telegramUsername: null,
        telegramConnectedAt: null
      }
    });
    return { disconnected: true };
  },

  async sendTestMessage(userId) {
    const profile = await prisma.partnerProfile.findUnique({ where: { userId } });
    if (!profile) throw ApiError.notFound('Chưa tìm thấy hồ sơ đối tác');
    if (!profile.telegramChatId) {
      throw ApiError.badRequest('Quán chưa kết nối Telegram. Vui lòng bấm kết nối trước.');
    }
    if (!env.telegram.botToken) {
      throw ApiError.badRequest('Máy chủ chưa cấu hình TELEGRAM_BOT_TOKEN.');
    }

    await callTelegramApi('sendMessage', {
      chat_id: profile.telegramChatId,
      parse_mode: 'HTML',
      text:
        `<b>[FoodSaver] Kiểm tra kết nối thành công</b>\n` +
        `Quán: <b>${escapeHtml(profile.businessName)}</b>\n` +
        `Từ giờ khi có đơn hàng mới cần xác nhận, hệ thống sẽ gửi thông báo ngay tại đây.`
    });

    return { sent: true };
  },

  async setupProductionWebhook({ webhookUrl, secretToken } = {}) {
    const targetUrl = webhookUrl || env.telegram.webhookUrl;
    const secret = secretToken !== undefined ? secretToken : env.telegram.webhookSecret;

    if (!env.telegram.botToken) {
      throw ApiError.badRequest('Chưa cấu hình TELEGRAM_BOT_TOKEN');
    }
    if (!targetUrl || !String(targetUrl).startsWith('https://')) {
      throw ApiError.badRequest('Webhook URL trên production phải bắt đầu bằng https://');
    }

    const payload = {
      url: targetUrl,
      allowed_updates: ['message', 'my_chat_member'],
      ...(secret ? { secret_token: secret } : {})
    };

    const result = await callTelegramApi('setWebhook', payload);
    return { ok: true, url: targetUrl, telegramResult: result };
  },

  async handleWebhookUpdate(update, secretHeader) {
    if (env.telegram.webhookSecret) {
      const expected = Buffer.from(env.telegram.webhookSecret);
      const received = Buffer.from(String(secretHeader || ''));
      if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        throw ApiError.unauthorized('Telegram webhook secret token không hợp lệ');
      }
    }

    const msg = update?.message;
    if (!msg || !msg.chat || !msg.text) {
      return { ok: true, ignored: true };
    }

    const chatId = String(msg.chat.id);
    const text = String(msg.text).trim();
    const fromUsername = msg.from?.username || null;
    const chatTitle = msg.chat.title || null;

    // Match `/start <token>` or `/start@BotName <token>`
    const startMatch = text.match(/^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]+))?$/i);
    if (startMatch) {
      const token = startMatch[1];
      if (!token) {
        await callTelegramApi('sendMessage', {
          chat_id: chatId,
          text: 'Xin chào! Để nhận thông báo đơn hàng mới cho quán, hãy mở trang Cài đặt Quán trên FoodSaver và bấm "Kết nối Telegram Bot".'
        }).catch(() => {});
        return { ok: true, action: 'START_NO_TOKEN' };
      }

      const partner = await prisma.partnerProfile.findFirst({
        where: { telegramConnectToken: token }
      });

      if (!partner) {
        await callTelegramApi('sendMessage', {
          chat_id: chatId,
          text: 'Liên kết kết nối đã hết hạn hoặc không hợp lệ. Vui lòng tạo lại liên kết mới trong Cài đặt Quán trên FoodSaver.'
        }).catch(() => {});
        return { ok: true, action: 'INVALID_TOKEN' };
      }

      await prisma.partnerProfile.update({
        where: { id: partner.id },
        data: {
          telegramChatId: chatId,
          telegramChatTitle: chatTitle,
          telegramUsername: fromUsername,
          telegramConnectedAt: new Date(),
          telegramConnectToken: null,
          telegramNotifyEnabled: true
        }
      });

      await callTelegramApi('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          `<b>Kết nối FoodSaver thành công!</b>\n` +
          `Cửa hàng: <b>${escapeHtml(partner.businessName)}</b>\n` +
          `Hệ thống sẽ gửi thông báo ngay tại đây mỗi khi có đơn hàng mới cần quán xác nhận.`
      }).catch((err) => {
        console.warn('[Telegram] Failed to send welcome confirmation:', err.message);
      });

      return { ok: true, action: 'CONNECTED', partnerId: partner.id };
    }

    if (/^\/(stop|disconnect)(?:@[A-Za-z0-9_]+)?$/i.test(text)) {
      await prisma.partnerProfile.updateMany({
        where: { telegramChatId: chatId },
        data: {
          telegramChatId: null,
          telegramChatTitle: null,
          telegramUsername: null,
          telegramConnectedAt: null
        }
      });

      await callTelegramApi('sendMessage', {
        chat_id: chatId,
        text: 'Đã ngắt kết nối nhận thông báo đơn hàng FoodSaver cho cuộc trò chuyện này.'
      }).catch(() => {});

      return { ok: true, action: 'DISCONNECTED' };
    }

    return { ok: true, ignored: true };
  },

  /**
   * Gửi thông báo Telegram cho quán khi có ĐƠN MỚI cần quán nhận (non-blocking).
   */
  async notifyPartnerNewOrder(partnerId, order) {
    try {
      if (!partnerId || !order || !env.telegram.botToken) return;

      const partner = await prisma.partnerProfile.findUnique({
        where: { id: partnerId },
        select: {
          id: true,
          businessName: true,
          telegramChatId: true,
          telegramNotifyEnabled: true
        }
      });

      if (!partner?.telegramChatId || !partner.telegramNotifyEnabled) {
        return;
      }

      const isPickup = order.fulfillmentType === 'PICKUP' || order.fulfillmentType === 'STORE_PICKUP';
      const fulfillmentLabel = isPickup ? 'Khách tới quán lấy' : 'Quán tự giao';
      const paymentLabel = ['COD', 'CASH'].includes(order.paymentMethod)
        ? 'Tiền mặt (COD)'
        : 'Đã thanh toán Online';
      const totalVnd = Number(order.totalPrice || 0).toLocaleString('vi-VN');
      const ordersUrl = `${env.telegram.frontendUrl.replace(/\/$/, '')}/partner/orders`;

      const lines = [
        `<b>🔔 ĐƠN HÀNG MỚI CẦN XÁC NHẬN</b>`,
        `Quán: <b>${escapeHtml(partner.businessName)}</b>`,
        `Mã đơn: <code>#${escapeHtml(order.orderNumber)}</code>`,
        `Món: <b>${escapeHtml(order.listingTitle || order.listing?.title || 'Món giải cứu')}</b> × ${Number(order.quantity || 1)}`,
        `Tổng tiền: <b>${totalVnd}đ</b> (${escapeHtml(paymentLabel)})`,
        `Hình thức: ${escapeHtml(fulfillmentLabel)}`,
        order.pickupTimeWindow ? `Khung giờ: ${escapeHtml(order.pickupTimeWindow)}` : null,
        `👉 Xác nhận đơn tại: ${escapeHtml(ordersUrl)}`
      ].filter(Boolean);

      await callTelegramApi('sendMessage', {
        chat_id: partner.telegramChatId,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        text: lines.join('\n')
      });
    } catch (err) {
      console.warn('[Telegram] Failed to notify partner new order:', err.message);
    }
  }
};
