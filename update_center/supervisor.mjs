import { randomUUID } from 'node:crypto';

const plugins = {audio: 'Audio', cli: 'Command line', dns: 'DNS', multicast: 'Multicast', observer: 'Observer'};
const types = {core: 'Home Assistant Core', os: 'Home Assistant OS', supervisor: 'Supervisor'};
// Home Assistant titles its own update entities differently from the labels shown here.
const entityTitles = {core: 'Home Assistant Core', os: 'Home Assistant Operating System', supervisor: 'Home Assistant Supervisor'};
const bridgeId = 'update_center_marketplace_v1';
const bridgeAlias = 'Update Center Marketplace installer';
const bridgePath = 'config/automation/config/' + bridgeId;
const requestEvent = 'update_center_marketplace_install';
const resultEvent = 'update_center_marketplace_result';
const bridge = {
  alias: bridgeAlias,
  description: 'Receives requests from Update Center and uses Home Assistant’s Marketplace automation permissions.',
  mode: 'single',
  triggers: [{trigger: 'event', event_type: requestEvent}],
  conditions: [{condition: 'template', value_template:
    "{{ trigger.event.data.target is string and trigger.event.data.version is string and trigger.event.data.request_id is string and trigger.event.data.target.startswith('update.') and trigger.event.data.target in integration_entities('marketplace') }}"}],
  actions: [
    {action: 'update.install', continue_on_error: true,
      target: {entity_id: '{{ trigger.event.data.target }}'}, data: {version: '{{ trigger.event.data.version }}'}},
    {wait_template: "{{ state_attr(trigger.event.data.target, 'installed_version') == trigger.event.data.version }}",
      timeout: {seconds: 15}, continue_on_timeout: true},
    {event: resultEvent, event_data: {request_id: '{{ trigger.event.data.request_id }}',
      succeeded: "{{ state_attr(trigger.event.data.target, 'installed_version') == trigger.event.data.version }}"}},
  ],
};
const enc = encodeURIComponent;
const usable = (value) => typeof value === 'string' && value && value !== 'unknown';
const installable = (attributes) => Boolean(Number(attributes.supported_features) & 1);
const pinnable = (attributes) => Boolean(Number(attributes.supported_features) & 2);
const inProgress = (attributes) => attributes.in_progress === true || typeof attributes.in_progress === 'number';

export class EndpointError extends Error {
  constructor(message, {transient = false, status = 0, code} = {}) {
    super(message);
    this.transient = transient;
    this.status = status;
    this.code = code;
  }
}

export class SupervisorAdapter {
  constructor(token, {base = 'http://supervisor'} = {}) {
    if (!token) throw new Error('SUPERVISOR_TOKEN is required. Use --demo for a local preview.');
    this.token = token;
    this.base = base;
  }

