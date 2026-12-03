import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { UpdateQueue, categories, defaults, scheduleSlot } from '../queue.mjs';

const makeItem = (category, name, from = '1', to = '2', reason = '') =>
  ({id: `${category}:${name}`, key: category, category, name, from, to, reason});

function setup(t, items) {
  const folder = mkdtempSync(join(tmpdir(), 'update-center-test-'));
  const path = join(folder, 'journal.json');
  t.after(() => {
    rmSync(path, {force: true});
    rmSync(path + '.tmp', {force: true});
    rmdirSync(folder);
  });
  const adapter = {
    actions: [],
    values: new Map(items.map((item) => [item.id, {
      version: item.from, latest: item.to, available: true, ready: true, bootSlot: 'A', running: true,
    }])),
    async refresh() { return []; },
    async list() { return {items, errors: [], timezone: 'America/Los_Angeles'}; },
    async busy() { return false; },
    async coreReady() { return true; },
    async coreRestartFinished() { return false; },
    async observe(item) { return this.values.get(item.id); },
    async backup(item) { this.actions.push(['backup', item.id]); return {slug: 'backup-' + item.key}; },
    async findBackup(slug) { return {slug}; },
    async verifyBackup() {},
    async listBackups() { return []; },
    async deleteBackup() {},
    async jobDone() { return true; },
    async install(item) {
      this.actions.push(['install', item.id]);
      const value = this.values.get(item.id);
      if (item.category === 'os') value.pending = item.to;
      else value.version = item.to;
    },
    async restart(item) {
      this.actions.push(['restart', item.id]);
      const value = this.values.get(item.id);
      if (value.pending) value.version = value.pending;
      value.pending = null;
      value.bootSlot = 'B';
      value.restart = false;
    },
    async checkRollback(item) { assert(item.backupSlug || item.bootSlot); },
    async revert(item) {
      this.actions.push(['rollback', item.id]);
      this.values.get(item.id).version = item.to;
    },
    async notify(alert) { this.actions.push(['notification', alert.message]); },
  };
  return {adapter, queue: new UpdateQueue(adapter, path), path};
}

async function drain(queue) {
  for (let step = 0; step < 50 && queue.state.run?.phase === 'running'; step++) await queue.advance();
}

test('Marketplace review validates a whole selection, reports partial results, and confirms readiness without installing', async (t) => {
  const one = {...makeItem('marketplace', 'One', '1', '2', 'Marketplace device disabled'), enableTarget: 'device'};
  const two = {...makeItem('marketplace', 'Two', '1', '2', 'Update entity disabled in Home Assistant'), enableTarget: 'user'};
  const {adapter, queue} = setup(t, [one, two]);
  const list = adapter.list;
  let marketplaceReloading = false;
  adapter.list = async () => {
    const inventory = await list();
    return marketplaceReloading ? {...inventory, items: [two]} : inventory;
  };
  adapter.enableMarketplaceUpdate = async (item) => {
    adapter.actions.push(['enable', item.id]);
    if (item === two) throw new Error('Home Assistant refused the change');
    delete item.enableTarget;
    item.reason = 'Waiting for the Home Assistant update entity';
    marketplaceReloading = true;
  };
  const selection = [one, two].map(({id, to, enableTarget}) => ({id, to, enableTarget}));
  await assert.rejects(queue.enableMarketplaceUpdates([selection[0], {...selection[1], to: '3'}]), /selection changed/);
  assert.deepEqual(adapter.actions, []);
  const results = await queue.enableMarketplaceUpdates(selection);
  assert.deepEqual(results.map(({status}) => status), ['loading', 'failed']);
  const loading = queue.view().items.find(({id}) => id === one.id);
  assert.equal(loading.marketplaceReview.status, 'loading');
  assert.equal(loading.reviewOnly, true);
  assert.equal(loading.to, '2');
  assert.equal(queue.state.run, null);
  queue.lastScanTime = Date.now() - 5000;
  await queue.tick();
  assert.equal(queue.view().items.find(({id}) => id === one.id).marketplaceReview.status, 'loading');
  marketplaceReloading = false;
  one.reason = '';
  one.nativeMarketplace = true;
  queue.lastScanTime = Date.now() - 5000;
  await queue.tick();
  assert.equal(queue.view().items[0].reason, '');
  assert.equal(queue.view().items[0].marketplaceReview.status, 'ready');
  assert.deepEqual(adapter.actions, [['enable', one.id], ['enable', two.id]]);
});

