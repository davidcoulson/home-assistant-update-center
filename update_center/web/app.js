'use strict';

const $ = (selector) => document.querySelector(selector);
const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const labels = {
  queued: ['Queued', ''],
  done: ['Verified', 'green'],
  failed: ['Failed', 'red'],
  skipped: ['Skipped', ''],
  deferred: ['Deferred', 'amber'],
  'backup-submitted': ['Backing up', 'violet'],
  'install-ready': ['Preparing', 'violet'],
  'install-submitted': ['Installing and verifying', 'violet'],
  'reboot-ready': ['Restart pending', 'violet'],
  'reboot-submitted': ['Waiting for Home Assistant', 'violet'],
};
let view;
let page = 'queue';
let dirty = false;
let ordering;
let pending = false;
let noticeTimer;
let viewRevision = 0;
let settingsOptions;
let settingsOptionsRequest;
let notificationTargetDraft = '';
let attentionOpen = false;
let reviewedUpdate = null;
const selectedUpdates = new Set();
const enablingUpdates = new Set();
const genericNotification = 'notify.send_message';
const backupLocation = $('[name="backupLocation"]');
const backupEnabled = $('[name="backup"]');
const notificationAction = $('[name="notifyAction"]');
const notificationTarget = $('[name="notifyTarget"]');

function node(tag, text, css) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (css) element.className = css;
  return element;
}

function button(text, handler, css = 'quiet') {
  const element = node('button', text, css);
  element.type = 'button';
  element.addEventListener('click', handler);
  return element;
}

function badge(text, color = '') {
  return node('span', text, 'badge ' + color);
}

function showNotice(message, error = false) {
  clearTimeout(noticeTimer);
  const notice = $('#notice');
  notice.className = 'notice' + (error ? ' error' : '');
  notice.textContent = message;
  notice.hidden = !message;
  if (!error && message) noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
}

function connected(ok) {
  $('#connection').textContent = ok ? 'Connected' : view?.run?.items.some((item) => item.stage?.startsWith('reboot-'))
    ? 'Waiting for Home Assistant' : 'Connection unavailable';
  $('#connection-dot').className = 'dot ' + (ok ? 'green' : 'amber');
}

async function load() {
  if (pending) return;
  const revision = viewRevision;
  try {
    const response = await fetch('./api/view', {cache: 'no-store'});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to reach Update Center.');
    if (pending || revision !== viewRevision) return;
    const first = !view;
    const changed = JSON.stringify(result) !== JSON.stringify(view);
    view = result;
    if (first && page === 'schedule') populateSettings();
    if (changed) render();
    connected(true);
    if (first) requestScanOnOpen();
  } catch (error) {
    connected(false);
    if (!view) showNotice(error.message, true);
  }
}

function post(name, body) {
  return fetch('./api/' + name, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Update-Center': '1'},
    body: JSON.stringify(body),
  });
}

async function requestScanOnOpen() {
  try {
    const response = await post('scan-on-open', {});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to start an automatic update check.');
    await load();
  } catch (error) {
    showNotice(error.message, true);
  }
}

async function action(name, body = {}, success) {
  if (pending) return;
  pending = true;
  viewRevision++;
  if (name === 'enable-marketplace-updates') for (const {id} of body.selection) enablingUpdates.add(id);
  showNotice(name === 'scan' || name === 'start' ? 'Checking update sources…'
    : name === 'enable-marketplace-updates' ? 'Enabling selected Marketplace updates…' : '');
  if (view) render();
  try {
    const response = await post(name, body);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The action did not complete.');
    view = result.view;
    if (name === 'settings') {
      dirty = false;
      populateSettings();
    }
    showNotice(typeof success === 'function' ? success(result.result) : success);
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    enablingUpdates.clear();
    pending = false;
    if (view) render();
  }
}

function confirm(title, description, label, callback) {
  const dialog = $('#confirmation');
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = description;
  $('#confirm-action').textContent = label;
  dialog.returnValue = '';
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'confirm') callback();
  }, {once: true});
  dialog.showModal();
}

function formatTime(value) {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: view.settings.timezone || view.timezone || 'UTC',
  }).format(new Date(value));
}

function metric(value, text, onClick) {
  const card = onClick ? button('', onClick, 'metric') : node('div', undefined, 'metric');
  card.append(node('strong', value), node('span', text));
  return card;
}

function versionCell(from, to) {
  const cell = node('td', undefined, 'versions');
  cell.append(node('span', from), node('span', '→', 'arrow'), node('strong', to));
  return cell;
}

