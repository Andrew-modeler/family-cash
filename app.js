'use strict';
/* Семейные траты — мини-приложение Telegram «Наличные».
 * Данные идут в Apps Script таблицы; подпись Telegram проверяет сервер. Демо без Telegram: ?demo=1 */

// Адрес скрипта таблицы не хранится в репозитории: приходит в ссылке мини-приложения (?api=<id развёртывания>)
const API_ID = (new URLSearchParams(location.search).get('api') || '').trim();
const API = /^[A-Za-z0-9_-]{20,120}$/.test(API_ID) ? 'https://script.google.com/macros/s/' + API_ID + '/exec' : '';

const CAT_META = {
  'Продукты': ['🛒', 'Продукты'], 'Кафе и рестораны': ['☕', 'Кафе'], 'Транспорт и такси': ['🚕', 'Такси'],
  'Дом и быт': ['🏠', 'Дом'], 'Здоровье и аптека': ['💊', 'Аптека'], 'Красота': ['💅', 'Красота'],
  'Одежда и обувь': ['👗', 'Одежда'], 'Подарки': ['🎁', 'Подарки'], 'Развлечения и отдых': ['🎉', 'Отдых'],
  'Подписки и связь': ['📱', 'Связь'], 'ЖКХ': ['💡', 'ЖКХ'], 'Аренда': ['🔑', 'Аренда'],
  'Рассрочка': ['📆', 'Рассрочка'], 'Налоги': ['🧾', 'Налоги'], 'Переводы': ['💸', 'Переводы'], 'Другое': ['✨', 'Другое']
};
// базовый порядок; поверх него — частота трат из таблицы (catRank с сервера)
const BASE_CATS = ['Продукты', 'Кафе и рестораны', 'Здоровье и аптека', 'Транспорт и такси', 'Дом и быт', 'Одежда и обувь', 'Другое'];
function topCats() {
  const rank = (state.data && state.data.catRank) || [];
  const out = [];
  const NOT_CASH = ['Подписки и связь', 'Рассрочка', 'Налоги'];   // наличными не платят — в «Ещё»
  rank.concat(BASE_CATS).forEach((c) => { if (CAT_META[c] && NOT_CASH.indexOf(c) < 0 && out.indexOf(c) < 0 && out.length < 3) out.push(c); });
  return out;
}

const tg = window.Telegram && window.Telegram.WebApp;
const DEMO = new URLSearchParams(location.search).has('demo');
const initData = tg && tg.initData ? tg.initData : '';

const $ = (id) => document.getElementById(id);
const state = { fx: null, mode: 'spend', amount: '', cat: 'Продукты', day: 'today', data: null, busy: false, reqId: null, lastAdded: null,
  tab: 'scr-main', ops: null, period: 0, spent: null, spMonth: null, op: null,
  spView: (() => { try { return localStorage.getItem('spView') === 'bars' ? 'bars' : 'pie'; } catch (e) { return 'pie'; } })() };

/* ---------- сервер ---------- */
async function api(body) {
  if (DEMO) return demoApi(body);
  if (!API) throw new Error('no_api');
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // простой запрос, без preflight
    body: JSON.stringify(Object.assign({ initData }, body)),
    redirect: 'follow'
  });
  if (!res.ok) throw new Error('http_' + res.status);
  return res.json();
}

/* ---------- экраны ---------- */
function show(id) {
  const splash = $('scr-loading');
  // заставка уходит плавно, а не пропадает рывком
  if (id !== 'scr-loading' && !splash.hidden && !splash.classList.contains('out')) {
    splash.classList.add('out');
    setTimeout(() => { splash.hidden = true; splash.classList.remove('out'); show(id); }, 330);
    return;
  }
  document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.id !== id; });
  const tabbed = TAB_SCREENS.indexOf(id) >= 0;
  $('tabs').hidden = !tabbed;
  document.body.classList.toggle('has-tabs', tabbed);
  if (tabbed) {
    state.tab = id;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === id));
  }
  updateMainButton();
}
const TAB_SCREENS = ['scr-main', 'scr-ops', 'scr-spent', 'scr-recon'];

function haptic(kind) {
  try {
    if (!tg || !tg.HapticFeedback) return;
    if (kind === 'tap') tg.HapticFeedback.selectionChanged();
    else if (kind === 'ok') tg.HapticFeedback.notificationOccurred('success');
    else if (kind === 'err') tg.HapticFeedback.notificationOccurred('error');
    else tg.HapticFeedback.impactOccurred('light');
  } catch (e) { /* старый клиент */ }
}

let toastTimer;
function toast(text, isErr) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('err', !!isErr);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

const ERRORS = {
  bad_auth: 'Не удалось проверить вход. Закройте и откройте приложение заново.',
  old_auth: 'Сессия устарела. Закройте и откройте приложение заново.',
  no_token: 'Бот ещё не настроен. Напишите Андрею.',
  no_invite: 'Нужна ссылка-приглашение от Андрея.',
  full: 'Уже подключено максимум людей.',
  bad_amount: 'Проверьте сумму.',
  no_api: 'Ссылка на приложение неполная. Напишите Андрею.',
  undo_expired: 'Отменить уже нельзя — прошло больше 10 минут. Напишите Андрею.',
  row_changed: 'Таблица успела измениться — список обновлён, откройте запись ещё раз.',
  not_editable: 'Эту запись меняет отметка у пополнения карты.',
  has_move: 'Сначала снимите отметку «перевод из наличных».',
  not_deposit: 'Отметка бывает только у пополнения карты.',
  bad_date: 'Проверьте дату.',
  bad_cat: 'Выберите категорию из списка.',
  bad_pay: 'Выберите, чем платили.',
  no_rate: 'В таблице нет курса доллара — напишите Андрею.',
  corr_full: 'Блок корректировок заполнен — напишите Андрею.'
};
function errText(e) { return ERRORS[e] || 'Нет связи с таблицей. Проверьте интернет и нажмите ещё раз.'; }

/* ---------- загрузка ---------- */
/* Последние остатки хранятся на телефоне: экран показывается сразу, свежие данные — в фоне */
const CACHE_KEY = 'state_v1';
function saveCache(d) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(d)); } catch (e) { /* нет места */ } }
function readCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; } }

async function load() {
  const cached = DEMO ? null : readCache();
  if (cached && cached.registered) {
    state.data = cached;
    renderMain();
    show('scr-main');
    document.body.classList.add('stale');
  } else {
    show('scr-loading');
  }
  try {
    const d = await api({ action: 'state' });
    if (!d.ok) { if (!cached) fail(errText(d.error)); else toast(errText(d.error), true); return; }
    if (!d.registered) { localStorage.removeItem(CACHE_KEY); return d.canJoin ? showJoin(d.names) : show('scr-noinvite'); }
    state.data = d;
    saveCache(d);
    if (TAB_SCREENS.every((s) => $(s).hidden)) { renderMain(); show('scr-main'); }
    else refreshMain();
    loadOps(state.period, true);
  } catch (e) {
    if (cached) toast('Нет связи — показаны последние остатки', true);
    else fail(errText(e && e.message));
  } finally {
    document.body.classList.remove('stale');
  }
}

/* обновить цифры, не сбивая набранную сумму и выбранную категорию */
function refreshMain() {
  const d = state.data;
  $('bal-cash').textContent = d.cash;
  $('bal-perday').textContent = d.perDay;
  $('bal-perweek').textContent = perWeek(d);
  $('bal-days').textContent = daysTo25();
  $('bal-card').textContent = d.card;
  $('bal-jcard').textContent = d.jcard || '—';   // карта Юлии (Сводка Q3)
  renderCats();
  renderAmount();
}

function fail(text) {
  $('err-text').textContent = text;
  show('scr-error');
}

function showJoin(names) {
  const box = $('join-buttons');
  box.replaceChildren();
  names.forEach((n) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-primary';
    b.textContent = n;
    b.addEventListener('click', () => join(n, b));
    box.appendChild(b);
  });
  show('scr-join');
}

async function join(name, btn) {
  btn.disabled = true;
  haptic('tap');
  // разрешить боту писать (остатки и уведомления); отказ не мешает вносить траты
  if (tg && tg.requestWriteAccess) {
    try { await new Promise((ok) => tg.requestWriteAccess(() => ok())); } catch (e) { /* нет поддержки */ }
  }
  try {
    const d = await api({ action: 'register', name });
    if (!d.ok) { btn.disabled = false; return toast(errText(d.error), true); }
    state.data = d;
    saveCache(d);
    renderMain();
    show('scr-main');
    toast('Готово! Теперь можно вносить наличные 👛');
  } catch (e) {
    btn.disabled = false;
    toast(errText(), true);
  }
}

/* ---------- главный экран ---------- */
/* «в неделю» = «в день» × 7; сервер шлёт «в день» округлённым, поэтому точное значение — из остатков и числа дней */
function perWeek(d) {
  const day = parseFloat(String(d.perDay || '').replace(/[\s  ]/g, '').replace('−', '-').replace(',', '.'));
  if (!isFinite(day)) return '—';
  let week = day * 7;
  const free = (Number(d.cardNum) || 0) + (Number(d.cashNum) || 0);
  const days = day ? Math.round(free / day) : 0;
  if (days > 0 && Math.abs(free / days - day) < 0.006) week = free / days * 7;
  return week.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+,)/g, ' ') + ' ₾';
}

/* дней до ближайшего 25-го по времени Тбилиси (как «В день до 25-го» в таблице) */
function daysTo25() {
  const t = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tbilisi' }));
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  let target = new Date(t.getFullYear(), t.getMonth(), 25);
  if (today >= target) target = new Date(t.getFullYear(), t.getMonth() + 1, 25);
  const n = Math.round((target - today) / 86400000);
  return n + ' ' + plural(n, 'день', 'дня', 'дней');
}

function renderMain() {
  const d = state.data;
  $('bal-cash').textContent = d.cash;
  $('bal-perday').textContent = d.perDay;
  $('bal-perweek').textContent = perWeek(d);
  $('bal-days').textContent = daysTo25();
  $('bal-card').textContent = d.card;
  $('bal-jcard').textContent = d.jcard || '—';   // карта Юлии (Сводка Q3)
  renderCats();
  renderAmount();
}

function catButton(cat, cls) {
  const [e, label] = CAT_META[cat] || ['✨', cat];
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls + (cat === state.cat ? ' on' : '');
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', String(cat === state.cat));
  const em = document.createElement('span'); em.className = 'e'; em.textContent = e;
  const tx = document.createElement('span'); tx.textContent = label;
  b.append(em, tx);
  return b;
}

function renderCats() {
  const box = $('cats');
  box.replaceChildren();
  // 3 частых (по частоте трат) + выбранная редкая (если не из частых) + «Ещё» — один ряд (решение владельца 06.12.2026)
  const list = topCats();
  if (list.indexOf(state.cat) < 0) list[list.length - 1] = state.cat;
  list.forEach((c) => {
    const b = catButton(c, 'cat');
    b.addEventListener('click', () => pickCat(c));
    box.appendChild(b);
  });
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'cat';
  const em = document.createElement('span'); em.className = 'e'; em.textContent = '•••';
  const tx = document.createElement('span'); tx.textContent = 'Ещё';
  more.append(em, tx);
  more.addEventListener('click', openSheet);
  box.appendChild(more);
}

function pickCat(c) {
  state.cat = c;
  haptic('tap');
  renderCats();
  updateMainButton();
}

function openSheet() {
  haptic('tap');
  const box = $('sheet-cats');
  box.replaceChildren();
  ((state.data && state.data.cats) || Object.keys(CAT_META)).forEach((c) => {
    const b = catButton(c, 'cat');
    b.addEventListener('click', () => { pickCat(c); closeSheet(); });
    box.appendChild(b);
  });
  $('sheet').hidden = false;
  $('sheet-back').hidden = false;
  if (tg && tg.BackButton) tg.BackButton.show();
}
function closeSheet() {
  $('sheet').hidden = true;
  $('sheet-back').hidden = true;
  if (tg && tg.BackButton) tg.BackButton.hide();
}

/* тёплые фразы для Юлии: каждый раз случайная, без повтора подряд */
const WARM = [
  ['💜 Спасибо, что бережёшь наш бюджет 💜', 'Тебя очень любят и ценят)'],
  ['✨ Ты у нас лучший финансист семьи!', 'Тебя очень любят и ценят)'],
  ['🌷 С тобой в семье всегда порядок', 'Спасибо тебе за заботу 💜'],
  ['☀️ Ты делаешь наш дом теплее', 'Тебя очень любят 💜'],
  ['🏡 Наш семейный бюджет в надёжных руках', 'Спасибо, родная)'],
  ['💜 Самая заботливая и самая любимая', 'Спасибо, что ты есть'],
  ['🌸 Умница и красавица — это про тебя', 'Тебя ценят и обожают)'],
  ['🍀 Пусть денег становится всё больше', 'А любви — ещё больше 💜'],
  ['⭐ Ты лучшая хозяйка на свете', 'Тебя очень любят)'],
  ['🌹 Спасибо за каждую мелочь, которую ты делаешь', 'Это очень ценят 💜'],
  ['💎 Ты наше главное богатство', 'Остальное — просто деньги)'],
  ['🧡 Рядом с тобой всё получается', 'Спасибо тебе за всё'],
  ['🌼 Ты — лучшее, что есть в этой таблице', 'И в жизни тоже 💜'],
  ['🎀 Каждый лари под твоим присмотром', 'Тебя любят и тобой гордятся)'],
  ['🌙 Спасибо за твою мудрость и терпение', 'Тебя очень ценят 💜']
];
function pickWarm() {
  let last = -1;
  try { last = Number(localStorage.getItem('warmLast')); } catch (e) { /* нет памяти */ }
  let i = Math.floor(Math.random() * WARM.length);
  if (i === last) i = (i + 1 + Math.floor(Math.random() * (WARM.length - 1))) % WARM.length;
  try { localStorage.setItem('warmLast', String(i)); } catch (e) { /* нет памяти */ }
  return WARM[i];
}

