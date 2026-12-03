import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const categories = {
  supervisor: 'Supervisor',
  plugin: 'System plugins',
  app: 'Apps',
  core: 'Home Assistant Core',
  marketplace: 'Marketplace',
  integration: 'Integrations',
  firmware: 'Device firmware',
  os: 'Home Assistant OS',
};
export const defaults = {
  enabled: false,
  days: [6],
  time: '03:00',
  timezone: '',
  priority: Object.keys(categories),
  included: Object.keys(categories),
  excluded: [],
  backup: true,
  backupLocation: '',
  restartAfterEach: true,
  notifyAction: '',
  notifyTarget: '',
  shareDiagnostics: false,
};

export class Conflict extends Error {}

function validateSettings(settings) {
  const validCategory = (key) => Object.hasOwn(categories, key);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Conflict('Settings must be an object.');
  }
  const result = Object.fromEntries(Object.keys(defaults).map((key) => [key, settings[key] ?? defaults[key]]));
  if (typeof result.enabled !== 'boolean' || typeof result.backup !== 'boolean'
    || typeof result.restartAfterEach !== 'boolean'
    || typeof result.shareDiagnostics !== 'boolean'
    || !Array.isArray(result.days) || !result.days.length
    || result.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
    || typeof result.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(result.time)
    || typeof result.timezone !== 'string'
    || !Array.isArray(result.priority) || result.priority.length !== Object.keys(categories).length
    || new Set(result.priority).size !== result.priority.length || !result.priority.every(validCategory)
    || !Array.isArray(result.included) || !result.included.every(validCategory)
    || !Array.isArray(result.excluded)
    || !result.excluded.every((id) => typeof id === 'string' && id.length <= 200)
    || typeof result.backupLocation !== 'string' || result.backupLocation.length > 128
    || typeof result.notifyTarget !== 'string' || result.notifyTarget.length > 128
    || typeof result.notifyAction !== 'string'
    || !/^(?:notify\.[a-z0-9_]+)?$/.test(result.notifyAction)) {
    throw new Conflict('Check the schedule, update order, backup destination, and notification action.');
  }
  if (result.notifyAction === 'notify.send_message' && !/^notify\.[a-z0-9_]+$/.test(result.notifyTarget)) {
    throw new Conflict('Choose a notify entity for notify.send_message.');
  }
  try {
    new Intl.DateTimeFormat('en', {timeZone: result.timezone || 'UTC'});
  } catch {
    throw new Conflict('Use a time zone such as America/Los_Angeles.');
  }
  return result;
}

function dateParts(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(now);
  return Object.fromEntries(parts.map(({type, value}) => [type, value]));
}

