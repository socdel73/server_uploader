const fs = require('fs');
const os = require('os');
const path = require('path');
const { ipcRenderer, webUtils } = require('electron');
const { createTransport, remotePath, quote, sshArgs, SYSTEM_FOLDERS } = require('./transport');
const { CONFIG_DIR, CONFIG_PATH, check, sshHosts } = require('./config');
const { LANGUAGES, translate, errorKind } = require('./i18n');

const MAX_PARALLEL = 3;
const LOGS_DIR = path.join(CONFIG_DIR, 'logs');

const $ = id => document.getElementById(id);
const transport = createTransport();

let config = null;
let configError = null;
let server = null; // name of the open profile
let view = { state: 'none' }; // none | loading | ready | error
let visit = 0; // discards answers from folders already left
const connection = {}; // profile name -> connecting | ok | error
const sessions = {}; // profile name -> number, changes on disconnecting
const lastSeen = {}; // profile name -> folder open in this session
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

const isOff = name => stored('disconnected', []).includes(name);
function setOff(name, off) {
  const others = stored('disconnected', []).filter(item => item !== name);
  store('disconnected', off ? [...others, name] : others);
}

function renderServers() {
  const focused = $('servers').contains(document.activeElement) ? document.activeElement.dataset.key : null;
  $('serversTitle').hidden = !server;
  $('servers').replaceChildren(...(config ? Object.keys(config.profiles) : []).map(name => {
    const state = connection[name] || (isOff(name) ? 'off' : 'idle');
    const linked = state === 'ok' || state === 'connecting';
    const label = t(linked ? 'servers.disconnect' : 'servers.connect', { name });
    const item = el('li', {}, el('div', { className: 'server-row', 'data-state': state },
      el('button', {
        type: 'button', className: 'server', 'data-key': `open ${name}`, onclick: () => openServer(name), 'aria-expanded': String(name === server),
      }, name, el('small', {}, state === 'idle' ? config.profiles[name].host : t(`servers.${state}`))),
      el('button', {
        type: 'button', className: 'server-link', 'data-key': `link ${name}`, title: label, 'aria-label': label,
        onclick: () => (linked ? disconnect(name) : openServer(name)),
      }, icon(linked ? 'eject' : 'connect'))));
    if (name === server) {
      const places = placesOf(name);
      if (places.length) item.append(el('ul', { className: 'places' }, ...places.map(place => el('li', {}, dropFolder(el('button', {
        type: 'button', className: 'place', 'data-key': `place ${place}`, title: place, 'aria-current': place === view.path ? 'true' : null,
        onclick: () => openFolder(place),
      }, el('bdi', {}, place)), place)))));
    }
    return item;
  }));
  if (focused) Array.from($('servers').querySelectorAll('[data-key]')).find(node => node.dataset.key === focused)?.focus();
}

// Every operation opens its own SSH connection, so this means: stop what is
// running with the server and don't contact it again until asked.
async function disconnect(name) {
  if (busy(name)) {
    if (!await confirm({ title: t('disconnect.title', { name }), body: t('disconnect.body'), names: [], action: t('disconnect.action') })) return;
    for (const job of queue.filter(item => item.server === name)) {
      queue.splice(queue.indexOf(job), 1);
      for (const row of job.rows) setRow(row, 'cancelled');
    }
    if (running?.server === name) transport.cancel();
  }
  sessions[name] = (sessions[name] ?? 0) + 1;
  delete connection[name];
  setOff(name, true);
  if (server === name) showOff(name); else renderServers();
  announce(t('servers.off'));
}

function showOff(name) {
  server = name;
  visit++;
  back = [];
  forward = [];
  selection.clear();
  notice = null;
  view = { state: 'off' };
  showPathForm(false);
  render();
}

/* Folder view */

function renderCrumbs() {
  const list = $('crumbs');
  list.replaceChildren();
  if (!view.path) return;
  // Start at the sidebar folder that contains this one: above it there is rarely anything to do.
  const base = placesOf(server).filter(place => `${view.path}/`.startsWith(`${place}/`)).sort((a, b) => a.length - b.length)[0];
  const steps = base ? [{ label: base.length > 32 ? `…/${base.split('/').slice(-2).join('/')}` : base, path: base }] : [];
  let walked = base || '';
  for (const part of view.path.slice(walked.length).split('/').filter(Boolean)) {
    walked += `/${part}`;
    try { steps.push({ label: steps.length ? part : walked, path: remotePath(walked) }); } catch { /* can't be opened */ }
  }
  const button = step => dropFolder(el('button', {
    type: 'button', title: step.path, 'aria-current': step.path === view.path ? 'page' : null,
    onclick: () => openFolder(step.path),
  }, step.label), step.path);
  // Fold the steps after the first one until the trail fits.
  for (let folded = 0; folded <= Math.max(0, steps.length - 2); folded++) {
    const menu = el('ul', { id: 'crumbMenu', popover: 'auto' }, ...steps.slice(1, 1 + folded).map(step => el('li', {}, button(step))));
    list.replaceChildren(...steps.flatMap((step, index) => {
      if (index === 1 && folded) return [el('li', {}, el('button', { type: 'button', popovertarget: 'crumbMenu', 'aria-label': t('path.more') }, '…'), menu)];
      return index > 0 && index <= folded ? [] : [el('li', {}, button(step))];
    }));
    if (list.scrollWidth <= list.clientWidth) break;
  }
}

function parentOf(dir) {
  try { return remotePath(dir.slice(0, dir.lastIndexOf('/'))); } catch { return null; }
}

function renderHead() {
  const open = Boolean(server);
  $('folderHead').hidden = !open;
  if (!open) return;
  $('navLine').classList.toggle('off', view.state === 'off');
  $('folderTitle').textContent = view.path ? folderName(view.path) : view.state === 'off' ? server : t('path.none');
  $('btnChoose').disabled = !canUpload();
  $('btnNewFolder').disabled = !canUpload();
  $('btnBack').disabled = !back.length;
  $('btnForward').disabled = !forward.length;
  $('btnUp').disabled = !view.path || !parentOf(view.path);
  renderCrumbs();
  const pinned = view.path && placesOf(server).includes(view.path);
  $('btnPin').hidden = !view.path || view.state === 'error' || SYSTEM_FOLDERS.test(view.path);
  $('btnPin').textContent = t(pinned ? 'path.unpin' : 'path.pin');
}

function message(title, body, ...extra) {
  return el('div', { className: 'state' }, el('h2', {}, title), body && el('p', {}, body), ...extra);
}

// Run once in Terminal, it asks to accept the server's key.
function hostCommand(profile) {
  const known = profile.knownHosts ? ` -o UserKnownHostsFile=${quote(`"${profile.knownHosts.replace(/^~(?=\/)/, os.homedir())}"`)}` : '';
  return `ssh -p ${Number(profile.port ?? 22)}${known} ${profile.user}@${profile.host}`;
}

