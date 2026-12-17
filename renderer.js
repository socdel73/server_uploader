const fs = require('fs');
const os = require('os');
const path = require('path');
const { ipcRenderer, webUtils } = require('electron');
const { createTransport, remotePath, quote } = require('./transport');
const { LANGUAGES, translate, errorKind } = require('./i18n');

const MAX_PARALLEL = 3;
const CONFIG_PATH = path.join(os.homedir(), '.config', 'server_uploader', 'config.json');
const LOGS_DIR = path.join(os.homedir(), '.config', 'server_uploader', 'logs');

const $ = id => document.getElementById(id);
const transport = createTransport();

let config = null;
let configError = null;
let server = null; // name of the open profile
let view = { state: 'none' }; // none | loading | ready | error
let visit = 0; // discards answers from folders already left
const connection = {}; // profile name -> connecting | ok | error
const fresh = new Map(); // server + folder -> names uploaded in this session

const transfers = []; // every row in the panel
const queue = []; // jobs waiting: { server, profile, dir, rows }
let running = null;
let logFile = null;

/* Storage and language */

function stored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(`server_uploader.${key}`)) ?? fallback; } catch { return fallback; }
}
function store(key, value) {
  try { localStorage.setItem(`server_uploader.${key}`, JSON.stringify(value)); } catch { /* not essential */ }
}

// Earlier versions saved the language as plain text, not JSON.
let language = stored('language', localStorage.getItem('server_uploader.language'));
if (!LANGUAGES[language]) language = 'ca';
const t = (key, vars) => translate(language, key, vars);

/* Small helpers */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node && typeof value !== 'string') node[name] = value;
    else node.setAttribute(name === 'className' ? 'class' : name, value);
  }
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
function announce(text) { $('announcer').textContent = text; }
const join = (dir, name) => `${dir.replace(/\/+$/, '')}/${name}`;
const folderName = dir => dir.split('/').filter(Boolean).pop() || dir;
const freshKey = (name, dir) => `${name}\n${dir}`;
const canUpload = () => view.state === 'ready';

/* Folders kept in the sidebar */

const SYSTEM_FOLDERS = /^\/(boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|tmp|usr|var\/(lib|log|run|spool))(\/|$)/;
function cleanPlaces(list) {
  const places = [];
  for (const item of Array.isArray(list) ? list : []) {
    try {
      const clean = remotePath(item);
      if (!SYSTEM_FOLDERS.test(clean) && !places.includes(clean)) places.push(clean);
    } catch { /* leave out paths that can't be used */ }
  }
  return places;
}
function placesOf(name) {
  const saved = stored('remoteRootsByProfile', {})[name];
  return cleanPlaces(Array.isArray(saved) ? saved : config.profiles[name].remoteRoots || config.remoteRoots);
}
function savePlaces(name, places) {
  store('remoteRootsByProfile', { ...stored('remoteRootsByProfile', {}), [name]: cleanPlaces(places) });
}

/* Server sidebar */

function renderServers() {
  $('serversTitle').hidden = !config;
  $('btnImport').hidden = !config;
  $('servers').replaceChildren(...(config ? Object.keys(config.profiles) : []).map(name => {
    const state = connection[name];
    const item = el('li', {}, el('button', {
      type: 'button', className: 'server', 'data-state': state || 'idle', onclick: () => openServer(name),
      'aria-expanded': String(name === server),
    }, name, el('small', {}, state ? t(`servers.${state}`) : config.profiles[name].host)));
    if (name === server) {
      const places = placesOf(name);
      if (places.length) item.append(el('ul', { className: 'places' }, ...places.map(place => el('li', {}, el('button', {
        type: 'button', className: 'place', title: place, 'aria-current': place === view.path ? 'true' : null,
        onclick: () => openFolder(place),
      }, el('bdi', {}, place))))));
    }
    return item;
  }));
}

/* Folder view */

function renderHead() {
  const open = Boolean(server);
  $('folderHead').hidden = !open;
  if (!open) return;
  $('folderTitle').textContent = view.path ? folderName(view.path) : t('path.none');
  $('btnChoose').disabled = !canUpload();
  $('btnNewFolder').disabled = !canUpload();

  const crumbs = $('crumbs');
  crumbs.replaceChildren();
  if (view.path) {
    let walked = '';
    const parts = view.path.split('/').filter(Boolean);
    parts.forEach((part, index) => {
      walked += `/${part}`;
      const target = walked;
      let reachable = index < parts.length - 1;
      try { remotePath(target); } catch { reachable = false; }
      crumbs.append('/', reachable ? el('button', { type: 'button', onclick: () => openFolder(target) }, part) : part);
    });
  }
  const pinned = view.path && placesOf(server).includes(view.path);
  $('btnPin').hidden = !view.path || view.state === 'error' || SYSTEM_FOLDERS.test(view.path);
  $('btnPin').textContent = t(pinned ? 'path.unpin' : 'path.pin');
}