/* текст в режиме «Приход»: Юлии — тёплый, Андрею — только про банкомат */
function renderIncomeNote() {
  const box = $('income-note');
  const atm = 'Снятие в банкомате можно не вносить — оно уже само записано по SMS.';
  const lines = (state.data && state.data.name === 'Юлия') ? pickWarm().concat([atm]) : [atm];
  box.replaceChildren(...lines.map((t, i) => {
    const d = document.createElement('div');
    d.textContent = t;
    if (lines.length > 1 && i < 2) d.className = 'note-warm';
    return d;
  }));
}

function setMode(m) {
  state.mode = m;
  document.body.classList.toggle('income', m === 'income');
  document.querySelectorAll('.mode-btn').forEach((b) => {
    const on = b.dataset.mode === m;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  $('income-note').hidden = m !== 'income';
  if (m === 'income') renderIncomeNote();
  if (m === 'income') $('desc').value = '';   // у прихода описания нет
  renderAmount();
}

/* сумма: цифры, одна запятая, 2 знака после, без ведущих нулей */
function press(k) {
  let a = state.amount;
  if (k === 'del') a = a.slice(0, -1);
  else if (k === ',') { if (a.indexOf(',') >= 0) return bump(); a = (a || '0') + ','; }
  else {
    if (a.indexOf(',') >= 0 && a.split(',')[1].length >= 2) return bump();
    if (a.replace(',', '').length >= 7) return bump();
    a = (a === '0') ? k : a + k;
  }
  state.amount = a;
  haptic('tap');
  renderAmount();
}
function bump() {
  haptic('err');
  const el = $('amount');
  el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake');
}

function amountNum() { return Number((state.amount || '0').replace(',', '.')); }
function fmt(n) { const r = Math.round(n * 100) / 100; return (Number.isInteger(r) ? String(r) : r.toFixed(2)).replace('.', ','); }

function renderAmount() {
  const n = amountNum();
  $('amount-text').textContent = state.amount || '0';
  $('amount').classList.toggle('empty', !state.amount);
  const hint = $('amount-hint');
  hint.classList.remove('warn');
  hint.textContent = '';
  if (n > 0 && state.data && state.mode === 'income') {
    hint.textContent = 'Наличных станет ' + fmt((state.data.cashNum || 0) + n) + ' ₾';
    if (n >= 2000) { hint.textContent = 'Крупная сумма — проверьте, нет ли лишнего нуля'; hint.classList.add('warn'); }
  } else if (n > 0 && state.data) {
    const left = (state.data.cashNum || 0) - n;
    if (n >= 500) { hint.textContent = 'Крупная сумма — проверьте, нет ли лишнего нуля'; hint.classList.add('warn'); }
    else if (left < 0) { hint.textContent = 'По таблице наличных ' + state.data.cash + ' — можно записать, Андрей сверит'; hint.classList.add('warn'); }
    else hint.textContent = 'Останется ' + fmt(left) + ' ₾';
  }
  updateMainButton();
}

function saveLabel() {
  if (state.mode === 'income') return 'Добавить приход ' + (state.amount || '0') + ' ₾';
  const [e, label] = CAT_META[state.cat] || ['', state.cat];
  return 'Записать ' + (state.amount || '0') + ' ₾ · ' + label;
}

/* Сохранение: одна кнопка на странице (и нативная Telegram — если доступна) */
function updateMainButton() {
  const onMain = !$('scr-main').hidden && $('sheet').hidden;
  const ready = amountNum() > 0 && !state.busy;
  const btn = $('save');
  if (state.fx === 'undo' && amountNum() > 0) { fxEnd(); return; }   // начали новую сумму — «Отменить» уходит, снова «Записать»
  if (state.fx) return;                    // кнопка сейчас играет анимацию записи/отмены
  btn.disabled = !ready;
  btn.textContent = state.busy ? 'Записываю…' : (amountNum() > 0 ? saveLabel() : 'Введите сумму');
  if (!tg || !tg.MainButton || DEMO) return;
  // нативная кнопка Telegram дублирует нашу — прячем её, чтобы не было двух кнопок
  tg.MainButton.hide();
  if (!onMain) return;
}

/* ---------- анимация сохранения ---------- */
let busyStart = 0;
function startBusy(mode, text) {
  const box = $('busy');
  box.classList.remove('out');
  $('busy-text').textContent = text || 'Сохраняю…';
  box.hidden = false;
  busyStart = Date.now();
}
async function stopBusy() {
  const box = $('busy');
  if (box.hidden) return;
  const left = 500 - (Date.now() - busyStart);           // кольцо видно хотя бы полсекунды
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  box.classList.add('out');
  await new Promise((r) => setTimeout(r, 240));
  box.hidden = true;
  box.classList.remove('out');
}

/* ---------- «Записать»: кнопка сжимается в круг с кольцом → зелёная галочка → растягивается обратно в «Отменить» на 6 с
   (вариант 1 со страницы docs/ui_proposals/save.html, выбор владельца 06.12.2026) ---------- */
let fxTimer = null, fxFull = 0;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function fxShrink(label) {
  const b = $('save');
  clearTimeout(fxTimer);
  fxFull = fxFull || b.offsetWidth;
  b.style.setProperty('--fx-d', b.offsetHeight + 'px');     // круг ровно высотой кнопки
  b.style.width = b.offsetWidth + 'px';
  void b.offsetWidth;
  state.fx = 'ring';
  b.disabled = true;
  b.className = 'btn btn-primary btn-save fx fx-ring';
  b.style.width = '';
  b.replaceChildren();
  b.setAttribute('aria-label', label);
}
function fxCheck() {
  const b = $('save');
  state.fx = 'ok';
  b.className = 'btn btn-primary btn-save fx fx-ok';
  b.innerHTML = '<svg class="fx-ck" viewBox="0 0 60 60" aria-hidden="true"><path d="M18 31l8 8 16-17"/></svg>';
  b.setAttribute('aria-label', 'Записано');
}
function fxUndo(amount) {
  const b = $('save');
  state.fx = 'undo';
  const ck = b.querySelector('.fx-ck'); if (ck) ck.style.opacity = '0';
  b.style.width = (fxFull || b.parentElement.clientWidth) + 'px';
  b.className = 'btn btn-primary btn-save fx fx-undo';
  const l = document.createElement('span'); l.className = 'fx-label'; l.textContent = '↶ Отменить ' + fmt(amount) + ' ₾';
  const bar = document.createElement('i'); bar.className = 'fx-bar';
  b.append(l, bar);
  b.removeAttribute('aria-label');
  b.disabled = false;
  void bar.offsetWidth; bar.classList.add('run');
  fxTimer = setTimeout(fxEnd, 6400);
}
function fxEnd() {
  clearTimeout(fxTimer);
  const b = $('save');
  state.fx = null;
  b.className = 'btn btn-primary btn-save';
  b.style.width = '';
  b.style.removeProperty('--fx-d');
  b.removeAttribute('aria-label');
  b.replaceChildren();
  fxFull = 0;
  hideSaved();
  updateMainButton();
}

/* Запись «сразу»: таблица Google сохраняет 2–4 с, поэтому через полсекунды кольца уже показываем зелёную галочку,
   а ответ ждём в фоне. Ошибка — галочка уходит, сумма возвращается в поле (правка владельца 06.12.2026). */
async function save() {
  if (state.fx === 'undo') return undo();
  if (state.busy || state.fx || !(amountNum() > 0)) return;
  state.busy = true;
  if (!state.reqId) state.reqId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  $('desc').blur();
  updateMainButton();
  haptic();
  const form = { mode: state.mode, amount: state.amount, cat: state.cat, day: state.day, desc: $('desc').value };
  const req = api({ action: form.mode === 'income' ? 'income' : 'add', amount: form.amount, cat: form.cat, desc: form.desc.trim(), day: form.day, reqId: state.reqId });
  req.catch(() => {});                                   // ошибку разберём ниже, без «unhandled»
  fxShrink('Записываю…');
  try {
    await wait(450);
    fxCheck();
    showSaved({ kind: form.mode === 'income' ? 'income' : 'spend', amount: amountNum(), cat: form.cat }, null, form.day);
    const shown = Date.now();
    const d = await req;
    if (!d.ok) throw new Error(d.error || 'server');
    state.data = d;
    saveCache(d);
    state.lastAdded = d.added;
    state.reqId = null;
    renderMain();
    if (d.added.kind === 'income') $('sm-title').textContent = '✓ Приход +' + fmt(d.added.amount) + ' ₾ · наличных ' + d.cash;
    loadOps(state.period, true);
    await wait(Math.max(0, 1800 - (Date.now() - shown)));   // зелёный кружок держится пару секунд
    if (state.fx === 'ok') fxUndo(d.added.amount);
  } catch (e) {
    fxEnd();
    restoreForm(form);                                   // reqId сохраняется: повтор не создаст дубль
    haptic('err');
    toast(errText(e && e.message), true);
  } finally {
    state.busy = false;
    updateMainButton();
  }
}
function restoreForm(f) {
  setMode(f.mode);
  state.amount = f.amount; state.cat = f.cat; state.day = f.day;
  $('desc').value = f.desc;
  document.querySelectorAll('.seg-btn').forEach((b) => {
    const on = b.dataset.day === f.day;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  renderMain();
}

/* награда после расхода: 30 фраз в духе «Страдающего Средневековья», за круг каждая по одному разу */
const JOKES = [
  ['📜 Летописец внёс сие в свиток.', 'Казна вздохнула, но держится.'],
  ['🏰 Казначей королевства одобрил.', 'Почти не плакал.'],
  ['🐌 Рыцарь опять проиграл улитке.', 'А у нас всё записано — победа!'],
  ['⚔️ Деньги ушли в крестовый поход.', 'Обещали вернуться с трофеями.'],
  ['🍞 Хлеб куплен, королевство спасено.', 'До ужина можно не воевать.'],
  ['👑 Её величество изволили потратить.', 'Летописец записал и никому не скажет.'],
  ['🕯️ Монах внёс трату в книгу расходов.', 'И пошёл молиться за бюджет.'],
  ['🐉 Дракон, стерегущий казну, всё видел.', 'Но промолчал. Он тоже любит вкусное.'],
  ['📯 Глашатаи разнесли весть по округе:', 'в доме снова есть продукты!'],
  ['🦁 Лев одобрительно кивнул.', 'Он тоже за полный холодильник.'],
  ['😭 Кошелёк немного пострадал.', 'Ничего, в Средневековье страдали больше.'],
  ['🧙 Алхимик так и не научился делать золото.', 'Поэтому мы честно всё записываем.'],
  ['🏰 Запасы в замке пополнены.', 'Осаду переживём.'],
  ['📜 Абсолютно никто:', 'Ты: аккуратно ведёшь семейный учёт ✨'],
  ['🐈 Кот из рукописи одобрил покупку.', 'Он вообще всё одобряет за еду.'],
  ['🛡️ Бюджет держит оборону.', 'Потери учтены, паники нет.'],
  ['⏳ Деньги приходят и уходят.', 'А таблица вечна.'],
  ['🍷 Сие было необходимо.', 'Летопись подтверждает.'],
  ['🐺 Волки сыты, лари учтены.', 'Средневековая гармония.'],
  ['🧾 Всё по канонам.', 'Даже инквизиции не к чему придраться.'],
  ['🐓 Петух прокричал трижды:', 'трата записана, можно жить дальше.'],
  ['🏹 Стрела попала точно в цель.', 'Цель — продуктовый магазин.'],
  ['🎺 Трубы трубят, барабаны бьют:', 'ещё одна трата учтена!'],
  ['🧝 Эльфы-бухгалтеры довольны.', 'Редкий случай, между прочим.'],
  ['🗝️ Ключ от казны на месте.', 'Просто дверь иногда открывается.'],
  ['🐸 Жаба с полей рукописи задумалась.', 'Но душить не стала.'],
  ['⛪ Святые отцы проверили смету.', 'Грехов не обнаружено.'],
  ['🐴 Конь устал, но довёз покупки.', 'Слава коню!'],
  ['🌧️ За окном опять страдание.', 'Зато трата записана красиво.'],
  ['🍲 Котёл полон, очаг горит.', 'Королевство довольно.']
];
function pickJoke() {
  let deck = [];
  try { deck = JSON.parse(localStorage.getItem('jokeDeck') || '[]'); } catch (e) { deck = []; }
  deck = deck.filter((i) => Number.isInteger(i) && i >= 0 && i < JOKES.length);
  if (!deck.length) {                                  // новый круг: перемешать все фразы
    deck = JOKES.map((_, i) => i);
    for (let k = deck.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [deck[k], deck[j]] = [deck[j], deck[k]]; }
  }
  const i = deck.shift();
  try { localStorage.setItem('jokeDeck', JSON.stringify(deck)); } catch (e) { /* нет памяти */ }
  return JOKES[i];
}
function renderJoke() {
  const box = $('done-joke');
  const [a, b] = pickJoke();
  const l1 = document.createElement('div'); l1.className = 'joke-1'; l1.textContent = a;
  const l2 = document.createElement('div'); l2.className = 'joke-2'; l2.textContent = b;
  box.replaceChildren(l1, l2);
  box.hidden = false;
}

/* после записи: на месте суммы «✓ Записано · категория» (+ шутка для расхода), форма уже чистая */
function showSaved(a, cash, day) {
  const inc = a.kind === 'income';
  const [e, label] = CAT_META[a.cat] || ['✨', a.cat];
  $('sm-title').textContent = inc
    ? '✓ Приход +' + fmt(a.amount) + ' ₾' + (cash ? ' · наличных ' + cash : '')
    : '✓ Записано ' + fmt(a.amount) + ' ₾ · ' + e + ' ' + label + (day === 'yesterday' ? ' · вчера' : '');
  const jk = $('sm-joke');
  if (inc) { jk.textContent = ''; jk.hidden = true; }
  else { const [j1, j2] = pickJoke(); jk.textContent = j1 + ' ' + j2; jk.hidden = false; }
  resetForm();
  $('saved-msg').hidden = false;
  document.body.classList.add('just-saved');
  haptic('ok');
}
function hideSaved() {
  $('saved-msg').hidden = true;
  document.body.classList.remove('just-saved');
  state.lastAdded = null;               // дальше исправлять — через «Операции»
}

function showDone(d) {
  const a = d.added;
  if (a.kind === 'income') {
    $('done-joke').hidden = true;
    $('done-title').textContent = 'Приход ' + fmt(a.amount) + ' ₾';
    $('done-text').textContent = '💵 ' + a.desc + (state.day === 'yesterday' ? ' · вчера' : '');
    $('done-cash').textContent = '👛 Наличных стало ' + d.cash;
    $('done-undo').hidden = false;         // после прихода — «ОК» и отмена ошибочной записи
    $('done-more').hidden = true;
    $('done-close').textContent = 'ОК';
    $('done-close').className = 'btn btn-primary';
    show('scr-done');
    haptic('ok');
    return;
  }
  const [e, label] = CAT_META[a.cat] || ['✨', a.cat];
  $('done-title').textContent = 'Записано ' + fmt(a.amount) + ' ₾';
  $('done-text').textContent = e + ' ' + (a.desc && a.desc !== a.cat ? a.desc + ' · ' : '') + label +
    (state.day === 'yesterday' ? ' · вчера' : '');
  $('done-cash').textContent = '👛 Наличных осталось ' + d.cash;
  $('done-more').hidden = false;
  $('done-close').textContent = 'Готово';
  $('done-close').className = 'btn btn-ghost';
  renderJoke();
  $('done-undo').hidden = false;
  show('scr-done');
  haptic('ok');
}

function resetForm() {
  state.amount = '';
  state.day = 'today';
  state.cat = 'Продукты';
  setMode('spend');
  $('desc').value = '';
  document.querySelectorAll('.seg-btn').forEach((b) => {
    const on = b.dataset.day === 'today';
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  renderMain();
}

async function undo() {
  if (!state.lastAdded || state.busy) return;
  state.busy = true;
  $('done-undo').disabled = true;
  clearTimeout(fxTimer);
  haptic();
  const onBtn = state.fx === 'undo';
  if (onBtn) fxShrink('Отменяю…'); else startBusy('spend', 'Отменяю…');
  try {
    const d = await api({ action: 'undo', row: state.lastAdded.row, kind: state.lastAdded.kind || 'spend' });
    if (!d.ok) throw new Error(d.error);
    state.data = d;
    saveCache(d);
    state.lastAdded = null;
    if (!onBtn) await stopBusy();
    fxEnd();
    resetForm();
    show('scr-main');
    haptic('ok');
    toast('Запись отменена ✓');
    loadOps(state.period, true);
  } catch (e) {
    if (!onBtn) await stopBusy();
    fxEnd();
    haptic('err');
    toast(errText(e && e.message), true);
  } finally {
    state.busy = false;
    $('done-undo').disabled = false;
    updateMainButton();
  }
}

/* ================= Операции ================= */
const PAY_IC = { 'Наличные': '👛', 'Карта': '💳', 'Карта $': '💵' };
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}
function ymdOf(date) { const m = String(date || '').match(/^(\d{2})\.(\d{2})\.(\d{4})/); return m ? Number(m[3] + m[2] + m[1]) : 0; }
function dayTitle(ymd) {
  const y = Math.floor(ymd / 10000), m = Math.floor(ymd / 100) % 100, d = ymd % 100;
  const dt = new Date(y, m - 1, d);
  return d + ' ' + MONTHS_GEN[m - 1] + ', ' + WEEKDAYS[dt.getDay()];
}
function toIso(date) { const m = String(date || '').match(/^(\d{2})\.(\d{2})\.(\d{4})/); return m ? m[3] + '-' + m[2] + '-' + m[1] : ''; }

function opIcon(o) {
  if (o.kind === 'deposit') return o.moved ? '🔁' : '💳';
  if (o.kind === 'move') return '🔁';
  if (o.kind === 'income') return '💵';
  if (o.kind === 'refund') return '↩️';
  return (CAT_META[o.cat] || ['✨'])[0];
}
function opTitle(o) {
  if (o.kind === 'deposit' && o.moved) return 'Наличные → на карту';
  return o.desc || o.cat;
}
function opSumText(o) {
  const s = String(o.sum || '').replace(/^[-−]/, '');
  if (o.kind === 'move') return '−' + s;
  return (o.inc ? '+' : '') + s;
}

function opItem(o) {
  const li = el('li');
  if (o.pink) li.classList.add('pink');
  if (o.kind === 'move' || (o.kind === 'deposit' && o.moved)) li.classList.add('moved');
  li.append(el('div', 'o-ic', opIcon(o)));
  const main = el('div', 'o-main');
  const t = el('div', 'o-desc', opTitle(o));
  if (o.pink) t.append(el('span', 'tag tag-warn', 'проверьте'));
  if (o.kind === 'deposit' && o.moved) t.append(el('span', 'tag tag-move', 'свои наличные'));
  if (o.kind === 'move' || (o.kind === 'deposit' && o.moved)) t.append(el('span', 'tag tag-move', 'не трата'));
  if (o.pay === 'Карта $' && o.kind === 'spend' && o.sms) t.append(el('span', 'tag tag-usd', 'со счёта $'));
  main.append(t, el('div', 'o-meta', [o.date ? o.date.slice(0, 5) : '', (PAY_IC[o.pay] || '') + ' ' + (o.pay || ''), o.who].filter(Boolean).join(' · ')));
  const sum = el('div', 'o-sum' + (o.inc && o.kind !== 'move' ? ' o-inc' : ''), opSumText(o));
  if (o.pay === 'Карта $' && o.usd) sum.append(el('small', '', o.usd + ' $'));
  li.append(main, sum);
  if (!o.noOpen) li.addEventListener('click', () => openOp(o));
  return li;
}

async function loadOps(period, quiet) {
  try {
    const d = await api({ action: 'ops', period });
    if (!d.ok) throw new Error(d.error);
    applyOps(d);
  } catch (e) {
    if (!quiet) toast(errText(e && e.message), true);
  }
}
function applyOps(d) {
  state.ops = d;
  state.period = d.period || 0;
  state.data = Object.assign({}, state.data, d, { ops: undefined, unknown: undefined, info: undefined, corr: undefined });
  saveCache(state.data);
  refreshMain();
  renderOps();
  renderRecon();
}

function renderOps() {
  const d = state.ops;
  if (!d) return;
  $('ops-period').textContent = d.periodLabel || '';
  $('ops-next').disabled = !(state.period > 0);
  // нераспознанные SMS
  const un = d.unknown || [];
  $('ops-unknown-wrap').hidden = un.length === 0;
  const ul = $('ops-unknown');
  ul.replaceChildren();
  un.forEach((u) => {
    const li = el('li');
    li.append(el('div', 'o-ic', '❓'));
    const main = el('div', 'o-main');
    main.append(el('div', 'o-desc', u.text === '(текст скрыт)' ? 'SMS без текста' : u.text.replace(/\s+/g, ' ')),
      el('div', 'o-meta', u.time + ' · ' + u.who + ' · нажмите, чтобы внести'));
    li.append(main);
    li.addEventListener('click', () => openUnknown(u));
    ul.appendChild(li);
  });
  const badge = $('tab-badge');
  badge.hidden = un.length === 0 || state.period !== 0;
  badge.textContent = String(un.length);
  // операции по дням + снятия/обмены справкой
  renderWho();
  const who = state.opsWho || '';
  const items = (d.ops || []).filter((o) => !who || o.who === who).map((o) => ({ ymd: o.ymd || ymdOf(o.date), op: o }))
    .concat((d.info || []).filter(() => !who || who === 'Андрей').map((i) => ({ ymd: i.ymd, info: i })));
  items.sort((a, b) => b.ymd - a.ymd);
  const box = $('ops-list');
  box.replaceChildren();
  let cur = null, list = null;
  items.forEach((it) => {
    if (it.ymd !== cur) {
      cur = it.ymd;
      box.append(el('div', 'day-h', dayTitle(cur)));
      list = el('ul', 'ops');
      box.append(list);
    }
    if (it.op) list.appendChild(opItem(it.op));
    else {
      const li = el('li', 'info');
      li.append(el('div', 'o-ic', /^Обмен/.test(it.info.text) ? '💱' : '🏧'));
      const main = el('div', 'o-main');
      main.append(el('div', 'o-desc', it.info.text), el('div', 'o-meta', it.info.time.slice(11) + ' · по SMS, менять не нужно'));
      li.append(main);
      list.appendChild(li);
    }
  });
  $('ops-empty').hidden = items.length > 0;
}

/* «Все · Андрей · Юлия» над списком операций */
function renderWho() {
  const box = $('ops-who');
  box.replaceChildren();
  [['', 'Все'], ['Андрей', '💳 Андрей'], ['Юлия', '👩 Юлия']].forEach(([v, t]) => {
    const b = el('button', 'who-btn' + ((state.opsWho || '') === v ? ' on' : ''), t);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String((state.opsWho || '') === v));
    b.addEventListener('click', () => { state.opsWho = v; haptic('tap'); renderOps(); });
    box.append(b);
  });
}

/* ---------- карточка операции ---------- */
function openPanel() {
  $('op-sheet').hidden = false;
  $('op-back').hidden = false;
  $('op-sheet').scrollTop = 0;
  if (tg && tg.BackButton) tg.BackButton.show();
}
function closeOp() {
  $('op-sheet').hidden = true;
  $('op-back').hidden = true;
  state.op = null;
  if (tg && tg.BackButton && $('sheet').hidden) tg.BackButton.hide();
}

function segControl(options, value, onPick) {
  const box = el('div', 'seg2');
  options.forEach(([v, label]) => {
    const b = el('button', v === value ? 'on' : '', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      box.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      haptic('tap');
      onPick(v);
    });
    box.append(b);
  });
  return box;
}
function chipControl(cats, value, onPick) {
  const box = el('div', 'chips');
  cats.forEach((c) => {
    const [e, label] = CAT_META[c] || (c === 'Приход' ? ['💵', 'Приход'] : ['✨', c]);
    const b = el('button', 'chip' + (c === value ? ' on' : ''), e + ' ' + label);
    b.type = 'button';
    b.addEventListener('click', () => {
      box.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === b));
      haptic('tap');
      onPick(c);
    });
    box.append(b);
  });
  return box;
}
function field(label, control) { const f = el('label', 'field'); f.append(el('span', '', label), control); return f; }
function input(value, attrs) {
  const i = el('input', 'input');
  Object.assign(i, attrs || {});
  i.value = value || '';
  i.autocomplete = 'off';
  return i;
}

function openOp(o) {
  haptic('tap');
  state.op = o;
  const box = $('op-body');
  box.replaceChildren();
  const head = el('div', 'op-head');
  const sum = el('div', 'op-sum' + (o.inc && o.kind !== 'move' ? ' o-inc' : ''), opSumText(o));
  head.append(sum, el('div', 'op-sub', [o.date, (PAY_IC[o.pay] || '') + ' ' + o.pay + (o.usd ? ' · ' + o.usd + ' $' : ''), o.who].join(' · ')));
  box.append(head);

  if (o.kind === 'move') {
    box.append(el('div', 'op-note', '🔁 Это запись «наличные ушли на карту» к пополнению от ' + o.date +
      '. Чтобы убрать её, откройте пополнение карты и снимите отметку «перевод из наличных».'));
    const close = el('button', 'btn btn-ghost', 'Закрыть'); close.type = 'button'; close.addEventListener('click', closeOp);
    box.append(close);
    return openPanel();
  }

  const ch = {};                                    // что поменяли
  const amountLocked = o.sms || o.pay === 'Карта $';

  if (o.kind === 'deposit') {
    const tgl = el('div', 'toggle');
    const txt = el('div', 't-text', 'Это перевод из наличных');
    txt.append(el('small', '', o.moved
      ? 'Сейчас: свои наличные положили на карту. Наличных меньше на ' + String(o.sum).replace(/^[-−]/, '') + ', в приход месяца не входит.'
      : 'Включите, если на карту положили свои наличные, а не пришли новые деньги. Наличных станет меньше, приход месяца не изменится.'));
    const sw = el('button', 'switch' + (o.moved ? ' on' : ''));
    sw.type = 'button';
    sw.setAttribute('aria-label', 'Перевод из наличных');
    sw.addEventListener('click', () => cashMove(o, !o.moved));
    tgl.append(txt, sw);
    box.append(tgl);
  }

  if (o.kind === 'spend' || o.kind === 'refund') {
    if (o.pink) box.append(el('div', 'op-note', '🩷 Скрипт не узнал магазин — выберите категорию. В следующий раз он запомнит.'));
    box.append(field('Категория', chipControl((state.ops && state.ops.cats) || Object.keys(CAT_META), o.cat, (c) => { ch.cat = c; changed(); })));
  }

  const desc = input(o.desc, { maxLength: 80, placeholder: 'Что купили?' });
  desc.addEventListener('input', () => { ch.desc = desc.value; changed(); });
  box.append(field(o.kind === 'deposit' || o.kind === 'income' ? 'Описание' : 'Что купили', desc));

  if (!amountLocked && o.kind !== 'deposit') {
    const am = input(String(o.sum).replace(/[^\d,.]/g, ''), { inputMode: 'decimal', placeholder: '0' });
    am.addEventListener('input', () => { ch.amount = am.value; changed(); });
    box.append(field('Сумма, ₾', am));
    box.append(field('Чем платили', segControl([['Наличные', '👛 Наличные'], ['Карта', '💳 Карта']], o.pay, (v) => { ch.pay = v; changed(); })));
  } else {
    box.append(el('div', 'lock', '🔒 Сумма пришла из SMS банка — её не меняем.'));
  }

  if (o.sms && o.kind === 'spend') {
    box.append(field('С какого счёта списал банк', segControl([['GEL', '₾ лари'], ['USD', '$ доллары']], o.pay === 'Карта $' ? 'USD' : 'GEL', (v) => { ch.acct = v; changed(); })));
    box.append(el('div', 'lock', 'Покупки в чужой валюте (Wildberries) банк иногда списывает с долларового счёта — тогда выберите $.'));
  }

  const date = input(toIso(o.date), { type: 'date' });
  date.addEventListener('change', () => { ch.date = date.value; changed(); });
  box.append(field('Дата', date));
  box.append(field('Кто записал', segControl([['Андрей', 'Андрей'], ['Юлия', 'Юлия']], o.who, (v) => { ch.who = v; changed(); })));

  const act = el('div', 'op-actions');
  const save = el('button', 'btn btn-primary', 'Сохранить'); save.type = 'button'; save.disabled = true;
  save.addEventListener('click', () => saveOp(o, ch));
  function changed() { save.disabled = Object.keys(ch).length === 0; }
  const del = el('button', 'btn btn-danger', '🗑 Удалить запись'); del.type = 'button';
  if (o.kind === 'deposit' && o.moved) { del.disabled = true; del.textContent = 'Удалить: сначала снимите отметку'; }
  del.addEventListener('click', () => {
    if (!del.classList.contains('confirm')) {
      del.classList.add('confirm');
      del.textContent = 'Точно удалить ' + opSumText(o) + ' · ' + (o.desc || o.cat) + '?';
      haptic('err');
      return;
    }
    deleteOp(o);
  });
  act.append(save, del);
  box.append(act);
  openPanel();
}

/* Кнопки «Сохранить» (сверка, правка, лимиты, удаление): вместо серого кружка по краю самой кнопки бежит
   светящаяся линия и переливается «Сохраняю…»; успех — кнопка подпрыгивает и зеленеет «✓ Сохранено» (06.12.2026). */
let lastBtn = null;
document.addEventListener('click', (e) => { lastBtn = e.target.closest ? e.target.closest('button') : null; }, true);
function btnBusy(b, text) {
  if (!b) return;
  b._sv = { html: b.innerHTML, dis: b.disabled, w: b.style.minWidth };
  b.style.minWidth = b.offsetWidth + 'px';
  b.disabled = true;
  b.classList.add('sv', 'sv-wait');
  const t = document.createElement('span'); t.className = 'sv-t'; t.textContent = text;
  b.replaceChildren(t);
}
async function btnOk(b, text) {
  if (!b) return;
  b.classList.remove('sv-wait'); b.classList.add('sv-ok');
  b.innerHTML = '<svg class="sv-ck" viewBox="0 0 60 60" aria-hidden="true"><path d="M16 31l9 9 19-20"/></svg>';
  const t = document.createElement('span'); t.textContent = text; b.append(t);
  await wait(850);
}
function btnRestore(b) {
  if (!b || !b._sv) return;
  b.classList.remove('sv', 'sv-wait', 'sv-ok');
  b.innerHTML = b._sv.html; b.disabled = b._sv.dis; b.style.minWidth = b._sv.w;
  delete b._sv;
}

async function runOp(body, okText, busyMode) {
  if (state.busy) return;
  state.busy = true;
  const btn = lastBtn && lastBtn.isConnected && lastBtn.closest('#op-sheet, #scr-recon') ? lastBtn : null;
  const del = body.action === 'del';
  if (btn) btnBusy(btn, del ? 'Удаляю…' : 'Сохраняю…'); else startBusy(busyMode || 'income', 'Сохраняю…');
  try {
    const d = await api(Object.assign({ period: state.period }, body));
    if (!d.ok) {
      if (d.error === 'row_changed') { await loadOps(state.period, true); closeOp(); }
      throw new Error(d.error);
    }
    applyOps(d);
    haptic('ok');
    if (btn) { await btnOk(btn, del ? 'Удалено' : 'Сохранено'); btnRestore(btn); } else await stopBusy();
    closeOp();
    toast(okText);
    if (!$('scr-spent').hidden) loadSpent();
  } catch (e) {
    if (btn) btnRestore(btn); else await stopBusy();
    haptic('err');
    toast(errText(e && e.message), true);
  } finally {
    state.busy = false;
  }
}
function saveOp(o, ch) { runOp(Object.assign({ action: 'edit', row: o.row, sig: o.sig }, ch), 'Сохранено ✓'); }
function deleteOp(o) { runOp({ action: 'del', row: o.row, sig: o.sig }, 'Запись удалена', 'spend'); }
function cashMove(o, on) {
  runOp({ action: 'cashmove', row: o.row, sig: o.sig, on }, on ? 'Отмечено: свои наличные → на карту 🔁' : 'Отметка снята — снова приход', on ? 'spend' : 'income');
}

/* нераспознанная SMS: внести вручную или пропустить */
function openUnknown(u) {
  haptic('tap');
  const box = $('op-body');
  box.replaceChildren();
  box.append(el('div', 'op-head'));
  box.firstChild.append(el('div', 'op-sum', '❓ SMS не разобрана'), el('div', 'op-sub', u.time + ' · ' + u.who));
  box.append(el('div', 'op-sms', u.text === '(текст скрыт)' ? 'Текст SMS не сохранился (скрипт скрыл его). Посмотрите в сообщениях банка за это время.' : u.text));
  const rate = Number(state.data && state.data.rate) || 0;
  const auto = u.diff != null && Math.abs(u.diff) >= 0.01;       // сумма = прошлый баланс − этот
  const m = auto ? null : u.text.match(/^\s*(\d+(?:[.,]\d{1,2})?)\s*(GEL|USD)\b/i);
  const f = { kind: auto && u.diff < 0 ? 'income' : 'spend', amount: auto ? String(Math.abs(u.diff)) : (m ? m[1].replace('.', ',') : ''),
              pay: m && /USD/i.test(m[2]) ? 'Карта $' : 'Карта', cat: 'Другое', desc: '', date: toIso(u.time) };
  const mm = u.text.match(/\(\*\d{4}\)\s*([\s\S]*?)\s*Balance/i);
  if (mm) f.desc = mm[1].replace(/\s*\([\d.,]+\s*[A-Z]{3}\)\s*$/, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (auto) {
    const g = Math.abs(u.diff);
    const calc = el('div', 'sms-calc');
    const line = (k, v, cls) => { const r = el('div', 'sc-row' + (cls ? ' ' + cls : '')); r.append(el('span', '', k), el('b', '', v)); return r; };
    calc.append(line('Баланс в прошлой SMS' + (u.prevTime ? ' (' + u.prevTime.slice(0, 16) + ')' : ''), fmt(u.prev) + ' ₾'),
                line('Баланс в этой SMS', fmt(u.bal) + ' ₾'));
    const res = line(u.diff > 0 ? 'Банк списал' : 'Пришло на счёт', '', 'sc-res');
    calc.append(res);
    const sub = el('div', 'sc-sub');
    calc.append(sub);
    if (u.foreign && !/GEL|USD/.test(u.foreign)) calc.append(el('div', 'sc-sub', 'В SMS ' + u.foreign + ' — это цена в валюте магазина, в таблицу пойдёт сумма выше.'));
    box.append(calc);
    var showSum = () => {
      if (f.pay === 'Карта $') {
        res.lastChild.textContent = rate > 0 ? fmt(Math.round(g / rate * 100) / 100) + ' $' : '— $';
        sub.textContent = rate > 0 ? fmt(g) + ' ₾ ÷ курс ' + String(rate).replace('.', ',') + ' — посчитано само' : 'В таблице нет курса доллара';
      } else { res.lastChild.textContent = fmt(g) + ' ₾'; sub.textContent = 'Разница балансов — посчитано само 🔒'; }
    };
    showSum();
    box.append(field('С какого счёта', segControl([['Карта', '💳 Карта ₾'], ['Карта $', '💵 Карта $']], f.pay, (v) => { f.pay = v; showSum(); })));
  } else {
    if (u.text !== '(текст скрыт)') box.append(el('div', 'op-note', 'В этой SMS нет баланса, поэтому сумму не посчитать само — впишите её из сообщения банка.'));
    const kindSeg = segControl([['spend', '− Расход'], ['income', '+ Приход']], f.kind, (v) => { f.kind = v; catWrap.hidden = v !== 'spend'; });
    box.append(field('Что это', kindSeg));
    const am = input(f.amount, { inputMode: 'decimal', placeholder: '0' });
    am.addEventListener('input', () => { f.amount = am.value; check(); });
    const amLabel = field(f.pay === 'Карта $' ? 'Сумма, $' : 'Сумма, ₾', am);
    box.append(amLabel);
    box.append(field('Счёт', segControl([['Карта', '💳 Карта ₾'], ['Карта $', '💵 Карта $'], ['Наличные', '👛 Нал.']], f.pay, (v) => {
      f.pay = v; amLabel.firstChild.textContent = v === 'Карта $' ? 'Сумма, $' : 'Сумма, ₾';
    })));
  }
  const catWrap = field('Категория', chipControl((state.ops && state.ops.cats) || Object.keys(CAT_META), f.cat, (c) => { f.cat = c; }));
  catWrap.hidden = f.kind !== 'spend';
  box.append(catWrap);
  const desc = input(f.desc, { maxLength: 80, placeholder: 'Например: Wildberries' });
  desc.addEventListener('input', () => { f.desc = desc.value; });
  box.append(field('Описание', desc));
  const date = input(f.date, { type: 'date' });
  date.addEventListener('change', () => { f.date = date.value; });
  box.append(field('Дата', date));
  const act = el('div', 'op-actions');
  const add = el('button', 'btn btn-primary', 'Внести'); add.type = 'button';
  add.addEventListener('click', () => runOp({ action: 'smsadd', logRow: u.logRow, kind: f.kind,
    amount: auto && f.pay === 'Карта $' && rate > 0 ? String(Math.round(Math.abs(u.diff) / rate * 100) / 100) : f.amount, pay: f.pay, cat: f.cat, desc: f.desc, date: f.date }, 'Внесено ✓', f.kind === 'income' ? 'income' : 'spend'));
  const skip = el('button', 'btn btn-ghost', 'Это не списание — пропустить'); skip.type = 'button';
  skip.addEventListener('click', () => runOp({ action: 'smsskip', logRow: u.logRow }, 'Пропущено'));
  function check() { add.disabled = !(Number(String(f.amount).replace(',', '.')) > 0); }
  check();
  act.append(add, skip);
  box.append(act);
  openPanel();
}

/* ================= Расходы (как «По месяцам») ================= */
async function loadSpent() {
  try {
    const d = await api({ action: 'spent' });
    if (!d.ok) throw new Error(d.error);
    const same = state.spent && JSON.stringify(state.spent.months) === JSON.stringify(d.months);
    state.spent = d;
    if (state.spMonth === null) state.spMonth = d.curMonth || 0;
    if (!same) renderSpent();
  } catch (e) {
    toast(errText(e && e.message), true);
  }
}
function renderSpent() {
  const d = state.spent;
  if (!d || !d.months || !d.months.length) return;
  const i = Math.max(0, Math.min(d.months.length - 1, state.spMonth));
  const mo = d.months[i];
  $('sp-month').textContent = mo.label;
  $('sp-prev').disabled = i === 0;
  $('sp-next').disabled = i >= d.months.length - 1;
  const total = mo.rows.find((r) => /^Итого/.test(r.cat));
  const income = mo.rows.find((r) => r.cat === 'Приход');
  const lim = d.limits || {};
  const prev = i > 0 ? d.months[i - 1] : null;
  const cats = mo.rows.filter((r) => r !== total && r !== income && (r.num > 0 || lim[r.cat])).sort((a, b) => b.num - a.num);
  cats.forEach((r) => {
    r.limit = lim[r.cat] || 0;
    r.prev = prev ? ((prev.rows.find((x) => x.cat === r.cat) || {}).num || 0) : null;
    r.mi = i;
  });
  const tot = total ? total.num : cats.reduce((s, r) => s + r.num, 0);
  const tb = $('sp-total');
  tb.replaceChildren(el('span', '', 'Потрачено за месяц'), el('b', '', fmt(tot) + ' ₾'));
  const pt = prev && prev.rows.find((r) => /^Итого/.test(r.cat));
  if (pt && pt.num > 0) {                                  // сравнение с прошлым месяцем
    const dp = Math.round((tot - pt.num) / pt.num * 100);
    const less = tot <= pt.num;
    tb.append(el('div', 'sp-cmp',
      (dp === 0 ? '≈ как' : (less ? '▼ на ' + Math.abs(dp) + '% меньше, чем' : '▲ на ' + dp + '% больше, чем')) + ' в ' + prev.label + ' (' + fmt(Math.round(pt.num)) + ' ₾)'));
  }
  const pie = state.spView === 'pie';
  $('sp-list').hidden = pie;
  $('sp-pie').hidden = !pie;
  if (pie) renderPie(cats, tot); else renderBars(cats, tot);
  const inc = $('sp-income');
  inc.replaceChildren();
  if (income && income.num > 0) inc.append(el('span', '', '💵 Приход за месяц'), el('span', '', '+' + fmt(income.num) + ' ₾'));
}

/* цвета секторов — по месту категории в месяце (самая большая — первый цвет) */
const PIE_COLORS = ['#4f7cff', '#ff8a3d', '#22b573', '#a66bff', '#ff5d7a', '#18b6c9', '#f2c230', '#8d6e63', '#7cb342', '#ec6fd0', '#5c6bc0', '#9e9e9e', '#26a69a', '#ffa726', '#78909c', '#d4e157'];
const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function svgEl(tag, attrs) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.keys(attrs || {}).forEach((k) => e.setAttribute(k, attrs[k]));
  return e;
}
function catName(c) { return ((CAT_META[c] || ['✨'])[0]) + ' ' + c; }

function renderBars(cats, tot) {
  const ul = $('sp-list');
  ul.replaceChildren();
  if (!cats.length) { ul.append(el('li', 'muted', 'Трат пока нет')); return; }
  const max = Math.max(1, cats[0].num);
  const bars = [];
  cats.forEach((r, k) => {
    const li = el('li');
    const top = el('div', 'b-top');
    const val = el('b', '', fmt(r.num) + ' ₾');
    val.append(el('span', 'b-pct', tot > 0 ? Math.round(r.num / tot * 100) + '%' : ''));
    top.append(el('span', '', catName(r.cat)), val);
    const line = el('div', 'b-line');
    const bar = el('i');
    bar.style.width = '0%';
    bar.style.transitionDelay = (k * 45) + 'ms';
    if (r.limit) bar.className = 'lim-' + limLevel(r);
    bars.push([bar, (r.limit ? Math.min(100, r.num / r.limit * 100) : Math.max(2, r.num / max * 100)) + '%']);
    line.append(bar);
    li.append(top, line);
    const sub = catSub(r);
    if (sub) li.append(sub);
    li.addEventListener('click', () => openCatOps(r.mi, r.cat));
    li.style.animationDelay = (k * 35) + 'ms';
    ul.append(li);
  });
  if (reduceMotion()) bars.forEach(([b, w]) => { b.style.transition = 'none'; b.style.width = w; });
  else requestAnimationFrame(() => requestAnimationFrame(() => bars.forEach(([b, w]) => { b.style.width = w; })));
}

/* круг с секторами: подписи (значок и %) снаружи у крупных секторов, ниже — легенда с суммами */
function renderPie(cats, tot) {
  const box = $('sp-pie');
  box.replaceChildren();
  if (!cats.length || !(tot > 0)) { box.append(el('p', 'muted center-text', 'Трат пока нет')); return; }
  const sum = cats.reduce((s, r) => s + Math.max(0, r.num), 0) || 1;
  const W = 340, H = 290, cx = W / 2, cy = H / 2, R = 88, SW = 38, C = 2 * Math.PI * R;
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'pie-svg', role: 'img', 'aria-label': 'Расходы по категориям' });
  svg.append(svgEl('circle', { cx, cy, r: R, fill: 'none', class: 'pie-track', 'stroke-width': SW }));
  const g = svgEl('g', { transform: 'rotate(-90 ' + cx + ' ' + cy + ')' });
  svg.append(g);
  const segs = [], labels = [];
  let acc = 0;
  const gap = cats.length > 1 ? 2 : 0;
  cats.forEach((r, k) => {
    if (!(r.num > 0)) return;
    const frac = r.num / sum, color = PIE_COLORS[k % PIE_COLORS.length];
    const len = Math.max(0.5, frac * C - gap);
    const c = svgEl('circle', { cx, cy, r: R, fill: 'none', stroke: color, 'stroke-width': SW,
      'stroke-dasharray': '0 ' + C, 'stroke-dashoffset': String(-acc * C), class: 'pie-seg' });
    c.style.transitionDelay = (k * 70) + 'ms';
    c.addEventListener('click', () => openCatOps(r.mi, r.cat));
    g.append(c);
    segs.push([c, len + ' ' + C]);
    if (frac >= 0.04) {                                     // подпись снаружи сектора
      const a = (acc + frac / 2) * 2 * Math.PI - Math.PI / 2;
      const r1 = R + SW / 2 + 3, r2 = R + SW / 2 + 14, r3 = R + SW / 2 + 22;
      const x1 = cx + r1 * Math.cos(a), y1 = cy + r1 * Math.sin(a), x2 = cx + r2 * Math.cos(a), y2 = cy + r2 * Math.sin(a);
      const right = Math.cos(a) >= 0;
      const lg = svgEl('g', { class: 'pie-lab' });
      lg.style.transitionDelay = (300 + k * 70) + 'ms';
      lg.append(svgEl('line', { x1, y1, x2, y2, stroke: color, 'stroke-width': 1.5 }));
      const t = svgEl('text', { x: cx + r3 * Math.cos(a) + (right ? -2 : 2), y: cy + r3 * Math.sin(a) + 4, 'text-anchor': right ? 'start' : 'end' });
      t.textContent = (CAT_META[r.cat] || ['✨'])[0] + ' ' + Math.round(frac * 100) + '%';
      lg.append(t);
      svg.append(lg);
      labels.push(lg);
    }
    acc += frac;
  });
  const t1 = svgEl('text', { x: cx, y: cy + 2, 'text-anchor': 'middle', class: 'pie-total' });
  t1.textContent = fmt(Math.round(tot)) + ' ₾';
  const t2 = svgEl('text', { x: cx, y: cy + 22, 'text-anchor': 'middle', class: 'pie-cap' });
  t2.textContent = 'потрачено';
  svg.append(t1, t2);
  box.append(svg);
  const leg = el('ul', 'legend');
  cats.forEach((r, k) => {
    const li = el('li');
    const dot = el('i'); dot.style.background = PIE_COLORS[k % PIE_COLORS.length];
    const val = el('b', '', fmt(r.num) + ' ₾');
    val.append(el('span', 'b-pct', Math.round(Math.max(0, r.num) / tot * 100) + '%'));
    const nm = el('div', 'lg-main');
    nm.append(el('span', 'lg-name', catName(r.cat)));
    const sub = catSub(r);
    if (sub) nm.append(sub);
    li.append(dot, nm, val);
    li.style.animationDelay = (150 + k * 35) + 'ms';
    li.addEventListener('click', () => openCatOps(r.mi, r.cat));
    leg.append(li);
  });
  box.append(leg);
  const go = () => { segs.forEach(([c, d]) => c.setAttribute('stroke-dasharray', d)); labels.forEach((l) => l.classList.add('on')); svg.classList.add('on'); };
  if (reduceMotion()) { svg.classList.add('still'); go(); } else requestAnimationFrame(() => requestAnimationFrame(go));
}