test('opening requests one full check and defers it during an update run', async (t) => {
  const {adapter, queue} = setup(t, []);
  adapter.refresh = async () => {
    adapter.actions.push('refresh');
    return [];
  };
  queue.state.run = {phase: 'paused', items: []};
  queue.requestScan();
  queue.requestScan();
  await queue.tick();
  assert.equal(queue.view().scanRequested, true);
  assert.deepEqual(adapter.actions, []);
  queue.state.run = null;
  await queue.tick();
  await queue.tick();
  assert.equal(queue.view().scanRequested, false);
  assert.deepEqual(adapter.actions, ['refresh']);
  assert.equal(queue.state.run, null);
});

test('an alert that its notification action rejects falls back to the notification bell', async (t) => {
  const {adapter, queue} = setup(t, []);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T11:00:00Z')});
  queue.settings({...defaults, notifyAction: 'notify.mobile_app_phone'});
  const routes = [];
  adapter.notify = async (alert, settings) => {
    routes.push(settings.notifyAction);
    if (settings.notifyAction) throw new Error('Service not found');
  };
  await queue.alert('Update failed.');
  t.mock.timers.tick(61_000);
  await queue.deliver();
  assert.deepEqual(routes, ['notify.mobile_app_phone', '']);
  assert.equal(queue.state.alerts[0].delivered, true);
});

test('priority, backup verification and an OS reboot persist across process instances', async (t) => {
  const os = makeItem('os', 'OS');
  const app = makeItem('app', 'MQTT');
  const manual = makeItem('firmware', 'Sensor', '1', '2', 'Manufacturer only');
  const {adapter, queue, path} = setup(t, [os, app, manual]);
  queue.settings({...defaults, restartAfterEach: false});
  assert.equal(await queue.start('Schedule'), 2);
  for (let step = 0; step < 8; step++) await queue.advance();
  assert.equal(queue.state.run.items[1].stage, 'reboot-ready');
  const recovered = new UpdateQueue(adapter, path);
  await recovered.advance();
  const afterReboot = new UpdateQueue(adapter, path);
  await drain(afterReboot);
  assert.equal(afterReboot.state.run, null);
  assert.deepEqual(adapter.actions, [
    ['backup', app.id], ['install', app.id], ['backup', os.id], ['install', os.id], ['restart', os.id],
  ]);
  assert.deepEqual(afterReboot.state.history.map((entry) => entry.outcome), ['done', 'done']);
  assert.equal(afterReboot.state.history[0].item.bootSlot, 'A');
});

test('an ambiguous update submission is verified after restart without a duplicate POST', async (t) => {
  const app = makeItem('app', 'App');
  const {adapter, queue, path} = setup(t, [app]);
  queue.settings({...defaults, restartAfterEach: false});
  adapter.install = async (item) => {
    adapter.actions.push(['install', item.id]);
    adapter.values.get(item.id).version = item.to;
    throw Object.assign(new Error('Connection lost'), {transient: true});
  };
  await queue.start('Run now');
  for (let step = 0; step < 3; step++) await queue.advance();
  assert.equal(queue.state.run.items[0].stage, 'install-submitted');
  const resumed = new UpdateQueue(adapter, path);
  await drain(resumed);
  assert.deepEqual(adapter.actions, [['backup', app.id], ['install', app.id]]);
  assert.equal(resumed.state.history[0].outcome, 'done');
});