function updateCell(item) {
  const cell = node('td');
  const title = node('div', item.name, 'row-name');
  title.title = item.id;
  cell.append(title, node('div', view.categories[item.category], 'row-subtitle'));
  return cell;
}

function confirmMarketplaceEnable(items) {
  const selection = items.map(({id, to, enableTarget}) => ({id, to, enableTarget}));
  const names = items.map(({name, enableTarget}) =>
    name + (enableTarget === 'device' ? ' (Marketplace device)' : ' (update entity)')).join(', ');
  confirm('Enable ' + (items.length === 1 ? 'this Marketplace update?' : 'these Marketplace updates?'),
    'Enable ' + names + ' in Home Assistant. Installation waits for an update run.',
    'Confirm enable', () => action('enable-marketplace-updates', {selection, confirmed: true}, (results) => {
      for (const result of results) if (result.status !== 'failed') selectedUpdates.delete(result.id);
    }));
}

function marketplaceReview(item) {
  return enablingUpdates.has(item.id) ? {status: 'enabling'} : item.marketplaceReview;
}

function enableInProgress(item) {
  return ['enabling', 'loading', 'waiting'].includes(marketplaceReview(item)?.status);
}

function updateStatus(item) {
  const review = marketplaceReview(item);
  const status = item.status === 'working' ? item.stage : item.status;
  if (status === 'reboot-submitted') {
    return [item.category === 'os' ? 'Restarting host' : 'Restarting Home Assistant', 'violet'];
  }
  if (typeof item.progress === 'number' && ['backup-submitted', 'install-submitted'].includes(status)) {
    return [labels[status][0] + ' · ' + item.progress + '%', 'violet'];
  }
  return labels[status] || ({
    enabling: ['Enabling…', 'violet'],
    loading: ['Checking for update…', 'violet'],
    waiting: [review?.restartRequired ? 'Restart needed' : 'Still checking…', 'amber'],
    ready: ['Ready for next run', 'green'],
    cleared: ['Up to date', 'green'],
    failed: ['Enable failed', 'red'],
  }[review?.status]) || (item.reason ? [item.reason, 'amber'] : ['Ready', 'green']);
}

function reviewButton(item) {
  const opened = reviewedUpdate === item.id;
  const review = button(opened ? 'Close' : 'Review', () => {
    reviewedUpdate = opened ? null : item.id;
    renderQueue();
    const controls = [...document.querySelectorAll('[data-review-id]')];
    controls.find((control) => control.dataset.reviewId === item.id && control.getClientRects().length)?.focus();
  });
  review.dataset.reviewId = item.id;
  review.setAttribute('aria-expanded', String(opened));
  review.setAttribute('aria-label', (opened ? 'Close review for ' : 'Review ') + item.name);
  return review;
}

