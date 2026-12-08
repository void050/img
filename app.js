'use strict';

const MODEL = 'openai/gpt-image-2.6-sunburst';
const API = 'https://openrouter.ai/api/v1';
const LIMIT = 100 * 1024 * 1024; // 100 MB for stored images
const LS = { key: 'ig_api_key', settings: 'ig_settings', current: 'ig_current' };

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const fmtMB = (b) => (b / 1048576).toFixed(1);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(c));
  }
  return el;
}

let toastTimer;
function toast(msg, ms = 3000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type });
}

async function imageDims(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const d = { w: bmp.width, h: bmp.height };
    bmp.close && bmp.close();
    return d;
  } catch {
    return {};
  }
}

async function makeMeta(blob) {
  return { id: uid(), size: blob.size, type: blob.type || 'image/png', ...(await imageDims(blob)) };
}

// Downscale big uploads so they don't eat storage and request size.
async function prepareUpload(file) {
  const MAX_SIDE = 2048;
  if (file.size < 3 * 1024 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close && bmp.close();
    const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    return out || file;
  } catch {
    return file;
  }
}

/* ---------- IndexedDB ---------- */
let db;
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const store = (name, mode = 'readonly') => db.transaction(name, mode).objectStore(name);

function openDB() {
  const r = indexedDB.open('imagegen', 1);
  r.onupgradeneeded = () => {
    const d = r.result;
    d.createObjectStore('chats', { keyPath: 'id' });
    d.createObjectStore('images', { keyPath: 'id' }).createIndex('chatId', 'chatId');
  };
  return req(r);
}
const dbPutChat = (c) => req(store('chats', 'readwrite').put(c));
const dbPutImage = (rec) => req(store('images', 'readwrite').put(rec));
const dbGetImage = (id) => req(store('images').get(id));
function dbDeleteChat(id) {
  return new Promise((res, rej) => {
    const t = db.transaction(['chats', 'images'], 'readwrite');
    t.objectStore('chats').delete(id);
    const cur = t.objectStore('images').index('chatId').openKeyCursor(IDBKeyRange.only(id));
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) { t.objectStore('images').delete(c.primaryKey); c.continue(); }
    };
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });
}

/* ---------- state ---------- */
let chats = [];
let current = null;
let attachments = []; // { meta, ref: bool, blob?, url }
const urlCache = new Map(); // imageId -> Promise<objectURL|null>
const settings = Object.assign({ aspect_ratio: 'auto', quality: 'auto', n: '1' },
  JSON.parse(localStorage.getItem(LS.settings) || '{}'));

const getKey = () => localStorage.getItem(LS.key);

function imgURL(id) {
  if (!urlCache.has(id)) {
    urlCache.set(id, dbGetImage(id).then((rec) => (rec ? URL.createObjectURL(rec.blob) : null)));
  }
  return urlCache.get(id);
}
function forgetImages(chat) {
  for (const m of chat.messages) for (const i of m.images || []) {
    const p = urlCache.get(i.id);
    if (p) { p.then((u) => u && URL.revokeObjectURL(u)); urlCache.delete(i.id); }
  }
}

function chatSize(c) {
  const seen = new Set();
  let s = 0;
  for (const m of c.messages) for (const i of m.images || []) {
    if (!seen.has(i.id)) { seen.add(i.id); s += i.size || 0; }
  }
  return s;
}
const totalSize = () => chats.reduce((a, c) => a + chatSize(c), 0);
const isBusy = (c) => c.messages.some((m) => m.pending);

async function enforceLimit(keepId) {
  let total = totalSize();
  if (total <= LIMIT) return;
  const oldest = [...chats].sort((a, b) => a.updated - b.updated);
  let removed = 0;
  for (const c of oldest) {
    if (total <= LIMIT) break;
    if (c.id === keepId || isBusy(c)) continue;
    total -= chatSize(c);
    await removeChat(c.id);
    removed++;
  }
  if (removed) toast(`Лимит 100 МБ: удалено старых чатов — ${removed}`, 4000);
  if (total > LIMIT) toast('Превышен лимит 100 МБ. Удалите ненужные чаты.', 5000);
}

/* ---------- sidebar ---------- */
function openSidebar(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#overlay').hidden = !open;
}