function message(title, body, ...extra) {
  return el('div', { className: 'state' }, el('h2', {}, title), body && el('p', {}, body), ...extra);
}

function errorMessage(error) {
  const kind = errorKind(error);
  const profile = config.profiles[server];
  const extra = [];
  if (kind === 'hostKey') {
    const known = profile.knownHosts ? ` -o UserKnownHostsFile=${quote(`"${profile.knownHosts.replace(/^~(?=\/)/, os.homedir())}"`)}` : '';
    extra.push(el('code', {}, `ssh -p ${Number(profile.port ?? 22)}${known} ${profile.user}@${profile.host}`));
  }
  if (!['badPath', 'protected', 'notDir'].includes(kind)) {
    extra.push(el('button', { type: 'button', className: 'button', onclick: () => openFolder(view.path) }, t('error.retry')));
    extra.push(el('details', {}, el('summary', {}, t('error.details')), el('pre', {}, String(error.message || error))));
  }
  return message(t(`error.${kind}.title`), t(`error.${kind}.body`), ...extra);
}

function renderContent() {
  const content = $('content');
  if (!server) {
    const bad = Boolean(configError);
    const welcome = message(t(bad ? 'welcome.badTitle' : 'welcome.title'), t(bad ? 'welcome.badBody' : 'welcome.body'),
      el('button', { type: 'button', className: 'button primary', onclick: importConfig }, t('servers.import')));
    welcome.classList.add('welcome');
    content.replaceChildren(welcome);
    return;
  }
  if (view.state === 'none') return content.replaceChildren(message(t('path.none'), t('path.noneBody')));
  if (view.state === 'loading') return content.replaceChildren(el('p', { className: 'entries-note' }, t('folder.loading')));
  if (view.state === 'error') return content.replaceChildren(errorMessage(view.error));

  const { listing } = view;
  if (listing.missing) return content.replaceChildren(message(t('folder.missing'), t('folder.missingBody')));
  if (!listing.dirs.length && !listing.files.length) return content.replaceChildren(message(t('folder.empty'), t('folder.emptyBody')));

  const uploaded = fresh.get(freshKey(server, view.path));
  const badge = name => uploaded?.has(name) ? el('em', {}, t('folder.fresh')) : null;
  content.replaceChildren(
    el('ul', { className: 'entries' },
      ...listing.dirs.map(name => el('li', {}, el('button', { type: 'button', onclick: () => openFolder(join(view.path, name)) }, icon('folder'), el('span', { title: name }, name), badge(name)))),
      ...listing.files.map(name => el('li', {}, el('div', { className: 'file' }, icon('file'), el('span', { title: name }, name), badge(name))))),
    listing.truncated ? el('p', { className: 'entries-note' }, t('folder.truncated', { count: listing.files.length })) : '',
    el('p', { className: 'entries-note' }, t('folder.hint')),
  );
}

function render() {
  renderServers();
  renderHead();
  renderContent();
}

async function openFolder(value, { refresh = false } = {}) {
  const current = ++visit;
  const name = server;
  showPathForm(false);
  const hadFocus = $('content').contains(document.activeElement) || $('crumbs').contains(document.activeElement);
  if (!refresh) {
    view = { state: 'loading', path: value };
    connection[name] = connection[name] === 'ok' ? 'ok' : 'connecting';
    render();
    if (hadFocus) $('folderTitle').focus();
  }
  try {
    const listing = await transport.browse(config.profiles[name], value);
    connection[name] = 'ok';
    if (current !== visit) return renderServers();
    view = { state: 'ready', path: listing.path, listing };
    store('lastFolder', { ...stored('lastFolder', {}), [name]: listing.path });
  } catch (error) {
    const kind = errorKind(error);
    if (['hostKey', 'hostChanged', 'auth', 'network'].includes(kind)) connection[name] = 'error';
    else if (connection[name] === 'connecting') delete connection[name];
    if (current !== visit) return renderServers();
    view = { state: 'error', path: value, error };
  }
  const scroll = $('content').scrollTop;
  render();
  if (refresh) $('content').scrollTop = scroll;
  announce(view.state === 'error' ? t(`error.${errorKind(view.error)}.title`) : folderName(view.path));
}