function reviewDetails(item) {
  const detail = node('div', undefined, 'review-detail');
  const description = node('p', item.detail || item.reason);
  const actions = node('div', undefined, 'actions');
  detail.append(node('h3', item.name), description, actions);
  const review = marketplaceReview(item);
  if (enableInProgress(item)) {
    description.textContent = review.status === 'enabling' ? 'Sending the enable request to Home Assistant.'
      : review.restartRequired ? 'Home Assistant needs a restart to load this update entity. Update Center will check again automatically.'
      : review.status === 'waiting' ? 'Home Assistant is taking longer than usual. Update Center will keep checking automatically.'
      : 'Home Assistant can take about 30 seconds to reload the update entity. Update Center will check again automatically.';
  } else if (review?.status === 'ready') {
    description.textContent = 'Home Assistant is offering this update. It’s ready for the next run.';
  } else if (review?.status === 'cleared') {
    description.textContent = 'Home Assistant confirmed the installed version is current.';
  } else if (item.enableTarget) {
    const device = item.enableTarget === 'device';
    description.textContent = device
      ? 'Home Assistant disabled this Marketplace device. Enable it so its update entity can load.'
      : 'The Marketplace update entity is disabled. Enable it to make this release eligible for the queue.';
    if (review?.error) description.textContent = review.error;
    const enable = button(device ? 'Enable Marketplace device' : 'Enable update entity',
      () => confirmMarketplaceEnable([item]), 'primary');
    enable.disabled = pending || view.scanRequested || Boolean(view.run);
    actions.append(enable);
    if (view.run) detail.append(node('p', 'Finish the current run to change which updates are eligible.'));
  } else if (item.status === 'failed') {
    const failure = view.history.find((entry) => entry.item.id === item.id && entry.outcome === 'failed');
    const backup = failure?.step === 'backup-submitted';
    const retry = button(backup ? 'Retry backup' : 'Retry update', () => confirm(
      backup ? 'Retry the backup?' : 'Retry this update?',
      backup ? 'The queue resumes. Installation proceeds after the new backup is verified.'
        : 'The queue resumes and tries this update again.',
      'Retry and resume', () => action('retry', {id: item.id}, 'Update run resumed.')), 'primary');
    retry.disabled = pending || view.run?.phase !== 'paused';
    actions.append(retry, button('Report issue', () => showPage('support')));
  } else if (item.reason === 'Held after rollback') {
    description.textContent = 'Update Center held this release after a revert. Release it to allow a future update run to install it.';
    actions.append(button('Release hold', () => confirm('Release this update?',
      'The next update run can install ' + item.name + ' ' + item.to + '.',
      'Release hold', () => action('release', {id: item.id}, 'Update hold released.')), 'primary'));
  } else if (item.skippedEntity) {
    description.textContent = 'Home Assistant skipped this release. Clear the skip to let Update Center offer it again.';
    const clear = button('Clear skip', () => confirm('Offer this release again?',
      'Clear the Home Assistant skip for ' + item.name + ' ' + item.to + '.',
      'Clear skip', () => action('clear-skipped-update', {id: item.id, to: item.to, confirmed: true},
        'The skipped release was offered again.')), 'primary');
    clear.disabled = Boolean(view.run);
    actions.append(clear);
  } else if (item.reason === 'Enable Marketplace automation') {
    description.textContent = 'Update Center needs its installer automation in Home Assistant to run this Marketplace update.';
    const enable = button('Enable Marketplace updates', configureMarketplace, 'primary');
    enable.disabled = Boolean(view.run);
    actions.append(enable);
  } else if (['Excluded by you', 'Category paused'].includes(item.reason)) {
    actions.append(button('Edit update rules', () => showPage('schedule'), 'secondary'));
  } else if (['Update source unavailable', 'App source unavailable', 'Update entity missing in Home Assistant',
    'Waiting for the Home Assistant update entity'].includes(item.reason)) {
    actions.append(button('Retry check', () => action('scan', {}, 'Update sources checked.'), 'secondary'));
  }
  for (const control of actions.querySelectorAll('button')) control.disabled ||= pending;
  return detail;
}

function buildRow(item, position, active) {
  const row = node('tr');
  row.classList.toggle('working', item.status === 'working');
  const statusCell = node('td');
  statusCell.append(badge(...updateStatus(item)));
  if (item.detail) statusCell.append(node('p', item.detail, 'row-note'));
  const controls = node('td');
  if (active && ['queued', 'failed'].includes(item.status)) {
    const skip = button('Skip', () => action('skip', {id: item.id}, 'Update skipped for this run.'));
    skip.disabled = pending;
    controls.append(skip);
    if (item.status === 'failed') {
      controls.append(document.createTextNode(' '), reviewButton(item));
    }
  } else if (!active && (item.reason || marketplaceReview(item))) {
    controls.append(reviewButton(item));
  }
  row.append(node('td', position ? String(position).padStart(2, '0') : '—', 'order'),
    updateCell(item), versionCell(item.from, item.to), statusCell, controls);
  return row;
}

function attentionItems() {
  const failed = new Map((view.run?.items || []).filter((item) => item.status === 'failed').map((item) => [item.id, item]));
  return [...failed.values(), ...view.items.filter((item) =>
    (item.reason || marketplaceReview(item)) && !failed.has(item.id))];
}

function renderAttention(items) {
  const rows = $('#attention-rows');
  const enableable = items.filter((item) => item.enableTarget && !enableInProgress(item) && !item.reviewOnly);
  const valid = new Set(enableable.map((item) => item.id));
  for (const id of selectedUpdates) if (!valid.has(id)) selectedUpdates.delete(id);
  rows.replaceChildren(...items.flatMap((item) => {
    const row = node('div', undefined, 'attention-item');
    const choice = node('span');
    if (valid.has(item.id)) {
      const input = node('input');
      input.type = 'checkbox';
      input.checked = selectedUpdates.has(item.id);
      input.disabled = pending || view.scanRequested || Boolean(view.run);
      input.setAttribute('aria-label', 'Select ' + item.name);
      input.addEventListener('change', () => {
        if (input.checked) selectedUpdates.add(item.id);
        else selectedUpdates.delete(item.id);
        renderSelection();
      });
      choice.append(input);
    }
    const description = node('div');
    description.append(node('div', item.name, 'row-name'), node('div', view.categories[item.category], 'row-subtitle'));
    const versions = node('span', item.from + ' → ' + item.to, 'versions');
    const status = badge(...updateStatus(item));
    row.append(choice, description, versions, status, reviewButton(item));
    return reviewedUpdate === item.id ? [row, reviewDetails(item)] : [row];
  }));
  const empty = $('#attention-empty');
  empty.hidden = items.length > 0;
  empty.textContent = view.errors.length ? 'See the update source issues below.' : 'No updates need attention.';
  $('#attention-summary').textContent = items.some(enableInProgress)
    ? 'Update Center is checking enabled updates. Results will appear here automatically.'
    : enableable.length && !view.run
    ? 'Review an update or select several Marketplace updates to enable.'
    : 'Review a held update or a failed step.';
  $('#attention-batch').hidden = !enableable.length;
  renderSelection();
}