function renderList() {
  const list = $('#chatList');
  chats.sort((a, b) => b.updated - a.updated);
  list.replaceChildren(
    ...(chats.length ? chats.map((c) =>
      h('div', { class: 'chat-item' + (c === current ? ' active' : ''), onclick: () => { selectChat(c); openSidebar(false); } },
        h('span', { class: 'name', text: c.title }),
        h('button', {
          class: 'icon-btn', 'aria-label': 'Удалить чат',
          onclick: (e) => { e.stopPropagation(); if (confirm(`Удалить чат «${c.title}»?`)) removeChat(c.id); },
        }, '✕'))) : [h('div', { class: 'empty', text: 'Чатов пока нет' })])
  );
  const used = totalSize();
  $('#usage').replaceChildren(
    `Хранилище: ${fmtMB(used)} / 100 МБ`,
    h('div', { class: 'bar' }, h('i', { style: `width:${Math.min(100, (used / LIMIT) * 100)}%` }))
  );
}

function selectChat(chat) {
  current = chat;
  if (chat) localStorage.setItem(LS.current, chat.id);
  else localStorage.removeItem(LS.current);
  clearAttachments();
  renderList();
  renderChat();
}

async function removeChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c) return;
  chats = chats.filter((x) => x !== c);
  forgetImages(c);
  await dbDeleteChat(id);
  if (current === c) selectChat(null);
  else renderList();
}

/* ---------- chat rendering ---------- */
const box = () => $('#messages');
const scrollBottom = () => { const b = box(); b.scrollTop = b.scrollHeight; };

function renderChat() {
  $('#chatTitle').textContent = current ? current.title : 'Новый чат';
  const b = box();
  if (!current || !current.messages.length) {
    b.replaceChildren(h('div', { class: 'welcome' },
      h('h2', { text: 'GPT Image 2.6 Sunburst' }),
      h('p', { text: 'Опишите, что нарисовать. Можно прикрепить свои фото или выбрать картинки из чата («В запрос»), чтобы отредактировать или использовать их как референс.' })));
    return;
  }
  b.replaceChildren(...current.messages.map(renderMsg));
  scrollBottom();
}

function refreshMsg(chat, m) {
  if (chat !== current) return;
  const el = box().querySelector(`[data-id="${m.id}"]`);
  if (el) el.replaceWith(renderMsg(m));
  else box().append(renderMsg(m));
  scrollBottom();
}

function imageEl(meta, withActions) {
  const img = h('img', { alt: '' });
  if (meta.w && meta.h) img.style.aspectRatio = `${meta.w} / ${meta.h}`;
  imgURL(meta.id).then((u) => { if (u) img.src = u; else img.classList.add('missing'); });
  img.onclick = () => openViewer(meta);
  if (!withActions) return img;
  return h('figure', { class: 'gen' }, img,
    h('div', { class: 'actions' },
      h('button', { class: 'btn small', onclick: () => download(meta) }, '⬇ Скачать'),
      h('button', { class: 'btn small', onclick: () => useImage(meta) }, '＋ В запрос')));
}

function renderMsg(m) {
  const imgs = m.images || [];
  if (m.role === 'user') {
    return h('div', { class: 'msg user', 'data-id': m.id },
      imgs.length ? h('div', { class: 'imgs thumbs' }, imgs.map((i) => imageEl(i, false))) : null,
      h('div', { class: 'text', text: m.text }));
  }
  return h('div', { class: 'msg bot', 'data-id': m.id },
    m.pending ? h('div', { class: 'pending' }, h('span', { class: 'spinner' }),
      h('span', { class: 'elapsed', 'data-start': m.started }, 'Генерация…')) : null,
    m.error ? h('div', { class: 'error', text: m.error }) : null,
    m.error ? h('button', { class: 'btn small', onclick: () => retry(m) }, '↻ Повторить') : null,
    imgs.length ? h('div', { class: 'imgs' + (imgs.length > 1 ? ' multi' : '') }, imgs.map((i) => imageEl(i, true))) : null,
    m.cost != null ? h('div', { class: 'meta', text: `Стоимость: $${Number(m.cost).toFixed(4)}` }) : null);
}

setInterval(() => {
  for (const el of document.querySelectorAll('.elapsed[data-start]')) {
    const s = Math.round((Date.now() - Number(el.dataset.start)) / 1000);
    el.textContent = `Генерация… ${s} с`;
  }
}, 1000);

/* ---------- attachments ---------- */
function renderAttachments() {
  $('#attachments').replaceChildren(...attachments.map((a) =>
    h('div', { class: 'att' },
      h('img', { src: a.url, alt: '' }),
      h('button', { 'aria-label': 'Убрать', onclick: () => removeAttachment(a) }, '✕'))));
}
function removeAttachment(a) {
  attachments = attachments.filter((x) => x !== a);
  if (!a.ref) URL.revokeObjectURL(a.url);
  renderAttachments();
}
function clearAttachments() {
  for (const a of attachments) if (!a.ref) URL.revokeObjectURL(a.url);
  attachments = [];
  renderAttachments();
}

