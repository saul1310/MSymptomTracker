// Author: TODO - your name | Student ID: TODO - your student ID
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateJson, emptyUsage, ModelOutputError } from '../src/model.mjs';
import { loadConfig } from '../src/config.mjs';
import { planSchema, planFormat } from '../src/contracts.mjs';
import { fakeOllama, listen, testConfig } from './helpers.mjs';

const input = { system: 'Plan an application.', input: {}, schema: planSchema, format: planFormat };

test('usage uses provider counts and preserves them when model JSON is invalid', async t => {
  const model = await fakeOllama(t, { mutate: () => 'not valid JSON' });
  const config = await testConfig(t, model.url);
  const usage = emptyUsage();
  await assert.rejects(generateJson(config, input, usage), /invalid JSON/);
  assert.deepEqual(usage, { apiCalls: 1, inputTokens: 11, outputTokens: 7, totalTokens: 18, unreportedCalls: 0 });
});

test('missing provider usage is unknown rather than an invented zero-token success', async t => {
  const model = await fakeOllama(t, { missingUsage: true });
  const config = await testConfig(t, model.url);
  const usage = emptyUsage();
  await generateJson(config, input, usage);
  assert.equal(usage.apiCalls, 1);
  assert.equal(usage.unreportedCalls, 1);
  assert.equal(usage.totalTokens, 0);
});

test('Ollama thinking controls are sent at the top level only when configured', async t => {
  const model = await fakeOllama(t);
  const config = await testConfig(t, model.url);
  for (const [setting, expected] of [
    [undefined, undefined], ['', undefined], ['low', 'low'], ['medium', 'medium'],
    ['high', 'high'], ['true', true], ['false', false],
  ]) {
    const { think } = loadConfig({ OLLAMA_THINK: setting });
    await generateJson({ ...config, think }, input, emptyUsage());
    const request = model.calls.at(-1);
    assert.equal(Object.hasOwn(request, 'think'), expected !== undefined);
    assert.equal(request.think, expected);
  }
});

test('truncation reports which token budget was reached', async t => {
  const model = await listen(t, (request, response) => {
    request.resume();
    response.end(JSON.stringify({ done_reason: 'length', prompt_eval_count: 5939, eval_count: 10445 }));
  });
  const config = await testConfig(t, model.url);
  const usage = emptyUsage();
  await assert.rejects(generateJson({ ...config, contextTokens: 16384 }, input, usage), {
    constructor: ModelOutputError, message: /LLM_CONTEXT_TOKENS.*smaller output/,
  });
  await assert.rejects(generateJson({ ...config, contextTokens: 32768 }, input, usage), {
    constructor: ModelOutputError, message: /LLM_MAX_OUTPUT_TOKENS/,
  });
  assert.equal(usage.totalTokens, 32768);
});

test('provider errors retain attempted call count and a useful error', async t => {
  const model = await fakeOllama(t, { failAt: 0 });
  const config = await testConfig(t, model.url);
  const usage = emptyUsage();
  await assert.rejects(generateJson(config, input, usage), /HTTP 500/);
  assert.equal(usage.apiCalls, 1);
  assert.equal(usage.unreportedCalls, 1);
});