function limLevel(r) { return r.num >= r.limit ? 'over' : r.num >= 0.8 * r.limit ? 'warn' : 'ok'; }
/* строка под категорией: лимит (осталось / перерасход) и разница с прошлым месяцем */
function catSub(r) {
  const parts = [];
  if (r.limit) {
    const left = Math.round((r.limit - r.num) * 100) / 100;
    parts.push(el('span', 'lim-txt lim-' + limLevel(r), left >= 0 ? 'осталось ' + fmt(left) + ' из ' + fmt(r.limit) + ' ₾' : '⚠ перерасход ' + fmt(-left) + ' ₾ из ' + fmt(r.limit)));
  }
  if (r.prev !== null && r.prev !== undefined) {
    const dlt = Math.round(r.num - r.prev);
    if (Math.abs(dlt) >= 1) parts.push(el('span', 'delta', 'в прошлом ' + fmt(Math.round(r.prev)) + ' ₾'));
    else if (r.prev > 0) parts.push(el('span', 'delta', 'как в прошлом'));
  }
  if (!parts.length) return null;
  const box = el('div', 'b-sub');
  parts.forEach((x) => box.append(x));
  return box;
}

/* нажатие на сектор / полоску: операции этой категории за месяц учёта */
async function openCatOps(mi, cat) {
  const d = state.spent;
  const mo = d && d.months[mi];
  if (!mo) return;
  haptic('tap');
  const box = $('op-body');
  box.replaceChildren();
  const head = el('div', 'op-head');
  const sub = el('div', 'op-sub', mo.label + ' · с 10-го по 9-е');
  head.append(el('div', 'op-sum op-title', catName(cat)), sub);
  const wait = el('p', 'muted center-text', 'Загружаю…');
  const ul = el('ul', 'ops');
  box.append(head, wait, ul);
  openPanel();
  try {
    const r = await api({ action: 'catops', month: mi, cat });
    if (!r.ok) throw new Error(r.error);
    wait.remove();
    if (!r.ops.length) { box.append(el('p', 'muted center-text', 'Операций нет')); return; }
    const total = r.ops.reduce((s, o) => s + (o.inc ? -o.num : o.num), 0);
    sub.textContent = mo.label + ' · ' + r.ops.length + ' ' + plural(r.ops.length, 'операция', 'операции', 'операций') + ' · ' + fmt(Math.round(total * 100) / 100) + ' ₾';
    r.ops.forEach((o, k) => { const li = opItem(o); li.style.animationDelay = (k * 25) + 'ms'; li.classList.add('rise'); ul.append(li); });
  } catch (e) {
    wait.textContent = errText(e && e.message);
  }
}
function plural(n, one, few, many) {
  const a = n % 10, b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
}

