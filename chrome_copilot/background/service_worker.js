import {
  DEFAULT_SETTINGS,
  MAX_CHAT_MESSAGES_IN_PROMPT,
  normalizeOpenAIModel,
  shouldUseMaxCompletionTokens,
  STORAGE_KEYS,
  RUNTIME_MESSAGE_TYPES,
} from '../lib/contracts.js';
import {
  buildChatRequestPayload,
  extractCompletionContent,
  getRetryDelayMs,
  normalizeCompletionResponse,
  parseJsonObject,
  shouldRetryOpenAIStatus,
} from '../lib/openai-client.js';

const state = {
  apiKey: null,
  settings: { ...DEFAULT_SETTINGS },
  summaryCache: new Map(),
  chatSessions: new Map(),
  pendingContext: new Map(),
  inFlightSummaries: new Set(),
};

const openAIEndpoint = 'https://api.openai.com/v1/chat/completions';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const MAX_OPENAI_RETRIES = 2;
const USER_GESTURE_REQUIRED_ERROR = 'may only be called in response to a user gesture';
const MAX_OPENAI_TOKEN_LIMIT = 4096;
const TOKEN_RETRY_INCREMENT = 1200;
const MAX_SUMMARY_CHUNK_PARALLELISM = 3;

function sanitizeText(value, limit = 2000) {
  if (!value) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, limit);
}

function isUserGestureRequiredError(error) {
  const message = String(error?.message || '').toLowerCase();
  return message.includes(USER_GESTURE_REQUIRED_ERROR);
}

async function openSidePanelForTab(tabId) {
  await chrome.sidePanel.setOptions({
    enabled: true,
    path: 'sidepanel/panel.html',
    tabId,
  });

  try {
    await chrome.sidePanel.open({ tabId });
    return { opened: true };
  } catch (error) {
    if (isUserGestureRequiredError(error)) {
      return { opened: false, reason: 'requires_user_gesture' };
    }
    return { opened: false, reason: String(error?.message || 'unknown') };
  }
}

function redactSensitive(text) {
  if (!text) return text;
  return String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/sk-[A-Za-z0-9]{8,}/gi, '[redacted-token]')
    .replace(/\b(?:\+?\d[\d\-\s()]{7,}\d)\b/g, '[redacted-phone]');
}

function isJsonPayload(payload) {
  return payload && typeof payload === 'object' && !Array.isArray(payload) && Array.isArray(payload.items);
}

function createTimeout(ms) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Request timed out')), ms);
  return { controller, timeout };
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch (_error) {
    return null;
  }
}