async function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith('image/')) continue;
    if (attachments.length >= 16) { toast('Максимум 16 изображений в запросе'); break; }
    const blob = await prepareUpload(f);
    attachments.push({ meta: await makeMeta(blob), ref: false, blob, url: URL.createObjectURL(blob) });
  }
  renderAttachments();
}

async function useImage(meta) {
  closeViewer();
  if (attachments.some((a) => a.meta.id === meta.id)) return toast('Уже добавлено');
  if (attachments.length >= 16) return toast('Максимум 16 изображений в запросе');
  const url = await imgURL(meta.id);
  if (!url) return toast('Изображение не найдено');
  attachments.push({ meta, ref: true, url });
  renderAttachments();
  toast('Добавлено в запрос');
}

/* ---------- generation ---------- */
function errorText(status, data) {
  const msg = data && data.error && (data.error.message || data.error);
  if (status === 401) return 'Неверный API ключ (401). Смените ключ в меню.';
  if (status === 402) return 'Недостаточно кредитов на OpenRouter (402).';
  if (status === 429) return 'Слишком много запросов (429). Попробуйте позже.';
  return `Ошибка ${status}${msg ? ': ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)) : ''}`;
}

async function send() {
  const input = $('#input');
  const text = input.value.trim();
  if (!text) return toast('Опишите, что нужно сгенерировать');
  if (!getKey()) return showKeyModal();

  if (!current) {
    const now = Date.now();
    current = { id: uid(), title: text.slice(0, 60), created: now, updated: now, messages: [] };
    chats.push(current);
    localStorage.setItem(LS.current, current.id);
  }
  const chat = current;

  const metas = [];
  for (const a of attachments) {
    if (!a.ref) {
      await dbPutImage({ id: a.meta.id, chatId: chat.id, blob: a.blob });
      urlCache.set(a.meta.id, Promise.resolve(a.url));
    }
    metas.push(a.meta);
  }
  attachments = [];
  renderAttachments();
  input.value = '';
  autosize();

  const um = { id: uid(), role: 'user', text, images: metas, ts: Date.now() };
  const am = { id: uid(), role: 'assistant', images: [], ts: Date.now() };
  chat.messages.push(um, am);
  renderChat();
  renderList();
  await generate(chat, um, am);
}

function retry(am) {
  const chat = current;
  const idx = chat.messages.indexOf(am);
  const um = chat.messages[idx - 1];
  if (!um || um.role !== 'user') return;
  generate(chat, um, am);
}

async function generate(chat, um, am) {
  am.pending = true;
  am.error = null;
  am.started = Date.now();
  chat.updated = Date.now();
  await dbPutChat(chat);
  refreshMsg(chat, am);

  try {
    const refs = [];
    for (const meta of um.images) {
      const rec = await dbGetImage(meta.id);
      if (rec) refs.push({ type: 'image_url', image_url: { url: await blobToDataURL(rec.blob) } });
    }
    const body = { model: MODEL, prompt: um.text };
    if (Number(settings.n) > 1) body.n = Number(settings.n);
    if (settings.aspect_ratio !== 'auto') body.aspect_ratio = settings.aspect_ratio;
    if (settings.quality !== 'auto') body.quality = settings.quality;
    if (refs.length) body.input_references = refs;

    const r = await fetch(API + '/images', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + getKey(),
        'Content-Type': 'application/json',
        'HTTP-Referer': location.origin,
        'X-Title': 'ImageGen',
      },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(errorText(r.status, data));
    const items = (data && data.data) || [];
    if (!items.length) throw new Error('Модель не вернула изображений.');

    for (const it of items) {
      let blob;
      if (it.b64_json) blob = b64ToBlob(it.b64_json, it.media_type || 'image/png');
      else if (it.url) blob = await (await fetch(it.url)).blob();
      else continue;
      const meta = await makeMeta(blob);
      await dbPutImage({ id: meta.id, chatId: chat.id, blob });
      am.images.push(meta);
    }
    if (data.usage && data.usage.cost != null) am.cost = data.usage.cost;
  } catch (e) {
    am.error = e && e.message ? e.message : String(e);
    if (e instanceof TypeError) am.error = 'Сетевая ошибка: ' + am.error;
  }

  am.pending = false;
  delete am.started;
  chat.updated = Date.now();

  if (!chats.includes(chat)) { await dbDeleteChat(chat.id); return; } // chat deleted meanwhile
  await dbPutChat(chat);
  refreshMsg(chat, am);
  renderList();
  await enforceLimit(chat.id);
}

/* ---------- viewer / download ---------- */
let viewerMeta = null;