/* лимиты по категориям: сколько можно тратить в месяц */
function openLimits() {
  haptic('tap');
  const lim = {};
  const have = (state.spent && state.spent.limits) || {};
  Object.keys(have).forEach((c) => { lim[c] = String(have[c]).replace('.', ','); });
  const d = state.spent, mo = d && d.months[Math.max(0, Math.min(d.months.length - 1, state.spMonth))];
  const box = $('op-body');
  box.replaceChildren();
  const head = el('div', 'op-head');
  head.append(el('div', 'op-sum op-title', '🎯 Лимиты на месяц'),
    el('div', 'op-sub', 'Пусто — без лимита. На 80% и при превышении придёт сообщение в Telegram обоим.'));
  box.append(head);
  const list = el('div', 'lim-list');
  ((state.data && state.data.cats) || Object.keys(CAT_META)).forEach((c) => {
    const row = el('label', 'lim-row');
    const now = mo ? ((mo.rows.find((r) => r.cat === c) || {}).num || 0) : 0;
    const name = el('span', 'lim-name');
    name.append(el('span', '', catName(c)), el('small', '', now > 0 ? 'сейчас ' + fmt(Math.round(now)) + ' ₾' : ''));
    const inp = input(lim[c] || '', { inputMode: 'decimal', placeholder: '—', maxLength: 8 });
    inp.addEventListener('input', () => { lim[c] = inp.value; });
    row.append(name, inp, el('span', 'lim-cur', '₾'));
    list.append(row);
  });
  box.append(list);
  const act = el('div', 'op-actions');
  const save = el('button', 'btn btn-primary', 'Сохранить лимиты'); save.type = 'button';
  save.addEventListener('click', () => saveLimits(lim));
  act.append(save);
  box.append(act);
  openPanel();
}
async function saveLimits(lim) {
  if (state.busy) return;
  const clean = {};
  for (const c of Object.keys(lim)) {
    const v = parseNum(lim[c]);
    if (v === null || v === 0) continue;
    if (isNaN(v) || v < 0) { toast('«' + c + '»: введите число', true); return; }
    clean[c] = v;
  }
  state.busy = true;
  const btn = lastBtn && lastBtn.isConnected ? lastBtn : null;
  if (btn) btnBusy(btn, 'Сохраняю…'); else startBusy('income', 'Сохраняю…');
  try {
    const d = await api({ action: 'limits', limits: clean });
    if (!d.ok) throw new Error(d.error);
    state.spent = Object.assign({}, state.spent, d);
    if (btn) { await btnOk(btn, 'Сохранено'); btnRestore(btn); } else await stopBusy();
    closeOp();
    renderSpent();
    haptic('ok');
    toast('Лимиты сохранены ✓');
  } catch (e) {
    if (btn) btnRestore(btn); else await stopBusy();
    haptic('err');
    toast(errText(e && e.message), true);
  } finally {
    state.busy = false;
  }
}

