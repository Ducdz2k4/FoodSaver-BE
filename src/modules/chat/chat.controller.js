import { processChatMessage, streamChatPipeline, getTurnStatusByClientTurnId } from './chat.service.js';
import {
  getUserFacts,
  deleteUserFact,
  clearSessionMemory,
  getChatSessionId,
  upsertUserMemories,
  runMemoryDetectionSkill,
  getSupportedMemorySchema
} from './memory.service.js';
import { ChatSessionService } from './chatSession.service.js';
import { ApiResponse } from '../../shared/utils/apiResponse.js';
import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import { ApiError } from '../../shared/utils/apiError.js';

export const chatController = {
  /**
   * Standard JSON completion (Powered by Groq openai/gpt-oss-120b)
   */
  sendMessage: asyncHandler(async (req, res) => {
    const { message, sessionId, location, clientTurnId, action } = req.body;
    const user = req.user || null;
    const userId = user?.id || null;

    if (!message || typeof message !== 'string' || !message.trim()) {
      throw ApiError.badRequest('Nội dung tin nhắn không được để trống');
    }

    const result = await processChatMessage({
      message: message.trim(),
      userId,
      sessionId,
      user,
      authExpired: Boolean(req.authExpired),
      clientTurnId: clientTurnId || null,
      action: action || null,
      location: location || null
    });

    // Bền vững: Lưu turn hội thoại vào Database nếu người dùng đã đăng nhập
    if (userId && sessionId) {
      await ChatSessionService.persistTurn({
        sessionId,
        userId,
        userMessage: message.trim(),
        assistantMessage: result.reply,
        richCards: result.richCards,
        quickSuggestions: result.quickSuggestions
      });
    }

    return ApiResponse.success(res, {
      message: 'Xử lý tin nhắn thành công',
      data: result
    });
  }),

  /**
   * Server-Sent Events (SSE) Real-Time Streaming completion
   */
  streamMessage: asyncHandler(async (req, res) => {
    const { message, sessionId, location, clientTurnId, action } = req.body;
    const user = req.user || null;
    const userId = user?.id || null;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Nội dung tin nhắn không được để trống' });
    }

    // Set headers for SSE streaming (disable Nginx/proxy buffering so tokens flush immediately)
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Content-Encoding', 'identity');
    res.flushHeaders?.();

    const streamAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished && !res.writableEnded) {
        streamAbort.abort();
      }
    });

    try {
      const { pipeline, fullReply, finishReason, status, turnId } = await streamChatPipeline({
        message: message.trim(),
        userId,
        sessionId,
        user,
        authExpired: Boolean(req.authExpired),
        clientTurnId: clientTurnId || null,
        action: action || null,
        location: location || null,
        signal: streamAbort.signal,
        onStatus: (step) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'status', step, turnId: clientTurnId || undefined })}\n\n`);
          }
        },
        onToken: (tok) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: 'token', content: tok, turnId: clientTurnId || undefined })}\n\n`);
          }
        }
      });

      if (!res.writableEnded) {
        // Stream rich cards, turn status & finishReason at the end
        res.write(`data: ${JSON.stringify({
          type: 'done',
          intent: pipeline.intent,
          richCards: pipeline.richCards,
          quickSuggestions: pipeline.quickSuggestions,
          profileContext: pipeline.context.profile,
          turnId,
          status,
          finishReason
        })}\n\n`);
        res.end();
      }

      // Bền vững: Lưu turn hội thoại vào Database nếu người dùng đã đăng nhập
      if (userId && sessionId) {
        ChatSessionService.persistTurn({
          sessionId,
          userId,
          userMessage: message.trim(),
          assistantMessage: fullReply,
          richCards: pipeline.richCards,
          quickSuggestions: pipeline.quickSuggestions
        }).catch((err) => console.error('[PersistTurn SSE Error]:', err.message));
      }
    } catch (err) {
      console.error('[Stream Controller Error]:', err.message);
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: err.message })}\n\n`);
        res.end();
      }
    }
  }),

  getTurnStatus: asyncHandler(async (req, res) => {
    const { clientTurnId } = req.params;
    const sessionId = req.query.sessionId ? String(req.query.sessionId) : undefined;
    const turn = await getTurnStatusByClientTurnId({
      userId: req.user?.id || null,
      sessionId,
      clientTurnId
    });
    if (!turn) {
      throw ApiError.notFound('Không tìm thấy trạng thái lượt hội thoại này');
    }
    return ApiResponse.success(res, {
      message: 'Lấy trạng thái lượt hội thoại thành công',
      data: turn
    });
  }),

  /**
   * Session Management endpoints (Yêu cầu JWT)
   */
  listSessions: asyncHandler(async (req, res) => {
    const sessions = await ChatSessionService.listSessions(req.user.id);
    return ApiResponse.success(res, {
      message: 'Lấy danh sách cuộc trò chuyện thành công',
      data: sessions
    });
  }),

  createSession: asyncHandler(async (req, res) => {
    const session = await ChatSessionService.createSession(req.user.id, req.body);
    return ApiResponse.created(res, {
      message: 'Tạo cuộc trò chuyện mới thành công',
      data: session
    });
  }),

  getSession: asyncHandler(async (req, res) => {
    const session = await ChatSessionService.getSession(req.user.id, req.params.id);
    return ApiResponse.success(res, {
      message: 'Chi tiết cuộc trò chuyện',
      data: session
    });
  }),

  updateSessionTitle: asyncHandler(async (req, res) => {
    const updated = await ChatSessionService.updateSessionTitle(req.user.id, req.params.id, req.body?.title);
    return ApiResponse.success(res, {
      message: 'Đổi tên cuộc trò chuyện thành công',
      data: updated
    });
  }),

  deleteSession: asyncHandler(async (req, res) => {
    const result = await ChatSessionService.deleteSession(req.user.id, req.params.id);
    return ApiResponse.success(res, {
      message: 'Xóa cuộc trò chuyện thành công',
      data: result
    });
  }),

  /**
   * Get user facts / transparency
   */
  getMemory: asyncHandler(async (req, res) => {
    const userId = req.user?.id || null;
    const effectiveId = userId || getChatSessionId(null, req.query.sessionId);
    const facts = await getUserFacts(effectiveId, userId);
    return ApiResponse.success(res, {
      message: 'Lấy danh sách bộ nhớ thành công',
      data: facts
    });
  }),

  /**
   * Get supported memory categories/fields
   */
  getMemorySchema: asyncHandler(async (_req, res) => {
    return ApiResponse.success(res, {
      message: 'Lấy danh sách danh mục bộ nhớ thành công',
      data: getSupportedMemorySchema()
    });
  }),

  /**
   * Create or update one or more memory facts
   */
  upsertMemory: asyncHandler(async (req, res) => {
    const userId = req.user?.id || null;
    const effectiveId = userId || getChatSessionId(null, req.body?.sessionId || req.query.sessionId);
    const paramKey = req.params?.key;
    const facts = Array.isArray(req.body?.facts)
      ? req.body.facts
      : [
          {
            key: paramKey || req.body?.key,
            value: req.body?.value,
            label: req.body?.label,
            category: req.body?.category,
            source: 'USER_DECLARED'
          }
        ];

    const updatedFacts = await upsertUserMemories({ effectiveId, userId, facts });
    const allFacts = await getUserFacts(effectiveId, userId);

    return ApiResponse.success(res, {
      message: 'Cập nhật bộ nhớ cá nhân thành công',
      data: { updatedFacts, allFacts }
    });
  }),

  /**
   * AI Memory Detection Skill API: detect & save personal facts from natural language
   */
  extractMemory: asyncHandler(async (req, res) => {
    const userId = req.user?.id || null;
    const effectiveId = userId || getChatSessionId(null, req.body?.sessionId);
    const existingList = await getUserFacts(effectiveId, userId);
    const existingProfile = Object.fromEntries(existingList.map((f) => [f.key, f.value]));

    const result = await runMemoryDetectionSkill({
      userId,
      sessionId: effectiveId,
      message: req.body.message,
      existingProfile,
      useLLM: req.body.useLLM !== false
    });
    const allFacts = await getUserFacts(effectiveId, userId);

    return ApiResponse.success(res, {
      message: result.updatedFacts.length > 0
        ? `Đã nhận diện và lưu ${result.updatedFacts.length} thông tin cá nhân`
        : 'Không phát hiện thông tin cá nhân mới cần lưu',
      data: {
        updatedFacts: result.updatedFacts,
        allFacts
      }
    });
  }),

  /**
   * Delete a specific fact
   */
  deleteMemoryKey: asyncHandler(async (req, res) => {
    const userId = req.user?.id || null;
    const effectiveId = userId || getChatSessionId(null, req.body?.sessionId || req.query.sessionId);
    const { key } = req.params;
    const deleted = await deleteUserFact(effectiveId, key, userId);
    return ApiResponse.success(res, {
      message: 'Xóa ký ức thành công',
      data: { deleted }
    });
  }),

  /**
   * Clear active session conversation history
   */
  clearSession: asyncHandler(async (req, res) => {
    const effectiveId = getChatSessionId(req.user?.id, req.body?.sessionId);
    clearSessionMemory(effectiveId);
    return ApiResponse.success(res, {
      message: 'Đã xóa lịch sử hội thoại',
      data: { cleared: true }
    });
  })
};