test('an install that keeps reporting progress is not stopped by the step limit', async (t) => {
  const item = makeItem('firmware', 'Bulb');
  const {adapter, queue} = setup(t, [item]);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T11:00:00Z')});
  queue.settings({...defaults, backup: false, restartAfterEach: false});
  const value = adapter.values.get(item.id);
  adapter.install = async () => { Object.assign(value, {inProgress: true, progress: 10}); };
  await queue.start('Run now');
  await queue.advance();
  await queue.advance();
  for (const progress of [40, 80]) {
    t.mock.timers.tick(20 * 60_000);
    value.progress = progress;
    await queue.advance();
  }
  assert.equal(queue.state.run.items[0].status, 'working');
  Object.assign(value, {inProgress: false, version: '2'});
  await drain(queue);
  assert.equal(queue.state.history[0].outcome, 'done');
});

test('a failed backup pauses the plan and never starts an install', async (t) => {
  const app = makeItem('app', 'Broker');
  const core = makeItem('core', 'Core');
  const {adapter, queue} = setup(t, [app, core]);
  adapter.verifyBackup = async () => { throw new Error('Backup manifest missing the app'); };
  await queue.start('Schedule');
  await drain(queue);
  assert.equal(queue.state.run.phase, 'paused');
  assert.deepEqual(queue.state.run.items.map((item) => item.status), ['failed', 'queued']);
  assert.match(queue.state.alerts[0].message, /Backup manifest missing/);
  assert.equal(adapter.actions.some(([type]) => type === 'install'), false);
});

test('a paused run that blocks a scheduled run says so once', async (t) => {
  const {adapter, queue} = setup(t, [makeItem('app', 'Fixture')]);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T09:00:00Z')});
  await queue.tick();
  queue.settings({...defaults, enabled: true});
  adapter.install = async () => { throw new Error('Install failed'); };
  await queue.start('Run now');
  await drain(queue);
  assert.equal(queue.state.run.phase, 'paused');
  t.mock.timers.tick(65 * 60_000);
  await queue.tick();
  await queue.tick();
  assert.equal(queue.state.alerts.filter(({message}) => message.startsWith('Scheduled updates')).length, 1);
});

test('a backup creation failure blocks installs in every supported category', async (t) => {
  for (const category of Object.keys(categories)) {
    await t.test(category, async (t) => {
      const item = makeItem(category, 'Target');
      const {adapter, queue} = setup(t, [item]);
      adapter.backup = async () => { throw new Error('Backup destination is unavailable'); };
      await queue.start('Run now');
      await drain(queue);
      assert.equal(queue.state.run.phase, 'paused');
      assert.equal(queue.state.history[0].step, 'backup-submitted');
      assert.deepEqual(adapter.actions.map(([action]) => action), ['notification']);
      assert.equal(adapter.values.get(item.id).version, item.from);
    });
  }
});

test('items that Revert cannot restore from a backup share one backup per run', async (t) => {
  const first = makeItem('firmware', 'Bulb');
  const second = makeItem('firmware', 'Plug');
  const {adapter, queue} = setup(t, [first, second]);
  queue.settings({...defaults, restartAfterEach: false});
  await queue.start('Run now');
  await drain(queue);
  assert.deepEqual(adapter.actions, [['backup', first.id], ['install', first.id], ['install', second.id]]);
  assert.deepEqual(queue.state.history.map((entry) => entry.outcome), ['done', 'done']);
});