function renderSelection() {
  const review = $('#review-selected');
  review.disabled = !selectedUpdates.size || pending || view.scanRequested || Boolean(view.run);
  review.textContent = selectedUpdates.size ? 'Review selected (' + selectedUpdates.size + ')' : 'Review selected';
}

function showAttention(show) {
  attentionOpen = show;
  reviewedUpdate = null;
  renderQueue();
  $(show ? '#back-to-plan' : '#attention-metric').focus();
}

function renderRunOverview(run) {
  const overview = $('#run-overview');
  overview.hidden = !run;
  if (!run) return;
  const queued = run.items.filter((item) => item.status === 'queued');
  const current = run.items.find((item) => item.status === 'working')
    || (run.phase === 'running' ? queued[0] : run.items.find((item) => item.status === 'failed'));
  const next = run.phase === 'canceling' ? null : queued.find((item) => item !== current);
  const status = current?.status === 'queued' ? ['Preparing update', 'violet'] : current && updateStatus(current);
  const key = JSON.stringify([run.id, run.phase, current?.id, status, next?.id]);
  if (overview.dataset.progress === key) return;
  overview.dataset.progress = key;
  const now = node('div');
  now.append(node('h2', current?.status === 'failed' ? 'Needs attention' : 'Now updating'),
    node('strong', current?.name || (run.phase === 'paused' ? 'Run paused' : 'Finishing run')));
  if (current) {
    now.append(node('p', current.from + ' → ' + current.to), badge(...status));
  }
  const following = node('div');
  following.append(node('h2', 'Up next'), node('strong', next?.name || 'No updates queued'));
  if (next) {
    const note = run.phase === 'paused' ? ' · waiting to resume' : '';
    following.append(node('p', next.from + ' → ' + next.to + note));
  }
  overview.replaceChildren(now, following);
}