function getResponseErrorText(body, fallback) {
  if (!body) {
    return fallback;
  }

  if (typeof body === 'string') {
    return body;
  }

  if (typeof body.message === 'string') {
    return body.message;
  }

  if (body.error) {
    if (typeof body.error === 'string') {
      return body.error;
    }
    if (typeof body.error.message === 'string') {
      return body.error.message;
    }
  }

  return fallback;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function describeOpenAIError({ model, status, requestId, finishReason, message, attempt }) {
  console.warn('[Page Copilot] OpenAI call failed', {
    model,
    status: status || 'request',
    requestId: requestId || 'unknown',
    finish_reason: finishReason || null,
    message,
    attempt: attempt + 1,
  });
}

function extractDeltaText(value) {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (typeof part.refusal === 'string') return '';
        if (typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }

  return '';
}

async function parseStreamingChatCompletion(response, onChunk) {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('OpenAI streaming response is not supported in this browser context.');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  const aggregated = {
    content: '',
    refusal: '',
    toolCalls: [],
    finishReason: null,
    raw: {},
  };

  const consumeEvent = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') return;

    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch (_error) {
      throw new Error('OpenAI returned invalid streaming JSON payload.');
    }

    if (payload.error) {
      const message = typeof payload.error.message === 'string'
        ? payload.error.message
        : String(payload.error || 'Unknown stream error');
      throw new Error(message);
    }

    aggregated.raw = {
      ...aggregated.raw,
      id: payload.id || aggregated.raw.id,
      model: payload.model || aggregated.raw.model,
      created: payload.created || aggregated.raw.created,
      object: payload.object || aggregated.raw.object,
      usage: payload.usage || aggregated.raw.usage,
    };

    const firstChoice = Array.isArray(payload.choices) ? payload.choices[0] : null;
    if (!firstChoice) {
      return;
    }

    if (typeof firstChoice.delta?.refusal === 'string') {
      aggregated.refusal = firstChoice.delta.refusal;
    }

    if (Array.isArray(firstChoice.delta?.tool_calls)) {
      aggregated.toolCalls = aggregated.toolCalls.concat(firstChoice.delta.tool_calls);
    }

    if (Array.isArray(firstChoice.delta?.content)) {
      const refusalPart = firstChoice.delta.content.find(
        (part) => part && typeof part === 'object' && typeof part.refusal === 'string',
      );
      if (typeof refusalPart?.refusal === 'string' && !aggregated.refusal) {
        aggregated.refusal = refusalPart.refusal;
      }
    }

    if (firstChoice.message && Array.isArray(firstChoice.message.tool_calls)) {
      aggregated.toolCalls = aggregated.toolCalls.concat(firstChoice.message.tool_calls);
    }

    const deltaText = extractDeltaText(firstChoice.delta?.content);
    if (deltaText) {
      aggregated.content += deltaText;
      if (typeof onChunk === 'function') {
        onChunk(deltaText, {
          content: aggregated.content,
          choice: firstChoice,
          refusal: aggregated.refusal,
          toolCalls: aggregated.toolCalls,
          finishReason: aggregated.finishReason,
        });
      }
    }

    if (typeof firstChoice.finish_reason === 'string') {
      aggregated.finishReason = firstChoice.finish_reason;
    }

    if (typeof firstChoice.delta?.content === 'undefined' && typeof firstChoice.delta === 'object') {
      const messageText = extractDeltaText(firstChoice.message?.content);
      if (messageText) {
        aggregated.content += messageText;
        if (typeof onChunk === 'function') {
          onChunk(messageText, {
            content: aggregated.content,
            choice: firstChoice,
            refusal: aggregated.refusal,
            toolCalls: aggregated.toolCalls,
            finishReason: aggregated.finishReason,
          });
        }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      if (buffer.trim()) {
        const events = buffer.split('\n\n');
        for (const eventText of events) {
          const lines = eventText.split('\n').map((line) => line.trim()).filter(Boolean);
          for (const line of lines) {
            if (!line.startsWith('data:')) {
              continue;
            }
            consumeEvent(line.replace(/^data:\s*/, ''));
          }
        }
      }
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';

    for (const eventText of events) {
      const lines = eventText.split('\n').map((line) => line.trim()).filter(Boolean);
      for (const line of lines) {
        if (!line.startsWith('data:')) {
          continue;
        }
        consumeEvent(line.replace(/^data:\s*/, ''));
      }
    }
  }

  const normalizedResponse = {
    id: aggregated.raw.id || '',
    model: aggregated.raw.model || '',
    created: aggregated.raw.created || 0,
    object: aggregated.raw.object || null,
    usage: aggregated.raw.usage || null,
    choices: [
      {
        message: {
          content: aggregated.content,
          refusal: aggregated.refusal,
          tool_calls: aggregated.toolCalls,
        },
        finish_reason: aggregated.finishReason,
      },
    ],
  };

  return normalizeCompletionResponse(normalizedResponse);
}

async function runWithConcurrency(items, worker, concurrency = MAX_SUMMARY_CHUNK_PARALLELISM) {
  const limit = Math.max(1, Math.min(items.length, Number(concurrency) || 1));
  const output = new Array(items.length);
  let next = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const current = next;
        next += 1;
        output[current] = await worker(items[current], current, output);
      }
    }),
  );

  return output;
}