test('closing a run deletes the Update Center backups that Revert no longer needs', async (t) => {
  const app = makeItem('app', 'App');
  const {adapter, queue} = setup(t, [app]);
  queue.settings({...defaults, restartAfterEach: false});
  const backups = [{slug: 'manual', name: 'My own backup'}];
  adapter.backup = async (item, name) => {
    backups.push({slug: `slug-${backups.length}`, name});
    return {slug: backups.at(-1).slug};
  };
  adapter.listBackups = async () => [...backups];
  adapter.deleteBackup = async (slug) => { backups.splice(backups.findIndex((backup) => backup.slug === slug), 1); };
  await queue.start('Run now');
  await drain(queue);
  assert.deepEqual(backups.map(({slug}) => slug), ['manual', 'slug-1']);
  adapter.values.get(app.id).latest = '3';
  Object.assign(app, {from: '2', to: '3'});
  await queue.start('Run now');
  await drain(queue);
  assert.deepEqual(backups.map(({slug}) => slug), ['manual', 'slug-2']);
});

test('a fresh installation discovers an update during its maintenance window without installing it', async (t) => {
  const {adapter, queue} = setup(t, [makeItem('app', 'Fixture')]);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T11:00:00Z')});
  assert.equal(scheduleSlot(new Date(), queue.state.settings, 'America/Los_Angeles'), '2026-06-06');
  await queue.tick();
  assert.equal(queue.view().items.length, 1);
  assert.equal(queue.state.settings.enabled, false);
  assert.equal(queue.state.settings.shareDiagnostics, false);
  assert.equal(queue.state.run, null);
  assert.deepEqual(adapter.actions, []);
});

test('turning the schedule on does not start a run for a slot that already passed today', async (t) => {
  const {adapter, queue} = setup(t, [makeItem('app', 'Fixture')]);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T11:00:00Z')});
  await queue.tick();
  queue.settings({...defaults, enabled: true});
  await queue.tick();
  assert.equal(queue.state.run, null);
  assert.deepEqual(adapter.actions, []);
  t.mock.timers.tick(7 * 24 * 60 * 60_000);
  await queue.tick();
  assert.equal(queue.state.run?.source, 'Schedule');
});

test('the default restarts Core after an app and waits for recovery before the next update', async (t) => {
  const app = makeItem('app', 'App');
  const core = makeItem('core', 'Core');
  const {adapter, queue, path} = setup(t, [app, core]);
  let coreReady = false;
  adapter.coreReady = async () => coreReady;
  await queue.start('Run now');
  assert.equal(queue.state.run.restartAfterEach, true);
  for (let step = 0; step < 5; step++) await queue.advance();
  assert.equal(queue.state.run.items[0].stage, 'reboot-submitted');
  const resumed = new UpdateQueue(adapter, path);
  await resumed.advance();
  assert.equal(resumed.state.run.items[0].stage, 'reboot-submitted');
  assert.equal(resumed.state.run.items[1].status, 'queued');
  coreReady = true;
  await drain(resumed);
  assert.deepEqual(adapter.actions, [
    ['backup', app.id], ['install', app.id], ['restart', app.id], ['backup', core.id], ['install', core.id],
  ]);
  assert.equal(resumed.state.history.find((entry) => entry.item.id === app.id).item.restartAcknowledged, true);
});

test('a required Marketplace restart still runs with the default restart policy turned off', async (t) => {
  const marketplace = makeItem('marketplace', 'Card');
  const {adapter, queue, path} = setup(t, [marketplace]);
  queue.settings({...defaults, restartAfterEach: false});
  const install = adapter.install;
  adapter.install = async (item) => {
    await install.call(adapter, item);
    adapter.values.get(item.id).restart = true;
  };
  const restart = adapter.restart;
  adapter.restart = async (item) => {
    await restart.call(adapter, item);
    throw Object.assign(new Error('Connection lost after submitting restart'), {transient: true});
  };
  await queue.start('Run now');
  for (let step = 0; step < 5; step++) await queue.advance();
  const resumed = new UpdateQueue(adapter, path);
  await resumed.advance();
  assert.equal(resumed.state.run.items[0].stage, 'reboot-submitted');
  adapter.coreRestartFinished = async (time) => time > 0;
  await drain(resumed);
  assert.deepEqual(adapter.actions, [['backup', marketplace.id], ['install', marketplace.id], ['restart', marketplace.id]]);
  assert.equal(resumed.state.history[0].outcome, 'done');
});

