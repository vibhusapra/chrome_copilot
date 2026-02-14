export const RUNTIME_MESSAGE_TYPES = {
  CONFIG_GET: 'config.get',
  CONFIG_UPDATE: 'config.update',
  SUMMARIZE_REQUEST: 'summarize.request',
  SUMMARIZE_RESULT: 'summarize.result',
  SUMMARIZE_ERROR: 'summarize.error',
  CHAT_REQUEST: 'chat.request',
  CHAT_RESULT: 'chat.result',
  CHAT_CONTEXT_GET: 'chat.context.get',
  CHAT_CONTEXT: 'chat.context',
  SELECTION_SNAPSHOT: 'selection.snapshot',
  ERROR: 'error',
};

export const KNOWN_MODELS = [
  'gpt-5.1',
  'gpt-5-mini',
  'gpt-5-nano-2025-08-07',
  'gpt-5',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4.1-nano',
  'gpt-4o-mini',
  'gpt-4o',
  'gpt-4',
  'gpt-3.5-turbo',
];

export const DEFAULT_OPENAI_MODEL = 'gpt-5-nano-2025-08-07';

export const DEFAULT_SETTINGS = {
  openaiModel: DEFAULT_OPENAI_MODEL,
  payloadBudgetChars: 12000,
  maxSectionChars: 2200,
  maxSectionsPerRequest: 25,
  requestTimeoutMs: 30000,
  visibleOnlyDefault: false,
  keepSectionText: false,
};

export function normalizeOpenAIModel(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) {
    return DEFAULT_OPENAI_MODEL;
  }
  if (clean === 'gpt-5.2-nano') {
    return DEFAULT_OPENAI_MODEL;
  }
  if (clean === 'gpt-5-nano') {
    return DEFAULT_OPENAI_MODEL;
  }
  return clean;
}

export function isReasoningFamilyModel(value) {
  const normalized = normalizeOpenAIModel(value);
  return normalized.startsWith('gpt-5') || /^o\d/.test(normalized);
}

export function supportsTemperature(value) {
  return !isReasoningFamilyModel(value);
}

export function shouldUseMaxCompletionTokens(value) {
  return isReasoningFamilyModel(value);
}

export const STORAGE_KEYS = {
  OPENAI_KEY: 'openaiApiKey',
  SETTINGS: 'copilotSettings',
};

export const MAX_CHAT_MESSAGES_IN_PROMPT = 12;