/* «Можно тратить в день» по дням периода — нажатие на верхнюю карточку «Внести» */
async function openDaily() {
  if (state.busy) return;
  haptic('tap');
  const box = $('op-body');
  box.replaceChildren();
  const head = el('div', 'op-head');
  const sub = el('div', 'op-sub', 'Загружаю…');
  head.append(el('div', 'op-sum op-title', '📈 Можно тратить в день'), sub);
  const wrap = el('div', 'daily');
  box.append(head, wrap);
  openPanel();
  try {
    const d = await api({ action: 'daily' });
    if (!d.ok) throw new Error(d.error);
    sub.textContent = 'Период ' + d.periodLabel + ' · нажмите на день';
    drawDaily(wrap, d.points || []);
  } catch (e) {
    sub.textContent = errText(e && e.message);
  }
}
function drawDaily(wrap, pts) {
  wrap.replaceChildren();
  if (!pts.length) { wrap.append(el('p', 'muted center-text', 'Пока нет данных')); return; }
  const W = 340, H = 190, L = 38, R = 12, T = 14, B = 24;
  const vals = pts.map((p) => p.perDay);
  const hi = Math.max(1, ...vals) * 1.15, lo = Math.min(0, ...vals);
  const X = (k) => pts.length === 1 ? (L + W - R) / 2 : L + (W - L - R) * k / (pts.length - 1);
  const Y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'daily-svg', role: 'img', 'aria-label': 'Можно тратить в день по дням' });
  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', { id: 'dg', x1: 0, y1: 0, x2: 0, y2: 1 });
  [['0', '.35'], ['1', '0']].forEach(([o, a]) => {             // цвет через style: var() в атрибутах SVG не работает
    const st = svgEl('stop', { offset: o });
    st.style.stopColor = 'var(--accent)'; st.style.stopOpacity = a;
    grad.append(st);
  });
  defs.append(grad);
  svg.append(defs);
  [0, 0.5, 1].forEach((f) => {                                // сетка с подписями
    const v = lo + (hi - lo) * f, y = Y(v);
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: y, y2: y, class: 'd-grid' }));
    const t = svgEl('text', { x: L - 6, y: y + 4, 'text-anchor': 'end', class: 'd-ax' });
    t.textContent = Math.round(v);
    svg.append(t);
  });
  const y0 = Y(pts[0].perDay);                                  // уровень в начале периода
  svg.append(svgEl('line', { x1: L, x2: W - R, y1: y0, y2: y0, class: 'd-start' }));
  const line = pts.map((p, k) => (k ? 'L' : 'M') + X(k).toFixed(1) + ' ' + Y(p.perDay).toFixed(1)).join(' ');
  const area = svgEl('path', { d: line + ' L' + X(pts.length - 1).toFixed(1) + ' ' + Y(lo) + ' L' + X(0).toFixed(1) + ' ' + Y(lo) + ' Z', fill: 'url(#dg)', class: 'd-area' });
  const path = svgEl('path', { d: line, class: 'd-line', pathLength: '1' });
  svg.append(area, path);
  const lab = (k) => { const t = svgEl('text', { x: X(k), y: H - 6, 'text-anchor': k === 0 ? 'start' : k === pts.length - 1 ? 'end' : 'middle', class: 'd-ax' }); t.textContent = ymdLabel(pts[k].ymd); svg.append(t); };
  lab(0); if (pts.length > 2) lab(Math.floor((pts.length - 1) / 2)); if (pts.length > 1) lab(pts.length - 1);
  const cursor = svgEl('line', { y1: T, y2: H - B, class: 'd-cur' });
  svg.append(cursor);
  const dots = pts.map((p, k) => { const c = svgEl('circle', { cx: X(k), cy: Y(p.perDay), r: 3, class: 'd-dot' + (p.perDay < 0 ? ' neg' : '') }); c.style.transitionDelay = (400 + k * 30) + 'ms'; svg.append(c); return c; });
  wrap.append(svg);
  const info = el('div', 'd-info');
  wrap.append(info);
  let sel = -1;
  function pick(k) {
    if (k === sel) return;
    if (sel >= 0) dots[sel].setAttribute('r', 3);
    sel = k;
    dots[k].setAttribute('r', 6);
    cursor.setAttribute('x1', X(k)); cursor.setAttribute('x2', X(k));
    const p = pts[k];
    info.replaceChildren();
    const row = (a, b) => { const r = el('div', 'd-row'); r.append(el('span', '', a), el('b', '', b)); info.append(r); };
    info.append(el('div', 'd-day', ymdLabel(p.ymd, true) + (k === pts.length - 1 ? ' · сегодня' : '')));
    row('Можно тратить в день', fmt(p.perDay) + ' ₾');
    row('Потрачено за день', p.spent ? fmt(p.spent) + ' ₾' : '—');
    row('Свободно на конец дня', fmt(p.free) + ' ₾');
    row('Дней до 25-го', String(p.left));
  }
  function nearest(ev) {
    const b = svg.getBoundingClientRect(), x = ((ev.touches ? ev.touches[0].clientX : ev.clientX) - b.left) / b.width * W;
    let k = 0, dmin = Infinity;
    pts.forEach((p, i) => { const dd = Math.abs(X(i) - x); if (dd < dmin) { dmin = dd; k = i; } });
    return k;
  }
  svg.addEventListener('click', (ev) => { const k = nearest(ev); if (k !== sel) haptic('tap'); pick(k); });
  svg.addEventListener('touchmove', (ev) => { pick(nearest(ev)); }, { passive: true });
  pick(pts.length - 1);
  const first = pts[0].perDay, now = pts[pts.length - 1].perDay;
  const dl = Math.round((now - first) * 100) / 100;
  wrap.append(el('div', 'd-trend ' + (dl >= 0 ? 'good' : 'bad'),
    pts.length > 1 ? 'В начале периода было ' + fmt(first) + ' ₾ в день, сейчас ' + fmt(now) + ' ₾ (' + (dl >= 0 ? '+' : '−') + fmt(Math.abs(dl)) + ' ₾). Пунктир — уровень начала.' : 'Период только начался.'));
  if (reduceMotion()) svg.classList.add('on', 'still');
  else requestAnimationFrame(() => requestAnimationFrame(() => svg.classList.add('on')));
}
function ymdLabel(x, full) {
  const d = String(x % 100).padStart(2, '0'), m = String(Math.floor(x / 100) % 100).padStart(2, '0');
  return full ? d + '.' + m + '.' + Math.floor(x / 10000) : d + '.' + m;
}