async function callOpenAI(messages, settings, expectJson = false, requestOptions = {}) {
  if (!state.apiKey) {
    throw new Error('No API key configured. Open settings and add one.');
  }

  const normalizedModel = normalizeOpenAIModel(settings.openaiModel);
  if (normalizedModel !== settings.openaiModel) {
    settings.openaiModel = normalizedModel;
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('OpenAI request requires a non-empty messages array.');
  }
  for (const message of messages) {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string' || !('content' in message)) {
      throw new Error('OpenAI request contains invalid message payload.');
    }
  }

  const shouldStream = Boolean(requestOptions.stream) && !expectJson;
  const tokenAwarePayload = buildChatRequestPayload(messages, normalizedModel, { expectJson, ...requestOptions });
  const tokenField = shouldUseMaxCompletionTokens(normalizedModel)
    ? 'max_completion_tokens'
    : 'max_tokens';
  let tokenBudget = tokenAwarePayload[tokenField] || 0;
  const fallbackErrorMessage = expectJson
    ? 'OpenAI response_format=json_object returned non-JSON output.'
    : 'OpenAI content was not returned.';

  const { controller, timeout } = createTimeout(settings.requestTimeoutMs);
  try {
    for (let attempt = 0; attempt <= MAX_OPENAI_RETRIES; attempt += 1) {
      if (attempt > 0) {
        await sleep(getRetryDelayMs(attempt - 1, 600, Math.floor(Math.random() * 200)));
      }

      let response;
      try {
        const requestBody = {
          ...tokenAwarePayload,
          [tokenField]: tokenBudget,
          ...(shouldStream ? { stream: true } : {}),
        };

        response = await fetch(openAIEndpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${state.apiKey}`,
            'Content-Type': 'application/json',
          },
          signal: controller.signal,
          body: JSON.stringify(requestBody),
        });
      } catch (error) {
        describeOpenAIError({
          model: normalizedModel,
          status: 'network',
          message: error?.message || fallbackErrorMessage,
          attempt,
        });

        if (attempt < MAX_OPENAI_RETRIES) {
          continue;
        }

        throw new Error(`OpenAI transport error: ${error?.message || 'Unknown network error.'}`);
      }

      const requestId = response.headers.get('x-request-id') || 'unknown';

      if (shouldStream) {
        if (!response.ok) {
          const rawText = await response.text();
          const parsedBody = safeParseJson(rawText);
          const bodyMessage = getResponseErrorText(
            parsedBody || rawText,
            rawText ? rawText.slice(0, 200) : fallbackErrorMessage,
          );
          const isRetryable = shouldRetryOpenAIStatus(response.status);
          describeOpenAIError({
            model: normalizedModel,
            status: response.status,
            requestId,
            message: bodyMessage,
            attempt,
          });

          if (isRetryable && attempt < MAX_OPENAI_RETRIES) {
            continue;
          }

          throw new Error(`OpenAI returned ${response.status}: ${bodyMessage.slice(0, 200)}`);
        }

        let normalizedResponse;
        try {
          normalizedResponse = await parseStreamingChatCompletion(response, requestOptions.onChunk);
        } catch (error) {
          describeOpenAIError({
            model: normalizedModel,
            status: response.status,
            requestId,
            message: error?.message || fallbackErrorMessage,
            attempt,
          });
          if (attempt < MAX_OPENAI_RETRIES) {
            continue;
          }
          throw error;
        }

        try {
          const completion = extractCompletionContent(normalizedResponse);
          if (expectJson) {
            const parsed = parseJsonObject(completion.content);
            if (!parsed) {
              throw new Error('OpenAI response_format=json_object returned non-JSON output.');
            }
            return parsed;
          }
          return completion.content;
        } catch (error) {
          const isLengthError = error?.message === 'OpenAI output was truncated before final text.';
          const canRetryWithMoreTokens =
            isLengthError &&
            attempt < MAX_OPENAI_RETRIES &&
            Number.isFinite(tokenBudget) &&
            tokenBudget < MAX_OPENAI_TOKEN_LIMIT;

          if (canRetryWithMoreTokens) {
            tokenBudget = clamp(
              Number(tokenBudget || 900) + TOKEN_RETRY_INCREMENT,
              256,
              MAX_OPENAI_TOKEN_LIMIT,
            );
            continue;
          }

          describeOpenAIError({
            model: normalizedModel,
            status: response.status,
            requestId,
            finishReason: error?.finishReason || (normalizedResponse?.choices?.[0]?.finish_reason || null),
            message: error?.message || fallbackErrorMessage,
            attempt,
          });
          throw error;
          }
      }

      const rawText = await response.text();
      const parsedBody = safeParseJson(rawText);
      const bodyMessage = getResponseErrorText(
        parsedBody || rawText,
        rawText ? rawText.slice(0, 200) : fallbackErrorMessage,
      );

      if (!response.ok) {
        const isRetryable = shouldRetryOpenAIStatus(response.status);
        describeOpenAIError({
          model: normalizedModel,
          status: response.status,
          requestId,
          message: bodyMessage,
          attempt,
        });

        if (isRetryable && attempt < MAX_OPENAI_RETRIES) {
          continue;
        }

        throw new Error(`OpenAI returned ${response.status}: ${bodyMessage.slice(0, 200)}`);
      }

      if (!parsedBody || typeof parsedBody !== 'object') {
        describeOpenAIError({
          model: normalizedModel,
          status: response.status,
          requestId,
          message: `OpenAI returned invalid JSON response: ${bodyMessage.slice(0, 200)}`,
          attempt,
        });
        throw new Error('OpenAI returned invalid JSON response.');
      }

      const normalizedResponse = normalizeCompletionResponse(parsedBody);

      try {
        const completion = extractCompletionContent(normalizedResponse);

        if (expectJson) {
          const parsed = parseJsonObject(completion.content);
          if (!parsed) {
            throw new Error('OpenAI response_format=json_object returned non-JSON output.');
          }
          return parsed;
        }

        return completion.content;
      } catch (error) {
        const isLengthError = error?.message === 'OpenAI output was truncated before final text.';
        const canRetryWithMoreTokens =
          isLengthError &&
          attempt < MAX_OPENAI_RETRIES &&
          Number.isFinite(tokenBudget) &&
          tokenBudget < MAX_OPENAI_TOKEN_LIMIT;

        if (canRetryWithMoreTokens) {
          tokenBudget = clamp(
            Number(tokenBudget || 900) + TOKEN_RETRY_INCREMENT,
            256,
            MAX_OPENAI_TOKEN_LIMIT,
          );
          continue;
        }

        describeOpenAIError({
          model: normalizedModel,
          status: response.status,
          requestId,
          finishReason: error?.finishReason || (normalizedResponse.choices?.[0]?.finish_reason || null),
          message: error?.message || fallbackErrorMessage,
          attempt,
        });
        throw error;
      }
    }
  } finally {
    clearTimeout(timeout);
  }
}

function splitSectionsIntoChunks(sections, budgetChars) {
  const chunks = [];
  let active = [];
  let currentSize = 0;

  for (const section of sections) {
    const sectionText = sanitizeText(redactSensitive(section.text || ''), budgetChars);
    const chunkSection = {
      ...section,
      text: sectionText,
    };

    const sectionSize = chunkSection.text.length;
    if (active.length && currentSize + sectionSize > budgetChars) {
      chunks.push(active);
      active = [];
      currentSize = 0;
    }

    active.push(chunkSection);
    currentSize += sectionSize;
  }

  if (active.length) {
    chunks.push(active);
  }

  return chunks;
}

async function summarizeChunk(chunk, pageMeta, settings, chunkIndex, totalChunks) {
  const systemPrompt = `You are a strict JSON assistant.
Return exactly:
{
  "overallSummary":"",
  "items":[{"sectionId":"","summary":"","keyPoints":[""]}]
}
Use sectionId exactly as provided.
No markdown, no extra commentary, no invented facts.`;

  const userPrompt = `
Page title: ${pageMeta.title || 'Unknown'}
Page URL: ${pageMeta.url || 'Unknown'}
Language: ${pageMeta.language || 'en'}
Chunk ${chunkIndex} of ${totalChunks}

Summarize these sections in JSON output.
Sections:
${JSON.stringify(
    chunk.map((section) => ({
      sectionId: section.id,
      title: section.title,
      level: section.level,
      text: section.text,
    })),
    null,
    2,
  )}`;

  const assistantData = await callOpenAI(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    settings,
    true,
    {
      maxTokens: 3200,
    },
  );

  const safeItems = (Array.isArray(assistantData.items) ? assistantData.items : []).map((item) => ({
    sectionId: item.sectionId || '',
    summary: sanitizeText(redactSensitive(item.summary || ''), 700),
    keyPoints: Array.isArray(item.keyPoints)
      ? item.keyPoints.map((point) => sanitizeText(redactSensitive(point), 180)).filter(Boolean)
      : [],
  }));

  return {
    overallSummary: sanitizeText(redactSensitive(assistantData.overallSummary || ''), 900),
    items: safeItems,
  };
}

function isTruncationError(error) {
  return String(error?.message || '').includes('truncated before final text');
}

async function summarizeChunkWithFallback(chunk, pageMeta, settings, chunkIndex, totalChunks, depth = 0) {
  try {
    return await summarizeChunk(chunk, pageMeta, settings, chunkIndex, totalChunks);
  } catch (error) {
    if (!isTruncationError(error) || chunk.length <= 1 || depth > 4) {
      return {
        overallSummary: '',
        items: buildFallbackSummary(chunk),
      };
    }

    const mid = Math.max(1, Math.floor(chunk.length / 2));
    const left = await summarizeChunkWithFallback(
      chunk.slice(0, mid),
      pageMeta,
      settings,
      chunkIndex,
      totalChunks,
      depth + 1,
    );
    const right = await summarizeChunkWithFallback(
      chunk.slice(mid),
      pageMeta,
      settings,
      chunkIndex,
      totalChunks,
      depth + 1,
    );

    const mergedItems = [...(left.items || []), ...(right.items || [])];
    const overallSummary = left.overallSummary || right.overallSummary || '';

    return {
      overallSummary: sanitizeText(overallSummary, 900),
      items: mergedItems.filter(Boolean),
    };
  }
}

async function consolidateOverallSummary(items, settings, pageMeta) {
  const summaryPrompt = `Create one compact overview for this entire page.
Return only JSON: {"overallSummary":"..."}.
Items:
${JSON.stringify(items, null, 2)}`;

  const response = await callOpenAI(
    [
      { role: 'system', content: 'You summarize content into concise JSON only.' },
      { role: 'user', content: summaryPrompt },
    ],
    settings,
    true,
    {
      maxTokens: 1600,
    },
  );

  return sanitizeText(redactSensitive(response?.overallSummary || ''), 900);
}

function buildFallbackSummary(sections) {
  return sections.map((section) => ({
    sectionId: section.id,
    summary: sanitizeText(redactSensitive(section.text.slice(0, 260)), 260),
    keyPoints: [],
  }));
}

async function summarizePageContent(pagePayload, settings) {
  const sections = Array.isArray(pagePayload.sections) ? pagePayload.sections : [];
  if (!sections.length) {
    return {
      overallSummary: 'No readable sections were found on this page.',
      items: [],
    };
  }

  const budget = clamp(Math.max(600, Number(settings.payloadBudgetChars || DEFAULT_SETTINGS.payloadBudgetChars)), 1000, 30000);
  const chunks = splitSectionsIntoChunks(sections, budget);
  const allItems = [];
  let overallSummary = '';

  const chunkWork = chunks.map((chunk, index) => ({
    chunk,
    index,
    chunkIndex: index + 1,
  }));

  const chunkResults = await runWithConcurrency(
    chunkWork,
    async (item) => {
      const chunkResult = await summarizeChunkWithFallback(
        item.chunk,
        pagePayload,
        settings,
        item.chunkIndex,
        chunks.length,
      ).catch(() => ({
        overallSummary: '',
        items: buildFallbackSummary(item.chunk),
      }));
      return {
        index: item.index,
        result: chunkResult,
      };
    },
    MAX_SUMMARY_CHUNK_PARALLELISM,
  );

  for (const chunkResult of chunkResults) {
    if (!chunkResult || !chunkResult.result) {
      continue;
    }
    const result = chunkResult.result;
    if (result?.items?.length) {
      allItems.push(...result.items);
    }
    if (chunkResult.index === 0 && result.overallSummary) {
      overallSummary = result.overallSummary || '';
    }
  }

  if (!allItems.length) {
    const fallback = buildFallbackSummary(sections);
    return {
      overallSummary: pagePayload?.sections?.[0]?.text
        ? sanitizeText(redactSensitive(pagePayload.sections[0].text), 900)
        : 'No section summary produced.',
      items: fallback,
    };
  }

  if (chunks.length > 1) {
    try {
      const combinedSummary = await consolidateOverallSummary(allItems, settings, pagePayload);
      if (combinedSummary) {
        overallSummary = combinedSummary;
      }
    } catch (_e) {
      // keep previous summary if consolidation fails.
    }
  }

  const itemBySection = new Map();
  allItems.forEach((item) => {
    if (item.sectionId) {
      itemBySection.set(item.sectionId, item);
    }
  });

  const orderedItems = sections
    .map((section) => itemBySection.get(section.id) || {
      sectionId: section.id,
      summary: 'Summary unavailable.',
      keyPoints: [],
    })
    .filter(Boolean);

  return {
    overallSummary: overallSummary || 'No overall summary produced.',
    items: orderedItems,
  };
}

function getPageFingerprint(payload) {
  return `${payload?.url || ''}::${payload?.title || ''}::${payload?.language || ''}`;
}

function normalizeSections(payload) {
  const sections = Array.isArray(payload.sections) ? payload.sections : [];
  return {
    ...payload,
    sections: sections
      .filter((section) => section && section.id && String(section.text || '').trim())
      .map((section, index) => ({
        id: section.id || `section-${index}`,
        title: sanitizeText(section.title || `Section ${index + 1}`, 180),
        level: clamp(Number(section.level) || 2, 1, 6),
        text: sanitizeText(redactSensitive(section.text), state.settings.maxSectionChars),
        anchor: section.anchor || '',
        charCount: sanitizeText(section.text).length,
      })),
  };
}

function sendToPanel(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, () => resolve());
  });
}

function notifyError(tabId, errorMessage) {
  return sendToPanel({
    type: RUNTIME_MESSAGE_TYPES.SUMMARIZE_ERROR,
    payload: {
      tabId,
      message: errorMessage,
    },
  });
}

function createRuntimeResponse(tabId, messagePayload) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(
      tabId,
      messagePayload,
      (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!response?.ok) {
          reject(new Error(response?.error || 'Section extraction failed.'));
          return;
        }
        resolve(response.payload);
      },
    );
  });
}

async function ensureContentScriptInjected(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/content-script.js'],
    });
    return true;
  } catch (error) {
    return false;
  }
}

function isMissingContentScriptError(message) {
  const text = String(message || '').toLowerCase();
  return (
    text.includes('receiving end does not exist')
    || text.includes('could not establish connection')
    || text.includes('message port closed before a response was received')
  );
}

async function requestSections(tabId, visibleOnly) {
  const messagePayload = { type: 'extract.sections', payload: { visibleOnly: Boolean(visibleOnly) } };

  try {
    return await createRuntimeResponse(tabId, messagePayload);
  } catch (error) {
    if (isMissingContentScriptError(error.message)) {
      const injected = await ensureContentScriptInjected(tabId);
      if (injected) {
        return createRuntimeResponse(tabId, messagePayload);
      }
      throw new Error('Content script is not available on this page. Open a regular webpage and try again.');
    }
    throw error;
  }
}

function cacheSummary(tabId, payload, summary) {
  state.summaryCache.set(tabId, {
    signature: getPageFingerprint(payload),
    summary,
    page: {
      url: payload.url,
      title: payload.title,
      language: payload.language,
      sections: payload.sections,
    },
    cachedAt: Date.now(),
  });
}

function getCachedSummary(tabId, payload) {
  const cached = state.summaryCache.get(tabId);
  if (!cached) return null;

  const fingerprint = getPageFingerprint(payload);
  if (cached.signature !== fingerprint) return null;
  return cached;
}

function getChatSession(tabId) {
  const existing = state.chatSessions.get(tabId);
  if (existing) {
    return existing;
  }
  const created = {
    tabId,
    messages: [],
    context: null,
  };
  state.chatSessions.set(tabId, created);
  return created;
}

function appendChatMessage(tabId, role, content) {
  const session = getChatSession(tabId);
  session.messages.push({ role, content: sanitizeText(content, 2000) });
  session.messages = session.messages.slice(-MAX_CHAT_MESSAGES_IN_PROMPT);
}

function getChatHistory(tabId) {
  const session = getChatSession(tabId);
  return session.messages.slice(-MAX_CHAT_MESSAGES_IN_PROMPT);
}

async function handleSummarize(tabId, visibleOnly, force = false) {
  if (!tabId) {
    throw new Error('No active tab id provided.');
  }

  if (state.inFlightSummaries.has(tabId)) {
    throw new Error('Summary already running for this tab.');
  }

  state.inFlightSummaries.add(tabId);
  try {
    await sendToPanel({
      type: RUNTIME_MESSAGE_TYPES.SUMMARIZE_RESULT,
      payload: {
        tabId,
        stage: 'extracting',
        status: 'started',
      },
    });

    const rawPayload = await requestSections(tabId, visibleOnly);
    const payload = normalizeSections(rawPayload);

    if (!payload.sections.length) {
      throw new Error('No readable sections found.');
    }

    if (!force) {
      const cached = getCachedSummary(tabId, payload);
      if (cached?.summary) {
        await sendToPanel({
          type: RUNTIME_MESSAGE_TYPES.SUMMARIZE_RESULT,
          payload: {
            tabId,
            page: cached.page,
            result: cached.summary,
            cached: true,
          },
        });
        return cached.summary;
      }
    }

    const result = await summarizePageContent(payload, state.settings);
    cacheSummary(tabId, payload, result);

    await sendToPanel({
      type: RUNTIME_MESSAGE_TYPES.SUMMARIZE_RESULT,
      payload: {
        tabId,
        page: {
          url: payload.url,
          title: payload.title,
          language: payload.language,
          sections: payload.sections,
          signature: getPageFingerprint(payload),
        },
        result,
        cached: false,
      },
    });

    return result;
  } finally {
    state.inFlightSummaries.delete(tabId);
  }
}

async function handleChat(tabId, messageText, context = {}) {
  const session = getChatSession(tabId);
  const latestSummary = state.summaryCache.get(tabId)?.summary;
  const sectionSummary =
    (Array.isArray(latestSummary?.items) && context.sectionId)
      ? latestSummary.items.find((item) => item.sectionId === context.sectionId)
      : null;

  const chatContext = [
    latestSummary?.overallSummary ? `Page summary: ${latestSummary.overallSummary}` : null,
    sectionSummary ? `Section summary: ${sectionSummary.summary}` : null,
    context.selectedText ? `Selected text: ${sanitizeText(redactSensitive(context.selectedText), 1800)}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  const systemPrompt = `You are a concise page assistant. Only use facts from this context.
If the question is vague, ask for a target section or tighter question.
Do not fabricate links.`;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...getChatHistory(tabId),
    {
      role: 'user',
      content: `Context:\n${chatContext || 'No specific context loaded.'}\n\nQuestion:\n${messageText}`,
    },
  ];

  let streamedText = '';
  const answer = await callOpenAI(
    messages,
    state.settings,
    false,
    {
      stream: true,
      onChunk: (chunk) => {
        if (!chunk) return;
        streamedText += chunk;
        sendToPanel({
          type: RUNTIME_MESSAGE_TYPES.CHAT_RESULT,
          payload: {
            tabId,
            message: {
              role: 'assistant',
              content: streamedText,
            },
            status: 'pending',
          },
        });
      },
    },
  );
  const sanitized = sanitizeText(redactSensitive(answer), 3000);
  if (!sanitized) {
    throw new Error('Model returned an empty reply.');
  }

  appendChatMessage(tabId, 'user', messageText);
  appendChatMessage(tabId, 'assistant', sanitized);

  await sendToPanel({
    type: RUNTIME_MESSAGE_TYPES.CHAT_RESULT,
    payload: {
      tabId,
      message: { role: 'assistant', content: sanitized },
      status: 'done',
    },
  });

  return sanitized;
}

function loadSavedConfig() {
  return chrome.storage.local
    .get([STORAGE_KEYS.OPENAI_KEY, STORAGE_KEYS.SETTINGS])
    .then((stored) => {
      state.apiKey = stored[STORAGE_KEYS.OPENAI_KEY] || null;
      state.settings = {
        ...DEFAULT_SETTINGS,
        ...(stored[STORAGE_KEYS.SETTINGS] || {}),
      };
      state.settings.openaiModel = normalizeOpenAIModel(state.settings.openaiModel);
    });
}

function clearTabCache(tabId) {
  state.summaryCache.delete(tabId);
  state.chatSessions.delete(tabId);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;

  if (changes[STORAGE_KEYS.OPENAI_KEY]) {
    state.apiKey = changes[STORAGE_KEYS.OPENAI_KEY].newValue || null;
  }

  if (changes[STORAGE_KEYS.SETTINGS]) {
    state.settings = {
      ...DEFAULT_SETTINGS,
      ...(changes[STORAGE_KEYS.SETTINGS].newValue || {}),
    };
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    clearTabCache(tabId);
  }
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) {
    clearTabCache(details.tabId);
  }
});

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  clearTabCache(details.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabCache(tabId);
  state.pendingContext.delete(tabId);
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadSavedConfig();
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-copilot') return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab?.id) return;

    await openSidePanelForTab(activeTab.id);
  } catch (error) {
    console.error('[Page Copilot] Failed to handle side panel command:', error);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === RUNTIME_MESSAGE_TYPES.CONFIG_GET) {
        sendResponse({
          ok: true,
          payload: {
            apiKeySet: Boolean(state.apiKey),
            settings: state.settings,
          },
        });
        return;
      }

      if (message?.type === RUNTIME_MESSAGE_TYPES.CONFIG_UPDATE) {
        const updates = message.payload || {};
        state.apiKey = updates.openaiApiKey === undefined ? state.apiKey : updates.openaiApiKey;
        state.settings = {
          ...state.settings,
          ...(updates.settings || {}),
        };
        state.settings.openaiModel = normalizeOpenAIModel(state.settings.openaiModel);

        await chrome.storage.local.set({
          [STORAGE_KEYS.OPENAI_KEY]: state.apiKey,
          [STORAGE_KEYS.SETTINGS]: state.settings,
        });

        sendResponse({ ok: true });
        return;
      }

      if (message?.type === RUNTIME_MESSAGE_TYPES.CHAT_CONTEXT_GET) {
        const tabId = message.payload?.tabId;
        sendResponse({
          ok: true,
          payload: state.pendingContext.get(tabId) || null,
        });
        state.pendingContext.delete(tabId);
        return;
      }

      if (message?.type === RUNTIME_MESSAGE_TYPES.SUMMARIZE_REQUEST) {
        if (!state.apiKey) {
          sendResponse({ ok: false, error: 'No API key configured.' });
          return;
        }
        const targetTabId =
          message.payload?.tabId ||
          sender?.tab?.id ||
          (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
        const visibleOnly = Boolean(message.payload?.visibleOnly ?? state.settings.visibleOnlyDefault);
        const force = Boolean(message.payload?.force);

        await handleSummarize(targetTabId, visibleOnly, force);
        sendResponse({ ok: true, payload: { tabId: targetTabId } });
        return;
      }

      if (message?.type === RUNTIME_MESSAGE_TYPES.CHAT_REQUEST) {
        if (!state.apiKey) {
          sendResponse({ ok: false, error: 'No API key configured.' });
          return;
        }

        const tabId = message.payload?.tabId || sender?.tab?.id;
        const question = String(message.payload?.message || '').trim();
        const context = message.payload?.context || {};

        if (!question) {
          sendResponse({ ok: false, error: 'Question is empty.' });
          return;
        }

        if (!tabId) {
          sendResponse({ ok: false, error: 'No tab id for chat request.' });
          return;
        }

        await sendToPanel({
          type: RUNTIME_MESSAGE_TYPES.CHAT_RESULT,
          payload: {
            tabId,
            message: { role: 'user', content: question },
            status: 'pending',
          },
        });

        const answer = await handleChat(tabId, question, context);
        sendResponse({ ok: true, payload: { tabId, answer } });
        return;
      }

      if (message?.type === RUNTIME_MESSAGE_TYPES.SELECTION_SNAPSHOT) {
        const tabId = sender?.tab?.id;
        if (!tabId) {
          sendResponse({ ok: false, error: 'No tab context for selection.' });
          return;
        }

        const context = {
          tabId,
          sectionId: message.payload?.sectionContext?.id || null,
          sectionTitle: message.payload?.sectionContext?.title || null,
          sectionText: sanitizeText(message.payload?.sectionContext?.text || '', 1200),
          selectedText: sanitizeText(message.payload?.selectedText || '', 1800),
          pageTitle: message.payload?.pageTitle || (sender?.tab?.title || 'Unknown page'),
          pageUrl: message.payload?.pageUrl || (sender?.tab?.url || ''),
          createdAt: Date.now(),
        };

        state.pendingContext.set(tabId, context);

        const windowId = sender?.tab?.windowId;
        if (!windowId) {
          sendResponse({ ok: false, error: 'No window id for side panel open.' });
          return;
        }

        const panelResult = await openSidePanelForTab(tabId);
        await sendToPanel({
          type: RUNTIME_MESSAGE_TYPES.CHAT_CONTEXT,
          payload: { tabId, context },
        });

        sendResponse({
          ok: true,
          payload: {
            opened: panelResult.opened,
            requiresUserGesture: !panelResult.opened && panelResult.reason === 'requires_user_gesture',
            reason: panelResult.reason || null,
          },
        });
        return;
      }

      sendResponse({ ok: false, error: 'Unsupported message type.' });
    } catch (error) {
      await notifyError(sender?.tab?.id, error?.message || 'Unexpected error.');
      sendResponse({ ok: false, error: error?.message || 'Unexpected error.' });
    }
  })();

  return true;
});

loadSavedConfig().catch((error) => {
  console.error('[Page Copilot] Failed to load saved configuration:', error);
});