export function scheduleSlot(now, settings, detectedTimezone) {
  const parts = dateParts(now, settings.timezone || detectedTimezone);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  if (settings.days.includes(weekday) && `${parts.hour}:${parts.minute}` >= settings.time) {
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  return null;
}

export function orderUpdates(items, settings, held = {}) {
  return items.map((item) => {
    const reason = item.reason
      || (held[item.id] === item.to ? 'Held after rollback' : '')
      || (settings.excluded.includes(item.id) ? 'Excluded by you' : '')
      || (!settings.included.includes(item.category) ? 'Category paused' : '');
    return {...item, reason};
  }).sort((a, b) => Number(Boolean(a.reason)) - Number(Boolean(b.reason))
    || settings.priority.indexOf(a.category) - settings.priority.indexOf(b.category)
    || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function readJournal(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (state.schema !== 1) throw new Error('Unsupported journal version.');
    state.settings = {...defaults, ...state.settings, shareDiagnostics: state.settings?.shareDiagnostics === true};
    return state;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {schema: 1, settings: structuredClone(defaults), run: null, history: [], held: {},
      lastSlot: null, alerts: []};
  }
}

function writeJournal(path, state) {
  mkdirSync(dirname(path), {recursive: true});
  const temporary = path + '.tmp';
  const file = openSync(temporary, 'w', 0o600);
  try {
    writeFileSync(file, JSON.stringify(state));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, path);
}

const at = () => new Date().toISOString();
const jobError = (error) => error instanceof Error ? error.message : String(error);
const checkingMarketplaceUpdate = 'Checking Marketplace update';
const enableInProgress = (review) => ['enabling', 'loading'].includes(review.status);
const restartAfterInstall = (run, item) => run.restartAfterEach === true && !['core', 'os'].includes(item.category);

export class UpdateQueue {
  constructor(adapter, path, {timeout = 30 * 60_000} = {}) {
    this.adapter = adapter;
    this.path = path;
    this.timeout = timeout;
    this.state = readJournal(path);
    this.inventory = {items: [], timezone: '', scanned: null, errors: []};
    this.locked = false;
    this.lastScanTime = 0;
    this.scanRequested = false;
    this.marketplaceReviews = new Map();
  }

  save() {
    writeJournal(this.path, this.state);
  }

  view() {
    const items = new Map(orderUpdates(this.inventory.items, this.state.settings, this.state.held)
      .map((item) => [item.id, item]));
    for (const [id, review] of this.marketplaceReviews) {
      const item = items.get(id);
      const progress = enableInProgress(review);
      if (!item && !progress && review.status !== 'cleared') continue;
      if (review.status === 'ready' && item.reason) continue;
      if (review.status === 'cleared' && item) continue;
      items.set(id, {...(item || review.item), ...(progress && {reason: checkingMarketplaceUpdate}),
        reviewOnly: !item,
        marketplaceReview: {
          status: review.status === 'loading' && review.fastUntil <= Date.now() ? 'waiting' : review.status,
          error: review.error,
          restartRequired: review.restartRequired,
        },
      });
    }
    return {
      ...this.state, ...this.inventory, demo: Boolean(this.adapter.demo),
      scanRequested: this.scanRequested,
      items: [...items.values()],
    };
  }

  async exclusive(action) {
    if (this.locked) throw new Conflict('The update center is processing a step. Try again shortly.');
    this.locked = true;
    try {
      return await action();
    } finally {
      this.locked = false;
    }
  }

  async scan(refresh = false) {
    const refreshErrors = refresh ? await this.adapter.refresh() : [];
    const verifying = [...this.marketplaceReviews].filter(([, review]) => review.status === 'loading').map(([id]) => id);
    const {currentMarketplaceEntities = [], ...data} = await this.adapter.list(verifying);
    this.inventory = {...data, scanned: at(), errors: [...refreshErrors, ...data.errors]};
    this.lastScanTime = Date.now();
    if (!verifying.length || data.errors.some((error) => error.source === 'Registry' || error.source === 'Entities')) return;
    const items = new Map(orderUpdates(data.items, this.state.settings, this.state.held).map((item) => [item.id, item]));
    for (const id of verifying) {
      const review = this.marketplaceReviews.get(id);
      const item = items.get(id);
      if (item?.nativeMarketplace && item.reason !== 'Update source unavailable') {
        review.status = item.reason ? 'held' : 'ready';
      } else if (!item && currentMarketplaceEntities.includes(id)) {
        review.status = 'cleared';
      } else if (review.error && item?.enableTarget && review.fastUntil <= Date.now()) {
        review.status = 'failed';
      }
      if (!enableInProgress(review)) review.expiresAt = Date.now() + 10 * 60_000;
    }
  }

  requestScan() {
    this.scanRequested = true;
  }

  async enableMarketplaceUpdates(selection) {
    if (this.state.run) throw new Conflict('Finish the current run before enabling Marketplace updates.');
    if (!Array.isArray(selection) || !selection.length || selection.length > 100
      || selection.some((item) => !item || typeof item.id !== 'string' || typeof item.to !== 'string'
        || !['device', 'user'].includes(item.enableTarget) || item.id.length > 200)
      || new Set(selection.map((item) => item.id)).size !== selection.length) {
      throw new Conflict('Choose up to 100 distinct Marketplace updates to enable.');
    }
    await this.scan();
    if (this.inventory.errors.some((error) => error.blocking || error.source === 'Marketplace')) {
      throw new Conflict('Home Assistant discovery is incomplete. Check the update sources and try again.');
    }
    const current = new Map(this.inventory.items.map((item) => [item.id, item]));
    const items = selection.map((choice) => {
      const item = current.get(choice.id);
      if (item?.category !== 'marketplace' || item.to !== choice.to || item.enableTarget !== choice.enableTarget
        || (this.marketplaceReviews.has(choice.id) && enableInProgress(this.marketplaceReviews.get(choice.id)))) {
        throw new Conflict('The Marketplace selection changed. Review the latest update list and try again.');
      }
      return item;
    });
    for (const item of items) this.marketplaceReviews.set(item.id, {item: {...item}, status: 'enabling'});
    for (const item of items) {
      const review = this.marketplaceReviews.get(item.id);
      try {
        const result = await this.adapter.enableMarketplaceUpdate(item);
        review.status = 'loading';
        review.restartRequired = result?.require_restart;
        review.fastUntil = Date.now() + 60_000;
      } catch (error) {
        review.error = jobError(error);
        if (error.transient) {
          review.status = 'loading';
          review.fastUntil = Date.now() + 60_000;
        } else {
          review.status = 'failed';
          review.expiresAt = Date.now() + 10 * 60_000;
        }
      }
    }
    await this.scan();
    return items.map(({id, name}) => {
      const {status, error} = this.marketplaceReviews.get(id);
      return {id, name, status, error};
    });
  }

  async clearSkippedUpdate(id, to) {
    if (this.state.run) throw new Conflict('Finish the current run before clearing a skipped update.');
    await this.scan();
    if (this.inventory.errors.some((error) => error.blocking)) {
      throw new Conflict('Home Assistant discovery is incomplete. Check the update sources and try again.');
    }
    const item = this.inventory.items.find((item) => item.id === id);
    if (!item?.skippedEntity || item.to !== to) {
      throw new Conflict('The skipped release changed. Review the latest update list and try again.');
    }
    await this.adapter.clearSkippedUpdate(item);
    await this.scan();
  }

  settings(input) {
    const next = validateSettings(input);
    const schedule = ({enabled, days, time, timezone}) => JSON.stringify([enabled, [...days].sort(), time, timezone]);
    // A schedule that was just switched on or moved waits for its next slot instead of catching up on today's.
    const slot = next.enabled && schedule(next) !== schedule(this.state.settings)
      && scheduleSlot(new Date(), next, this.inventory.timezone);
    if (slot) this.state.lastSlot = slot;
    this.state.settings = next;
    this.save();
  }

  setSharing(enabled) {
    if (typeof enabled !== 'boolean') throw new Conflict('Choose whether to offer diagnostics in reports.');
    this.state.settings.shareDiagnostics = enabled;
    this.save();
  }

  async start(source, slot = null) {
    if (this.state.run) throw new Conflict('Finish or cancel the current run first.');
    await this.scan(true);
    if (!this.inventory.scanned || this.inventory.errors.some((error) => error.blocking)) {
      throw new Error('Update discovery is incomplete. Check the source errors and try again.');
    }
    const settings = this.state.settings;
    const items = orderUpdates(this.inventory.items, settings, this.state.held)
      .filter((item) => !item.reason)
      .map((item) => ({...item, status: 'queued'}));
    if (slot) this.state.lastSlot = slot;
    if (items.length) {
      this.state.run = {id: randomUUID(), source, started: at(), phase: 'running',
        backup: settings.backup, location: settings.backupLocation, restartAfterEach: settings.restartAfterEach, items};
    }
    this.save();
    if (this.inventory.errors.length) {
      await this.alert('Some update sources could not refresh. See Update queue for details.');
    }
    return items.length;
  }

  pause() {
    const run = this.state.run;
    if (!run || run.phase !== 'running') throw new Conflict('There is no running queue to pause.');
    run.phase = 'paused';
    this.save();
  }

  resume() {
    const run = this.state.run;
    if (!run || run.phase !== 'paused') throw new Conflict('There is no paused queue to resume.');
    if (run.items.some((item) => item.status === 'failed')) {
      throw new Conflict('Resolve or skip the failed item before continuing.');
    }
    run.phase = 'running';
    this.save();
  }

  skip(id) {
    const run = this.state.run;
    const item = run?.items.find((entry) => entry.id === id);
    if (!item || !['queued', 'failed'].includes(item.status)) {
      throw new Conflict('Only queued and failed items can be skipped.');
    }
    this.finish(run, item, 'skipped', 'Skipped by the user.');
  }

  async retry(id) {
    const run = this.state.run;
    const item = run?.items.find((entry) => entry.id === id);
    if (!item || item.status !== 'failed' || run.phase !== 'paused') {
      throw new Conflict('Only a failed item in a paused run can be retried.');
    }
    if (await this.adapter.busy()) throw new Conflict('Wait for the active Supervisor job to finish.');
    const current = await this.adapter.observe(item);
    const lastFailure = this.state.history.find((entry) => entry.outcome === 'failed' && entry.item.id === id
      && entry.item.to === item.to && entry.operation === (run.operation || 'install'));
    if (lastFailure?.step?.startsWith('reboot-') && !current.inProgress
      && (current.version === item.to || (item.category === 'os' && current.pending === item.to))) {
      const alreadyRestarted = item.restartAcknowledged || (item.category !== 'os' && item.restartRequestedAt
        && await this.adapter.coreRestartFinished(item.restartRequestedAt));
      item.detail = '';
      item.restartAcknowledged = Boolean(alreadyRestarted);
      run.phase = 'running';
      this.setStage(item, alreadyRestarted ? 'reboot-submitted' : 'reboot-ready');
      return;
    }
    if (current.inProgress || current.version !== item.from
      || (run.operation !== 'rollback' && current.latest !== item.to && current.pending !== item.to)) {
      throw new Conflict('The target is busy or its version changed. Check its state before continuing.');
    }
    item.status = 'queued';
    item.detail = '';
    item.deadline = null;
    if (run.operation !== 'rollback' && !current.pending) {
      item.backupSlug = null;
      item.backupName = null;
    }
    run.phase = 'running';
    this.save();
  }

  cancel() {
    if (!this.state.run) throw new Conflict('There is no current run.');
    this.state.run.phase = 'canceling';
    this.save();
  }

  release(id) {
    delete this.state.held[id];
    this.save();
  }

  async alert(message) {
    this.state.alerts.unshift({id: randomUUID(), date: at(), message, delivered: false});
    this.state.alerts = this.state.alerts.slice(0, 30);
    this.save();
    await this.deliver();
  }

  async deliver() {
    const alert = this.state.alerts.find((entry) => !entry.delivered && (!entry.retryAt || entry.retryAt <= Date.now()));
    if (!alert) return;
    try {
      // A route Home Assistant rejected (a removed phone) will not recover on its own, so the retry uses the notification bell.
      await this.adapter.notify(alert, alert.rejected ? {...this.state.settings, notifyAction: ''} : this.state.settings);
      alert.delivered = true;
    } catch (error) {
      alert.retryAt = Date.now() + 60_000;
      alert.deliveryError = jobError(error);
      alert.rejected = !error.transient;
    }
    this.save();
  }

  record(run, item, outcome, step) {
    this.state.history.unshift({
      id: randomUUID(), date: at(), source: run.source, name: item.name, outcome,
      item: structuredClone(item), operation: run.operation || 'install', step,
    });
    this.state.history = this.state.history.slice(0, 150);
  }

  finish(run, item, status, detail = '') {
    const step = item.stage || 'prepare';
    item.status = status;
    item.detail = detail;
    delete item.stage;
    if (status === 'done' && run.operation === 'rollback') {
      this.state.held[item.id] = item.from;
    }
    this.record(run, item, status, step);
    this.save();
  }

  async fail(run, item, error) {
    // A cancel requested while this step was failing must still end the run.
    const canceling = run.phase === 'canceling';
    if (!canceling) run.phase = 'paused';
    this.finish(run, item, 'failed', jobError(error));
    await this.alert(`${item.name}: ${item.detail} The remaining queue is ${canceling ? 'canceled' : 'paused'}.`);
  }

  async rollback(historyId) {
    if (this.state.run && this.state.run.phase !== 'paused') {
      throw new Conflict('Pause or finish the update run before reverting an update.');
    }
    if (this.state.run?.operation === 'rollback'
      || this.state.run?.items.some((item) => item.status === 'working')) {
      throw new Conflict('Finish the active operation before reverting an update.');
    }
    const record = this.state.history.find((entry) => entry.id === historyId);
    if (!record || record.operation !== 'install' || !['done', 'failed'].includes(record.outcome)) {
      throw new Conflict('This history entry cannot be reverted.');
    }
    const original = record.item;
    const current = await this.adapter.observe(original);
    if (current.version !== original.to || current.pending || current.inProgress) {
      throw new Conflict('The target must be idle and still on the version recorded for this update.');
    }
    await this.adapter.checkRollback(original);
    // The copied step deadline ran out with the original install and would fail the revert at once.
    const item = {...original, from: original.to, to: original.from, status: 'queued',
      detail: '', rollback: original.rollback, stage: null, deadline: null};
    this.state.run = {id: randomUUID(), source: 'Recovery', operation: 'rollback',
      started: at(), phase: 'running', items: [item], backup: false, location: '',
      suspended: this.state.run};
    this.save();
  }

  setStage(item, stage) {
    item.status = 'working';
    item.stage = stage;
    item.deadline = Date.now() + this.timeout;
    delete item.progress;
    this.save();
  }

  async prepare(run, item) {
    if (await this.adapter.busy()) return;
    const current = await this.adapter.observe(item);
    if (current.inProgress) return;
    if (!current.ready && !current.pending && item.category !== 'app') {
      throw Object.assign(new Error('The update target is not ready.'), {transient: true});
    }
    if (item.to === current.version && !current.pending) {
      this.finish(run, item, 'skipped', 'Already installed.');
      return;
    }
    if (run.operation !== 'rollback'
      && (current.version !== item.from || current.latest !== item.to
        || (!current.available && current.pending !== item.to))) {
      this.finish(run, item, 'deferred', 'The available or installed version changed. The next run will replan it.');
      return;
    }
    if (run.operation === 'rollback' && (current.version !== item.from || current.pending)) {
      throw new Error('The installed version changed before rollback could start.');
    }
    item.wasRunning = current.running;
    if (item.category === 'os' && run.operation !== 'rollback') item.bootSlot = current.bootSlot;
    if (run.backup && current.pending !== item.to) {
      const shared = run.sharedBackup;
      // Revert restores a backup only for Core and apps, so the other items reuse the run's latest Home Assistant backup.
      if (shared && !['core', 'app'].includes(item.category)
        && await this.adapter.findBackup(shared.backupSlug, shared.backupName, shared.backupLocation)) {
        Object.assign(item, shared, {job: null});
        this.setStage(item, 'backup-submitted');
        return;
      }
      item.backupName = `Update Center ${item.name} ${item.from} ${randomUUID().slice(0, 8)}`;
      item.backupLocation = run.location;
      this.setStage(item, 'backup-submitted');
      const backup = await this.adapter.backup(item, item.backupName, run.location);
      item.backupSlug = backup.slug;
      item.job = backup.job_id;
      this.save();
      return;
    }
    if (current.pending === item.to && item.category === 'os') {
      this.setStage(item, 'reboot-ready');
      return;
    }
    this.setStage(item, 'install-ready');
  }

  async confirmBackup(run, item) {
    if (item.job && !(await this.adapter.jobDone(item.job, (progress) => this.setProgress(item, progress)))) return;
    const backup = await this.adapter.findBackup(item.backupSlug, item.backupName, item.backupLocation);
    if (!backup) return;
    await this.adapter.verifyBackup(item, backup);
    item.backupSlug = backup.slug;
    item.job = null;
    // Core ends the sharing: restoring a backup from before a Core update would undo that update too.
    if (item.category !== 'app') {
      run.sharedBackup = item.category === 'core' ? null
        : {backupName: item.backupName, backupSlug: item.backupSlug, backupLocation: item.backupLocation};
    }
    this.setStage(item, 'install-ready');
  }

  async submit(run, item) {
    if (await this.adapter.busy()) return;
    const current = await this.adapter.observe(item);
    if (current.inProgress) return;
    if (current.version !== item.from
      || (run.operation !== 'rollback' && (!current.available || current.latest !== item.to))) {
      this.finish(run, item, 'deferred', 'The target changed while the backup was being prepared.');
      return;
    }
    if (run.operation === 'rollback') {
      await this.adapter.checkRollback({...item, from: item.to, to: item.from});
    }
    item.job = null;
    this.setStage(item, 'install-submitted');
    const result = run.operation === 'rollback'
      ? await this.adapter.revert(item)
      : await this.adapter.install(item);
    item.job = result?.job_id || null;
    this.save();
  }

  async confirmInstall(run, item) {
    if (item.job && !(await this.adapter.jobDone(item.job, (progress) => this.setProgress(item, progress)))) return;
    const current = await this.adapter.observe(item);
    if (current.inProgress) {
      this.setProgress(item, current.progress);
      return;
    }
    if (item.category === 'os' && current.pending === item.to) {
      this.setStage(item, 'reboot-ready');
      return;
    }
    if (current.version !== item.to || !current.ready || current.pending) return;
    if (current.restart || restartAfterInstall(run, item)) {
      this.setStage(item, 'reboot-ready');
      return;
    }
    this.finish(run, item, 'done');
  }

  setProgress(item, progress) {
    if (typeof progress !== 'number' || !Number.isFinite(progress)) return;
    const percent = Math.max(0, Math.min(100, Math.round(progress)));
    if (item.progress === percent) return;
    item.progress = percent;
    // Progress that still moves means the step is alive, so the step limit starts over.
    item.deadline = Date.now() + this.timeout;
    this.save();
  }

  async step(run, item) {
    if (item.status === 'queued') {
      if (item.deadline && Date.now() > item.deadline) {
        throw new Error('Timed out waiting for the update target to become ready.');
      }
      return this.prepare(run, item);
    }
    if (Date.now() > item.deadline) {
      throw new Error(`Timed out during ${item.stage.replaceAll('-', ' ')}. Check the installed version and Supervisor jobs.`);
    }
    if (item.stage === 'backup-submitted') return this.confirmBackup(run, item);
    if (item.stage === 'install-ready') return this.submit(run, item);
    if (item.stage === 'install-submitted') return this.confirmInstall(run, item);
    if (item.stage === 'reboot-ready') {
      if (await this.adapter.busy()) return;
      const current = await this.adapter.observe(item);
      const stillNeeded = item.category === 'os' ? current.pending === item.to
        : current.restart || restartAfterInstall(run, item);
      if (stillNeeded) {
        if (!current.ready && item.category !== 'os') return;
        item.restartRequestedAt = Date.now();
        item.restartAcknowledged = false;
        this.setStage(item, 'reboot-submitted');
        await this.adapter.restart(item);
        item.restartAcknowledged = true;
        this.save();
        return;
      }
      return this.confirmInstall(run, item);
    }
    if (item.stage === 'reboot-submitted') {
      if (item.category !== 'os') {
        if (item.restartRequestedAt && !item.restartAcknowledged) {
          if (!(await this.adapter.coreRestartFinished(item.restartRequestedAt))) return;
          item.restartAcknowledged = true;
          this.save();
        }
        if (!(await this.adapter.coreReady())) return;
      }
      const current = await this.adapter.observe(item);
      if (current.ready && current.version === item.to && !current.pending && !current.restart) {
        this.finish(run, item, 'done', item.category === 'os' ? 'Host restart verified.' : 'Home Assistant restart verified.');
      }
    }
  }

  async advance() {
    const run = this.state.run;
    if (!run) return;
    const working = run.items.find((item) => item.status === 'working');
    if (run.phase !== 'running' && !working) {
      if (run.phase === 'canceling') await this.closeRun(run);
      return;
    }
    const item = working || run.items.find((entry) => entry.status === 'queued');
    if (!item) {
      await this.closeRun(run);
      return;
    }
    try {
      await this.step(run, item);
    } catch (error) {
      if (error.transient && (!item.deadline || Date.now() < item.deadline)) {
        if (!item.deadline) {
          item.deadline = Date.now() + this.timeout;
          this.save();
        }
        return;
      }
      await this.fail(run, item, error);
    }
  }

  // Keeps what Revert can still use (per Core or app: back to its last successful install) and the newest shared backup.
  async pruneBackups() {
    const keep = new Set();
    const settled = new Set();
    for (const {item, outcome, operation} of this.state.history) {
      if (!item.backupSlug) continue;
      const key = ['core', 'app'].includes(item.category) ? item.id : 'shared';
      if (settled.has(key)) continue;
      keep.add(item.backupSlug);
      if (key === 'shared' || (outcome === 'done' && operation === 'install')) settled.add(key);
    }
    for (const backup of await this.adapter.listBackups()) {
      // Only backups this app named are ever removed.
      if (/^Update Center .+ [0-9a-f]{8}$/.test(backup.name) && !keep.has(backup.slug)) {
        await this.adapter.deleteBackup(backup.slug);
      }
    }
  }

  async closeRun(run) {
    this.state.run = run.suspended || null;
    this.lastScanTime = 0;
    this.save();
    // Best effort: anything left over is removed when the next run closes.
    if (run.backup && !this.state.run) await this.pruneBackups().catch(() => {});
  }

  async tick() {
    if (this.locked) return;
    await this.exclusive(async () => {
      if (this.state.run) {
        await this.advance();
        const {settings, lastSlot, run} = this.state;
        const slot = run?.phase === 'paused' && settings.enabled && scheduleSlot(new Date(), settings, this.inventory.timezone);
        if (slot && slot !== lastSlot && slot !== this.blockedSlot) {
          // A paused run blocks the schedule; say so once per missed slot instead of skipping it silently.
          this.blockedSlot = slot;
          await this.alert('Scheduled updates cannot start while the current run is paused. Retry or skip the failed update in Update Center.');
        }
      } else {
        const now = Date.now();
        for (const [id, review] of this.marketplaceReviews) {
          if (review.expiresAt <= now) this.marketplaceReviews.delete(id);
        }
        const verifying = [...this.marketplaceReviews.values()].some((review) =>
          review.status === 'loading' && review.fastUntil > now);
        if (this.scanRequested) {
          try { await this.scan(true); }
          finally { this.scanRequested = false; }
        } else if (now - this.lastScanTime > (verifying ? 4000 : 3 * 60_000)) {
          await this.scan();
        }
        const {settings, lastSlot} = this.state;
        const slot = settings.enabled && scheduleSlot(new Date(), settings, this.inventory.timezone);
        const retry = this.scheduleRetry?.slot === slot ? this.scheduleRetry : {slot, since: now, next: 0};
        if (slot && slot !== lastSlot && now >= retry.next) {
          try {
            await this.start('Schedule', slot);
          } catch (error) {
            if (error.transient) return;
            // A short outage at the scheduled time (Core restarting) must not cost the whole slot: retry each minute for an hour.
            if (now - retry.since < 60 * 60_000) {
              this.scheduleRetry = {...retry, next: now + 60_000};
            } else {
              this.state.lastSlot = slot;
              await this.alert(`Scheduled updates could not start. ${jobError(error)}`);
            }
          }
        }
      }
      await this.deliver();
    });
  }
}