function errorMessage(error) {
  const kind = errorKind(error);
  const profile = config.profiles[server];
  const extra = [];
  if (kind === 'hostKey') extra.push(el('code', {}, hostCommand(profile)));
  if (!['badPath', 'protected', 'notDir'].includes(kind)) {
    extra.push(el('button', { type: 'button', className: 'button', onclick: () => openFolder(view.path) }, t('error.retry')));
    extra.push(el('details', {}, el('summary', {}, t('error.details')), el('pre', {}, String(error.message || error))));
  }
  return message(t(`error.${kind}.title`), t(`error.${kind}.body`), ...extra);
}

function showState(...nodes) {
  $('list').hidden = true;
  $('listNote').hidden = true;
  $('state').replaceChildren(...nodes);
}

function renderContent() {
  if (!server) {
    const bad = Boolean(configError);
    const welcome = message(t(bad ? 'welcome.badTitle' : 'welcome.title'), t(bad ? 'welcome.badBody' : 'welcome.body'),
      el('div', { className: 'welcome-actions' },
        el('button', { type: 'button', className: 'button primary', onclick: () => { openSettings(); editServer(''); } }, t('settings.add')),
        el('button', { type: 'button', className: 'button', onclick: importFile }, t('settings.importFile')),
        el('button', { type: 'button', className: 'button', onclick: pickSshHosts }, t('settings.importSsh'))));
    welcome.classList.add('welcome');
    showState(welcome);
  } else if (view.state === 'off') showState(message(t('servers.off'), t('disconnect.off'), el('button', { type: 'button', className: 'button', onclick: () => openServer(server) }, t('disconnect.connect'))));
  else if (view.state === 'none') showState(message(t('path.none'), t('path.noneBody')));
  else if (view.state === 'loading') showState(el('p', { className: 'note' }, t('folder.loading')));
  else if (view.state === 'error') showState(errorMessage(view.error));
  else if (view.listing.missing) showState(message(t('folder.missing'), t('folder.missingBody')));
  else if (!view.listing.entries.length) showState(message(t('folder.empty'), t('folder.emptyBody')));
  else renderList();
  renderStatus();
}

/* File list */

const rows = new Map(); // name -> table row
const selection = new Set();
let cursor = null; // row that has the keyboard
let anchor = null; // where a Shift selection starts
let notice = null; // { text, error, undo } about the last change
let dragged = null; // entries being dragged inside the window
let working = false; // a change on the server is in progress

const sort = { key: 'name', descending: false, ...stored('sort', {}) };
const entryOf = name => view.listing.entries.find(entry => entry.name === name);
const visibleNames = () => Array.from($('listBody').rows, row => row.dataset.name);

function formatSize(bytes) {
  if (bytes === null) return '–';
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  let value = bytes, unit = 0;
  while (value >= 999.5 && unit < units.length - 1) { value /= 1000; unit++; }
  return new Intl.NumberFormat(language, { style: 'unit', unit: units[unit], unitDisplay: unit ? 'short' : 'long', maximumFractionDigits: unit > 1 && value < 100 ? 1 : 0 }).format(value);
}
function kindOf(entry) {
  if (entry.dir) return t('kind.folder');
  const extension = path.extname(entry.name).slice(1);
  return extension ? extension.toUpperCase() : t('kind.file');
}

function sortedEntries() {
  const collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
  const compare = {
    name: () => 0,
    mtime: (a, b) => a.mtime - b.mtime,
    size: (a, b) => (a.size ?? 0) - (b.size ?? 0),
    kind: (a, b) => collator.compare(kindOf(a), kindOf(b)),
  }[sort.key];
  const factor = sort.descending ? -1 : 1;
  // Folders stay on top, and names settle the ties.
  return [...view.listing.entries].sort((a, b) => b.dir - a.dir || factor * compare(a, b)
    || (sort.key === 'name' ? factor : 1) * collator.compare(a.name, b.name));
}

function sortBy(key) {
  // Newest and largest first, as in the Finder.
  if (sort.key === key) sort.descending = !sort.descending;
  else Object.assign(sort, { key, descending: key === 'mtime' || key === 'size' });
  store('sort', sort);
  $('listBody').append(...sortedEntries().map(entry => rows.get(entry.name)));
  renderSort();
  announce(t(sort.descending ? 'list.sortedDown' : 'list.sortedUp', { column: t(`list.${sort.key}`) }));
}
function renderSort() {
  for (const header of $('list').tHead.rows[0].cells) {
    if (header.dataset.sort === sort.key) header.setAttribute('aria-sort', sort.descending ? 'descending' : 'ascending');
    else header.removeAttribute('aria-sort');
  }
}

function renderList() {
  const uploaded = fresh.get(freshKey(server, view.path));
  const dates = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
  rows.clear();
  for (const entry of sortedEntries()) {
    const row = el('tr', { 'data-name': entry.name, draggable: 'true', tabindex: '-1' },
      el('td', {}, el('div', { className: `entry ${entry.dir ? 'folder' : 'file'}` }, icon(entry.dir ? 'folder' : 'file'),
        el('span', { className: 'label', title: entry.name }, entry.name), uploaded?.has(entry.name) ? el('em', {}, t('folder.fresh')) : null)),
      el('td', {}, dates.format(entry.mtime)),
      el('td', {}, formatSize(entry.size)),
      el('td', {}, kindOf(entry)));
    if (entry.dir) dropFolder(row, join(view.path, entry.name));
    rows.set(entry.name, row);
  }
  for (const name of selection) if (!rows.has(name)) selection.delete(name);
  if (!rows.has(cursor)) cursor = null;
  if (!rows.has(anchor)) anchor = null;
  $('state').replaceChildren();
  $('listBody').replaceChildren(...rows.values());
  $('list').hidden = false;
  $('listNote').hidden = false;
  $('listNote').textContent = view.listing.truncated ? t('folder.truncated', { count: rows.size }) : t('folder.hint');
  renderSort();
  renderSelection();
}

function renderSelection() {
  const stop = cursor ?? $('listBody').rows[0]?.dataset.name;
  for (const [name, row] of rows) {
    row.setAttribute('aria-selected', String(selection.has(name)));
    row.tabIndex = name === stop ? 0 : -1;
  }
}

function select(names, { focus = null, from = focus } = {}) {
  selection.clear();
  for (const name of names) selection.add(name);
  if (focus !== null) cursor = focus;
  if (from !== null) anchor = from;
  notice = null;
  renderSelection();
  renderStatus();
  if (focus !== null) rows.get(focus)?.focus();
}
function selectRange(to) {
  const names = visibleNames();
  const start = Math.max(0, names.indexOf(anchor)), end = names.indexOf(to);
  select(names.slice(Math.min(start, end), Math.max(start, end) + 1), { focus: to, from: names[start] });
}

function renderStatus() {
  const ready = view.state === 'ready' && (view.listing.entries.length > 0 || notice);
  $('statusBar').hidden = !server || !ready;
  if (!ready) return;
  const chosen = view.listing.entries.filter(entry => selection.has(entry.name));
  const total = view.listing.entries.length;
  const size = chosen.some(entry => entry.dir) ? '' : `, ${formatSize(chosen.reduce((sum, entry) => sum + entry.size, 0))}`;
  $('statusText').textContent = notice ? notice.text
    : chosen.length ? t('list.selected', { count: chosen.length, total }) + size : t('list.total', { count: total });
  $('statusText').classList.toggle('problem', Boolean(notice?.error));
  $('btnUndo').hidden = !notice?.undo;
  $('btnDownload').disabled = !chosen.length;
  $('btnRename').disabled = working || chosen.length !== 1;
  $('btnMove').disabled = $('btnDelete').disabled = working || !chosen.length;
}

