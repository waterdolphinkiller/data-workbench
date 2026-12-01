import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSandboxedPath } from '../apps/mcp-server/src/server.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_SERVER = path.join(ROOT, 'apps', 'mcp-server', 'src', 'server.js');
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';

// A directory link that works without admin rights on Windows ('junction') and as a normal symlink elsewhere.
function linkDir(target, linkPath) {
  fs.symlinkSync(target, linkPath, 'junction');
}

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function firstReply(stdout) {
  const line = stdout.split('\n').find((l) => l.trim());
  assert.ok(line, 'MCP server printed nothing: it never started its stdio loop');
  return JSON.parse(line);
}

test('MCP server answers initialize when started directly with node', () => {
  const out = execFileSync(process.execPath, [MCP_SERVER], { input: INIT, encoding: 'utf8', timeout: 15000 });
  const reply = firstReply(out);
  assert.equal(reply.id, 1);
  assert.equal(reply.result.serverInfo.name, 'data-workbench-mcp');
});

test('MCP server answers initialize when started through a linked path (npm bin / npx install)', () => {
  const tmp = makeTmp('dw-mcp-link-');
  const linked = path.join(tmp, 'linked-src');
  linkDir(path.dirname(MCP_SERVER), linked);
  const out = execFileSync(process.execPath, [path.join(linked, 'server.js')], { input: INIT, encoding: 'utf8', timeout: 15000 });
  assert.equal(firstReply(out).id, 1);
});

test('sandbox rejects a link inside the sandbox that points outside it', () => {
  const tmp = makeTmp('dw-sandbox-');
  const sandbox = path.join(tmp, 'sandbox');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(sandbox);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.csv'), 'ssn\n000-00-0000\n');
  linkDir(outside, path.join(sandbox, 'escape'));
  assert.throws(() => resolveSandboxedPath('escape/secret.csv', sandbox), /outside authorized sandbox/);
  assert.throws(() => resolveSandboxedPath('escape', sandbox), /outside authorized sandbox/);
});

test('sandbox still allows real files, links that stay inside, and not-yet-existing paths', () => {
  const tmp = makeTmp('dw-sandbox-ok-');
  const sandbox = path.join(tmp, 'sandbox');
  fs.mkdirSync(path.join(sandbox, 'data'), { recursive: true });
  fs.writeFileSync(path.join(sandbox, 'data', 'a.csv'), 'x\n1\n');
  linkDir(path.join(sandbox, 'data'), path.join(sandbox, 'alias'));

  assert.equal(fs.readFileSync(resolveSandboxedPath('data/a.csv', sandbox), 'utf8'), 'x\n1\n');
  assert.equal(fs.readFileSync(resolveSandboxedPath('alias/a.csv', sandbox), 'utf8'), 'x\n1\n');
  assert.doesNotThrow(() => resolveSandboxedPath('data/new-output.csv', sandbox));
  assert.doesNotThrow(() => resolveSandboxedPath('..data-like-name.csv', sandbox));
  assert.throws(() => resolveSandboxedPath('../outside.csv', sandbox), /outside authorized sandbox/);
});

test('sandbox works when the sandbox root itself is reached through a link', () => {
  const tmp = makeTmp('dw-sandbox-root-');
  const realRoot = path.join(tmp, 'real-root');
  fs.mkdirSync(realRoot);
  fs.writeFileSync(path.join(realRoot, 'a.csv'), 'x\n1\n');
  const linkedRoot = path.join(tmp, 'linked-root');
  linkDir(realRoot, linkedRoot);
  assert.equal(fs.readFileSync(resolveSandboxedPath('a.csv', linkedRoot), 'utf8'), 'x\n1\n');
});