function renderQueue() {
  const {settings, run, items, errors, scanned, scanRequested} = view;
  const ready = items.filter((item) => !item.reason && !item.reviewOnly && !enableInProgress(item)).length;
  const liveRemaining = run?.items.filter((item) => ['queued', 'working'].includes(item.status)).length;
  const issues = attentionItems();
  renderRunOverview(run);
  $('#schedule-dot').className = 'dot ' + (settings.enabled ? 'green' : '');
  $('#schedule-state').textContent = settings.enabled ? 'Schedule enabled' : 'Schedule off';
  $('#schedule-summary').textContent = settings.enabled
    ? settings.days.map((day) => dayNames[day]).join(', ') + ' at ' + settings.time + ' · ' + (settings.timezone || view.timezone || 'UTC')
    : 'Start a run now or set an automatic maintenance schedule.';
  const needsAttention = issues.filter((item) => !item.reviewOnly && (item.reason || item.status === 'failed')
    && !enableInProgress(item)).length;
  const attention = metric(needsAttention + errors.length, 'Needs attention', () => showAttention(!attentionOpen));
  attention.id = 'attention-metric';
  attention.setAttribute('aria-controls', 'attention-view');
  attention.setAttribute('aria-expanded', String(attentionOpen));
  $('#metrics').replaceChildren(
    metric(liveRemaining ?? ready, run ? 'Remaining in this run' : 'Ready for next run'),
    attention,
    metric(settings.backup ? 'On' : 'Off', 'Pre-update backups'),
  );
  $('#start').disabled = pending || scanRequested || Boolean(run) || !ready || errors.some((error) => error.blocking);
  $('#scan').disabled = pending || scanRequested || Boolean(run);
  $('#scan').textContent = scanRequested && !run ? 'Checking for updates…' : 'Check for updates';
  $('#queue-heading').textContent = run
    ? run.operation === 'rollback' ? 'Revert in progress' : 'Current run'
    : 'Planned order';
  $('#queue-description').textContent = run
    ? (run.phase === 'paused' ? 'Paused. Resolve or skip failures to continue.' : run.phase === 'canceling'
      ? 'Canceling after the current operation.' : 'Each update is verified before the next begins.')
    : 'Installable updates are queued in priority order.';
  let position = 0;
  const displayed = run?.items || items;
  $('#queue-rows').replaceChildren(...displayed.flatMap((item) => {
    const row = buildRow(item, item.reason || item.reviewOnly || enableInProgress(item) ? null : ++position, Boolean(run));
    if (reviewedUpdate !== item.id || (!item.reason && !marketplaceReview(item) && item.status !== 'failed')) return [row];
    const expanded = node('tr');
    const cell = node('td', undefined, 'review-cell');
    cell.colSpan = 5;
    cell.append(reviewDetails(item));
    expanded.append(cell);
    return [row, expanded];
  }));
  $('#planned-order').hidden = attentionOpen;
  $('#attention-view').hidden = !attentionOpen;
  if (attentionOpen) renderAttention(issues);
  $('#queue-empty').hidden = displayed.length > 0;
  $('#queue-empty').textContent = scanRequested ? 'Checking update sources…' : scanned ? 'No updates found.' : 'Waiting for update sources.';
  $('#scan-time').textContent = scanRequested ? (run ? 'Update check queued for after this run.' : 'Checking update sources…')
    : scanned ? 'Last checked ' + formatTime(scanned) : 'Waiting for first scan';
  const announcement = items.filter((item) => marketplaceReview(item))
    .map((item) => item.name + ' · ' + updateStatus(item)[0]).join(' • ');
  if ($('#review-progress').textContent !== announcement) $('#review-progress').textContent = announcement;
  const controls = $('#run-actions');
  controls.replaceChildren();
  if (run && run.phase !== 'canceling') {
    if (run.phase === 'running') controls.append(button('Pause', () => action('pause')));
    if (run.phase === 'paused') controls.append(button('Resume', () => action('resume')));
    controls.append(button('Cancel run', () => confirm('Cancel this run?', 'The current operation will finish. Queued items can be picked up on the next run.', 'Cancel run', () => action('cancel'))));
    for (const control of controls.children) control.disabled = pending;
  }
  const errorsPanel = $('#source-errors');
  errorsPanel.hidden = errors.length === 0;
  const retryCheck = button('Retry check', () => action('scan', {}, 'Update sources checked.'), 'secondary');
  retryCheck.disabled = pending || scanRequested || Boolean(run);
  errorsPanel.replaceChildren(node('h2', 'Update source messages'), ...errors.map((error) => {
    const line = node('p');
    line.append(node('strong', error.source + ' · '), document.createTextNode(error.message));
    return line;
  }), retryCheck);
}

function renderPriority(included) {
  $('#priorities').replaceChildren(...ordering.map((category, index) => {
    const row = node('div', undefined, 'priority-row');
    const label = node('label');
    const toggle = node('input');
    toggle.type = 'checkbox';
    toggle.name = 'category';
    toggle.value = category;
    toggle.checked = included.has(category);
    label.append(toggle, node('span', view.categories[category]));
    row.append(label);
    for (const [direction, shift] of [['Move up', -1], ['Move down', 1]]) {
      const change = button(direction, () => {
        const checked = new Set([...document.querySelectorAll('input[name="category"]:checked')].map((input) => input.value));
        const neighbor = index + shift;
        [ordering[index], ordering[neighbor]] = [ordering[neighbor], ordering[index]];
        dirty = true;
        renderPriority(checked);
        renderSettingsButtons();
        $('#priorities').children[neighbor].querySelector('label input').focus();
      });
      change.disabled = index + shift < 0 || index + shift >= ordering.length;
      change.setAttribute('aria-label', direction + ' ' + view.categories[category]);
      row.append(change);
    }
    return row;
  }));
}

function selectOptions(select, options, selected) {
  if (selected && !options.some((option) => option.value === selected)) {
    options = [...options, {value: selected, label: 'Saved · ' + selected + ' (not currently listed)'}];
  }
  select.replaceChildren(...options.map(({label, value, disabled}) => {
    const option = new Option(label, value);
    option.disabled = Boolean(disabled);
    return option;
  }));
  select.value = selected;
}

function renderBackupLocation() {
  backupLocation.disabled = !backupEnabled.checked;
  $('#backup-location-note').textContent = !backupEnabled.checked ? 'Turn on pre-update backups to choose a destination.'
    : !settingsOptions ? 'Loading backup destinations from Home Assistant…'
    : settingsOptions.storageIncomplete ? 'Some backup destinations could not be loaded.'
    : 'Storage configured for Supervisor backups appears here when available.';
}