function tell(text, { error = false, undo = null } = {}) {
  notice = { text, error, undo };
  renderStatus();
  announce(text);
}

/* Changes on the server */

const busy = name => [running, ...queue].some(job => job?.server === name);
// Is something being sent to, or fetched from, these entries?
function inUse(name, dir, names) {
  return [running, ...queue].filter(job => job?.server === name).some(job => job.rows.some(row => names.some(item => {
    const mine = `${join(dir, item)}/`, theirs = `${join(job.dir, row.name)}/`;
    return mine.startsWith(theirs) || theirs.startsWith(mine);
  })));
}

function explain(error) {
  const kind = errorKind(error);
  if (kind === 'exists') return t('error.exists.title', { name: error.names?.[0] ?? '' });
  return kind === 'generic' ? `${t('error.generic.title')}: ${error.message || error}` : `${t(`error.${kind}.title`)}. ${t(`error.${kind}.body`)}`;
}

// Runs one change and reloads the folder, whatever the result: part of it may have been done.
async function change({ dir, names, label, sign, run, done, undo, keep = [] }) {
  const name = server;
  if (working) return false;
  if (inUse(name, dir, names)) { tell(t('change.inUse'), { error: true }); return false; }
  working = true;
  renderStatus();
  let failure = null;
  try { await track({ label, sign, dir }, run); } catch (error) { failure = error; }
  working = false;
  if (server === name && view.path === dir) {
    await openFolder(dir, { refresh: true });
    if (view.state === 'ready' && view.path === dir && !failure) select(keep.filter(item => rows.has(item)), { focus: keep.find(item => rows.has(item)) ?? null });
  }
  if (failure) tell(explain(failure), { error: true });
  else tell(done, { undo: undo && (() => server === name && change(undo)) });
  return !failure;
}

function renameTo(dir, from, to) {
  const step = (a, b, undo) => ({
    dir, names: [a], keep: [b], sign: 'edit', label: t('op.rename', { from: a, to: b }), done: t('change.renamed', { name: b }),
    run: profile => transport.rename(profile, dir, a, b), undo,
  });
  return change(step(from, to, step(to, from)));
}

function startRename() {
  const [name] = selection;
  const row = rows.get(name);
  if (selection.size !== 1 || working || !row || row.querySelector('input')) return;
  const label = row.querySelector('.label');
  const input = el('input', { type: 'text', value: name, spellcheck: 'false', 'aria-label': t('change.newName') });
  const dir = view.path;
  let finished = false;
  const finish = save => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    input.replaceWith(label);
    row.draggable = true;
    if (!save || !value || value === name) return row.focus();
    if (/[/\x00-\x1f\x7f]/.test(value) || value === '.' || value === '..') return tell(t('folder.badName'), { error: true });
    renameTo(dir, name, value);
  };
  row.draggable = false; // lets the mouse select text
  label.replaceWith(input);
  input.focus();
  const extension = entryOf(name).dir ? '' : path.extname(name);
  input.setSelectionRange(0, name.length - extension.length);
  input.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Enter') finish(true);
    if (event.key === 'Escape') finish(false);
  });
  for (const type of ['click', 'dblclick']) input.addEventListener(type, event => event.stopPropagation());
  // Leaving the app is not a decision about the name.
  input.addEventListener('blur', () => { if (document.hasFocus()) finish(true); });
}

function moveTo(target, names = [...selection], dir = view.path) {
  if (!names.length || target === dir || names.some(name => `${target}/`.startsWith(`${join(dir, name)}/`))) return;
  const list = names.slice(0, 5).join(', ') + (names.length > 5 ? '…' : '');
  const back = { dir: target, names, sign: 'move', label: t('op.moveBack', { names: list }), done: t('change.movedBack', { count: names.length }), run: profile => transport.move(profile, target, names, dir) };
  const name = server;
  const undo = async () => {
    // The entries come back here, so this is the folder to reload.
    if (server !== name) return;
    if (view.path !== dir) await openFolder(dir);
    if (inUse(name, target, names)) return tell(t('change.inUse'), { error: true });
    change({ ...back, dir, keep: names });
  };
  return change({
    dir, names, sign: 'move', label: t('op.move', { names: list, folder: folderName(target) }), done: t('change.moved', { count: names.length, folder: folderName(target) }),
    run: profile => transport.move(profile, dir, names, target),
  }).then(ok => { if (ok && notice) { notice.undo = undo; renderStatus(); } });
}

async function deleteSelection() {
  const names = visibleNames().filter(name => selection.has(name));
  const dir = view.path;
  if (!names.length || working) return;
  const sure = await confirm({ title: t('delete.title', { count: names.length, name: names[0] }), body: t('delete.body'), names: names.length > 1 ? names : [], action: t('delete.action'), danger: true });
  if (sure && view.path === dir) change({
    dir, names, sign: 'trash', label: t('op.delete', { names: names.slice(0, 5).join(', ') + (names.length > 5 ? '…' : '') }),
    done: t('change.deleted', { count: names.length }), run: (profile, onFile) => transport.remove(profile, dir, names, onFile),
  });
}

function confirm({ title, body, names, action, danger = false }) {
  const dialog = $('confirmDialog');
  const shown = names.slice(0, 8);
  $('confirmTitle').textContent = title;
  $('confirmBody').textContent = body;
  $('confirmList').replaceChildren(...shown.map(name => el('li', {}, name)),
    ...(names.length > shown.length ? [el('li', {}, t('conflict.more', { count: names.length - shown.length }))] : []));
  $('confirmAction').textContent = action;
  $('confirmAction').className = danger ? 'button danger' : 'button primary';
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }));
}

/* Choosing where to move */

let moving = null; // { dir, names, at, visit }
async function browseMove(target) {
  const current = moving;
  const turn = ++current.visit;
  current.at = target;
  $('movePath').textContent = target;
  $('btnMoveUp').disabled = !parentOf(target);
  $('btnMoveHere').disabled = true;
  $('moveList').replaceChildren(el('li', { className: 'note' }, t('folder.loading')));
  let items;
  try {
    const { entries } = await transport.browse(config.profiles[server], target);
    const inside = entries.filter(entry => entry.dir && !(target === current.dir && current.names.includes(entry.name)));
    items = inside.map(entry => el('li', {}, el('button', { type: 'button', onclick: () => browseMove(join(target, entry.name)) }, icon('folder'), el('span', { className: 'label' }, entry.name))));
    if (!items.length) items = [el('li', { className: 'note' }, t('move.noFolders'))];
    if (turn === current.visit) $('btnMoveHere').disabled = target === current.dir;
  } catch (error) { items = [el('li', { className: 'note' }, explain(error))]; }
  if (turn === current.visit) $('moveList').replaceChildren(...items);
}
function openMove() {
  if (!selection.size || working) return;
  moving = { dir: view.path, names: [...selection], at: view.path, visit: 0 };
  $('moveTitle').textContent = t('move.title', { count: selection.size, name: moving.names[0] });
  $('moveDialog').showModal();
  browseMove(view.path);
}

