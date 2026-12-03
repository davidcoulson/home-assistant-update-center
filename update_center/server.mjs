import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Conflict, UpdateQueue, categories } from './queue.mjs';
import { SupervisorAdapter } from './supervisor.mjs';
import { DemoAdapter } from './demo.mjs';
import { issueSupport } from './support.mjs';

const demo = process.argv.includes('--demo');
const port = Number(process.env.PORT || 8099);
const data = demo ? mkdtempSync(join(tmpdir(), 'ha-update-center-'))
  : process.env.UPDATE_CENTER_DATA || '/data';
export const adapter = demo ? new DemoAdapter() : new SupervisorAdapter(process.env.SUPERVISOR_TOKEN);
const queue = new UpdateQueue(adapter, join(data, 'update-center.json'));
const root = fileURLToPath(new URL('./web/', import.meta.url));
const {version} = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const view = () => ({...queue.view(), categories, support: issueSupport(queue.state, version)});
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

let admins = new Set();
let adminCheckTime = 0;
let adminRequest;

async function admin(user, fresh) {
  if (!user) return false;
  if (fresh || Date.now() - adminCheckTime > 20_000) {
    adminRequest ||= adapter.ws('config/auth/list').then((list) => {
      admins = new Set(list.filter((account) => account.is_active && !account.system_generated
        && (account.is_owner || account.group_ids.includes('system-admin'))).map((account) => account.id));
      adminCheckTime = Date.now();
    }).finally(() => { adminRequest = null; });
    await adminRequest;
  }
  return admins.has(user);
}

function send(res, status, body) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify(body));
}

async function bodyOf(req) {
  if (req.headers['x-update-center'] !== '1'
    || !req.headers['content-type']?.startsWith('application/json')) {
    throw new Conflict('Send a JSON request from Update Center.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32_768) throw new Conflict('Request is too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); }
  catch { throw new Conflict('Invalid JSON request.'); }
}

const actions = {
  scan: () => queue.scan(true),
  'scan-on-open': () => {
    queue.requestScan();
    if (!queue.state.run) void tick();
  },
  start: () => queue.start('Run now'),
  pause: () => queue.pause(),
  resume: () => queue.resume(),
  cancel: () => queue.cancel(),
  skip: ({id}) => queue.skip(id),
  retry: ({id}) => queue.retry(id),
  release: ({id}) => queue.release(id),
  settings: ({settings}) => queue.settings(settings),
  'diagnostic-sharing': ({enabled}) => queue.setSharing(enabled),
  'configure-marketplace': async () => {
    await adapter.configureMarketplace();
    await queue.scan();
  },
  'remove-marketplace': async () => {
    if (queue.state.run) throw new Conflict('Finish the current run before removing the Marketplace installer.');
    await adapter.removeMarketplace();
    await queue.scan();
  },
  'enable-marketplace-updates': ({selection, confirmed}) => {
    if (confirmed !== true) throw new Conflict('Confirm which Marketplace updates to enable.');
    return queue.enableMarketplaceUpdates(selection);
  },
  'clear-skipped-update': ({id, to, confirmed}) => {
    if (confirmed !== true) throw new Conflict('Confirm that the skipped release should be offered again.');
    return queue.clearSkippedUpdate(id, to);
  },
  rollback: ({id, confirmed}) => {
    if (confirmed !== true) throw new Conflict('Confirm the revert before continuing.');
    return queue.rollback(id);
  },
  'test-alert': () => queue.alert('Update Center notification test.'),
};

export async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
  const user = req.headers['x-remote-user-id'];
  try {
    if (!demo && (req.socket.remoteAddress !== '172.30.32.2' || !user)) {
      return send(res, 403, {error: 'Open Update Center through Home Assistant ingress.'});
    }
    const path = new URL(req.url, 'http://localhost').pathname;
    const asset = assets.get(path);
    if (asset && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': asset[1]});
      return res.end(readFileSync(join(root, asset[0])));
    }
    if (!path.startsWith('/api/')) return send(res, 404, {error: 'Page not found.'});
    if (!demo && !(await admin(user, req.method !== 'GET'))) {
      return send(res, 403, {error: 'A Home Assistant administrator is required.'});
    }
    if (path === '/api/view' && req.method === 'GET') {
      return send(res, 200, view());
    }
    if (path === '/api/settings-options' && req.method === 'GET') {
      return send(res, 200, await adapter.settingsOptions());
    }
    const action = path.slice(5);
    if (req.method !== 'POST' || !Object.hasOwn(actions, action)) {
      return send(res, 404, {error: 'Action not found.'});
    }
    const body = await bodyOf(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Conflict('Expected a JSON object.');
    const result = ['pause', 'cancel', 'diagnostic-sharing', 'scan-on-open'].includes(action)
      ? actions[action](body)
      : await queue.exclusive(() => actions[action](body));
    return send(res, 200, {result, view: view()});
  } catch (error) {
    send(res, error instanceof Conflict ? 409 : error.transient ? 503 : 500, {error: error.message});
  }
}

const tick = () => queue.tick().catch((error) => process.stderr.write(`Update Center: ${error.message}\n`));
// Tests import the handler; only running this file opens the port and starts the timer.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer(handler);
  server.listen(port, demo ? '127.0.0.1' : '0.0.0.0', () => {
    process.stdout.write(`Update Center listening on port ${port}${demo ? ' (demo)' : ''}.\n`);
    tick();
  });
  const timer = setInterval(tick, demo ? 450 : 4000);
  const stop = () => {
    clearInterval(timer);
    server.close();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
