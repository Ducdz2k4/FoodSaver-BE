import { Router } from 'express';
import { chatController } from './chat.controller.js';
import { optionalAuth, authenticate } from '../../shared/middlewares/auth.js';
import { validate } from '../../shared/middlewares/validate.js';
import { z } from 'zod';

const messageSchema = {
  body: z.object({
    message: z.string().trim().min(1).max(10000),
    sessionId: z.string().trim().min(1).max(100).optional(),
    clientTurnId: z.string().trim().min(1).max(120).optional(),
    action: z
      .object({
        type: z.string().trim().min(1),
        proposalId: z.string().trim().optional(),
        version: z.coerce.number().int().optional(),
        resolutions: z.record(z.string(), z.enum(['KEEP', 'REPLACE'])).optional(),
        slotTarget: z.string().optional(),
        date: z.string().optional()
      })
      .optional(),
    location: z
      .object({
        lat: z.coerce.number().min(-90).max(90).optional(),
        lng: z.coerce.number().min(-180).max(180).optional(),
        areaKey: z.string().optional(),
        address: z.string().optional(),
        source: z.string().optional(),
        etaMinutes: z.coerce.number().min(0).optional()
      })
      .optional()
  })
};

const createSessionSchema = {
  body: z.object({
    title: z.string().trim().min(1).max(255).optional()
  })
};

const updateSessionSchema = {
  body: z.object({
    title: z.string().trim().min(1).max(255)
  })
};

const memoryFactItemSchema = z.object({
  key: z.string().trim().min(1).max(80),
  value: z.union([z.string().trim().min(1).max(500), z.array(z.string().trim().min(1))]),
  label: z.string().trim().min(1).max(120).optional(),
  category: z.string().trim().min(1).max(60).optional()
});

const upsertMemorySchema = {
  body: z.object({
    sessionId: z.string().trim().min(1).max(100).optional(),
    key: z.string().trim().min(1).max(80).optional(),
    value: z.union([z.string().trim().min(1).max(500), z.array(z.string().trim().min(1))]).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    category: z.string().trim().min(1).max(60).optional(),
    facts: z.array(memoryFactItemSchema).min(1).max(20).optional()
  }).refine((b) => (b.key && b.value !== undefined) || (Array.isArray(b.facts) && b.facts.length > 0), {
    message: 'Cần cung cấp key + value hoặc danh sách facts'
  })
};

const patchMemoryKeySchema = {
  body: z.object({
    sessionId: z.string().trim().min(1).max(100).optional(),
    value: z.union([z.string().trim().min(1).max(500), z.array(z.string().trim().min(1))]),
    label: z.string().trim().min(1).max(120).optional(),
    category: z.string().trim().min(1).max(60).optional()
  })
};

const extractMemorySchema = {
  body: z.object({
    message: z.string().trim().min(1).max(5000),
    sessionId: z.string().trim().min(1).max(100).optional(),
    useLLM: z.boolean().optional()
  })
};

const router = Router();

// 1. Quản lý danh sách & nội dung Session bền vững (BẮT BUỘC ĐĂNG NHẬP)
router.get('/sessions', authenticate, chatController.listSessions);
router.post('/sessions', authenticate, validate(createSessionSchema), chatController.createSession);
router.get('/sessions/:id', authenticate, chatController.getSession);
router.patch('/sessions/:id', authenticate, validate(updateSessionSchema), chatController.updateSessionTitle);
router.delete('/sessions/:id', authenticate, chatController.deleteSession);

// 2. Chat message & streaming endpoints (optionalAuth: cho phép khách thử chatbot, nhận Bearer token nếu đã login)
router.post('/message', optionalAuth, validate(messageSchema), chatController.sendMessage);
router.post('/stream', optionalAuth, validate(messageSchema), chatController.streamMessage);
router.get('/turns/:clientTurnId', optionalAuth, chatController.getTurnStatus);

// 3. Memory & AI Memory Skill endpoints
router.get('/memory', optionalAuth, chatController.getMemory);
router.get('/memory/schema', optionalAuth, chatController.getMemorySchema);
router.post('/memory', optionalAuth, validate(upsertMemorySchema), chatController.upsertMemory);
router.put('/memory', optionalAuth, validate(upsertMemorySchema), chatController.upsertMemory);
router.patch('/memory/:key', optionalAuth, validate(patchMemoryKeySchema), chatController.upsertMemory);
router.post('/memory/extract', optionalAuth, validate(extractMemorySchema), chatController.extractMemory);
router.delete('/memory/:key', optionalAuth, chatController.deleteMemoryKey);
router.delete('/session', optionalAuth, chatController.clearSession);

export const chatRoutes = router;
