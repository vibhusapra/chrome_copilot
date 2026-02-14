import {
  normalizeOpenAIModel,
  shouldUseMaxCompletionTokens,
  supportsTemperature,
} from './contracts.js';

const RETRYABLE_OPENAI_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_REASONING_COMPLETION_TOKENS = 4096;
const MAX_NON_REASONING_TOKENS = 4096;

function clampTokenLimit(value, max) {
  const limit = Math.floor(Number(value) || 0);
  if (!Number.isFinite(limit)) return max;
  if (limit < 256) return 256;
  if (limit > max) return max;
  return limit;
}

function getTokenLimit(expectJson, options = {}, maxTokenCap = MAX_NON_REASONING_TOKENS) {
  const requested = Number(
    options.maxCompletionTokens ??
      options.maxTokens ??
      (Number.isFinite(Number(options.tokenLimit)) ? options.tokenLimit : 0),
  );

  if (Number.isFinite(requested) && requested > 0) {
    return clampTokenLimit(requested, maxTokenCap);
  }

  return clampTokenLimit(expectJson ? 2200 : 1200, maxTokenCap);
}

export function buildChatRequestPayload(messages, model, options = {}) {
  const normalizedModel = normalizeOpenAIModel(model);
  const expectJson = Boolean(options.expectJson);
  const maxTokenCap = shouldUseMaxCompletionTokens(normalizedModel)
    ? MAX_REASONING_COMPLETION_TOKENS
    : MAX_NON_REASONING_TOKENS;
  const tokenLimit = getTokenLimit(expectJson, options, maxTokenCap);

  return {
    model: normalizedModel,
    messages: Array.isArray(messages) ? messages : [],
    n: 1,
    top_p: 1,
    ...(supportsTemperature(normalizedModel) ? { temperature: 0.25 } : {}),
    ...(shouldUseMaxCompletionTokens(normalizedModel)
      ? { max_completion_tokens: clampTokenLimit(tokenLimit, maxTokenCap) }
      : { max_tokens: clampTokenLimit(tokenLimit, maxTokenCap) }),
    ...(expectJson ? { response_format: { type: 'json_object' } } : {}),
  };
}

export function normalizeCompletionResponse(rawResponse) {
  if (!rawResponse || typeof rawResponse !== 'object') {
    return {
      raw: rawResponse,
      choices: [],
    };
  }

  return {
    raw: rawResponse,
    choices: Array.isArray(rawResponse.choices) ? rawResponse.choices : [],
    usage: rawResponse.usage || null,
    id: rawResponse.id || '',
    model: rawResponse.model || '',
    created: rawResponse.created || 0,
    object: rawResponse.object || null,
  };
}

export function parseJsonObject(raw) {
  if (!raw || typeof raw !== 'string') {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch (_error) {
    return null;
  }
}

function extractContentFromMessage(message) {
  if (typeof message?.content === 'string') {
    return {
      text: message.content,
      refusal: '',
    };
  }

  if (Array.isArray(message?.content)) {
    let refusal = '';
    const parts = message.content.map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (!part || typeof part !== 'object') {
        return '';
      }
      if (!refusal && typeof part.refusal === 'string') {
        refusal = part.refusal;
      }
      if (typeof part.text === 'string') {
        return part.text;
      }
      return '';
    });
    return {
      text: parts.join(''),
      refusal,
    };
  }

  return {
    text: '',
    refusal: '',
  };
}

export function extractCompletionContent(completionResponse) {
  const normalized = normalizeCompletionResponse(completionResponse);
  const choice = normalized.choices[0];
  if (!choice) {
    throw new Error('OpenAI returned no choices.');
  }

  const message = choice.message || {};
  const contentParts = extractContentFromMessage(message);
  const content = contentParts.text || '';
  const refusalFromArray = contentParts.refusal || '';
  const refusal = typeof message.refusal === 'string'
    ? message.refusal
    : typeof refusalFromArray === 'string'
      ? refusalFromArray
      : '';
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const finishReason = choice.finish_reason || null;
  const text = String(content || '').trim();

  if (!text) {
    if (refusal) {
      throw new Error(`OpenAI refused: ${refusal}`);
    }

    if (toolCalls.length > 0) {
      throw new Error('Model returned tool call (not supported in this flow).');
    }

    if (finishReason === 'length') {
      throw new Error('OpenAI output was truncated before final text.');
    }

    if (finishReason === 'content_filter') {
      throw new Error('OpenAI output was filtered.');
    }

    if (finishReason) {
      throw new Error(`OpenAI stopped with reason: ${finishReason}.`);
    }

    throw new Error('OpenAI returned empty content.');
  }

  return {
    content: text,
    refusal,
    toolCalls,
    finishReason,
    choice,
    rawResponse: normalized.raw,
  };
}

export function shouldRetryOpenAIStatus(status) {
  return RETRYABLE_OPENAI_STATUSES.has(Number(status));
}

export function getRetryDelayMs(attempt, baseMs = 600, jitterMs = 0) {
  const normalizedAttempt = Number(attempt) || 0;
  const clampJitter = Math.max(0, Math.floor(Number(jitterMs) || 0));
  return Math.min(6000, Math.pow(2, normalizedAttempt) * baseMs) + clampJitter;
}