function openServer(name) {
  server = name;
  store('lastServer', name);
  const profile = config.profiles[name];
  const start = stored('lastFolder', {})[name] || profile.remoteDirDefault || config.remoteDirDefault || placesOf(name)[0];
  if (start) return openFolder(start);
  visit++;
  view = { state: 'none' };
  render();
  showPathForm(true);
}

function showPathForm(show) {
  $('pathForm').hidden = !show;
  $('pathLine').hidden = show;
  if (!show) return;
  $('pathInput').value = view.path || '/';
  $('pathInput').focus();
}

/* Uploads */

function listed(rows, status) { return rows.filter(row => row.status === status); }

async function upload(paths) {
  if (!canUpload()) return;
  const profile = config.profiles[server];
  const job = { server, profile, dir: view.path, rows: [] };
  const from = visit;
  for (const local of paths) {
    const name = path.basename(local);
    if (!local || name === '.DS_Store' || name.startsWith('._')) continue;
    let folder = false;
    try { folder = fs.statSync(local).isDirectory(); } catch { /* rsync will report it */ }
    job.rows.push({ local, name, folder, job });
  }
  if (!job.rows.length) return announce(t('upload.nothing'));
  try {
    const found = view.listing.missing ? [] : await transport.existing(profile, job.dir, job.rows.map(row => row.name));
    if (found.length && !await confirmReplace(found)) return;
  } catch (error) {
    if (from !== visit) return announce(t(`error.${errorKind(error)}.title`));
    view = { state: 'error', path: job.dir, error };
    visit++;
    return render();
  }
  enqueue(job);
}

function confirmReplace(names) {
  const dialog = $('conflictDialog');
  const shown = names.slice(0, 8);
  $('conflictTitle').textContent = t('conflict.title', { count: names.length });
  $('conflictList').replaceChildren(...shown.map(name => el('li', {}, name)),
    names.length > shown.length ? el('li', {}, t('conflict.more', { count: names.length - shown.length })) : '');
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'replace'), { once: true }));
}

function enqueue(job) {
  // A finished panel starts clean with the next upload.
  if (!running) { transfers.length = 0; $('transferList').replaceChildren(); }
  for (const row of job.rows) {
    row.status = 'waiting';
    row.title = el('span', { className: 'name', title: row.local }, row.name);
    row.bar = el('progress', { max: '100', 'aria-label': row.name });
    row.note = el('span', { className: 'note' });
    row.problem = el('p', { className: 'problem', hidden: true });
    row.node = el('li', {}, row.title, row.bar, row.note, row.problem);
    transfers.push(row);
    $('transferList').append(row.node);
    setRow(row, 'waiting');
  }
  queue.push(job);
  renderTransfers();
  if (!running) work();
}

function setRow(row, status, { percent = null, speed = '', error = null } = {}) {
  row.status = status;
  row.error = error;
  row.node.dataset.status = status;
  if (percent === null) row.bar.removeAttribute('value'); else row.bar.value = percent;
  const label = { waiting: 'waiting', uploading: 'uploading', done: 'complete', error: 'error', cancelled: 'cancelled' }[status];
  row.note.textContent = status === 'uploading' && percent !== null ? `${percent} %  ${speed}` : t(`transfers.${label}`);
  row.problem.hidden = !error;
  if (error) {
    const kind = errorKind(error);
    row.problem.textContent = kind === 'generic' ? String(error.message || error) : `${t(`error.${kind}.title`)}. ${t(`error.${kind}.body`)}`;
  }
}

function summary() {
  const done = listed(transfers, 'done').length;
  if (running) return t('transfers.running', { count: transfers.length, done, path: running.dir });
  const parts = [];
  const failed = listed(transfers, 'error').length + listed(transfers, 'cancelled').length;
  if (done) parts.push(t('transfers.done', { count: done }));
  if (failed) parts.push(t('transfers.failed', { count: failed }));
  return parts.join(', ');
}

function renderTransfers() {
  $('transfers').hidden = !transfers.length;
  $('transfersTitle').textContent = summary();
  $('btnCancel').hidden = !running;
  $('btnClear').hidden = Boolean(running);
  $('btnRetry').hidden = Boolean(running) || !transfers.some(row => ['error', 'cancelled'].includes(row.status));
}

