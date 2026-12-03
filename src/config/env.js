import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

export const env = {
  port: parseInt(process.env.PORT || '5000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(s => s.trim()) : '*',
  databaseUrl: process.env.DATABASE_URL || '',
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || '',
  xgate: {
    apiKey: process.env.XGATE_API_KEY || 'xgate_16d0d91101f3e032d7d052fcc61159b66520',
    apiUrl: process.env.XGATE_API_URL || 'https://api.xgate.vn/api/v1',
    bankAccount: process.env.BANK_ACCOUNT_NUMBER || '6240247363',
    bankName: process.env.BANK_NAME || 'BIDV',
    bankCode: process.env.BANK_CODE || 'bidv',
    accountName: process.env.BANK_ACCOUNT_NAME || 'FOODSAVER'
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'super_secret_jwt_key_foodsaver_2026_secure',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    refreshSecret: process.env.JWT_REFRESH_SECRET || 'super_secret_refresh_jwt_key_foodsaver_2026',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d'
  },
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || ''
  },
  jev: {
    apiKey: process.env.JEV_API_KEY || '',
    apiUrl: process.env.JEV_API_URL || 'https://api.typesafe.ai/v1/systemone',
    model: process.env.JEV_MODEL || 'jev-latest'
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    apiUrl: process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1'
  },
  groq: {
    apiKey: process.env.GROQ_API_KEY || '',
    model: process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
    apiUrl: process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1'
  },
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || ''
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || ''
  },
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '',
    botUsername: process.env.TELEGRAM_BOT_USERNAME || '',
    webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || '',
    webhookUrl: process.env.TELEGRAM_WEBHOOK_URL || '',
    frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000'
  }
};

if (env.isProduction && (
  !process.env.JWT_SECRET ||
  !process.env.JWT_REFRESH_SECRET ||
  env.jwt.secret === 'super_secret_jwt_key_foodsaver_2026_secure' ||
  env.jwt.refreshSecret === 'super_secret_refresh_jwt_key_foodsaver_2026' ||
  env.jwt.secret === env.jwt.refreshSecret
)) {
  throw new Error('Production requires distinct, non-default JWT_SECRET and JWT_REFRESH_SECRET');
}