// Makes an element accept entries dragged from the list.
function dropFolder(node, target) {
  const accepts = () => dragged && target !== dragged.dir && !dragged.names.some(name => `${target}/`.startsWith(`${join(dragged.dir, name)}/`));
  node.addEventListener('dragover', event => {
    if (!accepts()) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    node.classList.add('drop-here');
  });
  node.addEventListener('dragleave', event => { if (!node.contains(event.relatedTarget)) node.classList.remove('drop-here'); });
  node.addEventListener('drop', event => {
    node.classList.remove('drop-here');
    if (!accepts()) return;
    event.preventDefault();
    const { names, dir } = dragged;
    dragged = null;
    moveTo(target, names, dir);
  });
  return node;
}

/* Moving between folders */

let back = [], forward = [];

function render() {
  renderServers();
  renderHead();
  renderContent();
}

async function openFolder(value, { refresh = false, travel = false } = {}) {
  const current = ++visit;
  const name = server;
  const session = sessions[name];
  const hadFocus = $('content').contains(document.activeElement) || $('crumbs').contains(document.activeElement);
  if (!refresh) {
    setOff(name, false);
    showPathForm(false);
    if (!travel && view.path && view.path !== value) { back.push(view.path); forward = []; }
    selection.clear();
    cursor = anchor = notice = null;
    view = { state: 'loading', path: value };
    connection[name] = connection[name] === 'ok' ? 'ok' : 'connecting';
    render();
    if (hadFocus) $('folderTitle').focus();
  }
  const started = performance.now();
  tellLive(`${name}  ${t('folder.loading')} ${value ?? '~'}`);
  try {
    // Without a folder to start from, use the user's own on the server.
    if (value === null) {
      value = await transport.homeFolder(config.profiles[name]);
      if (current === visit) view.path = value;
    }
    const listing = await transport.browse(config.profiles[name], value);
    if (session !== sessions[name]) return;
    tellLive(`${name}  ${listing.path}: ${t('list.total', { count: listing.entries.length })} (${((performance.now() - started) / 1000).toFixed(1)} s)`);
    connection[name] = 'ok';
    if (current !== visit) return renderServers();
    view = { state: 'ready', path: listing.path, listing };
    lastSeen[name] = listing.path;
    store('lastFolder', { ...stored('lastFolder', {}), [name]: listing.path });
  } catch (error) {
    if (session !== sessions[name]) return;
    tellLive(`ERROR  ${name}  ${error.message || error}`);
    const kind = errorKind(error);
    const unreachable = ['hostKey', 'hostChanged', 'auth', 'network'].includes(kind);
    // Any other problem is about the folder: the server did answer.
    connection[name] = unreachable ? 'error' : 'ok';
    if (current !== visit) return renderServers();
    if (value === null && !unreachable) {
      view = { state: 'none' };
      render();
      return showPathForm(true);
    }
    view = { state: 'error', path: value, error };
  }
  // A refresh must not throw away a name being typed.
  const typing = refresh && $('listBody').querySelector('input');
  if (typing && view.state === 'ready') return;
  const scroll = $('content').scrollTop;
  const rowFocused = $('listBody').contains(document.activeElement);
  render();
  if (refresh) {
    $('content').scrollTop = scroll;
    if (rowFocused) rows.get(cursor)?.focus({ preventScroll: true });
    return;
  }
  if (document.activeElement === $('folderTitle')) (rows.get(visibleNames()[0]) ?? $('folderTitle')).focus();
  announce(view.state === 'error' ? t(`error.${errorKind(view.error)}.title`) : folderName(view.path));
}

function travel(from, to) {
  if (!from.length) return;
  if (view.path) to.push(view.path);
  openFolder(from.pop(), { travel: true });
}
function goUp() {
  const parent = view.path && parentOf(view.path);
  if (parent) openFolder(parent);
}
function reload() {
  if (view.path) openFolder(view.path, { refresh: view.state === 'ready' });
}

function openServer(name) {
  if (name !== server) { back = []; forward = []; }
  server = name;
  view = { state: 'none' };
  store('lastServer', name);
  const profile = config.profiles[name];
  // The starting folder chosen in Settings wins over the last one used, except within this session.
  openFolder(lastSeen[name] || profile.remoteDirDefault || stored('lastFolder', {})[name] || config.remoteDirDefault || placesOf(name)[0] || null);
}

function showPathForm(show) {
  $('pathForm').hidden = !show;
  $('navLine').hidden = show;
  if (!show) return;
  $('pathInput').value = view.path || '/';
  $('pathInput').focus();
}

/* Uploads and downloads */

function listed(rows, status) { return rows.filter(row => row.status === status); }

async function upload(paths) {
  if (!canUpload()) return;
  const profile = config.profiles[server];
  const job = { kind: 'upload', server, profile, dir: view.path, rows: [] };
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
    if (found.length && !await confirm({ title: t('conflict.title', { count: found.length }), body: t('conflict.body'), names: found, action: t('conflict.replace') })) return;
  } catch (error) {
    if (from !== visit) return announce(t(`error.${errorKind(error)}.title`));
    view = { state: 'error', path: job.dir, error };
    visit++;
    return render();
  }
  if (isOff(job.server)) return; // disconnected while the question was open
  enqueue(job);
}

async function download() {
  const names = visibleNames().filter(name => selection.has(name));
  if (!names.length) return;
  const job = { kind: 'download', server, profile: config.profiles[server], dir: view.path, rows: [] };
  for (const name of names) job.rows.push({ name, folder: entryOf(name).dir, job });
  job.local = await ipcRenderer.invoke('pick-download-folder', stored('downloadFolder'));
  if (!job.local) return;
  store('downloadFolder', job.local);
  enqueue(job);
}

// Like the Finder: an existing "photo.jpg" is kept and the new one becomes "photo 2.jpg".
const reserved = new Set();
function freeLocalPath(dir, name, folder) {
  const extension = folder ? '' : path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let number = 1; ; number++) {
    const candidate = path.join(dir, number === 1 ? name : `${stem} ${number}${extension}`);
    if (reserved.has(candidate) || fs.existsSync(candidate)) continue;
    reserved.add(candidate);
    return candidate;
  }
}

function enqueue(job) {
  // A finished panel starts clean with the next upload.
  if (!running) clearActivity();
  for (const row of job.rows) {
    row.status = 'waiting';
    row.icon = job.kind === 'upload' ? 'up' : 'down';
    row.hint = row.local || join(job.dir, row.name);
    addRow(row);
    transfers.push(row);
    setRow(row, 'waiting');
  }
  queue.push(job);
  renderTransfers();
  if (!running) work();
}

function addRow(row) {
  row.title = el('span', { className: 'name', title: row.hint }, icon(row.icon), row.name);
  row.bar = el('progress', { max: '100', 'aria-label': row.name });
  row.note = el('span', { className: 'note' });
  row.file = el('p', { className: 'file-now', hidden: true });
  row.problem = el('p', { className: 'problem', hidden: true });
  row.node = el('li', {}, row.title, row.bar, row.note, row.file, row.problem);
  $('transferList').append(row.node);
  $('transferList').scrollTop = $('transferList').scrollHeight;
}