/* потянуть экран вниз — обновить (на вкладках) */
function initPull() {
  // «потянуть вниз»: тёмный кружок, кольцо заполняется по мере тяги; обновление — бегущая светящаяся дуга; готово — зелёная галочка
  const ind = el('div', 'ptr');
  ind.innerHTML = '<svg class="ptr-ring" viewBox="0 0 40 40" aria-hidden="true"><circle class="trk" cx="20" cy="20" r="16"/><circle class="arc" cx="20" cy="20" r="16"/></svg>' +
    '<svg class="ptr-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v12M6.5 11.5 12 17l5.5-5.5"/></svg>' +
    '<svg class="ptr-ck" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12.5l4 4 8-9"/></svg>';
  document.body.append(ind);
  let y0 = null, dy = 0, busy = false;
  const active = () => TAB_SCREENS.find((id) => !$(id).hidden);
  const reset = () => { ind.style.opacity = ''; ind.style.transform = ''; ind.style.removeProperty('--p'); ind.classList.remove('ready', 'done'); };
  document.addEventListener('touchstart', (e) => {
    y0 = null;
    if (busy || state.busy || !active() || !$('op-sheet').hidden || !$('sheet').hidden) return;
    if (document.body.classList.contains('typing') || window.scrollY > 0) return;
    if (e.target.closest && e.target.closest('.daily-svg, input, .keypad')) return;
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    dy = e.touches[0].clientY - y0;
    if (dy <= 0 || window.scrollY > 0) { reset(); return; }
    const p = Math.min(1, dy / 90);
    ind.style.opacity = String(p);
    ind.style.transform = 'translate(-50%, ' + Math.min(dy * 0.55, 64) + 'px)';
    ind.style.setProperty('--p', p.toFixed(3));
    if (p >= 1 && !ind.classList.contains('ready')) { ind.classList.add('ready'); haptic('tap'); }
  }, { passive: true });
  document.addEventListener('touchend', async () => {
    if (y0 === null) return;
    y0 = null;
    if (dy < 90) { reset(); return; }
    busy = true;
    ind.classList.add('spin');
    let ok = false;
    try { await refreshAll(active()); haptic('ok'); ok = true; }
    catch (e) { toast(errText(e && e.message), true); }
    ind.classList.remove('spin');
    if (ok) { ind.classList.add('done'); await new Promise((r) => setTimeout(r, 650)); }
    ind.classList.add('hide');
    await new Promise((r) => setTimeout(r, 220));
    busy = false; ind.classList.remove('hide'); reset();
  });
}
async function refreshAll(tab) {
  const d = await api({ action: 'state' });
  if (!d.ok) throw new Error(d.error);
  if (d.registered) { state.data = Object.assign({}, state.data, d); saveCache(d); refreshMain(); }
  if (tab === 'scr-ops' || tab === 'scr-recon') { await loadOps(state.period); if (tab === 'scr-recon') renderRecon(); }
  else if (tab === 'scr-spent') { state.spent = null; await loadSpent(); }
  else loadOps(state.period, true);
  toast('Обновлено ✓');
}

/* ================= Сверка с банком ================= */
function parseNum(s) { const t = String(s || '').trim().replace(/\s/g, '').replace(',', '.'); return t === '' ? null : Number(t); }
function renderRecon() {
  const d = state.data;
  if (!d) return;
  $('rc-card').textContent = d.card || '—';
  $('rc-usd').textContent = d.reserve || '—';
  $('rc-jcard').textContent = d.jcard || '—';
  reconDiff();
  const cl = (state.ops && state.ops.corr) || [];
  const lastC = cl.length ? String(cl[cl.length - 1].text || '').match(/^(\d{2})\.(\d{2})/) : null;
  $('rc-last').textContent = lastC ? '✓ последняя сверка ' + lastC[1] + '.' + lastC[2] : '';
  const corr = (state.ops && state.ops.corr) || [];
  $('rc-corr-wrap').hidden = corr.length === 0;
  const ul = $('rc-corr');
  ul.replaceChildren();
  corr.slice().reverse().forEach((c) => {
    const li = el('li');
    const main = el('div', 'o-main');
    main.append(el('div', 'o-meta', c.text));
    li.append(main, el('div', 'o-sum', (Number(String(c.sum).replace(',', '.')) > 0 ? '+' : '') + c.sum + ' ' + (c.cur === 'USD' ? '$' : '₾')));
    li.addEventListener('click', () => { haptic('tap'); li.classList.toggle('open'); });   // нажатие — текст целиком
    ul.append(li);
  });
}
function reconDiff() {
  const d = state.data || {};
  let any = false, bad = false;
  const jNum = d.jcardNum !== undefined ? d.jcardNum : parseNum(String(d.jcard || '').replace(/[^\d,.\-−]/g, '').replace('−', '-'));
  [['rc-card-in', 'rc-card-diff', d.cardNum, '₾'], ['rc-jcard-in', 'rc-jcard-diff', jNum, '₾'], ['rc-usd-in', 'rc-usd-diff', d.usdNum, '$']].forEach(([inp, out, cur, sign]) => {
    const v = parseNum($(inp).value), o = $(out);
    o.className = 'recon-diff';
    if (v === null) { o.textContent = ''; return; }
    if (isNaN(v)) { o.textContent = 'Введите число'; bad = true; return; }
    const diff = Math.round((v - (cur || 0)) * 100) / 100;
    if (Math.abs(diff) < 0.01) { o.textContent = '✓ Совпадает'; return; }
    any = true;
    o.classList.add(diff > 0 ? 'plus' : 'minus');
    o.textContent = (diff > 0 ? 'В банке больше на ' : 'В банке меньше на ') + fmt(Math.abs(diff)) + ' ' + sign + ' — запишу корректировку ' + (diff > 0 ? '+' : '−') + fmt(Math.abs(diff)) + ' ' + sign;
  });
  const b = $('rc-save');
  b.disabled = !any || bad;
  b.textContent = any && !bad ? 'Записать корректировку' : 'Нечего записывать';
}
function saveRecon() {
  const card = parseNum($('rc-card-in').value), usd = parseNum($('rc-usd-in').value), jcard = parseNum($('rc-jcard-in').value);
  runOp({ action: 'recon', card: card === null ? '' : card, usd: usd === null ? '' : usd, jcard: jcard === null ? '' : jcard, note: $('rc-note').value.trim() }, 'Корректировка записана ✓')
    .then(() => { if (!state.busy) { $('rc-card-in').value = ''; $('rc-usd-in').value = ''; $('rc-jcard-in').value = ''; $('rc-note').value = ''; reconDiff(); } });
}