function log(line) {
  try { fs.appendFileSync(logFile, `${new Date().toLocaleTimeString('ca')}  ${line}\n`); } catch { /* the upload matters more */ }
}
function startLog(job) {
  const now = new Date();
  const stamp = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  logFile = path.join(LOGS_DIR, `${stamp}_upload.log`);
  try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch { /* reported by the empty history */ }
  log(`${job.server}  ${job.profile.user}@${job.profile.host}:${job.dir}`);
}

async function work() {
  while (queue.length) {
    const job = running = queue.shift();
    ipcRenderer.send('uploads-running', { message: t('close.message'), detail: t('close.detail'), stay: t('close.stay'), leave: t('close.leave') });
    transport.beginBatch();
    startLog(job);
    renderTransfers();
    try {
      const target = await transport.ensureRemoteDir(job.profile, job.dir);
      await transport.runPool(job.rows, MAX_PARALLEL, async row => {
        setRow(row, 'uploading');
        const send = row.folder ? transport.uploadFolder : transport.uploadFile;
        try {
          await send(job.profile, row.local, target, row.name, ({ percent, speed }) => {
            if (row.status === 'uploading') setRow(row, 'uploading', { percent, speed });
          });
          setRow(row, 'done');
          const key = freshKey(job.server, job.dir);
          if (!fresh.has(key)) fresh.set(key, new Set());
          fresh.get(key).add(row.name);
          log(`OK     ${row.local}`);
        } catch (error) { finishWithError(row, error); }
        renderTransfers();
      });
      for (const row of listed(job.rows, 'waiting')) setRow(row, 'cancelled');
    } catch (error) {
      for (const row of job.rows) finishWithError(row, error);
    }
    transport.endBatch();
    if (server === job.server && view.path === job.dir && view.state === 'ready') openFolder(job.dir, { refresh: true });
  }
  running = null;
  ipcRenderer.send('uploads-running', null);
  renderTransfers();
  announce(summary());
}

function finishWithError(row, error) {
  const cancelled = errorKind(error) === 'cancelled';
  setRow(row, cancelled ? 'cancelled' : 'error', { error: cancelled ? null : error });
  log(`${cancelled ? 'STOP ' : 'ERROR'}  ${row.local}${cancelled ? '' : `\n${error.message || error}`}`);
}

/* Configuration */

function loadConfig() {
  config = null;
  configError = null;
  server = null;
  view = { state: 'none' };
  visit++;
  try {
    const loaded = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const { profiles } = loaded;
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles) || !Object.keys(profiles).length) throw new Error('No profiles');
    config = loaded;
  } catch (error) {
    if (error.code !== 'ENOENT') configError = error;
    return render();
  }
  const names = Object.keys(config.profiles);
  openServer([stored('lastServer'), config.defaultProfile].find(name => names.includes(name)) || names[0]);
}

async function importConfig() {
  try {
    if (!await ipcRenderer.invoke('import-config')) return;
    for (const name of Object.keys(connection)) delete connection[name];
    loadConfig();
    announce(t('servers.imported'));
  } catch (error) {
    // Keep working with the current servers, if any: only the chosen file is wrong.
    if (!config) { configError = error; return render(); }
    visit++;
    $('content').replaceChildren(message(t('welcome.badTitle'), t('welcome.badBody'),
      el('button', { type: 'button', className: 'button primary', onclick: importConfig }, t('servers.import')), ' ',
      el('button', { type: 'button', className: 'button', onclick: () => openFolder(view.path) }, t('common.cancel'))));
  }
}

/* History */

function openHistory() {
  let files = [];
  try { files = fs.readdirSync(LOGS_DIR).filter(name => name.endsWith('.log')).sort().reverse(); } catch { /* none yet */ }
  const show = (name, button) => {
    for (const other of $('historyList').querySelectorAll('button')) other.removeAttribute('aria-current');
    button.setAttribute('aria-current', 'true');
    try { $('historyText').textContent = fs.readFileSync(path.join(LOGS_DIR, name), 'utf8'); } catch (error) { $('historyText').textContent = error.message; }
  };
  $('historyText').textContent = files.length ? '' : t('history.empty');
  const buttons = files.map(name => {
    const m = name.match(/^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)/);
    const label = m ? new Date(m[1], m[2] - 1, m[3], m[4], m[5], m[6]).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' }) : name;
    const button = el('button', { type: 'button', onclick: () => show(name, button) }, label);
    return button;
  });
  $('historyList').replaceChildren(...buttons.map(button => el('li', {}, button)));
  if (files.length) show(files[0], buttons[0]);
  $('historyDialog').showModal();
}

