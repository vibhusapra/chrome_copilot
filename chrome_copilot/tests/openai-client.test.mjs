import assert from 'node:assert/strict';
import {
  buildChatRequestPayload,
  extractCompletionContent,
  parseJsonObject,
  getRetryDelayMs,
  shouldRetryOpenAIStatus,
} from '../lib/openai-client.js';

const reasoningModel = 'gpt-5-nano-2025-08-07';
const classicModel = 'gpt-4o-mini';

const textChoice = (message) => ({
  choices: [
    {
      message,
      finish_reason: 'stop',
    },
  ],
});

const baseMessage = [{ role: 'system', content: 'You are concise.' }];

// String content path
const simpleCompletion = extractCompletionContent(textChoice({ content: ' Hello world ' }));
assert.equal(simpleCompletion.content, 'Hello world');
assert.equal(simpleCompletion.refusal, '');

// Array content path with text parts
const arrayCompletion = extractCompletionContent(
  textChoice({
    content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'array parts.' }],
  }),
);
assert.equal(arrayCompletion.content, 'Hello array parts.');
assert.equal(arrayCompletion.refusal, '');

// Refusal handling from message field
assert.throws(
  () =>
    extractCompletionContent(
      textChoice({
        content: '',
        refusal: 'Policy disallows this request.',
      }),
    ),
  {
    message: 'OpenAI refused: Policy disallows this request.',
  },
);

// Tool call-only response
assert.throws(
  () =>
    extractCompletionContent(
      textChoice({
        content: '',
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'search' } }],
      }),
    ),
  {
    message: 'Model returned tool call (not supported in this flow).',
  },
);

// Empty content with length truncation
assert.throws(
  () =>
    extractCompletionContent({
      choices: [
        {
          message: {
            content: '',
          },
          finish_reason: 'length',
        },
      ],
    }),
  {
    message: 'OpenAI output was truncated before final text.',
  },
);

// Refusal from array content part
assert.throws(
  () =>
    extractCompletionContent(
      textChoice({
        content: [{ type: 'text', text: '' }, { type: 'refusal', refusal: 'Refused from content.' }],
      }),
    ),
  {
    message: 'OpenAI refused: Refused from content.',
  },
);

// JSON parsing guard
assert.equal(parseJsonObject('{"ok":true}').ok, true);
assert.equal(parseJsonObject('not json'), null);
assert.equal(parseJsonObject('[1,2,3]'), null);

// Payload path by model family
const reasoningPayload = buildChatRequestPayload(baseMessage, reasoningModel, { expectJson: true });
assert.equal(reasoningPayload.max_completion_tokens, 2200);
assert.equal(reasoningPayload.max_tokens, undefined);
assert.equal(reasoningPayload.response_format.type, 'json_object');
assert.equal(reasoningPayload.temperature, undefined);

const classicPayload = buildChatRequestPayload(baseMessage, classicModel, { expectJson: false });
assert.equal(classicPayload.max_tokens, 1200);
assert.equal(classicPayload.max_completion_tokens, undefined);
assert.equal(classicPayload.response_format, undefined);
assert.equal(classicPayload.temperature, 0.25);

// Retry status handling
assert.equal(shouldRetryOpenAIStatus(429), true);
assert.equal(shouldRetryOpenAIStatus(500), true);
assert.equal(shouldRetryOpenAIStatus(502), true);
assert.equal(shouldRetryOpenAIStatus(503), true);
assert.equal(shouldRetryOpenAIStatus(504), true);
assert.equal(shouldRetryOpenAIStatus(400), false);
assert.equal(getRetryDelayMs(0, 600, 0), 600);
assert.equal(getRetryDelayMs(1, 600, 0), 1200);
assert.equal(getRetryDelayMs(2, 600, 0), 2400);

console.log('openai client tests passed');