function fileName(meta) {
  const ext = (meta.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace('svg+xml', 'svg');
  return `image-${meta.id}.${ext}`;
}

async function download(meta) {
  const url = await imgURL(meta.id);
  if (!url) return toast('Изображение не найдено');
  const a = h('a', { href: url, download: fileName(meta) });
  document.body.append(a);
  a.click();
  a.remove();
}

async function share(meta) {
  const rec = await dbGetImage(meta.id);
  if (!rec) return;
  const file = new File([rec.blob], fileName(meta), { type: meta.type });
  try { await navigator.share({ files: [file] }); } catch { /* cancelled */ }
}

async function openViewer(meta) {
  viewerMeta = meta;
  $('#viewerImg').src = (await imgURL(meta.id)) || '';
  $('#vShare').hidden = !(navigator.canShare && navigator.canShare({ files: [new File([''], 'x.png', { type: 'image/png' })] }));
  $('#viewer').hidden = false;
}
function closeViewer() {
  $('#viewer').hidden = true;
  viewerMeta = null;
}

/* ---------- API key ---------- */
function showKeyModal() {
  $('#keyInput').value = '';
  $('#keyErr').textContent = '';
  $('#keyCancel').hidden = !getKey();
  $('#keyModal').hidden = false;
  setTimeout(() => $('#keyInput').focus(), 50);
}

async function saveKey(e) {
  e.preventDefault();
  const key = $('#keyInput').value.trim();
  const err = $('#keyErr');
  if (!key) { err.textContent = 'Введите ключ'; return; }
  const btn = $('#keySave');
  btn.disabled = true;
  err.textContent = 'Проверка…';
  try {
    const r = await fetch(API + '/key', { headers: { Authorization: 'Bearer ' + key } });
    if (r.status === 401 || r.status === 403) { err.textContent = 'Ключ не принят OpenRouter'; return; }
  } catch { /* network issue: accept the key anyway */ } finally { btn.disabled = false; }
  localStorage.setItem(LS.key, key);
  $('#keyModal').hidden = true;
  toast('Ключ сохранён');
}

/* ---------- composer ---------- */
function autosize() {
  const t = $('#input');
  t.style.height = 'auto';
  const max = window.innerHeight * 0.4;
  t.style.height = Math.min(t.scrollHeight + 2, max) + 'px';
  t.style.overflowY = t.scrollHeight > max ? 'auto' : 'hidden';
}

function bindSettings() {
  const map = { sAspect: 'aspect_ratio', sQuality: 'quality', sN: 'n' };
  for (const [id, key] of Object.entries(map)) {
    const el = $('#' + id);
    el.value = settings[key];
    el.onchange = () => { settings[key] = el.value; localStorage.setItem(LS.settings, JSON.stringify(settings)); };
  }
}

/* ---------- init ---------- */
async function init() {
  db = await openDB();
  navigator.storage && navigator.storage.persist && navigator.storage.persist().catch(() => {});

  chats = await req(store('chats').getAll());
  // Requests interrupted by a page reload can't be resumed.
  for (const c of chats) {
    let changed = false;
    for (const m of c.messages) if (m.pending) {
      m.pending = false; delete m.started; m.error = 'Запрос прерван (страница была закрыта или перезагружена).'; changed = true;
    }
    if (changed) await dbPutChat(c);
  }

  current = chats.find((c) => c.id === localStorage.getItem(LS.current)) || null;
  renderList();
  renderChat();
  bindSettings();

  $('#menuBtn').onclick = () => openSidebar(true);
  $('#overlay').onclick = () => openSidebar(false);
  $('#newChatBtn').onclick = () => { selectChat(null); openSidebar(false); $('#input').focus(); };
  $('#changeKeyBtn').onclick = () => { openSidebar(false); showKeyModal(); };

  $('#attachBtn').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
  $('#settingsBtn').onclick = () => {
    const row = $('#settingsRow');
    row.hidden = !row.hidden;
    $('#settingsBtn').classList.toggle('on', !row.hidden);
  };
  $('#sendBtn').onclick = send;

  const input = $('#input');
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    // Enter sends on desktop; on touch devices Enter makes a new line.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); addFiles(files); }
  });

  $('#vClose').onclick = closeViewer;
  $('#vDownload').onclick = () => viewerMeta && download(viewerMeta);
  $('#vShare').onclick = () => viewerMeta && share(viewerMeta);
  $('#vUse').onclick = () => viewerMeta && useImage(viewerMeta);
  $('#viewerImg').onclick = closeViewer;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeViewer(); });

  $('#keyForm').onsubmit = saveKey;
  $('#keyCancel').onclick = () => ($('#keyModal').hidden = true);

  if (!getKey()) showKeyModal();
}

init().catch((e) => {
  console.error(e);
  toast('Ошибка инициализации хранилища: ' + e.message, 8000);
});