function switchTab(id) {
  haptic('tap');
  closeOp();
  show(id);
  window.scrollTo({ top: 0 });
  if (id === 'scr-ops') { renderOps(); if (!state.ops) loadOps(state.period); else loadOps(state.period, true); }
  if (id === 'scr-spent') { renderSpent(); loadSpent(); }
  if (id === 'scr-recon') { renderRecon(); if (!state.ops) loadOps(state.period, true); }
}

function goBack() {
  if (!$('op-sheet').hidden) return closeOp();
  if (!$('sheet').hidden) return closeSheet();
}

/* ---------- события ---------- */
function bind() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  $('ops-prev').addEventListener('click', () => { haptic('tap'); loadOps(state.period + 1); });
  $('ops-next').addEventListener('click', () => { if (state.period > 0) { haptic('tap'); loadOps(state.period - 1); } });
  $('sp-view').replaceWith(Object.assign(segControl([['pie', '◔ Круг'], ['bars', '☰ Полосы']], state.spView, (v) => {
    state.spView = v; try { localStorage.setItem('spView', v); } catch (e) {} renderSpent();
  }), { id: 'sp-view' }));
  $('sp-view').classList.add('sp-view');
  $('sp-lim').addEventListener('click', openLimits);
  $('form').querySelector('.balance').addEventListener('click', openDaily);
  initPull();
  $('sp-prev').addEventListener('click', () => { state.spMonth--; haptic('tap'); renderSpent(); });
  $('sp-next').addEventListener('click', () => { state.spMonth++; haptic('tap'); renderSpent(); });
  $('op-back').addEventListener('click', closeOp);
  ['rc-card-in', 'rc-jcard-in', 'rc-usd-in'].forEach((id) => $(id).addEventListener('input', reconDiff));
  // сверка: открыта только одна строка; поле не фокусируем сами — на iPhone (Telegram) программный фокус
  // ставит курсор без клавиатуры, и потом нажатие на поле её уже не открывает (жалоба владельца 06.12.2026)
  document.querySelectorAll('.rc-head').forEach((h) => h.addEventListener('click', () => {
    const body = h.nextElementSibling;
    const open = body.hidden;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.querySelectorAll('.rc-item').forEach((it) => {
      const b = it.querySelector('.rc-body');
      const on = open && b === body;
      b.hidden = !on;
      it.classList.toggle('open', on);
    });
    haptic('tap');
    $('rc-save-wrap').hidden = !document.querySelector('.rc-body:not([hidden])');
  }));
  $('rc-save').addEventListener('click', saveRecon);
  $('amount').addEventListener('click', () => { if (!state.amount) { toast('Наберите сумму на кнопках ниже 👇'); bump(); } });
  $('keypad').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (b) press(b.dataset.k);
  });
  document.querySelectorAll('.seg-btn').forEach((b) => b.addEventListener('click', () => {
    state.day = b.dataset.day;
    document.querySelectorAll('.seg-btn').forEach((x) => {
      const on = x === b;
      x.classList.toggle('on', on);
      x.setAttribute('aria-checked', String(on));
    });
    haptic('tap');
  }));
  $('desc').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ev.target.blur(); });
  $('desc').addEventListener('focus', () => {
    document.body.classList.add('typing');
    setTimeout(() => $('desc').scrollIntoView({ block: 'center', behavior: 'smooth' }), 350);   // после появления клавиатуры
  });
  $('desc').addEventListener('blur', () => { document.body.classList.remove('typing'); fitHeight(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
  $('save').addEventListener('click', save);
  document.querySelectorAll('.mode-btn').forEach((b) => b.addEventListener('click', () => { haptic('tap'); setMode(b.dataset.mode); }));
  $('sheet-back').addEventListener('click', closeSheet);
  $('err-retry').addEventListener('click', load);
  $('done-more').addEventListener('click', () => { resetForm(); show('scr-main'); });
  $('done-close').addEventListener('click', () => { if (tg && tg.close && !DEMO) tg.close(); else { resetForm(); show('scr-main'); } });
  $('done-undo').addEventListener('click', undo);
  if (tg && tg.BackButton) tg.BackButton.onClick(goBack);
  // физическая клавиатура (на компьютере)
  document.addEventListener('keydown', (ev) => {
    const ae = document.activeElement;
    if ((ae && /^(INPUT|TEXTAREA)$/.test(ae.tagName)) || $('scr-main').hidden || !$('op-sheet').hidden) return;
    if (/^[0-9]$/.test(ev.key)) press(ev.key);
    else if (ev.key === ',' || ev.key === '.') press(',');
    else if (ev.key === 'Backspace') press('del');
    else if (ev.key === 'Enter') save();
  });
}

/* ---------- демо без Telegram (?demo=1): данные как в таблице на 02.12.2026 ---------- */
const DEMO_ROWS = [
  // [дата, сумма, категория, описание, кто, чем платили, $, приход, из SMS, розовая]
  ['25.11.2026', 35, 'Продукты', 'Сняли с карты и потратили на продукты', 'Юлия', 'Карта', '', '', 0, 0],
  ['25.11.2026', 46, 'Продукты', 'Рынок', 'Юлия', 'Наличные', '', '', 0, 0],
  ['26.11.2026', 7, 'Продукты', 'шоколадка', 'Юлия', 'Наличные', '', '', 0, 0],
  ['26.11.2026', 61.01, 'Подписки и связь', 'ANTHROPIC* CLAUDE SUB (23.6 $ × 2.585)', 'Андрей', 'Карта $', 23.6, '', 1, 0],
  ['26.11.2026', 62.58, 'Продукты', 'AgroHub', 'Андрей', 'Карта', '', '', 1, 0],
  ['26.11.2026', 0.44, 'Продукты', 'Возврат: AgroHub', 'Андрей', 'Карта', '', '+', 1, 0],
  ['26.11.2026', 600, 'Приход', 'Приход наличных', 'Юлия', 'Наличные', '', '+', 0, 0],
  ['26.11.2026', 1000, 'Приход', 'Пополнение карты', 'Андрей', 'Карта', '', '+', 1, 0],
  ['27.11.2026', 50, 'Другое', 'smile galery ltd', 'Андрей', 'Карта', '', '', 1, 1],
  ['27.11.2026', 46.69, 'Продукты', 'AgroHub', 'Андрей', 'Карта', '', '', 1, 0],
  ['27.11.2026', 100, 'Переводы', 'Перевод', 'Андрей', 'Карта', '', '', 1, 0],
  ['27.11.2026', 45.1, 'Продукты', 'GOODWILL', 'Андрей', 'Карта', '', '', 1, 0],
  ['28.11.2026', 251.96, 'Другое', 'WILDBERRIES (8448.73 KGS)', 'Андрей', 'Карта', '', '', 1, 1],
  ['28.11.2026', 5, 'Другое', 'LTD ONE', 'Андрей', 'Карта', '', '', 1, 1],
  ['28.11.2026', 280, 'Другое', 'outlet', 'Андрей', 'Карта', '', '', 1, 1],
  ['28.11.2026', 67.36, 'Другое', 'BIU BIU', 'Андрей', 'Карта', '', '', 1, 1],
  ['29.11.2026', 32, 'Кафе и рестораны', 'IM TATIANA TSIVADZE', 'Андрей', 'Карта', '', '', 1, 0],
  ['29.11.2026', 26, 'Дом и быт', 'Jysk', 'Андрей', 'Карта', '', '', 1, 0],
  ['29.11.2026', 83, 'Продукты', 'Косой переулок', 'Юлия', 'Наличные', '', '', 0, 0],
  ['29.11.2026', 43.3, 'Продукты', 'GOODWILL', 'Андрей', 'Карта', '', '', 1, 0],
  ['30.11.2026', 14, 'Продукты', 'Продукты', 'Андрей', 'Наличные', '', '', 0, 0],
  ['01.12.2026', 11.4, 'Продукты', 'Магазин 24/7 (Lekari)', 'Андрей', 'Карта', '', '', 1, 0],
  ['01.12.2026', 50.5, 'ЖКХ', 'EP Georgia Supply', 'Андрей', 'Карта', '', '', 1, 0],
  ['01.12.2026', 68, 'ЖКХ', 'ЖКХ (перевод)', 'Андрей', 'Карта', '', '', 1, 0],
  ['02.12.2026', 65.57, 'Налоги', 'Налог', 'Андрей', 'Карта', '', '', 1, 0],
  ['02.12.2026', 85, 'Приход', 'Пополнение карты', 'Андрей', 'Карта', '', '+', 1, 0],
  ['02.12.2026', 12, 'Продукты', 'Продукты', 'Юлия', 'Наличные', '', '', 0, 0],
  ['02.12.2026', 71, 'Другое', 'Отправление сочинения', 'Андрей', 'Наличные', '', '', 0, 0],
  ['02.12.2026', -85, 'Приход', 'Перенос наличных на карту', 'Андрей', 'Наличные', '', '+', 0, 0]
];
const demo = { reg: true, cash: 337, card: 144.85, usd: 0, rate: 2.581, nextRow: 100, seen: {},
  rows: DEMO_ROWS.map((r, i) => ({ row: 30 + i, date: r[0], num: r[1], cat: r[2], desc: r[3], who: r[4], pay: r[5], usd: r[6], inc: r[7] === '+', sms: !!r[8], pink: !!r[9] })),
  unknown: [{ logRow: 40, time: '01.12.2026 10:12', who: 'Андрей', text: '12.30KGS (*4504) WILDBERRIES Balance: 270.11GEL 01/12/26 10:11',
              foreign: '12.30 KGS', bal: 270.11, prev: 270.48, prevTime: '30.11.2026 19:02:11', diff: 0.37 }],
  info: [{ time: '26.11.2026 18:02', ymd: 20261126, text: 'Снятие 40 ₾: карта → наличные' }, { time: '01.12.2026 18:07', ymd: 20261201, text: 'Обмен 0.19 USD → 0.49 GEL, курс 2.581' }],
  corr: [{ text: '26.11.2026 · Карта ₾. По банку на карте 81,88 ₾, таблица показывала 79,99 ₾.', sum: '1,89', cur: 'GEL' },
         { text: '01.12.2026 · Карта ₾. Wildberries 28.11 банк списал с долларового счёта', sum: '250,96', cur: 'GEL' },
         { text: '01.12.2026 · Доллары. По банку 0 $, таблица показывала 99,51 $.', sum: '-99,51', cur: 'USD' }],
  limits: { 'Кафе и рестораны': 110, 'Продукты': 800, 'Красота': 400 },
  months: [{ label: 'окт. 2026', y: 2026, m: 10, rows: [['Продукты', 910], ['Кафе и рестораны', 160], ['Транспорт и такси', 45], ['Дом и быт', 80], ['Здоровье и аптека', 30], ['Красота', 120], ['Одежда и обувь', 210], ['Подписки и связь', 118], ['ЖКХ', 150], ['Переводы', 100], ['Другое', 60], ['Приход', 1500], ['Итого за месяц', 1923]] },
           { label: 'нояб. 2026', y: 2026, m: 11, rows: [['Продукты', 849], ['Кафе и рестораны', 101], ['Транспорт и такси', 0], ['Дом и быт', 26], ['Здоровье и аптека', 50], ['Красота', 252], ['Одежда и обувь', 322], ['Подарки', 0], ['Развлечения и отдых', 0], ['Подписки и связь', 120], ['ЖКХ', 138], ['Аренда', 0], ['Рассрочка', 0], ['Налоги', 66], ['Переводы', 100], ['Другое', 96], ['Приход', 1600], ['Итого за месяц', 2120]] },
           { label: 'дек. 2026', y: 2026, m: 12, rows: [['Продукты', 0], ['Итого за месяц', 0], ['Приход', 0]] }]
};
function demoSum(n) { return (n < 0 ? '-' : '') + fmt(Math.abs(n)) + ' ₾'; }
function demoMoved(r) { return demo.rows.some((x) => x.date === r.date && x.desc === 'Перенос наличных на карту' && Math.abs(x.num + r.num) < 0.005); }
function demoKind(r) {
  if (r.cat === 'Приход' && r.desc.indexOf('Перенос наличных на карту') === 0) return 'move';
  if (r.cat === 'Приход' && r.inc && r.pay !== 'Наличные') return 'deposit';
  if (r.cat === 'Приход' && r.inc) return 'income';
  return r.inc ? 'refund' : 'spend';
}
function demoState() {
  return { ok: true, registered: true, name: 'Андрей', cats: Object.keys(CAT_META),
    catRank: ['Продукты', 'Другое', 'Кафе и рестораны', 'Подписки и связь', 'Одежда и обувь'],
    cash: fmt(demo.cash) + ' ₾', cashNum: demo.cash, card: fmt(demo.card) + ' ₾', cardNum: demo.card, jcard: '934,90 ₾', usdNum: demo.usd,
    reserve: fmt(demo.usd) + ' $', rate: demo.rate, perDay: '20,95 ₾', recent: [] };
}
function demoOps(period) {
  const s = demoState();
  s.period = period || 0;
  s.periodLabel = period ? 'с 25.10 по 24.11' : 'с 25.11 по 24.12';
  s.ops = period ? [] : demo.rows.map((r) => {
    const kind = demoKind(r);
    return { row: r.row, date: r.date, ymd: ymdOf(r.date), sum: demoSum(r.num), num: r.num, cat: r.cat, desc: r.desc, who: r.who, pay: r.pay,
      usd: r.usd ? fmt(r.usd) : '', inc: r.inc, kind, sms: r.sms, pink: r.pink, moved: kind === 'deposit' && demoMoved(r), sig: String(r.row) };
  }).sort((a, b) => b.ymd - a.ymd || b.row - a.row);
  s.unknown = period ? [] : demo.unknown.slice();
  s.info = period ? [] : demo.info.slice();
  s.corr = demo.corr.slice();
  return s;
}
function demoBalance(r, sign) {                       // как формулы «Сводки»: строка влияет на карту, $ или наличные
  const v = (r.inc ? 1 : -1) * sign;
  if (r.pay === 'Наличные') demo.cash = Math.round((demo.cash + v * r.num) * 100) / 100;
  else if (r.pay === 'Карта $') demo.usd = Math.round((demo.usd + v * (Number(r.usd) || 0)) * 100) / 100;
  else demo.card = Math.round((demo.card + v * r.num) * 100) / 100;
}
function demoApi(b) {
  return new Promise((ok) => setTimeout(() => {
    const find = () => demo.rows.find((r) => r.row === Number(b.row));
    if (b.action === 'state') return ok(demo.reg ? demoState() : { ok: true, registered: false, canJoin: true, names: ['Андрей', 'Юлия'] });
    if (b.action === 'register') { demo.reg = true; return ok(demoState()); }
    if (b.action === 'ops') return ok(demoOps(b.period));
    if (b.action === 'spent') {
      const s = demoState();
      s.months = demo.months.map((m) => ({ label: m.label, y: m.y, m: m.m, rows: m.rows.map(([cat, num]) => ({ cat, num, sum: num ? fmt(num) + ' ₾' : '–' })) }));
      s.curMonth = 1;
      s.limits = Object.assign({}, demo.limits);
      return ok(s);
    }
    if (b.action === 'limits') {
      demo.limits = Object.assign({}, b.limits);
      const s = demoState();
      s.months = demo.months.map((m) => ({ label: m.label, y: m.y, m: m.m, rows: m.rows.map(([cat, num]) => ({ cat, num, sum: num ? fmt(num) + ' ₾' : '–' })) }));
      s.curMonth = 1; s.limits = Object.assign({}, demo.limits); s.saved = true;
      return ok(s);
    }
    if (b.action === 'catops') {
      const mo = demo.months[b.month];
      if (!mo) return ok({ ok: false, error: 'row_changed' });
      const from = mo.y * 10000 + mo.m * 100 + 10, to = (mo.m === 12 ? (mo.y + 1) * 10000 + 110 : mo.y * 10000 + (mo.m + 1) * 100 + 10);
      const ops = demoOps(0).ops.filter((o) => o.cat === b.cat && o.ymd >= from && o.ymd < to);
      return ok({ ok: true, ops, cat: b.cat, label: mo.label });
    }
    if (b.action === 'daily') {
      const today = 20261202, start = 20261125, net = {}, spent = {};
      demo.rows.forEach((r) => {
        const y = ymdOf(r.date);
        if (y < start || y > today || r.pay === 'Карта $') return;
        net[y] = (net[y] || 0) + (r.inc ? r.num : -r.num);
        if (!r.inc && r.cat !== 'Приход') spent[y] = (spent[y] || 0) + r.num;
      });
      const days = [];
      for (let d = new Date(2026, 10, 25); ; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
        const y = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); days.push([y, d]); if (y >= today) break;
      }
      let free = demo.card + demo.cash; const pts = [];
      for (let k = days.length - 1; k >= 0; k--) {
        const [y, d] = days[k];
        const n25 = d.getDate() < 25 ? new Date(d.getFullYear(), d.getMonth(), 25) : new Date(d.getFullYear(), d.getMonth() + 1, 25);
        const left = Math.round((n25 - d) / 86400000);
        pts.unshift({ ymd: y, free: Math.round(free * 100) / 100, perDay: Math.round(free / Math.max(1, left) * 100) / 100, spent: Math.round((spent[y] || 0) * 100) / 100, left });
        free -= net[y] || 0;
      }
      const s = demoState(); s.points = pts; s.periodLabel = 'с 25.11 по 24.12';
      return ok(s);
    }
    if (b.action === 'edit') {
      const r = find(); if (!r) return ok({ ok: false, error: 'row_changed' });
      demoBalance(r, -1);
      if (b.cat) { r.cat = b.cat; r.pink = false; }
      if (b.desc !== undefined && b.desc.trim()) r.desc = b.desc.trim();
      if (b.who) r.who = b.who;
      if (b.date) { const m = b.date.split('-'); r.date = m[2] + '.' + m[1] + '.' + m[0]; }
      if (b.amount) r.num = Number(String(b.amount).replace(',', '.'));
      if (b.pay) r.pay = b.pay;
      if (b.acct === 'USD') { r.pay = 'Карта $'; r.usd = Math.round(r.num / demo.rate * 100) / 100; }
      if (b.acct === 'GEL') { r.pay = 'Карта'; r.usd = ''; }
      demoBalance(r, 1);
      const s = demoOps(b.period); s.saved = true; return ok(s);
    }
    if (b.action === 'del') {
      const r = find(); if (!r) return ok({ ok: false, error: 'row_changed' });
      if (demoKind(r) === 'deposit' && demoMoved(r)) return ok({ ok: false, error: 'has_move' });
      demoBalance(r, -1); demo.rows.splice(demo.rows.indexOf(r), 1);
      return ok(demoOps(b.period));
    }
    if (b.action === 'cashmove') {
      const r = find(); if (!r) return ok({ ok: false, error: 'row_changed' });
      const pair = demo.rows.find((x) => x.date === r.date && x.desc === 'Перенос наличных на карту' && Math.abs(x.num + r.num) < 0.005);
      if (b.on && !pair) { const m = { row: demo.nextRow++, date: r.date, num: -r.num, cat: 'Приход', desc: 'Перенос наличных на карту', who: 'Андрей', pay: 'Наличные', usd: '', inc: true, sms: false, pink: false }; demo.rows.push(m); demoBalance(m, 1); }
      if (!b.on && pair) { demoBalance(pair, -1); demo.rows.splice(demo.rows.indexOf(pair), 1); }
      return ok(demoOps(b.period));
    }
    if (b.action === 'smsadd' || b.action === 'smsskip') {
      demo.unknown = demo.unknown.filter((u) => u.logRow !== b.logRow);
      if (b.action === 'smsadd') {
        const a = Number(String(b.amount).replace(',', '.')), m = b.date.split('-');
        const r = { row: demo.nextRow++, date: m[2] + '.' + m[1] + '.' + m[0], num: b.pay === 'Карта $' ? Math.round(a * demo.rate * 100) / 100 : a,
          cat: b.kind === 'income' ? 'Приход' : b.cat, desc: b.desc || b.cat, who: 'Андрей', pay: b.pay, usd: b.pay === 'Карта $' ? a : '', inc: b.kind === 'income', sms: false, pink: false };
        demo.rows.push(r); demoBalance(r, 1);
      }
      return ok(demoOps(b.period));
    }
    if (b.action === 'recon') {
      const date = '02.12.2026';
      if (b.card !== '') { const d = Math.round((b.card - demo.card) * 100) / 100; if (Math.abs(d) >= 0.01) { demo.corr.push({ text: date + ' · Карта ₾. По банку ' + fmt(b.card) + ' ₾, таблица показывала ' + fmt(demo.card) + ' ₾. Сверка из приложения (Андрей)' + (b.note ? ': ' + b.note : ''), sum: fmt(d), cur: 'GEL' }); demo.card = b.card; } }
      if (b.usd !== '') { const d = Math.round((b.usd - demo.usd) * 100) / 100; if (Math.abs(d) >= 0.01) { demo.corr.push({ text: date + ' · Доллары. По банку ' + fmt(b.usd) + ' $, таблица показывала ' + fmt(demo.usd) + ' $. Сверка из приложения (Андрей)', sum: fmt(d), cur: 'USD' }); demo.usd = b.usd; } }
      return ok(demoOps(b.period));
    }
    if (b.action === 'income' || b.action === 'add') {
      if (demo.seen[b.reqId]) { const s0 = demoState(); s0.added = demo.seen[b.reqId]; return ok(s0); }
      const amount = Number(String(b.amount).replace(',', '.'));
      const inc = b.action === 'income';
      const r = { row: demo.nextRow++, date: '02.12.2026', num: amount, cat: inc ? 'Приход' : b.cat, desc: b.desc || (inc ? 'Приход наличных' : b.cat), who: 'Андрей', pay: 'Наличные', usd: '', inc, sms: false, pink: false };
      demo.rows.push(r); demoBalance(r, 1);
      const added = { kind: inc ? 'income' : undefined, row: r.row, amount, cat: r.cat, desc: r.desc, date: r.date };
      demo.seen[b.reqId] = added;
      const s = demoState(); s.added = added; return ok(s);
    }
    if (b.action === 'undo') {
      const r = find(); if (r) { demoBalance(r, -1); demo.rows.splice(demo.rows.indexOf(r), 1); }
      return ok(demoState());
    }
    ok({ ok: false, error: 'unknown' });
  }, 450));
}

/* высота экрана: меньшее из того, что сообщает Telegram, и реального окна (не во время набора текста) */
function fitHeight() {
  if (document.body.classList.contains('typing')) return;
  const tgH = tg && initData && tg.viewportStableHeight ? tg.viewportStableHeight : Infinity;
  const h = Math.min(window.innerHeight, tgH);
  if (h > 300 && isFinite(h)) document.documentElement.style.setProperty('--app-h', h + 'px');
  fitForm();
}

/* экран «Внести» под любой телефон: сжимаем верх по шагам, пока цифры не станут удобными, а «Записать» не встанет целиком */
const KEY_MIN = 38, KEY_LAST = 34, FIT_LEVELS = ['fit-1', 'fit-2', 'fit-3'];
function formFits(min) {
  const key = $('keypad').querySelector('button').getBoundingClientRect();
  const pad = $('keypad').getBoundingClientRect();
  const last = $('keypad').lastElementChild.getBoundingClientRect();
  const f = $('form').getBoundingClientRect();
  return key.height >= min && last.bottom <= pad.bottom + 1 && $('save').getBoundingClientRect().bottom <= f.bottom + 1;
}
function fitForm() {
  const cl = document.body.classList;
  if (cl.contains('typing') || $('scr-main').hidden) return;
  cl.remove('fit-scroll', ...FIT_LEVELS);
  for (const c of FIT_LEVELS) {
    if (formFits(KEY_MIN)) return;
    cl.add(c);
  }
  // совсем низкий экран: пусть листается, но ничего не наезжает
  if (!formFits(KEY_LAST)) cl.add('fit-scroll');
}

/* ---------- старт ---------- */
(function start() {
  if (tg && initData) {
    tg.ready();
    tg.expand();
    document.documentElement.classList.add('tg');
    try { tg.disableVerticalSwipes && tg.disableVerticalSwipes(); } catch (e) { /* старый клиент */ }
  }
  bind();
  fitHeight();
  window.addEventListener('resize', fitHeight);
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => requestAnimationFrame(fitForm));
    Array.from($('form').children).forEach((e) => { if (e.id !== 'keypad') ro.observe(e); });
  }
  if (tg && initData && tg.onEvent) tg.onEvent('viewportChanged', (e) => { if (!e || e.isStateStable) fitHeight(); });
  if (!initData && !DEMO) return show('scr-outside');
  load();
})();