// What the row is working on at this moment.
function setFile(row, file) {
  row.file.textContent = file;
  row.file.hidden = !file;
}

// Forgets what has finished.
function clearActivity() {
  transfers.length = 0;
  changes = changes.filter(row => row.status === 'uploading');
  $('transferList').replaceChildren(...changes.map(row => row.node));
  unseenError = false;
}

/* Activity panel */

let changes = []; // rows of the changes made on the server
let unseenError = false;
let shown = stored('activityOpen', null); // true, false, or null: only when there is something
const live = []; // last lines of the live log
let liveFrame = 0;

const panelOpen = () => shown ?? (transfers.length > 0 || changes.length > 0);

function showPanel(open) {
  shown = open;
  store('activityOpen', open);
  renderTransfers();
}

function tellLive(text) {
  live.push(`${new Date().toLocaleTimeString('ca')}  ${text}`);
  if (live.length > 1000) live.splice(0, live.length - 800);
  if (!liveFrame) liveFrame = requestAnimationFrame(renderLive);
}
function renderLive() {
  liveFrame = 0;
  const pre = $('liveLog');
  if (pre.hidden || $('transfers').hidden) return;
  // Follow the end, unless someone has scrolled up to read.
  const following = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 24;
  pre.textContent = live.join('\n');
  if (following) pre.scrollTop = pre.scrollHeight;
}
function showLive(open) {
  store('activityLive', open);
  $('liveLog').hidden = !open;
  $('btnLive').setAttribute('aria-pressed', String(open));
  renderLive();
  if (open) $('liveLog').scrollTop = $('liveLog').scrollHeight;
}

// Shows one change on the server while it runs, and keeps it in the history.
async function track({ label, sign, dir }, run) {
  const name = server;
  const row = { name: label, icon: sign, hint: `${name}  ${dir}`, change: true };
  if (changes.length >= 30) changes.shift().node.remove();
  changes.push(row);
  addRow(row);
  setRow(row, 'uploading');
  renderTransfers();
  tellLive(`${name}  ${dir}  ${label}`);
  let failure = null;
  try {
    return await run(config.profiles[name], file => { setFile(row, file); tellLive(`  ${file}`); });
  } catch (error) { failure = error; throw error; } finally {
    setRow(row, failure ? 'error' : 'done', { error: failure });
    const line = `${failure ? 'ERROR' : 'OK   '}  ${label}${failure ? `\n${failure.message || failure}` : ''}`;
    tellLive(line);
    const now = new Date();
    const file = path.join(LOGS_DIR, `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_changes.log`);
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      fs.appendFileSync(file, `${now.toLocaleTimeString('ca')}  ${name}  ${dir}\n          ${line}\n`);
    } catch { /* the change matters more */ }
    renderTransfers();
  }
}

function setRow(row, status, { percent = null, speed = '', error = null } = {}) {
  row.status = status;
  row.error = error;
  row.node.dataset.status = status;
  if (percent === null) row.bar.removeAttribute('value'); else row.bar.value = percent;
  if (status !== 'uploading') setFile(row, '');
  if (status === 'error' && !panelOpen()) unseenError = true;
  const down = row.job?.kind === 'download';
  const label = row.change ? { uploading: 'working', done: 'done' }[status] || status : { uploading: down ? 'downloading' : 'uploading', done: down ? 'downloaded' : 'uploaded' }[status] || status;
  row.note.textContent = status === 'uploading' && percent !== null ? `${percent} %  ${speed}` : t(`transfers.${label}`);
  row.problem.hidden = !error;
  if (error) {
    const kind = errorKind(error);
    row.problem.textContent = kind === 'generic' ? String(error.message || error) : explain(error);
  }
}

function summary() {
  const done = listed(transfers, 'done');
  if (running) {
    const down = running.kind === 'download';
    return t(down ? 'transfers.runningDown' : 'transfers.runningUp', { count: transfers.length, done: done.length, path: down ? running.local : running.dir });
  }
  const change = changes.findLast(row => row.status === 'uploading');
  if (change) return change.name;
  if (!transfers.length) return t('activity.title');
  const parts = [];
  const up = done.filter(row => row.job.kind === 'upload').length;
  const failed = listed(transfers, 'error').length + listed(transfers, 'cancelled').length;
  if (up) parts.push(t('transfers.doneUp', { count: up }));
  if (done.length - up) parts.push(t('transfers.doneDown', { count: done.length - up }));
  if (failed) parts.push(t('transfers.failed', { count: failed }));
  return parts.join(', ');
}

function renderTransfers() {
  const open = panelOpen();
  const wasHidden = $('transfers').hidden;
  $('transfers').hidden = !open;
  if (open) unseenError = false;
  if (open && wasHidden) renderLive();
  $('btnActivity').setAttribute('aria-expanded', String(open));
  const active = [...transfers, ...changes].filter(row => ['uploading', 'waiting'].includes(row.status)).length;
  $('activityBadge').hidden = !active && !unseenError;
  $('activityBadge').textContent = active || '!';
  $('activityBadge').title = t(active ? 'activity.running' : 'activity.error', { count: active });
  $('transfersTitle').textContent = summary();
  $('btnCancel').hidden = !running;
  $('btnClear').hidden = Boolean(running) || !(transfers.length || changes.length);
  $('btnReveal').hidden = Boolean(running) || !listed(transfers, 'done').some(row => row.job.kind === 'download');
  $('btnRetry').hidden = Boolean(running) || !transfers.some(row => ['error', 'cancelled'].includes(row.status));
}

function log(line) {
  tellLive(line);
  try { fs.appendFileSync(logFile, `${new Date().toLocaleTimeString('ca')}  ${line}\n`); } catch { /* the upload matters more */ }
}
function startLog(job) {
  const now = new Date();
  const stamp = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  logFile = path.join(LOGS_DIR, `${stamp}_${job.kind}.log`);
  try { fs.mkdirSync(LOGS_DIR, { recursive: true }); } catch { /* reported by the empty history */ }
  const remote = `${job.profile.user}@${job.profile.host}:${job.dir}`;
  log(job.kind === 'upload' ? `${job.server}  → ${remote}` : `${job.server}  ${remote} → ${job.local}`);
}