function renderNotificationTarget() {
  const action = notificationAction.value;
  const needsTarget = action === genericNotification;
  notificationTarget.disabled = !needsTarget;
  notificationTarget.required = needsTarget;
  if (needsTarget) {
    selectOptions(notificationTarget, [
      {value: '', label: 'Select a notification target', disabled: true}, ...(settingsOptions?.targets || []),
    ], notificationTargetDraft);
    $('#notify-target-note').textContent = 'Select one notification entity.';
  } else {
    const selected = settingsOptions?.notifications.find(({value}) => value === action);
    const legacyTarget = action && action === view.settings.notifyAction && view.settings.notifyTarget;
    const destination = legacyTarget || (action ? selected?.destination || action : 'Home Assistant');
    notificationTarget.replaceChildren(new Option(destination, ''));
    $('#notify-target-note').textContent = 'This action already has a destination.';
  }
}

function renderBackupAlertOptions(destination, action) {
  const defaultMount = settingsOptions?.defaultMount;
  selectOptions(backupLocation, [
    {value: '', label: defaultMount ? 'Default Supervisor location · ' + defaultMount : 'Default Supervisor location'},
    {value: '.local', label: 'On this system'},
    ...(settingsOptions?.destinations || []).map((option) => option.disabled
      ? {...option, label: option.label + ' · offline'} : option),
  ], destination);
  if (settingsOptions?.otherDestinations.length) {
    const unavailable = document.createElement('optgroup');
    unavailable.label = 'Unavailable for pre-update backups';
    unavailable.disabled = true;
    for (const {label} of settingsOptions.otherDestinations) unavailable.append(new Option(label));
    backupLocation.append(unavailable);
  }
  selectOptions(notificationAction, [
    {value: '', label: 'Home Assistant notification bell'}, ...(settingsOptions?.notifications || []),
  ], action);
  const note = $('#notify-options-note');
  note.textContent = !settingsOptions ? 'Loading notification options from Home Assistant…'
    : settingsOptions.notificationsIncomplete ? 'Some notification options could not be loaded.' : '';
  note.hidden = !note.textContent;
  renderBackupLocation();
  renderNotificationTarget();
}

async function loadSettingsOptions() {
  if (settingsOptionsRequest) return;
  settingsOptionsRequest = fetch('./api/settings-options', {cache: 'no-store'});
  try {
    const response = await settingsOptionsRequest;
    if (!response.ok) throw new Error('Settings options unavailable');
    settingsOptions = await response.json();
  } catch {
    settingsOptions = {destinations: [], otherDestinations: [], notifications: [], targets: [],
      ...settingsOptions, storageIncomplete: true, notificationsIncomplete: true};
  } finally {
    settingsOptionsRequest = null;
  }
  if (view && page === 'schedule') {
    renderBackupAlertOptions(backupLocation.value, notificationAction.value);
    renderSettingsButtons();
  }
}

function populateSettings() {
  if (!view || dirty) return;
  const form = $('#settings');
  const settings = view.settings;
  for (const key of ['time', 'timezone']) {
    form.elements.namedItem(key).value = settings[key];
  }
  for (const key of ['enabled', 'backup', 'restartAfterEach']) form.elements.namedItem(key).checked = settings[key];
  form.elements.namedItem('excluded').value = settings.excluded.join('\n');
  $('#days').replaceChildren(...dayNames.map((name, day) => {
    const label = node('label');
    const input = node('input');
    input.type = 'checkbox';
    input.name = 'day';
    input.value = day;
    input.checked = settings.days.includes(day);
    label.append(input, document.createTextNode(name));
    return label;
  }));
  ordering = [...settings.priority];
  renderPriority(new Set(settings.included));
  notificationTargetDraft = settings.notifyAction === genericNotification ? settings.notifyTarget : '';
  renderBackupAlertOptions(settings.backupLocation, settings.notifyAction);
}

function recoveryText(item) {
  if (item.category === 'core' && item.backupSlug) {
    return 'This restores the Core backup, including Home Assistant configuration and history in that backup. Changes made afterward can be lost. Home Assistant will restart.';
  }
  if (item.category === 'app' && item.backupSlug) {
    return 'This restores the previous app version and its data from the backup. Newer changes to that app can be lost.';
  }
  if (item.category === 'os' && item.bootSlot) {
    return 'This boots the previous OS slot if it still contains the recorded version. The host will reboot.';
  }
  if (item.category === 'marketplace' && item.pinnable) {
    return 'This reinstalls the previous release if it is still available. Home Assistant may restart.';
  }
  if (item.category === 'plugin' || (['integration', 'firmware'].includes(item.category) && item.pinnable)) {
    return 'This requests the previous version. Recovery depends on that version still being available and the target accepting it.';
  }
  return '';
}

