import * as thumbs from './thumbs.js';
import * as player from './player.js';

const $ = (selector) => document.querySelector(selector);
const crumbs = $('#crumbs');
const folderList = $('#folders');
const videoList = $('#videos');
const notice = $('#notice');
const playAll = $('#play-all');

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

let folder = null; // path being shown
let videos = []; // in the order shown
let cards = new Map(); // video -> <li>
let order = readOrder();

function readOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem('order'));
    if (['name', 'date', 'random'].includes(saved?.by)) return saved;
  } catch { /* fall through */ }
  return { by: 'name', reverse: false };
}

export function displayName(name) {
  return name.replace(/\.[^.]+$/, '');
}

export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const linkTo = (path) => `#/${path.split('/').map(encodeURIComponent).join('/')}`;

function folderFromUrl() {
  try {
    return location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent).join('/');
  } catch {
    return '';
  }
}

async function showFolder(path) {
  folder = path;
  thumbs.clear();
  videos = [];
  cards = new Map();
  folderList.replaceChildren();
  videoList.replaceChildren();
  playAll.disabled = true;
  notice.textContent = 'Opening folder';
  renderCrumbs(path);
  window.scrollTo(0, 0);

  let data;
  try {
    const res = await fetch(`/api/list?path=${encodeURIComponent(path)}`);
    if (res.status === 401) location.reload(); // the server restarted: ask for the password again
    data = await res.json();
    if (!res.ok) throw new Error(res.status === 404 ? 'This folder no longer exists.' : `${data.error}.`);
  } catch (err) {
    if (folder === path) {
      notice.textContent = err instanceof TypeError ? 'The server cannot be reached. Reload to try again.' : err.message;
    }
    return;
  }
  if (folder !== path) return; // moved on while loading

  data.folders.sort((a, b) => byName(a.name, b.name));
  folderList.append(...data.folders.map((f) => element('li', {},
    element('a', { href: linkTo(f.path), textContent: f.name, dir: 'auto' }))));

  videos = data.videos;
  for (const item of videos) cards.set(item, createCard(item));
  sortVideos();
  playAll.disabled = !videos.length;
  notice.textContent = videos.length ? ''
    : data.folders.length ? 'Pick a folder to see its videos.'
      : 'This folder has no videos. Add some on the NAS, then reload.';

  // Queue in the order shown, so the background work follows the page too
  for (const item of videos) loadThumb(item);
  thumbs.start();
}

function renderCrumbs(path) {
  const parts = path ? path.split('/') : [];
  const links = ['Videos', ...parts].map((name, i, all) => (i === all.length - 1
    ? element('h1', { textContent: name, dir: 'auto' })
    : element('a', { href: linkTo(parts.slice(0, i).join('/')), textContent: name, dir: 'auto' })));
  crumbs.replaceChildren(...links);
  document.title = parts.at(-1) || 'Videos';
}

function createCard(item) {
  const button = element('button', { type: 'button', title: item.name },
    element('span', { className: 'thumb' }, icon('play')),
    element('span', { className: 'name', textContent: displayName(item.name), dir: 'auto' }),
    element('span', { className: 'date', textContent: dateFormat.format(item.mtime) }));
  button.addEventListener('click', () => openPlayer([item], 0, false));
  return element('li', {}, button);
}

function loadThumb(item) {
  const card = cards.get(item);
  const url = `/api/thumb?path=${encodeURIComponent(item.path)}&v=${item.mtime}-${item.size}`;
  thumbs.add(card, url, (src, duration) => {
    const box = card.querySelector('.thumb');
    box.prepend(element('img', { src, alt: '' }));
    if (duration) box.append(element('span', { className: 'length', textContent: formatTime(duration) }));
  }, () => markDamaged(item));
}

// Found while making thumbnails, so playing a good file never waits for this check.
function markDamaged(item) {
  item.damaged = true; // the player skips these, also when it is already playing the list
  const button = cards.get(item).querySelector('button');
  button.disabled = true;
  button.querySelector('.thumb').append(element('span', { className: 'damaged', textContent: 'Damaged file' }));
  playAll.disabled = videos.every((v) => v.damaged);
}

function sortVideos() {
  if (order.by === 'random') {
    for (let i = videos.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [videos[i], videos[j]] = [videos[j], videos[i]];
    }
  } else {
    const compare = order.by === 'date'
      ? (a, b) => b.mtime - a.mtime || byName(a.name, b.name) // newest first
      : (a, b) => byName(a.name, b.name);
    videos.sort(compare);
    if (order.reverse) videos.reverse();
  }
  videoList.replaceChildren(...videos.map((item) => cards.get(item)));
  renderSort();
}

function renderSort() {
  const hints = {
    name: ['Name', 'A to Z', 'Z to A'],
    date: ['Date', 'Newest first', 'Oldest first'],
    random: ['Random', 'Shuffles again on every press'],
  };
  for (const button of document.querySelectorAll('[data-sort]')) {
    const by = button.dataset.sort;
    const active = by === order.by;
    const [label, normal, reversed] = hints[by];
    button.setAttribute('aria-pressed', active);
    button.title = active && order.reverse ? reversed : normal;
    button.textContent = active && by !== 'random' ? `${label} ${order.reverse ? '↑' : '↓'}` : label;
  }
}

$('.sort').addEventListener('click', (e) => {
  const by = e.target.closest('[data-sort]')?.dataset.sort;
  if (!by) return;
  // Pressing the active order again flips it; Random always draws a new order
  order = { by, reverse: by === order.by && by !== 'random' ? !order.reverse : false };
  localStorage.setItem('order', JSON.stringify(order));
  sortVideos();
});

playAll.addEventListener('click', () => openPlayer(videos.filter((v) => !v.damaged), 0, true));

function openPlayer(items, at, all) {
  history.pushState({ player: true }, '');
  thumbs.setLimit(1); // leave more of the NAS to the video
  player.open(items, at, { all, closed: () => thumbs.setLimit(2) });
}

window.addEventListener('popstate', () => {
  if (!history.state?.player) player.close();
  const path = folderFromUrl();
  if (path !== folder) showFolder(path);
});

if (history.state?.player) history.replaceState(null, '');
renderSort();
showFolder(folderFromUrl());
