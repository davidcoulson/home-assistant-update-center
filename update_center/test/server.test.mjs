import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const folder = mkdtempSync(join(tmpdir(), 'update-center-server-test-'));
process.env.UPDATE_CENTER_DATA = folder;
process.env.SUPERVISOR_TOKEN = 'test-token';
// Imported after the environment is set: the server reads it while loading.
const {adapter, handler} = await import('../server.mjs');
test.after(() => rmSync(folder, {recursive: true, force: true}));

let accounts = [
  {id: 'admin-id', is_active: true, is_owner: true, group_ids: ['system-admin']},
  {id: 'user-id', is_active: true, group_ids: ['system-users']},
];
adapter.ws = async () => accounts;

async function call({address = '172.30.32.2', user = 'admin-id', method = 'GET', path = '/api/view', headers = {}, body} = {}) {
  const req = {
    method, url: path, socket: {remoteAddress: address},
    headers: {...(user && {'x-remote-user-id': user}), ...headers},
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
  };
  const res = {setHeader() {}, writeHead(status) { this.status = status; }, end() {}};
  await handler(req, res);
  return res.status;
}

test('the API rejects requests that skip ingress, a non-administrator, or the Update Center header', async () => {
  const json = {'x-update-center': '1', 'content-type': 'application/json'};
  const post = {method: 'POST', path: '/api/diagnostic-sharing', body: {enabled: false}};
  assert.equal(await call({address: '172.30.32.9'}), 403);
  assert.equal(await call({user: ''}), 403);
  assert.equal(await call({user: 'user-id'}), 403);
  assert.equal(await call(), 200);
  assert.equal(await call(post), 409);
  assert.equal(await call({...post, headers: json}), 200);
  accounts = accounts.filter(({id}) => id !== 'admin-id');
  assert.equal(await call({...post, headers: json}), 403);
});

test('running server.mjs directly still starts the server', async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url)), '--demo'],
    {env: {...process.env, PORT: '0', TMPDIR: folder}});
  t.after(() => child.kill());
  const [output] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => [''])]);
  assert.match(String(output), /listening/);
});
