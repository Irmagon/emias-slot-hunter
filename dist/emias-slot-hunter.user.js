// ==UserScript==
// @name         ЕМИАС: охотник за слотами
// @namespace    https://github.com/polinalamponi/emias-slot-hunter
// @version      0.1.10
// @description  Следит за расписанием ЕМИАС и ловит освободившиеся слоты: записывает по направлению и переносит записи на более раннее время
// @author       polinalamponi
// @homepageURL  https://github.com/polinalamponi/emias-slot-hunter
// @supportURL   https://github.com/polinalamponi/emias-slot-hunter/issues
// @updateURL    https://raw.githubusercontent.com/polinalamponi/emias-slot-hunter/release/dist/emias-slot-hunter.user.js
// @downloadURL  https://raw.githubusercontent.com/polinalamponi/emias-slot-hunter/release/dist/emias-slot-hunter.user.js
// @match        https://emias.info/*
// @run-at       document-idle
// @grant        none
// @inject-into  page
// @noframes
// ==/UserScript==

(function () {
'use strict';
/* ---- core/util.js ---- */
// core/util.js
(function (root) {
  'use strict';

  const VERSION = '0.1.10';
  const TZ = 'Europe/Moscow';

  function createUtil() {
    const fmt = (d, opts) => d.toLocaleString('sv-SE', { timeZone: TZ, ...opts });
    const mskDate = (d = new Date()) => fmt(d, { year: 'numeric', month: '2-digit', day: '2-digit' }).slice(0, 10);
    const mskTime = (d = new Date()) => fmt(d, { hour: '2-digit', minute: '2-digit', hour12: false });
    const mskDateTime = (d = new Date()) => fmt(d, { hour12: false });
    const hasZone = (iso) => /[+-]\d\d:?\d\d$|Z$/.test(String(iso).slice(10));
    const toMs = (iso) => new Date(hasZone(iso) ? iso : iso + '+03:00').getTime();
    const slotHHMM = (iso) => mskTime(new Date(toMs(iso)));
    const distTo = (range, startMs, endMs) =>
      Math.max(0, toMs(range.start) - endMs, startMs - toMs(range.end));
    const campus = (addr) => String(addr || '').replace(/,\s*к\.\s*\d+.*$/i, '').trim().toLowerCase();
    const jitter = (ms, rnd = Math.random) => Math.round(ms * (0.8 + rnd() * 0.4));

    return { VERSION, mskDate, mskTime, mskDateTime, toMs, slotHHMM, distTo, campus, jitter };
  }

  const api = { VERSION, createUtil };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/errors.js ---- */
// core/errors.js
(function (root) {
  'use strict';

  function createErrors() {
    const mask = (text) => String(text == null ? '' : text)
      // Проход 1: маскирование по имени поля JSON
      .replace(/"(omsNumber|birthDate|birthdate|patientId|snils|fio|firstName|lastName|middleName|patronymic)"\s*:\s*"[^"]*"/g, (m) => {
        const key = m.match(/"([^"]+)"/)[1];
        return '"' + key + '":"<скрыто>"';
      })
      // Проход 2: полис (16 и более цифр подряд)
      .replace(/\d{16,}/g, '<полис>')
      // Проход 3: дата ISO (YYYY-MM-DD)
      .replace(/\b(19|20)\d\d-\d\d-\d\d(?=["' ]|$)/g, (m) => (Number(m.slice(0, 4)) < 2020 ? '<дата рождения>' : m))
      // Проход 4: дата DD.MM.YYYY
      .replace(/\b(\d{1,2})\.(\d{1,2})\.((19|20)\d\d)\b/g, (m) => {
        const year = Number(m.split('.')[2]);
        return (year >= 1900 && year <= 2019) ? '<дата рождения>' : m;
      })
      // Проход 5: ФИО (полное имя с отчеством)
      .replace(/\b[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+(вич|вна|ична)\b/g, '<ФИО>');

    const KNOWN = {
      SA_SAME_BM_IS_NOT_AVAILABLE: { message: 'Вы уже записаны на это исследование, буду искать время раньше и перенесу.', action: 'switchToShift' },
      SA_REFERRAL_EXPIRED: { message: 'Направление истекло, цель отключена.', action: 'stopTarget' },
      SA_APPOINTMENT_NOT_FOUND: { message: 'Запись не найдена: возможно, её отменили или перенесли в другом месте.', action: 'stopTarget' },
      // Живой ответ ЕМИАС и на перенос уже начавшейся записи, и на приём
      // без направления (ЦЖЗ), который сайт этим путём переносить не даёт.
      SA_APPOINTMENT_CANNOT_BE_CANCELED: { message: 'ЕМИАС не даёт перенести эту запись: приём начался, запись отменена или перенос запрещён. Цель остановлена.', action: 'stopTarget' },
    };

    // Дата из описания ошибки ЕМИАС («… будет доступна с 2026-12-21»).
    function dateFromText(text) {
      const m = String(text || '').match(/(20\d\d)-(\d\d)-(\d\d)/);
      return m ? `${Number(m[3])}.${m[2]}.${m[1]}` : null;
    }

    function explain({ status, code, text }) {
      if (code && KNOWN[code]) return KNOWN[code];
      // Направление начнёт действовать позже: ждём, а не пугаем человека
      // «непонятным ответом». Охотник сам больше не просит у ЕМИАС будущих дат
      // (см. period в targets.js), так что это про настоящее будущее направление.
      if (code === 'SA_REFERRAL_FOR_FUTURE') {
        const when = dateFromText(text);
        return { message: `ЕМИАС пока не открывает запись по этому направлению${when ? ', она будет доступна с ' + when : ''}. Подожду и проверю снова.`, action: 'wait' };
      }
      // I4: в реальном пути 401 сюда не доходит — core/api.js сам перехватывает
      // 401 до вызова explain() (один раз продлевает сессию и повторяет запрос,
      // а при повторном 401 сразу бросает SessionError с тем же по смыслу
      // текстом, см. api.js), поэтому явное действие пользователю показывает
      // именно то исключение. Ветка ниже остаётся ради других вызывающих кодов
      // explain() напрямую (см. test/errors.test.js) и на случай, если этот
      // порядок обработки 401 в api.js когда-нибудь изменится — тест ниже
      // прямо помечен как проверка explain() в изоляции, а не сквозного пути.
      if (status === 401) return { message: 'Вход в ЕМИАС закончился. Войдите заново, и поиск продолжится сам.', action: 'relogin' };
      if (status === 429) return { message: 'ЕМИАС просит не частить, пауза 30 секунд.', action: 'wait' };
      if (status >= 500) return { message: 'ЕМИАС временно отвечает ошибкой, пауза 30 секунд.', action: 'wait' };
      return { message: 'Непонятный ответ ЕМИАС: ' + mask(text).slice(0, 300), action: 'retry' };
    }

    return { mask, explain };
  }

  const api = { createErrors };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/filters.js ---- */
// core/filters.js
(function (root) {
  'use strict';

  // Разбираем строку фильтра адреса на обязательные и запрещённые ключи
  // (пожелание из issue #1 — поликлиники Новой Москвы разбросаны на десятки
  // километров, одного ключа мало).
  //
  // Новый ключ начинается только там, где это сказано явно: после «;» или с
  // «+»/«-» после пробела. Обычный пробел ключи НЕ разделяет. Это важно:
  // «в этом же здании» кладёт сюда адрес целиком («улица Тестовая, д. 2»), и
  // старые сохранённые фильтры тоже бывают из нескольких слов. Если бы пробел
  // делил строку на ключи «ИЛИ», под «улица … д. 2» подошёл бы почти любой
  // адрес Москвы, и охотник записал бы в чужое здание.
  //
  // Ключ с «+» или без префикса — адрес должен содержать хотя бы ОДИН такой
  // ключ (ИЛИ); «-ключ» — адрес НЕ должен содержать ни одного такого.
  // Примеры: «+знамя труда +остафьево -шишкин», «фабрики; знамя».
  // Кавычки можно ставить вокруг фразы (+"ленина, д. 5"), внутри кавычек
  // «;», «+» и «-» не делят строку. Дефис внутри слова («Ново-Переделкино»)
  // и « - » с пробелами вокруг ключ не начинают.
  function splitAddressKeys(s) {
    const keys = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '"') { quoted = !quoted; cur += c; continue; }
      const startsKey = !quoted && (c === ';'
        || (/\s/.test(c) && /[+-]/.test(s[i + 1] || '') && /\S/.test(s[i + 2] || '') && /[^+-]/.test(s[i + 2] || '')));
      if (startsKey) { keys.push(cur); cur = ''; continue; }
      cur += c;
    }
    keys.push(cur);
    return keys;
  }

  function parseAddressFilter(s) {
    const out = { any: [], none: [] };
    for (const raw of splitAddressKeys(String(s || ''))) {
      let body = raw.trim();
      let neg = false;
      if (body.startsWith('-')) { neg = true; body = body.slice(1).trim(); }
      else if (body.startsWith('+')) body = body.slice(1).trim();
      if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) body = body.slice(1, -1);
      body = body.replace(/\s+/g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
      // Ключ без единой буквы или цифры («---», «+», «;») — не ключ, а мусор.
      if (!body || !/\p{L}|\p{N}/u.test(body)) continue;
      if (neg) out.none.push(body); else out.any.push(body);
    }
    return out;
  }

  // Подходит ли адрес под строку фильтра (см. parseAddressFilter). Пустой
  // фильтр (или строка без единого осмысленного токена) пропускает всё —
  // как и прежний includes() с пустой строкой.
  function addressMatches(address, s) {
    const f = parseAddressFilter(s);
    if (!f.any.length && !f.none.length) return true;
    // Пробелы приводим к одному обычному так же, как в ключах фильтра: иначе
    // двойной или неразрывный пробел в адресе от ЕМИАС отсёк бы нужное здание.
    const a = String(address || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
    if (f.none.some((kw) => a.includes(kw))) return false;
    if (!f.any.length) return true;
    return f.any.some((kw) => a.includes(kw));
  }

  // Адреса, отмеченные в мастере галочками из списка ЕМИАС (t.addressIn).
  // Сравниваем целиком, а не подстрокой: под «ул. Ленина, д. 1» не должен
  // подойти «ул. Ленина, д. 15». Регистр, «ё» и лишние пробелы не важны.
  const normAddress = (a) => String(a || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
  function addressInList(address, list) {
    if (!Array.isArray(list)) return true;
    const a = normAddress(address);
    return !!a && list.some((x) => normAddress(x) === a);
  }
  // Есть ли у цели фильтр адреса и подходит ли под него адрес.
  const hasAddressFilter = (t) => !!(t && (t.addressContains || Array.isArray(t.addressIn)));
  function targetAddressOk(t, address) {
    if (!t) return true;
    if (t.addressContains && !addressMatches(address, t.addressContains)) return false;
    return addressInList(address, t.addressIn);
  }

  function createFilters(util) {
    const { toMs, slotHHMM, distTo, campus } = util;

    function slotComparator(t) {
      if (t.near) {
        // Сортируем по близости к желаемому интервалу near (0 = пересекается с ним).
        return (a, b) => distTo(t.near, toMs(a.startTime), toMs(a.endTime)) - distTo(t.near, toMs(b.startTime), toMs(b.endTime));
      }
      if (t.anyTime && t.current) {
        // При anyTime ближайшие к текущей записи по модулю — первыми.
        const cur = toMs(t.current);
        return (a, b) => Math.abs(toMs(a.startTime) - cur) - Math.abs(toMs(b.startTime) - cur);
      }
      // prefer поднимает наверх слоты, попадающие в предпочтительное окно
      // (день не позже prefer.until и, если задано, время раньше prefer.timeTo).
      // Внутри каждой группы — по возрастанию времени.
      const preferred = (slot) => (t.prefer
        && slot.startTime.slice(0, 10) <= t.prefer.until
        && (!t.prefer.timeTo || slotHHMM(slot.startTime) < t.prefer.timeTo) ? 0 : 1);
      return (a, b) => preferred(a) - preferred(b) || toMs(a.startTime) - toMs(b.startTime);
    }

    // Можно ли занять слот, не нарушив другие записи того же дня. Запас между
    // записями зависит от того, где они: в одном здании — 15 минут (приём
    // часто задерживается), в одном комплексе, но в разных корпусах — 30
    // минут (дойти между корпусами), по разным адресам — travelMs (час на
    // дорогу). Пересекаться записи не могут нигде.
    const SAME_BUILDING_GAP_MS = 15 * 60000;
    const SAME_CAMPUS_GAP_MS = 30 * 60000;
    const building = (addr) => String(addr || '').trim().toLowerCase().replace(/\s+/g, ' ');
    function travelGap(a, b, travelMs) {
      if (building(a) && building(a) === building(b)) return SAME_BUILDING_GAP_MS;
      if (campus(a) && campus(a) === campus(b)) return SAME_CAMPUS_GAP_MS;
      return travelMs;
    }

    function travelOk({ selfId, address, slot, appointments, travelMs }) {
      const s = toMs(slot.startTime);
      const e = toMs(slot.endTime);
      const day = slot.startTime.slice(0, 10);
      for (const a of appointments || []) {
        if (selfId != null && a.id === selfId) continue;
        if (a.startTime.slice(0, 10) !== day) continue;
        const gap = travelGap(a.lpuAddress, address, travelMs);
        if (s < toMs(a.endTime) + gap && e > toMs(a.startTime) - gap) return false;
      }
      return true;
    }

    // anyTime («перенести в выбранные даты, даже позже текущей записи»)
    // нужен, только пока текущая запись вне выбранных дней, времени и адреса.
    // Как только запись туда попала (охотник перенёс её или она там и была),
    // искать дальше имеет смысл только раньше неё. Иначе при «после записи
    // искать ещё раньше» охотник гонял запись по кругу внутри дня: 9:36 →
    // 8:00 (ближе к текущей) → 9:36 (теперь ближе она) → …
    // Дни недели, в которые человеку удобно (t.weekdays: 0 — понедельник,
    // 6 — воскресенье). Пусто или нет поля — подходит любой день.
    const hasWeekdays = (t) => Array.isArray(t.weekdays) && t.weekdays.length > 0 && t.weekdays.length < 7;
    function weekdayOf(day) {
      const [y, m, d] = String(day).slice(0, 10).split('-').map(Number);
      return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
    }
    const weekdayOk = (t, day) => !hasWeekdays(t) || t.weekdays.map(Number).includes(weekdayOf(day));

    // Время, в которое удобно в этот день. У каждого дня недели может быть
    // своё (t.dayTimes: { '0': { from, to }, ... }), иначе общее timeFrom/timeTo.
    // «С 18:00 до 09:00» (с позже до) — до и после работы: подходит время
    // после «с» ИЛИ до «до». Возвращает причину отказа или null.
    function timeWindow(t, day) {
      const own = t.dayTimes && t.dayTimes[String(weekdayOf(day))];
      if (own) return { from: own.from || null, to: own.to || null };
      return { from: t.timeFrom || null, to: t.timeTo || null };
    }
    function timeRejectReason(t, day, hhmm) {
      const { from, to } = timeWindow(t, day);
      if (from && to && from > to) return hhmm < from && hhmm > to ? 'не в выбранное время' : null;
      if (from && hhmm < from) return 'раньше выбранного времени';
      if (to && hhmm > to) return 'позже выбранного времени';
      return null;
    }

    function currentInWindow(t, appointments) {
      if (!t.current) return false;
      const day = String(t.current).slice(0, 10);
      if (t.onlyDay && day !== t.onlyDay) return false;
      if (t.dateFrom && day < t.dateFrom) return false;
      if (t.dateTo && day > t.dateTo) return false;
      if (!weekdayOk(t, day)) return false;
      if (timeRejectReason(t, day, slotHHMM(t.current))) return false;
      if (hasAddressFilter(t)) {
        const selfId = t.selfId != null ? t.selfId : (t.source && t.source.appointmentId);
        const self = (appointments || []).find((a) => String(a.id) === String(selfId));
        if (!self || !targetAddressOk(t, self.lpuAddress)) return false;
      }
      return true;
    }

    // Цель с учётом текущей записи: anyTime снимается, если запись уже в
    // выбранном окне (см. currentInWindow). И отбор, и порядок кандидатов
    // считаются по ней.
    // Только при «после записи искать ещё раньше» (keepImproving): без него
    // цель после первого переноса выполнена и кругов не бывает, а запрос
    // «в этот день в любое время» человек мог сделать сознательно. И не для
    // onlyIfConflict: там запись нужно увести из конфликта и внутри окна.
    function effectiveTarget(t, appointments) {
      if (!t.anyTime || !t.current || t.near || !t.keepImproving || t.onlyIfConflict) return t;
      // Окно задают дни (мастер ставит anyTime только с днём или датами).
      if (!t.onlyDay && !t.dateFrom && !t.dateTo && !hasWeekdays(t)) return t;
      return currentInWindow(t, appointments) ? { ...t, anyTime: false } : t;
    }

    function pickSlots({ slots, target, now, appointments, addressOf }) {
      const t = effectiveTarget(target, appointments);
      const cur = t.current ? toMs(t.current) : null;
      const ok = [];
      const rejected = [];
      const reject = (slot, reason) => rejected.push({ slot, reason });

      // onlyIfConflict: не трогаем запись, если она ни с чем не пересекается —
      // тогда искать замену незачем, возвращаем пустой результат с пометкой skipped.
      if (t.onlyIfConflict && cur != null) {
        const self = (appointments || []).find((a) => a.id === t.selfId);
        const hasConflict = self ? !travelOk({
          selfId: t.selfId, address: self.lpuAddress,
          slot: { startTime: self.startTime, endTime: self.endTime },
          appointments, travelMs: t.travelMs,
        }) : false;
        if (!hasConflict) return { ok: [], rejected: [], skipped: 'конфликта нет' };
      }

      // Для режима near расстояние текущей записи до желаемого интервала — точка
      // отсчёта: слот принимаем только если он ближе к near, чем сама текущая запись.
      let curDist = null;
      if (t.near && cur != null) {
        const self = (appointments || []).find((a) => a.id === t.selfId);
        curDist = self ? distTo(t.near, toMs(self.startTime), toMs(self.endTime)) : distTo(t.near, cur, cur);
      }

      for (const slot of slots) {
        const s = toMs(slot.startTime);
        const day = slot.startTime.slice(0, 10);
        if (s - now < t.minLeadMs) { reject(slot, `слишком скоро (меньше ${Math.round(t.minLeadMs / 3600000)} ч)`); continue; }
        if (t.onlyDay && day !== t.onlyDay) { reject(slot, 'другой день'); continue; }
        if (t.dateFrom && day < t.dateFrom) { reject(slot, 'раньше выбранной даты'); continue; }
        if (t.dateTo && day > t.dateTo) { reject(slot, 'позже выбранной даты'); continue; }
        if (!weekdayOk(t, day)) { reject(slot, 'не тот день недели'); continue; }
        const timeWhy = timeRejectReason(t, day, slotHHMM(slot.startTime));
        if (timeWhy) { reject(slot, timeWhy); continue; }
        if (cur != null && s === cur) { reject(slot, 'это и есть текущая запись'); continue; }
        if (t.near) {
          if (curDist != null && distTo(t.near, s, toMs(slot.endTime)) >= curDist) { reject(slot, 'не ближе к нужной записи'); continue; }
        } else if (cur != null && !t.anyTime && s >= cur) { reject(slot, 'позже текущей записи'); continue; }
        if (t.respectTravel && !travelOk({ selfId: t.selfId, address: addressOf(slot), slot, appointments, travelMs: t.travelMs })) {
          reject(slot, 'не успеть доехать между записями'); continue;
        }
        ok.push(slot);
      }

      ok.sort(slotComparator(t));

      return { ok, rejected };
    }

    // parseAddressFilter/addressMatches отдаем и здесь: коллеги берут соседей
    // через фабрики (createTargets({ filters })), и targets.search() зовёт
    // именно filters.addressMatches.
    return { pickSlots, travelOk, slotComparator, addressMatches, addressInList, targetAddressOk, hasAddressFilter, effectiveTarget };
  }

  const api = { createFilters, parseAddressFilter, addressMatches, addressInList, targetAddressOk, hasAddressFilter };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/session.js ---- */
// core/session.js
(function (root) {
  'use strict';

  const SITE_KEY = 'persist:sessionAuth';
  const MY_KEY = 'emiasSlotHunter:auth';

  function createSession({ storage, fetch, now }) {
    let auth = null;            // { access, refresh, at }
    let identity = { oms: null, birth: null };
    let ttlMs = 3600000;
    let refreshedAt = 0;
    let refreshing = null;

    function readSite() {
      try {
        const raw = storage.getItem(SITE_KEY);
        if (!raw) return null;
        const s = JSON.parse(raw);
        let at = 0;
        try { at = new Date(JSON.parse(s.ctime)).getTime() || 0; } catch (e) { at = 0; }
        return { access: JSON.parse(s.accessToken), refresh: JSON.parse(s.refreshToken), at };
      } catch (e) { return null; }
    }
    function readMine() {
      try {
        const a = JSON.parse(storage.getItem(MY_KEY));
        return a && a.access && a.refresh ? a : null;
      } catch (e) { return null; }
    }
    function read() {
      const site = readSite();
      const mine = readMine();
      const best = mine && (!site || (mine.at || 0) > site.at) ? mine : site;
      if (!best) throw new Error('нет входа в ЕМИАС: войдите на сайте и попробуйте снова');
      auth = auth && auth.at > (best.at || 0) ? auth : best;
      return auth;
    }

    async function tryRefresh(refreshToken) {
      const r = await fetch('/web-api/refreshTokens/', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-App': 'portal' },
        body: JSON.stringify({ refreshToken }),
      });
      const j = r.ok ? await r.json().catch(() => null) : null;
      if (!r.ok || !j || !j.access_token) return false;
      auth = { access: j.access_token, refresh: j.refresh_token || refreshToken, at: now() };
      ttlMs = (j.expires_in || 3600) * 1000;
      refreshedAt = now();
      try { storage.setItem(MY_KEY, JSON.stringify(auth)); } catch (e) { /* приватный режим */ }
      return true;
    }

    function refresh() {
      if (refreshing) return refreshing;
      refreshing = (async () => {
        const seen = new Set();
        const candidates = [auth, readMine(), readSite()].filter(Boolean);
        for (const c of candidates) {
          if (!c.refresh || seen.has(c.refresh)) continue;
          seen.add(c.refresh);
          if (await tryRefresh(c.refresh)) return true;
        }
        return false;
      })().finally(() => { refreshing = null; });
      return refreshing;
    }

    return {
      read, refresh,
      token: () => (auth || read()).access,
      setAuth: (a) => { auth = a; },
      identity: () => identity,
      setIdentity: (v) => { identity = { ...identity, ...v }; },
      get ttlMs() { return ttlMs; },
      get refreshedAt() { return refreshedAt; },
      needsRefresh: (fraction) => {
        const age = Math.max(refreshedAt, (auth && auth.at) || 0);
        return !age || now() - age > ttlMs * fraction;
      },
    };
  }

  const api = { createSession };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/api.js ---- */
// core/api.js
(function (root) {
  'use strict';

  class SessionError extends Error {
    constructor(message) {
      super(message);
      this.name = 'SessionError';
    }
  }

  const NET_STEPS = [30000, 60000, 120000, 300000];

  function createApi({ session, errors, fetch, now }) {
    let backoffUntil = 0;
    let netStep = -1;

    // Общая часть post() и get(): заголовки, сетевой бэкофф, продление сессии
    // по 401, разбор ответа. body === undefined → запрос без тела (GET), с
    // телом → Content-Type и JSON.stringify (POST).
    async function request(method, path, body, retried, canContinue) {
      if (canContinue && !canContinue()) {
        return { ok: false, cancelled: true, status: 0, json: null, explained: null };
      }
      let r;
      try {
        const headers = { Accept: 'application/json', 'EI-Token': session.token(), 'X-App': 'portal' };
        const opts = { method, headers };
        if (body !== undefined) {
          headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(body);
        }
        r = await fetch('/api-eip/' + path, opts);
      } catch (e) {
        // Увеличиваем паузу при сетевой ошибке: 30s → 60s → 120s → 300s
        netStep = Math.min(netStep + 1, NET_STEPS.length - 1);
        backoffUntil = now() + NET_STEPS[netStep];
        return { ok: false, status: 0, json: null, explained: { message: 'Нет связи с ЕМИАС, попробую позже.', action: 'wait' } };
      }
      // Сброс счётчика сетевых ошибок при успешном соединении
      netStep = -1;

      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { json = null; }

      // 401: пытаемся один раз продлить сессию и повторить запрос
      if (r.status === 401 && !retried) {
        if (canContinue && !canContinue()) {
          return { ok: false, cancelled: true, status: r.status, json, explained: null };
        }
        if (await session.refresh()) return request(method, path, body, true, canContinue);
      }
      // Повторный 401 — сессия не продлевается. Текст этого сообщения попадает
      // пользователю на глаза как есть (userscript/ui-dom.js onSessionLost
      // показывает payload.message из core/runner.js 'сессия потеряна'/e.message
      // в пояснении к значку), поэтому пишем его по-человечески, а не
      // техническим языком — и той же формулировкой, что уже даёт errors.js
      // для 401 (см. explain()), чтобы текст не расходился в зависимости от
      // того, через какой путь сессия оказалась потеряна.
      if (r.status === 401) throw new SessionError('Вход в ЕМИАС закончился. Войдите заново, и поиск продолжится сам.');
      // 429 и 5xx ошибки требуют паузу
      if (r.status === 429 || r.status >= 500) backoffUntil = now() + 30000;

      // Если 2xx статус но JSON не разобрался и текст не пустой (например, HTML-заглушка) — это ошибка
      // Пустой текст с 2xx считается успехом (json: null)
      if (r.ok && json === null && text.trim() !== '') {
        return {
          ok: false, status: r.status, json: null,
          explained: errors.explain({ status: r.status, code: undefined, text }),
        };
      }

      const err = json && (json.error || (json.errorCode ? { code: json.errorCode } : null));
      const ok = r.ok && !err;
      return {
        ok, status: r.status, json,
        explained: ok ? null : errors.explain({ status: r.status, code: err && err.code, text }),
      };
    }

    function post(path, body, retried, canContinue) {
      const id = session.identity();
      return request('POST', path, { omsNumber: id.oms, birthDate: id.birth, ...body }, retried, canContinue);
    }

    // GET без тела и без omsNumber/birthDate — используется до того, как
    // личность вообще определена (core/index.js: фолбэк даты рождения на
    // /v2/policy/list), поэтому в отличие от post() ничего не берёт из
    // session.identity().
    function get(path, retried) {
      return request('GET', path, undefined, retried);
    }

    // GET с полисом и датой рождения в адресе запроса: так сайт ЕМИАС
    // спрашивает цели визита для записи к врачу без направления
    // (v7/inquiryPurpose/getInquiryPurpose). Запрос, как и все остальные,
    // уходит только на сам emias.info.
    function getForPatient(path, params) {
      const id = session.identity();
      const query = new URLSearchParams({ ...params, omsNumber: id.oms, birthDate: id.birth });
      return request('GET', path + '?' + query.toString(), undefined, false);
    }

    return { post, get, getForPatient, backoffUntil: () => backoffUntil, SessionError };
  }

  const api = { createApi, SessionError };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/discover.js ---- */
(function (root) {
  'use strict';

  // today() — сегодняшняя дата 'YYYY-MM-DD' по Москве; без неё срок
  // направлений не проверяется.
  function createDiscover({ api, today }) {
    // Направление со сроком раньше сегодняшнего дня уже не даёт записаться.
    const expired = (dateTo) => !!(today && dateTo && String(dateTo).slice(0, 10) < today());

    async function list() {
      const [refRes, apptRes] = await Promise.all([
        api.post('v4/saOrchestrator/getAssignmentsReferralsInfo', {}),
        api.post('v10/saOrchestrator/getAppointmentReceptionsByPatient', {}),
      ]);

      // IMPORTANT 3: проверяем, что оба запроса успешны
      if (!refRes.ok || !apptRes.ok) {
        const msg = (refRes.ok ? apptRes : refRes).explained?.message || 'Не удалось получить данные из ЕМИАС, попробуйте ещё раз';
        throw new Error(msg);
      }

      const ar = (refRes.json && refRes.json.payload && refRes.json.payload.arInfo) || {};
      const appts = (apptRes.json && apptRes.json.payload && apptRes.json.payload.appointment) || [];
      const out = [];

      // Обрабатываем существующие записи как цели переноса
      for (const a of appts) {
        // IMPORTANT 2: проверяем наличие startTime перед конкатенацией
        const current = a.startTime ? (a.startTime + '+03:00') : null;
        const common = { current, address: a.lpuAddress || null, deadline: null, supported: !!a.enableShift,
          unsupportedReason: a.enableShift ? null : 'ЕМИАС не разрешает переносить эту запись' };
        // Вид записи определяем по содержимому, а не по a.type: на живом сайте
        // приём врача без направления пришёл с type не 'DOCTOR' и молча выпадал.
        if (a.toBM) {
          out.push({ id: 'appt:' + a.id, scenario: 'shiftLab', title: a.toBM.name, ...common,
            source: { appointmentId: a.id, moId: a.lpuId, samplingTypeId: a.toBM.id } });
        } else if (a.toLdp) {
          out.push({ id: 'appt:' + a.id, scenario: 'shiftLdp', title: a.toLdp.ldpTypeName, ...common,
            source: { appointmentId: a.id, ldpTypeId: Number(a.toLdp.ldpTypeId), referralId: a.referral && a.referral.referralId, lpuId: a.lpuId } });
        } else if (a.toDoctor) {
          out.push({ id: 'appt:' + a.id, scenario: 'shiftDoctor', title: a.toDoctor.specialityName, ...common,
            source: { appointmentId: a.id, specialityName: a.toDoctor.specialityName, referralId: a.referral && a.referral.referralId, lpuId: a.lpuId } });
        } else {
          // Непонятную запись не прячем: человек должен видеть, что скрипт её
          // заметил, но пока не умеет с ней работать.
          out.push({ id: 'appt:' + a.id, scenario: 'unknownAppointment', title: 'Запись', ...common,
            supported: false, unsupportedReason: 'Такую запись охотник пока не переносит',
            source: { appointmentId: a.id } });
        }
      }

      // Если есть свободные направления на кровь, предлагаем их как цели записи
      // CRITICAL 1: дедупликация теперь по паре (moId + samplingTypeId), не по названию
      const bookedLab = new Set(out.filter((o) => o.scenario === 'shiftLab').map((o) => `${o.source.moId}:${o.source.samplingTypeId}`));
      // У новых записей (направления и назначения без записи) здания ещё нет:
      // есть только название медорганизации. Кладём его в place, а не в
      // address — иначе «в этом же здании» превращалось в фильтр «адрес
      // содержит „ГП № …“», под который не подходит ни один адрес, и охотник
      // ждал вечно. address — только настоящий адрес здания (у записей).
      // Живой ЕМИАС отдаёт { items, count }, старые фикстуры — массив.
      const assignments = Array.isArray(ar.assignments) ? ar.assignments : (ar.assignments && ar.assignments.items) || [];
      for (const as of assignments) {
        if (!as.active || !as.appointmentAvailable) continue;
        if (expired(as.period && as.period.dateTo)) continue;
        const title = (as.toBM && as.toBM.name) || 'Лабораторное исследование';
        const labKey = `${as.moId}:${as.toBM && as.toBM.id}`;
        if (bookedLab.has(labKey)) continue;
        out.push({ id: `lab:${as.moId}:${as.toBM && as.toBM.id}`, scenario: 'bookLab', title,
          current: null, address: null, place: as.moName || null, deadline: as.period && as.period.dateTo,
          supported: true, unsupportedReason: null,
          source: { moId: as.moId, samplingTypeId: as.toBM && as.toBM.id } });
      }

      // Направления без активной записи: к врачу (toDoctor) — цель bookDoctor,
      // на исследование (toLdp) — bookLdp. Запросы bookLdp взяты по аналогии с
      // bookDoctor и на живом сайте ещё не сняты.
      for (const ref of (ar.referrals && ar.referrals.items) || []) {
        if (ref.countActiveAppointment > 0) continue;
        if (expired(ref.endTime)) continue;
        if (ref.toDoctor) {
          const title = ref.toDoctor.specialityName + (ref.toDoctor.doctorFio ? ', ' + ref.toDoctor.doctorFio : '');
          out.push({ id: 'ref:' + ref.id, scenario: 'bookDoctor', title, current: null,
            address: null, place: ref.lpuName || null, deadline: ref.endTime, supported: true, unsupportedReason: null,
            source: {
              referralId: ref.id, lpuId: ref.lpuId, specialityId: ref.toDoctor.specialityId,
              needPurpose: !!ref.needPurpose, availableResourceId: ref.availableResourceId || null,
            } });
          continue;
        }
        if (ref.toLdp) {
          out.push({ id: 'ref:' + ref.id, scenario: 'bookLdp', title: ref.toLdp.ldpTypeName || 'Исследование', current: null,
            address: null, place: ref.lpuName || null, deadline: ref.endTime, supported: true, unsupportedReason: null,
            source: { referralId: ref.id, lpuId: ref.lpuId, ldpTypeId: Number(ref.toLdp.ldpTypeId) } });
          continue;
        }
        const title = 'Направление';
        out.push({ id: 'ref:' + ref.id, scenario: 'bookReferral', title, current: null,
          address: null, place: ref.lpuName || null, deadline: ref.endTime, supported: false,
          unsupportedReason: 'По такому направлению охотник пока не записывает',
          source: { referralId: ref.id, lpuId: ref.lpuId } });
      }

      return out;
    }

    /* ---- запись к врачу без направления (по специальности) ----
       Запросы те же, что делает сам сайт ЕМИАС в «Записаться к врачу»;
       их последовательность подсмотрел ghzym (форк ghzym/emias-slot-hunter). */

    // Специальности, к которым можно записаться самому. Один код ЕМИАС
    // открывает в первой группе, где он встречается, поэтому повторы в
    // следующих группах пропускаем. Платные, «по справке», отдельная форма
    // записи и выбор филиала показываем серым: охотник их пока не умеет.
    async function specialities() {
      const res = await api.post('v7/saOrchestrator/getSpecialitiesInfo', { isChatBotEnabled: false });
      if (!res.ok) throw new Error((res.explained && res.explained.message) || 'ЕМИАС не отдал список специальностей');
      const groups = res.json && res.json.payload;
      if (!Array.isArray(groups)) throw new Error('ЕМИАС отдал список специальностей в незнакомом виде');
      const out = [];
      const seen = new Set();
      for (const g of groups) {
        const title = g && typeof g.title === 'string' ? g.title.trim() : '';
        if (!title || g.code === 'pin') continue;
        const members = [];
        for (const sp of (Array.isArray(g.specialities) ? g.specialities : [])) {
          const code = String(sp && sp.specialityCode != null ? sp.specialityCode : '');
          if (!/^\d+$/.test(code) || seen.has(code)) continue;
          seen.add(code);
          members.push({
            code,
            paid: sp.paid === true,
            certificate: Array.isArray(sp.certificates) && sp.certificates.length > 0,
            multipleClinics: sp.isMultipleLpuSpeciality === true,
            clinicSelection: sp.ignoreAttachment === true,
          });
        }
        if (!members.length) continue;
        const usable = members.filter((m) => !m.paid && !m.certificate);
        let reason = null;
        if (!usable.length) reason = 'К этому врачу записывают только платно или по справке';
        else if (usable.some((m) => m.multipleClinics)) reason = 'ЕМИАС записывает к этому врачу через отдельную форму, охотник её пока не умеет';
        else if (usable.some((m) => m.clinicSelection)) reason = 'Для записи нужно выбрать филиал, охотник это пока не умеет';
        const codes = (usable.length ? usable : members).map((m) => m.code);
        out.push({
          id: 'spec:' + codes[0], scenario: 'bookSpeciality', title, current: null, address: null, deadline: null,
          supported: !reason, unsupportedReason: reason, source: { group: g.code || null, codes },
        });
      }
      return out.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
    }

    // Цели визита для выбранной специальности. Сайт спрашивает их с типами
    // поликлиник, к которым прикреплён человек (v2/policy). Вложенные цели
    // разворачиваем в «Раздел / цель»; телемедицину пропускаем: охотник
    // записывает только на очный приём.
    async function purposes(option) {
      const pol = await api.post('v2/policy', { typeAttach: [0, 1, 2, 3], onlyMoscowPolicy: false });
      const patient = pol.ok && pol.json && pol.json.payload && pol.json.payload.patient;
      if (!patient) throw new Error((pol.explained && pol.explained.message) || 'ЕМИАС не отдал прикрепление к поликлинике');
      const types = [...new Set((Array.isArray(patient.attachments) ? patient.attachments : [])
        .map((a) => Number(a && a.lpu && a.lpu.lpuType && a.lpu.lpuType.id)).filter((n) => n > 0))];
      const codes = (option && option.source && option.source.codes) || [];
      const res = await api.getForPatient('v7/inquiryPurpose/getInquiryPurpose', {
        isMainPage: false, isReferral: false, lpuTypeId: types.join(','), specialityCode: codes.join(','),
      });
      const list = res.ok && res.json && res.json.payload;
      if (!Array.isArray(list)) throw new Error((res.explained && res.explained.message) || 'ЕМИАС не отдал цели визита для этого врача');
      const out = [];
      const add = (p, form, prefix) => {
        const own = String((p && (p.title || p.purposeName)) || '').trim();
        const title = prefix && own ? prefix + ' / ' + own : (own || prefix);
        const f = (p && p.receptionForm && p.receptionForm.code) || form;
        const nested = Array.isArray(p && p.purpose) ? p.purpose : [];
        if (nested.length) { nested.forEach((c) => add(c, f, title)); return; }
        const id = Number(p && p.inquiryPurposeId);
        const code = Number(p && p.inquiryPurposeCode);
        if (!title || !(id > 0) || !(code > 0) || f === 'telemedicine') return;
        const allowed = (Array.isArray(p.groupMedicalSpeciality) ? p.groupMedicalSpeciality : [])
          .flatMap((g) => (g && Array.isArray(g.specialities) ? g.specialities : []))
          .map((sp) => String(sp && sp.code)).filter((c) => /^\d+$/.test(c));
        const lpuTypeIds = (Array.isArray(p.lpuTypeId) ? p.lpuTypeId : []).map(Number).filter((n) => n > 0);
        out.push({ inquiryPurposeId: id, inquiryPurposeCode: code, title, allowed, lpuTypeIds });
      };
      list.forEach((p) => add(p, null, ''));
      if (!out.length) throw new Error('К этому врачу ЕМИАС сейчас не предлагает записи на очный приём');
      return out;
    }

    return { list, specialities, purposes };
  }

  const api = { createDiscover };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/targets.js ---- */
// core/targets.js — новая запись по направлению: на анализ крови (bookLab), к врачу
// (bookDoctor), на исследование (bookLdp) — и перенос существующих записей
// (shiftLab, shiftLdp, shiftDoctor), а также запись к врачу без направления,
// по специальности (bookSpeciality).
(function (root) {
  'use strict';

  function createTargets({ api, filters, util }) {
    const { toMs, campus } = util;

    // Поддерживаются только эти сценарии. Всё остальное (например,
    // bookReferral — направление непонятного вида) в v0.1 не
    // реализовано: явный белый список не даёт случайно уйти в сетевой
    // запрос с недостающими полями (например, appointmentId === undefined).
    const SUPPORTED_SCENARIOS = new Set(['bookLab', 'shiftLab', 'shiftLdp', 'shiftDoctor', 'bookDoctor', 'bookLdp', 'bookSpeciality']);
    const UNSUPPORTED_MESSAGE = 'Этот вид записи пока не поддерживается';
    const NEED_PURPOSE_MESSAGE = 'Для этого направления нужно выбрать цель визита';
    const NEED_SPEC_PURPOSE_MESSAGE = 'Для записи к этому врачу нужно выбрать цель визита';
    // ЕМИАС для некоторых целей визита (например, «плохое самочувствие» у
    // терапевта) сначала просит анкету о симптомах. Это медицинские ответы,
    // охотник их не заполняет. Перенос записи анкету не просит, поэтому
    // быстрый путь: записаться на сайте один раз, а потом переносить раньше.
    const PURPOSE_BLOCK_MESSAGE = 'ЕМИАС просит перед записью заполнить анкету о симптомах, сам охотник её не заполняет. '
      + 'Запишитесь на сайте на любое свободное время, а потом выберите эту запись в охотнике: перенос анкету не просит, и охотник поищет время раньше.';

    // Рекурсивно собираем доступные ресурсы (кабинеты/врачей) из ответа ЕМИАС.
    // Ветки notAvailable* пропускаем — это места, где приёма нет; собственные
    // флаги узла (notAvailable: true / available: false) проверяем отдельно,
    // т.к. ЕМИАС иногда помечает недоступность прямо на самом ресурсе, а не
    // только через обёртку notAvailableResources. Дедуплицируем по id — один
    // и тот же кабинет может встретиться в дереве несколько раз.
    function collectResources(payload) {
      const out = [];
      const seen = new Set();
      (function walk(node, notAvail) {
        if (Array.isArray(node)) { node.forEach((n) => walk(n, notAvail)); return; }
        if (!node || typeof node !== 'object') return;
        const selfNotAvail = node.notAvailable === true || node.available === false;
        for (const [k, v] of Object.entries(node)) {
          if (v && typeof v === 'object') walk(v, notAvail || selfNotAvail || /notAvailable/i.test(k));
        }
        if (!notAvail && !selfNotAvail && node.id && Array.isArray(node.complexResource) && 'arType' in node && !seen.has(node.id)) {
          seen.add(node.id);
          out.push(node);
        }
      })(payload, false);
      return out;
    }

    // Адрес кабинета берём только при точном совпадении id — раньше при
    // рассинхронизации id молча подставлялся адрес первого кабинета в
    // списке, из-за чего человек мог записаться по чужому адресу в обход
    // фильтра addressContains. Сравниваем строками — id из разных ответов
    // ЕМИАС иногда приходят числом и строкой.
    function scheduleAddress(payload, crId) {
      const crs = (payload && payload.availableResource && payload.availableResource.complexResource) || [];
      const cr = crs.find((c) => String(c.id) === String(crId));
      return (cr && cr.room && cr.room.defaultAddress) || '';
    }

    function scheduleSlots(payload, crId) {
      const out = [];
      for (const day of (payload && payload.scheduleOfDay) || [])
        for (const sb of day.scheduleBySlot || [])
          // Номер кабинета ЕМИАС отдаёт то числом, то строкой: сравниваем как строки.
          if (sb.complexResourceId == null || sb.complexResourceId === '' || String(sb.complexResourceId) === String(crId))
            for (const sl of sb.slot || []) out.push(sl);
      return out.sort((a, b) => toMs(a.startTime) - toMs(b.startTime));
    }

    // bookLab, bookDoctor и bookLdp — сценарии новой записи; остальные — переносы
    // существующих записей и требуют appointmentId в каждом запросе к ЕМИАС.
    const isShift = (t) => !['bookLab', 'bookDoctor', 'bookLdp', 'bookSpeciality'].includes(t.scenario);
    const isReferralBooking = (t) => t.scenario === 'bookDoctor' || t.scenario === 'bookLdp';

    // Период поиска: не раньше сегодняшнего дня (и не раньше dateFrom цели).
    // Верхняя граница — в таком порядке: onlyDay; день текущей записи (для
    // обычного переноса без anyTime — искать позже неё бессмысленно); dateTo
    // цели. Если ничего из этого не задано (а discover.js в v0.1 не
    // проставляет dateTo ни одной цели), раньше поиск схлопывался в «только
    // сегодня», и охотник неделями смотрел на один день, ничего не находя и
    // не сообщая об этом. Теперь в этом случае берём deadline цели (срок
    // действия направления), а если и его нет — смотрим на 30 дней вперёд.
    //
    // Начало периода — всегда сегодня, даже если человек выбрал даты позже.
    // Будущее dateFrom ЕМИАС понимает как «направление действует только с
    // этой даты» и для записи по направлению отвечает SA_REFERRAL_FOR_FUTURE
    // («Запись по этому направлению будет доступна с …», issue #21), так что
    // поиск не работал вовсе. Окошки раньше выбранной даты отсекает сам
    // охотник (filters.pickSlots, «раньше выбранной даты»).
    const period = (t, now) => {
      const today = util.mskDate(new Date(now));
      const dateFrom = today;
      const explicitLast = t.onlyDay || (t.current && !t.anyTime ? t.current.slice(0, 10) : t.dateTo) || t.dateTo;
      const defaultHorizon = () => util.mskDate(new Date(now + 30 * 24 * 3600000));
      const last = explicitLast || t.deadline || defaultHorizon();
      return { dateFrom, dateTo: last < dateFrom ? dateFrom : last };
    };

    // Коды специальностей, по которым ищем запись без направления: у цели
    // визита бывает свой список допустимых специальностей группы.
    function specialityCodes(t) {
      const codes = ((t.source && t.source.codes) || []).map(String);
      const allowed = (t.purpose && Array.isArray(t.purpose.allowed) ? t.purpose.allowed : []).map(String);
      return allowed.length ? codes.filter((c) => allowed.includes(c)) : codes;
    }

    // Врачи из ответа getDoctorsInfo для записи без направления. Пропускаем
    // тех, к кому сейчас нельзя записаться, к кому нужно направление, и
    // телемедицину. receptionTypeId (первичный приём в поликлинике) нужен
    // самой записи, lpuId и код специальности — проверке перед записью.
    function specialityResources(payload, codes, stats) {
      const out = [];
      const seen = new Set();
      const st = stats || {};
      const clinics = payload && Array.isArray(payload.doctorsInfo) ? payload.doctorsInfo
        : [{ availableResources: payload && payload.availableResources }];
      // Врачи, к которым самозапись закрыта, приходят отдельными списками
      // notAvailable… (у психолога, например, только они). В поиск их не
      // берём, но считаем, чтобы разбор не говорил «врачей: 0».
      const countClosed = (node) => {
        for (const [k, v] of Object.entries(node || {})) if (/^notAvailable/i.test(k) && Array.isArray(v)) st.closed = (st.closed || 0) + v.length;
      };
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) countClosed(payload);
      for (const c of clinics) {
        if (c !== payload) countClosed(c);
        for (const r of (c && Array.isArray(c.availableResources) ? c.availableResources : [])) {
          if (!r || r.id == null || seen.has(String(r.id))) continue;
          st.total = (st.total || 0) + 1;
          if (!Array.isArray(r.complexResource) || !r.complexResource.length) { st.noRooms = (st.noRooms || 0) + 1; continue; }
          if (r.availableByReferral === true) { st.byReferral = (st.byReferral || 0) + 1; continue; }
          if (r.isTmk === true) { st.online = (st.online || 0) + 1; continue; }
          if (r.available === false || r.notAvailable === true) { st.unavailable = (st.unavailable || 0) + 1; continue; }
          // Врачей по специальности ЕМИАС уже отобрал по specialityId из запроса.
          // У самого врача код специальности свой, личный: у группы «Участковый
          // врач» код 200, а у терапевта 602, у врача общей практики 69
          // (живая проверка 30.11). Поэтому по нему не отсеиваем, а запоминаем:
          // он нужен проверке перед записью и сверке записи в списке.
          const code = r.arSpecialityId != null ? r.arSpecialityId : (r.mainDoctor && r.mainDoctor.specialityId);
          seen.add(String(r.id));
          const rt = (Array.isArray(r.receptionType) ? r.receptionType : [])
            .find((x) => x && String(x.primary) === '1' && String(x.home) === '0');
          const md = r.mainDoctor || {};
          out.push({
            ...r,
            name: r.name || [md.lastName, md.firstName, md.secondName].filter(Boolean).join(' '),
            specialityCode: code != null ? String(code) : null,
            lpuId: r.lpuId || (c && c.lpuId) || null,
            receptionTypeId: rt && rt.code != null ? rt.code : null,
          });
        }
      }
      return out;
    }

    const checkBody = (t, cand) => ({
      // Сайт отправляет код врача числом: так же и мы.
      inquiryPurposeId: t.purpose.inquiryPurposeId,
      specialityId: /^\d+$/.test(String(cand.code)) ? Number(cand.code) : cand.code, lpuId: cand.lpuId,
    });

    // Холостой прогон: для записи без направления заранее спрашиваем ЕМИАС,
    // пустит ли он без анкеты, чтобы не обещать «записал бы», когда записать
    // всё равно не получится. Сама проверка ничего не бронирует.
    async function precheck(t, cand) {
      if (t.scenario !== 'bookSpeciality' || !cand || !t.purpose) return null;
      const check = await api.post('v6/chatBot/check', checkBody(t, cand));
      const rules = check.ok && check.json && check.json.payload;
      if (rules && typeof rules === 'object' && !Array.isArray(rules) && rules.inquiryPurposeBlock) {
        return { blocked: true, message: PURPOSE_BLOCK_MESSAGE };
      }
      return null;
    }

    async function listResources(t, p) {
      if (t.scenario === 'bookSpeciality') {
        const body = { specialityId: specialityCodes(t), inquiryPurposeId: t.purpose.inquiryPurposeId, purposeReceptionForm: 'personal' };
        if (t.purpose.lpuTypeIds && t.purpose.lpuTypeIds.length) body.lpuTypeId = t.purpose.lpuTypeIds;
        return api.post('v5/saOrchestrator/getDoctorsInfo', body);
      }
      if (t.scenario === 'bookLab' || t.scenario === 'shiftLab') {
        // Пока у пациента есть активная запись на это же лабораторное исследование,
        // ЕМИАС отклоняет поиск слотов для НОВОЙ записи — нужен режим переноса
        // с appointmentId и moId (lpuId) текущей записи в assignment.
        const body = t.scenario === 'bookLab'
          ? { assignment: { moId: t.source.moId, samplingTypeId: t.source.samplingTypeId, period: p } }
          : { appointmentId: t.source.appointmentId, assignment: { moId: t.source.moId, samplingTypeId: t.source.samplingTypeId, period: p } };
        return api.post('v4/saOrchestrator/getDoctorsInfoForLI', body);
      }
      if (isReferralBooking(t)) {
        // Новая запись по направлению — без appointmentId и без
        // purposeReceptionForm (это поле относится только к переносу).
        return api.post('v5/saOrchestrator/getDoctorsInfo', { referralId: t.source.referralId });
      }
      return api.post('v5/saOrchestrator/getDoctorsInfo', { appointmentId: t.source.appointmentId, purposeReceptionForm: 'personal' });
    }

    // Врач из ответа ЕМИАС: ФИО бывает в name («Иванова И.И.») или только
    // в mainDoctor. Сравниваем без регистра, «ё» и пробелов вокруг точек.
    const doctorName = (r) => String((r && r.name) || [r && r.mainDoctor && r.mainDoctor.lastName, r && r.mainDoctor && r.mainDoctor.firstName, r && r.mainDoctor && r.mainDoctor.secondName].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
    const normName = (n) => String(n || '').toLowerCase().replace(/ё/g, 'е').replace(/\s*\.\s*/g, '.').replace(/\s+/g, ' ').trim();
    // Врачи, отмеченные в мастере (doctorIn): сначала по номеру врача в
    // ЕМИАС, по ФИО на случай, если номер сменился.
    function doctorPicked(r, list) {
      const n = normName(doctorName(r));
      return list.some((x) => x && ((x.id != null && String(x.id) === String(r.id)) || (x.name && n && normName(x.name) === n)));
    }

    // Фильтр адреса: «содержит» (addressContains) и точный список адресов,
    // отмеченных в мастере (addressIn). Старые тесты передают filters без
    // targetAddressOk: тогда только «содержит», как раньше.
    const addressFiltered = (t) => !!(t.addressContains || Array.isArray(t.addressIn));
    const addressOk = (t, address) => (filters.targetAddressOk
      ? filters.targetAddressOk(t, address)
      : !t.addressContains || filters.addressMatches(address, t.addressContains));

    async function search(t, ctx) {
      if (!SUPPORTED_SCENARIOS.has(t.scenario)) {
        return { candidates: [], rejected: [], notes: [UNSUPPORTED_MESSAGE], action: null };
      }
      // Направление требует выбора цели визита (needPurpose), а мастер её ещё не
      // задал (t.purpose) — без неё сайт отклоняет и расписание, и запись, поэтому
      // не делаем вообще никаких запросов, а сразу объясняем, чего не хватает.
      if (t.scenario === 'bookDoctor' && t.source.needPurpose && !t.purpose) {
        return { candidates: [], rejected: [], notes: [NEED_PURPOSE_MESSAGE], action: null };
      }
      if (t.scenario === 'bookSpeciality' && !(t.purpose && t.purpose.inquiryPurposeId)) {
        return { candidates: [], rejected: [], notes: [NEED_SPEC_PURPOSE_MESSAGE], action: null };
      }
      if (t.scenario === 'bookSpeciality' && !specialityCodes(t).length) {
        return { candidates: [], rejected: [], notes: ['С этой целью визита к этому врачу записаться нельзя, выберите другую'], action: null };
      }
      const p = period(t, ctx.now);
      const notes = [];
      let action = null;
      const res = await listResources(t, p);
      if (!res.ok) {
        return {
          candidates: [], rejected: [],
          notes: [res.explained ? res.explained.message : 'ЕМИАС не отдал список кабинетов'],
          action: (res.explained && res.explained.action) || null,
          paused: !!(res.explained && res.explained.action === 'wait'),
        };
      }
      // Для записи без направления считаем, что и почему отсеяно: если окошек
      // не нашлось, холостой прогон покажет это человеку (и нам при отладке).
      const stats = { crChecked: 0, slotsSeen: 0 };
      let resources = t.scenario === 'bookSpeciality'
        ? specialityResources(res.json && res.json.payload, specialityCodes(t), stats)
        : collectResources(res.json && res.json.payload);
      // Личные коды специальности найденных врачей нужны раннеру, чтобы узнать
      // уже существующую запись к такому врачу (см. existingAppointment).
      if (t.scenario === 'bookSpeciality') {
        const ids = resources.map((r) => r.specialityCode).filter(Boolean);
        t.source = { ...t.source, doctorSpecialityIds: [...new Set([...(t.source.doctorSpecialityIds || []), ...ids])] };
      }
      const explainEmpty = () => {
        if (t.scenario !== 'bookSpeciality') return null;
        const why = [];
        if (stats.byReferral) why.push(`только по направлению: ${stats.byReferral}`);
        if (stats.online) why.push(`только онлайн: ${stats.online}`);
        if (stats.unavailable) why.push(`запись закрыта: ${stats.unavailable}`);
        if (stats.noRooms) why.push(`без кабинетов: ${stats.noRooms}`);
        if (stats.closed) why.push(`самозапись закрыта: ${stats.closed}`);
        return `ЕМИАС показал врачей: ${(stats.total || 0) + (stats.closed || 0)}` + (why.length ? `, отсеяно: ${why.join('; ')}` : '')
          + `. Кабинетов проверено: ${stats.crChecked}, окошек в их расписании: ${stats.slotsSeen}`;
      };
      // Направление к конкретному врачу (availableResourceId уже известен из
      // getAssignmentsReferralsInfo) — не предлагаем записаться к другому врачу.
      if (t.scenario === 'bookDoctor' && t.source.availableResourceId) {
        resources = resources.filter((r) => String(r.id) === String(t.source.availableResourceId));
      }
      if (!resources.length) {
        const why = explainEmpty();
        return { candidates: [], rejected: [], notes: ['Свободных окошек сейчас нет', ...(why ? [why] : [])], action: null };
      }
      // Фильтр по фамилии врача (идея и первая версия — userspoon, PR в его
      // форке). ЕМИАС отдаёт ФИО как «Петров П.П.», поэтому сравниваем
      // подстрокой, с тем же синтаксисом «+иванова +петров -сидоров», что у
      // адреса. Врачей, к которым сейчас нельзя записаться, в этом списке нет
      // (collectResources их пропускает), так что «нужного врача нет» — это
      // режим ожидания: появятся окошки — врач появится в списке.
      if (t.doctorContains) {
        resources = resources.filter((r) => filters.addressMatches(r.name || '', t.doctorContains));
        if (!resources.length) {
          return { candidates: [], rejected: [], notes: [`Врача «${t.doctorContains}» сейчас нет среди свободных, жду, когда у него появятся окошки`], action: null };
        }
      }
      // Врачи, отмеченные галочками в мастере.
      if (Array.isArray(t.doctorIn)) {
        resources = resources.filter((r) => doctorPicked(r, t.doctorIn));
        if (!resources.length) {
          return { candidates: [], rejected: [], notes: ['Отмеченных врачей сейчас нет среди свободных, жду, когда у них появятся окошки'], action: null };
        }
      }

      const candidates = [];
      let rejected = [];
      let addressMismatch = 0;
      let addressUnknown = 0;
      // Адреса отсеянных кабинетов: холостой прогон их называет, чтобы человек
      // своими глазами видел, что отсеяно именно чужое здание.
      const skippedAddresses = new Set();
      const addressWarnings = [];
      // В холостом прогоне (ctx.verifyAddresses) расписание запрашиваем у
      // всех кабинетов и сверяем: если адрес в списке врачей фильтр не
      // прошёл, а адрес в расписании прошёл, отсечение по списку было бы
      // ошибкой. Такой кабинет не отсекаем и предупреждаем.
      const verify = !!ctx.verifyAddresses;
      // C2: без этой проверки цикл продолжал бы слать getAvailableResourceScheduleInfo
      // по всем оставшимся кабинетам/врачам даже после того, как ЕМИАС уже ответил 429 —
      // от одной цели с десятками ресурсов в один тик могло уйти десятки запросов подряд.
      // ctx.now — снимок времени на момент вызова search(), тот же now(), которым api.js
      // выставляет backoffUntil, так что сравнение честное в пределах одного вызова.
      let pausedByBackoff = false;
      resourceLoop:
      for (const r of resources) {
        for (const cr of r.complexResource) {
          if (ctx.now < api.backoffUntil()) { pausedByBackoff = true; break resourceLoop; }
          // Адрес кабинета обычно есть уже в списке врачей. Если он не подходит
          // под фильтр, расписание этого кабинета не запрашиваем: лишний
          // запрос к ЕМИАС на каждой проверке ни к чему. Адрес из расписания
          // ниже всё равно сверяется ещё раз.
          const listAddress = (cr.room && cr.room.defaultAddress) || '';
          const listMismatch = !!(addressFiltered(t) && listAddress && !addressOk(t, listAddress));
          if (listMismatch && !verify) { addressMismatch++; skippedAddresses.add(listAddress); continue; }
          const body = { availableResourceId: r.id, complexResourceId: cr.id, period: p };
          if (isShift(t)) body.appointmentId = t.source.appointmentId;
          // Перенос исследования иногда требует ещё и referralId — если он есть у цели, передаём сразу.
          if (isShift(t) && t.source.referralId) body.referralId = t.source.referralId;
          if (isReferralBooking(t)) {
            body.referralId = t.source.referralId;
            if (t.purpose && t.purpose.inquiryPurposeId) body.inquiryPurposeId = t.purpose.inquiryPurposeId;
          }
          if (t.scenario === 'bookSpeciality') body.inquiryPurposeId = t.purpose.inquiryPurposeId;
          const s = await api.post('v4/saOrchestrator/getAvailableResourceScheduleInfo', body);
          if (!s.ok) {
            notes.push(s.explained ? s.explained.message : 'расписание недоступно');
            action = (s.explained && s.explained.action) || action;
            continue;
          }
          stats.crChecked++;
          // Адрес — из расписания, а если его там нет, из списка врачей для того
          // же кабинета (тот же cr.id, чужой адрес сюда не попадёт).
          const address = scheduleAddress(s.json.payload, cr.id) || (cr.room && cr.room.defaultAddress) || '';
          if (!address) { addressUnknown++; continue; }
          // Фильтр адреса с несколькими ключами («+знамя труда -шишкин», см.
          // filters.addressMatches) — на месте прежнего одиночного includes().
          if (addressFiltered(t) && !addressOk(t, address)) { addressMismatch++; skippedAddresses.add(address); continue; }
          if (listMismatch) {
            addressWarnings.push(`Адрес кабинета в списке врачей («${listAddress}») не совпал с адресом в расписании («${address}»). Этот кабинет при поиске мог бы отсеяться по ошибке, сообщите разработчику`);
          }
          const slots = scheduleSlots(s.json.payload, cr.id);
          stats.slotsSeen += slots.length;
          const picked = filters.pickSlots({
            slots,
            target: { ...t, selfId: t.source.appointmentId || null },
            now: ctx.now, appointments: ctx.appointments, addressOf: () => address,
          });
          // onlyIfConflict мог решить, что переносить нечего (конфликта нет) — без этой
          // строки в notes человек видел бы пустой список без объяснения причины.
          if (picked.skipped) notes.push(picked.skipped);
          rejected = rejected.concat(picked.rejected.map((x) => ({ ...x, address })));
          for (const slot of picked.ok) {
            const cand = { slot, address, resourceId: r.id, complexResourceId: cr.id, name: r.name };
            if (t.scenario === 'bookSpeciality') Object.assign(cand, { code: r.specialityCode, lpuId: r.lpuId, receptionTypeId: r.receptionTypeId });
            candidates.push(cand);
          }
        }
      }
      const compare = filters.slotComparator(filters.effectiveTarget ? filters.effectiveTarget(t, ctx.appointments) : t);
      candidates.sort((a, b) => compare(a.slot, b.slot));
      // Пояснения про отсеянные по адресу кабинеты нужны в холостом прогоне,
      // а в журнале во время поиска повторялись бы на каждой проверке: это
      // обычная работа фильтра, а не событие. Поэтому отдельно, в info.
      const info = [];
      if (addressUnknown) info.push(`Пропущено кабинетов без адреса: ${addressUnknown}`);
      if (addressMismatch) info.push(`Пропущено кабинетов по другому адресу: ${addressMismatch} (${[...skippedAddresses].join('; ')})`);
      if (pausedByBackoff) notes.push('ЕМИАС попросил паузу, остальное проверю в следующий раз');
      // Разбор «почему нет окошек» не нужен, если ЕМИАС попросил паузу раньше,
      // чем охотник успел посмотреть хоть один кабинет: тогда это «не проверил».
      const pausedEarly = pausedByBackoff && !stats.crChecked;
      if (!candidates.length && !pausedEarly) { const why = explainEmpty(); if (why) notes.push(why); }
      return { candidates, rejected, notes, info, addressWarnings, action, paused: pausedEarly };
    }

    // Проверяем, что найденная в списке запись — действительно та, что мы только что
    // создали/перенесли, а не что-то постороннее, случайно совпавшее по времени:
    //  - время начала должно совпасть со слотом;
    //  - адрес (кампус, без номера корпуса) должен совпасть с адресом кандидата;
    //  - для bookLab запись обязана получить НОВЫЙ id — ЕМИАС не присваивает новый id
    //    старой записи, поэтому id, уже бывший в списке ДО брони, не считается совпадением;
    //  - при переносе ЕМИАС выдаёт записи новый id, поэтому своей считаем запись с прежним
    //    id или новую (её не было в списке до переноса), а не любую с тем же временем;
    //  - тип записи должен соответствовать сценарию (в т.ч. конкретный вид анализа для
    //    shiftLab и конкретный ldpTypeId для shiftLdp — иначе можно принять за свою запись
    //    чужой перенесённый анализ/исследование с тем же временем).
    function matches(t, appt, cand, beforeIds) {
      if (toMs(appt.startTime) !== toMs(cand.slot.startTime)) return false;
      if (campus(appt.lpuAddress) !== campus(cand.address)) return false;
      if (t.scenario === 'bookLab') {
        if (beforeIds.has(appt.id)) return false;
        return !!appt.toBM && Number(appt.toBM.id) === Number(t.source.samplingTypeId);
      }
      if (t.scenario === 'bookDoctor') {
        if (beforeIds.has(appt.id)) return false;
        return !!appt.toDoctor;
      }
      if (t.scenario === 'bookLdp') {
        if (beforeIds.has(appt.id)) return false;
        return !!appt.toLdp && Number(appt.toLdp.ldpTypeId) === Number(t.source.ldpTypeId);
      }
      if (t.scenario === 'bookSpeciality') {
        if (beforeIds.has(appt.id)) return false;
        const code = appt.toDoctor && appt.toDoctor.specialityId;
        const known = [cand.code, ...((t.source && t.source.codes) || []), ...((t.source && t.source.doctorSpecialityIds) || [])]
          .filter((c) => c != null).map(String);
        return !!appt.toDoctor && (code == null || known.includes(String(code)));
      }
      // Перенос: ЕМИАС выдаёт перенесённой записи новый id (проверено на живом
      // сайте — и для крови, и для приёма врача). Поэтому своя запись — либо с
      // прежним id, либо новая, которой не было в списке до переноса. Запись,
      // которая уже была до переноса под другим id, — чужая.
      if (appt.id !== t.source.appointmentId && beforeIds.has(appt.id)) return false;
      if (t.scenario === 'shiftLdp') return !!appt.toLdp && Number(appt.toLdp.ldpTypeId) === Number(t.source.ldpTypeId);
      if (t.scenario === 'shiftDoctor') {
        return !!appt.toDoctor && (!t.source.specialityName || appt.toDoctor.specialityName === t.source.specialityName);
      }
      if (t.scenario === 'shiftLab') return !!appt.toBM && Number(appt.toBM.id) === Number(t.source.samplingTypeId);
      return false;
    }

    // Перечитываем список записей и ищем в нём результат мутации. listRes.ok === false
    // («список недоступен») — это не то же самое, что «записи нет», поэтому у результата
    // есть отдельный флаг verifyFailed. Чтение может ещё и бросить исключение (например,
    // SessionError при повторном 401 уже ПОСЛЕ успешной записи/переноса) — такое исключение
    // не должно топить уже совершённую мутацию, поэтому оно тоже превращается в verifyFailed.
    async function verifyAppointment(t, cand, ctx) {
      const beforeIds = new Set((ctx.appointments || []).map((a) => a.id));
      let listRes;
      try {
        listRes = await api.post('v10/saOrchestrator/getAppointmentReceptionsByPatient', {});
      } catch (e) {
        return { verifyFailed: true };
      }
      if (!listRes.ok) return { verifyFailed: true };
      const appts = (listRes.json && listRes.json.payload && listRes.json.payload.appointment) || [];
      const found = appts.find((a) => matches(t, a, cand, beforeIds)) || null;
      return { found };
    }

    async function act(t, cand, ctx) {
      // Проверка относится к каждой отправке, включая повтор с referralId
      // и повтор после обновления токена внутри api.post().
      const post = (path, body) => api.post(path, body, false, ctx.canContinue);
      const base = {
        availableResourceId: cand.resourceId, complexResourceId: cand.complexResourceId,
        startTime: cand.slot.startTime, endTime: cand.slot.endTime,
      };
      let res;
      switch (t.scenario) {
        case 'bookLab': {
          res = await post('v4/saOrchestrator/createAppointment', base);
          break;
        }
        case 'bookDoctor': {
          const body = { ...base, referralId: t.source.referralId };
          // Цель визита уходит в запись обоими полями (id и code) только если
          // она реально была выбрана — иначе createAppointment получает лишние
          // поля, которых снятый на сайте запрос без цели не содержал.
          if (t.purpose && t.purpose.inquiryPurposeId) {
            body.inquiryPurposeId = t.purpose.inquiryPurposeId;
            body.inquiryPurposeCode = t.purpose.inquiryPurposeCode;
          }
          res = await post('v4/saOrchestrator/createAppointment', body);
          break;
        }
        case 'bookLdp': {
          res = await post('v4/saOrchestrator/createAppointment', { ...base, referralId: t.source.referralId });
          break;
        }
        case 'bookSpeciality': {
          // Перед записью сайт спрашивает chatBot/check: не нужен ли опрос и
          // какую жалобу (complaintId) приложить к записи.
          const check = await post('v6/chatBot/check', checkBody(t, cand));
          if (check.cancelled) return { ok: false, verified: false, cancelled: true };
          const rules = check.ok && check.json && check.json.payload;
          if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
            return {
              ok: false, verified: false,
              message: (check.explained && check.explained.message) || 'ЕМИАС не подтвердил условия записи',
              action: (check.explained && check.explained.action) || null,
            };
          }
          if (rules.inquiryPurposeBlock) return { ok: false, verified: false, message: PURPOSE_BLOCK_MESSAGE, action: 'stopTarget' };
          const body = { ...base, inquiryPurposeId: t.purpose.inquiryPurposeId, inquiryPurposeCode: t.purpose.inquiryPurposeCode };
          if (cand.receptionTypeId != null) body.receptionTypeId = cand.receptionTypeId;
          if (rules.complaint && rules.complaint.id != null) body.complaintId = rules.complaint.id;
          res = await post('v4/saOrchestrator/createAppointment', body);
          break;
        }
        case 'shiftLab':
        case 'shiftLdp':
        case 'shiftDoctor': {
          res = await post('v4/saOrchestrator/shiftAppointment', { ...base, appointmentId: t.source.appointmentId });
          // Перенос иногда проходит только со вторым параметром referralId — при отказе
          // повторяем с ним, но ТОЛЬКО при бизнес-отказе (400–499, кроме 429 и «выключить
          // цель»). При сетевой ошибке (status 0), 429 или 5xx api уже выставил паузу перед
          // следующей попыткой — слать второй запрос сразу же значит обойти эту паузу.
          const isBusinessRejection = !res.ok && !res.cancelled && res.status >= 400 && res.status < 500 && res.status !== 429
            && !(res.explained && res.explained.action === 'stopTarget');
          if (isBusinessRejection && t.source.referralId) {
            res = await post('v4/saOrchestrator/shiftAppointment', { ...base, appointmentId: t.source.appointmentId, referralId: t.source.referralId });
          }
          break;
        }
        default:
          return { ok: false, verified: false, message: UNSUPPORTED_MESSAGE, action: null };
      }

      if (res.cancelled) return { ok: false, verified: false, cancelled: true };

      if (!res.ok) {
        // Таймаут (status 0) или 5xx не значат, что мутация не прошла — ЕМИАС мог принять
        // запрос, но не успеть ответить вовремя. Перед вердиктом «не получилось» на всякий
        // случай перечитываем список записей: вдруг перенос/запись всё же случились.
        if (res.status === 0 || res.status >= 500) {
          const verify = await verifyAppointment(t, cand, ctx);
          if (verify.found) return { ok: true, verified: true, message: 'Готово', newAppointment: verify.found, action: null };
        }
        return {
          ok: false, verified: false,
          message: (res.explained && res.explained.message) || 'ЕМИАС отказал',
          action: (res.explained && res.explained.action) || null,
        };
      }

      // После успешного ответа обязательно перечитываем список записей и проверяем, что
      // запись реально появилась в нужное время — ЕМИАС иногда отвечает «готово», но записи нет.
      const verify = await verifyAppointment(t, cand, ctx);
      if (verify.verifyFailed) {
        return {
          ok: true, verified: false, verifyFailed: true,
          message: 'Не смог проверить запись: ЕМИАС не отдал список. Проверю в следующий раз.',
          action: null,
        };
      }
      if (!verify.found) {
        return { ok: true, verified: false, message: 'ЕМИАС ответил «готово», но записи в списке нет. Проверьте на сайте', action: null };
      }
      return { ok: true, verified: true, message: 'Готово', newAppointment: verify.found, action: null };
    }

    // Адреса для мастера («Где» → «выбрать из списка»): где ЕМИАС принимает
    // по этой цели. Берём адрес кабинета из того же списка кабинетов, что и
    // при поиске (cr.room.defaultAddress): с ним потом и сравнивается адрес
    // окошка. Если у кабинета адреса в списке нет, один раз смотрим его
    // расписание, как сделала бы обычная проверка. Подпись: название
    // поликлиники из ближайшего узла выше (lpuShortName/lpuName).
    async function addresses(t, now) {
      if (!SUPPORTED_SCENARIOS.has(t.scenario)) throw new Error(UNSUPPORTED_MESSAGE);
      if (now < api.backoffUntil()) throw new Error('ЕМИАС попросил паузу. Попробуйте через минуту.');
      const p = period(t, now);
      const res = await listResources(t, p);
      if (!res.ok) throw new Error(res.explained ? res.explained.message : 'ЕМИАС не отдал список кабинетов');
      const found = new Map();
      const add = (address, name) => {
        const a = String(address || '').replace(/\s+/g, ' ').trim();
        if (!a) return;
        const key = a.toLowerCase().replace(/ё/g, 'е');
        const prev = found.get(key);
        if (!prev) found.set(key, { address: a, name: name || '' });
        else if (!prev.name && name) prev.name = name;
      };
      const noAddress = [];
      const seen = new Set();
      (function walk(node, name, notAvail) {
        if (Array.isArray(node)) { node.forEach((n) => walk(n, name, notAvail)); return; }
        if (!node || typeof node !== 'object') return;
        const title = node.lpuShortName || node.lpuName || name || '';
        const selfNotAvail = notAvail || node.notAvailable === true || node.available === false;
        if (!selfNotAvail && node.id && Array.isArray(node.complexResource) && 'arType' in node && !seen.has(node.id)) {
          seen.add(node.id);
          for (const cr of node.complexResource) {
            const room = cr && cr.room && cr.room.defaultAddress;
            if (room) add(room, title); else if (cr && cr.id != null) noAddress.push({ r: node, cr, name: title });
          }
        }
        for (const [k, v] of Object.entries(node)) {
          if (v && typeof v === 'object' && k !== 'complexResource') walk(v, title, selfNotAvail || /notAvailable/i.test(k));
        }
      })(res.json && res.json.payload, '', false);
      let partial = false;
      for (const { r, cr, name } of noAddress) {
        if (now < api.backoffUntil()) { partial = true; break; }
        const body = { availableResourceId: r.id, complexResourceId: cr.id, period: p };
        if (isShift(t)) body.appointmentId = t.source.appointmentId;
        if (isShift(t) && t.source.referralId) body.referralId = t.source.referralId;
        if (isReferralBooking(t)) {
          body.referralId = t.source.referralId;
          if (t.purpose && t.purpose.inquiryPurposeId) body.inquiryPurposeId = t.purpose.inquiryPurposeId;
        }
        const s = await api.post('v4/saOrchestrator/getAvailableResourceScheduleInfo', body);
        if (s.ok) add(scheduleAddress(s.json && s.json.payload, cr.id), name);
      }
      const items = [...found.values()].sort((x, y) => (x.name || '').localeCompare(y.name || '', 'ru') || x.address.localeCompare(y.address, 'ru'));
      return { items, partial };
    }

    // Врачи для «врач» → «выбрать из списка…» в мастере: все, кого ЕМИАС
    // показал по этому направлению или специальности, и те, к кому сейчас
    // записаться нельзя (ветки notAvailable…). Их тоже можно отметить:
    // охотник подождёт, пока у них появятся окошки. Расписание не
    // запрашиваем, хватает одного запроса списка.
    async function doctors(t, now) {
      if (!SUPPORTED_SCENARIOS.has(t.scenario)) throw new Error(UNSUPPORTED_MESSAGE);
      if (now < api.backoffUntil()) throw new Error('ЕМИАС попросил паузу. Попробуйте через минуту.');
      const res = await listResources(t, period(t, now));
      if (!res.ok) throw new Error(res.explained ? res.explained.message : 'ЕМИАС не отдал список врачей');
      const spec = t.scenario === 'bookSpeciality';
      const found = new Map();
      (function walk(node, place, notAvail) {
        if (Array.isArray(node)) { node.forEach((n) => walk(n, place, notAvail)); return; }
        if (!node || typeof node !== 'object') return;
        const here = node.lpuShortName || node.lpuName || place || '';
        const selfNotAvail = notAvail || node.notAvailable === true || node.available === false;
        const name = doctorName(node);
        const looksLikeDoctor = node.id != null && name && ('arType' in node || node.mainDoctor || Array.isArray(node.complexResource));
        // Без направления не показываем тех, кого поиск всё равно пропустит:
        // онлайн-приём и запись только по направлению.
        if (looksLikeDoctor && !(spec && (node.isTmk === true || node.availableByReferral === true))) {
          const crs = Array.isArray(node.complexResource) ? node.complexResource : [];
          const cr = crs.find((c) => c && c.room && c.room.defaultAddress);
          const address = cr ? String(cr.room.defaultAddress).replace(/\s+/g, ' ').trim() : '';
          const open = !selfNotAvail && crs.length > 0;
          const key = String(node.id);
          const prev = found.get(key);
          if (!prev) found.set(key, { id: key, name, address, place: here, open });
          else {
            if (open) prev.open = true;
            if (!prev.address && address) prev.address = address;
          }
        }
        for (const [k, v] of Object.entries(node)) {
          if (v && typeof v === 'object' && k !== 'complexResource' && k !== 'mainDoctor') walk(v, here, selfNotAvail || /notAvailable/i.test(k));
        }
      })(res.json && res.json.payload, '', false);
      const items = [...found.values()].sort((x, y) => x.name.localeCompare(y.name, 'ru') || (x.address || '').localeCompare(y.address || '', 'ru'));
      return { items };
    }

    return { search, act, precheck, addresses, doctors };
  }

  const api = { createTargets };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/runner.js ---- */
// core/runner.js — цикл проверок целей: обязательный холостой прогон перед
// стартом, обнаружение сна компьютера, «протухание» проверок и режим
// подтверждения. Время приходит только через now()/timer — прямой
// Date.now()/setTimeout здесь не используются, чтобы тесты были быстрыми и
// детерминированными.
(function (root) {
  'use strict';

  function hash(obj) {
    const s = JSON.stringify(obj);
    let h = 0;
    for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
    return 'dr' + Math.abs(h);
  }

  // Ключ кандидата — чтобы после «не смог проверить» не повторять попытку
  // ровно на том же слоте прямо на следующем тике (риск задвоить запись).
  function candidateKey(cand) {
    return cand.resourceId + ':' + cand.complexResourceId + ':' + cand.slot.startTime;
  }

  // Запись к врачу без направления охотник не делает сам: перед ней ЕМИАС
  // задаёт вопросы о самочувствии, и отвечать на них должен человек. В режиме
  // mode: 'notify' охотник только сообщает о свободном окошке. Когда человек
  // запишется, цель станет переносом этой записи (adoptExisting), а перенос
  // вопросов не задаёт, и дальше охотник работает как обычно.
  // Режим из настроек тут не важен: цель из тестовой сборки 0.1.9 с
  // mode: 'auto' тоже только сообщает.
  const notifyOnly = (t) => t.scenario === 'bookSpeciality';
  // Об одном и том же окошке не сообщаем повторно. О другом сообщаем, если
  // оно раньше прежнего или с прошлого сообщения прошло 10 минут.
  const NOTIFY_REPEAT_MS = 10 * 60 * 1000;

  // Срок жизни метки «не тот же слот» после verifyFailed. Если слот всё это
  // время остаётся единственным кандидатом, цель не должна зависать на нём
  // бессрочно — по истечении срока попытка на том же слоте снова разрешена.
  const VERIFY_FAILED_TTL_MS = 10 * 60 * 1000;

  // Поля, которые finish() может изменить сам при keepImproving после
  // успешной мутации (перенос на более удобное время). Их исключаем из
  // отпечатка гейта холостого прогона — иначе успешный перенос будет каждый
  // раз ложно требовать новый холостой прогон, хотя человек ничего не менял.
  function gateFingerprint(list) {
    return hash(list.map((t) => {
      const { current, source, scenario, ...rest } = t;
      return rest;
    }));
  }

  function createRunner({ targets, api, session, timer, now, emit, config, filters, currentPerson }) {
    // Цель помнит, для кого она настроена (personKey; null — для вошедшего
    // человека). Если охотник сейчас переключён на другого, по такой цели не
    // ищем и тем более не записываем: запись ушла бы на чужой полис.
    const personOk = (t) => (t.personKey || null) === (currentPerson ? currentPerson() : null);
    const NO_SLOTS = 'окошек на нужное время и место пока нет';
    const PERSON_MISMATCH = 'Поиск настроен для другого человека из аккаунта. Откройте «Настроить охотника» и выберите, для кого искать';
    // running снова станет true при перезапуске, но старые запросы всё ещё
    // могут ждать ответа. Номер запуска не даёт им продолжить новую охоту.
    let runId = 0;
    const state = {
      running: false,
      list: [],
      byId: {},
      confirmed: null,
      lastReport: null,
      lastTickAt: 0,
      // Время последней НАСТОЯЩЕЙ проверки — ставится только в tick().
      // lastTickAt при start() тоже взводится (точка отсчёта для обнаружения
      // сна), поэтому для показа «проверено в …» он не годится.
      lastCheckAt: 0,
      lastOkAt: 0,
      staleNotified: false,
      pending: {},
      verifyFailedKey: {},
      leadershipHandlers: [],
      // Счётчик изменений записей человека, которые сделал или заметил сам
      // поиск: записал, перенёс, перевёл цель в перенос уже существующей
      // записи. Нужен «изменить условия на ходу»: если, пока человек правил
      // условия, поиск что-то записал, новые условия собраны по устаревшим
      // данным и молча их применять нельзя.
      changeSeq: 0,
      lastPreview: null,
      // Итог последней проверки по каждой цели («окошек пока нет» и т. п.):
      // его показывает панель, а в журнал он пишется, только когда меняется.
      lastResult: {},
      // Режим «только сообщу» (запись без направления): о каком окошке уже
      // сообщили, чтобы не пищать на каждой проверке об одном и том же.
      notified: {},
    };

    const log = (msg) => emit('log', { at: now(), msg });
    // Нижняя граница интервала — 30 секунд, чтобы не нагружать ЕМИАС, даже
    // если когда-нибудь захочется настроить более «быстрый» slowMs.
    const interval = () => Math.max(config.minIntervalMs, config.slowMs);

    function setTargets(list) {
      state.list = list.map((t) => ({ ...t }));
      state.byId = {};
      state.pending = {};
      state.verifyFailedKey = {};
      state.lastResult = {};
      state.notified = {};
      for (const t of state.list) state.byId[t.id] = { state: 'idle', note: '' };
      // Смена целей обнуляет подтверждение холостого прогона — иначе можно
      // было бы подтвердить одни цели, а незаметно подставить другие.
      // lastReport тоже устаревает — иначе confirmDryRun() смог бы принять
      // id старого отчёта, снятого по прежнему списку целей.
      state.confirmed = null;
      state.lastReport = null;
    }

    async function appointments() {
      const r = await api.post('v10/saOrchestrator/getAppointmentReceptionsByPatient', {});
      return (r.json && r.json.payload && r.json.payload.appointment) || [];
    }

    // Запись, которая уже есть по направлению цели новой записи (bookLab,
    // bookDoctor, bookLdp). Кровь узнаём по МО и виду анализа (у таких
    // назначений нет номера направления), врача и исследование — по номеру
    // направления в самой записи.
    function existingAppointment(t, appts) {
      const s = t.source || {};
      if (t.scenario === 'bookLab') {
        return appts.find((a) => a.toBM && Number(a.toBM.id) === Number(s.samplingTypeId) && String(a.lpuId) === String(s.moId)) || null;
      }
      // Без направления: запись к врачу той же специальности. Повторно к
      // такому врачу ЕМИАС не записывает, поэтому её можно только переносить.
      if (t.scenario === 'bookSpeciality') {
        // Код группы (s.codes) и личные коды врачей, которых охотник уже видел
        // в поиске (s.doctorSpecialityIds): в записи стоит личный код врача.
        const codes = [...(s.codes || []), ...(s.doctorSpecialityIds || [])].map(String);
        return appts.find((a) => a.toDoctor && a.toDoctor.specialityId != null && codes.includes(String(a.toDoctor.specialityId))) || null;
      }
      if (t.scenario === 'bookDoctor' || t.scenario === 'bookLdp') {
        if (s.referralId == null) return null;
        const kind = t.scenario === 'bookDoctor' ? 'toDoctor' : 'toLdp';
        return appts.find((a) => a[kind] && a.referral && String(a.referral.referralId) === String(s.referralId)) || null;
      }
      return null;
    }

    // Перед поиском сверяем цель новой записи со списком записей: если по
    // направлению запись уже есть (была при старте, охотник поймал её, но
    // ответ потерялся, или человек записался сам), цель становится переносом
    // этой записи и дальше ищет слот раньше неё. Без этого охотник продолжал
    // искать новую запись по уже занятому направлению и получал от ЕМИАС
    // ошибку на каждой проверке. Возвращает true, если цель изменилась.
    // byId и quiet нужны пробной проверке новых условий во время поиска
    // (preview): она работает на своей копии целей и ничего не сообщает
    // наружу, иначе обвязка сохранила бы изменения не той цели.
    function adoptExisting(t, appts, byId = state.byId, quiet = false) {
      const a = existingAppointment(t, appts);
      if (!a || !a.startTime) return false;
      const when = a.startTime.slice(0, 16).replace('T', ' ');
      const already = t.scenario === 'bookSpeciality' ? 'к этому врачу уже есть запись' : 'по направлению уже есть запись';
      if (t.keepImproving === false) {
        const message = `${already} на ${when}`;
        byId[t.id] = { state: 'done', note: message };
        if (!quiet) emit('targetDone', { targetId: t.id, title: t.title, message });
        return true;
      }
      t.current = a.startTime + '+03:00';
      if (t.scenario === 'bookDoctor' || t.scenario === 'bookSpeciality') {
        t.source = {
          ...t.source, appointmentId: a.id, lpuId: a.lpuId || t.source.lpuId,
          specialityName: (a.toDoctor && a.toDoctor.specialityName) || t.title,
        };
        t.scenario = 'shiftDoctor';
      } else if (t.scenario === 'bookLdp') {
        t.source = { ...t.source, appointmentId: a.id, lpuId: a.lpuId || t.source.lpuId };
        t.scenario = 'shiftLdp';
      } else {
        t.source = { ...t.source, appointmentId: a.id, moId: a.lpuId || t.source.moId };
        t.scenario = 'shiftLab';
      }
      if (quiet) return true;
      state.changeSeq++;
      log(`${t.title}: ${already} на ${when}, ищу время раньше и перенесу`);
      // Обвязка сохраняет цели отдельно (см. C1 в finish()), поэтому новые
      // current/source/scenario отдаём событием, как и после своей записи.
      emit('targetUpdated', { targetId: t.id, title: t.title, current: t.current, source: t.source, scenario: t.scenario });
      return true;
    }

    function buildWarnings(t, best, r, appts) {
      const w = [];
      // Страховка на случай рассинхронизации: targets.search() уже отбрасывает
      // кабинеты мимо фильтра адреса, так что сюда лучший кандидат с чужим
      // адресом дойти не должен. Фильтр умеет несколько ключей («+знамя
      // -шишкин», см. filters.addressMatches); если filters не передан
      // (старые тесты собирают раннер без него) — fallback на одиночный
      // includes(), как до появления мульти-фильтра.
      const addrOk = filters && filters.addressMatches
        ? (addr, s) => filters.addressMatches(addr, s)
        : (addr, s) => addr.toLowerCase().includes(String(s).toLowerCase());
      if (best && t.addressContains && !addrOk(best.address, t.addressContains)) {
        w.push(`Адрес «${best.address}» не подошёл под фильтр «${t.addressContains}»`);
      } else if (best && Array.isArray(t.addressIn) && filters && filters.addressInList && !filters.addressInList(best.address, t.addressIn)) {
        w.push(`Адрес «${best.address}» не из отмеченных в списке`);
      }
      if (best && t.current && !t.anyTime && !t.near && new Date(best.slot.startTime) > new Date(t.current)) {
        w.push('Найденное окошко позже текущей записи');
      }
      if (!best && r.rejected.length) {
        const why = {};
        for (const x of r.rejected) why[x.reason] = (why[x.reason] || 0) + 1;
        w.push('Окошки есть, но не подошли: ' + Object.entries(why).map(([k, v]) => `${k} (${v})`).join(', '));
      }
      if (best) {
        const sameDay = appts.filter((a) => a.startTime.slice(0, 10) === best.slot.startTime.slice(0, 10));
        if (sameDay.length) w.push(`В этот день уже есть записи: ${sameDay.length}`);
      }
      return w;
    }

    // Отчёт холостого прогона по списку целей list. byId и quiet — как у
    // adoptExisting: обычный прогон работает с целями раннера, пробный
    // (preview) — с копией.
    async function buildReport(list, byId, quiet) {
      const appts = await appointments();
      const items = [];
      for (const t of list) {
        if (!personOk(t)) {
          items.push({ targetId: t.id, title: t.title, would: null, waiting: true, warnings: [PERSON_MISMATCH], notes: [] });
          continue;
        }
        adoptExisting(t, appts, byId, quiet);
        if (byId[t.id].state === 'done') {
          items.push({ targetId: t.id, title: t.title, would: null, waiting: false, warnings: [], notes: [byId[t.id].note] });
          continue;
        }
        let r;
        try {
          r = await targets.search(t, { now: now(), appointments: appts, verifyAddresses: true });
        } catch (e) {
          // Холостой прогон не должен падать целиком из-за одной сбойной
          // цели — иначе человек не увидит отчёт по остальным целям и не
          // сможет ничего подтвердить. Сбой показываем как предупреждение.
          items.push({
            targetId: t.id, title: t.title, would: null, waiting: true,
            warnings: ['Проверка не выполнена: ' + (e && e.message)], notes: [],
          });
          continue;
        }
        // Запись без направления: личные коды врачей становятся известны только
        // после поиска (см. targets.js), поэтому уже существующую запись к
        // такому врачу ищем ещё раз сейчас, а не только перед поиском.
        if (t.scenario === 'bookSpeciality' && adoptExisting(t, appts, byId, quiet)) {
          if (byId[t.id].state === 'done') {
            items.push({ targetId: t.id, title: t.title, would: null, waiting: false, warnings: [], notes: [byId[t.id].note] });
            continue;
          }
          try { r = await targets.search(t, { now: now(), appointments: appts, verifyAddresses: true }); } catch (e) {
            items.push({ targetId: t.id, title: t.title, would: null, waiting: true, warnings: ['Проверка не выполнена: ' + (e && e.message)], notes: [] });
            continue;
          }
        }
        const best = r.candidates[0] || null;
        if (best && targets.precheck && !notifyOnly(t)) {
          let pc = null;
          try { pc = await targets.precheck(t, best); } catch (e) { pc = null; }
          if (pc && pc.blocked) {
            items.push({ targetId: t.id, title: t.title, would: null, waiting: false, blocked: true, warnings: [pc.message], notes: r.notes });
            continue;
          }
        }
        items.push({
          targetId: t.id, title: t.title,
          ...(notifyOnly(t) ? { notify: true } : {}),
          would: best ? { ...best.slot, address: best.address, ...(notifyOnly(t) && best.name ? { name: best.name } : {}) } : null,
          waiting: !best,
          paused: !best && !!r.paused,
          warnings: [...(r.addressWarnings || []), ...buildWarnings(t, best, r, appts)],
          notes: [...(r.notes || []), ...(r.info || [])],
        });
      }
      return { id: hash({ list, at: now() }), items, targetsHash: gateFingerprint(list) };
    }

    async function dryRun() {
      const report = await buildReport(state.list, state.byId, false);
      state.lastReport = report;
      return report;
    }

    // Изменить условия на ходу, шаг 1: холостой прогон по новым целям, пока
    // поиск идёт по старым. Цели раннера, подтверждение и состояние не
    // трогаем, событий не шлём: идущий поиск продолжается как шёл.
    async function preview(list) {
      const seq = state.changeSeq;
      const copy = list.map((t) => ({ ...t }));
      const byId = {};
      for (const t of copy) byId[t.id] = { state: 'idle', note: '' };
      const report = await buildReport(copy, byId, true);
      // Отпечаток считаем по тем целям, что пришли, а не по копии: прогон мог
      // перевести копию в перенос, а применяться будут исходные цели.
      const out = { ...report, targetsHash: gateFingerprint(list), preview: true };
      state.lastPreview = { report: out, list: list.map((t) => ({ ...t })), seq };
      return out;
    }

    // Изменить условия на ходу, шаг 2: подменить цели без остановки. Только
    // по отчёту последнего preview() и только если за это время поиск
    // ничего не записал и не перенёс: иначе условия собраны по старым
    // данным. Идущая проверка по старым целям прерывается (номер запуска
    // меняется), следующая проверка уже по новым, через обычный интервал.
    function replaceTargets(reportId) {
      const p = state.lastPreview;
      if (!p || p.report.id !== reportId) throw new Error('проверка новых условий устарела, проверьте их ещё раз');
      if (!state.running) {
        const e = new Error('поиск уже не идёт, запустите его заново');
        e.code = 'notRunning';
        throw e;
      }
      if (p.seq !== state.changeSeq) {
        const e = new Error('пока вы меняли условия, охотник записал или перенёс запись. Проверьте условия заново');
        e.code = 'changed';
        throw e;
      }
      state.lastPreview = null;
      runId++;
      timer.cancel();
      state.list = p.list.map((t) => ({ ...t }));
      state.byId = {};
      state.pending = {};
      state.verifyFailedKey = {};
      state.lastResult = {};
      state.notified = {};
      for (const t of state.list) state.byId[t.id] = { state: 'idle', note: '' };
      state.confirmed = gateFingerprint(state.list);
      state.lastReport = null;
      log('Условия поиска изменены, поиск продолжается');
      schedule();
      return { ok: true, targetsHash: state.confirmed };
    }

    function confirmDryRun(id) {
      if (!state.lastReport || state.lastReport.id !== id) throw new Error('отчёт устарел, повторите холостой прогон');
      // Подтверждение фиксируется по отпечатку целей на момент этого отчёта
      // (см. gateFingerprint) — снимок, который переживает последующие
      // мутации current/source/scenario из keepImproving.
      state.confirmed = state.lastReport.targetsHash;
    }

    async function start() {
      if (state.confirmed !== gateFingerprint(state.list)) throw new Error('сначала холостой прогон и подтверждение');
      runId++;
      state.pending = {};
      state.running = true;
      state.lastTickAt = now();
      state.lastCheckAt = 0; // в этом запуске проверок ещё не было
      // Точка отсчёта для обнаружения «протухания»: считаем именно от
      // старта, а не только от последней УДАЧНОЙ проверки — иначе если ни
      // одной успешной проверки так и не случится, stale не придёт никогда.
      state.lastOkAt = now();
      state.staleNotified = false;
      schedule();
    }

    function stop() {
      runId++;
      state.running = false;
      state.pending = {};
      timer.cancel();
    }

    function canContinue(id) {
      if (!state.running || id !== runId) return false;
      if (state.confirmed !== gateFingerprint(state.list)) {
        stop();
        emit('needDryRun', { message: 'цели изменились, нужен новый холостой прогон' });
        return false;
      }
      return true;
    }

    function schedule() {
      if (!state.running) return;
      const base = interval();
      // Небольшой джиттер (±20%), чтобы не долбить ЕМИАС строго по таймеру.
      // minIntervalMs — жёсткий пол ПОСЛЕ джиттера: даже нижняя граница
      // джиттера не должна увести фактическую задержку ниже 30 секунд.
      const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
      const id = runId;
      timer.schedule(Math.max(config.minIntervalMs, jittered), () => {
        if (canContinue(id)) return tick();
      });
    }

    // Три исхода targets.act(): успех (ok && verified) — цель выполнена;
    // «не смогли проверить» (ok && !verified, включая явный verifyFailed) —
    // мутация могла пройти, но подтвердить не удалось: цель НЕ помечаем
    // выполненной и на этом же слоте не повторяемся прямо на следующем
    // тике; отказ (!ok) — смотрим action.
    async function finish(t, cand, id) {
      const cancelled = { ok: false, verified: false, cancelled: true, message: 'поиск остановлен или изменён' };
      if (!canContinue(id)) return cancelled;
      if (!personOk(t)) return { ok: false, verified: false, message: PERSON_MISMATCH, action: null };
      const appts = await appointments();
      if (!canContinue(id)) return cancelled;
      // Уже отправленную запись нельзя отменить остановкой таймера:
      // её результат всё равно проверяем и сообщаем человеку.
      const res = await targets.act(t, cand, { now: now(), appointments: appts, canContinue: () => canContinue(id) });
      if (res.cancelled) return cancelled;

      // Запись могла измениться (в том числе «записано, но не проверено»).
      if (res.ok) state.changeSeq++;

      if (res.ok && res.verified) {
        // Время записи до переноса: обвязка показывает, на сколько стало
        // раньше. Берём до мутации keepImproving ниже; у новой записи его нет.
        const previous = String(t.scenario || '').startsWith('shift') ? (t.current || null) : null;
        state.byId[t.id] = { state: t.keepImproving ? 'improving' : 'done', note: res.message };
        delete state.verifyFailedKey[t.id];
        if (t.keepImproving && res.newAppointment) {
          t.current = res.newAppointment.startTime + '+03:00';
          const wasBookDoctor = t.scenario === 'bookDoctor' || t.scenario === 'bookSpeciality';
          t.source = { ...t.source, appointmentId: res.newAppointment.id, moId: res.newAppointment.lpuId || t.source.moId };
          if (wasBookDoctor) {
            // Как и bookLab → shiftLab: после первой успешной записи по направлению
            // цель становится переносом уже СВОЕЙ записи. lpuId и specialityName
            // берём из только что созданной записи (appointmentId уже выставлен
            // строкой выше) — они нужны переносу для описания цели.
            t.source = {
              ...t.source, lpuId: res.newAppointment.lpuId || t.source.lpuId,
              specialityName: (res.newAppointment.toDoctor && res.newAppointment.toDoctor.specialityName) || t.title,
            };
            t.scenario = 'shiftDoctor';
          } else if (t.scenario === 'bookLab') {
            t.scenario = 'shiftLab';
          } else if (t.scenario === 'bookLdp') {
            // referralId и ldpTypeId остаются в source — они нужны переносу.
            t.source = { ...t.source, lpuId: res.newAppointment.lpuId || t.source.lpuId };
            t.scenario = 'shiftLdp';
          }
        }
        // C1: current/source/scenario идут в событие как есть ПОСЛЕ возможной мутации
        // выше — раннер меняет их только у себя в памяти (state.list), а обвязка
        // (userscript) хранит цели отдельно в localStorage (cfg.targets). Без этих
        // полей в payload обвязка не может обновить сохранённую цель и после
        // перезагрузки/захвата другой вкладкой стартует по УСТАРЕВШИМ current/source —
        // gateFingerprint намеренно не замечает эту рассинхронизацию (см. выше), так что
        // дыру не поймать ни один гейт, только сама доставка актуальных полей.
        emit('booked', {
          targetId: t.id, title: t.title, slot: cand.slot, address: cand.address, message: res.message,
          current: t.current, source: t.source, scenario: t.scenario, previous,
        });
        return res;
      }

      if (res.ok && !res.verified) {
        // Не смогли подтвердить результат (verifyFailed или явное «готово,
        // но в списке не вижу») — не трогаем состояние цели и запоминаем
        // слот на VERIFY_FAILED_TTL_MS, чтобы не попытаться записаться на
        // него же ещё раз почти сразу; после истечения срока (или если
        // появится другой кандидат) попытка на этом слоте снова разрешена.
        state.verifyFailedKey[t.id] = { key: candidateKey(cand), expiresAt: now() + VERIFY_FAILED_TTL_MS };
        emit('found', { targetId: t.id, warning: res.message, slot: cand.slot, address: cand.address });
        return res;
      }

      // !res.ok — смотрим на action.
      if (res.action === 'stopTarget') {
        state.byId[t.id] = { state: 'stopped', note: res.message };
        emit('targetDone', { targetId: t.id, title: t.title, message: res.message });
      } else if (res.action === 'relogin') {
        emit('sessionLost', { message: res.message });
        return res;
      }
      // 'wait' | 'switchToShift' | 'retry' | null — обычный повтор на
      // следующем тике, состояние цели не меняем.
      emit('found', { targetId: t.id, warning: res.message, slot: cand.slot, address: cand.address });
      return res;
    }

    // Ответ пользователя на needConfirm (режим mode: 'confirm'). Раннер
    // может быть уже остановлен между needConfirm и ответом человека (или
    // намеренно, или из-за stop()) — в этом случае ничего в ЕМИАС не шлём,
    // старые заявки снимаются при stop(), чтобы не пережить перезапуск.
    async function answer(targetId, decision) {
      if (!state.running) return { ok: false, message: 'раннер остановлен, ответ не отправлен' };
      const p = state.pending[targetId];
      delete state.pending[targetId];
      if (!p) return { ok: false, message: 'решение уже не актуально' };
      if (decision !== 'book') {
        log(`${p.target.title}: вы пропустили это окошко`);
        return { ok: false };
      }
      return finish(p.target, p.candidate, runId);
    }

    async function tick() {
      const id = runId;
      if (!canContinue(id)) return;

      // Обнаружение сна компьютера/вкладки: если между тиками прошло сильно
      // больше, чем должно быть по расписанию, — это не «мы решили не
      // проверять», а комп/браузер были неактивны.
      const gap = now() - state.lastTickAt;
      if (state.lastTickAt && gap > interval() * config.sleepFactor) {
        emit('slept', { from: state.lastTickAt, to: now(), missed: Math.round(gap / interval()) });
      }
      state.lastTickAt = now();
      state.lastCheckAt = now();

      try {
        if (session.needsRefresh(config.refreshAt)) await session.refresh();
        if (!canContinue(id)) return;
        if (now() >= api.backoffUntil()) {
          const appts = await appointments();
          if (!canContinue(id)) return;
          // I4: потеря сессии не должна засчитываться как успешная проверка —
          // оба break targetsLoop ниже взводят этот флаг, и lastOkAt/
          // staleNotified обновляются только если сессия жива.
          let relogin = false;
          targetsLoop:
          for (const t of state.list) {
            if (!canContinue(id)) return;
            // C2: backoffUntil проверяли только один раз в начале tick() (выше) — но
            // targets.search() сам может нарваться на 429 ПОСЕРЕДИНЕ этого перебора
            // (например, у первой цели), и тогда без этой проверки раннер всё равно
            // продолжил бы дёргать ЕМИАС по остальным целям в том же тике.
            if (now() < api.backoffUntil()) break targetsLoop;
            const st = state.byId[t.id];
            // 'improving' — цель уже выполнена один раз, но keepImproving
            // просит продолжать искать более удобный слот, поэтому такую
            // цель не пропускаем, в отличие от 'done' и 'stopped'.
            if (st.state === 'done' || st.state === 'stopped') continue;
            if (state.pending[t.id]) continue; // ждём решения пользователя
            if (!personOk(t)) { state.byId[t.id] = { ...st, note: PERSON_MISMATCH }; continue; }

            // Запись по направлению могла появиться во время работы (в том
            // числе руками на сайте) — тогда переходим в перенос, а не ищем
            // новую запись по занятому направлению.
            if (adoptExisting(t, appts) && state.byId[t.id].state === 'done') continue;

            // Текущая запись уже скоро (или прошла) — переносить её некуда:
            // слоты раньше неё отсеет minLeadMs, а ЕМИАС на перенос начавшейся
            // записи отвечает ошибкой. Завершаем цель, а не долбим сайт.
            if (t.current && Date.parse(t.current) - now() < (t.minLeadMs || 0)) {
              const message = `запись на ${String(t.current).slice(0, 16).replace('T', ' ')} уже скоро или прошла, больше не переношу`;
              state.byId[t.id] = { state: 'done', note: message };
              emit('targetDone', { targetId: t.id, title: t.title, message });
              continue;
            }

            if (!canContinue(id)) return;
            const r = await targets.search(t, { now: now(), appointments: appts });
            if (!canContinue(id)) return;
            // Запись к такому врачу уже есть (узнали по личному коду врача из
            // этого поиска): не записываем повторно. Цель либо завершилась,
            // либо стала переносом этой записи и продолжит со следующего цикла.
            if (t.scenario === 'bookSpeciality' && adoptExisting(t, appts)) continue;

            if (r.action === 'stopTarget') {
              const message = (r.notes && r.notes.join('; ')) || 'цель остановлена';
              state.byId[t.id] = { state: 'stopped', note: message };
              // Та же реакция, что и на stopTarget из act() (см. finish()) —
              // кто следит только за событиями, должен узнать об остановке,
              // а не только по опросу status().
              emit('found', { targetId: t.id, warning: message, slot: null, address: null });
              emit('targetDone', { targetId: t.id, title: t.title, message });
              continue;
            }
            if (r.action === 'relogin') {
              relogin = true;
              emit('sessionLost', { message: (r.notes && r.notes.join('; ')) || 'потеряна сессия' });
              break targetsLoop; // сессия недействительна для всех целей сразу
            }

            if (!r.candidates.length) {
              const msg = (r.notes && r.notes.length) ? r.notes.join('; ') : NO_SLOTS;
              // Строка на каждую проверку: по ней видно, что поиск жив.
              // Пояснения про отсеянные кабинеты (r.info) сюда не идут.
              log(`${t.title}: ${msg}`);
              state.lastResult[t.id] = msg;
              continue;
            }
            delete state.lastResult[t.id];

            const cand = r.candidates[0];
            const key = candidateKey(cand);
            const vf = state.verifyFailedKey[t.id];
            if (vf) {
              if (now() < vf.expiresAt && vf.key === key) {
                log(`${t.title}: не смог проверить эту запись, в следующий раз попробую другое окошко`);
                continue;
              }
              // Либо срок истёк, либо появился другой кандидат — метка не актуальна.
              delete state.verifyFailedKey[t.id];
            }

            if (notifyOnly(t)) {
              const last = state.notified[t.id];
              const start = Date.parse(cand.slot.startTime);
              const when = cand.slot.startTime.slice(0, 16).replace('T', ' ');
              state.lastResult[t.id] = `свободно ${when}, запишитесь на сайте сами`;
              if (!last || (last.key !== key && (start < last.start || now() - last.at >= NOTIFY_REPEAT_MS))) {
                state.notified[t.id] = { key, start, at: now() };
                log(`${t.title}: свободно ${when}${cand.address ? ', ' + cand.address : ''}. Запишитесь на сайте сами`);
                emit('slotFound', { targetId: t.id, title: t.title, slot: cand.slot, address: cand.address, name: cand.name || null });
              }
              continue;
            }

            if (t.mode === 'confirm') {
              const expiresAt = now() + 60000;
              state.pending[t.id] = { target: t, candidate: cand, expiresAt };
              emit('needConfirm', { targetId: t.id, title: t.title, slot: cand.slot, address: cand.address, expiresAt });
              continue;
            }

            const res = await finish(t, cand, id);
            if (!canContinue(id)) return;
            if (res.action === 'relogin') { relogin = true; break targetsLoop; }
          }
          if (!canContinue(id)) return;
          if (!relogin) {
            state.lastOkAt = now();
            state.staleNotified = false;
          }
        }
      } catch (e) {
        if (!canContinue(id)) return;
        if (e && e.name === 'SessionError') emit('sessionLost', { message: e.message });
        else log('сбой проверки: ' + (e && e.message));
      }

      // Протухание: считаем от старта/последней удавшейся проверки. Как
      // только разрыв достиг трёх интервалов — сообщаем один раз и молчим
      // до следующей удачной проверки (staleNotified сбрасывается выше).
      if (now() - state.lastOkAt >= interval() * config.staleFactor && !state.staleNotified) {
        state.staleNotified = true;
        emit('stale', { since: state.lastOkAt });
      }

      for (const [id, p] of Object.entries(state.pending)) {
        if (now() > p.expiresAt) { delete state.pending[id]; log('ответа не было, окошко пропущено'); }
      }

      schedule();
    }

    function status() {
      return {
        running: state.running,
        confirmed: state.confirmed === gateFingerprint(state.list),
        lastTickAt: state.lastTickAt,
        lastCheckAt: state.lastCheckAt,
        lastOkAt: state.lastOkAt,
        sessionRefreshedAt: session.refreshedAt,
        targets: state.list.map((t) => ({ id: t.id, title: t.title, current: t.current || null, ...state.byId[t.id], lastResult: state.lastResult[t.id] || null })),
        pending: Object.keys(state.pending),
      };
    }

    // Единая вкладка: у самого core/runner.js в зависимостях фабрики нет
    // ничего для межвкладочной координации (BroadcastChannel/локальная
    // блокировка и т.п. — их нет в списке Consumes этой задачи), поэтому
    // фактический выбор «лидера» среди вкладок браузера — забота обвязки
    // вне core/. Здесь — точка расширения: с точки зрения одного экземпляра
    // раннера он всегда лидер.
    function onLeadership(fn) {
      state.leadershipHandlers.push(fn);
      fn(true);
      return () => { state.leadershipHandlers = state.leadershipHandlers.filter((f) => f !== fn); };
    }

    return { setTargets, dryRun, preview, replaceTargets, confirmDryRun, start, stop, tick, answer, status, onLeadership };
  }

  const api = { createRunner };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- core/index.js ---- */
// core/index.js — сборка всех модулей ядра (util, errors, filters, session,
// api, discover, targets, runner) в единый объект EmiasHunter, плюс события
// и координация «одна активная вкладка» поверх channel.
//
// Важно: в отличие от остальных модулей ядра, этот файл не подключает своих
// соседей напрямую через модульную систему Node — так собранный userscript
// (dist/*.user.js) остался бы с таким подключением внутри, а тест сборки
// (Task 1) явно это запрещает. Вместо этого create() принимает соседей через
// параметр modules — плоский объект со всеми фабриками (createUtil,
// createErrors, ..., createRunner). Если modules не передан, берём
// globalThis.EmiasCore: именно туда каждый core/*.js в браузерной сборке
// кладёт себя через `Object.assign(root.EmiasCore, api)`, и после склейки
// всех файлов в одну IIFE (scripts/build.js) там уже лежит ровно тот же набор
// фабрик. В тестах modules собирают явно, каждый сосед по отдельности, — так
// ядро остаётся без прямого подключения модулей, а тест рабочим.
(function (root) {
  'use strict';

  // Нижняя граница интервала проверок — 30 секунд. Это жёсткий пол: даже
  // если снаружи передадут config с меньшими slowMs/minIntervalMs (случайно
  // или по недосмотру), фактический интервал раннера ниже этого порога не
  // опустится — чтобы не долбить ЕМИАС слишком часто.
  const MIN_INTERVAL_MS = 30000;

  // Раз в столько шлём в channel heartbeat работающей вкладки — см.
  // createSharedTimer ниже и Task 12c.
  const ALIVE_INTERVAL_MS = 20000;

  // identityFromStorage() не смогла определить полис и/или дату рождения —
  // ни через idToken/policy/list, ни явным opts.identity. Отдельное имя (как
  // SessionError в core/api.js) даёт userscript/ui-dom.js отличить этот
  // случай от настоящей потери сессии: там нужно другое, не вводящее в
  // заблуждение объяснение (см. Task после review бага с датой рождения).
  class IdentityError extends Error {
    constructor(message) {
      super(message);
      this.name = 'IdentityError';
    }
  }

  // Настоящий timer (что в браузере — воркер с единственным setTimeout
  // внутри, что в тестовой заглушке) держит только ОДНО отложенное
  // срабатывание одновременно — ровно то, что нужно раннеру: тики идут
  // строго по одному, и schedule()/cancel() раннера рассчитаны именно на
  // это. Но пока экземпляр работает, параллельно нужен ещё и независимый
  // периодический heartbeat (раз в ALIVE_INTERVAL_MS, что бы ни было
  // настроено раннеру в slowMs) — двум одновременным потребителям одного
  // и того же timer.schedule() просто наступить друг другу на pending-
  // колбэк нельзя. createSharedTimer делит единственный слот настоящего
  // timer между двумя логическими под-таймерами: tick — разовое
  // срабатывание, интерфейс которого (schedule/cancel) отдаём раннеру
  // взамен настоящего timer как есть; alive — периодическое, включается и
  // выключается самим core/index.js. В любой момент настоящий timer взведён
  // на ближайшее из двух отложенных срабатываний; сработав, будим все
  // под-таймеры, чьё время пришло, и переармируем.
  function createSharedTimer(realTimer, now) {
    const slots = { tick: null, alive: null }; // { fn, dueAt, everyMs (0 = разовый) }
    // Время (в шкале now()), на которое сейчас взведён настоящий timer — а
    // не заново считанный now() в момент срабатывания. В браузере разницы
    // почти нет (настоящее время и так успело дойти до dueAt), а вот в
    // тестах now() обычно фиксированная функция (время не «идёт» само по
    // себе, timer.schedule()/cancel() — просто заглушка с очередью
    // колбэков) — сверяться с повторным now() там было бы неверно: заново
    // считанное now() всегда останется МЕНЬШЕ dueAt, и ни один под-таймер
    // никогда не считался бы наступившим.
    let armedAt = null;

    function armSoonest() {
      let soonest = null;
      for (const key of Object.keys(slots)) {
        const s = slots[key];
        if (s && (soonest === null || s.dueAt < soonest)) soonest = s.dueAt;
      }
      // Сначала снимаем прежнее отложенное срабатывание, потом (если есть
      // что ждать) взводим новое — ровно ОДНО пере-взведение настоящего
      // timer на вызов armSoonest(), а не «ещё один поверх старого». Само
      // по себе schedule() настоящего Worker-таймера тоже заменяет
      // предыдущий отложенный вызов, но так это верно и для простых
      // тестовых заглушек timer (очередь без автозамены).
      realTimer.cancel();
      if (soonest === null) { armedAt = null; return; }
      armedAt = soonest;
      realTimer.schedule(Math.max(0, soonest - now()), onFire);
    }

    function onFire() {
      const t = armedAt === null ? now() : armedAt;
      for (const key of Object.keys(slots)) {
        const s = slots[key];
        if (!s || s.dueAt > t) continue;
        slots[key] = s.everyMs ? { ...s, dueAt: t + s.everyMs } : null;
        s.fn();
      }
      armSoonest();
    }

    return {
      tick: {
        schedule(ms, fn) { slots.tick = { fn, dueAt: now() + ms, everyMs: 0 }; armSoonest(); },
        cancel() { slots.tick = null; armSoonest(); },
      },
      startAlive(fn) { slots.alive = { fn, dueAt: now() + ALIVE_INTERVAL_MS, everyMs: ALIVE_INTERVAL_MS }; armSoonest(); },
      stopAlive() { slots.alive = null; armSoonest(); },
    };
  }

  function create({ storage, fetch, now = Date.now, timer, channel = null, config = {}, modules, instanceId } = {}) {
    const M = modules || root.EmiasCore;
    if (!M) {
      throw new Error('core/index.js: не переданы модули ядра (modules) и globalThis.EmiasCore недоступен');
    }

    const util = M.createUtil();
    const errors = M.createErrors();
    const filters = M.createFilters(util);
    const session = M.createSession({ storage, fetch, now });
    const api = M.createApi({ session, errors, fetch, now });
    const discover = M.createDiscover({ api, today: () => util.mskDate(new Date(now())) });
    const targets = M.createTargets({ api, filters, util });

    // Простая шина событий: подписка по типу события ('log', 'found',
    // 'booked', 'needConfirm', 'sessionLost', 'stale', 'slept', 'standby', ...)
    // и подписка на всё сразу через '*'.
    const listeners = {};
    const emit = (type, payload) => {
      for (const fn of listeners[type] || []) fn(payload);
      for (const fn of listeners['*'] || []) fn({ type, payload });
    };

    const safeConfig = { slowMs: 30000, minIntervalMs: 30000, refreshAt: 0.6, sleepFactor: 3, staleFactor: 3, ...config };
    // Жёсткий пол применяем уже ПОСЛЕ разворачивания пользовательского config —
    // runner.js берёт Math.max(minIntervalMs, slowMs), поэтому если оба поля
    // занижены одновременно, пол внутри runner.js не спасёт.
    safeConfig.minIntervalMs = Math.max(MIN_INTERVAL_MS, safeConfig.minIntervalMs);
    safeConfig.slowMs = Math.max(MIN_INTERVAL_MS, safeConfig.slowMs);

    // Heartbeat нужен только когда координация вообще включена (есть
    // channel) — без него делить слот timer не с кем, раннер получает
    // настоящий timer как есть.
    const sharedTimer = channel ? createSharedTimer(timer, now) : null;
    // filters нужен раннеру для страховочного предупреждения «адрес не подошёл
    // под фильтр» с теми же правилами мульти-фильтра, что и в targets.search().
    // Для кого ищем: null — сам вошедший человек, иначе ключ другого человека
    // из аккаунта (последние 4 цифры полиса и дата рождения, см. usePerson).
    let currentPerson = null;
    let baseIdentity = null;
    const runner = M.createRunner({ targets, api, session, timer: sharedTimer ? sharedTimer.tick : timer, now, emit, config: safeConfig, filters,
      currentPerson: () => currentPerson });

    // «Одна активная вкладка». Идентификатор экземпляра — по умолчанию
    // случайный (можно задать явно через instanceId — понадобилось тестам,
    // где важен детерминированный порядок арбитража). Побеждает БОЛЬШИЙ
    // идентификатор, а не тот, кто стартовал последним: при асинхронной
    // доставке (настоящий BroadcastChannel именно такой) сравнение «кто
    // последний» не работает — при одновременном старте обе вкладки могут
    // одновременно оказаться running и обе получить чужой claim, и тогда обе
    // остановились бы, если бы правило было «останавливаюсь при любом чужом
    // claim». Вместо этого:
    //  - если я сейчас работаю и получил claim с БОЛЬШИМ id — я проиграл,
    //    останавливаюсь и сообщаю об этом событием standby;
    //  - если я сейчас работаю и получил claim с МЕНЬШИМ id — я не
    //    останавливаюсь, а рассылаю свой claim ещё раз, чтобы тот экземпляр
    //    увидел больший id и остановился сам (без этого при одновременном
    //    старте могли бы остаться работающими оба);
    //  - если я сейчас не работаю — не реагирую вовсе (в т.ч. не отвечаю
    //    своим claim), иначе неработающие вкладки бы бесконечно перекидывались
    //    сообщениями между собой.
    // Если channel не передан (например, тесты или окружение без
    // BroadcastChannel), считаем себя единственными и координацию не включаем.
    const myId = instanceId || Math.random().toString(36).slice(2);

    // Heartbeat лидера (Task 12c): пока эта вкладка активно работает, она
    // раз в ALIVE_INTERVAL_MS шлёт { type: 'alive', from: myId } — самому
    // сообщению ни на что, кроме отметки времени у чужих вкладок, влиять не
    // положено (обработчик claim ниже не меняется). leaderSeenAtTs — время
    // последнего чужого alive ИЛИ claim; без channel координации нет вовсе,
    // и leaderSeenAt() всегда отдаёт 0. Используется в userscript/ui-dom.js:
    // standby-вкладка запускает дорогой startFromSavedConfig() только если
    // давно ничего не слышала от лидера, а не раз в минуту вслепую.
    let leaderSeenAtTs = 0;
    function sendAlive() {
      // Раннер мог остановиться сам (например, needDryRun на тике) в обход
      // stop()/арбитража — в этом случае heartbeat самоликвидируется, а не
      // продолжает выдавать вкладку за лидера, который на деле не работает.
      if (!runner.status().running) { sharedTimer.stopAlive(); return; }
      channel.postMessage({ type: 'alive', from: myId });
    }
    function startAlive() { if (sharedTimer) sharedTimer.startAlive(sendAlive); }
    function stopAlive() { if (sharedTimer) sharedTimer.stopAlive(); }

    if (channel) {
      channel.onmessage = (msg) => {
        const m = msg && msg.data ? msg.data : msg;
        if (!m || m.from === myId) return;
        // И alive, и claim от чужой вкладки означают «лидер сейчас жив» —
        // это ЕДИНСТВЕННОЕ, на что влияет alive; арбитраж по claim ниже
        // остаётся прежним.
        if (m.type === 'alive' || m.type === 'claim') leaderSeenAtTs = now();
        if (m.type !== 'claim') return;
        if (!runner.status().running) return;
        if (m.from > myId) {
          runner.stop();
          stopAlive();
          emit('standby', { by: m.from });
        } else if (m.from < myId) {
          channel.postMessage({ type: 'claim', from: myId });
        }
      };
    }

    // Настоящий idToken ЕМИАС даты рождения не содержит (проверено на живой
    // вкладке 2026-09-24: поля jti, exp, ua_ver, trusted, iat, sub, aud, amr,
    // sid, iss, ua_id, FirstName — birthdate/birth_date среди них нет).
    // Полис при этом в хранилище есть (persist:persist.persistOmsNumber).
    // Сам сайт берёт дату рождения из ответа GET /api-eip/v2/policy/list —
    // если её не нашлось в idToken, спрашиваем тот же список и берём дату из
    // полиса, чей omsNumber совпал с persistOmsNumber (в ответе может быть
    // несколько полисов, например старый и текущий). Дату рождения нигде не
    // сохраняем — она живёт только в session.identity() (в памяти), как и
    // раньше для явно введённой.
    async function birthFromPolicyList(oms) {
      if (!oms) return null; // сверять не с чем — не обращаемся вообще
      const r = await api.get('v2/policy/list');
      if (!r.ok || !r.json) return null;
      const policies = (r.json.payload && r.json.payload.policies) || [];
      const mine = policies.find((p) => p && p.omsNumber === oms);
      return (mine && String(mine.birthDate || '').slice(0, 10)) || null;
    }

    // Полис и дату рождения предпочтительно передают явно (opts.identity) —
    // например, их вводит пользователь в интерфейсе. Если их нет, пробуем
    // угадать из хранилища сайта, а если даты там нет — из policy/list; любая
    // ошибка разбора здесь не должна валить init() — просто вернём null и
    // вызывающий код попросит ввести их. Ошибка сессии (SessionError из
    // api.get) наоборот НЕ гасится — это не «не нашли данные», а настоящая
    // потеря входа, и она должна дойти до вызывающего кода как есть.
    async function identityFromStorage() {
      let oms = null;
      try { oms = JSON.parse(JSON.parse(storage.getItem('persist:persist')).persistOmsNumber); } catch (e) { oms = null; }
      let birth = null;
      try {
        const t = JSON.parse(JSON.parse(storage.getItem('persist:sessionAuth')).idToken);
        const payload = JSON.parse(decodeURIComponent(escape(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))));
        birth = (payload.birthdate || payload.birth_date || '').slice(0, 10) || null;
      } catch (e) { birth = null; }
      if (!birth) birth = await birthFromPolicyList(oms);
      return { oms, birth };
    }

    // Залогинен ли сам сайт. После выхода ЕМИАС стирает токены и полис, но
    // наша копия токенов (emiasSlotHunter:auth) остаётся и session.read() её
    // принимает — без этой проверки человек видел бы «не нашла полис» вместо
    // «войдите».
    function siteLoggedIn() {
      try { return !!JSON.parse(JSON.parse(storage.getItem('persist:sessionAuth')).accessToken); } catch (e) { return false; }
    }

    async function init(opts = {}) {
      // Бросает понятную ошибку, если входа в ЕМИАС нет вовсе — не глотаем.
      session.read();
      if (!opts.identity && !siteLoggedIn()) throw new Error('нет входа в ЕМИАС: войдите на сайте и попробуйте снова');
      const id = opts.identity || await identityFromStorage();
      if (!id.oms || !id.birth) {
        throw new IdentityError('не удалось определить полис и дату рождения. Откройте раздел «Записи» на сайте и попробуйте снова');
      }
      session.setIdentity(id);
      // init() всегда возвращает охотника к тому, кто вошёл на сайт; другого
      // человека обвязка выбирает заново через usePerson().
      baseIdentity = { oms: id.oms, birth: id.birth };
      currentPerson = null;
      return { ok: true };
    }

    /* ---- для кого ищем: люди, прикреплённые к аккаунту ----
       ЕМИАС отдаёт в v2/policy/list все полисы аккаунта (свой, детей и т. п.)
       с датами рождения, а искать и записывать по ним можно тем же входом:
       полис и дата рождения уходят в теле каждого запроса. Идею и первую
       версию предложил userspoon (PR #17). Чтобы в настройках не лежал
       полный номер чужого полиса, человека запоминаем по последним 4 цифрам
       и дате рождения, а полный номер каждый раз берём из ответа ЕМИАС. */
    const personKey = (oms, birth) => String(oms).slice(-4) + '|' + String(birth).slice(0, 10);
    const personLabel = (oms, birth) => `полис …${String(oms).slice(-4)} · ${String(birth).slice(0, 10).split('-').reverse().join('.')}`;

    async function accountPolicies() {
      const r = await api.get('v2/policy/list');
      if (!r.ok || !r.json) throw new Error((r.explained && r.explained.message) || 'ЕМИАС не отдал список полисов');
      const list = (r.json.payload && r.json.payload.policies) || [];
      return list
        .map((p) => ({ oms: p && p.omsNumber != null ? String(p.omsNumber) : '', birth: String((p && p.birthDate) || '').slice(0, 10) }))
        .filter((p) => p.oms && /^\d{4}-\d{2}-\d{2}$/.test(p.birth));
    }

    async function listPeople() {
      const own = baseIdentity && baseIdentity.oms;
      const out = [];
      for (const p of await accountPolicies()) {
        const key = personKey(p.oms, p.birth);
        if (out.some((x) => x.key === key)) continue;
        out.push({ key, self: p.oms === own, label: personLabel(p.oms, p.birth) });
      }
      // Себя ставим первым: «вы» — привычная точка отсчёта.
      return out.sort((a, b) => (b.self ? 1 : 0) - (a.self ? 1 : 0));
    }

    // key null (или ключ самого вошедшего) — искать для себя.
    async function usePerson(key) {
      if (!baseIdentity) throw new Error('сначала нужен вход в ЕМИАС');
      if (!key || key === personKey(baseIdentity.oms, baseIdentity.birth)) {
        session.setIdentity(baseIdentity);
        currentPerson = null;
        return { self: true };
      }
      // Один и тот же полис ЕМИАС может прислать дважды — это не повод путаться.
      const found = [...new Map((await accountPolicies())
        .filter((p) => personKey(p.oms, p.birth) === key).map((p) => [p.oms, p])).values()];
      if (found.length !== 1) {
        throw new Error(found.length
          ? 'В аккаунте несколько полисов с такими цифрами и датой рождения. Выберите, для кого искать, заново'
          : 'Человека, для которого шёл поиск, больше нет в аккаунте ЕМИАС. Выберите, для кого искать, заново');
      }
      session.setIdentity({ oms: found[0].oms, birth: found[0].birth });
      currentPerson = key;
      return { self: false, label: personLabel(found[0].oms, found[0].birth) };
    }

    // Список целей нормализуем перед передачей раннеру: keepImproving по
    // умолчанию включён (искать более удобный слот и после первой удачной
    // записи/переноса), кроме bookReferral — этот сценарий в v0.1 не
    // поддержан целиком (см. targets.js), «улучшать» там нечего. Явное
    // keepImproving: false в цели отключает поведение.
    function normalizeTarget(t) {
      return { ...t, keepImproving: t.keepImproving !== false && t.scenario !== 'bookReferral' };
    }

    return {
      init,
      discover: () => discover.list(),
      // Адреса для «Где» → «выбрать из списка» (см. targets.addresses).
      addresses: (target) => targets.addresses(target, now()),
      // Врачи для «врач» → «выбрать из списка» (см. targets.doctors).
      doctors: (target) => targets.doctors(target, now()),
      // Запись к врачу без направления: список специальностей и цели визита.
      specialities: () => discover.specialities(),
      specialityPurposes: (option) => discover.purposes(option),
      listPeople: () => listPeople(),
      usePerson: (key) => usePerson(key),
      currentPerson: () => currentPerson,
      setTargets: (list) => runner.setTargets(list.map(normalizeTarget)),
      dryRun: () => runner.dryRun(),
      // Изменить условия, не останавливая поиск: см. preview/replaceTargets в core/runner.js.
      previewTargets: (list) => runner.preview(list.map(normalizeTarget)),
      replaceTargets: (reportId) => runner.replaceTargets(reportId),
      confirmDryRun: (id) => runner.confirmDryRun(id),
      start: async () => {
        // Гейт холостого прогона проверяем ПЕРВЫМ: если runner.start() бросит
        // (прогон не подтверждён), claim в channel вообще не уходит — иначе
        // неудачная попытка старта во второй вкладке останавливала бы первую,
        // которая работает легитимно.
        await runner.start();
        if (channel) {
          channel.postMessage({ type: 'claim', from: myId });
          startAlive();
        }
        return { ok: true };
      },
      stop: () => { stopAlive(); return runner.stop(); },
      answer: (targetId, decision) => runner.answer(targetId, decision),
      status: () => runner.status(),
      leaderSeenAt: () => leaderSeenAtTs,
      on: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- userscript/ui-state.js ---- */
// userscript/ui-state.js — чистая логика мастера настройки (без DOM)
(function (root) {
  'use strict';

  const KEY = 'emiasSlotHunter:config';
  const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

  // Цели визита для направления к врачу с needPurpose: true — сняты с сайта
  // emias.info 2026-09-24 (см. capture-2026-09-24-referral-doctor.md), это
  // единственные два варианта, которые сайт реально предложил для направления
  // к эндокринологу. 'unwell' — вариант по умолчанию.
  const INQUIRY_PURPOSES = {
    unwell: { inquiryPurposeId: 61, inquiryPurposeCode: 251, title: 'Плохое самочувствие или боль' },
    documents: { inquiryPurposeId: 63, inquiryPurposeCode: 255, title: 'Оформление документов' },
  };

  function createUiState() {
    const human = (iso) => {
      if (!iso) return '';
      const d = iso.slice(0, 10).split('-');
      return `${Number(d[2])} ${MONTHS[Number(d[1]) - 1]}, ${iso.slice(11, 16)}`;
    };
    const stripCampus = (addr) => String(addr || '').replace(/,\s*к\.\s*\d+.*$/i, '').trim();
    const dayHuman = (ymd) => { const d = String(ymd).split('-'); return `${Number(d[2])} ${MONTHS[Number(d[1]) - 1]}`; };

    function buildTarget(option, form) {
      // form.when — три взаимоисключающих варианта:
      //  - 'earlier': раньше текущей записи, день любой (onlyDay=null, anyTime=false);
      //  - 'sameDayEarlier': в тот же день, что текущая запись, но раньше неё
      //    (onlyDay = день текущей записи, anyTime=false; человек день не вводит);
      //  - 'onlyDay' (синоним 'anyTimeOnDay'): в выбранный человеком день, любое время
      //    (onlyDay = form.day, anyTime=true) — независимо от того, раньше или позже
      //    текущей записи выбранный день, иначе цель молча никогда ничего не находит.
      const currentDay = option.current ? String(option.current).slice(0, 10) : null;
      let onlyDay = null;
      let anyTime = false;
      if (form.when === 'sameDayEarlier') {
        onlyDay = currentDay;
      } else if (form.when === 'onlyDay' || form.when === 'anyTimeOnDay') {
        onlyDay = form.day || null;
        anyTime = true;
      } else if (form.when === 'range') {
        // Диапазон с датами у переноса — перенести в эти дни, даже если они
        // позже текущей записи; иначе при датах после неё охотник молча не
        // нашёл бы ничего. Диапазон только по времени — как раньше, «раньше
        // текущей записи», но в это время. Для новой записи anyTime ни на что
        // не влияет.
        anyTime = !!option.current && !!(form.dateFrom || form.dateTo);
      }

      const deadline = option.deadline || null;
      // Искать за пределами срока действия направления бессмысленно — если человек
      // задал dateTo позже deadline (или deadline вообще не знал), обрезаем по deadline.
      // Диапазон дат есть только у «как можно раньше»: у «выбранного дня» и
      // «того же дня» день уже задан, а скрытые старые даты из формы не должны
      // молча отсекать слоты этого дня.
      const useDates = !onlyDay;
      const dateTo = !useDates || !form.dateTo ? null : (deadline && deadline < form.dateTo ? deadline : form.dateTo);

      return {
        id: option.id, scenario: option.scenario, title: option.title, source: option.source,
        current: option.current || null,
        onlyDay,
        anyTime,
        dateFrom: (useDates && form.dateFrom) || null,
        dateTo,
        deadline,
        timeFrom: form.timeFrom || null,
        timeTo: form.timeTo || null,
        // Дни недели, в которые удобно (0 — пн … 6 — вс). Все или ни одного —
        // значит, без ограничения, и поля в цели нет.
        ...(Array.isArray(form.weekdays) && form.weekdays.length > 0 && form.weekdays.length < 7
          ? { weekdays: [...new Set(form.weekdays.map(Number))].sort((a, b) => a - b) } : {}),
        // Своё время у каждого дня недели (normalizeForm кладёт его, только
        // если у отмеченных дней оно разное; одинаковое — в timeFrom/timeTo).
        ...(form.dayTimes && Object.keys(form.dayTimes).length ? { dayTimes: cloneDayTimes(form.dayTimes) } : {}),
        addressContains: form.where === 'sameCampus' ? stripCampus(option.address)
          : form.where === 'contains' ? (form.addressContains || null) : null,
        // Адреса, отмеченные галочками в списке из ЕМИАС: сравниваются целиком.
        ...(form.where === 'pick' ? { addressIn: [...new Set((form.addrPick || []).map((a) => String(a).trim()).filter(Boolean))] } : {}),
        prefer: form.preferUntil ? { until: form.preferUntil, timeTo: form.preferTimeTo || null } : null,
        near: form.nearStart && form.nearEnd ? { start: form.nearStart, end: form.nearEnd } : null,
        // Запас на дорогу между записями — всегда (см. travelOk в core/filters.js):
        // галку в мастере убрали, снимать её смысла нет.
        respectTravel: true,
        doctorContains: (form.doctorContains || '').trim() || null,
        // Врачи, отмеченные галочками в списке из ЕМИАС: номер врача и ФИО.
        ...(form.doctor === 'pick' ? { doctorIn: cleanDoctors(form.docPick) } : {}),
        travelMs: 60 * 60000,
        minLeadMs: 2 * 60 * 60000,
        // По умолчанию после первой записи останавливаемся: время приёма не
        // должно неожиданно «уезжать». «Искать ещё раньше» — явный выбор.
        keepImproving: option.scenario !== 'bookReferral' && form.afterBooking === 'improve',
        // Без направления охотник только сообщает о свободном окошке:
        // перед записью ЕМИАС спрашивает о самочувствии, отвечает человек.
        mode: option.scenario === 'bookSpeciality' ? 'notify' : form.mode === 'confirm' ? 'confirm' : 'auto',
        purpose: option.scenario === 'bookSpeciality' ? specialityPurpose(option, form)
          : (option.source && option.source.needPurpose) ? (() => {
            const chosen = INQUIRY_PURPOSES[form.purpose === 'documents' ? 'documents' : 'unwell'];
            return { inquiryPurposeId: chosen.inquiryPurposeId, inquiryPurposeCode: chosen.inquiryPurposeCode };
          })() : null,
      };
    }

    // Цель визита для записи без направления: из списка, который мастер
    // получил от ЕМИАС (option.purposes), по умолчанию первая.
    function specialityPurpose(option, form) {
      const list = Array.isArray(option.purposes) ? option.purposes : [];
      const chosen = list.find((p) => String(p.inquiryPurposeId) === String(form.specPurposeId)) || list[0];
      if (!chosen) return null;
      return {
        inquiryPurposeId: chosen.inquiryPurposeId, inquiryPurposeCode: chosen.inquiryPurposeCode, title: chosen.title,
        allowed: chosen.allowed || [], lpuTypeIds: chosen.lpuTypeIds || [],
      };
    }

    function purposeTitle(purpose) {
      if (purpose.title) return purpose.title;
      const found = Object.values(INQUIRY_PURPOSES).find((p) => p.inquiryPurposeId === purpose.inquiryPurposeId);
      return found ? found.title : 'выбрана';
    }

    // «кроме вт» или «только пн, ср»: что короче.
    const WD_SHORT = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];

    // Время одной строкой: «10:00–14:00», «до 11:00», «после 18:00» и
    // «после 18:00 или до 9:00» (с позже до: до и после работы).
    function timeText(x, y) {
      if (x && y) return x > y ? `после ${x} или до ${y}` : `${x}–${y}`;
      if (x) return 'после ' + x;
      if (y) return 'до ' + y;
      return '';
    }
    const cloneDayTimes = (dt) => {
      const out = {};
      for (const [k, v] of Object.entries(dt || {})) out[String(k)] = { from: (v && v.from) || '', to: (v && v.to) || '' };
      return out;
    };
    // Строки «часы по дням» мастера: отмечен ли день и его время. Своё время
    // дня (form.dayTimes) или, если его нет, общее (form.timeFrom/timeTo).
    function dayRows(form) {
      const f = form || {};
      const on = Array.isArray(f.weekdays) && f.weekdays.length ? f.weekdays.map(Number) : [0, 1, 2, 3, 4, 5, 6];
      return [0, 1, 2, 3, 4, 5, 6].map((i) => {
        const own = f.dayTimes && f.dayTimes[String(i)];
        return { on: on.includes(i), from: own ? own.from || '' : f.timeFrom || '', to: own ? own.to || '' : f.timeTo || '' };
      });
    }
    // Кнопки времени мастера: одно время у всех отмеченных дней.
    const TIME_CHIPS = [
      ['any', 'любое', '', ''],
      ['morning', 'утром', '', '12:00'],
      ['day', 'днём', '12:00', '18:00'],
      ['evening', 'вечером', '18:00', ''],
    ];
    // Какая кнопка времени нажата. «Своё…», если его выбрали явно
    // (form.timeChip) или время не совпадает ни с одной готовой кнопкой.
    function timeChipOf(form) {
      const f = form || {};
      if (f.timeChip === 'own') return 'own';
      const c = TIME_CHIPS.find(([, , a, b]) => (f.timeFrom || '') === a && (f.timeTo || '') === b);
      return c ? c[0] : 'own';
    }
    // «пн до 11:00; ср после 18:00; чт, пт в любое время»: дни с одинаковым
    // временем вместе, в порядке недели.
    function dayTimesText(dayTimes, weekdays) {
      const days = Array.isArray(weekdays) && weekdays.length ? weekdays.map(Number) : [0, 1, 2, 3, 4, 5, 6];
      const groups = [];
      for (const i of [...new Set(days)].sort((a, b) => a - b)) {
        const v = (dayTimes && dayTimes[String(i)]) || {};
        const text = timeText(v.from, v.to) || 'в любое время';
        const g = groups.find((x) => x.text === text);
        if (g) g.days.push(WD_SHORT[i]); else groups.push({ text, days: [WD_SHORT[i]] });
      }
      return groups.map((g) => `${g.days.join(', ')} ${g.text}`).join('; ');
    }
    // Отмеченные врачи без повторов: { id, name }.
    function cleanDoctors(list) {
      const out = [];
      for (const d of list || []) {
        if (!d || (d.id == null && !d.name)) continue;
        const id = d.id != null ? String(d.id) : null;
        if (id && out.some((x) => x.id === id)) continue;
        out.push({ id, name: String(d.name || '').trim() });
      }
      return out;
    }
    // Врачи из списка для описания: один-два по фамилиям, больше числом.
    function doctorInText(list) {
      const a = (list || []).map((d) => d && d.name).filter(Boolean);
      const n = (list || []).length;
      if (!n) return 'врач: не выбран';
      if (n <= 2 && a.length === n) return (n === 1 ? 'к врачу ' : 'к врачам ') + a.join(' или ');
      return `к ${n} ${plural(n, ['врачу', 'врачам', 'врачам'])} из списка`;
    }
    // Адреса из списка для описания: один-два по именам, больше числом.
    function addressInText(list) {
      const a = (list || []).filter(Boolean);
      if (!a.length) return 'адрес: не выбран';
      if (a.length <= 2) return 'адрес: ' + a.join(' или ');
      return `по ${a.length} ${plural(a.length, ['адресу', 'адресам', 'адресам'])} из списка`;
    }
    function weekdaysText(list) {
      const on = [...new Set(list.map(Number))].filter((i) => i >= 0 && i < 7).sort((a, b) => a - b);
      const off = [0, 1, 2, 3, 4, 5, 6].filter((i) => !on.includes(i));
      if (on.join() === '0,1,2,3,4') return 'по будням';
      if (on.join() === '5,6') return 'по выходным';
      return off.length <= on.length ? 'кроме ' + off.map((i) => WD_SHORT[i]).join(', ') : 'только ' + on.map((i) => WD_SHORT[i]).join(', ');
    }

    function describeTarget(t) {
      const parts = [];
      if (t.near) parts.push(`подгоняю ближе к ${human(t.near.start)}–${String(t.near.end).slice(11, 16)}`);
      // «Любое время» здесь значило «даже позже текущей записи» и спорило с
      // ограничением по времени ниже («любое время 4 декабря, время после
      // 13:00»). День называем отдельно, «любое время» — только без часов.
      else if (t.onlyDay && t.anyTime) parts.push(t.timeFrom || t.timeTo ? dayHuman(t.onlyDay) : `${dayHuman(t.onlyDay)}, любое время`);
      else if (t.onlyDay && t.current) parts.push(`${dayHuman(t.onlyDay)}, раньше ${human(t.current)}`);
      else if (t.anyTime && t.current) parts.push('перенесу в выбранные даты');
      else if (t.onlyDay) parts.push(`только ${dayHuman(t.onlyDay)}`);
      else if (t.current) parts.push(`раньше ${human(t.current)}`);

      // Если день не зафиксирован onlyDay, называем период поиска — иначе цель
      // без текущей записи (запись по направлению) не говорит о датах ничего.
      // Для bookDoctor и bookLdp дата уже называется в head ниже («…по направлению до …»).
      const byReferral = t.scenario === 'bookDoctor' || t.scenario === 'bookLdp';
      if (!t.onlyDay && !byReferral) {
        const last = t.dateTo || t.deadline || null;
        if (t.dateFrom && last) parts.push(`с ${dayHuman(t.dateFrom)} по ${dayHuman(last)}`);
        else if (t.dateFrom) parts.push(`с ${dayHuman(t.dateFrom)}`);
        else if (last) parts.push(`по ${dayHuman(last)}`);
        else if (!t.current && !t.near) parts.push('в ближайшие дни');
      }

      const hasDayTimes = t.dayTimes && Object.keys(t.dayTimes).length;
      if (hasDayTimes) parts.push(dayTimesText(t.dayTimes, t.weekdays));
      else if (Array.isArray(t.weekdays) && t.weekdays.length && t.weekdays.length < 7) parts.push(weekdaysText(t.weekdays));
      if (hasDayTimes) { /* время уже названо по дням */ }
      else if (t.timeFrom && t.timeTo && t.timeFrom > t.timeTo) parts.push(`время после ${t.timeFrom} или до ${t.timeTo}`);
      else if (t.timeFrom && t.timeTo) parts.push(`время с ${t.timeFrom} до ${t.timeTo}`);
      else if (t.timeFrom) parts.push(`время после ${t.timeFrom}`);
      else if (t.timeTo) parts.push(`время до ${t.timeTo}`);
      if (t.addressContains) parts.push(`адрес: ${humanFilter(t.addressContains)}`);
      if (Array.isArray(t.addressIn)) parts.push(addressInText(t.addressIn));
      if (t.doctorContains) parts.push(`врач: ${humanFilter(t.doctorContains)}`);
      if (Array.isArray(t.doctorIn)) parts.push(doctorInText(t.doctorIn));
      if (t.prefer) {
        let preferText = `сначала предпочитаю до ${dayHuman(t.prefer.until)}`;
        if (t.prefer.timeTo) preferText += `, до ${t.prefer.timeTo}`;
        parts.push(preferText);
      }
      if (t.purpose) parts.push(`цель визита: ${purposeTitle(t.purpose)}`);
      if (t.mode === 'notify' && t.scenario === 'bookSpeciality') {
        parts.push('сообщаю о свободном окошке, записываетесь вы');
        parts.push(t.keepImproving ? 'после вашей записи ищу ещё раньше и переношу' : 'после вашей записи останавливаюсь');
      } else {
        parts.push(t.mode === 'confirm' ? 'уточняю перед записью' : 'записываю сразу');
        parts.push(t.keepImproving ? 'после записи ищу ещё раньше' : 'после записи останавливаюсь');
      }

      // bookDoctor и bookLdp — запись по направлению без текущей записи, для неё
      // отдельная формулировка «Запишу к <специальность> / на <исследование> по
      // направлению до <дата>» вместо общего «<title>: …» — дата уже учтена в head.
      if (t.scenario === 'bookSpeciality') return `${t.mode === 'notify' ? 'Найду окошко' : 'Запишу'} к врачу «${t.title}» без направления, ${parts.join(', ')}`;
      if (byReferral) {
        const last = t.dateTo || t.deadline || null;
        const head = `Запишу ${t.scenario === 'bookLdp' ? 'на' : 'к'} ${t.title} по направлению` + (last ? ` до ${dayHuman(last)}` : '');
        return parts.length ? `${head}, ${parts.join(', ')}` : head;
      }

      return `${t.title}: ${parts.join(', ')}`;
    }

    function describeDryRunItem(item) {
      let head;
      if (item.blocked) head = `${item.title}: сам охотник записать не сможет`;
      else if (item.paused) head = `${item.title}: не успел проверить, ЕМИАС попросил паузу. Проверю на следующем цикле`;
      else if (item.waiting) head = `${item.title}: подходящих окошек пока нет, жду`;
      else if (item.would && item.notify) head = `${item.title}: сообщил бы о свободном окошке ${human(item.would.startTime)} · ${item.would.address}${item.would.name ? ' · ' + item.would.name : ''}`;
      else if (item.would) head = `${item.title}: записал бы на ${human(item.would.startTime)} · ${item.would.address}`;
      // Цель уже выполнена (например, запись к этому врачу уже есть): причина в заметке.
      else head = `${item.title}: искать не нужно`;
      const warn = (item.warnings || []).map((w) => `\n  ⚠ ${w}`).join('');
      const notes = (item.notes || []).map((n) => `\n  · ${n}`).join('');
      return head + warn + notes;
    }

    const saveConfig = (storage, cfg) => storage.setItem(KEY, JSON.stringify(cfg));
    const loadConfig = (storage) => { try { return JSON.parse(storage.getItem(KEY)) || null; } catch (e) { return null; } };

    // C1: чистая функция слияния события 'booked' в сохранённые настройки —
    // без неё после успешного переноса keepImproving current/source/scenario
    // менялись только в памяти раннера (core/runner.js), а cfg.targets в
    // localStorage оставался со СТАРЫМИ значениями. На перезагрузке страницы,
    // при захвате лидерства standby-вкладкой или по кнопке «Продолжить в этой
    // вкладке» (startFromSavedConfig) ядро стартовало заново именно по
    // cfg.targets — и filters.pickSlots могло принять слот ХУЖЕ уже сделанного
    // переноса, но раньше устаревшего t.current, отправив запись НАЗАД.
    // confirmedFor намеренно не трогаем — это отпечаток целей ДО мутации (см.
    // gateFingerprint в core/runner.js), он и должен остаться прежним, иначе
    // обвязка ложно решила бы, что нужен новый холостой прогон.
    // Возвращает тот же объект cfg (по ссылке), если сохранять нечего —
    // вызывающий код (onBooked) по этому признаку решает, нужен ли saveConfig.
    function applyBookedUpdate(cfg, payload) {
      if (!cfg || !Array.isArray(cfg.targets) || !payload || payload.targetId == null) return cfg;
      let changed = false;
      const targets = cfg.targets.map((t) => {
        if (t.id !== payload.targetId) return t;
        changed = true;
        return { ...t, current: payload.current, source: payload.source, scenario: payload.scenario };
      });
      return changed ? { ...cfg, targets } : cfg;
    }

    // Заголовок карточки после успешной записи. Новая запись: «Охотник
    // записал вас на 3 декабря, 9:15». Перенос: «Перенёс запись на …» и, если
    // стало раньше, на сколько. Время московское в обеих строках, поэтому
    // сравниваем сами строки дат и времени, без часовых поясов.
    const plural = (n, forms) => {
      const a = n % 100; const b = n % 10;
      return forms[a > 10 && a < 20 ? 2 : b === 1 ? 0 : b >= 2 && b <= 4 ? 1 : 2];
    };
    const humanShort = (iso) => human(iso).replace(/, 0(\d:)/, ', $1');
    function earlierBy(prevIso, nextIso) {
      const pd = String(prevIso).slice(0, 10); const nd = String(nextIso).slice(0, 10);
      if (nd < pd) {
        const days = Math.round((Date.parse(pd + 'T00:00:00Z') - Date.parse(nd + 'T00:00:00Z')) / 86400000);
        return `${days} ${plural(days, ['день', 'дня', 'дней'])}`;
      }
      if (nd > pd) return null;
      const toMin = (iso) => { const t = String(iso).slice(11, 16).split(':'); return Number(t[0]) * 60 + Number(t[1]); };
      const mins = toMin(prevIso) - toMin(nextIso);
      if (!(mins > 0)) return null;
      const hh = Math.floor(mins / 60); const mm = mins % 60;
      const parts = [];
      if (hh) parts.push(`${hh} ${plural(hh, ['час', 'часа', 'часов'])}`);
      if (mm) parts.push(`${mm} ${plural(mm, ['минуту', 'минуты', 'минут'])}`);
      return parts.join(' ');
    }
    function bookedHeadline(p) {
      const at = p && p.slot && p.slot.startTime;
      if (!at) return '🎉 Охотник записал вас';
      const when = humanShort(at);
      if (!p.previous) return `🎉 Охотник записал вас на ${when}`;
      const gain = earlierBy(p.previous, at);
      return gain ? `🎉 Перенёс запись на ${when}. Это на ${gain} раньше.` : `🎉 Перенёс запись на ${when}`;
    }

    // Карточка «поддержите проект» после успешной записи: не чаще раза
    // в 3 дня, а после нажатия «Поддержать» — 3 месяца не показываем.
    const THANKS_PAUSE_MS = 3 * 24 * 3600000;
    const THANKS_AFTER_DONATE_MS = 90 * 24 * 3600000;
    function shouldShowThanks(st, now) {
      const s = st || {};
      if (s.donatedAt && now - s.donatedAt < THANKS_AFTER_DONATE_MS) return false;
      if (s.shownAt && now - s.shownAt < THANKS_PAUSE_MS) return false;
      return true;
    }

    // Форма мастера → то, что реально применяется. Поля дат и времени видны
    // только после выбора своего пункта («в выбранные даты», «только в
    // определённое время»); скрытые поля не должны молча фильтровать слоты,
    // даже если человек успел их заполнить и передумал.
    // Даты и время задаются внутри пункта «выбрать диапазон», независимо друг
    // от друга: можно только даты, только время или и то и другое. Одна и та
    // же дата в «с» и «по» — один день. У других пунктов поля скрыты и не
    // применяются, даже если человек успел их заполнить.
    // Тег из поля «подходят»/«кроме»: без «;», кавычек и ведущих «+»/«-»,
    // чтобы текст человека не превратился в синтаксис фильтра.
    function cleanTag(text) {
      return String(text || '').replace(/[;"]/g, ' ').replace(/^[\s+-]+/, '').replace(/\s+/g, ' ').trim();
    }

    // Теги → строка фильтра ядра (core/filters.js parseAddressFilter): каждый
    // вариант в кавычках, через «;», с «+» для «подходят» и «-» для «кроме».
    function tagsToFilter(any, none, anyDraft, noneDraft) {
      const plus = [...(any || []), cleanTag(anyDraft)].map(cleanTag).filter(Boolean);
      const minus = [...(none || []), cleanTag(noneDraft)].map(cleanTag).filter(Boolean);
      return [...plus.map((x) => `+"${x}"`), ...minus.map((x) => `-"${x}"`)].join(';');
    }

    // Строка фильтра → человеческий текст для описания условий:
    // «Знамя труда или Остафьево, кроме Шишкин лес». Старые строки без
    // кавычек (свободный текст, «в этом же здании») показываем как есть.
    function humanFilter(s) {
      const str = String(s || '');
      if (!str.includes('"')) return str;
      const any = [];
      const none = [];
      for (const part of str.split(';')) {
        const m = part.trim().match(/^([+-]?)"(.*)"$/);
        if (!m) continue;
        (m[1] === '-' ? none : any).push(m[2]);
      }
      return [any.join(' или '), none.length ? 'кроме ' + none.join(', ') : ''].filter(Boolean).join(', ');
    }

    // Строка фильтра ядра → теги мастера (обратное к tagsToFilter). Старая
    // строка без кавычек — один тег «подходят».
    function filterToTags(s) {
      const str = String(s || '').trim();
      if (!str) return { any: [], none: [] };
      if (!str.includes('"')) return { any: [str], none: [] };
      const any = [];
      const none = [];
      for (const part of str.split(';')) {
        const m = part.trim().match(/^([+-]?)"(.*)"$/);
        if (m) (m[1] === '-' ? none : any).push(m[2]);
      }
      return { any, none };
    }

    // Обратное к buildTarget: форма шага 2 по уже собранной цели. Нужна,
    // чтобы «Изменить условия» открывал прежние условия, даже если мастер
    // их не сохранил (поиск запускала версия до 0.1.8-test.7). defaults —
    // форма по умолчанию из мастера. Что не удалось восстановить точно,
    // обвязка узнаёт сравнением describeTarget до и после.
    function formFromTarget(target, option, defaults) {
      const t = target || {};
      const f = { ...(defaults || {}), open: null };
      const tf = t.timeFrom || '';
      const tt = t.timeTo || '';
      if (t.onlyDay && t.anyTime) {
        Object.assign(f, { whenPreset: 'custom', dateFrom: t.onlyDay, dateTo: t.onlyDay, timeFrom: tf, timeTo: tt });
      } else if (t.onlyDay && t.current) {
        f.whenPreset = 'sameDay';
      } else if (t.dateFrom || t.dateTo || (Array.isArray(t.weekdays) && t.weekdays.length) || tf || tt
        || (t.dayTimes && Object.keys(t.dayTimes).length)) {
        // «Только утром» и подобные старые варианты тоже сюда: в мастере
        // 0.1.10 это часы по дням, одинаковые у всех дней.
        Object.assign(f, { whenPreset: 'custom', dateFrom: t.dateFrom || '', dateTo: t.dateTo || '', timeFrom: tf, timeTo: tt });
      } else f.whenPreset = 'asap';
      f.weekdays = Array.isArray(t.weekdays) && t.weekdays.length ? [...t.weekdays] : null;
      f.dayTimes = t.dayTimes && Object.keys(t.dayTimes).length ? cloneDayTimes(t.dayTimes) : null;

      if (Array.isArray(t.addressIn)) Object.assign(f, { where: 'pick', addrPick: [...t.addressIn] });
      else if (!t.addressContains) f.where = 'any';
      else if (option && option.address && t.addressContains === stripCampus(option.address)) f.where = 'sameCampus';
      else {
        const tags = filterToTags(t.addressContains);
        Object.assign(f, { where: 'list', addrAny: tags.any, addrNone: tags.none });
      }
      if (Array.isArray(t.doctorIn)) Object.assign(f, { doctor: 'pick', docPick: cleanDoctors(t.doctorIn) });
      else if (t.doctorContains) {
        const tags = filterToTags(t.doctorContains);
        Object.assign(f, { doctor: 'byName', docAny: tags.any, docNone: tags.none });
      } else f.doctor = 'any';
      f.mode = t.mode === 'confirm' ? 'confirm' : t.mode === 'notify' ? 'notify' : 'auto';
      f.afterBooking = t.keepImproving ? 'improve' : 'stop';
      if (t.prefer) { f.preferUntil = t.prefer.until; f.preferTimeTo = t.prefer.timeTo || ''; }
      if (t.near) { f.nearStart = t.near.start; f.nearEnd = t.near.end; }
      if (t.purpose && t.purpose.inquiryPurposeId != null) {
        if (option && option.scenario === 'bookSpeciality') f.specPurposeId = t.purpose.inquiryPurposeId;
        else if (INQUIRY_PURPOSES.documents && t.purpose.inquiryPurposeId === INQUIRY_PURPOSES.documents.inquiryPurposeId) f.purpose = 'documents';
        else f.purpose = 'unwell';
      }
      return f;
    }

    // Форма, сохранённая мастером до 0.1.10: «только утром», «только
    // вечером» и «до или после работы» теперь часы по дням, одинаковые у
    // всех дней. Остальное как было.
    function upgradeForm(form) {
      const f = { ...(form || {}) };
      const conv = {
        morning: ['', f.morningTo || '12:00'],
        evening: [f.eveningFrom || '18:00', ''],
        work: [f.workFrom || '18:00', f.workTo || '09:00'],
      }[f.whenPreset];
      if (conv) Object.assign(f, { whenPreset: 'custom', dateFrom: '', dateTo: '', weekdays: null, dayTimes: null, timeFrom: conv[0], timeTo: conv[1] });
      delete f.morningTo; delete f.eveningFrom; delete f.workFrom; delete f.workTo;
      if (f.where === 'contains') f.where = 'list';
      if (!Array.isArray(f.addrPick)) f.addrPick = [];
      if (!Array.isArray(f.docPick)) f.docPick = [];
      return f;
    }

    // Старый фильтр адреса «Подходят / Кроме» → галочки у подходящих адресов
    // из списка ЕМИАС. matches — addressMatches из ядра.
    function pickFromTags(addresses, any, none, matches) {
      const filter = tagsToFilter(any, none);
      if (!filter) return [];
      return (addresses || []).filter((a) => matches(a, filter));
    }

    const weekdayOfKey = (ymd) => { const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number); return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; };

    function normalizeForm(form) {
      const f = { ...(form || {}) };
      // Готовые варианты «когда» из мастера (фраза на шаге 2) → when и время.
      // Утро/вечер/«до или после работы» — диапазон только по времени: для
      // новой записи — самое раннее в это время, для переноса — раньше
      // текущей записи, но в это время.
      if (f.whenPreset) {
        // Границу можно поправить в мастере («утром, до 11:00»). Она живёт в
        // своих полях (morningTo, eveningFrom, workFrom/workTo), а не в
        // timeFrom/timeTo: там могло остаться время от «своих дат».
        const timeOnly = (from, to) => { f.when = 'range'; f.dateFrom = ''; f.dateTo = ''; f.weekdays = null; f.dayTimes = null; f.timeFrom = from; f.timeTo = to; };
        if (f.whenPreset === 'asap') f.when = 'earlier';
        else if (f.whenPreset === 'sameDay') f.when = 'sameDayEarlier';
        else if (f.whenPreset === 'morning') timeOnly('', f.morningTo || '12:00');
        else if (f.whenPreset === 'evening') timeOnly(f.eveningFrom || '18:00', '');
        else if (f.whenPreset === 'work') timeOnly(f.workFrom || '18:00', f.workTo || '09:00');
        else if (f.whenPreset === 'custom') f.when = 'range';
      }
      if (f.where === 'list') {
        f.where = 'contains';
        f.addressContains = tagsToFilter(f.addrAny, f.addrNone, f.addrAnyDraft, f.addrNoneDraft);
      }
      if (f.doctor === 'byName' && (f.docAny || f.docNone || f.docAnyDraft || f.docNoneDraft)) {
        f.doctorContains = tagsToFilter(f.docAny, f.docNone, f.docAnyDraft, f.docNoneDraft);
      }
      if (f.doctor !== 'byName') f.doctorContains = '';
      if (f.when === 'range') {
        // Часы по дням: у отмеченных дней одинаковое время → общее
        // timeFrom/timeTo, как раньше; разное → dayTimes по каждому дню.
        const rows = dayRows(f);
        const single = f.dateFrom && f.dateFrom === f.dateTo;
        const days = single ? [weekdayOfKey(f.dateFrom)] : rows.map((r, i) => (r.on ? i : -1)).filter((i) => i >= 0);
        const same = days.every((i) => rows[i].from === rows[days[0]].from && rows[i].to === rows[days[0]].to);
        if (!days.length || same) {
          const r = days.length ? rows[days[0]] : { from: f.timeFrom || '', to: f.timeTo || '' };
          f.timeFrom = r.from; f.timeTo = r.to; f.dayTimes = null;
        } else {
          f.timeFrom = ''; f.timeTo = '';
          f.dayTimes = {};
          for (const i of days) f.dayTimes[String(i)] = { from: rows[i].from, to: rows[i].to };
        }
        if (single) { f.when = 'onlyDay'; f.day = f.dateFrom; f.dateFrom = ''; f.dateTo = ''; f.weekdays = null; }
      } else {
        f.dateFrom = ''; f.dateTo = ''; f.timeFrom = ''; f.timeTo = ''; f.weekdays = null; f.dayTimes = null;
      }
      if (f.where === 'pick') f.addressContains = '';
      return f;
    }

    return {
      normalizeForm, formFromTarget, filterToTags, cleanTag, tagsToFilter, humanFilter,
      buildTarget, describeTarget, describeDryRunItem, saveConfig, loadConfig, applyBookedUpdate, human, stripCampus, KEY,
      INQUIRY_PURPOSES, shouldShowThanks, bookedHeadline, specialityPurpose, weekdaysText,
      timeText, dayRows, dayTimesText, addressInText, upgradeForm, pickFromTags, TIME_CHIPS, timeChipOf,
      doctorInText, cleanDoctors,
    };
  }

  const api = { createUiState };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ---- userscript/ui-dom.js ---- */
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

})();