function renderHistory() {
  $('#history-empty').hidden = view.history.length !== 0;
  const currentVersions = new Map();
  for (const entry of view.history) {
    if (entry.outcome === 'done' && !currentVersions.has(entry.item.id)) {
      currentVersions.set(entry.item.id, entry.item.to);
    }
  }
  $('#history-rows').replaceChildren(...view.history.map((entry) => {
    const row = node('tr');
    const item = entry.item;
    const update = updateCell(item);
    if (item.backupSlug) update.append(node('p', 'Backup ' + item.backupSlug, 'row-note'));
    const result = node('td');
    result.append(entry.operation === 'rollback' && entry.outcome === 'done'
      ? badge('Reverted', 'green') : badge(...(labels[entry.outcome] || [entry.outcome])));
    if (item.detail) result.append(node('p', item.detail, 'row-note'));
    const recovery = node('td');
    const explanation = recoveryText(item);
    const lastKnown = currentVersions.get(item.id);
    if (entry.operation === 'install' && ['done', 'failed'].includes(entry.outcome) && explanation
      && (entry.outcome === 'failed' || !lastKnown || lastKnown === item.to)) {
      const revert = button('Revert', () => confirm('Revert ' + item.name + '?', explanation, 'Revert update',
        () => action('rollback', {id: entry.id, confirmed: true}, 'Revert queued.')));
      revert.disabled = pending || Boolean(view.run && view.run.phase !== 'paused');
      recovery.append(revert);
    } else {
      recovery.textContent = '—';
    }
    row.append(node('td', formatTime(entry.date)), update, versionCell(item.from, item.to), result, recovery);
    return row;
  }));
  $('#alerts').replaceChildren(...(view.alerts.length ? view.alerts.map((alert) =>
    node('p', formatTime(alert.date) + ' · ' + alert.message + (alert.delivered ? ''
      : ' · Delivery pending' + (alert.deliveryError ? ' · ' + alert.deliveryError : ''))))
    : [node('p', 'No alerts.')]));
}

function renderSupport() {
  const offer = $('#share-diagnostics');
  const include = $('#include-diagnostics');
  if (!pending) offer.checked = view.settings.shareDiagnostics === true;
  offer.disabled = pending;
  const diagnostics = view.support.diagnostics;
  $('#include-diagnostics-row').hidden = !diagnostics;
  if (!diagnostics) include.checked = false;
  const title = $('#report-title').value.trim();
  const details = $('#report-details').value.trim();
  const sections = ['## What happened?', details, '', 'Update Center ' + view.support.version];
  if (include.checked && diagnostics) {
    sections.push('', '## Opt-in diagnostic excerpt', '```json', JSON.stringify(diagnostics, null, 2), '```');
  }
  const body = sections.join('\n');
  $('#report-preview').value = body;
  $('#copy-report').disabled = !details || pending;
  const link = $('#open-report');
  const target = new URL(view.support.issueUrl);
  target.searchParams.set('title', title);
  target.searchParams.set('body', body);
  const long = target.href.length > 7000;
  if (title && details && !pending) {
    link.href = long ? view.support.issueUrl : target.href;
    link.removeAttribute('aria-disabled');
  } else {
    link.removeAttribute('href');
    link.setAttribute('aria-disabled', 'true');
  }
  link.textContent = long ? 'Open blank GitHub issue' : 'Open GitHub draft';
  $('#report-handoff').textContent = long
    ? 'This draft is too long to prefill. Copy the reviewed report and paste it into GitHub.'
    : 'Opening a draft shares this preview with GitHub. GitHub creates the issue when you submit it there.';
}

function renderSettingsButtons() {
  const missingTarget = notificationAction.value === genericNotification && !notificationTarget.value;
  $('#settings').querySelector('button[type="submit"]').disabled = pending || !dirty || missingTarget;
  $('#test-alert').disabled = pending || dirty;
}

function render() {
  $('#demo').hidden = !view.demo;
  if (page === 'queue') renderQueue();
  if (page === 'history') renderHistory();
  if (page === 'support') renderSupport();
  renderSettingsButtons();
  $('#configure-marketplace').disabled = pending || view.marketplaceReady || Boolean(view.run);
  $('#remove-marketplace').disabled = pending || !view.marketplaceReady || Boolean(view.run);
  $('#marketplace-status').textContent = view.marketplaceReady
    ? 'Enabled. Marketplace installs and reverts use the Update Center installer automation.'
    : 'Accept the Marketplace notice in Home Assistant, then enable the installer automation here.';
}

