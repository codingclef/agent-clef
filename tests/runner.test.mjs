import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModelAndReasoningArgs,
  sanitizeModelOption,
  sanitizeReasoningEffort,
} from '../src/runner.mjs';

test('buildModelAndReasoningArgs returns empty args when omitted', () => {
  assert.deepEqual(buildModelAndReasoningArgs('Codex', {}), {
    args: [],
    model: '',
    reasoningEffort: '',
  });
  assert.deepEqual(buildModelAndReasoningArgs('Claude', {}), {
    args: [],
    model: '',
    reasoningEffort: '',
  });
});

test('buildModelAndReasoningArgs builds Codex -m and -c model_reasoning_effort', () => {
  const res = buildModelAndReasoningArgs('Codex', {
    model: 'gpt-5.4',
    reasoningEffort: 'high',
  });
  assert.deepEqual(res, {
    args: ['-m', 'gpt-5.4', '-c', 'model_reasoning_effort="high"'],
    model: 'gpt-5.4',
    reasoningEffort: 'high',
  });
});

test('buildModelAndReasoningArgs builds Claude --model and --effort', () => {
  const res = buildModelAndReasoningArgs('Claude', {
    model: 'opus',
    reasoningEffort: 'max',
  });
  assert.deepEqual(res, {
    args: ['--model', 'opus', '--effort', 'max'],
    model: 'opus',
    reasoningEffort: 'max',
  });
});

test('sanitizeReasoningEffort rejects unsupported effort per agent', () => {
  assert.throws(
    () => sanitizeReasoningEffort('Codex', 'max'),
    (err) => err.statusCode === 400
  );
  assert.equal(sanitizeReasoningEffort('Claude', 'MAX'), 'max');
  assert.equal(sanitizeReasoningEffort('Codex', 'xhigh'), 'xhigh');
});

test('sanitizeModelOption rejects flag-like or unsafe model strings', () => {
  assert.equal(sanitizeModelOption('claude-sonnet-4-6'), 'claude-sonnet-4-6');
  assert.equal(sanitizeModelOption('anthropic/claude-opus-4:latest'), 'anthropic/claude-opus-4:latest');
  assert.throws(() => sanitizeModelOption('--malicious'), (err) => err.statusCode === 400);
  assert.throws(() => sanitizeModelOption('gpt-5; rm -rf /'), (err) => err.statusCode === 400);
});