async function work() {
  while (queue.length) {
    const job = running = queue.shift();
    ipcRenderer.send('uploads-running', { message: t('close.message'), detail: t('close.detail'), stay: t('close.stay'), leave: t('close.leave') });
    transport.beginBatch();
    startLog(job);
    renderTransfers();
    try {
      const target = job.kind === 'upload' ? await transport.ensureRemoteDir(job.profile, job.dir) : null;
      await transport.runPool(job.rows, MAX_PARALLEL, async row => {
        setRow(row, 'uploading');
        const progress = ({ file, percent, speed }) => {
          if (file) {
            if (row.folder) { setFile(row, file); tellLive(`  ${row.name}/${file}`); }
            return;
          }
          if (row.status === 'uploading') setRow(row, 'uploading', { percent, speed });
        };
        tellLive(`${job.kind === 'upload' ? '↑' : '↓'}  ${row.name}`);
        try {
          if (job.kind === 'download') {
            row.local = freeLocalPath(job.local, row.name, row.folder);
            await transport.download(job.profile, job.dir, row.name, row.folder, row.local, row.name, progress);
            setRow(row, 'done');
            log(`OK     ${row.local}`);
            return renderTransfers();
          }
          await (row.folder ? transport.uploadFolder : transport.uploadFile)(job.profile, row.local, target, row.name, progress);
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
    reserved.clear();
    if (job.kind === 'upload' && server === job.server && view.path === job.dir && view.state === 'ready') openFolder(job.dir, { refresh: true });
  }
  running = null;
  ipcRenderer.send('uploads-running', null);
  renderTransfers();
  announce(summary());
}

function finishWithError(row, error) {
  const cancelled = errorKind(error) === 'cancelled';
  setRow(row, cancelled ? 'cancelled' : 'error', { error: cancelled ? null : error });
  log(`${cancelled ? 'STOP ' : 'ERROR'}  ${row.local || row.name}${cancelled ? '' : `\n${error.message || error}`}`);
}

/* Configuration */

function readConfig() {
  config = null;
  configError = null;
  try { config = check(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')), { allowEmpty: true }); } catch (error) {
    if (error.code !== 'ENOENT') configError = error;
  }
}

/* Settings */

const FIELDS = ['name', 'host', 'port', 'user', 'identityFile', 'remoteDirDefault', 'remoteRoots', 'knownHosts'];
let editing = null; // name of the server in the form, '' for a new one
let original = ''; // form contents when it was opened

const field = name => $('serverForm').elements[name];
const formState = () => JSON.stringify(FIELDS.map(name => field(name).value));
const lines = text => text.split('\n').map(line => line.trim()).filter(Boolean);

function settingsNote(text, { error = false, command = null } = {}) {
  $('settingsNote').replaceChildren(text, ...(command ? [el('code', {}, command)] : []));
  $('settingsNote').classList.toggle('form-error', error);
}

async function discardEdits() {
  if (editing === null || formState() === original) return true;
  return confirm({ title: t('settings.discardTitle'), body: t('settings.discardBody'), names: [], action: t('settings.discard') });
}

function renderSettings() {
  $('settingsServers').replaceChildren(...Object.keys(config?.profiles ?? {}).map(name => el('li', {}, el('button', {
    type: 'button', 'aria-current': name === editing ? 'true' : null,
    onclick: async () => { if (await discardEdits()) editServer(name); },
  }, name))));
  $('serverForm').hidden = editing === null;
  $('sshPicker').hidden = true;
}

function editServer(name) {
  editing = name;
  const profile = name ? config.profiles[name] : {};
  for (const key of FIELDS) field(key).value = profile[key] ?? '';
  field('name').value = name;
  field('port').value = profile.port ?? 22;
  field('remoteRoots').value = name ? placesOf(name).join('\n') : '';
  original = formState();
  settingsNote('');
  $('btnServerDelete').hidden = !name;
  renderSettings();
  if (!name) field('name').focus();
}

// The profile as typed, keeping whatever else the file says about it.
function typedProfile() {
  const profile = { type: 'ssh', ...(editing ? config.profiles[editing] : {}) };
  for (const key of ['host', 'user', 'identityFile', 'knownHosts', 'remoteDirDefault']) {
    const value = field(key).value.trim();
    if (value) profile[key] = value; else delete profile[key];
  }
  profile.port = Number(field('port').value);
  profile.remoteRoots = lines(field('remoteRoots').value);
  sshArgs(profile);
  for (const folder of [...profile.remoteRoots, ...(profile.remoteDirDefault ? [profile.remoteDirDefault] : [])]) {
    try { remotePath(folder); } catch { throw Object.assign(new Error(folder), { folder }); }
  }
  return profile;
}
function typedError(error) {
  settingsNote(error.folder ? t('settings.badFolder', { path: error.folder }) : t('settings.badServer'), { error: true });
}

async function saveConfig(next) {
  await ipcRenderer.invoke('save-config', next);
  config = next;
  configError = null;
}

async function saveServer() {
  const name = field('name').value.trim();
  const previous = editing;
  if (!name || (name !== previous && config?.profiles[name])) return settingsNote(t(name ? 'settings.nameTaken' : 'settings.nameNeeded'), { error: true });
  if (previous && name !== previous && busy(previous)) return settingsNote(t('change.inUse'), { error: true });
  let profile;
  try { profile = typedProfile(); } catch (error) { return typedError(error); }
  const list = Object.entries(config?.profiles ?? {}).map(entry => (entry[0] === previous ? [name, profile] : entry));
  if (!previous) list.push([name, profile]);
  const next = { version: 1, ...config, profiles: Object.fromEntries(list) };
  if (next.defaultProfile === previous || !next.defaultProfile) next.defaultProfile = name;
  try { await saveConfig(next); } catch (error) { return settingsNote(explain(error), { error: true }); }
  forget(previous || name, previous && previous !== name ? name : null);
  editServer(name);
  settingsNote(t('settings.saved'));
  settingsChanged = name;
}

// The form now holds the sidebar folders, so drop the ones kept apart. A renamed server keeps its last folder.
function forget(name, newName = null) {
  const places = stored('remoteRootsByProfile', {});
  delete places[name];
  store('remoteRootsByProfile', places);
  delete connection[name];
  delete lastSeen[name];
  if (newName === null) return;
  if (isOff(name)) setOff(newName, true);
  setOff(name, false);
  const folders = stored('lastFolder', {});
  if (folders[name]) folders[newName] = folders[name];
  delete folders[name];
  store('lastFolder', folders);
  if (server === name) server = null;
}

async function deleteServer() {
  const name = editing;
  if (busy(name)) return settingsNote(t('change.inUse'), { error: true });
  if (!await confirm({ title: t('settings.deleteTitle', { name }), body: t('settings.deleteBody'), names: [], action: t('settings.delete'), danger: true })) return;
  const next = { ...config, profiles: Object.fromEntries(Object.entries(config.profiles).filter(([key]) => key !== name)) };
  if (next.defaultProfile === name) delete next.defaultProfile;
  try { await saveConfig(next); } catch (error) { return settingsNote(explain(error), { error: true }); }
  forget(name);
  const folders = stored('lastFolder', {});
  delete folders[name];
  store('lastFolder', folders);
  setOff(name, false);
  if (server === name) server = null;
  settingsChanged = true;
  editing = null;
  renderSettings();
}

async function testServer() {
  let profile;
  try { profile = typedProfile(); } catch (error) { return typedError(error); }
  const before = formState();
  $('btnServerTest').disabled = true;
  settingsNote(t('servers.connecting'));
  let result = [t('settings.testOk')];
  try { await transport.test(profile); } catch (error) {
    result = [explain(error), { error: true, command: errorKind(error) === 'hostKey' ? hostCommand(profile) : null }];
  }
  $('btnServerTest').disabled = false;
  if (before === formState()) settingsNote(...result); else settingsNote('');
}

async function importFile() {
  if (!await discardEdits()) return;
  let names;
  try { names = await ipcRenderer.invoke('import-config'); } catch {
    editing = null;
    openSettings();
    return settingsNote(t('settings.badFile'), { error: true });
  }
  if (!names) return;
  for (const name of names) forget(name);
  readConfig();
  settingsChanged = true;
  if ($('settingsDialog').open) { editing = null; renderSettings(); settingsNote(t('settings.imported', { count: names.length })); }
  else applySettings();
  announce(t('settings.imported', { count: names.length }));
}

async function pickSshHosts() {
  if (!await discardEdits()) return;
  openSettings();
  editing = null;
  renderSettings();
  settingsNote('');
  const hosts = (await sshHosts()).filter(host => !config?.profiles[host.name]);
  $('sshPicker').hidden = false;
  $('sshText').textContent = t(hosts.length ? 'settings.sshPick' : 'settings.sshNone');
  $('btnSshAdd').hidden = !hosts.length;
  $('sshList').replaceChildren(...hosts.map(host => el('li', {}, el('label', {},
    el('input', { type: 'checkbox', value: host.name }), el('span', {}, host.name, el('small', {}, `${host.profile.user}@${host.address}`))))));
  $('sshPicker').onsubmit = async event => {
    event.preventDefault();
    const wanted = new Set(Array.from($('sshList').querySelectorAll(':checked'), box => box.value));
    const added = hosts.filter(host => wanted.has(host.name));
    if (!added.length) return;
    try {
      await saveConfig({ version: 1, ...config, profiles: { ...config?.profiles, ...Object.fromEntries(added.map(host => [host.name, host.profile])) } });
    } catch (error) { return settingsNote(explain(error), { error: true }); }
    settingsChanged = settingsChanged || true;
    editServer(added[0].name);
    settingsNote(t('settings.imported', { count: added.length }));
  };
}

let settingsChanged = null; // name of the server to open on closing, or true
function openSettings() {
  if ($('settingsDialog').open) return;
  settingsChanged = null;
  editing = null;
  settingsNote('');
  renderSettings();
  $('settingsDialog').showModal();
}
function applySettings() {
  const names = Object.keys(config?.profiles ?? {});
  const wanted = [settingsChanged, server, stored('lastServer')].find(name => names.includes(name)) || names[0];
  settingsChanged = null;
  if (wanted) return isOff(wanted) ? showOff(wanted) : openServer(wanted);
  server = null;
  visit++;
  view = { state: 'none' };
  render();
}
async function closeSettings() {
  if (!await discardEdits()) return;
  editing = null;
  $('settingsDialog').close();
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
    const day = name.match(/^(\d{4})(\d\d)(\d\d)_changes/);
    const label = day ? t('history.changes', { date: new Date(day[1], day[2] - 1, day[3]).toLocaleDateString(language, { dateStyle: 'medium' }) }) : m ? new Date(m[1], m[2] - 1, m[3], m[4], m[5], m[6]).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' }) : name;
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
  for (const node of document.querySelectorAll('[data-i18n-title]')) node.title = t(node.dataset.i18nTitle);
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
  for (const node of document.querySelectorAll('[data-i18n-description]')) node.setAttribute('aria-description', t(node.dataset.i18nDescription));
  for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel));
  for (const row of [...transfers, ...changes]) if (row.status !== 'uploading') setRow(row, row.status, { error: row.error });
  renderTransfers();
}

/* Events */

$('language').addEventListener('change', event => {
  language = event.target.value;
  store('language', language);
  applyLanguage();
  notice = null;
  render();
});
$('btnSettings').addEventListener('click', () => { openSettings(); if (server) editServer(server); });
$('btnSettingsClose').addEventListener('click', closeSettings);
$('settingsDialog').addEventListener('cancel', event => { event.preventDefault(); closeSettings(); });
$('settingsDialog').addEventListener('close', () => { if (settingsChanged) applySettings(); });
$('btnServerAdd').addEventListener('click', async () => { if (await discardEdits()) editServer(''); });
$('btnImportFile').addEventListener('click', importFile);
$('btnImportSsh').addEventListener('click', pickSshHosts);
$('serverForm').addEventListener('submit', event => { event.preventDefault(); saveServer(); });
$('btnServerTest').addEventListener('click', testServer);
$('btnServerDelete').addEventListener('click', deleteServer);
for (const [button, name] of [['btnPickKey', 'identityFile'], ['btnPickKnownHosts', 'knownHosts']]) {
  $(button).addEventListener('click', async () => {
    const file = await ipcRenderer.invoke('pick-ssh-file');
    if (file) field(name).value = file.startsWith(`${os.homedir()}/`) ? `~${file.slice(os.homedir().length)}` : file;
  });
}
$('btnHistory').addEventListener('click', openHistory);
$('btnLogsFolder').addEventListener('click', () => ipcRenderer.invoke('open-logs-folder'));

$('btnBack').addEventListener('click', () => travel(back, forward));
$('btnForward').addEventListener('click', () => travel(forward, back));
$('btnUp').addEventListener('click', goUp);
new ResizeObserver(() => { if (server && view.path && !$('crumbs').querySelector(':popover-open')) renderCrumbs(); }).observe($('navLine'));

$('list').addEventListener('command', event => { if (event.command === '--sort') sortBy(event.source.closest('th').dataset.sort); });
$('listBody').addEventListener('click', event => {
  const name = event.target.closest('tr')?.dataset.name;
  if (event.shiftKey && anchor !== null) return selectRange(name);
  if (!event.metaKey && !event.ctrlKey) return select([name], { focus: name });
  const names = new Set(selection);
  if (!names.delete(name)) names.add(name);
  select(names, { focus: name });
});
$('listBody').addEventListener('dblclick', event => {
  const name = event.target.closest('tr').dataset.name;
  if (entryOf(name)?.dir) openFolder(join(view.path, name));
});
$('content').addEventListener('click', event => {
  if (!event.target.closest('table, button, details, code') && selection.size) select([]);
});
$('listBody').addEventListener('contextmenu', event => {
  event.preventDefault();
  const name = event.target.closest('tr').dataset.name;
  if (!selection.has(name)) select([name], { focus: name });
  ipcRenderer.send('context-menu', [
    entryOf(name).dir && selection.size === 1 && { id: 'open', label: t('list.open') },
    { id: 'download', label: t('list.download') },
    { type: 'separator' },
    { id: 'rename', label: t('list.rename'), enabled: !$('btnRename').disabled },
    { id: 'move', label: t('list.move'), enabled: !working },
    { type: 'separator' },
    { id: 'delete', label: t('list.delete'), enabled: !working },
  ].filter(Boolean));
});
ipcRenderer.on('context-action', (_event, id) => {
  if (id === 'open') openFolder(join(view.path, [...selection][0]));
  else ({ download, rename: startRename, move: openMove, delete: deleteSelection })[id]?.();
});
$('listBody').addEventListener('dragstart', event => {
  const name = event.target.closest('tr')?.dataset.name;
  if (!selection.has(name)) select([name], { focus: name });
  dragged = { dir: view.path, names: [...selection] };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('application/x-server-entries', '');
});
window.addEventListener('dragend', () => { dragged = null; });

$('listBody').addEventListener('keydown', event => {
  const names = visibleNames();
  const at = names.indexOf(cursor ?? names[0]);
  const command = event.metaKey || event.ctrlKey;
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (command && event.key === 'ArrowDown' && selection.size === 1 && entryOf([...selection][0]).dir) openFolder(join(view.path, [...selection][0]));
  else if (command && step) return;
  else if (step || event.key === 'Home' || event.key === 'End') {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? names.length - 1
      : selection.size ? Math.min(names.length - 1, Math.max(0, at + step)) : at;
    if (event.shiftKey) selectRange(names[next]); else select([names[next]], { focus: names[next] });
  } else if (event.key === ' ') select([names[at]], { focus: names[at] });
  else if (event.key === 'Enter') startRename();
  else if (event.key === 'Escape') select([]);
  else if (event.key === 'Delete' || (command && event.key === 'Backspace')) deleteSelection();
  else return;
  event.preventDefault();
});
window.addEventListener('keydown', event => {
  if (!event.metaKey || event.defaultPrevented || !server || document.querySelector('dialog[open]') || event.target.matches('input')) return;
  const action = {
    '[': () => travel(back, forward), ']': () => travel(forward, back), ArrowUp: goUp, r: reload,
    a: () => { if (!$('list').hidden) select(visibleNames(), { focus: cursor ?? visibleNames()[0] }); },
  }[event.key];
  if (!action) return;
  event.preventDefault();
  action();
});

$('btnDownload').addEventListener('click', download);
$('btnRename').addEventListener('click', startRename);
$('btnMove').addEventListener('click', openMove);
$('btnDelete').addEventListener('click', deleteSelection);
$('btnUndo').addEventListener('click', () => notice?.undo?.());
$('btnMoveUp').addEventListener('click', () => browseMove(parentOf(moving.at)));
$('btnMoveCancel').addEventListener('click', () => $('moveDialog').close());
$('btnMoveHere').addEventListener('click', () => {
  $('moveDialog').close();
  moveTo(moving.at, moving.names, moving.dir);
});

/* Edges that can be dragged: sidebar, columns and activity panel */

// begin() is called when a drag starts and returns what to do for each distance moved.
function adjustable(node, { axis = 'x', begin, end, reset }) {
  const at = event => (axis === 'x' ? event.clientX : event.clientY);
  node.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.stopPropagation();
    node.setPointerCapture(event.pointerId);
    const from = at(event), apply = begin();
    const move = moved => apply(at(moved) - from);
    node.addEventListener('pointermove', move);
    node.addEventListener('lostpointercapture', () => { node.removeEventListener('pointermove', move); end(); }, { once: true });
  });
  node.addEventListener('dblclick', event => { event.stopPropagation(); reset(); end(); });
  node.addEventListener('keydown', event => {
    const distance = { x: { ArrowLeft: -16, ArrowRight: 16 }, y: { ArrowUp: -16, ArrowDown: 16 } }[axis][event.key];
    if (!distance || event.metaKey) return;
    event.preventDefault();
    begin()(distance);
    end();
  });
}
const between = (min, value, max) => Math.round(Math.max(min, Math.min(max, value)));

let sidebarWidth;
function setSidebar(width) {
  sidebarWidth = between(170, width, Math.max(170, Math.min(440, window.innerWidth * 0.4)));
  document.documentElement.style.setProperty('--sidebar', `${sidebarWidth}px`);
  $('splitter').setAttribute('aria-valuenow', sidebarWidth);
}
setSidebar(stored('sidebarWidth', 232));
adjustable($('splitter'), {
  begin: () => { const from = sidebarWidth; return distance => setSidebar(from + distance); },
  end: () => store('sidebarWidth', sidebarWidth),
  reset: () => setSidebar(232),
});

let panelHeight;
function setPanel(height) {
  panelHeight = between(110, height, Math.max(110, window.innerHeight * 0.6));
  document.documentElement.style.setProperty('--activity', `${panelHeight}px`);
  $('activitySplitter').setAttribute('aria-valuenow', panelHeight);
}
setPanel(stored('activityHeight', 180));
adjustable($('activitySplitter'), {
  axis: 'y',
  begin: () => { const from = panelHeight; return distance => setPanel(from - distance); },
  end: () => store('activityHeight', panelHeight),
  reset: () => setPanel(180),
});

const COLUMNS = { mtime: 190, size: 96, kind: 96 };
const NAME_MIN = 140, COLUMN_MIN = 56;
let columns = { ...COLUMNS, ...stored('columns', {}) };
// The name column takes what the others leave, and they give way when the window is narrow.
function applyColumns() {
  const headers = Array.from($('list').tHead.rows[0].cells).slice(1).filter(header => header.offsetParent);
  const total = headers.reduce((sum, header) => sum + columns[header.dataset.sort], 0);
  const scale = Math.min(1, Math.max(0, $('list').clientWidth - NAME_MIN) / (total || 1));
  for (const header of headers) $('list').style.setProperty(`--${header.dataset.sort}`, `${Math.floor(columns[header.dataset.sort] * scale)}px`);
}
new ResizeObserver(() => { if (!$('list').hidden) applyColumns(); }).observe($('list'));
for (const edge of $('list').querySelectorAll('.column-edge')) {
  const header = edge.closest('th');
  edge.addEventListener('click', event => event.stopPropagation());
  adjustable(edge, {
    begin: () => {
      // The edge sits between two columns: one gets what the other loses.
      const left = header.previousElementSibling, key = header.dataset.sort, leftKey = left.dataset.sort;
      const right = header.offsetWidth, before = left.offsetWidth;
      for (const cell of $('list').tHead.rows[0].cells) if (cell.offsetParent && cell.dataset.sort in columns) columns[cell.dataset.sort] = cell.offsetWidth;
      return distance => {
        const moved = between((leftKey === 'name' ? NAME_MIN : COLUMN_MIN) - before, distance, right - COLUMN_MIN);
        columns[key] = right - moved;
        if (leftKey !== 'name') columns[leftKey] = before + moved;
        edge.setAttribute('aria-valuenow', columns[key]);
        applyColumns();
      };
    },
    end: () => store('columns', columns),
    reset: () => { columns = { ...COLUMNS }; applyColumns(); },
  });
}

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
    await track({ sign: 'folder-new', label: t('op.newFolder', { name }), dir: view.path }, profile => transport.ensureRemoteDir(profile, target, { standalone: true }));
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
$('btnReveal').addEventListener('click', () => ipcRenderer.send('reveal', listed(transfers, 'done').filter(row => row.job.kind === 'download').pop().local));
$('btnClear').addEventListener('click', () => { clearActivity(); renderTransfers(); });
$('btnActivity').addEventListener('click', () => showPanel(!panelOpen()));
$('btnHide').addEventListener('click', () => { showPanel(false); $('btnActivity').focus(); });
$('btnLive').addEventListener('click', () => showLive($('liveLog').hidden));
$('btnRetry').addEventListener('click', () => {
  const jobs = new Map();
  for (const row of transfers.filter(row => ['error', 'cancelled'].includes(row.status))) {
    const { job, local, name, folder } = row;
    if (!jobs.has(job)) jobs.set(job, { ...job, rows: [] });
    jobs.get(job).rows.push({ local: job.kind === 'upload' ? local : undefined, name, folder, job: jobs.get(job) });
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

showLive(stored('activityLive', false));
applyLanguage();
readConfig();
settingsChanged = stored('lastServer', config?.defaultProfile);
applySettings();
