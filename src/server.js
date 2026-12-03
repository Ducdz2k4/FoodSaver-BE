// 1. Register uncaughtException handler immediately at top-level before any imports run
process.on('uncaughtException', (error) => {
  console.error('[FATAL] Uncaught Exception thrown:', error.name, error.message);
  console.error(error.stack);
  process.exit(1);
});

import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { initSocket } from './config/socket.js';
import { startExpirySweepWorker, stopExpirySweepWorker } from './workers/expirySweep.js';
import { startPickupReminderWorker, stopPickupReminderWorker } from './workers/pickupReminderWorker.js';
import { startPartnerWalletWorker, stopPartnerWalletWorker } from './workers/partnerWalletWorker.js';
import { TelegramService } from './modules/telegram/telegram.service.js';

let server;

const startServer = async () => {
  // Initialize Database connection
  await connectDatabase();

  const app = createApp();

  server = app.listen(env.port, () => {
    console.log(`=============================================`);
    console.log(`🚀 FoodSaver API is running!`);
    console.log(`📡 Environment : ${env.nodeEnv}`);
    console.log(`🌐 Local URL    : http://localhost:${env.port}`);
    console.log(`🔗 API Base URL : http://localhost:${env.port}${env.apiPrefix}`);
    console.log(`❤️  Health Check : http://localhost:${env.port}/health`);
    console.log(`=============================================`);
  });

  // Attach Socket.IO to HTTP server
  initSocket(server);

  // Khởi động tiến trình quét hạn sử dụng tự động (mỗi 60s)
  startExpirySweepWorker(60000);
  // Khởi động tiến trình nhắc giờ lấy hàng tự động (mỗi 60s)
  startPickupReminderWorker(60000);
  startPartnerWalletWorker();

  // Tự động đăng ký Telegram Production Webhook nếu đã cấu hình đủ Token + HTTPS URL
  if (env.telegram.botToken && env.telegram.webhookUrl?.startsWith('https://')) {
    TelegramService.setupProductionWebhook()
      .then((r) => console.log(`🤖 Telegram Webhook registered: ${r.url}`))
      .catch((err) => console.warn('[Telegram] Auto setWebhook skipped:', err.message));
  }

  const handleShutdown = async (signal) => {
    console.log(`\n[Server] Received ${signal}. Closing HTTP server and database gracefully...`);
    stopExpirySweepWorker();
    stopPickupReminderWorker();
    stopPartnerWalletWorker();
    
    if (server) {
      server.close(async () => {
        await disconnectDatabase();
        console.log('[Server] HTTP server and DB connections closed. Exiting process.');
        process.exit(0);
      });
    } else {
      await disconnectDatabase();
      process.exit(0);
    }

    // Force close after 10 seconds timeout
    setTimeout(() => {
      console.error('[Server] Forceful shutdown initiated after timeout.');
      process.exit(1);
    }, 10000);
  };

  // Signal traps
  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));

  // 2. Register unhandledRejection handler
  process.on('unhandledRejection', (reason) => {
    console.error('[FATAL] Unhandled Promise Rejection:', reason);
    stopExpirySweepWorker();
    stopPickupReminderWorker();
    stopPartnerWalletWorker();
    if (server) {
      server.close(async () => {
        await disconnectDatabase();
        console.error('[Server] Process exiting due to unhandled promise rejection.');
        process.exit(1);
      });
    } else {
      process.exit(1);
    }
  });
};

startServer();
