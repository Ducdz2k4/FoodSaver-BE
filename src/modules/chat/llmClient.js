import { env } from '../../config/env.js';

/**
 * Universal LLM Client for FoodSaver
 * Primary: DeepSeek-V4.1-Flash (deepseek-flash)
 * Fallback: Groq (qwen/qwen3.8-27b)
 */

function stripRawToolMarkup(text = '') {
  return String(text || '')
    .replace(/<[｜|]\s*DSML\s*[｜|][\s\S]*$/i, '')
    .replace(/<\/?[｜|]\s*DSML\s*[｜|][^>]*>/gi, '')
    .trim();
}

function isContextLengthErrorText(errText = '') {
  const lower = String(errText).toLowerCase();
  return (
    lower.includes('context_length') ||
    lower.includes('maximum context length') ||
    lower.includes('too many tokens') ||
    lower.includes('reduce the length')
  );
}

function getOrderedProviders() {
  const providers = [];
  const dsKey = env.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY;
  if (dsKey) {
    providers.push({
      name: 'deepseek',
      apiKey: dsKey,
      model: env.deepseek?.model || process.env.DEEPSEEK_MODEL || 'deepseek-flash',
      apiUrl: (env.deepseek?.apiUrl || process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1') + '/chat/completions'
    });
  }

  const groqKey = env.groq?.apiKey || process.env.GROQ_API_KEY;
  if (groqKey) {
    providers.push({
      name: 'groq',
      apiKey: groqKey,
      model: env.groq?.model || process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
      apiUrl: (env.groq?.apiUrl || process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1') + '/chat/completions'
    });
  }

  // Fallback stub if neither key is set (e.g. mocked fetch in unit tests)
  if (providers.length === 0) {
    providers.push({
      name: 'deepseek',
      apiKey: '',
      model: 'deepseek-flash',
      apiUrl: 'https://api.deepseek.com/v1/chat/completions'
    });
  }

  return providers;
}

function buildMessages(systemPrompt, messages) {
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
  return fullMessages;
}

function buildProviderPayload(provider, { fullMessages, maxTokens, temperature, tools, toolChoice, responseFormat, stream }) {
  const isGroq = provider.name === 'groq';
  const isDeepSeek = provider.name === 'deepseek';
  const requestedTokens = Number(maxTokens || 1400);
  const effectiveMaxTokens =
    isGroq && provider.model.includes('qwen3.8')
      ? Math.min(Number(maxTokens || 700), 750)
      : isDeepSeek && requestedTokens >= 1000
        ? Math.max(requestedTokens, 2400)
        : requestedTokens;

  const payload = {
    model: provider.model,
    messages: fullMessages,
    temperature,
    ...(stream ? { stream: true } : {}),
    ...(isGroq ? { max_completion_tokens: effectiveMaxTokens } : { max_tokens: effectiveMaxTokens }),
    ...(isGroq && provider.model.includes('qwen3.8') ? { reasoning_effort: 'none' } : {}),
    ...(isDeepSeek && provider.model.includes('flash') ? { thinking: { type: 'disabled' } } : {}),
    ...(Array.isArray(tools) && tools.length > 0
      ? {
          tools,
          tool_choice: toolChoice || 'auto',
          ...(isGroq ? { disable_tool_validation: true } : {})
        }
      : {}),
    ...(responseFormat ? { response_format: responseFormat } : {})
  };
  return payload;
}

export async function generateLLMResponseWithMeta({
  messages = [],
  systemPrompt = '',
  maxTokens = 1200,
  temperature = 0.6,
  tools = null,
  toolChoice = null,
  responseFormat = null,
  signal = null
}) {
  const providers = getOrderedProviders();
  const fullMessages = buildMessages(systemPrompt, messages);
  let lastError = null;

  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    const payload = buildProviderPayload(provider, {
      fullMessages,
      maxTokens,
      temperature,
      tools,
      toolChoice,
      responseFormat,
      stream: false
    });

    try {
      const res = await fetch(provider.apiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {})
      });

      if (!res.ok) {
        const errText = await res.text();
        console.error(`[${provider.name} LLM Error]:`, res.status, errText);
        const err = new Error(`${provider.name} LLM failed: ${res.status}`);
        if (isContextLengthErrorText(errText)) {
          err.isContextLengthError = true;
          throw err;
        }
        throw err;
      }

      const data = await res.json();
      const choice = data.choices?.[0];
      const rawContent = choice?.message?.content?.trim() || '';
      return {
        content: stripRawToolMarkup(rawContent),
        finishReason: choice?.finish_reason || 'stop',
        toolCalls: Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [],
        providerUsed: provider.name,
        modelUsed: provider.model
      };
    } catch (err) {
      lastError = err;
      if (err.name === 'AbortError' || signal?.aborted || err.isContextLengthError) {
        throw err;
      }
      if (i < providers.length - 1) {
        console.warn(`[LLM Fallback] ${provider.name} failed (${err.message}), switching to ${providers[i + 1].name}...`);
      }
    }
  }

  throw lastError || new Error('All LLM providers failed');
}

export async function generateLLMResponse(opts) {
  const res = await generateLLMResponseWithMeta(opts);
  return res.content;
}

export async function streamLLMResponseWithMeta({
  messages = [],
  systemPrompt = '',
  onToken,
  maxTokens = 1200,
  temperature = 0.6,
  signal = null
}) {
  const providers = getOrderedProviders();
  const fullMessages = buildMessages(systemPrompt, messages);
  let lastError = null;

  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    const payload = buildProviderPayload(provider, {
      fullMessages,
      maxTokens,
      temperature,
      tools: null,
      toolChoice: null,
      responseFormat: null,
      stream: true
    });

    try {
      const res = await fetch(provider.apiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {})
      });

      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`${provider.name} Stream failed: ${res.status} ${errText}`);
        if (isContextLengthErrorText(errText)) {
          err.isContextLengthError = true;
          throw err;
        }
        throw err;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let accumulatedContent = '';
      let buffer = '';
      let finishReason = 'stop';
      let sawFinishReason = false;
      let sawDoneMarker = false;
      let hitToolMarkup = false;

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
          if (delta?.content && !hitToolMarkup) {
            const candidate = accumulatedContent + delta.content;
            if (/<[｜|]\s*DSML/i.test(candidate)) {
              hitToolMarkup = true;
              const clean = stripRawToolMarkup(candidate);
              const extra = clean.slice(accumulatedContent.length);
              accumulatedContent = clean;
              if (extra && onToken) onToken(extra);
              return;
            }
            accumulatedContent = candidate;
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
      lastError = err;
      if (err.name === 'AbortError' || signal?.aborted || err.isContextLengthError) {
        throw err;
      }
      if (i < providers.length - 1) {
        console.warn(`[LLM Stream Fallback] ${provider.name} failed (${err.message}), switching to ${providers[i + 1].name}...`);
      }
    }
  }

  throw lastError || new Error('All LLM stream providers failed');
}

export async function streamLLMResponse(opts) {
  const res = await streamLLMResponseWithMeta(opts);
  return res.content;
}
