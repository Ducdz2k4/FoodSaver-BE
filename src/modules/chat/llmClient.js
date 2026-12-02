import { env } from '../../config/env.js';

/**
 * Universal Groq LLM Client for FoodSaver
 * Uses qwen/qwen3.8-27b (flash mode: reasoning_effort='none') by default
 */

function isContextLengthErrorText(errText = '') {
  const lower = String(errText).toLowerCase();
  return (
    lower.includes('context_length') ||
    lower.includes('maximum context length') ||
    lower.includes('too many tokens') ||
    lower.includes('reduce the length')
  );
}

export async function generateLLMResponseWithMeta({
  messages = [],
  systemPrompt = '',
  maxTokens = 1000,
  temperature = 0.6,
  tools = null,
  toolChoice = null,
  responseFormat = null,
  signal = null
}) {
  const apiKey = env.groq?.apiKey || process.env.GROQ_API_KEY;
  const model = env.groq?.model || 'qwen/qwen3.8-27b';
  const apiUrl = (env.groq?.apiUrl || 'https://api.groq.com/openai/v1') + '/chat/completions';

  const fullMessages = [];
  if (systemPrompt) {
    fullMessages.push({ role: 'system', content: systemPrompt });
  }
  for (const m of messages) {
    const msg = { role: m.role || 'user', content: m.content ?? '' };
    if (m.tool_calls) msg.tool_calls = m.tool_calls;
    if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
    if (m.name) msg.name = m.name;
    fullMessages.push(msg);
  }

  const payload = {
    model,
    messages: fullMessages,
    max_completion_tokens: maxTokens,
    temperature,
    ...(model.includes('qwen3.8') ? { reasoning_effort: 'none' } : model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
    ...(Array.isArray(tools) && tools.length > 0
      ? { tools, tool_choice: toolChoice || 'auto', disable_tool_validation: true }
      : {}),
    ...(responseFormat ? { response_format: responseFormat } : {})
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {})
      });

      if (res.status === 429 && attempt === 0) {
        const retryAfterSec = Number(res.headers.get('retry-after') || 2);
        const waitMs = Math.min(4000, Math.max(1200, Math.ceil(retryAfterSec * 1000)));
        console.warn(`[Groq Rate Limit 429] Waiting ${waitMs}ms before retry on ${model}...`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (!res.ok) {
        const errText = await res.text();
        console.error('[Groq LLM Error]:', res.status, errText);
        const err = new Error(`Groq LLM failed: ${res.status}`);
        if (isContextLengthErrorText(errText)) err.isContextLengthError = true;
        throw err;
      }

      const data = await res.json();
      const choice = data.choices?.[0];
      return {
        content: choice?.message?.content?.trim() || '',
        finishReason: choice?.finish_reason || 'stop',
        toolCalls: Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []
      };
    } catch (err) {
      if (err.isContextLengthError || attempt === 1) throw err;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
}

export async function generateLLMResponse(opts) {
  const res = await generateLLMResponseWithMeta(opts);
  return res.content;
}

export async function streamLLMResponseWithMeta({
  messages = [],
  systemPrompt = '',
  onToken,
  maxTokens = 1000,
  temperature = 0.6,
  signal = null
}) {
  const apiKey = env.groq?.apiKey || process.env.GROQ_API_KEY;
  const model = env.groq?.model || 'qwen/qwen3.8-27b';
  const apiUrl = (env.groq?.apiUrl || 'https://api.groq.com/openai/v1') + '/chat/completions';

  const fullMessages = [];
  if (systemPrompt) {
    fullMessages.push({ role: 'system', content: systemPrompt });
  }
  for (const m of messages) {
    fullMessages.push({ role: m.role || 'user', content: m.content || '' });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: fullMessages,
          max_completion_tokens: maxTokens,
          temperature,
          ...(model.includes('qwen3.8') ? { reasoning_effort: 'none' } : model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
          stream: true
        }),
        ...(signal ? { signal } : {})
      });

      if (res.status === 429 && attempt === 0) {
        const retryAfterSec = Number(res.headers.get('retry-after') || 2);
        const waitMs = Math.min(4000, Math.max(1200, Math.ceil(retryAfterSec * 1000)));
        console.warn(`[Groq Stream Rate Limit 429] Waiting ${waitMs}ms before retry on ${model}...`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`Groq Stream failed: ${res.status} ${errText}`);
        if (isContextLengthErrorText(errText)) err.isContextLengthError = true;
        throw err;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let accumulatedContent = '';
      let buffer = '';
      let finishReason = 'stop';
      let sawFinishReason = false;
      let sawDoneMarker = false;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return;
        const raw = trimmed.slice(5).trim();
        if (!raw) return;
        if (raw === '[DONE]') {
          sawDoneMarker = true;
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
            sawFinishReason = true;
          }
          const delta = choice?.delta;
          if (delta?.content) {
            accumulatedContent += delta.content;
            if (onToken) {
              onToken(delta.content);
            }
          }
        } catch {}
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) handleLine(line);
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split('\n')) handleLine(line);
      }

      if (!sawFinishReason && !sawDoneMarker) {
        finishReason = 'early_eof';
      }

      return {
        content: accumulatedContent.trim(),
        finishReason
      };
    } catch (err) {
      if (err.name === 'AbortError' || err.isContextLengthError || attempt === 1) throw err;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
}

export async function streamLLMResponse(opts) {
  const res = await streamLLMResponseWithMeta(opts);
  return res.content;
}