/* Language */

function applyLanguage() {
  document.documentElement.lang = language;
  $('language').value = language;
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel));
  for (const row of transfers) if (row.status !== 'uploading') setRow(row, row.status, { error: row.error });
  renderTransfers();
}

/* Events */

$('language').addEventListener('change', event => {
  language = event.target.value;
  store('language', language);
  applyLanguage();
  render();
});
$('btnImport').addEventListener('click', importConfig);
$('btnHistory').addEventListener('click', openHistory);
$('btnLogsFolder').addEventListener('click', () => ipcRenderer.invoke('open-logs-folder'));

$('btnEditPath').addEventListener('click', () => showPathForm(true));
$('btnPathCancel').addEventListener('click', () => { showPathForm(false); $('btnEditPath').focus(); });
$('pathForm').addEventListener('keydown', event => { if (event.key === 'Escape') $('btnPathCancel').click(); });
$('pathForm').addEventListener('submit', event => {
  event.preventDefault();
  openFolder($('pathInput').value.trim());
});
$('btnPin').addEventListener('click', () => {
  const places = placesOf(server);
  savePlaces(server, places.includes(view.path) ? places.filter(place => place !== view.path) : [...places, view.path]);
  renderServers();
  renderHead();
});

$('btnNewFolder').addEventListener('click', () => {
  $('folderInput').value = '';
  $('folderError').textContent = '';
  $('folderDialog').showModal();
});
$('btnFolderCancel').addEventListener('click', () => $('folderDialog').close());
$('folderForm').addEventListener('submit', async event => {
  event.preventDefault();
  const name = $('folderInput').value.trim();
  if (!name || name.includes('/') || name === '.' || name === '..') { $('folderError').textContent = t('folder.badName'); return; }
  const target = join(view.path, name);
  const from = visit;
  $('btnFolderCreate').disabled = true;
  try {
    await transport.ensureRemoteDir(config.profiles[server], target, { standalone: true });
    $('folderDialog').close();
    if (from === visit) openFolder(target);
  } catch (error) {
    $('folderError').textContent = t(`error.${errorKind(error)}.title`);
  } finally { $('btnFolderCreate').disabled = false; }
});

$('btnChoose').addEventListener('click', async () => {
  const result = await ipcRenderer.invoke('pick-items');
  if (!result.canceled) upload(result.filePaths);
});
$('btnCancel').addEventListener('click', () => {
  for (const job of queue.splice(0)) for (const row of job.rows) setRow(row, 'cancelled');
  transport.cancel();
});
$('btnClear').addEventListener('click', () => { transfers.length = 0; $('transferList').replaceChildren(); renderTransfers(); });
$('btnRetry').addEventListener('click', () => {
  const jobs = new Map();
  for (const row of transfers.filter(row => ['error', 'cancelled'].includes(row.status))) {
    const { job, local, name, folder } = row;
    if (!jobs.has(job)) jobs.set(job, { ...job, rows: [] });
    jobs.get(job).rows.push({ local, name, folder, job: jobs.get(job) });
  }
  for (const job of jobs.values()) enqueue(job);
});

const dropAllowed = event => event.dataTransfer?.types.includes('Files') && !document.querySelector('dialog[open]');
let coverTimer;
function cover(show) {
  clearTimeout(coverTimer);
  // dragover keeps firing during a drag, so silence means it ended without telling us.
  if (show) coverTimer = setTimeout(cover, 1000, false);
  if ($('dropCover').hidden === !show) return;
  $('dropCover').hidden = !show;
  if (show) $('dropText').textContent = canUpload() ? t('upload.drop', { name: folderName(view.path) }) : t('upload.dropBlocked');
}
window.addEventListener('dragover', event => {
  event.preventDefault();
  const allowed = dropAllowed(event);
  event.dataTransfer.dropEffect = allowed && canUpload() ? 'copy' : 'none';
  if (allowed) cover(true);
});
window.addEventListener('dragleave', event => {
  // No related target: the pointer has left the window.
  if (!event.relatedTarget) cover(false);
});
window.addEventListener('drop', event => {
  event.preventDefault();
  cover(false);
  if (document.querySelector('dialog[open]')) return;
  upload(Array.from(event.dataTransfer.files, file => webUtils.getPathForFile(file)).filter(Boolean));
});
window.addEventListener('beforeunload', () => { transport.cancel(); });

applyLanguage();
loadConfig();
