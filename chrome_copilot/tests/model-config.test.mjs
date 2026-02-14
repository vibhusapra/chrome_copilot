import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  DEFAULT_OPENAI_MODEL,
  KNOWN_MODELS,
  shouldUseMaxCompletionTokens,
  supportsTemperature,
  normalizeOpenAIModel,
} from '../lib/contracts.js';

assert.equal(DEFAULT_SETTINGS.openaiModel, DEFAULT_OPENAI_MODEL, 'Default settings should use DEFAULT_OPENAI_MODEL.');
assert.ok(KNOWN_MODELS.includes(DEFAULT_OPENAI_MODEL), 'Default model should be in known model list.');
assert.equal(normalizeOpenAIModel(''), DEFAULT_OPENAI_MODEL, 'Empty model should resolve to default.');
assert.equal(
  normalizeOpenAIModel(' GPT-5-NANO '),
  DEFAULT_OPENAI_MODEL,
  'Legacy base model should normalize to the versioned default.',
);
assert.equal(
  normalizeOpenAIModel('gpt-5.2-nano'),
  DEFAULT_OPENAI_MODEL,
  'Legacy 5.2-nano model should normalize to the versioned default.',
);
assert.equal(
  normalizeOpenAIModel('gpt-5-nano'),
  DEFAULT_OPENAI_MODEL,
  'Legacy alias should normalize to the versioned default.',
);
assert.equal(shouldUseMaxCompletionTokens('gpt-5-nano-2025-08-07'), true, 'gpt-5-nano snapshot should use max_completion_tokens.');
assert.equal(supportsTemperature('gpt-5-nano-2025-08-07'), false, 'gpt-5-nano snapshot should omit temperature.');
assert.equal(shouldUseMaxCompletionTokens('gpt-4o-mini'), false, 'gpt-4o-mini should keep max_tokens.');
assert.equal(supportsTemperature('gpt-4o-mini'), true, 'gpt-4o-mini should keep temperature.');

console.log('model config tests passed');
