// Author: TODO - your name | Student ID: TODO - your student ID
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { requestSchema, validateFilePath, validateFiles } from '../src/contracts.mjs';
import { loadConfig } from '../src/config.mjs';
import { checkJavaScript, validateBrowserAssets } from '../src/bundle.mjs';
import { ModelOutputError } from '../src/model.mjs';
import { testConfig } from './helpers.mjs';

test('input validation rejects empty, excessive, and unexpected requirements', () => {
  assert.equal(requestSchema.safeParse({ description: 'A symptom tracker', requirements: ['Save entries'] }).success, true);
  for (const requirements of [[], [''], Array(31).fill('Save entries')]) {
    assert.equal(requestSchema.safeParse({ description: 'A symptom tracker', requirements }).success, false);
  }
  assert.equal(requestSchema.safeParse({ description: 'A symptom tracker', requirements: ['Save entries'], command: 'run' }).success, false);
});

test('generated paths reject traversal, Windows special paths, and ZIP collisions', () => {
  for (const filename of ['../secret', '/root.txt', 'C:/file', 'tests\\bad.mjs', '.env', 'public//a', 'CON.txt', 'aux', 'data/records.json', 'node_modules/a.js', 'a./b']) {
    assert.throws(() => validateFilePath(filename), filename);
  }
  assert.equal(validateFilePath('tests/domain.test.mjs'), 'tests/domain.test.mjs');
  assert.throws(() => validateFiles([{ path: 'A.js', content: 'a' }, { path: 'a.js', content: 'b' }]));
  assert.throws(() => validateFiles([{ path: 'public', content: 'a' }, { path: 'public/index.html', content: 'b' }]));
});

test('configuration rejects invalid limits and credential-bearing URLs', () => {
  assert.throws(() => loadConfig({ PORT: 'invalid' }));
  assert.throws(() => loadConfig({ OLLAMA_BASE_URL: 'file:///tmp/model' }));
  assert.throws(() => loadConfig({ OLLAMA_BASE_URL: 'https://user:secret@example.com' }));
  assert.throws(() => loadConfig({ LLM_TIMEOUT_MS: '-1' }));
  assert.throws(() => loadConfig({ OLLAMA_THINK: 'extra-high' }), /OLLAMA_THINK/);
});

test('syntax checking does not execute generated code and identifies invalid files', async t => {
  const config = await testConfig(t, 'http://127.0.0.1:1');
  const marker = path.join(config.dataDir, 'must-not-exist');
  await checkJavaScript([{ path: 'safe.mjs', content: `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed');` }]);
  await assert.rejects(access(marker));
  await assert.rejects(checkJavaScript([{ path: 'broken.mjs', content: 'export function {' }]), /broken.mjs/);
});

test('browser asset validation identifies a missing stylesheet by exact path', () => {
  const files = [
    { path: 'public/index.html', content: '<link rel="stylesheet" href="/styles.css">' },
    { path: 'public/Styles.css', content: 'body { color: black; }' },
  ];
  assert.throws(() => validateBrowserAssets(files), error => {
    assert.ok(error instanceof ModelOutputError);
    assert.match(error.message, /public\/index\.html references missing browser asset public\/styles\.css/);
    return true;
  });
});

test('browser asset validation resolves relative and root paths in nested HTML', () => {
  const html = `
    <!-- <script src='/comment.js'></script> -->
    <meta name="example" content="<link rel='stylesheet' href='/quoted.css'>">
    <script>const example = "<link rel='stylesheet' href='/inline-script.css'>";</script>
    <style>.example::after { content: "<script src='/inline-style.js'>"; }</style>
    <script SRC=../scripts/app.js?v=1#main defer></script>
    <link rel='alternate Stylesheet' href='/css/main.css?v=2'>
    <link rel=stylesheet href='./local.css#theme'>
    <script src='https://example.test/remote.js'></script>
    <link rel=stylesheet href='//example.test/remote.css'>
    <script src='data:text/javascript,void(0)'></script>
    <link rel=icon href='/unbundled.ico'>
  `;
  const files = [
    { path: 'public/views/detail.html', content: html },
    { path: 'public/scripts/app.js', content: 'console.log("loaded");' },
    { path: 'public/css/main.css', content: 'body { color: black; }' },
    { path: 'public/views/local.css', content: '.example { display: block; }' },
  ];
  assert.doesNotThrow(() => validateBrowserAssets(files));
});
