// userscript/ui-dom.js — видимый интерфейс: значок, мастер настройки из 4
// экранов и возобновление поиска после перезагрузки страницы. Единственный
// самозапускающийся модуль — все остальные части ядра только складывают
// себя в globalThis.EmiasCore, а этот файл их использует и рисует DOM.
//
// Простых людей без технической подготовки в тексте интерфейса не должно
// пугать ни одно слово — весь пользовательский текст на обычном русском.
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  // На всякий случай не даём смонтироваться дважды (например, если скрипт
  // случайно оказался подключён более одного раза).
  if (window.__emiasSlotHunterMounted) return;
  window.__emiasSlotHunterMounted = true;

  const { create, createUiState } = globalThis.EmiasCore;
  const EmiasAddressMatches = globalThis.EmiasCore.addressMatches;
  const ui = createUiState();
  const storage = window.localStorage;
  // Запись к врачу без направления: охотник только сообщает о свободном
  // окошке (mode: 'notify'). Перед такой записью ЕМИАС часто спрашивает о
  // самочувствии, и отвечать на эти вопросы должен сам человек, а не скрипт.

  /* ==================== состояние мастера (переменная модуля) ==================== */
  // Ничего отсюда не пишется в хранилище раньше шага 3 — см. requirements.
  const wizard = {
    open: false,
    step: 0,
    options: [],        // результат discover()
    specialities: null,  // врачи без направления: core.specialities() (шаг 1)
    people: [],          // люди в аккаунте: core.listPeople() (шаг 1)
    personKey: null,     // для кого ищем: null — для себя, иначе ключ человека
    personError: null,   // сохранённого человека не нашлось в аккаунте
    specialitiesError: null, // почему список специальностей не загрузился
    selected: [],        // выбранные варианты (option) с шага 1
    forms: {},           // option.id -> форма условий с шага 2
    report: null,         // результат dryRun() для текущих целей
    builtTargets: null,    // цели, переданные в core.setTargets перед прогоном
    checked: false,         // галочка «Я проверил(а)» на шаге 3
    loading: false,          // идёт discover()/dryRun()
    loadError: null,          // текст ошибки связи + что повторять
    // Изменить условия, не останавливая поиск: мастер открыт поверх идущего
    // поиска. Ядро не трогаем до «Применить изменения» (см. onApplyEdit).
    editing: false,
    prefill: null,             // что выбрать на шаге 1 при правке: { ids, forms, targets }
    editNotRestored: [],       // при правке: цели, чьи прежние условия не восстановились точно
    addrLists: {},              // option.id -> адреса из ЕМИАС для «выбрать из списка…»
    docLists: {},               // option.id -> врачи из ЕМИАС для «врач» → «выбрать из списка…»
  };

  let core = null;
  let badgeState = { kind: 'init', text: '…', detail: '' };
  let panelMode = null; // 'wizard' | 'status' | 'recovery' | 'standby' | null
  // Журнал хранится и в localStorage (последние 30 строк), чтобы причину
  // остановки можно было прочитать и после перезагрузки страницы.
  const LOG_KEY = 'emiasSlotHunter:log';
  const logEvents = (() => {
    try { const saved = JSON.parse(window.localStorage.getItem(LOG_KEY)); return Array.isArray(saved) ? saved.slice(0, 40) : []; } catch (e) { return []; }
  })();
  const pendingConfirms = {}; // targetId -> { payload, expiresAt, tickId }
  // «Есть окошко» для записи без направления (mode: 'notify'): записывается
  // сам человек, карточка висит, пока он не нажмёт «Понятно».
  const slotNotices = {}; // targetId -> { node, beepUntil }
  // Узлы карточек «записать не удалось» (Task 12c minor): answerConfirm их
  // выводит УЖЕ после того, как отвязал карточку от pendingConfirms, и сама
  // держит на экране ещё RESULT_NOTE_MS — clearAllConfirmCards() их не
  // видит, если не следить за ними отдельно (см. ниже).
  const failedConfirmNodes = [];
  let statusRefreshId = null;
  let recoveryWatchId = null;
  let standbyRetryId = null;
  let finishedAll = false; // все цели завершились сами — поиск остановлен
  let preBookedBadge = null; // значок до последнего «Записано», чтобы вернуть текст, а не только цвет
  // C-1: отпечаток подтверждённых целей, по которым работает ЭТА вкладка.
  // Работающая вкладка сверяет его с настройками (startStatusRefresh) —
  // если другая вкладка перенастроила или остановила поиск, эта уступает.
  let runningFor = null;
  // I-1: номер попытки запуска по сохранённым настройкам. «Остановить»,
  // открытие мастера и новая попытка увеличивают его — старая попытка,
  // дождавшись холостого прогона, видит, что устарела, и не стартует.
  let startAttempt = 0;
  // I-3: временное пояснение к зелёному значку (например, «записать не
  // удалось»), чтобы обновление раз в 5 секунд не стирало его сразу.
  let badgeNote = null; // { text, until }
  const foundCount = {}; // targetId -> сколько событий found пришло (чтобы не дублировать лог)

  const dom = {}; // ссылки на элементы внутри shadowRoot

  /* ==================== маленький помощник для сборки DOM ==================== */
  // Строим элементы без innerHTML — так текст из ответов ЕМИАС (адреса,
  // названия) никогда не интерпретируется как разметка.
  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'open') node[k] = v;
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children || [])) {
      if (c === null || c === undefined) continue;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return node;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  // Перерисовка того же шага не должна уводить панель наверх. Кто был внизу,
  // у кнопки «Далее», остаётся внизу, даже если выше добавилась строка.
  function keepScroll(fn) {
    const el = dom.panel;
    if (!el) { fn(); return; }
    const top = el.scrollTop;
    const atBottom = top > 0 && top + el.clientHeight >= el.scrollHeight - 4;
    fn();
    el.scrollTop = atBottom ? el.scrollHeight : top;
  }

  function hhmm(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* ==================== таймер ядра: Web Worker из Blob ==================== */
  // Ровно два метода — schedule(ms, fn) и cancel() — как требует core/index.js.
  // Если Worker создать не удалось (например, страница это запрещает через
  // Content-Security-Policy), тихо переключаемся на обычный setTimeout.
  function createWorkerTimer() {
    let worker = null;
    let cb = null;
    let lastMs = 0;
    let scheduledAt = 0;
    let fallbackId = null;
    let usingFallback = false;

    function fallbackSchedule(ms, fn) {
      cb = fn;
      fallbackId = setTimeout(fn, ms);
    }

    // I9: Worker может упасть уже после успешного создания (CSP, старый
    // Safari) — тогда проверки молча останавливались бы навсегда при
    // зелёном значке. Переключаемся на setTimeout и перепланируем именно
    // тот вызов, который уже был отложен в воркере, на оставшееся время.
    function switchToFallback() {
      if (usingFallback) return;
      usingFallback = true;
      try { if (worker) worker.terminate(); } catch (e) { /* воркер уже недоступен */ }
      worker = null;
      if (cb) {
        const remaining = Math.max(0, lastMs - (Date.now() - scheduledAt));
        fallbackSchedule(remaining, cb);
      }
    }

    try {
      const code = "let t=null; onmessage=function(e){ clearTimeout(t); var ms=e.data&&e.data.ms; if(typeof ms==='number'&&ms>=0){ t=setTimeout(function(){ postMessage(1); }, ms);} };";
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      worker = new Worker(url);
      // Minor: не оставляем blob-URL висеть — Worker уже получил код к этому
      // моменту, дальше URL не нужен.
      URL.revokeObjectURL(url);
      worker.onmessage = () => { if (cb) cb(); };
      worker.onerror = () => switchToFallback();
      return {
        schedule(ms, fn) {
          if (usingFallback) { fallbackSchedule(ms, fn); return; }
          cb = fn; lastMs = ms; scheduledAt = Date.now();
          worker.postMessage({ ms });
        },
        cancel() {
          cb = null;
          if (usingFallback) { if (fallbackId) clearTimeout(fallbackId); fallbackId = null; return; }
          if (worker) worker.postMessage({ ms: -1 });
        },
      };
    } catch (e) {
      return {
        schedule(ms, fn) { fallbackSchedule(ms, fn); },
        cancel() { if (fallbackId) clearTimeout(fallbackId); fallbackId = null; cb = null; },
      };
    }
  }

  /* ==================== звук и уведомление ==================== */
  // Три коротких сигнала: один тихий писк легко пропустить (комментарий в
  // канале: «нашлось окно, а я сообщение увидел не сразу»).
  function playBeep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const gain = ctx.createGain();
      gain.gain.value = 0.35;
      gain.connect(ctx.destination);
      for (let i = 0; i < 3; i++) {
        const osc = ctx.createOscillator();
        osc.frequency.value = 880;
        osc.connect(gain);
        osc.start(ctx.currentTime + i * 0.35);
        osc.stop(ctx.currentTime + i * 0.35 + 0.2);
        if (i === 2) osc.onended = () => ctx.close();
      }
    } catch (e) { /* звук необязателен, тихо игнорируем */ }
  }

  // Разрешение на уведомления браузера спрашиваем, когда человек нажимает
  // «Запустить охоту»: Firefox молча отклоняет запрос, сделанный не по
  // нажатию, и раньше уведомление в момент находки просто не появлялось.
  function askNotificationPermission() {
    try {
      if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return;
      if (Notification.permission !== 'default') return;
      const p = Notification.requestPermission();
      if (p && typeof p.catch === 'function') p.catch(() => { /* необязательно */ });
    } catch (e) { /* уведомление необязательно */ }
  }

  function notificationsDenied() {
    try { return typeof Notification !== 'undefined' && Notification.permission === 'denied'; } catch (e) { return false; }
  }

  /* ---- «нужен ответ»: повторяем сигнал и мигаем заголовком вкладки ----
     Пока висит вопрос «записать?», раз в 6 секунд пищим (если человек не
     смотрит на страницу) и каждую секунду меняем заголовок вкладки, чтобы
     её было видно среди других. Всё стихает, как только вопросов не осталось. */
  const attention = { id: null, title: null, ticks: 0 };
  function startAttention() {
    if (attention.id) return;
    attention.title = document.title;
    attention.ticks = 0;
    attention.id = setInterval(() => {
      const asking = Object.keys(pendingConfirms).length > 0;
      const notices = Object.values(slotNotices);
      if (!asking && !notices.length) { stopAttention(); return; }
      attention.ticks++;
      document.title = attention.ticks % 2 ? (asking ? '❗ Нужен ответ · ЕМИАС' : '❗ Есть окошко · ЕМИАС') : attention.title;
      const looking = typeof document.hasFocus === 'function' && document.hasFocus() && !document.hidden;
      // О свободном окошке пищим первые 2 минуты, дальше только мигаем:
      // человек может быть далеко, а писк всю ночь никому не нужен.
      const beep = asking || notices.some((n) => Date.now() < n.beepUntil);
      if (attention.ticks % 6 === 0 && !looking && beep) playBeep();
    }, 1000);
  }
  function stopAttention() {
    if (attention.id) clearInterval(attention.id);
    attention.id = null;
    if (attention.title != null) document.title = attention.title;
    attention.title = null;
  }

  // I8: раньше звук и уведомление были только у booked — у needConfirm их не
  // было, хотя на ответ всего 60 секунд, а вкладка обычно фоновая. Общая
  // функция используется для обоих случаев.
  // Minor: Notification.requestPermission() в старых Safari может не
  // вернуть промис вовсе — проверяем это и оборачиваем в try/catch с .catch,
  // чтобы такой браузер не ронял обработчик целиком.
  function notify(title, body) {
    playBeep();
    if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return;
    const show = () => {
      try { new Notification(title, { body }); } catch (e) { /* уведомление необязательно */ }
    };
    try {
      if (Notification.permission === 'granted') { show(); return; }
      if (Notification.permission === 'denied') return;
      // Старый callback-стиль и новый promise-стиль могут сработать оба —
      // handled не даёт показать уведомление дважды.
      let handled = false;
      const onResult = (perm) => { if (handled) return; handled = true; if (perm === 'granted') show(); };
      const p = Notification.requestPermission(onResult);
      if (p && typeof p.then === 'function') p.then(onResult).catch(() => { /* уведомление необязательно */ });
    } catch (e) { /* уведомление необязательно */ }
  }

  /* ==================== экран не гаснет, пока идёт поиск ==================== */
  // На телефоне вкладка засыпает вместе с экраном, на ноутбуке вслед за
  // экраном засыпает и сам компьютер — и поиск встаёт. Screen Wake Lock —
  // стандартная функция браузера: страница просит не гасить экран, пока она
  // видна. Ничего никуда не отправляет. Браузер сам снимает блокировку, когда
  // вкладку скрыли, поэтому при возвращении на вкладку берём её заново.
  // Держим блокировку только пока поиск идёт именно в этой вкладке; человек
  // может выключить это в панели «Что сейчас происходит».
  const KEEP_SCREEN_KEY = 'emiasSlotHunter:keepScreenOn';
  const wake = { lock: null, wanted: false, pending: false, warned: false };

  function keepScreenOnEnabled() {
    try { return storage.getItem(KEEP_SCREEN_KEY) !== '0'; } catch (e) { return true; }
  }

  function wakeLockSupported() {
    return typeof navigator !== 'undefined' && !!navigator.wakeLock && typeof navigator.wakeLock.request === 'function';
  }

  async function acquireWakeLock() {
    if (!wake.wanted || wake.lock || wake.pending || !wakeLockSupported()) return;
    if (document.visibilityState !== 'visible') return;
    wake.pending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!wake.wanted) { lock.release().catch(() => {}); return; }
      wake.lock = lock;
      lock.addEventListener('release', () => { if (wake.lock === lock) wake.lock = null; });
    } catch (e) {
      if (!wake.warned) {
        wake.warned = true;
        pushLog({ at: Date.now(), msg: 'Браузер не дал запретить экрану гаснуть. Следите, чтобы устройство не уснуло' });
      }
    } finally {
      wake.pending = false;
    }
  }

  function releaseWakeLock() {
    const lock = wake.lock;
    wake.lock = null;
    if (lock) lock.release().catch(() => {});
  }

  // Зовём на каждое изменение значка: он меняется при любом запуске,
  // остановке, standby и т.п., так что отдельные хуки в каждом месте не нужны.
  function syncWakeLock() {
    let running = false;
    try { running = !!(core && core.status().running); } catch (e) { running = false; }
    wake.wanted = running && keepScreenOnEnabled();
    if (wake.wanted) acquireWakeLock(); else releaseWakeLock();
  }

  function setKeepScreenOn(on) {
    try { storage.setItem(KEEP_SCREEN_KEY, on ? '1' : '0'); } catch (e) { /* настройка необязательна */ }
    syncWakeLock();
  }

  function watchVisibilityForWakeLock() {
    if (typeof document.addEventListener !== 'function') return;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncWakeLock();
    });
  }

  /* ==================== стили значка и мастера (только внутри shadowRoot) ==================== */
  function styles() {
    return `
      :host, * { box-sizing: border-box; font-family: -apple-system, Segoe UI, Roboto, Arial, sans-serif; }
      .esh-root { position: fixed; right: 16px; bottom: 16px; z-index: 999999; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
      .esh-badge { cursor: pointer; border: none; border-radius: 20px; padding: 10px 16px; font-size: 14px; color: #fff; background: #5b6472; box-shadow: 0 2px 8px rgba(0,0,0,.25); white-space: nowrap; }
      .esh-badge.k-idle, .esh-badge.k-init { background: #5b6472; }
      .esh-badge.k-running, .esh-badge.k-resuming { background: #2e7dd7; }
      .esh-badge.k-booked { background: #2e9e5b; }
      .esh-badge.k-stopped { background: #d64545; }
      .esh-badge.k-standby { background: #6b7a90; }
      .esh-badge.k-paused { background: #6b7a90; }
      .esh-badge.k-needLogin, .esh-badge.k-needIdentity, .esh-badge.k-sessionLost, .esh-badge.k-stale, .esh-badge.k-resumeError, .esh-badge.k-needDryRun { background: #d64545; }
      .esh-sub { display: block; font-size: 11px; opacity: .85; font-weight: normal; }
      .esh-card { width: 320px; max-width: calc(100vw - 32px); box-sizing: border-box; max-height: 70vh; overflow: auto; background: #fff; color: #222; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,.3); padding: 14px; }
      /* На компьютере мастер шире и выше: шаг 2 с несколькими целями иначе превращается в длинную ленту. */
      @media (min-width: 900px) { .esh-card { width: 380px; max-height: 82vh; padding: 16px; } }
      .esh-card h3 { margin: 0 0 12px; font-size: 16px; }
      .esh-card p { margin: 4px 0; font-size: 13px; line-height: 1.4; }
      .esh-row { display: flex; align-items: center; gap: 8px; margin: 3px 0; line-height: 1.3; }
      .esh-opt { border: 1px solid #e0e0e0; border-radius: 8px; padding: 10px 14px 12px; margin-bottom: 10px; }
      .esh-opt.disabled { opacity: .55; }
      .esh-opt .title { font-weight: 600; font-size: 14px; }
      .esh-opt .meta { font-size: 12px; color: #666; }
      .esh-opt .reason { font-size: 12px; color: #a33; }
      .esh-field { display: block; font-size: 13px; font-weight: 600; margin: 12px 0 4px; color: #333; }
      /* Разделы условий (Когда, Где, …) отделены тонкой линией — иначе шаг 2 читается сплошным полотном. */
      .esh-opt .esh-field { border-top: 1px solid #eee; padding-top: 12px; margin-top: 12px; }
      .esh-card input[type=text], .esh-card input[type=date], .esh-card input[type=time] { width: 100%; padding: 4px 6px; margin-top: 4px; font-size: 13px; border: 1px solid #ccc; border-radius: 6px; }
      .esh-btns { display: flex; gap: 8px; margin-top: 12px; }
      .esh-btn { flex: 1; padding: 8px 10px; border-radius: 8px; border: 1px solid #ccc; background: #f4f4f4; cursor: pointer; font-size: 13px; }
      .esh-btn.primary { background: #2e7dd7; color: #fff; border-color: #2e7dd7; }
      .esh-btn.primary:disabled { background: #a9c6ea; border-color: #a9c6ea; cursor: not-allowed; }
      .esh-btn.danger { background: #d64545; color: #fff; border-color: #d64545; }
      .esh-warn { color: #a33; font-size: 12px; }
      .esh-edit-box { background: #eaf2fc; border-radius: 8px; padding: 8px 10px; margin: 0 0 10px; }
      .esh-edit-box .esh-note { margin: 0 0 6px; }
      .esh-note { color: #666; font-size: 12px; line-height: 1.4; margin: 4px 0 8px; }
      .esh-note.esh-under { margin: 0 0 8px; }
      .esh-spec { border-top: 1px solid #eee; padding-top: 10px; margin-top: 4px; }
      .esh-spec-warn { background: #fff8ea; border: 1px solid #e0b84b; border-radius: 8px; padding: 2px 10px; margin: 4px 0 8px; font-size: 12px; line-height: 1.4; color: #3a3220; }
      .esh-spec-warn p { margin: 6px 0; }
      .esh-people-box { margin-bottom: 8px; }
      .esh-people { display: flex; flex-wrap: wrap; gap: 6px; }
      .esh-person { border: 1px solid #cfd6e0; background: #fff; color: #333; border-radius: 8px; padding: 6px 10px; font: inherit; font-size: 13px; cursor: pointer; }
      .esh-person.on { border-color: #2e7dd7; background: #eaf2fc; color: #1d5fae; font-weight: 600; }
      .esh-person-line { font-size: 13px; font-weight: 600; color: #1d5fae; margin: 4px 0 8px; }
      .esh-card select.esh-select { width: 100%; padding: 6px; margin-top: 4px; font-size: 13px; border: 1px solid #ccc; border-radius: 6px; background: #fff; color: #222; }
      .esh-status-target { margin-bottom: 8px; }
      .esh-status-target p { margin: 2px 0; }
      .esh-thanks { width: 300px; max-width: calc(100vw - 32px); box-sizing: border-box; background: #eef8ee; border: 1px solid #8cc58c; border-radius: 10px; padding: 10px; margin-bottom: 8px; box-shadow: 0 2px 10px rgba(0,0,0,.2); font-size: 13px; color: #222; }
      .esh-thanks p { margin: 0 0 6px; }
      .esh-thanks .esh-thanks-title { font-weight: 600; }
      .esh-thanks .esh-sign { color: #555; font-style: italic; text-align: right; }
      .esh-thanks .esh-btns { margin-top: 8px; }
      .esh-thanks a.esh-btn { text-align: center; text-decoration: none; }
      .esh-confirm { width: 300px; max-width: calc(100vw - 32px); box-sizing: border-box; background: #fff8ea; border: 1px solid #e0b84b; border-radius: 10px; padding: 10px; margin-bottom: 8px; box-shadow: 0 2px 10px rgba(0,0,0,.2); }
      .esh-slept { width: 300px; background: #eef2ff; border: 1px solid #98a6e0; border-radius: 10px; padding: 10px; display: flex; justify-content: space-between; gap: 8px; }
      /* .esh-slept задаёт свой display: flex — этим он перебивает display:
         none из стандартного правила [hidden] (авторское правило с любым
         указанным display выигрывает у правила User Agent), и пустая рамка
         остаётся видна поверх значка, пока карточку не заполнили текстом.
         Возвращаем скрытие явно. */
      .esh-slept[hidden] { display: none; }
      .esh-log { font-size: 12px; max-height: 160px; overflow: auto; background: #fafafa; border: 1px solid #eee; border-radius: 6px; padding: 6px; }
      .esh-log div { margin-bottom: 4px; }
      .esh-range { display: flex; align-items: center; gap: 6px; margin: 6px 0; font-size: 13px; }
      .esh-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 8px; }
      .esh-chip { border: 1px solid #cfd6e0; background: #fff; color: #333; border-radius: 999px; padding: 6px 11px; font: inherit; font-size: 13px; cursor: pointer; min-height: 34px; }
      .esh-chip.on { background: #e4effb; border-color: #2e7dd7; color: #1d5fae; font-weight: 600; }
      .esh-mhead { display: flex; align-items: center; justify-content: space-between; margin: 4px 0; font-size: 14px; }
      .esh-mhead button { border: 0; background: none; color: #2e7dd7; font-size: 20px; width: 40px; height: 36px; cursor: pointer; }
      .esh-mhead button:disabled { color: #c3c8cf; cursor: default; }
      .esh-cal { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; text-align: center; }
      .esh-cal label.wd { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 2px 0 6px; font-size: 12px; color: #444; cursor: pointer; }
      .esh-cal label.wd.off { color: #aab0b8; }
      .esh-card .esh-cal label.wd input { width: 16px; height: 16px; margin: 0; accent-color: #2e7dd7; cursor: pointer; }
      .esh-cal button { border: 0; background: none; color: #222; font: inherit; font-size: 14px; height: 36px; border-radius: 8px; cursor: pointer; padding: 0; }
      .esh-cal button:disabled { color: #c3c8cf; cursor: default; }
      .esh-cal button.in { background: #e4effb; border-radius: 0; }
      .esh-cal button.edge { background: #2e7dd7; color: #fff; }
      .esh-cal button.skip { color: #aab0b8; text-decoration: line-through; }
      .esh-cal button.today { box-shadow: inset 0 0 0 1.5px #2e7dd7; }
      .esh-cal button.pre { background: #eef4fc; border-radius: 0; }
      .esh-tsec { border-top: 1px solid #eef0f3; margin-top: 10px; padding-top: 10px; }
      .esh-chip.esh-tchip { display: inline-flex; flex-direction: column; align-items: center; line-height: 1.2; padding: 5px 11px; border-radius: 12px; }
      .esh-tchip small { font-size: 11px; color: #6b7480; font-weight: 400; }
      .esh-tchip.on small { color: #1d5fae; }
      .esh-sum { font-size: 12px; color: #666; margin: 8px 0 2px; display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
      .esh-link { border: 0; background: none; color: #2e7dd7; font: inherit; font-size: 12px; padding: 0; cursor: pointer; text-decoration: underline; }
      .esh-lines { display: flex; flex-direction: column; gap: 4px; font-size: 15px; margin-top: 8px; }
      .esh-line { line-height: 1.6; }
      .esh-lead { margin-bottom: 2px; }
      .esh-slot { color: #1f6fc9; padding: 0 1px; cursor: pointer; border-bottom: 1.5px dashed #8db6e6; line-height: 1.3; }
      .esh-slot:hover, .esh-slot.open { background: #eaf2fc; }
      .esh-slot:focus-visible { outline: 2px solid #2e7dd7; outline-offset: 2px; }
      .esh-days { margin: 2px 0 0; }
      .esh-day { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 6px; align-items: center; padding: 5px 0; border-top: 1px solid #f0f2f5; font-size: 13px; }
      .esh-day:first-child { border-top: 0; }
      .esh-day .esh-range { margin: 0; flex-wrap: wrap; }
      .esh-addr-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 12px; color: #555; margin: 6px 0 2px; }
      .esh-addr-head > span { flex: 1; }
      .esh-addr-head .esh-link { white-space: nowrap; flex: none; }
      .esh-addr { display: flex; gap: 10px; align-items: flex-start; padding: 7px 2px; border-top: 1px solid #f0f2f5; cursor: pointer; }
      .esh-addr:first-child { border-top: 0; }
      .esh-card .esh-addr input[type=checkbox] { width: 18px; height: 18px; margin: 2px 0 0; flex: none; accent-color: #2e7dd7; }
      .esh-addr .a { font-size: 13px; color: #222; }
      .esh-addr .n { display: block; font-size: 12px; color: #777; }
      .esh-addr .n.closed { color: #a0602a; }
      .esh-drop { border: 1px solid #e3e8ee; border-radius: 10px; padding: 4px; margin: 2px 0 6px; background: #fff; box-shadow: 0 4px 14px rgba(20,30,50,.08); }
      .esh-drop-opt { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; font: inherit; font-size: 14px; text-align: left; background: none; border: none; padding: 8px 10px; border-radius: 7px; cursor: pointer; color: #222; }
      .esh-drop-opt:hover { background: #f3f6fa; }
      .esh-check { color: #2e7dd7; font-weight: 700; visibility: hidden; }
      .esh-drop-opt.on .esh-check { visibility: visible; }
      .esh-drop-extra { padding: 4px 10px 2px; }
      .esh-drop .esh-btns { margin: 8px 10px 6px; }
      .esh-note.esh-lines-note { margin-top: 10px; }
      .esh-sec { border-top: 1px solid #eee; }
      .esh-sec-head { display: flex; width: 100%; align-items: center; gap: 8px; background: none; border: none; padding: 11px 0; cursor: pointer; text-align: left; font: inherit; font-size: 13px; color: #222; }
      .esh-sec-label { font-weight: 600; flex: none; }
      .esh-sec-value { flex: 1; min-width: 0; color: #555; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .esh-sec-head.err .esh-sec-value { color: #c0392b; }
      .esh-sec-chev { flex: none; color: #999; font-size: 11px; }
      .esh-sec-body { padding: 0 0 12px; }
      .esh-tr { padding: 10px 0 4px; }
      .esh-tr-label { display: block; font-size: 13px; margin-bottom: 8px; }
      .esh-modes { display: flex; gap: 8px; }
      .esh-mode { flex: 1 1 0; min-width: 0; border: 1px solid #cfd6e0; background: #fff; border-radius: 8px; padding: 8px 6px; font: inherit; font-size: 13px; cursor: pointer; color: #333; }
      .esh-mode.on { background: #2e7dd7; border-color: #2e7dd7; color: #fff; font-weight: 600; }
      .esh-note.esh-tr-note { margin: 8px 0 6px; }
      .esh-seg { display: flex; flex-wrap: wrap; gap: 6px; margin: 2px 0 8px; }
      .esh-seg-btn { border: 1px solid #cfd6e0; background: #fff; border-radius: 16px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; color: #333; }
      .esh-seg-btn.on { background: #2e7dd7; border-color: #2e7dd7; color: #fff; }
      .esh-sublabel { font-size: 12px; color: #555; margin: 8px 0 4px; }
      .esh-tags { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 6px; }
      .esh-tag { display: inline-flex; align-items: center; gap: 2px; background: #eaf2fc; border-radius: 12px; padding: 3px 2px 3px 10px; font-size: 13px; }
      .esh-tag.none { background: #fbecec; }
      .esh-tag-x { border: none; background: none; cursor: pointer; font-size: 15px; line-height: 1; color: #777; padding: 0 6px; }
      .esh-tag-add { display: flex; gap: 6px; align-items: center; }
      .esh-card .esh-tag-add input[type=text] { flex: 1; min-width: 0; margin-top: 0; }
      .esh-btn.small { flex: none; padding: 5px 10px; font-size: 12px; }
      .esh-range > span { flex: none; color: #444; }
      .esh-card .esh-range input[type=date], .esh-card .esh-range input[type=time] { flex: 1; min-width: 0; margin-top: 0; }
    `;
  }

  /* ==================== создание корневого элемента (один раз) ==================== */
  function mountBadge() {
    const host = document.createElement('div');
    host.id = 'emias-slot-hunter-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(h('style', { text: styles() }));

    const root = h('div', { class: 'esh-root' });
    const badge = h('button', { class: 'esh-badge k-init', onclick: onBadgeClick, text: 'ЕМИАС: охотник за слотами' });
    const confirms = h('div', { class: 'esh-confirms' });
    const thanks = h('div', { class: 'esh-thanks-box' });
    const slept = h('div', { class: 'esh-slept', hidden: true });
    const panel = h('div', { class: 'esh-card', hidden: true });

    root.appendChild(thanks);
    root.appendChild(confirms);
    root.appendChild(slept);
    root.appendChild(panel);
    root.appendChild(badge);
    shadow.appendChild(root);
    document.body.appendChild(host);

    Object.assign(dom, { shadow, root, badge, thanks, confirms, slept, panel });
  }

  /* ==================== значок ==================== */
  function setBadge(next) {
    badgeState = { ...badgeState, ...next };
    renderBadge(badgeState);
    syncWakeLock();
    syncLoginWatch();
  }

  function renderBadge(status) {
    const b = dom.badge;
    b.className = 'esh-badge k-' + status.kind;
    clear(b);
    b.appendChild(document.createTextNode(status.text));
    if (status.detail) b.appendChild(h('span', { class: 'esh-sub', text: status.detail }));
  }

  function onBadgeClick() {
    if (panelMode) { hidePanel(); return; }
    const kind = badgeState.kind;
    // C2 п.2: sessionLost/stale — мастер не открываем, только объяснение и
    // кнопка «Остановить поиск» (сама работа тем временем продолжается сама
    // по себе и восстановится молча через startRecoveryWatch()).
    if (kind === 'sessionLost' || kind === 'stale') { openRecoveryPanel(); return; }
    if (kind === 'needLogin' || kind === 'needIdentity') { retryLogin(); return; }
    if (kind === 'resumeError') { resumeIfEnabled(); return; }
    if (kind === 'standby') { openStandbyPanel(); return; }
    if (kind === 'booked') { acknowledgeBooked(); openStatusPanel(); return; }
    if (kind === 'running' || kind === 'resuming' || kind === 'stopped') { openStatusPanel(); return; }
    // needDryRun и любой прочий случай — безопаснее всего начать настройку заново.
    openWizardGuarded(1);
  }

  // C2 п.2: открытие мастера, когда ядро всё ещё работает по старым целям
  // (например, кликнули «Настроить» мимо статус-панели), сначала
  // останавливает цикл — иначе setTargets() на шаге 3 обнулит подтверждение
  // прямо во время работающего поиска.
  //
  // C-1 п.2: заодно помечаем паузу в настройках — вкладки в standby не
  // должны подхватывать поиск по старым целям, пока здесь меняют условия, а
  // работающая вкладка (если поиск шёл не здесь) по этой метке уступает.
  // Пауза снимается в onStart после нового подтверждения.
  function openWizardGuarded(step) {
    startAttempt++; // незаконченная попытка возобновления больше не стартует (I-1)
    stopRecoveryWatch(); // M-2
    if (core.status().running) {
      core.stop();
      runningFor = null;
      stopStatusRefresh();
      clearAllConfirmCards();
      setBadge({ kind: 'paused', text: '⏸ Поиск приостановлен', detail: 'нужен новый холостой прогон' });
    }
    // Настройка идёт в этой вкладке — повтор standby не должен подменять
    // цели мастера в ядре и стартовать сам.
    if (standbyRetryId) { clearInterval(standbyRetryId); standbyRetryId = null; }
    if (badgeState.kind === 'standby') setBadge({ kind: 'paused', text: '⏸ Поиск приостановлен', detail: 'идёт настройка' });
    const cfg = ui.loadConfig(storage);
    if (cfg && cfg.enabled && !cfg.paused) ui.saveConfig(storage, { ...cfg, paused: true, pausedAt: Date.now() });
    openWizard(step);
  }

  function showPanel() { dom.panel.hidden = false; }
  function hidePanel() { dom.panel.hidden = true; panelMode = null; wizard.open = false; wizard.editing = false; }

  /* ==================== панель объяснения при sessionLost/stale ==================== */
  function openRecoveryPanel() { panelMode = 'recovery'; showPanel(); renderRecoveryPanel(); }

  function renderRecoveryPanel() {
    clear(dom.panel);
    const isStale = badgeState.kind === 'stale';
    dom.panel.appendChild(h('h3', { text: isStale ? 'Давно нет ответа от ЕМИАС' : 'Нужно войти в ЕМИАС' }));
    dom.panel.appendChild(h('p', { text: 'Войдите в ЕМИАС, и поиск продолжится сам.' }));
    if (badgeState.detail) dom.panel.appendChild(h('p', { class: 'esh-note', text: badgeState.detail }));
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
      h('button', { class: 'esh-btn danger', text: 'Остановить поиск', onclick: onStop }),
    ]));
  }

  /* ==================== панель standby (эта вкладка уступила другой) ==================== */
  function openStandbyPanel() { panelMode = 'standby'; showPanel(); renderStandbyPanel(); }

  function renderStandbyPanel(note) {
    clear(dom.panel);
    const cfg = ui.loadConfig(storage);
    const paused = !!(cfg && cfg.paused);
    dom.panel.appendChild(h('h3', { text: paused ? 'Условия поиска меняют в другой вкладке' : 'Поиск идёт в другой вкладке' }));
    // C3: в этой вкладке остановить поиск нельзя — он не здесь работает, и
    // «Остановить поиск» тут не должно ни к чему предлагать, ни менять
    // enabled в настройках.
    dom.panel.appendChild(h('p', {
      text: paused
        ? 'Когда там запустят охоту, поиск пойдёт по новым условиям. Или настройте здесь.'
        : 'Остановить поиск можно в той вкладке, где он идёт.',
    }));
    if (note) dom.panel.appendChild(h('p', { class: 'esh-warn', text: note }));
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
      paused
        ? h('button', { class: 'esh-btn primary', text: 'Настроить здесь', onclick: () => openWizardGuarded(1) })
        : h('button', { class: 'esh-btn primary', text: 'Продолжить в этой вкладке', onclick: onContinueHere }),
    ]));
  }

  // I11: по клику пробуем перехватить лидерство прямо сейчас — ядро само
  // решит спор вкладок (у чьего claim id больше).
  // C-1 п.1: стартуем только по свежим настройкам и только после нового
  // холостого прогона, совпавшего с подтверждённым (тот же путь, что и
  // resumeIfEnabled) — цели из памяти вкладки могли устареть.
  async function onContinueHere() {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: 'Поиск идёт в другой вкладке' }));
    dom.panel.appendChild(h('p', { class: 'esh-note', text: 'Проверяю условия…' }));
    let r;
    try {
      r = await startFromSavedConfig();
    } catch (e) {
      if (panelMode === 'standby') renderStandbyPanel('Не удалось проверить: ' + ((e && e.message) || 'нет ответа от ЕМИАС'));
      return;
    }
    if (r.status === 'started') {
      if (!showBookedBadge()) setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: runningDetail() });
      startStatusRefresh();
      if (standbyRetryId) { clearInterval(standbyRetryId); standbyRetryId = null; }
      hidePanel();
    } else if (r.status === 'mismatch') {
      showReconfirm(r.cfg, r.report);
    } else if (r.status === 'off') {
      setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
      hidePanel();
    } else if (panelMode === 'standby') {
      renderStandbyPanel();
    }
  }

  /* ==================== лог событий (для статус-панели) ==================== */
  function pushLog(entry) {
    logEvents.unshift(entry);
    if (logEvents.length > 40) logEvents.length = 40;
    try { storage.setItem(LOG_KEY, JSON.stringify(logEvents.slice(0, 30))); } catch (e) { /* не обязательно */ }
    if (panelMode === 'status') renderStatusPanel();
  }

  function renderLog(events) {
    const box = h('div', { class: 'esh-log' });
    for (const e of events.slice(0, 20)) box.appendChild(h('div', { text: `${hhmm(e.at)} · ${e.msg}` }));
    if (!events.length) box.appendChild(h('div', { class: 'esh-note', text: 'пока пусто' }));
    return box;
  }

  function titleFor(targetId) {
    const t = (core.status().targets || []).find((x) => x.id === targetId);
    return (t && t.title) || 'Запись';
  }

  /* ==================== статус-панель (что происходит сейчас) ==================== */
  function renderStatusPanel() {
    const st = core.status();
    const waiting = new Set(st.pending);
    // Под каждой целью — условия поиска теми же словами, что на шаге 3 мастера.
    // Берём сохранённые цели: в них current уже обновлён после переноса.
    const cfg = ui.loadConfig(storage);
    const saved = new Map(((cfg && cfg.targets) || []).map((x) => [x.id, x]));
    const lines = st.targets.map((t) => {
      const conditions = saved.has(t.id) ? describeConditions(saved.get(t.id)) : '';
      return h('div', { class: 'esh-status-target' }, [
        h('p', { text: `${t.title}: ${waiting.has(t.id) ? 'жду вашего решения' : describeState(t)}` }),
        conditions ? h('p', { class: 'esh-note', text: 'Условия: ' + conditions }) : null,
      ]);
    });
    // Панель перерисовывается целиком каждые 5 секунд (см. startStatusRefresh)
    // и на каждое новое событие лога — без этого позиция прокрутки в логе
    // сбрасывалась бы к началу при каждой перерисовке.
    const prevLog = dom.panel.querySelector('.esh-log');
    const logScrollTop = prevLog ? prevLog.scrollTop : 0;
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: 'Что сейчас происходит' }));
    // M-1: время берём из lastCheckAt — его ставит только настоящая проверка.
    dom.panel.appendChild(h('p', { class: 'esh-note', text: `Последняя проверка: ${st.lastCheckAt ? hhmm(st.lastCheckAt) : 'ещё не было'}` }));
    if (cfg && cfg.personKey) dom.panel.appendChild(h('p', { class: 'esh-person-line', text: 'Ищу для: ' + (cfg.personLabel || 'другого человека из аккаунта') }));
    dom.panel.appendChild(h('div', {}, lines));
    if (!st.running && cfg && cfg.finished && !lines.length) {
      dom.panel.appendChild(h('div', {}, cfg.finished.items.map((t) => h('div', { class: 'esh-status-target' }, [
        h('p', { text: `${t.state === 'done' ? '✅' : '⛔'} ${t.title}: ${t.state === 'done' ? 'выполнено' : 'остановлено'}` }),
        t.note ? h('p', { class: t.state === 'done' ? 'esh-note' : 'esh-warn', text: t.note }) : null,
      ]))));
    }
    const logBox = renderLog(logEvents);
    dom.panel.appendChild(logBox);
    logBox.scrollTop = logScrollTop;
    if (wakeLockSupported()) {
      dom.panel.appendChild(h('label', { class: 'esh-row' }, [
        h('input', { type: 'checkbox', checked: keepScreenOnEnabled(), onchange: (e) => setKeepScreenOn(e.target.checked) }),
        h('span', { text: 'Не гасить экран, пока идёт поиск' }),
      ]));
    }
    const btns = st.running
      ? [
        h('button', { class: 'esh-btn', text: 'Изменить условия', onclick: openWizardEdit }),
        h('button', { class: 'esh-btn danger', text: 'Остановить поиск', onclick: onStop }),
      ]
      : [h('button', { class: 'esh-btn primary', text: '🎯 Настроить охотника', onclick: () => openWizardGuarded(1) })];
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, btns));
  }

  function describeState(t) {
    if (t.state === 'stopped') return `остановлено (${t.note || 'причина неизвестна'})`;
    if (t.state === 'done') return 'готово';
    if (t.state === 'improving') return t.lastResult ? `записано, ищу раньше: ${t.lastResult}` : 'записано, ищу раньше';
    return t.lastResult || 'проверяю расписание';
  }

  // describeTarget начинает с «<название>: …» — название уже есть строкой выше.
  function describeConditions(target) {
    const text = ui.describeTarget(target);
    const prefix = target.title + ': ';
    return text.startsWith(prefix) ? text.slice(prefix.length) : text;
  }

  function openStatusPanel() { panelMode = 'status'; showPanel(); renderStatusPanel(); }

  /* ==================== мастер: открытие и переключение шагов ==================== */
  function openWizard(step) {
    panelMode = 'wizard';
    wizard.open = true;
    wizard.step = step;
    showPanel();
    if (step === 1) {
      wizard.addrLists = {};
      wizard.docLists = {};
      // Мастер открывается для того же человека, для которого идёт поиск.
      const saved = ui.loadConfig(storage);
      wizard.personKey = (saved && saved.personKey) || null;
      loadStep1();
    }
    else if (step === 2) loadStep2();
    else if (step === 3) loadStep3();
    else if (step === 4) renderStep4();
  }

  /* ==================== изменить условия, не останавливая поиск ==================== */
  // Мастер открывается с теми же целями и условиями, что у идущего поиска.
  // Поиск всё это время идёт по прежним условиям: в ядро ничего не
  // передаём, на паузу не ставим. Новые условия проверяет пробный прогон
  // (core.previewTargets), а подменяет их core.replaceTargets — без остановки.
  // Человек при правке не меняется: для другого человека поиск нужно
  // остановить и настроить заново.
  function openWizardEdit() {
    if (!core.status().running) { openWizardGuarded(1); return; }
    const cfg = ui.loadConfig(storage) || {};
    const saved = cfg.wizard && Array.isArray(cfg.wizard.ids) ? cfg.wizard : null;
    wizard.prefill = {
      ids: saved ? saved.ids : (cfg.targets || []).map((t) => t.id),
      forms: saved ? (saved.forms || {}) : {},
      targets: cfg.targets || [],
    };
    wizard.selected = [];
    wizard.forms = {};
    wizard.editing = true;
    openWizard(1);
  }

  // Повторная правка после того, как поиск успел что-то записать: данные из
  // ЕМИАС загружаем заново, а выбранное и условия человека сохраняем.
  function reloadEdit() {
    wizard.prefill = { ids: wizard.selected.map((o) => o.id), forms: { ...wizard.forms }, targets: [] };
    wizard.selected = [];
    wizard.forms = {};
    wizard.editing = true;
    openWizard(1);
  }

  function applyPrefill() {
    const p = wizard.prefill;
    wizard.prefill = null;
    if (!p) return;
    const all = [...(wizard.options || []), ...(wizard.specialities || [])];
    wizard.editNotRestored = [];
    for (const id of p.ids) {
      const o = all.find((x) => x.id === id);
      if (!o || isSelected(o)) continue;
      wizard.selected.push(o);
      if (p.forms[id]) { wizard.forms[id] = { ...ui.upgradeForm(p.forms[id]), open: null }; continue; }
      // Условия не сохранены (поиск запускала прошлая версия): собираем
      // форму из самой цели и сверяем, что получилось то же самое.
      const old = p.targets.find((t) => t.id === id);
      if (!old) continue;
      const form = ui.formFromTarget(old, o, defaultForm(o));
      wizard.forms[id] = form;
      let same = false;
      try { same = describeConditions(ui.buildTarget(o, ui.normalizeForm(form))) === describeConditions(old); } catch (e) { same = false; }
      if (!same) wizard.editNotRestored.push(o.title);
    }
  }

  function cancelEdit() {
    wizard.editing = false;
    if (core.status().running) openStatusPanel();
    else hidePanel();
  }

  // Плашка вверху каждого шага при правке: поиск идёт, правку можно отменить.
  function editBanner() {
    if (!wizard.editing) return null;
    return h('div', { class: 'esh-edit-box' }, [
      h('p', { class: 'esh-note', text: 'Поиск идёт по прежним условиям. Новые начнут действовать, когда вы нажмёте «Применить изменения».' }),
      h('button', { class: 'esh-btn', text: 'Отменить изменения', onclick: cancelEdit }),
    ]);
  }

  // Что сохранить из мастера, чтобы при правке открыть те же условия.
  function wizardSnapshot() {
    const forms = {};
    for (const o of wizard.selected) if (wizard.forms[o.id]) forms[o.id] = { ...wizard.forms[o.id], open: null };
    return { ids: wizard.selected.map((o) => o.id), forms };
  }

  function renderLoading(title) {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: title }));
    dom.panel.appendChild(h('p', { class: 'esh-note', text: 'Загружаю из ЕМИАС…' }));
  }

  function renderLoadError(title, message, onRetry) {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: title }));
    dom.panel.appendChild(h('p', { class: 'esh-warn', text: message }));
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
      h('button', { class: 'esh-btn primary', text: 'Повторить', onclick: onRetry }),
    ]));
  }

  /* ==================== шаг 1: выбор направлений и записей ==================== */
  async function loadStep1() {
    renderLoading('Шаг 1 из 3. Что ищем');
    try {
      // Сначала переключаемся на выбранного человека: направления, записи и
      // список врачей у каждого свои. Если его в аккаунте больше нет, честно
      // говорим об этом и показываем данные вошедшего человека.
      wizard.personError = null;
      // При правке идущего поиска человека не переключаем: поиск продолжает
      // работать под ним, и смена полиса посреди проверки недопустима.
      if (!wizard.editing) {
        try { await core.usePerson(wizard.personKey); }
        catch (e) {
          wizard.personError = (e && e.message) || 'не получилось выбрать человека';
          wizard.personKey = null;
          await core.usePerson(null);
        }
      }
      wizard.people = await core.listPeople().catch(() => []);
      // Список специальностей для записи без направления грузим вместе с
      // направлениями, но его ошибка шаг 1 не ломает: направления и записи
      // всё равно показываем.
      const [options, specs] = await Promise.all([
        core.discover(),
        core.specialities().then((list) => ({ list }), (e) => ({ error: (e && e.message) || 'не загрузился' })),
      ]);
      wizard.options = options;
      wizard.specialities = specs.list || null;
      wizard.specialitiesError = specs.error || null;
      if (wizard.editing) applyPrefill();
      renderStep1(options);
    } catch (e) {
      renderLoadError('Шаг 1 из 3. Что ищем', e && e.message, loadStep1);
    }
  }

  function isSelected(option) { return wizard.selected.some((o) => o.id === option.id); }

  function toggleOption(option, on) {
    wizard.selected = wizard.selected.filter((o) => o.id !== option.id);
    if (on) wizard.selected.push(option);
    // Кнопка «Далее» рисуется один раз вместе со списком — без этого она
    // оставалась неактивной, пока мастер не перерисуют заново.
    if (dom.step1Next) dom.step1Next.disabled = wizard.selected.length === 0;
  }

  function renderOptionRow(option) {
    const supported = option.supported !== false;
    const box = h('div', { class: 'esh-opt' + (supported ? '' : ' disabled') });
    const checkbox = h('input', {
      type: 'checkbox', checked: isSelected(option), disabled: !supported,
      onchange: (e) => {
        toggleOption(option, e.target.checked);
        // Снятая специальность возвращается в список «выберите врача…».
        if (option.scenario === 'bookSpeciality' && !e.target.checked) keepScroll(() => renderStep1(wizard.options));
      },
    });
    box.appendChild(h('label', { class: 'esh-row' }, [
      checkbox,
      h('div', {}, [
        h('div', { class: 'title', text: option.title }),
        h('div', { class: 'meta', text: describeOptionMeta(option) }),
        !supported ? h('div', { class: 'reason', text: option.unsupportedReason || 'пока не поддерживается' }) : null,
      ]),
    ]));
    return box;
  }

  function describeOptionMeta(option) {
    if (option.scenario === 'bookSpeciality') return 'без направления, к любому свободному врачу';
    const parts = [];
    if (option.current) parts.push('сейчас записано на ' + ui.human(option.current));
    if (option.address) parts.push(ui.stripCampus(option.address));
    else if (option.place) parts.push(option.place);
    if (option.deadline) parts.push('направление до ' + option.deadline.slice(8, 10) + '.' + option.deadline.slice(5, 7));
    return parts.join(' · ') || 'запись по направлению';
  }

  function renderStep1(options) {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: wizard.editing ? 'Изменить условия. Шаг 1 из 3' : 'Шаг 1 из 3. Что ищем' }));
    const banner = editBanner();
    if (banner) dom.panel.appendChild(banner);
    const personBlock = renderPersonBlock();
    if (personBlock) dom.panel.appendChild(personBlock);
    if (!options.length) {
      dom.panel.appendChild(h('p', { class: 'esh-note', text: 'Нет направлений и записей, с которыми охотник умеет работать.' }));
    }
    const list = h('div', {}, options.map(renderOptionRow));
    dom.panel.appendChild(list);
    dom.panel.appendChild(renderSpecialityBlock());
    const next = h('button', {
      class: 'esh-btn primary', text: 'Далее', disabled: wizard.selected.length === 0,
      onclick: () => openWizard(2),
    });
    dom.step1Next = next;
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [next]));
  }

  // Для кого ищем: показываем, только если в аккаунте больше одного человека.
  // Имён ЕМИАС в этом списке не отдаёт, поэтому людей различаем по последним
  // цифрам полиса и дате рождения. Смена человека перезагружает шаг 1 и
  // сбрасывает выбранное: направления и записи у каждого свои.
  function personLabel(key) {
    const p = (wizard.people || []).find((x) => x.key === key);
    return p ? p.label : '';
  }

  function renderPersonBlock() {
    const people = wizard.people || [];
    if (wizard.editing) {
      if (!wizard.personKey) return null;
      return h('p', { class: 'esh-person-line', text: 'Ищу для: ' + (personLabel(wizard.personKey) || 'другого человека из аккаунта') });
    }
    if (people.length < 2 && !wizard.personError) return null;
    const box = h('div', { class: 'esh-people-box' });
    if (wizard.personError) box.appendChild(h('p', { class: 'esh-warn', text: wizard.personError }));
    if (people.length < 2) return box;
    box.appendChild(h('div', { class: 'esh-sublabel', text: 'Для кого ищем' }));
    box.appendChild(h('div', { class: 'esh-people' }, people.map((p) => {
      const key = p.self ? null : p.key;
      return h('button', {
        type: 'button', class: 'esh-person' + (key === wizard.personKey ? ' on' : ''),
        text: p.self ? 'Для себя' : p.label,
        onclick: () => selectPerson(key),
      });
    })));
    box.appendChild(h('p', { class: 'esh-note', text: 'Здесь все, чьи полисы есть в вашем аккаунте ЕМИАС. Имён ЕМИАС в этом списке не показывает, поэтому указаны последние цифры полиса и дата рождения.' }));
    return box;
  }

  function selectPerson(key) {
    if (key === wizard.personKey) return;
    wizard.personKey = key;
    wizard.selected = [];
    wizard.forms = {};
    loadStep1();
  }

  // Запись к врачу без направления: выбранные специальности — такими же
  // строками с галочкой, как направления, а ниже список, чтобы добавить ещё.
  // Снятая галочка убирает специальность из выбора.
  function renderSpecialityBlock() {
    const box = h('div', { class: 'esh-spec' });
    box.appendChild(h('div', { class: 'esh-sublabel', text: 'Записаться к врачу без направления' }));
    box.appendChild(h('div', { class: 'esh-spec-warn' }, [
      h('p', { text: '⚠ Здесь охотник не записывает сам. Он найдёт свободное окошко и сообщит вам, а записываетесь в ЕМИАС вы самостоятельно.' }),
      h('p', { text: 'Почему: перед записью без направления ЕМИАС спрашивает о самочувствии. Отвечать на эти вопросы должны вы, а не скрипт.' }),
      h('p', { text: 'Или запишитесь сами на любое свободное время, а потом выберите эту запись в охотнике: он будет искать окошки раньше и перенесёт запись. При переносе ЕМИАС вопросов не задаёт.' }),
    ]));
    const chosen = wizard.selected.filter((o) => o.scenario === 'bookSpeciality');
    for (const o of chosen) {
      box.appendChild(renderOptionRow(o));
    }
    if (wizard.specialitiesError) {
      box.appendChild(h('p', { class: 'esh-warn', text: 'Список врачей не загрузился: ' + wizard.specialitiesError }));
      return box;
    }
    const specs = wizard.specialities || [];
    const rest = specs.filter((o) => !isSelected(o));
    if (!rest.length) return box;
    const select = h('select', {
      class: 'esh-select',
      onchange: (e) => {
        const picked = specs.find((o) => o.id === e.target.value);
        if (!picked || picked.supported === false) return;
        toggleOption(picked, true);
        keepScroll(() => renderStep1(wizard.options));
      },
    }, [
      h('option', { value: '', text: chosen.length ? 'добавить ещё врача…' : 'выберите врача…' }),
      ...rest.map((o) => h('option', { value: o.id, disabled: o.supported === false,
        text: o.supported === false ? `${o.title} (пока не умею)` : o.title })),
    ]);
    box.appendChild(select);
    box.appendChild(h('p', { class: 'esh-note', text: 'Например, к терапевту или педиатру. На шаге 2 можно выбрать адрес и врача по фамилии.' }));
    return box;
  }

  /* ==================== шаг 2: условия для каждого выбранного пункта ==================== */
  // Для записи без направления цели визита отдаёт ЕМИАС, и у каждой
  // специальности они свои. Спрашиваем один раз и запоминаем в самом пункте.
  async function loadStep2() {
    const need = wizard.selected.filter((o) => o.scenario === 'bookSpeciality' && !o.purposes);
    if (need.length) {
      renderLoading('Шаг 2 из 3. Условия');
      for (const o of need) {
        try { o.purposes = await core.specialityPurposes(o); o.purposesError = null; }
        catch (e) { o.purposes = null; o.purposesError = (e && e.message) || 'ЕМИАС не отдал цели визита'; }
      }
    }
    renderStep2(wizard.selected);
  }

  function ensureForm(option) {
    if (!wizard.forms[option.id]) wizard.forms[option.id] = defaultForm(option);
    return wizard.forms[option.id];
  }

  function defaultForm(option) {
    return {
        // Для новой записи 'earlier' показывается как «как можно раньше».
        when: 'earlier',
        day: '', dateFrom: '', dateTo: '', timeFrom: '', timeTo: '',
        where: option.address ? 'sameCampus' : 'any', addressContains: '',
        respectTravel: true, mode: 'auto', purpose: 'unwell', afterBooking: 'stop',
        addrAny: [], addrNone: [], addrPick: [], doctor: 'any', docAny: [], docNone: [], docPick: [], open: null, whenPreset: 'asap',
        weekdays: null, dayTimes: null, timeChip: null, calMonth: '', calPending: false,
        specPurposeId: null,
    };
  }

  // Направление к врачу с needPurpose: true — сайт требует выбрать цель визита
  // (см. capture-2026-09-24-referral-doctor.md), иначе расписание и запись
  // отклоняются. Для остальных целей поле form.purpose ни на что не влияет.
  /* ---- шаг 2: условия одной фразой, каждый пункт на своей строке ----
     «Ищу запись / как можно раньше, / в любой поликлинике, / найду окошко и
     запишу сразу, / потом остановлюсь.» Изменяемые слова подчёркнуты; по
     нажатию варианты открываются прямо под строкой (не плавающим окном:
     панель прокручивается, и всплывашка уезжала бы). Открыт один пункт. */
  const WHEN_PRESETS = {
    asap: 'как можно раньше',
    sameDay: 'в тот же день, но раньше',
    custom: 'выберите дни и время',
  };

  // Теги: «Добавить» или Enter добавляет вариант, × убирает. Набранный, но не
  // добавленный текст тоже учитывается (draftKey) — иначе человек ввёл адрес,
  // нажал «Далее», а фильтр пустой.
  function tagsField(label, form, key, draftKey, kind, placeholder, update, quiet) {
    const items = form[key] || [];
    const input = h('input', { type: 'text', value: form[draftKey] || '', placeholder,
      oninput: (e) => quiet({ [draftKey]: e.target.value }) });
    const add = () => {
      const v = ui.cleanTag(input.value);
      if (!v) return;
      update({ [key]: [...items, v], [draftKey]: '' });
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    return h('div', {}, [
      h('div', { class: 'esh-sublabel', text: label }),
      items.length ? h('div', { class: 'esh-tags' }, items.map((it, i) => h('span', { class: 'esh-tag' + (kind === 'none' ? ' none' : '') }, [
        h('span', { text: it }),
        h('button', { type: 'button', class: 'esh-tag-x', text: '×', onclick: () => update({ [key]: items.filter((_, j) => j !== i) }) }),
      ]))) : null,
      h('div', { class: 'esh-tag-add' }, [input, h('button', { type: 'button', class: 'esh-btn small', text: 'Добавить', onclick: add })]),
    ]);
  }

  // Фильтр по фамилии врача — только там, где врача можно выбирать: запись
  // к врачу по направлению (если направление не к конкретному врачу) и
  // перенос записи к врачу.
  function doctorChoice(option) {
    return option.scenario === 'shiftDoctor' || option.scenario === 'bookSpeciality'
      || (option.scenario === 'bookDoctor' && !(option.source && option.source.availableResourceId));
  }

  /* ---- «выбрать дни и время…» ----
     Календарь как на сайтах билетов: первое нажатие — первый день, второе —
     последний, диапазон подсвечен, над ним быстрые кнопки. Шапка календаря
     с днями недели нажимается: выключенный день серый, его даты зачёркнуты.
     Под календарём кнопки времени, одно время у всех отмеченных дней, как
     в расписании режима фокусирования на iPhone. Разное время по дням
     открывается ссылкой, как «Настроить дни» в Экранном времени. */
  const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const MONTHS_NOM = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
  const WD_TITLES = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const pad2 = (n) => String(n).padStart(2, '0');
  const dkey = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  const dparse = (k) => { const [y, m, d] = String(k).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
  const dadd = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const dow = (d) => (d.getDay() + 6) % 7;
  const todayDate = () => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); };
  const dayMonth = (k) => { const d = dparse(k); return d.getDate() + ' ' + MONTHS_GEN[d.getMonth()]; };
  function rangeText(a, b) {
    if (a && b) {
      if (a === b) return dayMonth(a);
      const A = dparse(a); const B = dparse(b);
      return A.getMonth() === B.getMonth() && A.getFullYear() === B.getFullYear() ? `${A.getDate()}–${dayMonth(b)}` : `${dayMonth(a)} – ${dayMonth(b)}`;
    }
    if (a) return 'с ' + dayMonth(a);
    if (b) return 'по ' + dayMonth(b);
    return '';
  }
  const partialWeekdays = (form) => Array.isArray(form.weekdays) && form.weekdays.length > 0 && form.weekdays.length < 7;
  // Текст пункта «когда» для своих дней и часов: «28 сентября – 11 октября:
  // пн до 11:00; ср после 18:00» или «2 недели, по будням, до 11:00».
  function customWhenText(form) {
    const n = ui.normalizeForm({ ...form, whenPreset: 'custom' });
    const range = rangeText(form.dateFrom, form.dateTo);
    if (n.dayTimes) {
      const days = ui.dayTimesText(n.dayTimes, form.weekdays);
      return range ? range + ': ' + days : days;
    }
    const single = form.dateFrom && form.dateFrom === form.dateTo;
    const parts = [range, partialWeekdays(form) && !single ? ui.weekdaysText(form.weekdays) : '', ui.timeText(n.timeFrom, n.timeTo)];
    return parts.filter(Boolean).join(', ') || WHEN_PRESETS.custom;
  }

  function datePanel(form, option, update, quiet) {
    const today = todayDate();
    const todayKey = dkey(today);
    const deadline = option.deadline ? String(option.deadline).slice(0, 10) : null;
    const month = form.calMonth ? dparse(form.calMonth + '-01') : (form.dateFrom ? dparse(form.dateFrom) : today);
    const first = new Date(month.getFullYear(), month.getMonth(), 1);
    const monthKey = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1);
    const rows = ui.dayRows(form);
    const wd = rows.map((r, i) => (r.on ? i : -1)).filter((i) => i >= 0);
    const from = form.dateFrom || ''; const to = form.dateTo || '';
    const pending = !!(form.calPending && from);
    const nextMon = dadd(today, 7 - dow(today));
    const presets = [
      ['Сегодня', today, today], ['Завтра', dadd(today, 1), dadd(today, 1)],
      ['Эта неделя', today, dadd(today, 6 - dow(today))], ['Следующая неделя', nextMon, dadd(nextMon, 6)],
      ['2 недели', today, dadd(today, 13)],
    ];
    const out = [];

    out.push(h('div', { class: 'esh-chips' }, presets.map(([label, a, b]) => h('button', {
      type: 'button', class: 'esh-chip' + (!pending && from === dkey(a) && to === dkey(b) ? ' on' : ''), text: label,
      // Нажатая кнопка отжимается повторным нажатием: снова любые даты.
      onclick: () => (!pending && from === dkey(a) && to === dkey(b)
        ? update({ dateFrom: '', dateTo: '', calPending: false })
        : update({ dateFrom: dkey(a), dateTo: dkey(b), calMonth: monthKey(a), calPending: false })),
    }))));
    const prevDisabled = monthKey(first) <= monthKey(today);
    out.push(h('div', { class: 'esh-mhead' }, [
      h('button', { type: 'button', text: '‹', 'aria-label': 'Предыдущий месяц', disabled: prevDisabled,
        onclick: () => update({ calMonth: monthKey(new Date(first.getFullYear(), first.getMonth() - 1, 1)) }) }),
      h('b', { text: MONTHS_NOM[first.getMonth()] + ' ' + first.getFullYear() }),
      h('button', { type: 'button', text: '›', 'aria-label': 'Следующий месяц',
        onclick: () => update({ calMonth: monthKey(new Date(first.getFullYear(), first.getMonth() + 1, 1)) }) }),
    ]));
    // Шапка календаря и есть выбор дней недели. Флажок под днём недели
    // знаком всем: снятый день серый, его даты зачёркнуты. Последний
    // отмеченный день не снимается.
    const cells = WD_TITLES.map((t, i) => {
      const on = wd.includes(i);
      return h('label', { class: 'wd' + (on ? '' : ' off'), title: on ? 'Не искать в этот день недели' : 'Искать и в этот день недели' }, [
        h('span', { text: t }),
        h('input', {
          type: 'checkbox', checked: on, 'aria-label': t,
          onchange: (e) => {
            const next = on ? wd.filter((x) => x !== i) : [...wd, i].sort((x, y) => x - y);
            if (!next.length) { e.target.checked = true; return; }
            update({ weekdays: next.length === 7 ? null : next });
          },
        }),
      ]);
    });
    for (let i = 0; i < dow(first); i++) cells.push(h('span', {}));
    // Даты как на сайтах билетов: первое нажатие выбирает день, второе
    // продлевает его до диапазона. Пока ждём второе, наведение мышью
    // подсвечивает будущий диапазон.
    const dayButtons = [];
    for (let d = first; d.getMonth() === first.getMonth(); d = dadd(d, 1)) {
      const k = dkey(d);
      const off = k < todayKey || (deadline && k > deadline);
      const last = to || from;
      let cls = '';
      if (from && k >= from && k <= last) cls = from === last ? 'edge' : !wd.includes(dow(d)) ? 'skip' : (k === from || k === last ? 'edge' : 'in');
      else if (!off && !wd.includes(dow(d))) cls = 'skip';
      if (k === todayKey) cls += ' today';
      const btn = h('button', {
        type: 'button', class: cls.trim(), text: String(d.getDate()), disabled: off, 'data-k': k,
        onclick: () => {
          if (pending && k < from) update({ dateFrom: k, dateTo: from, calPending: false });
          else if (pending) update({ dateTo: k, calPending: false });
          else update({ dateFrom: k, dateTo: k, calPending: true });
        },
      });
      dayButtons.push(btn);
      cells.push(btn);
    }
    const preview = (k) => {
      for (const b of dayButtons) {
        const x = b.getAttribute('data-k');
        const lo = k < from ? k : from; const hi = k < from ? from : k;
        b.classList.toggle('pre', !!(k && x !== from && x >= lo && x <= hi));
      }
    };
    out.push(h('div', {
      class: 'esh-cal',
      onmouseover: pending ? (e) => { const k = e.target && e.target.getAttribute && e.target.getAttribute('data-k'); if (k) preview(k); } : null,
      onmouseleave: pending ? () => preview('') : null,
    }, cells));
    if (from) {
      out.push(h('div', { class: 'esh-sum' }, [h('button', { type: 'button', class: 'esh-link', text: 'сбросить даты',
        onclick: () => update({ dateFrom: '', dateTo: '', calPending: false }) })]));
      if (option.current) out.push(h('p', { class: 'esh-note', text: 'Перенесу в эти дни, даже если они позже текущей записи.' }));
    }

    const tsec = h('div', { class: 'esh-tsec' });
    out.push(tsec);
    if (form.dayTimes) {
      // Разное время в разные дни: у каждого отмеченного дня «с» и «до».
      // Время пишем сразу у всех семи дней, чтобы снятый и возвращённый
      // день сохранил своё. Строки берём из формы в момент правки: поля
      // меняют её без перерисовки, и rows этого рисования уже могли устареть.
      const allTimes = (patchDay, patch) => {
        const dt = {};
        ui.dayRows(form).forEach((r, i) => { dt[String(i)] = i === patchDay ? { from: r.from, to: r.to, ...patch } : { from: r.from, to: r.to }; });
        return dt;
      };
      const tinput = (i, key, label) => h('input', {
        type: 'time', value: rows[i][key] || '', 'aria-label': WD_TITLES[i] + ', ' + label,
        onchange: (e) => quiet({ dayTimes: allTimes(i, { [key]: e.target.value }) }),
      });
      tsec.appendChild(h('div', { class: 'esh-days' }, wd.map((i) => h('div', { class: 'esh-day' }, [
        h('b', { text: WD_TITLES[i] }),
        h('div', { class: 'esh-range' }, [tinput(i, 'from', 'с'), h('span', { text: '–' }), tinput(i, 'to', 'до')]),
      ]))));
      tsec.appendChild(h('div', { class: 'esh-sum' }, [h('button', {
        type: 'button', class: 'esh-link', text: 'одно время для всех дней',
        // Общим становится время верхнего дня.
        onclick: () => {
          const r = ui.dayRows(form)[wd[0]];
          update({ dayTimes: null, timeFrom: r.from, timeTo: r.to, timeChip: null });
        },
      })]));
      return out;
    }
    // Одно время у всех отмеченных дней. На кнопке сразу видно, что она
    // значит: «утром» и под ним «до 12:00».
    const chip = ui.timeChipOf(form);
    const tchip = (val, label, sub, onclick) => h('button', {
      type: 'button', class: 'esh-chip esh-tchip' + (chip === val ? ' on' : ''), onclick,
    }, [h('span', { text: label }), h('small', { text: sub })]);
    tsec.appendChild(h('div', { class: 'esh-chips' }, [
      ...ui.TIME_CHIPS.map(([val, label, a, b]) => tchip(val, label, ui.timeText(a, b) || 'весь день',
        () => update({ timeFrom: a, timeTo: b, timeChip: null }))),
      tchip('own', 'своё', 'с … до …', () => {
        if (chip !== 'own') update({ timeChip: 'own', timeFrom: form.timeFrom || '08:00', timeTo: form.timeTo || '20:00' });
      }),
    ]));
    if (chip === 'own') {
      const own = (key, label) => h('input', {
        type: 'time', value: form[key] || '', 'aria-label': label,
        onchange: (e) => quiet({ [key]: e.target.value, timeChip: 'own' }),
      });
      tsec.appendChild(h('div', { class: 'esh-range' }, [h('span', { text: 'с' }), own('timeFrom', 'с'), h('span', { text: 'до' }), own('timeTo', 'до')]));
    }
    tsec.appendChild(h('div', { class: 'esh-sum' }, [h('button', {
      type: 'button', class: 'esh-link', text: 'разное время в разные дни',
      // В каждый день сразу ставим выбранное время: поправить нужно только
      // отличающиеся дни.
      onclick: () => {
        const dt = {};
        for (let i = 0; i < 7; i++) dt[String(i)] = { from: form.timeFrom || '', to: form.timeTo || '' };
        update({ dayTimes: dt, timeChip: null });
      },
    })]));
    return out;
  }
  const joinList = (any, none, empty) => {
    const a = (any || []).join(' или ');
    const n = (none || []).length ? 'кроме ' + none.join(', ') : '';
    return [a, n].filter(Boolean).join(', ') || empty;
  };

  /* ---- «где»: выбрать из списка… ----
     Список адресов грузим один раз на направление, пока открыт мастер.
     Он живёт в wizard, а не в форме: форма сохраняется вместе с поиском,
     а список ЕМИАС там не нужен. */
  const normAddr = (a) => String(a || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
  function loadAddresses(option, form, force) {
    const cur = wizard.addrLists[option.id];
    if (cur && (cur.state === 'loading' || !force)) return;
    wizard.addrLists[option.id] = { state: 'loading' };
    // Список берём на весь срок поиска, без своих дат: даты можно поменять
    // позже, а адреса от них почти не зависят.
    Promise.resolve()
      .then(() => core.addresses(ui.buildTarget(option, ui.normalizeForm({ ...form, whenPreset: 'asap', where: 'any' }))))
      .then((r) => {
        const items = (r && r.items) || [];
        wizard.addrLists[option.id] = { state: 'ok', items, partial: !!(r && r.partial) };
        // Фильтр «Подходят / Кроме» из прошлых версий → галочки у подходящих.
        const f = wizard.forms[option.id];
        if (f && f.where === 'pick' && !(f.addrPick || []).length) {
          f.addrPick = ui.pickFromTags(items.map((x) => x.address),
            [...(f.addrAny || []), f.addrAnyDraft], [...(f.addrNone || []), f.addrNoneDraft], EmiasAddressMatches);
        }
      }, (e) => {
        wizard.addrLists[option.id] = { state: 'error', error: (e && e.message) || 'ЕМИАС не отдал список кабинетов' };
      })
      .then(() => {
        if (panelMode === 'wizard' && wizard.step === 2 && isSelected(option)) keepScroll(() => renderStep2(wizard.selected));
      });
  }

  function addressPanel(option, form, update) {
    const st = wizard.addrLists[option.id];
    if (!st || st.state === 'loading') return [h('p', { class: 'esh-note', text: 'Загружаю адреса из ЕМИАС…' })];
    if (st.state === 'error') {
      return [
        h('p', { class: 'esh-warn', text: 'Адреса не загрузились: ' + st.error }),
        h('div', { class: 'esh-btns' }, [h('button', { type: 'button', class: 'esh-btn', text: 'Повторить',
          onclick: () => { loadAddresses(option, form, true); keepScroll(() => renderStep2(wizard.selected)); } })]),
      ];
    }
    const picked = form.addrPick || [];
    const isOn = (a) => picked.some((x) => normAddr(x) === normAddr(a));
    // Отмеченный раньше адрес, которого сейчас нет в списке, не теряем.
    const items = [...st.items];
    for (const a of picked) if (!items.some((x) => normAddr(x.address) === normAddr(a))) items.push({ address: a, name: '', missing: true });
    if (!items.length) {
      return [h('p', { class: 'esh-note', text: 'Сейчас ЕМИАС не показывает ни одного адреса. Выберите «в любой поликлинике»: охотник подождёт, пока появятся окошки.' })];
    }
    const all = items.every((x) => isOn(x.address));
    const set = (list) => update({ addrPick: list });
    const count = items.filter((x) => isOn(x.address)).length;
    return [
      h('div', { class: 'esh-addr-head' }, [
        h('span', { text: option.current ? 'Куда ЕМИАС предлагает перенести запись' : 'Где ЕМИАС принимает по этому направлению' }),
        h('button', { type: 'button', class: 'esh-link', text: all ? 'снять все' : 'отметить все', onclick: () => set(all ? [] : items.map((x) => x.address)) }),
      ]),
      h('div', {}, items.map((x) => h('label', { class: 'esh-addr' }, [
        h('input', { type: 'checkbox', checked: isOn(x.address),
          onchange: (e) => set(e.target.checked ? [...picked, x.address] : picked.filter((a) => normAddr(a) !== normAddr(x.address))) }),
        h('span', {}, [
          h('span', { class: 'a', text: x.address }),
          x.missing ? h('span', { class: 'n', text: 'сейчас его нет в списке ЕМИАС' }) : x.name ? h('span', { class: 'n', text: x.name }) : null,
        ]),
      ]))),
      h('p', { class: 'esh-note', text: `Выбрано ${count} из ${items.length}. Окошки по другим адресам охотник пропустит.` }),
      st.partial ? h('div', { class: 'esh-sum' }, [
        h('span', { text: 'ЕМИАС попросил паузу, и часть адресов не загрузилась.' }),
        h('button', { type: 'button', class: 'esh-link', text: 'загрузить ещё раз', onclick: () => { loadAddresses(option, form, true); keepScroll(() => renderStep2(wizard.selected)); } }),
      ]) : null,
    ];
  }

  /* ---- «врач»: выбрать из списка… ----
     Как с адресами: список грузим один раз на пункт, пока открыт мастер.
     В нём и врачи, к которым сейчас записаться нельзя: их тоже можно
     отметить, охотник подождёт, пока у них появятся окошки. */
  const sameDoctor = (a, b) => (a.id != null && b.id != null && String(a.id) === String(b.id))
    || (a.id == null || b.id == null ? normAddr(a.name) === normAddr(b.name) : false);
  function loadDoctors(option, form, force) {
    const cur = wizard.docLists[option.id];
    if (cur && (cur.state === 'loading' || !force)) return;
    wizard.docLists[option.id] = { state: 'loading' };
    Promise.resolve()
      .then(() => core.doctors(ui.buildTarget(option, ui.normalizeForm({ ...form, whenPreset: 'asap', where: 'any', doctor: 'any' }))))
      .then((r) => {
        const items = (r && r.items) || [];
        wizard.docLists[option.id] = { state: 'ok', items };
        // Фамилии «Подходят / Кроме» из прошлых версий → галочки у подходящих.
        const f = wizard.forms[option.id];
        if (f && f.doctor === 'pick' && !(f.docPick || []).length) {
          const names = ui.pickFromTags(items.map((x) => x.name),
            [...(f.docAny || []), f.docAnyDraft], [...(f.docNone || []), f.docNoneDraft], EmiasAddressMatches);
          f.docPick = items.filter((x) => names.includes(x.name)).map((x) => ({ id: x.id, name: x.name }));
        }
      }, (e) => {
        wizard.docLists[option.id] = { state: 'error', error: (e && e.message) || 'ЕМИАС не отдал список врачей' };
      })
      .then(() => {
        if (panelMode === 'wizard' && wizard.step === 2 && isSelected(option)) keepScroll(() => renderStep2(wizard.selected));
      });
  }

  function doctorPanel(option, form, update) {
    const st = wizard.docLists[option.id];
    if (!st || st.state === 'loading') return [h('p', { class: 'esh-note', text: 'Загружаю врачей из ЕМИАС…' })];
    if (st.state === 'error') {
      return [
        h('p', { class: 'esh-warn', text: 'Список врачей не загрузился: ' + st.error }),
        h('div', { class: 'esh-btns' }, [h('button', { type: 'button', class: 'esh-btn', text: 'Повторить',
          onclick: () => { loadDoctors(option, form, true); keepScroll(() => renderStep2(wizard.selected)); } })]),
      ];
    }
    const picked = form.docPick || [];
    const isOn = (d) => picked.some((x) => sameDoctor(x, d));
    // Отмеченный раньше врач, которого сейчас нет в списке, не теряем.
    const items = [...st.items];
    for (const d of picked) if (!items.some((x) => sameDoctor(x, d))) items.push({ ...d, missing: true });
    if (!items.length) {
      return [h('p', { class: 'esh-note', text: 'Сейчас ЕМИАС не показывает ни одного врача. Выберите «к любому врачу»: охотник подождёт, пока появятся окошки.' })];
    }
    const all = items.every(isOn);
    // Порядок как в списке: так же их и называет строка «врач».
    const order = (d) => items.findIndex((x) => sameDoctor(x, d));
    const set = (list) => update({ docPick: [...list].sort((a, b) => order(a) - order(b))
      .map((d) => ({ id: d.id != null ? String(d.id) : null, name: d.name })) });
    const count = items.filter(isOn).length;
    return [
      h('div', { class: 'esh-addr-head' }, [
        h('span', { text: option.current ? 'К кому ЕМИАС предлагает перенести запись' : 'Врачи, которых показывает ЕМИАС' }),
        h('button', { type: 'button', class: 'esh-link', text: all ? 'снять всех' : 'отметить всех', onclick: () => set(all ? [] : items) }),
      ]),
      h('div', {}, items.map((d) => h('label', { class: 'esh-addr' }, [
        h('input', { type: 'checkbox', checked: isOn(d),
          onchange: (e) => set(e.target.checked ? [...picked, d] : picked.filter((x) => !sameDoctor(x, d))) }),
        h('span', {}, [
          h('span', { class: 'a', text: d.name }),
          d.missing ? h('span', { class: 'n', text: 'сейчас его нет в списке ЕМИАС' })
            : (d.address || d.place) ? h('span', { class: 'n', text: d.address || d.place }) : null,
          !d.missing && !d.open ? h('span', { class: 'n closed', text: 'сейчас записаться нельзя' }) : null,
        ]),
      ]))),
      h('p', { class: 'esh-note', text: `Выбрано ${count} из ${items.length}. Окошки к другим врачам охотник пропустит. Если у отмеченного врача окошек нет, он подождёт.` }),
    ];
  }

  function renderTargetCard(option) {
    const form = ensureForm(option);
    const update = (patch) => { Object.assign(form, patch); keepScroll(() => renderStep2(wizard.selected)); };
    // Поля ввода (даты, время, текст) меняют форму без перерисовки шага.
    // Браузер шлёт change у поля даты уже на первой цифре года («0002»), и
    // перерисовка подставляла этот год в новое поле и уводила курсор, так что
    // год с клавиатуры было не набрать. Обновляем только ошибку и «Далее».
    const quiet = (patch) => { Object.assign(form, patch); refreshStepTwoState(); };
    const error = stepTwoError(option, form);
    const card = h('div', { class: 'esh-opt' });
    card.appendChild(h('div', { class: 'title', text: option.title }));

    // Пункт фразы: подчёркнутое слово; открытый пункт показывает под строкой
    // варианты (галочка у выбранного) и, если нужно, свои поля.
    const lines = h('div', { class: 'esh-lines' });
    // Пункт — строчный span с ролью кнопки, а не <button>: кнопка не
    // переносится по словам, и запятая после длинного пункта уезжала на
    // новую строку.
    const item = (key, before, text, after, options, current, pick, extra) => {
      const open = form.open === key;
      const toggle = () => update({ open: open ? null : key });
      lines.appendChild(h('div', { class: 'esh-line' }, [
        before,
        h('span', { role: 'button', tabindex: '0', 'aria-expanded': String(open), class: 'esh-slot' + (open ? ' open' : ''), text,
          onclick: toggle,
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } }),
        after,
      ]));
      if (!open) return;
      const box = h('div', { class: 'esh-drop' }, options.map(([val, label]) => h('button', {
        type: 'button', class: 'esh-drop-opt' + (val === current ? ' on' : ''), onclick: () => pick(val),
      }, [h('span', { text: label }), h('span', { class: 'esh-check', text: '✓' })])));
      if (extra) {
        box.appendChild(h('div', { class: 'esh-drop-extra' }, extra));
        box.appendChild(h('div', { class: 'esh-btns' }, [h('button', { type: 'button', class: 'esh-btn primary', text: 'Готово', onclick: () => update({ open: null }) })]));
      }
      lines.appendChild(box);
    };

    lines.appendChild(h('div', { class: 'esh-line esh-lead' }, [option.current ? 'Ищу, куда перенести запись пораньше' : 'Ищу запись']));

    // когда
    const preset = form.whenPreset || 'asap';
    // «Только утром», «только вечером» и «до или после работы» ушли в часы
    // по дням: там то же самое одной строкой «до 12:00» у всех дней.
    const whenOpts = [
      ['asap', option.current ? 'раньше, чем сейчас' : 'как можно раньше'],
      ...(option.current ? [['sameDay', WHEN_PRESETS.sameDay]] : []),
      ['custom', 'выбрать дни и время…'],
    ];
    const whenText = preset === 'custom' ? customWhenText(form)
      : preset === 'asap' && option.current ? 'раньше, чем сейчас'
      : WHEN_PRESETS[preset] || WHEN_PRESETS.asap;
    item('when', null, whenText, ',', whenOpts, preset,
      (v) => update({ whenPreset: v, open: v === 'custom' ? 'when' : null }),
      preset === 'custom' ? datePanel(form, option, update, quiet) : null);

    // где
    // Адрес выбирают галочками из того, что отдал ЕМИАС: вписывать свой
    // смысла нет, другого адреса ЕМИАС всё равно не предложит. Фильтр
    // «Подходят / Кроме» из прошлых версий остаётся отдельным пунктом, пока
    // его не заменят.
    const where = form.where === 'contains' ? 'list' : form.where;
    const oldFilter = 'адрес: ' + joinList(form.addrAny, form.addrNone, 'любой');
    const whereOpts = [
      ...(option.address ? [['sameCampus', 'в этом же здании']] : []),
      ['any', 'в любой поликлинике'], ['pick', 'выбрать из списка…'],
      ...(where === 'list' ? [['list', oldFilter]] : []),
    ];
    const whereText = where === 'sameCampus' ? 'в этом же здании'
      : where === 'list' ? oldFilter
      : where === 'pick' ? ui.addressInText(form.addrPick)
      : 'в любой поликлинике';
    if (form.open === 'where' && where === 'pick') loadAddresses(option, form);
    item('where', null, whereText, ',', whereOpts, where,
      (v) => update({ where: v, open: v === 'pick' ? 'where' : null }),
      where === 'pick' ? addressPanel(option, form, update) : null);

    // врач
    // Врача тоже выбирают галочками из списка ЕМИАС. Фамилии, вписанные
    // в прошлых версиях, остаются отдельным пунктом, пока их не заменят.
    if (doctorChoice(option)) {
      const doctor = form.doctor === 'byName' || form.doctor === 'pick' ? form.doctor : 'any';
      const oldDoc = 'врач: ' + joinList(form.docAny, form.docNone, 'выберите');
      const doctorOpts = [['any', 'к любому врачу'], ['pick', 'выбрать из списка…'], ...(doctor === 'byName' ? [['byName', oldDoc]] : [])];
      const doctorText = doctor === 'pick' ? ui.doctorInText(form.docPick) : doctor === 'byName' ? oldDoc : 'к любому врачу';
      if (form.open === 'doctor' && doctor === 'pick') loadDoctors(option, form);
      item('doctor', null, doctorText, ',', doctorOpts, doctor,
        (v) => update({ doctor: v, open: v === 'pick' ? 'doctor' : null }),
        doctor === 'pick' ? doctorPanel(option, form, update)
          : doctor === 'byName' ? [
            tagsField('Подходят', form, 'docAny', 'docAnyDraft', 'any', 'например: Иванова', update, quiet),
            tagsField('Кроме', form, 'docNone', 'docNoneDraft', 'none', 'например: Петров', update, quiet),
          ] : null);
    }

    // цель визита
    if (option.source && option.source.needPurpose) {
      const purpose = form.purpose === 'documents' ? 'documents' : 'unwell';
      const texts = { unwell: 'с плохим самочувствием', documents: 'за документами' };
      item('purpose', null, texts[purpose], ',', [['unwell', 'с плохим самочувствием или болью'], ['documents', 'за документами']], purpose,
        (v) => update({ purpose: v, open: null }));
    }

    // цель визита для записи без направления: варианты дал ЕМИАС
    if (option.scenario === 'bookSpeciality' && Array.isArray(option.purposes) && option.purposes.length) {
      const chosen = option.purposes.find((p) => String(p.inquiryPurposeId) === String(form.specPurposeId)) || option.purposes[0];
      // «Раздел / Цель» → каждую часть с маленькой буквы, но сокращения
      // вроде «ЛОР» или «ОРВИ» оставляем как есть.
      const low = (t) => t.split(' / ').map((x) => (/^[А-ЯЁA-Z][а-яёa-z]/.test(x) ? x.charAt(0).toLowerCase() + x.slice(1) : x)).join(' / ');
      item('specPurpose', null, 'цель: ' + low(chosen.title), ',',
        option.purposes.map((p) => [String(p.inquiryPurposeId), p.title]), String(chosen.inquiryPurposeId),
        (v) => update({ specPurposeId: v, open: null }));
    }

    // как записывать и что потом
    const after = form.afterBooking === 'improve' ? 'improve' : 'stop';
    const notifyOnly = option.scenario === 'bookSpeciality';
    if (notifyOnly) {
      // Без направления записывается сам человек: выбирать тут нечего.
      lines.appendChild(h('div', { class: 'esh-line' }, ['найду окошко и сообщу вам,']));
      item('after', 'когда запишетесь, ', after === 'improve' ? 'буду искать ещё раньше' : 'остановлюсь', '.',
        [['stop', 'остановлюсь'], ['improve', 'буду искать ещё раньше и перенесу']], after, (v) => update({ afterBooking: v, open: null }));
    } else {
      item('mode', 'найду окошко и ', form.mode === 'confirm' ? 'сначала спрошу вас' : 'запишу сразу', ',',
        [['auto', 'запишу сразу'], ['confirm', 'сначала спрошу вас']], form.mode, (v) => update({ mode: v, open: null }));
      item('after', 'потом ', after === 'improve' ? 'буду искать ещё раньше' : 'остановлюсь', '.',
        [['stop', 'остановлюсь'], ['improve', 'буду искать ещё раньше и перенесу']], after, (v) => update({ afterBooking: v, open: null }));
    }

    card.appendChild(lines);
    card.appendChild(h('p', { class: 'esh-note esh-lines-note', text: notifyOnly
      ? 'Когда найдётся окошко, охотник пискнет, замигает заголовком вкладки и покажет уведомление браузера. Запишитесь на сайте ЕМИАС сами: перед записью он спросит о самочувствии. Вашу запись охотник увидит на следующей проверке.'
      : form.mode === 'confirm'
        ? 'Вопрос появится в этой вкладке: охотник пискнет, замигает заголовком вкладки и покажет уведомление браузера. На ответ будет 60 секунд.'
        : 'О свежей записи уведомление придёт как обычно: в самом приложении ЕМИАС и на электронную почту.' }));

    const errorEl = h('p', { class: 'esh-warn', text: error || '', hidden: !error });
    errorEl.dataset.optionId = option.id;
    card.appendChild(errorEl);
    return card;
  }

  function stepTwoError(option, form) {
    if (option.scenario === 'bookSpeciality' && option.purposesError) return option.purposesError;
    if (form.whenPreset === 'custom' || (!form.whenPreset && form.when === 'range')) {
      const n = ui.normalizeForm({ ...form, whenPreset: 'custom' });
      if (!form.dateFrom && !form.dateTo && !n.timeFrom && !n.timeTo && !n.dayTimes && !partialWeekdays(form)) return 'выберите даты, дни или время';
      if (form.dateFrom && form.dateTo && form.dateFrom > form.dateTo) return 'дата «с» позже даты «по»';
    }
    const has = (list, draft) => (list || []).length > 0 || !!ui.cleanTag(draft || '');
    if (form.doctor === 'byName' && doctorChoice(option)
      && !has(form.docAny, form.docAnyDraft) && !has(form.docNone, form.docNoneDraft)) return 'укажите фамилию врача';
    if ((form.where === 'list' || form.where === 'contains')
      && !has(form.addrAny, form.addrAnyDraft) && !has(form.addrNone, form.addrNoneDraft)) return 'укажите адрес';
    if (form.where === 'pick' && !(form.addrPick || []).length) return 'отметьте хотя бы один адрес';
    if (form.doctor === 'pick' && doctorChoice(option) && !(form.docPick || []).length) return 'отметьте хотя бы одного врача';
    return null;
  }

  // «Назад» на шаге 1: варианты уже получены discover()-ом при первом входе
  // на шаг 1 в этом сеансе мастера — рисуем из wizard.options, не ходим в
  // сеть повторно.
  function backToStep1() {
    panelMode = 'wizard';
    wizard.open = true;
    wizard.step = 1;
    showPanel();
    renderStep1(wizard.options);
  }

  function renderStep2(selected) {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: wizard.editing ? 'Изменить условия. Шаг 2 из 3' : 'Шаг 2 из 3. Условия' }));
    const banner = editBanner();
    if (banner) dom.panel.appendChild(banner);
    // Запас по времени зашит в каждую цель (minLeadMs и travelOk), но его не
    // было видно, и люди просили «не раньше чем через час».
    dom.panel.appendChild(h('p', { class: 'esh-note esh-buffer', text: '⏱ Окошки ближе чем через 2 часа охотник пропускает, чтобы вы успели доехать. Если в тот же день есть другая запись, он оставит время на дорогу между ними.' }));
    if (wizard.editing && wizard.editNotRestored && wizard.editNotRestored.length) {
      dom.panel.appendChild(h('p', { class: 'esh-warn', text: `Не смог точно восстановить прежние условия: ${wizard.editNotRestored.join(', ')}. Проверьте их. Как было и как станет, покажу на следующем шаге.` }));
    }
    dom.panel.appendChild(h('div', {}, selected.map(renderTargetCard)));
    const hasErrors = selected.some((o) => stepTwoError(o, ensureForm(o)));
    const back = h('button', { class: 'esh-btn', text: 'Назад', onclick: backToStep1 });
    const next = h('button', { class: 'esh-btn primary', text: 'Далее', disabled: hasErrors, onclick: () => openWizard(3) });
    next.dataset.role = 'step2-next';
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [back, next]));
  }

  // Обновляет ошибки карточек и кнопку «Далее» на шаге 2 без перерисовки.
  function refreshStepTwoState() {
    let hasErrors = false;
    for (const o of wizard.selected) {
      const error = stepTwoError(o, ensureForm(o));
      if (error) hasErrors = true;
      const el = [...dom.panel.querySelectorAll('p.esh-warn')].find((p) => p.dataset.optionId === String(o.id));
      if (el) { el.textContent = error || ''; el.hidden = !error; }
    }
    const next = dom.panel.querySelector('[data-role="step2-next"]');
    if (next) next.disabled = hasErrors;
  }

  /* ==================== шаг 3: холостой прогон и запуск ==================== */
  async function loadStep3() {
    renderLoading('Шаг 3 из 3. Проверка');
    wizard.builtTargets = wizard.selected.map((o) => {
      const t = ui.buildTarget(o, ui.normalizeForm(ensureForm(o)));
      return wizard.personKey ? { ...t, personKey: wizard.personKey } : t;
    });
    try {
      if (wizard.editing) {
        wizard.report = await core.previewTargets(wizard.builtTargets);
      } else {
        core.setTargets(wizard.builtTargets);
        wizard.report = await core.dryRun();
      }
      wizard.checked = false;
      renderStep3(wizard.report);
    } catch (e) {
      renderLoadError('Шаг 3 из 3. Проверка', e && e.message, loadStep3);
    }
  }

  function renderReportItem(item) {
    const text = ui.describeDryRunItem(item);
    const [head, ...rest] = text.split('\n');
    const box = h('div', { class: 'esh-opt' });
    box.appendChild(h('p', { text: head }));
    for (const line of rest) {
      const warn = line.trim().startsWith('⚠');
      box.appendChild(h('p', { class: warn ? 'esh-warn' : 'esh-note', text: line.trim() }));
    }
    return box;
  }

  function renderStep3(report) {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: wizard.editing ? 'Изменить условия. Шаг 3 из 3' : 'Шаг 3 из 3. Проверка' }));
    const banner = editBanner();
    if (banner) dom.panel.appendChild(banner);
    if (wizard.personKey) dom.panel.appendChild(h('p', { class: 'esh-person-line', text: 'Ищу для: ' + (personLabel(wizard.personKey) || 'другого человека из аккаунта') }));
    if (wizard.editing) {
      const diff = renderEditDiff();
      if (diff) dom.panel.appendChild(diff);
    }
    dom.panel.appendChild(h('p', { class: 'esh-note', text: 'Холостой прогон: что охотник сделал бы прямо сейчас. Пока никуда не записывал.' }));
    dom.panel.appendChild(h('div', {}, report.items.map(renderReportItem)));
    const checkbox = h('input', {
      type: 'checkbox', checked: wizard.checked,
      onchange: (e) => { wizard.checked = e.target.checked; renderStep3(wizard.report); },
    });
    dom.panel.appendChild(h('label', { class: 'esh-row' }, [checkbox, h('span', { text: 'Я проверил(а), всё верно' })]));
    const btns = [];
    if (wizard.selected.length) btns.push(h('button', { class: 'esh-btn', text: 'Назад', onclick: () => openWizard(2) }));
    btns.push(wizard.editing
      ? h('button', { class: 'esh-btn primary', text: 'Применить изменения', disabled: !wizard.checked, onclick: onApplyEdit })
      : h('button', { class: 'esh-btn primary', text: 'Запустить охоту', disabled: !wizard.checked, onclick: onStart }));
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, btns));
  }

  /* ==================== шаг 4: подтверждение запуска ==================== */
  function renderStep4() {
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: 'Готово' }));
    dom.panel.appendChild(h('p', {}, 'Ищу, а вы можете заниматься своими делами. Когда запишу, значок станет ✅ и придёт уведомление от ЕМИАС.'));
    const titles = (wizard.builtTargets || []).map((t) => t.title).join(', ');
    if (titles) dom.panel.appendChild(h('p', { class: 'esh-note', text: 'Ищу: ' + titles }));
    if ((wizard.builtTargets || []).some((t) => t.mode === 'confirm') && notificationsDenied()) {
      dom.panel.appendChild(h('p', { class: 'esh-warn', text: 'Уведомления браузера для этого сайта выключены, поэтому о вопросе «записать?» охотник сообщит только звуком и заголовком вкладки. Включить: значок слева в адресной строке → «Уведомления» → «Разрешить».' }));
    }
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
      h('button', { class: 'esh-btn primary', text: 'Понятно', onclick: hidePanel }),
    ]));
  }

  async function onStart() {
    // До первого await: браузер считает это ответом на нажатие кнопки.
    if ((wizard.builtTargets || []).length) askNotificationPermission();
    // C1: защита от запуска по пустому списку целей (например, если сюда
    // всё же попали с испорченным состоянием мастера) — без неё в настройки
    // тихо сохранился бы targets: [] при зелёном значке.
    if (!wizard.builtTargets || !wizard.builtTargets.length) {
      renderLoadError('Шаг 3 из 3. Проверка', 'Ничего не выбрано. Вернитесь к шагу 1.', () => openWizardGuarded(1));
      return;
    }
    try {
      core.confirmDryRun(wizard.report.id);
      await core.start();
      // C-1 п.2: новое подтверждение снимает паузу (новый объект настроек
      // без paused/pausedAt).
      ui.saveConfig(storage, {
        enabled: true, paused: false, targets: wizard.builtTargets, confirmedFor: wizard.report.targetsHash,
        // Для кого ищем — только при запуске: выбор в мастере без запуска
        // не должен менять уже идущий поиск.
        personKey: wizard.personKey || undefined,
        personLabel: wizard.personKey ? personLabel(wizard.personKey) : undefined,
        // Чтобы «Изменить условия» открывал мастер с теми же условиями.
        wizard: wizardSnapshot(),
      });
      runningFor = wizard.report.targetsHash;
      // Minor: сразу после старта проверок ещё не было — не выдумываем время
      // последней проверки.
      setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: 'первая проверка через полминуты' });
      startStatusRefresh();
      openWizard(4);
    } catch (e) {
      renderLoadError('Шаг 3 из 3. Проверка', e && e.message, () => renderStep3(wizard.report));
    }
  }

  // Как было и как станет: по целям, у которых изменились условия, плюс
  // добавленные и убранные цели.
  function renderEditDiff() {
    const cfg = ui.loadConfig(storage) || {};
    const before = new Map((cfg.targets || []).map((t) => [t.id, t]));
    const after = new Map((wizard.builtTargets || []).map((t) => [t.id, t]));
    const rows = [];
    for (const [id, t] of after) {
      const old = before.get(id);
      const now = describeConditions(t);
      if (!old) { rows.push(h('p', { text: `➕ ${t.title}: ${now}` })); continue; }
      const was = describeConditions(old);
      if (was === now) continue;
      rows.push(h('p', { text: `✏️ ${t.title}` }));
      rows.push(h('p', { class: 'esh-note', text: 'Было: ' + was }));
      rows.push(h('p', { class: 'esh-note', text: 'Станет: ' + now }));
    }
    for (const [id, t] of before) if (!after.has(id)) rows.push(h('p', { text: `➖ ${t.title}: больше не ищу` }));
    if (!rows.length) rows.push(h('p', { class: 'esh-note', text: 'Условия не изменились.' }));
    return h('div', { class: 'esh-opt' }, [h('div', { class: 'title', text: 'Что меняется' }), ...rows]);
  }

  function onApplyEdit() {
    const title = 'Изменить условия. Шаг 3 из 3';
    if (!wizard.builtTargets || !wizard.builtTargets.length) {
      renderLoadError(title, 'Ничего не выбрано. Вернитесь к шагу 1.', reloadEdit);
      return;
    }
    let res;
    try {
      res = core.replaceTargets(wizard.report.id);
    } catch (e) {
      if (e && e.code === 'changed') {
        clear(dom.panel);
        dom.panel.appendChild(h('h3', { text: title }));
        dom.panel.appendChild(h('p', { class: 'esh-warn', text: 'Пока вы меняли условия, охотник записал или перенёс запись. Новые условия не применил: они собраны по старым данным. Поиск идёт по прежним условиям.' }));
        dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
          h('button', { class: 'esh-btn', text: 'Отменить изменения', onclick: cancelEdit }),
          h('button', { class: 'esh-btn primary', text: 'Проверить условия заново', onclick: reloadEdit }),
        ]));
        return;
      }
      if (e && e.code === 'notRunning') {
        clear(dom.panel);
        dom.panel.appendChild(h('h3', { text: title }));
        dom.panel.appendChild(h('p', { class: 'esh-warn', text: 'Пока вы меняли условия, поиск остановился. Можно запустить его с новыми условиями.' }));
        dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
          h('button', { class: 'esh-btn', text: 'Закрыть', onclick: hidePanel }),
          h('button', { class: 'esh-btn primary', text: 'Проверить и запустить', onclick: () => { wizard.editing = false; openWizard(3); } }),
        ]));
        return;
      }
      renderLoadError(title, e && e.message, () => loadStep3());
      return;
    }
    const cfg = ui.loadConfig(storage) || {};
    const next = {
      ...cfg, enabled: true, paused: false, targets: wizard.builtTargets, confirmedFor: res.targetsHash,
      wizard: wizardSnapshot(),
    };
    delete next.pausedAt;
    delete next.finished;
    // runningFor до сохранения: иначе проверка «настройки поменяли в другой
    // вкладке» (yieldIfReconfigured) приняла бы новые настройки за чужие.
    runningFor = res.targetsHash;
    ui.saveConfig(storage, next);
    clearAllConfirmCards(); // старые вопросы «записать?» относятся к прежним условиям
    wizard.editing = false;
    clear(dom.panel);
    dom.panel.appendChild(h('h3', { text: 'Условия изменены' }));
    dom.panel.appendChild(h('p', {}, 'Поиск не останавливался. Следующая проверка пойдёт уже по новым условиям.'));
    dom.panel.appendChild(h('div', { class: 'esh-btns' }, [
      h('button', { class: 'esh-btn primary', text: 'Понятно', onclick: openStatusPanel }),
    ]));
  }

  function onStop() {
    startAttempt++; // I-1: идущая попытка возобновления после прогона не стартует
    core.stop();
    runningFor = null;
    stopStatusRefresh();
    stopRecoveryWatch(); // M-2
    if (standbyRetryId) { clearInterval(standbyRetryId); standbyRetryId = null; }
    clearAllConfirmCards(); // I6: живые карточки «спросить» после остановки не нужны
    const cfg = ui.loadConfig(storage) || {};
    ui.saveConfig(storage, { ...cfg, enabled: false });
    setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
    hidePanel();
  }

  /* ==================== запросы на подтверждение слота (mode: confirm) ==================== */
  function renderConfirmCard(targetId) {
    const p = pendingConfirms[targetId];
    if (!p) return;
    const left = Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000));
    const card = h('div', { class: 'esh-confirm' });
    // I7: должно быть видно, что именно отдаётся — для переноса называем и
    // текущее время записи, и найденное, а не только найденное.
    const t = (core.status().targets || []).find((x) => x.id === targetId);
    const current = t && t.current;
    const headText = current
      ? `${p.payload.title}: перенесу с ${ui.human(current)} на ${ui.human(p.payload.slot.startTime)}`
      : `${p.payload.title}: запишу на ${ui.human(p.payload.slot.startTime)}`;
    card.appendChild(h('p', { text: headText }));
    if (p.payload.address) card.appendChild(h('p', { class: 'esh-note', text: ui.stripCampus(p.payload.address) }));
    card.appendChild(h('p', { class: 'esh-note', text: `Осталось ${left} с` }));
    card.appendChild(h('div', { class: 'esh-btns' }, [
      h('button', { class: 'esh-btn', text: 'Пропустить', onclick: () => answerConfirm(targetId, 'skip') }),
      h('button', { class: 'esh-btn primary', text: 'Записать', onclick: () => answerConfirm(targetId, 'book') }),
    ]));
    if (p.node) dom.confirms.replaceChild(card, p.node);
    else dom.confirms.appendChild(card);
    p.node = card;
  }

  // I6: карточки режима «спросить» надо чистить и при остановке, и при
  // standby — иначе остаётся живой отсчёт и кнопки, которые уже ничего не
  // делают (answer() на остановленном раннере просто отклонится).
  function clearAllConfirmCards() {
    for (const targetId of Object.keys(pendingConfirms)) removeConfirmCard(targetId);
    for (const targetId of Object.keys(slotNotices)) removeSlotNotice(targetId);
    // Task 12c minor: карточка «записать не удалось» уже не в
    // pendingConfirms (answerConfirm удаляет её оттуда сразу после ответа),
    // но сам узел ещё несколько секунд на экране — без этого списка она
    // пережила бы остановку/standby и провисела бы впустую до RESULT_NOTE_MS.
    for (const entry of failedConfirmNodes.splice(0)) {
      clearTimeout(entry.timeoutId);
      if (entry.node && entry.node.parentNode) entry.node.parentNode.removeChild(entry.node);
    }
  }

  function onNeedConfirm(payload) {
    // I8: окно ответа всего 60 секунд, а вкладка обычно фоновая — без звука
    // и уведомления человек может просто не заметить запрос вовремя.
    const where = payload.address ? ` · ${ui.stripCampus(payload.address)}` : '';
    notify('ЕМИАС: нужно решение', `${payload.title}: ${ui.human(payload.slot.startTime)}${where}. На ответ 60 секунд`);
    const targetId = payload.targetId;
    removeConfirmCard(targetId);
    const tickId = setInterval(() => {
      const p = pendingConfirms[targetId];
      if (!p || Date.now() >= p.expiresAt) { removeConfirmCard(targetId); return; }
      renderConfirmCard(targetId);
    }, 1000);
    pendingConfirms[targetId] = { payload, expiresAt: payload.expiresAt, tickId, node: null };
    renderConfirmCard(targetId);
    startAttention();
  }

  /* ==================== «есть окошко» (mode: notify) ==================== */
  function onSlotFound(payload) {
    const targetId = payload.targetId;
    const when = ui.human(payload.slot.startTime);
    notify('ЕМИАС: есть окошко', `${payload.title}: ${when}${payload.address ? ' · ' + ui.stripCampus(payload.address) : ''}. Запишитесь на сайте сами`);
    removeSlotNotice(targetId);
    const place = [payload.address, payload.name].filter(Boolean).join(' · ');
    const card = h('div', { class: 'esh-confirm' }, [
      h('p', { text: `${payload.title}: свободно ${when}` }),
      place ? h('p', { class: 'esh-note', text: place }) : null,
      h('p', { class: 'esh-note', text: `Нашёл в ${hhmm(Date.now())}. Запишитесь на сайте ЕМИАС сами, пока окошко не заняли: перед записью он спросит о самочувствии. Вашу запись охотник увидит сам.` }),
      h('div', { class: 'esh-btns' }, [h('button', { class: 'esh-btn primary', text: 'Понятно', onclick: () => removeSlotNotice(targetId) })]),
    ]);
    dom.confirms.appendChild(card);
    slotNotices[targetId] = { node: card, beepUntil: Date.now() + 2 * 60000 };
    startAttention();
  }

  function removeSlotNotice(targetId) {
    const n = slotNotices[targetId];
    if (!n) return;
    if (n.node && n.node.parentNode) n.node.parentNode.removeChild(n.node);
    delete slotNotices[targetId];
  }

  function removeConfirmCard(targetId) {
    const p = pendingConfirms[targetId];
    if (!p) return;
    clearInterval(p.tickId);
    if (p.node && p.node.parentNode) p.node.parentNode.removeChild(p.node);
    delete pendingConfirms[targetId];
  }

  // I5/I-3: результат core.answer() показываем человеку на месте карточки:
  // пока ждём ответа — «Записываю…», при неудаче — понятный итог на
  // несколько секунд и то же в пояснении к значку. Дубля в логе избегаем
  // сравнением foundCount до/после core.answer(), а не перечислением
  // исходов: в большинстве неудач runner.js:finish() сам шлёт found с тем
  // же текстом, и onFound уже его залогировал, — но не всегда (например,
  // при res.action === 'relogin' finish() шлёт sessionLost, а не found, и
  // foundCount не растёт). Счётчик учитывает это сам: alreadyLogged
  // окажется false, и текст залогируется здесь, в answerConfirm, — без
  // догадок о том, какие именно исходы finish() уже успел залогировать.
  const RESULT_NOTE_MS = 7000;

  function showCardNote(node, text, warn) {
    clear(node);
    node.appendChild(h('p', { class: warn ? 'esh-warn' : 'esh-note', text }));
  }

  async function answerConfirm(targetId, decision) {
    const title = titleFor(targetId);
    const bookDecision = decision === 'book';
    const p = pendingConfirms[targetId];
    if (!p || p.busy) return;
    const node = p.node;
    // Пока ждём ответ, stop()/standby всё ещё могут убрать эту карточку.
    clearInterval(p.tickId);
    p.busy = true;
    const dropNode = () => { if (node && node.parentNode) node.parentNode.removeChild(node); };
    if (!bookDecision) {
      removeConfirmCard(targetId);
      try { await core.answer(targetId, 'skip'); } catch (e) { /* пропуск ничего не отправляет */ }
      return;
    }
    if (node) showCardNote(node, `${title}: записываю…`, false);
    const foundBefore = foundCount[targetId] || 0;
    let failText = null;
    let alreadyLogged = false;
    let cancelled = false;
    try {
      const res = await core.answer(targetId, 'book');
      cancelled = !!(res && res.cancelled);
      if (!cancelled && (!res || !res.ok || !res.verified)) {
        failText = (res && res.message) || 'окошко уже заняли';
        alreadyLogged = (foundCount[targetId] || 0) > foundBefore;
      }
    } catch (e) {
      failText = (e && e.message) || 'неизвестная ошибка';
    }
    if (pendingConfirms[targetId] !== p) return;
    delete pendingConfirms[targetId];
    if (cancelled || !failText) { dropNode(); return; }
    const text = `${title}: записать не удалось. ${failText.charAt(0).toUpperCase()}${failText.slice(1)}`;
    if (!alreadyLogged) pushLog({ at: Date.now(), msg: text });
    if (node) {
      showCardNote(node, text, true);
      const entry = { node, timeoutId: null };
      entry.timeoutId = setTimeout(() => {
        dropNode();
        const i = failedConfirmNodes.indexOf(entry);
        if (i !== -1) failedConfirmNodes.splice(i, 1);
      }, RESULT_NOTE_MS);
      failedConfirmNodes.push(entry);
    }
    showBadgeNote('записать не удалось: ' + failText);
  }

  function showBadgeNote(text) {
    const prevDetail = badgeState.detail;
    badgeNote = { text, until: Date.now() + RESULT_NOTE_MS };
    setBadge({ detail: text });
    setTimeout(() => {
      if (badgeState.detail !== text) return; // значок уже сменился по другой причине
      setBadge({ detail: badgeState.kind === 'running' ? runningDetail() : prevDetail });
    }, RESULT_NOTE_MS);
  }

  /* ==================== плашка «компьютер спал» ==================== */
  function onSlept(payload) {
    clear(dom.slept);
    dom.slept.hidden = false;
    dom.slept.appendChild(h('p', { text: `Компьютер спал с ${hhmm(payload.from)} по ${hhmm(payload.to)}` }));
    dom.slept.appendChild(h('button', { class: 'esh-btn', text: '✕', onclick: () => { dom.slept.hidden = true; } }));
  }

  // Minor/M-1: сразу после старта/возобновления показываем «первая проверка
  // через минуту», а не выдуманное «проверено в <время старта>» — реальное
  // время берём из core.status().lastCheckAt: его ставит только настоящая
  // проверка (lastTickAt ядро взводит и при start()).
  function runningDetail() {
    if (badgeNote && Date.now() < badgeNote.until) return badgeNote.text;
    badgeNote = null;
    const t = core.status().lastCheckAt;
    return t ? 'проверено в ' + hhmm(t) : 'первая проверка через полминуты';
  }

  /* ==================== события ядра ==================== */
  // core.init() двух родов ошибок: настоящее «не вошли на сайте» (кидает
  // SessionError или обычную ошибку из core/session.js read()) и «вошли, но
  // не удалось само определить полис/дату рождения» (IdentityError из
  // core/index.js — идентификатор не нашёлся ни в idToken, ни в
  // /api-eip/v2/policy/list). Раньше оба случая показывали один и тот же
  // текст «🔒 Войдите в ЕМИАС» — по клику ядро пробовало снова, падало с той
  // же IdentityError и человек читал ровно то же самое сообщение по кругу,
  // хотя вход-то как раз есть. Текст для IdentityError отдельный и говорит,
  // что реально сделать (полис в хранилище сайта появляется, когда открыт
  // раздел «Полисы ОМС»).
  function initErrorBadge(e) {
    if (e && e.name === 'IdentityError') {
      return { kind: 'needIdentity', text: '🔒 Не нашёл полис и дату рождения', detail: 'откройте на сайте «Полисы ОМС», дальше продолжу сам' };
    }
    return { kind: 'needLogin', text: '🔒 Войдите в ЕМИАС', detail: 'после входа продолжу сам' };
  }

  // Если в настройках поиск включён и не на паузе, после входа просто
  // возобновляем его (как при загрузке страницы), а не открываем мастер —
  // иначе открытие мастера поставило бы на паузу поиск и в других вкладках.
  /* ==================== ждём входа на сайте ==================== */
  // ЕМИАС впускает без перезагрузки страницы, поэтому значок «Войдите в
  // ЕМИАС» сам не узнавал о входе — только по клику. Пока горит такой значок,
  // раз в 3 секунды смотрим в хранилище сайта (без запросов в ЕМИАС): как
  // только данные входа изменились, тихо пробуем ещё раз. Мастер при этом сам
  // не открываем — значок просто становится «🎯 Настроить охотника» или поиск
  // продолжается, если был включён.
  const LOGIN_WATCH_MS = 3000;
  // Сразу после входа сайт сначала кладёт токен, а полис — чуть позже. Чтобы
  // не мигать «Не нашла полис», первые секунды после входа ждём молча.
  const IDENTITY_GRACE_MS = 15000;
  const loginWatch = { id: null, snapshot: null, busy: false, identitySince: 0 };

  function loginSnapshot() {
    try { return String(storage.getItem('persist:sessionAuth')) + '|' + String(storage.getItem('persist:persist')); } catch (e) { return ''; }
  }

  function syncLoginWatch() {
    const waiting = badgeState.kind === 'needLogin' || badgeState.kind === 'needIdentity';
    if (!waiting) {
      if (loginWatch.id) { clearInterval(loginWatch.id); loginWatch.id = null; }
      loginWatch.identitySince = 0;
      return;
    }
    if (loginWatch.id) return;
    loginWatch.snapshot = loginSnapshot();
    loginWatch.id = setInterval(() => {
      if (loginWatch.busy) return;
      if (loginWatch.identitySince && Date.now() - loginWatch.identitySince >= IDENTITY_GRACE_MS && badgeState.kind === 'needLogin') {
        loginWatch.identitySince = 0;
        setBadge(initErrorBadge({ name: 'IdentityError' }));
        return;
      }
      const now = loginSnapshot();
      if (now === loginWatch.snapshot) return;
      loginWatch.snapshot = now;
      loginWatch.busy = true;
      core.init().then(() => {
        const cfg = ui.loadConfig(storage);
        if (cfg && cfg.enabled && !cfg.paused && Array.isArray(cfg.targets) && cfg.targets.length) return resumeIfEnabled();
        setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
        return null;
      }).catch((e) => {
        // Вход уже есть, а полиса в хранилище ещё нет — обычно он появится
        // через пару секунд. Значок «Войдите» пока не трогаем.
        if (e && e.name === 'IdentityError' && badgeState.kind === 'needLogin') {
          if (!loginWatch.identitySince) {
            loginWatch.identitySince = Date.now();
            setBadge({ kind: 'needLogin', text: '⏳ Проверяю вход…', detail: '' });
          }
          return;
        }
        const next = initErrorBadge(e);
        if (next.kind !== badgeState.kind || next.detail !== badgeState.detail) setBadge(next);
      }).finally(() => { loginWatch.busy = false; });
    }, LOGIN_WATCH_MS);
  }

  function retryLogin() {
    core.init().then(() => {
      const cfg = ui.loadConfig(storage);
      if (cfg && cfg.enabled && !cfg.paused && Array.isArray(cfg.targets) && cfg.targets.length) { resumeIfEnabled(); return; }
      setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
      openWizardGuarded(1);
    }).catch((e) => setBadge(initErrorBadge(e)));
  }

  /* ==================== благодарность автору после успешной записи ==================== */
  // Единственный внешний адрес в коде. Это только ссылка: открывается, когда
  // человек сам нажмёт; скрипт по ней ничего не запрашивает и не отправляет,
  // rel=noreferrer не даёт браузеру передать, с какой страницы перешли.
  // test/security.test.js разрешает ровно эту строку и ровно одно её
  // использование — как href ссылки.
  const DONATE_URL = 'https://c2c.cbrpay.ru/BS1I0079PBLUDVTL90SRPEFL3GOV6RE4';
  const THANKS_KEY = 'emiasSlotHunter:thanks';

  function loadThanks() {
    try { return JSON.parse(storage.getItem(THANKS_KEY) || '{}') || {}; } catch (e) { return {}; }
  }

  function saveThanks(next) {
    try { storage.setItem(THANKS_KEY, JSON.stringify({ ...loadThanks(), ...next })); } catch (e) { /* необязательно */ }
  }

  function hideThanks() { clear(dom.thanks); }

  // Сколько держать «Спасибо» после нажатия «Поддержать». Ссылка
  // открывается в новой вкладке, поэтому отсчёт начинаем, когда человек
  // вернулся на страницу ЕМИАС, иначе он благодарность не увидит.
  const THANKS_DONE_MS = 6000;

  function showThanksDone() {
    clear(dom.thanks);
    dom.thanks.appendChild(h('div', { class: 'esh-thanks' }, [h('p', { text: 'Спасибо и здоровья вам! 💚' })]));
    const hideLater = () => setTimeout(hideThanks, THANKS_DONE_MS);
    if (typeof document.addEventListener === 'function' && document.hidden) {
      const onVisible = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', onVisible);
        hideLater();
      };
      document.addEventListener('visibilitychange', onVisible);
    } else {
      hideLater();
    }
  }

  function maybeShowThanks(payload) {
    const now = Date.now();
    if (dom.thanks.children && dom.thanks.children.length) return;
    if (!ui.shouldShowThanks(loadThanks(), now)) return;
    saveThanks({ shownAt: now });
    dom.thanks.appendChild(h('div', { class: 'esh-thanks' }, [
      h('p', { class: 'esh-thanks-title', text: ui.bookedHeadline(payload) }),
      h('p', { text: 'Рада, что охотник помог 💚 Поддержите проект любой суммой, например, 500 ₽, чтобы он и дальше помогал записываться к врачу быстро и в удобное время.' }),
      h('p', { class: 'esh-sign', text: 'Полина, автор проекта' }),
      h('div', { class: 'esh-btns' }, [
        h('a', {
          class: 'esh-btn primary', href: DONATE_URL, target: '_blank', rel: 'noopener noreferrer',
          text: '💚 Поддержать', onclick: () => { saveThanks({ donatedAt: Date.now() }); showThanksDone(); },
        }),
        h('button', { class: 'esh-btn', text: 'Не сейчас', onclick: hideThanks }),
      ]),
    ]));
  }

  function onBooked(payload) {
    const where = payload.address ? ` · ${ui.stripCampus(payload.address)}` : '';
    notify('ЕМИАС: записано', `${payload.title}: ${ui.human(payload.slot.startTime)}${where}`);
    pushLog({ at: Date.now(), msg: `Записано: ${payload.title} на ${ui.human(payload.slot.startTime)}` });
    // C1: раннер меняет current/source/scenario цели (перенос keepImproving)
    // только у себя в памяти — без этого сохранённые настройки (cfg.targets)
    // оставались бы со старыми полями, и следующий запуск по ним (перезагрузка
    // страницы, standby-вкладка, «Продолжить в этой вкладке») мог бы перенести
    // уже улучшенную запись НАЗАД. confirmedFor не трогаем — applyBookedUpdate
    // меняет только сами targets.
    const cfg = ui.loadConfig(storage);
    const nextCfg = ui.applyBookedUpdate(cfg, payload);
    // lastBooked держит значок «✅ Записано», пока человек его не увидит (клик),
    // в том числе после перезагрузки страницы.
    if (nextCfg) ui.saveConfig(storage, { ...nextCfg, lastBooked: { title: payload.title, startTime: payload.slot.startTime, address: payload.address || null } });
    // Minor: раньше при возврате из «Записано» цвет менялся обратно, а текст
    // оставался старым («✅ Записано: …») — запоминаем значок целиком (а не
    // только его kind), чтобы вернуть и текст тоже.
    if (badgeState.kind !== 'booked') preBookedBadge = { ...badgeState };
    if (!showBookedBadge()) setBadge({ kind: 'booked', text: '✅ Записано: ' + payload.title, detail: '' });
    maybeShowThanks(payload);
  }

  // Раньше значок «Записано» через 8 секунд сам возвращался к «Ищу слоты», и
  // если человек не смотрел на экран, о переносе он не узнавал. Теперь значок
  // остаётся зелёным «✅ Записано», пока по нему не кликнут (и после перезагрузки тоже).
  function showBookedBadge() {
    const cfg = ui.loadConfig(storage);
    const b = cfg && cfg.lastBooked;
    if (!b) return false;
    setBadge({ kind: 'booked', text: '✅ Записано: ' + b.title, detail: b.startTime ? 'на ' + ui.human(b.startTime) + '. Нажмите, чтобы посмотреть' : '' });
    return true;
  }

  function acknowledgeBooked() {
    const cfg = ui.loadConfig(storage);
    if (cfg && cfg.lastBooked) { const next = { ...cfg }; delete next.lastBooked; ui.saveConfig(storage, next); }
    if (core.status().running) setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: runningDetail() });
    else if (finishedAll) setBadge(finishedBadge((ui.loadConfig(storage) || {}).finished));
    else if (preBookedBadge) setBadge(preBookedBadge);
  }

  // Цель завершена сама (например, до записи осталось мало времени) — если
  // так завершились все цели, поиск останавливаем: ходить в ЕМИАС незачем.
  // Раннер перевёл цель новой записи в перенос уже существующей записи по
  // направлению. Сохраняем новые поля так же, как после 'booked', но без
  // уведомления «Записано»: записи в этот момент никто не делал.
  function onTargetUpdated(payload) {
    removeSlotNotice(payload.targetId); // человек записался сам: окошко больше не нужно
    const cfg = ui.loadConfig(storage);
    const nextCfg = ui.applyBookedUpdate(cfg, payload);
    if (nextCfg !== cfg) ui.saveConfig(storage, nextCfg);
  }

  function onTargetDone(payload) {
    removeSlotNotice(payload.targetId);
    pushLog({ at: Date.now(), msg: `${payload.title}: ${payload.message}` });
    const all = core.status().targets || [];
    if (!all.length || !all.every((t) => t.state === 'done' || t.state === 'stopped')) return;
    core.stop();
    runningFor = null;
    stopStatusRefresh();
    const cfg = ui.loadConfig(storage) || {};
    // Итог сохраняем в настройках: причину остановки видно и после перезагрузки.
    const finished = { at: Date.now(), items: all.map((t) => ({ title: t.title, state: t.state, note: t.note || '' })) };
    ui.saveConfig(storage, { ...cfg, enabled: false, finished });
    finishedAll = true;
    const stopped = finished.items.filter((t) => t.state === 'stopped');
    if (stopped.length) {
      notify('ЕМИАС: поиск остановлен', `${stopped[0].title}: ${stopped[0].note || 'цель остановлена'}`);
      if (!showBookedBadge()) setBadge(finishedBadge(finished));
      return;
    }
    notify('ЕМИАС: поиск завершён', 'Все цели выполнены, охотник остановился');
    if (!showBookedBadge()) setBadge(finishedBadge(finished));
  }

  // Значок после завершения: «✅ Готово» только если все цели выполнены.
  // Если хоть одну цель пришлось остановить, это не успех: значок красный,
  // по клику открывается итог с причиной.
  function finishedBadge(finished) {
    const stopped = ((finished && finished.items) || []).filter((t) => t.state === 'stopped');
    if (stopped.length) return { kind: 'stopped', text: '⛔ Поиск остановлен', detail: 'нажмите, чтобы узнать почему' };
    return { kind: 'idle', text: '✅ Готово', detail: 'все цели выполнены' };
  }

  function onFound(payload) {
    if (payload && payload.targetId) foundCount[payload.targetId] = (foundCount[payload.targetId] || 0) + 1;
    pushLog({ at: Date.now(), msg: `${titleFor(payload.targetId)}: ${payload.warning || 'проверил расписание'}` });
  }

  function onLog(payload) { pushLog(payload); }

  function onSessionLost(payload) {
    // Minor: текст payload.message раньше нигде не показывался — теперь он
    // идёт в пояснение к значку (и в панель объяснения, см. renderRecoveryPanel).
    setBadge({ kind: 'sessionLost', text: '🔴 Войдите в ЕМИАС заново', detail: (payload && payload.message) || '' });
    startRecoveryWatch();
  }

  function onStale(payload) {
    setBadge({ kind: 'stale', text: '🔴 Давно нет ответа от ЕМИАС', detail: 'с ' + hhmm(payload.since) });
    startRecoveryWatch();
  }

  function onStandby(payload) {
    runningFor = null;
    stopStatusRefresh();
    stopRecoveryWatch(); // M-2
    clearAllConfirmCards(); // I6
    setBadge({ kind: 'standby', text: '↔ Поиск идёт в другой вкладке', detail: '' });
    startStandbyRetry(); // I11
  }

  // C2 п.1: раннер сам останавливается и просит новый холостой прогон, если
  // цели изменились уже во время работающего цикла (например, обошли
  // openWizardGuarded). UI-обработчику остаётся только честно это показать —
  // сам поиск в этот момент уже не идёт.
  function onNeedDryRun(payload) {
    runningFor = null;
    stopStatusRefresh();
    clearAllConfirmCards();
    setBadge({ kind: 'needDryRun', text: '🔴 Нужен новый холостой прогон', detail: (payload && payload.message) || '' });
  }

  // I10: исключение в любом обработчике не должно вылетать из emit() внутри
  // tick() и останавливать поиск навсегда при зелёном значке.
  function safe(fn) {
    return (payload) => {
      try { fn(payload); } catch (e) { try { console.error('emias-slot-hunter: обработчик события упал', e); } catch (e2) { /* даже это необязательно */ } }
    };
  }

  function subscribeCore() {
    core.on('log', safe(onLog));
    core.on('found', safe(onFound));
    core.on('booked', safe(onBooked));
    core.on('targetUpdated', safe(onTargetUpdated));
    core.on('targetDone', safe(onTargetDone));
    core.on('needConfirm', safe(onNeedConfirm));
    core.on('slotFound', safe(onSlotFound));
    core.on('sessionLost', safe(onSessionLost));
    core.on('stale', safe(onStale));
    core.on('slept', safe(onSlept));
    core.on('standby', safe(onStandby));
    core.on('needDryRun', safe(onNeedDryRun));
  }

  /* ==================== обновление «время последней проверки» и восстановление ==================== */
  function startStatusRefresh() {
    stopStatusRefresh();
    statusRefreshId = setInterval(() => {
      if (yieldIfReconfigured()) return;
      if (badgeState.kind !== 'running' && badgeState.kind !== 'resuming') return;
      setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: runningDetail() });
      if (panelMode === 'status') renderStatusPanel();
    }, 5000);
  }

  function stopStatusRefresh() { if (statusRefreshId) clearInterval(statusRefreshId); statusRefreshId = null; }

  // C-1 п.3: работающая вкладка сверяет настройки со своими. Если поиск
  // выключили, поставили на паузу (открыли мастер) или подтвердили другие
  // цели в другой вкладке — останавливаемся. В настройки при этом ничего не
  // пишем: это решение другой вкладки. Дальше ведём себя как в standby —
  // раз в минуту смотрим, не пора ли продолжить по новым условиям.
  function yieldIfReconfigured() {
    if (!core.status().running) return false;
    const cfg = ui.loadConfig(storage);
    const same = cfg && cfg.enabled && !cfg.paused && runningFor && cfg.confirmedFor === runningFor;
    if (same) return false;
    core.stop();
    runningFor = null;
    stopStatusRefresh();
    stopRecoveryWatch();
    clearAllConfirmCards();
    if (!cfg || !cfg.enabled) {
      setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: 'поиск остановили в другой вкладке' });
      if (panelMode === 'status' || panelMode === 'recovery') hidePanel();
      return true;
    }
    setBadge({ kind: 'standby', text: '↔ Поиск перенастраивается в другой вкладке', detail: '' });
    if (panelMode === 'status' || panelMode === 'recovery') hidePanel();
    startStandbyRetry();
    return true;
  }

  // M-2: наблюдение за восстановлением после sessionLost/stale не должно
  // переживать остановку, standby и открытие мастера — иначе оно вернуло бы
  // зелёный значок, когда поиск уже не идёт.
  function stopRecoveryWatch() { if (recoveryWatchId) clearInterval(recoveryWatchId); recoveryWatchId = null; }

  // После sessionLost/stale ждём, пока раннер сам не сделает успешную
  // проверку (lastOkAt сдвинется вперёд) — тогда молча возвращаем зелёный
  // значок, без перезапуска поиска человеком.
  function startRecoveryWatch() {
    const since = core.status().lastOkAt;
    if (recoveryWatchId) clearInterval(recoveryWatchId);
    recoveryWatchId = setInterval(() => {
      const st = core.status();
      if (st.lastOkAt > since) {
        clearInterval(recoveryWatchId);
        recoveryWatchId = null;
        setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: runningDetail() });
        startStatusRefresh();
      }
    }, 5000);
  }

  // I11: standby — не конечное состояние. Если вкладку-лидера закрыли, эта
  // вкладка не должна навсегда остаться на «поиск идёт в другой вкладке» —
  // раз в минуту, пока в настройках enabled, пробуем start() заново; ядро
  // само уладит спор вкладок через channel.
  // C-1 п.1: стартуем не по целям из памяти вкладки, а по свежим настройкам
  // и только после нового холостого прогона, совпавшего с подтверждённым
  // (startFromSavedConfig). На паузе (в другой вкладке открыт мастер) или
  // при несовпадении отпечатка — молча ждём следующей минуты.
  // Task 12c: пока лидер жив, дорогой startFromSavedConfig() (реальные
  // запросы к ЕМИАС по всем целям, затем мгновенный проигрыш спора вкладок
  // и возврат в standby) звать незачем — значок на миг показывал «Ищу
  // слоты» при живой вкладке-лидере. Лидер раз в 20 с шлёт в channel
  // heartbeat (core.leaderSeenAt()); повторную попытку делаем, только если
  // от него давно ничего не слышно (порог намного больше периода
  // heartbeat — переживает пропуск одного-двух сигналов). Если недавно
  // слышали — молча ждём следующей минуты, ничего не запрашивая.
  const LEADER_SILENCE_MS = 90000;
  let standbyRetryBusy = false;
  function startStandbyRetry() {
    if (standbyRetryId) clearInterval(standbyRetryId);
    standbyRetryId = setInterval(async () => {
      if (badgeState.kind !== 'standby') { clearInterval(standbyRetryId); standbyRetryId = null; return; }
      if (standbyRetryBusy || wizard.open) return;
      const cfg = ui.loadConfig(storage);
      if (!cfg || !cfg.enabled) {
        // Поиск выключили в другой вкладке — ждать больше нечего. Это
        // дешёвая проверка настроек (localStorage), а не сеть — её незачем
        // придерживать гейтом лидера ниже.
        clearInterval(standbyRetryId);
        standbyRetryId = null;
        setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
        if (panelMode === 'standby') hidePanel();
        return;
      }
      if (cfg.paused) return;
      // Дорогой путь ниже (холостой прогон по сети) — только если от лидера
      // давно не было вестей; сама эта проверка и всё выше — не в сеть.
      if (Date.now() - core.leaderSeenAt() <= LEADER_SILENCE_MS) return;
      standbyRetryBusy = true;
      try {
        const r = await startFromSavedConfig();
        if (r.status !== 'started') return;
        if (standbyRetryId) clearInterval(standbyRetryId);
        standbyRetryId = null;
        setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: runningDetail() });
        startStatusRefresh();
        if (panelMode === 'standby') hidePanel();
      } catch (e) {
        /* нет связи или другая вкладка ещё жива — попробуем через минуту снова */
      } finally {
        standbyRetryBusy = false;
      }
    }, 60000);
  }

  /* ==================== запуск по сохранённым настройкам ==================== */
  // Единый путь для возобновления после перезагрузки, повтора в standby и
  // кнопки «Продолжить в этой вкладке» (C-1 п.1):
  //   перечитать настройки → setTargets(cfg.targets) → холостой прогон →
  //   сверить отпечаток с cfg.confirmedFor → только при совпадении
  //   confirmDryRun + start.
  // I-1: после прогона (он идёт по сети, это секунды) ещё раз проверяем, что
  // попытка не устарела (не нажали «Остановить», не открыли мастер) и что
  // настройки за это время не поменялись в другой вкладке.
  // Возвращает { status } — 'started' | 'mismatch' (с cfg и report) |
  // 'off' (поиск выключен/целей нет) | 'paused' | 'superseded'.
  // Ошибки связи пробрасывает наружу.
  function sameSavedConfig(a, b) {
    return !!(a && b) && a.enabled === b.enabled && !!a.paused === !!b.paused &&
      a.confirmedFor === b.confirmedFor && JSON.stringify(a.targets) === JSON.stringify(b.targets);
  }

  async function startFromSavedConfig() {
    const attempt = ++startAttempt;
    const cfg = ui.loadConfig(storage);
    if (!cfg || !cfg.enabled || !Array.isArray(cfg.targets) || !cfg.targets.length) return { status: 'off' };
    if (cfg.paused) return { status: 'paused', cfg };
    // Поиск сохранён для конкретного человека: переключаемся на него до
    // прогона. Если его в аккаунте нет, молча под своим полисом не ищем.
    try { await core.usePerson(cfg.personKey || null); }
    catch (e) { return { status: 'personMissing', cfg, message: (e && e.message) || '' }; }
    core.setTargets(cfg.targets);
    const report = await core.dryRun();
    if (attempt !== startAttempt) return { status: 'superseded' };
    const fresh = ui.loadConfig(storage);
    if (!sameSavedConfig(cfg, fresh)) {
      if (!fresh || !fresh.enabled) return { status: 'off' };
      if (fresh.paused) return { status: 'paused', cfg: fresh };
      return { status: 'superseded' };
    }
    if (report.targetsHash !== cfg.confirmedFor) return { status: 'mismatch', cfg, report };
    core.confirmDryRun(report.id);
    await core.start();
    runningFor = cfg.confirmedFor;
    return { status: 'started', cfg };
  }

  // Условия за пределами мастера изменились (например, структура записей
  // на сайте) — не запускаем молча, показываем новый холостой прогон на
  // шаге 3, чтобы человек подтвердил его ещё раз.
  // C1: цели уже переданы в ядро и отчёт уже снят (report — по cfg.targets) —
  // рисуем renderStep3(report) напрямую, не трогая wizard.selected и не
  // вызывая openWizard(3)/loadStep3(), которые пересобрали бы цели из пустого
  // wizard.selected и стёрли бы их в core.setTargets([]).
  // I-2: значок при этом не должен оставаться зелёным — поиск не идёт.
  function showReconfirm(cfg, report) {
    setBadge({ kind: 'needDryRun', text: '🔴 Подтвердите условия заново', detail: 'поиск на паузе' });
    wizard.builtTargets = cfg.targets;
    wizard.report = report;
    wizard.checked = false;
    panelMode = 'wizard';
    wizard.open = true;
    wizard.step = 3;
    showPanel();
    renderStep3(report);
  }

  /* ==================== возобновление после перезагрузки страницы ==================== */
  async function resumeIfEnabled() {
    setBadge({ kind: 'init', text: '…', detail: '' });
    try {
      await core.init();
    } catch (e) {
      setBadge(initErrorBadge(e));
      return;
    }

    const cfg = ui.loadConfig(storage);
    if (!cfg || !cfg.enabled || !Array.isArray(cfg.targets) || !cfg.targets.length) {
      // Поиск остановился сам и не всё получилось: после перезагрузки
      // продолжаем показывать это, пока человек не настроит охотника заново.
      const stoppedBefore = cfg && cfg.finished && (cfg.finished.items || []).some((t) => t.state === 'stopped');
      setBadge(stoppedBefore ? finishedBadge(cfg.finished) : { kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
      return;
    }
    if (cfg.paused) {
      // Мастер открывали (здесь или в другой вкладке) и новые условия ещё
      // не подтвердили — по старым целям молча не стартуем.
      setBadge({ kind: 'paused', text: '⏸ Поиск приостановлен', detail: 'нажмите, чтобы настроить заново' });
      return;
    }

    setBadge({ kind: 'resuming', text: '👀 Возобновляю поиск…', detail: '' });
    let r;
    try {
      r = await startFromSavedConfig();
    } catch (e) {
      setBadge({ kind: 'resumeError', text: '🔴 Не вышло проверить, нажмите ещё раз', detail: e && e.message });
      return;
    }

    if (r.status === 'started') {
      if (!showBookedBadge()) setBadge({ kind: 'running', text: '👀 Ищу слоты', detail: runningDetail() });
      startStatusRefresh();
    } else if (r.status === 'mismatch') {
      showReconfirm(r.cfg, r.report);
    } else if (r.status === 'personMissing') {
      setBadge({ kind: 'needDryRun', text: '🔴 Выберите, для кого искать', detail: r.message });
    } else if (r.status === 'off') {
      // I-1: пока шёл прогон, поиск выключили (здесь или в другой вкладке).
      if (badgeState.kind === 'resuming') setBadge({ kind: 'idle', text: '🎯 Настроить охотника', detail: '' });
    } else if (r.status === 'paused') {
      if (badgeState.kind === 'resuming') setBadge({ kind: 'paused', text: '⏸ Поиск приостановлен', detail: 'нажмите, чтобы настроить заново' });
    } else if (r.status === 'superseded' && badgeState.kind === 'resuming') {
      // Настройки поменялись в другой вкладке во время прогона — пробуем
      // заново уже по новым.
      resumeIfEnabled();
    }
    // superseded из-за «Остановить»/мастера в этой вкладке: значок уже
    // выставлен ими, ничего не трогаем.
  }

  /* ==================== запуск ==================== */
  async function boot() {
    mountBadge();
    const timer = createWorkerTimer();
    let channel = null;
    try { channel = new BroadcastChannel('emias-slot-hunter'); } catch (e) { channel = null; }
    core = create({ storage, fetch: window.fetch.bind(window), now: () => Date.now(), timer, channel });
    subscribeCore();
    watchVisibilityForWakeLock();
    await resumeIfEnabled();
  }

  boot();
})();
