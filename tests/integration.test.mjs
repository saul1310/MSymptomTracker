// Author: TODO - your name | Student ID: TODO - your student ID
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { createApp } from '../src/server.mjs';
import { fakeOllama, testConfig } from './helpers.mjs';

const execute = promisify(execFile);
const request = { description: 'A small medical symptom tracker.', requirements: ['Validate symptom severity from 1 to 10.'] };

/** Run the real web API and real MCP subprocess against a deterministic test model. */
async function application(t, options) {
  const model = await fakeOllama(t, options);
  const config = await testConfig(t, model.url);
  config.studentName = 'Test Student';
  config.studentId = '123456';
  const app = await createApp(config);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await app.orchestrator.completion;
    await new Promise(resolve => { app.server.closeAllConnections(); app.server.close(resolve); });
  });
  return { ...app, model, config, url: `http://127.0.0.1:${app.server.address().port}` };
}

/** Submit through HTTP rather than bypassing input validation or orchestration. */
async function submit(url, body = request) {
  return fetch(`${url}/api/runs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

/** Submit repair feedback for an existing project through the public API. */
async function repair(url, id, body) {
  return fetch(`${url}/api/runs/${id}/repair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('UI → real MCP agents → ZIP → executable application and corresponding tests', { timeout: 30000 }, async t => {
  const app = await application(t);
  const page = await fetch(app.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Define your application/);
  const health = await (await fetch(`${app.url}/api/model-health`)).json();
  assert.equal(health.installed, true);
  const submitted = await submit(app.url);
  assert.equal(submitted.status, 202);
  const { id } = await submitted.json();
  const duplicate = await submit(app.url);
  assert.equal(duplicate.status, 409);
  await app.orchestrator.completion;
  const run = await (await fetch(`${app.url}/api/runs/${id}`)).json();
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.stages.every(stage => stage.status === 'completed'), true);
  assert.deepEqual(run.usage, { apiCalls: 3, inputTokens: 33, outputTokens: 21, totalTokens: 54, unreportedCalls: 0 });
  assert.equal(run.verification.testsExecuted, false);
  assert.equal(app.model.calls.length, 3);
  assert.equal(app.model.calls[0].stream, false);
  assert.deepEqual(app.model.calls[0].format.type, 'object');
  const developerInput = JSON.parse(app.model.calls[1].messages[1].content);
  const testerInput = JSON.parse(app.model.calls[2].messages[1].content);
  assert.equal(developerInput.plan.name, run.plan.name);
  assert.equal(testerInput.files.some(file => file.path === 'domain.mjs'), true);
  assert.deepEqual(testerInput.requirements, request.requirements);

  const download = await fetch(`${app.url}/api/runs/${id}/download`);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  const archive = unzipSync(new Uint8Array(await download.arrayBuffer()));
  assert.match(strFromU8(archive['domain.mjs']), /Author: Test Student \| Student ID: 123456/);
  assert.equal(JSON.parse(strFromU8(archive['generation-report.json'])).usage.totalTokens, 54);
  const destination = path.join(app.config.dataDir, 'downloaded');
  for (const [filename, content] of Object.entries(archive)) {
    const absolute = path.join(destination, filename);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  const generatedEnvironment = { ...process.env };
  // A nested Node test runner must not inherit its parent's child-runner context.
  delete generatedEnvironment.NODE_TEST_CONTEXT;
  const result = await execute(process.execPath, ['--test', '--test-reporter=tap', 'tests/domain.test.mjs'], {
    cwd: destination, env: generatedEnvironment,
  });
  assert.match(result.stdout, /# pass 1/);

  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: destination, env: { ...generatedEnvironment, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Generated application did not start.')), 5000);
      child.once('error', reject);
      child.stdout.on('data', chunk => {
        const match = /PORT=(\d+)/.exec(chunk.toString());
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    const generatedPage = await fetch(`http://127.0.0.1:${port}`);
    assert.match(await generatedPage.text(), /Symptom entries/);
  } finally {
    // Release the child's working directory before Windows removes the temp project.
    if (child.exitCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
});

test('failed agent preserves usage, stops later agents, and blocks download', { timeout: 20000 }, async t => {
  const app = await application(t, { failAt: 1 });
  const { id } = await (await submit(app.url)).json();
  await app.orchestrator.completion;
  const run = await app.store.get(id);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /HTTP 500/);
  assert.equal(run.usage.apiCalls, 2);
  assert.equal(run.usage.totalTokens, 18);
  assert.equal(run.usage.unreportedCalls, 1);
  assert.equal(run.stages[2].status, 'pending');
  assert.equal((await fetch(`${app.url}/api/runs/${id}/download`)).status, 409);
  assert.equal((await repair(app.url, id, { feedback: 'Try again.' })).status, 409);
  assert.equal(app.orchestrator.active, false);
});

test('missing developer entry source is repaired before the canonical files reach the tester', { timeout: 30000 }, async t => {
  const app = await application(t, {
    mutate: (value, index) => index === 1 ? {
      serverSource: value.serverSource, additionalFiles: value.additionalFiles,
    } : value,
  });
  const { id } = await (await submit(app.url)).json();
  await app.orchestrator.completion;
  const run = await app.store.get(id);
  assert.equal(run.status, 'completed', run.error);
  assert.deepEqual(run.stages.map(stage => stage.status), ['completed', 'completed', 'completed']);

  assert.equal(app.model.calls.length, 4);
  const [, initialBuild, repairedBuild, testCall] = app.model.calls;
  assert.deepEqual([...initialBuild.format.required].sort(), ['additionalFiles', 'indexHtml', 'serverSource']);
  assert.deepEqual(repairedBuild.format, initialBuild.format);
  const repairedInput = JSON.parse(repairedBuild.messages[1].content);
  assert.match(repairedInput.previousError, /indexHtml/);
  assert.deepEqual(repairedInput.plan, run.plan);
  const testInput = JSON.parse(testCall.messages[1].content);
  assert.deepEqual(testInput.files.map(file => file.path).sort(), ['domain.mjs', 'public/index.html', 'server.mjs']);

  const buildUsage = { apiCalls: 2, inputTokens: 22, outputTokens: 14, totalTokens: 36, unreportedCalls: 0 };
  const totalUsage = { apiCalls: 4, inputTokens: 44, outputTokens: 28, totalTokens: 72, unreportedCalls: 0 };
  assert.deepEqual(run.stages[1].usage, buildUsage);
  assert.deepEqual(run.usage, totalUsage);
  const download = await fetch(`${app.url}/api/runs/${id}/download`);
  assert.equal(download.status, 200);
  const archive = unzipSync(new Uint8Array(await download.arrayBuffer()));
  assert.match(strFromU8(archive['public/index.html']), /Symptom entries/);
  assert.match(strFromU8(archive['server.mjs']), /createServer/);
  const report = JSON.parse(strFromU8(archive['generation-report.json']));
  assert.deepEqual(report.agents[1].usage, buildUsage);
  assert.deepEqual(report.usage, totalUsage);
});

test('repair uses the previous app and feedback to create a new downloadable run', { timeout: 30000 }, async t => {
  const feedback = 'Change the heading to Refined symptom entries.';
  const app = await application(t, {
    mutate: (value, index) => index === 3
      ? { ...value, indexHtml: value.indexHtml.replace('<h1>Symptom entries</h1>', '<h1>Refined symptom entries</h1>') }
      : value,
  });
  const { id } = await (await submit(app.url)).json();
  await app.orchestrator.completion;
  const original = await app.store.get(id);
  assert.equal(original.status, 'completed', original.error);

  for (const invalid of [{ feedback: '  ' }, { feedback: 'x'.repeat(6001) }, { feedback, unexpected: true }]) {
    assert.equal((await repair(app.url, id, invalid)).status, 400);
  }
  const submitted = await repair(app.url, id, { feedback: `  ${feedback}  ` });
  assert.equal(submitted.status, 202);
  const { id: repairedId } = await submitted.json();
  assert.notEqual(repairedId, id);
  await app.orchestrator.completion;

  const repaired = await app.store.get(repairedId);
  assert.equal(repaired.status, 'completed', repaired.error);
  assert.deepEqual(repaired.repair, { fromRunId: id, feedback });
  assert.deepEqual(await app.store.get(id), original);
  assert.equal(app.model.calls.length, 5);
  assert.deepEqual(repaired.plan, original.plan);
  assert.equal(repaired.stages[0].usage.apiCalls, 0);
  const [developerCall, testerCall] = app.model.calls.slice(3);
  const developerInput = JSON.parse(developerCall.messages[1].content);
  const expectedPaths = ['domain.mjs', 'public/index.html', 'server.mjs'];
  assert.deepEqual(developerInput.repair, {
    feedback, files: original.files.filter(file => expectedPaths.includes(file.path)),
  });
  const testerInput = JSON.parse(testerCall.messages[1].content);
  assert.equal(testerInput.repairFeedback, feedback);
  assert.deepEqual(testerInput.files.map(file => file.path).sort(), expectedPaths);
  assert.match(testerInput.files.find(file => file.path === 'public/index.html').content, /<h1>Refined symptom entries<\/h1>/);

  const download = await fetch(`${app.url}/api/runs/${repairedId}/download`);
  assert.equal(download.status, 200);
  const archive = unzipSync(new Uint8Array(await download.arrayBuffer()));
  assert.match(strFromU8(archive['public/index.html']), /<h1>Refined symptom entries<\/h1>/);
  assert.equal(JSON.parse(strFromU8(archive['generation-report.json'])).repairedFrom, id);
  assert.equal((await fetch(`${app.url}/api/runs/${id}/download`)).status, 200);
});

test('test writer corrects invalid syntax using the same application source', { timeout: 20000 }, async t => {
  const app = await application(t, {
    mutate: (value, index) => index === 2
      ? { files: [{ path: 'tests/broken.test.mjs', content: 'export function {' }] }
      : value,
  });
  const { id } = await (await submit(app.url)).json();
  await app.orchestrator.completion;
  const run = await app.store.get(id);
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.stages[1].usage.apiCalls, 1);
  assert.equal(run.stages[2].usage.apiCalls, 2);
  assert.equal(run.usage.apiCalls, 4);
  const first = JSON.parse(app.model.calls[2].messages[1].content);
  const { previousError, ...retryInput } = JSON.parse(app.model.calls[3].messages[1].content);
  assert.match(previousError, /invalid syntax in tests\/broken\.test\.mjs/);
  assert.deepEqual(retryInput, first);
  assert.equal((await fetch(`${app.url}/api/runs/${id}/download`)).status, 200);
});

test('unsafe generated paths fail the run before a downloadable artifact is exposed', { timeout: 20000 }, async t => {
  const app = await application(t, {
    mutate: (value, index) => index === 1 ? {
      ...value, additionalFiles: [{ path: '../escape.mjs', content: 'export const x = 1;' }],
    } : value,
  });
  const { id } = await (await submit(app.url)).json();
  await app.orchestrator.completion;
  const run = await app.store.get(id);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /Unsupported generated file path/);
  assert.equal(run.files.length, 0);
  assert.equal(app.model.calls.length, 2);
});

test('API rejects invalid inputs, foreign origins, missing runs, and static path traversal', async t => {
  const app = await application(t);
  assert.equal((await submit(app.url, { description: '', requirements: [] })).status, 400);
  assert.equal((await fetch(`${app.url}/api/runs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' }, body: JSON.stringify(request),
  })).status, 403);
  assert.equal((await fetch(`${app.url}/api/runs/00000000-0000-0000-0000-000000000000`)).status, 404);
  assert.equal((await repair(app.url, '00000000-0000-0000-0000-000000000000', { feedback: 'Try again.' })).status, 404);
  assert.equal((await fetch(`${app.url}/src/config.mjs`)).status, 404);
  assert.equal(app.model.calls.length, 0);
});
