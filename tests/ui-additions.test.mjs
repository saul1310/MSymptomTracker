// Author: John Plummer | Student ID: 28425700
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createApp } from '../src/server.mjs';
import { requestSchema } from '../src/contracts.mjs';
import { fakeOllama, testConfig } from './helpers.mjs';

/** Start the real web API with a test model endpoint and return its base URL and model call log. */
async function startApp(t) {
  const model = await fakeOllama(t);
  const config = await testConfig(t, model.url);
  const app = await createApp(config);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise(resolve => { app.server.closeAllConnections(); app.server.close(resolve); }));
  return { url: `http://127.0.0.1:${app.server.address().port}`, model };
}

test('agents endpoint lists each role and its tool discovered over a real MCP connection', { timeout: 20000 }, async t => {
  const { url, model } = await startApp(t);
  const response = await fetch(`${url}/api/agents`);
  assert.equal(response.status, 200);
  const info = await response.json();
  assert.deepEqual(info.server, { name: 'ai-coder-agents', version: '1.0.0', transport: 'stdio' });
  assert.match(info.pattern, /Sequential pipeline/);
  assert.deepEqual(info.agents.map(agent => [agent.order, agent.role, agent.tool, agent.available]), [
    [1, 'Requirements planner', 'plan_application', true],
    [2, 'Application developer', 'implement_application', true],
    [3, 'Test writer', 'create_tests', true],
  ]);
  for (const agent of info.agents) assert.ok(agent.description.length > 10, agent.tool);
  assert.deepEqual(info.agents[0].inputs, ['description', 'requirements']);
  assert.ok(info.agents[1].inputs.includes('plan'));
  assert.ok(info.agents[2].inputs.includes('files'));
  // Discovery is a protocol request only; it must not spend LLM calls or tokens.
  assert.equal(model.calls.length, 0);
  // The second request is served from the cached discovery result.
  assert.deepEqual(await (await fetch(`${url}/api/agents`)).json(), info);
});

test('the page includes the per-agent usage table and the agents panel', async t => {
  const { url } = await startApp(t);
  const page = await (await fetch(url)).text();
  assert.match(page, /id="agent-usage-rows"/);
  assert.match(page, /Usage by agent/);
  assert.match(page, /id="agents-heading">Agents and MCP tools/);
  const script = await (await fetch(`${url}/app.js`)).text();
  assert.match(script, /function renderAgentUsage/);
  assert.match(script, /renderAgentUsage\(run\.stages\)/);
});

test('the tracker example is a valid request and covers patterns and triggers', async () => {
  const example = JSON.parse(await readFile(new URL('../examples/medical-symptom-tracker.json', import.meta.url), 'utf8'));
  assert.equal(requestSchema.safeParse(example).success, true);
  assert.match(example.description, /patterns and potential triggers/);
  assert.ok(example.requirements.some(requirement => /trigger summary/.test(requirement)));
});