  async request(path, body, {core = false, raw = false, timeout = 20_000, method = body === undefined ? 'GET' : 'POST'} = {}) {
    let response;
    let result;
    try {
      response = await fetch(this.base + path, {
        method,
        headers: {Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      const text = await response.text();
      if (raw && response.ok) return text;
      try { result = JSON.parse(text); } catch { result = null; }
    } catch {
      throw new EndpointError(`${core ? 'Home Assistant' : 'Supervisor'} did not respond.`, {transient: true});
    }
    if (!response.ok || result?.result === 'error' || result === null) {
      const message = String(result?.message || `Request to ${path} returned HTTP ${response.status}`).slice(0, 450);
      throw new EndpointError(message, {
        status: response.status,
        transient: [502, 503, 504].includes(response.status)
          || /startup|starting up|not running|not ready/i.test(message),
      });
    }
    return core ? result : result.data;
  }

  core(path, body, timeout) {
    return this.request('/core/api/' + path, body, {core: true, timeout});
  }

  ws(type, {event = false, params = {}, onSubscribe, select = () => true, timeout = 12_000} = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL('/core/websocket', this.base);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url);
      let done = false;
      const end = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.close();
        if (error) reject(error);
        else resolve(value);
      };
      const unavailable = () => end(new EndpointError('Home Assistant WebSocket is unavailable.', {transient: true}));
      const timer = setTimeout(unavailable, timeout);
      socket.addEventListener('error', unavailable);
      socket.addEventListener('close', unavailable);
      socket.addEventListener('message', ({data}) => {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (msg.type === 'auth_required') socket.send(JSON.stringify({type: 'auth', access_token: this.token}));
        if (msg.type === 'auth_ok') socket.send(JSON.stringify({id: 1, type, ...params}));
        if (msg.type === 'auth_invalid') end(new EndpointError('Home Assistant WebSocket rejected the app token.'));
        if (msg.id !== 1) return;
        if (msg.success === false) {
          end(new EndpointError(msg.error?.message || 'WebSocket command failed.', {code: msg.error?.code}));
        }
        if (!event && msg.type === 'result' && msg.success) end(null, msg.result);
        if (event && msg.type === 'result' && msg.success && onSubscribe) onSubscribe().catch(end);
        if (event && msg.type === 'event' && select(msg.event)) end(null, msg.event);
      });
    });
  }

  async refresh() {
    const errors = [];
    try {
      await this.request('/refresh_updates', {}, {timeout: 90_000});
    } catch (error) {
      errors.push({source: 'Supervisor update check', message: error.message, blocking: false});
    }
    try {
      const entities = await this.core('states');
      const ids = entities.filter((item) => item.entity_id.startsWith('update.')).map((item) => item.entity_id);
      if (ids.length) await this.core('services/homeassistant/update_entity', {entity_id: ids}, 60_000);
    } catch (error) {
      errors.push({source: 'Entity update check', message: error.message, blocking: false});
    }
    return errors;
  }

  async marketplaceBridge() {
    try {
      return (await this.core(bridgePath)).alias === bridgeAlias;
    } catch (error) {
      if (error.status === 404) return false;
      throw error;
    }
  }

  async marketplaceRepositories() {
    try {
      return await this.ws('marketplace/repositories/list');
    } catch (error) {
      if (['unknown_command', 'not_loaded'].includes(error.code)) return [];
      throw error;
    }
  }

  async enableMarketplaceUpdate(item) {
    const entry = await this.ws('config/entity_registry/get', {params: {entity_id: item.id}});
    if (!item.id.startsWith('update.') || entry.platform !== 'marketplace'
      || String(entry.unique_id) !== item.marketplaceId || entry.disabled_by !== item.enableTarget) {
      throw new Error('Home Assistant changed this update entry. Review it again.');
    }
    if (entry.disabled_by === 'user') {
      return this.ws('config/entity_registry/update', {params: {entity_id: item.id, disabled_by: null}});
    }
    if (entry.disabled_by !== 'device' || !entry.device_id) {
      throw new Error('Home Assistant does not allow this update entity to be enabled here.');
    }
    const devices = await this.ws('config/device_registry/list');
    const device = devices.find(({id}) => id === entry.device_id);
    if (device?.disabled_by !== 'user' || device.connections?.length || device.identifiers?.length !== 1
      || device.identifiers[0][0] !== 'marketplace' || String(device.identifiers[0][1]) !== item.marketplaceId) {
      throw new Error('This is not a user-disabled Marketplace device that Update Center can enable.');
    }
    return this.ws('config/device_registry/update', {params: {device_id: device.id, disabled_by: null}});
  }

  async clearSkippedUpdate(item) {
    const state = await this.core('states/' + enc(item.skippedEntity));
    if (state.attributes.skipped_version !== item.to) {
      throw new Error('The skipped release changed in Home Assistant. Check for updates and review it again.');
    }
    await this.core('services/update/clear_skipped', {entity_id: item.skippedEntity});
  }

  async settingsOptions() {
    const [mounts, agents, actions, states] = await Promise.allSettled([
      this.request('/mounts', undefined, {timeout: 8000}),
      this.ws('backup/agents/info', {timeout: 8000}),
      this.core('services', undefined, 8000),
      this.core('states', undefined, 8000),
    ]);
    const destinations = (mounts.value?.mounts || []).filter((mount) => mount.usage === 'backup')
      .map(({name, state}) => ({value: name, label: name, disabled: Boolean(state && state !== 'active')}));
    const otherDestinations = (agents.value?.agents || []).filter(({agent_id}) => !agent_id.startsWith('hassio.'))
      .map(({agent_id, name}) => ({label: agent_id === 'cloud.cloud' ? 'Home Assistant Cloud' : name}));
    const targets = (states.value || []).filter(({entity_id, state}) => entity_id.startsWith('notify.') && state !== 'unavailable')
      .map(({entity_id, attributes}) => ({value: entity_id, label: attributes.friendly_name || entity_id}));
    const targetNames = new Map(targets.map(({value, label}) => [value.slice('notify.'.length), label]));
    const notify = actions.value?.find(({domain}) => domain === 'notify')?.services || {};
    const notifications = Object.entries(notify).filter(([service, description]) =>
      service === 'send_message' || (!['notify', 'persistent_notification'].includes(service) && !description.target
        && !Object.entries(description.fields || {}).some(([field, info]) =>
          info.required && !['message', 'title'].includes(field))))
      .map(([service, description]) => {
        const mobile = service.startsWith('mobile_app_') ? service.slice('mobile_app_'.length) : '';
        const destination = mobile ? targetNames.get(mobile) || mobile.replaceAll('_', ' ')
          : description.name || service.replaceAll('_', ' ');
        return {value: 'notify.' + service, label: service === 'send_message' ? 'Send a notification message'
          : mobile ? 'Mobile app · ' + destination : destination, destination};
      });
    const sortByLabel = (left, right) => left.label.localeCompare(right.label);
    return {
      destinations: destinations.sort(sortByLabel),
      otherDestinations: otherDestinations.sort(sortByLabel),
      defaultMount: mounts.value?.default_backup_mount || '',
      notifications: notifications.sort(sortByLabel),
      targets: targets.sort(sortByLabel),
      storageIncomplete: [mounts, agents].some((result) => result.status === 'rejected'),
      notificationsIncomplete: [actions, states].some((result) => result.status === 'rejected'),
    };
  }

  async configureMarketplace() {
    let existing = null;
    try { existing = await this.core(bridgePath); }
    catch (error) { if (error.status !== 404) throw error; }
    if (existing && existing.alias !== bridgeAlias) {
      throw new Error('Another Home Assistant automation already uses the Marketplace installer ID.');
    }
    if (!existing) await this.core(bridgePath, bridge, 45_000);
    return true;
  }

  async removeMarketplace() {
    // Only delete the automation this app created; another automation may hold the same ID.
    if (await this.marketplaceBridge()) {
      await this.request('/core/api/' + bridgePath, undefined, {core: true, method: 'DELETE', timeout: 45_000});
    }
  }

  async list(reviewedIds = []) {
    const requests = {
      Supervisor: this.request('/supervisor/info'),
      Core: this.request('/core/info'),
      OS: this.request('/os/info'),
      Apps: this.request('/addons'),
      Entities: this.core('states'),
      Registry: this.ws('config/entity_registry/list'),
      Marketplace: this.marketplaceRepositories(),
      'Marketplace automation': this.marketplaceBridge(),
      ...Object.fromEntries(Object.entries(plugins).map(([key, label]) => [label, this.request(`/${key}/info`)])),
    };
    const sources = {};
    const errors = [];
    await Promise.all(Object.entries(requests).map(async ([key, promise]) => {
      try { sources[key] = await promise; }
      catch (error) {
        errors.push({source: key, message: error.message,
          blocking: ['Supervisor', 'Core', 'Entities', 'Registry'].includes(key)});
      }
    }));
    const registry = sources.Registry || [];
    const entries = new Map(registry.map((entry) => [entry.entity_id, entry]));
    const reviewed = new Set(reviewedIds);
    const currentRepositories = new Map(reviewed.size ? (sources.Marketplace || [])
      .filter((repository) => repository.installed && !repository.pending_upgrade
        && repository.installed_version === repository.available_version)
      .map((repository) => [String(repository.id), repository.installed_version]) : []);
    const currentMarketplaceEntities = [];
    const skipped = new Map((sources.Entities || []).filter((entity) =>
      entries.get(entity.entity_id)?.platform === 'hassio' && entity.attributes.skipped_version)
      .map((entity) => [entity.attributes.title, entity]));
    const items = [];
    for (const [category, source] of Object.entries({supervisor: 'Supervisor', core: 'Core', os: 'OS'})) {
      const data = sources[source];
      if (!data || !(data.update_available || data.version_pending)) continue;
      const skippedUpdate = skipped.get(entityTitles[category]);
      const reason = category === 'supervisor' && data.auto_update ? 'Managed by Supervisor'
        : skippedUpdate && skippedUpdate.attributes.skipped_version === (data.version_pending || data.version_latest)
          ? 'Skipped in Home Assistant' : '';
      items.push(this.systemItem(category, category, types[category], data, reason, skippedUpdate?.entity_id));
    }
    for (const [key, label] of Object.entries(plugins)) {
      const data = sources[label];
      if (data?.update_available) {
        items.push(this.systemItem('plugin', key, label, data,
          sources.Supervisor?.auto_update ? 'Managed by Supervisor' : ''));
      }
    }
    for (const app of sources.Apps?.addons || []) {
      if (!app.update_available) continue;
      const skippedUpdate = skipped.get(app.name);
      const reason = app.slug.endsWith('_update_center') ? 'Update this app from the Apps page'
        : app.detached || app.available === false ? 'App source unavailable'
        : skippedUpdate && skippedUpdate.attributes.skipped_version === app.version_latest ? 'Skipped in Home Assistant' : '';
      items.push(this.systemItem('app', app.slug, app.name, app, reason, skippedUpdate?.entity_id));
    }
    for (const entity of sources.Entities || []) {
      if (!entity.entity_id.startsWith('update.')) continue;
      const attrs = entity.attributes;
      const skippedUpdate = entity.state === 'off' && attrs.skipped_version && attrs.skipped_version === attrs.latest_version
        && attrs.installed_version !== attrs.latest_version;
      const entry = entries.get(entity.entity_id);
      const platform = entry?.platform;
      if (platform === 'marketplace' && entry.disabled_by) continue;
      if (reviewed.has(entity.entity_id) && platform === 'marketplace' && entity.state === 'off'
        && usable(attrs.installed_version) && attrs.installed_version === attrs.latest_version
        && attrs.installed_version === currentRepositories.get(String(entry.unique_id))) {
        currentMarketplaceEntities.push(entity.entity_id);
      }
      if (!skippedUpdate && !['on', 'unavailable'].includes(entity.state)) continue;
      if (platform === 'hassio' || (!sources.Registry && entity.entity_id.startsWith('update.home_assistant_'))) continue;
      if (entity.state === 'unavailable' && (!usable(attrs.latest_version) || attrs.installed_version === attrs.latest_version)) continue;
      const category = attrs.device_class === 'firmware' ? 'firmware'
        : ['marketplace', 'hacs'].includes(platform) ? 'marketplace' : 'integration';
      const supported = installable(attrs) && usable(attrs.latest_version) && usable(attrs.installed_version);
      const reason = entity.state === 'unavailable' ? 'Update source unavailable'
        : skippedUpdate ? 'Skipped in Home Assistant'
        : !supported ? 'Install through the device or integration'
        : platform === 'marketplace' && !sources['Marketplace automation'] ? 'Enable Marketplace automation'
        : attrs.auto_update ? 'Managed by the device or integration' : '';
      items.push({id: entity.entity_id, key: entity.entity_id, name: attrs.title || attrs.friendly_name || entity.entity_id,
        category, from: attrs.installed_version || 'Unknown', to: attrs.latest_version || 'Unknown',
        pinnable: pinnable(attrs), reason, nativeMarketplace: platform === 'marketplace',
        ...(skippedUpdate && {skippedEntity: entity.entity_id})});
    }
    if (sources.Marketplace?.length) {
      const listed = new Set(items.map((item) => item.id));
      const states = new Map((sources.Entities || []).map((entity) => [entity.entity_id, entity]));
      const marketplaceEntries = new Map(registry.filter((entry) =>
        entry.platform === 'marketplace' && entry.entity_id.startsWith('update.'))
        .map((entry) => [String(entry.unique_id), entry]));
      for (const repository of sources.Marketplace) {
        const {installed_version: from, available_version: to} = repository;
        if (!repository.installed || !repository.pending_upgrade || !usable(from) || !usable(to) || from === to) continue;
        const entry = marketplaceEntries.get(String(repository.id));
        const id = entry?.entity_id || `marketplace:${repository.id}`;
        if (listed.has(id)) continue;
        const state = states.get(id);
        const enableTarget = entry?.disabled_by === 'device' && entry.device_id ? 'device'
          : entry?.disabled_by === 'user' ? 'user' : undefined;
        const reason = enableTarget === 'device' ? 'Marketplace device disabled'
          : entry?.disabled_by ? 'Update entity disabled in Home Assistant'
          : !entry ? 'Update entity missing in Home Assistant'
          : state?.attributes.skipped_version === to ? 'Skipped in Home Assistant'
          : state?.state === 'unavailable' && usable(state.attributes.latest_version) ? 'Update source unavailable'
          : 'Waiting for the Home Assistant update entity';
        items.push({id, key: id, name: repository.name, category: 'marketplace', from, to, reason,
          ...(reason === 'Skipped in Home Assistant' && {skippedEntity: id}),
          ...(enableTarget && {enableTarget, marketplaceId: String(repository.id)})});
      }
    }
    return {items, errors, currentMarketplaceEntities, marketplaceReady: Boolean(sources['Marketplace automation']),
      timezone: sources.Supervisor?.timezone || 'UTC'};
  }

  systemItem(category, key, name, data, reason, skippedEntity) {
    return {id: `${category}:${key}`, key, name, category, from: data.version || 'Unknown',
      to: data.version_pending || data.version_latest || 'Unknown', reason,
      ...(reason === 'Skipped in Home Assistant' && {skippedEntity})};
  }

  async busy() {
    const data = await this.request('/jobs/info');
    return (data.jobs || []).some((job) => job.done === false && /update|backup|restore|restart/i.test(job.name));
  }

  async jobDone(id, onProgress) {
    let job;
    try { job = await this.request(`/jobs/${enc(id)}`); }
    catch (error) {
      if (error.status !== 404) throw error;
      return true; // The installed version or the backup manifest still has to verify.
    }
    if (!job.done) {
      onProgress?.(job.progress);
      return false;
    }
    const errors = (job.errors || []).map((error) => error.message || String(error));
    if (errors.length) throw new EndpointError(errors.join('. ').slice(0, 500));
    return true;
  }

  async systemState() {
    return this.ws('subscribe_system_state', {event: true});
  }

  async coreReady() {
    const config = await this.core('config');
    return config.state === undefined || config.state === 'RUNNING';
  }

  async coreRestartFinished(requestedAt) {
    const data = await this.request('/jobs/info');
    const job = (data.jobs || []).find((job) => job.name === 'home_assistant_core_restart'
      && Date.parse(job.created) >= requestedAt);
    if (job?.done && job.errors?.length) throw new EndpointError('Supervisor reported that the Home Assistant restart failed.');
    if (job) return Boolean(job.done);
    if (!(await this.coreReady())) return false;
    // Supervisor can remove a successful restart job before an interrupted caller sees its result.
    const logs = await this.request('/supervisor/logs?lines=800&no_colors', undefined, {raw: true, timeout: 12_000});
    return logs.split(/\r?\n/).some((line) => {
      const restart = line.match(/^(\d{4}-\d{2}-\d{2}[ T]\S+)\s+INFO\s+.*\[supervisor\.docker\.manager\] Restarting homeassistant\s*$/);
      return restart && Date.parse(restart[1].replace(' ', 'T')) >= requestedAt;
    });
  }

  async observe(item) {
    if (['marketplace', 'integration', 'firmware'].includes(item.category)) {
      const state = await this.core(`states/${enc(item.key)}`);
      const attrs = state.attributes;
      const systemRestart = (await this.systemState()).home_assistant_restart_required;
      const repairs = item.nativeMarketplace && !systemRestart ? await this.ws('repairs/list_issues') : null;
      const restart = systemRestart || Boolean(repairs?.issues.some((issue) =>
        issue.domain === 'marketplace' && issue.issue_id.startsWith('restart_required_')));
      return {version: attrs.installed_version, latest: attrs.latest_version, available: state.state === 'on',
        inProgress: inProgress(attrs), progress: attrs.update_percentage
          ?? (typeof attrs.in_progress === 'number' ? attrs.in_progress : undefined),
        ready: !['unavailable', 'unknown'].includes(state.state), restart};
    }
    const path = item.category === 'app' ? `/addons/${enc(item.key)}/info` : `/${enc(item.key)}/info`;
    const data = await this.request(path);
    let ready = true;
    if (['core', 'os'].includes(item.category) && !data.version_pending) {
      const config = await this.core('config');
      ready = config.state === undefined || config.state === 'RUNNING';
      if (item.category === 'core') ready = ready && config.version === data.version;
    }
    if (item.category === 'app' && item.wasRunning) ready = data.state === 'started';
    return {version: data.version, latest: data.version_latest, available: data.update_available,
      pending: data.version_pending, bootSlot: data.boot, slots: data.boot_slots, ready,
      running: data.state === 'started'};
  }

  backup(item, name, location) {
    const data = {name, background: true};
    if (location) data.location = location;
    if (item.category === 'app') data.addons = [item.key];
    else data.homeassistant = true;
    return this.request('/backups/new/partial', data, {timeout: 45_000});
  }

  async findBackup(slug, name, location) {
    if (!slug) {
      const data = await this.request('/backups');
      slug = data.backups?.find((entry) => entry.name === name)?.slug;
    }
    if (!slug) return null;
    try {
      const query = location ? `?location=${enc(location)}` : '';
      const found = await this.request(`/backups/${enc(slug)}/info${query}`);
      const locations = found.locations || [found.location];
      if (location && !locations.includes(location) && !(location === '.local' && locations.includes(null))) return null;
      return found;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async listBackups() {
    return (await this.request('/backups')).backups || [];
  }

  deleteBackup(slug) {
    return this.request(`/backups/${enc(slug)}`, undefined, {method: 'DELETE'});
  }

  async verifyBackup(item, backup) {
    if (item.category === 'app') {
      if (!backup.addons?.some((app) => app.slug === item.key && app.version === item.from)) {
        throw new Error('The backup does not contain the planned app version.');
      }
    } else if (!backup.homeassistant || (item.category === 'core' && backup.homeassistant !== item.from)) {
      throw new Error('The backup does not contain the expected Home Assistant data.');
    }
  }

  async install(item) {
    if (item.category === 'core') return this.request('/core/update', {version: item.to, background: true});
    if (item.category === 'os') return this.request('/os/update', {version: item.to}, {timeout: 240_000});
    if (item.category === 'supervisor') return this.request('/supervisor/update', {}, {timeout: 240_000});
    if (item.category === 'plugin') return this.request(`/${enc(item.key)}/update`, {version: item.to}, {timeout: 240_000});
    if (item.category === 'app') {
      return this.request(`/store/addons/${enc(item.key)}/update`, {background: true}, {timeout: 45_000});
    }
    if (item.nativeMarketplace) return this.installMarketplace(item);
    return this.core('services/update/install', {entity_id: item.key, ...(item.pinnable && {version: item.to})}, 240_000);
  }

  async installMarketplace(item) {
    if (!(await this.marketplaceBridge())) throw new Error('Enable the Marketplace installer in Schedule & rules.');
    const requestId = randomUUID();
    const event = await this.ws('subscribe_events', {
      event: true, params: {event_type: resultEvent}, timeout: 240_000,
      select: (event) => event.data?.request_id === requestId,
      onSubscribe: () => this.core('events/' + requestEvent,
        {request_id: requestId, target: item.key, version: item.to}),
    });
    if (![true, 'True', 'true'].includes(event.data.succeeded)) {
      throw new Error('Marketplace did not install this release. Check the installer automation trace and Marketplace notice.');
    }
  }

  restart(item) {
    return this.request(item.category === 'os' ? '/host/reboot' : '/core/restart', {},
      {timeout: item.category === 'os' ? 240_000 : 12 * 60_000});
  }

  async checkRollback(item) {
    if (!usable(item.from) || item.from === 'Unknown') throw new Error('There is no previous version recorded.');
    if (['core', 'app'].includes(item.category) && item.backupSlug) {
      const backup = await this.findBackup(item.backupSlug, item.backupName, item.backupLocation);
      if (!backup) throw new Error('The pre-update backup is no longer available.');
      return this.verifyBackup(item, backup);
    }
    if (item.category === 'os' && ['A', 'B'].includes(item.bootSlot)) {
      const current = await this.observe(item);
      if (current.slots?.[item.bootSlot]?.version === item.from && current.bootSlot !== item.bootSlot) return;
      throw new Error('The previous OS version is no longer in the inactive boot slot.');
    }
    if (['marketplace', 'integration', 'firmware'].includes(item.category) && item.pinnable) {
      const state = await this.core(`states/${enc(item.key)}`);
      if (pinnable(state.attributes)) return;
      throw new Error('The update entity no longer supports installing a specific version.');
    }
    if (item.category === 'plugin') {
      if (!(await this.request('/supervisor/info')).auto_update) return;
      throw new Error('Supervisor currently manages this plugin’s version.');
    }
    throw new Error('No automatic rollback path is available for this update.');
  }

  revert(item) {
    if (item.category === 'os') {
      return this.request('/os/boot-slot', {boot_slot: item.bootSlot}, {timeout: 120_000});
    }
    if (['marketplace', 'integration', 'firmware'].includes(item.category)) {
      if (item.nativeMarketplace) return this.installMarketplace(item);
      return this.core('services/update/install', {entity_id: item.key, version: item.to}, 240_000);
    }
    if (item.category === 'plugin') return this.install(item);
    const data = {background: true};
    if (item.backupLocation) data.location = item.backupLocation;
    if (item.category === 'app') data.addons = [item.key];
    else data.homeassistant = true;
    return this.request(`/backups/${enc(item.backupSlug)}/restore/partial`, data, {timeout: 45_000});
  }

  async notify(alert, settings) {
    if (!settings.notifyAction && !alert.coreDelivered) {
      await this.core('services/persistent_notification/create', {
        title: 'Update Center', message: alert.message, notification_id: `update_center_${alert.id}`,
      });
      alert.coreDelivered = true;
    }
    if (settings.notifyAction) {
      const [domain, service] = settings.notifyAction.split('.');
      await this.core(`services/${domain}/${service}`, {
        title: 'Update Center', message: alert.message,
        ...(service === 'send_message' ? {entity_id: settings.notifyTarget}
          : settings.notifyTarget ? {target: settings.notifyTarget} : {}),
      });
    }
  }
}