function showPage(next) {
  page = next;
  for (const tab of document.querySelectorAll('[data-page]')) {
    const selected = tab.dataset.page === next;
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
    $('#' + tab.dataset.page + '-page').hidden = !selected;
  }
  $('#section-title').textContent = {queue: 'Maintenance', schedule: 'Configuration', history: 'Activity', support: 'Support'}[page];
  if (page === 'schedule') {
    populateSettings();
    loadSettingsOptions();
  }
  if (view) render();
}

for (const tab of document.querySelectorAll('[data-page]')) {
  tab.addEventListener('click', () => showPage(tab.dataset.page));
}

for (const selector of ['#report-title', '#report-details', '#include-diagnostics']) {
  $(selector).addEventListener('input', () => { if (view) renderSupport(); });
}
$('#share-diagnostics').addEventListener('change', (event) => action('diagnostic-sharing', {
  enabled: event.currentTarget.checked,
}, 'Diagnostic preference saved.'));
$('#copy-report').addEventListener('click', async () => {
  const preview = $('#report-preview');
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(preview.value);
    else {
      preview.select();
      if (!document.execCommand('copy')) throw new Error('Clipboard access unavailable.');
    }
    showNotice('Report copied.');
  } catch {
    preview.select();
    showNotice('Use your browser’s Copy command to copy the selected report.');
  }
});

$('#scan').addEventListener('click', () => action('scan', {}, 'Update sources checked.'));
$('#start').addEventListener('click', () => {
  if (!view) return;
  const count = view.items.filter((item) => !item.reason && !item.reviewOnly && !enableInProgress(item)).length;
  const restart = view.settings.restartAfterEach
    ? 'Home Assistant will restart after each update. Core and OS updates use their own restart.'
    : 'Home Assistant will restart when an update requires it.';
  confirm('Start an update run?', count + ' updates are ready. The queue will be refreshed and installed in priority order. ' + restart,
    'Start updates', () => action('start', {}, (queued) => queued ? queued + ' updates queued.' : 'No eligible updates remain.'));
});
$('#test-alert').addEventListener('click', () => action('test-alert', {}, 'Test notification queued.'));
function configureMarketplace() {
  confirm('Enable Marketplace updates?', 'This adds the Update Center Marketplace installer automation in Home Assistant. Marketplace requires an administrator to accept its notice before the automation can install updates.',
    'Add installer', () => action('configure-marketplace', {}, 'Marketplace installer configured.'));
}
$('#configure-marketplace').addEventListener('click', configureMarketplace);
$('#remove-marketplace').addEventListener('click', () => confirm('Remove the Marketplace installer?',
  'This deletes the Update Center Marketplace installer automation from Home Assistant. Marketplace updates cannot be installed until you enable them again.',
  'Remove installer', () => action('remove-marketplace', {}, 'Marketplace installer removed.')));
$('#back-to-plan').addEventListener('click', () => showAttention(false));
$('#review-selected').addEventListener('click', () => {
  const selection = attentionItems().filter((item) =>
    item.enableTarget && !enableInProgress(item) && !item.reviewOnly && selectedUpdates.has(item.id));
  if (selection.length) confirmMarketplaceEnable(selection);
});
$('#settings').addEventListener('input', (event) => {
  if (!view) return;
  dirty = true;
  if (event.target === backupEnabled) renderBackupLocation();
  if (event.target === notificationAction) renderNotificationTarget();
  if (event.target === notificationTarget) notificationTargetDraft = notificationTarget.value;
  renderSettingsButtons();
});
$('#settings').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!view || !event.currentTarget.reportValidity()) return;
  const form = new FormData(event.currentTarget);
  const notifyAction = notificationAction.value;
  const notifyTarget = notifyAction === genericNotification ? notificationTarget.value
    : notifyAction && notifyAction === view.settings.notifyAction ? view.settings.notifyTarget : '';
  action('settings', {settings: {
    enabled: form.has('enabled'), backup: form.has('backup'), restartAfterEach: form.has('restartAfterEach'),
    days: form.getAll('day').map(Number), time: form.get('time'), timezone: form.get('timezone').trim(),
    notifyAction, notifyTarget, backupLocation: backupLocation.value, priority: ordering,
    shareDiagnostics: view.settings.shareDiagnostics,
    included: form.getAll('category'), excluded: form.get('excluded').split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
  }}, 'Settings saved.');
});
load();
window.addEventListener('pageshow', (event) => { if (event.persisted) requestScanOnOpen(); });
setInterval(load, 2000);