test('a successful rollback holds the release from the next plan', async (t) => {
  const app = makeItem('app', 'App');
  const {adapter, queue} = setup(t, [app]);
  await queue.start('Run now');
  await drain(queue);
  await queue.rollback(queue.state.history[0].id);
  await drain(queue);
  assert.equal(adapter.values.get(app.id).version, '1');
  assert.equal(queue.state.history[0].operation, 'rollback');
  assert.equal(queue.state.held[app.id], '2');
  assert.equal(await queue.start('Schedule'), 0);
});

test('an update older than the step limit can still be reverted', async (t) => {
  const app = makeItem('app', 'App');
  const {adapter, queue} = setup(t, [app]);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T11:00:00Z')});
  await queue.start('Run now');
  await drain(queue);
  t.mock.timers.tick(60 * 60_000);
  await queue.rollback(queue.state.history[0].id);
  await drain(queue);
  assert.equal(adapter.values.get(app.id).version, '1');
  assert.equal(queue.state.history[0].operation, 'rollback');
  assert.equal(queue.state.history[0].outcome, 'done');
});

test('retry waits for a failed target to be idle and still on the planned version', async (t) => {
  const app = makeItem('app', 'App');
  const {adapter, queue} = setup(t, [app]);
  const install = adapter.install;
  adapter.install = async () => { throw new Error('Install failed'); };
  await queue.start('Run now');
  await drain(queue);
  const current = adapter.values.get(app.id);
  current.inProgress = true;
  await assert.rejects(queue.retry(app.id), /target is busy/);
  current.inProgress = false;
  adapter.install = install;
  await queue.retry(app.id);
  await drain(queue);
  assert.equal(queue.state.history[0].outcome, 'done');
});

test('a cancel requested while a step is failing still ends the run', async (t) => {
  const {adapter, queue} = setup(t, [makeItem('app', 'App')]);
  adapter.install = async () => {
    queue.cancel();
    throw new Error('Install failed');
  };
  await queue.start('Run now');
  for (let step = 0; step < 6; step++) await queue.advance();
  assert.equal(queue.state.run, null);
});

test('a changed release is deferred after backup, before starting an install', async (t) => {
  const app = makeItem('app', 'App');
  const {adapter, queue} = setup(t, [app]);
  await queue.start('Run now');
  await queue.advance();
  adapter.values.get(app.id).latest = '3';
  await drain(queue);
  assert.equal(queue.state.history[0].outcome, 'deferred');
  assert.deepEqual(adapter.actions, [['backup', app.id]]);
});

test('schedule uses the configured calendar day and local time through a DST change', () => {
  const settings = {...defaults, days: [0], time: '01:30', timezone: 'America/Los_Angeles'};
  assert.equal(scheduleSlot(new Date('2026-11-01T08:29:59Z'), settings), null);
  assert.equal(scheduleSlot(new Date('2026-11-01T08:30:00Z'), settings), '2026-11-01');
  assert.equal(scheduleSlot(new Date('2026-11-01T09:30:00Z'), settings), '2026-11-01');
  assert.equal(scheduleSlot(new Date('2026-11-02T08:00:00Z'), settings), null);
});

test('a scheduled run that cannot start during a short outage starts once the outage ends', async (t) => {
  const {adapter, queue} = setup(t, [makeItem('app', 'Fixture')]);
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-06-06T09:00:00Z')});
  await queue.tick();
  queue.settings({...defaults, enabled: true});
  const list = adapter.list;
  adapter.list = async () => ({...await list(), errors: [{source: 'Core', message: 'Restarting', blocking: true}]});
  t.mock.timers.tick(65 * 60_000);
  await queue.tick();
  assert.equal(queue.state.run, null);
  assert.deepEqual(adapter.actions, []);
  adapter.list = list;
  t.mock.timers.tick(61_000);
  await queue.tick();
  assert.equal(queue.state.run?.source, 'Schedule');
});
