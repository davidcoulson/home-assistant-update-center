import { setTimeout as delay } from 'node:timers/promises';

const sample = [
  ['app:core_mosquitto', 'Mosquitto broker', 'app', '6.5.1', '6.5.2'],
  ['app:core_esphome', 'ESPHome Device Builder', 'app', '2026.11.0', '2026.11.1'],
  ['core:core', 'Home Assistant Core', 'core', '2026.11.2', '2026.11.3'],
  ['update.card_mod', 'card-mod', 'marketplace', '4.2.0', '4.2.1', 'Marketplace device disabled', 'device'],
  ['update.spook', 'Spook', 'marketplace', '4.3.0', '4.4.0', 'Marketplace device disabled', 'device'],
  ['update.mini_graph_card', 'Mini Graph Card', 'marketplace', '0.13.0', '0.13.1', 'Marketplace device disabled', 'device'],
  ['update.kitchen_led', 'Kitchen LED controller', 'firmware', '0.15.1', '0.15.2'],
  ['os:os', 'Home Assistant OS', 'os', '18.2', '18.3'],
  ['update.hue_motion', 'Hue motion sensor', 'firmware', '2.1.0', '2.2.0', 'Install through the manufacturer'],
];

export class DemoAdapter {
  demo = true;
  backups = new Map();
  items = new Map(sample.map(([id, name, category, from, to, reason, enableTarget]) => [id, {
    id, name, category, from, to, reason, enableTarget, key: id.split(':').at(-1),
    version: from, nativeMarketplace: category === 'marketplace', pinnable: category === 'marketplace', restart: false, bootSlot: 'A',
  }]));

  async list() {
    return {items: [...this.items.values()].filter((item) => item.pending || item.version !== item.to)
      .map((item) => ({...item, from: item.version})), errors: [], timezone: 'America/Los_Angeles', marketplaceReady: true};
  }

  async refresh() { return []; }
  async configureMarketplace() {}
  async removeMarketplace() {}
  async enableMarketplaceUpdate(item) {
    const entry = this.items.get(item.id);
    entry.reason = '';
    delete entry.enableTarget;
  }
  async busy() { return false; }
  async coreReady() { return true; }
  async coreRestartFinished() { return true; }
  async jobDone() { return true; }

  async observe(item) {
    const value = this.items.get(item.id);
    return {...value, latest: value.to, available: value.version !== value.to, ready: true,
      running: item.category === 'app'};
  }

  async backup(item, name) {
    await delay(250);
    const backup = {slug: name.split(' ').at(-1), name};
    this.backups.set(backup.slug, backup);
    return backup;
  }

  async findBackup(slug, name) {
    return this.backups.get(slug) || [...this.backups.values()].find((backup) => backup.name === name);
  }

  async listBackups() { return [...this.backups.values()]; }
  async deleteBackup(slug) { this.backups.delete(slug); }

  async verifyBackup() {}

  async install(item) {
    await delay(400);
    const value = this.items.get(item.id);
    if (item.category === 'os') value.pending = item.to;
    else value.version = item.to;
    value.restart = item.category === 'marketplace';
  }

  async restart(item) {
    await delay(400);
    const value = this.items.get(item.id);
    if (value.pending) {
      value.version = value.pending;
      value.pending = null;
      value.bootSlot = value.bootSlot === 'A' ? 'B' : 'A';
    }
    value.restart = false;
  }

  async checkRollback(item) {
    if (item.pinnable || item.bootSlot || this.backups.has(item.backupSlug)) return;
    throw new Error('This update has no available recovery point.');
  }

  async revert(item) {
    this.items.get(item.id).version = item.to;
  }

  async settingsOptions() {
    return {
      destinations: [{value: 'DemoBackups', label: 'DemoBackups'}],
      otherDestinations: [{label: 'Home Assistant Cloud'}],
      defaultMount: 'DemoBackups',
      notifications: [
        {value: 'notify.mobile_app_demo_phone', label: 'Mobile app · Demo Phone', destination: 'Demo Phone'},
        {value: 'notify.send_message', label: 'Send a notification message'},
      ],
      targets: [{value: 'notify.demo_phone', label: 'Demo Phone'}],
    };
  }

  async notify() {}
}
