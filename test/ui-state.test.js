const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUiState } = require('../userscript/ui-state.js');

const ui = createUiState();
const option = {
  id: 'appt:1', scenario: 'shiftLdp', title: 'УЗИ вен', current: '2026-09-30T13:45:00+03:00',
  address: '2-й Тестовый проезд, д. 5, к. 22', supported: true, source: { appointmentId: 1, ldpTypeId: 599925, referralId: 2 },
};

test('buildTarget: «тот же корпус» превращается в фильтр по адресу без номера корпуса', () => {
  const t = ui.buildTarget(option, { when: 'earlier', where: 'sameCampus', respectTravel: true, mode: 'auto' });
  assert.equal(t.addressContains, '2-й Тестовый проезд, д. 5');
  assert.equal(t.anyTime, false);
  assert.equal(t.current, option.current);
  assert.equal(t.mode, 'auto');
});

test('buildTarget: «только в день» выставляет onlyDay и anyTime', () => {
  const t = ui.buildTarget(option, { when: 'anyTimeOnDay', day: '2026-09-25', where: 'any', mode: 'confirm' });
  assert.equal(t.onlyDay, '2026-09-25');
  assert.equal(t.anyTime, true);
  assert.equal(t.addressContains, null);
});

test('buildTarget: дополнительные условия prefer и near', () => {
  const t = ui.buildTarget(option, {
    when: 'earlier', where: 'any', mode: 'auto',
    preferUntil: '2026-09-27', preferTimeTo: '11:00',
    nearStart: '2026-09-25T11:00:00+03:00', nearEnd: '2026-09-25T11:15:00+03:00',
  });
  assert.deepEqual(t.prefer, { until: '2026-09-27', timeTo: '11:00' });
  assert.deepEqual(t.near, { start: '2026-09-25T11:00:00+03:00', end: '2026-09-25T11:15:00+03:00' });
});

test('describeTarget: человеческое описание без жаргона', () => {
  const t = ui.buildTarget(option, { when: 'earlier', where: 'sameCampus', timeFrom: '08:00', timeTo: '12:00', respectTravel: true, mode: 'auto' });
  const s = ui.describeTarget({ ...t, title: 'УЗИ вен' });
  assert.match(s, /раньше 30 сентября, 13:45/);
  assert.match(s, /08:00.*12:00/);
  assert.match(s, /записываю сразу/i);
});

test('describeDryRunItem: слот и предупреждения', () => {
  const s = ui.describeDryRunItem({
    title: 'Кровь', would: { startTime: '2026-09-24T09:00:00+03:00', address: 'улица Тестовая, д. 2' },
    waiting: false, warnings: ['Адрес «улица Тестовая, д. 2» не содержит «к. 28»'], notes: [],
  });
  assert.match(s, /24 сентября, 09:00/);
  assert.match(s, /не содержит/);
});

test('сохранение и чтение настроек', () => {
  const data = {};
  const storage = { getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
  ui.saveConfig(storage, { targets: [{ id: 'x' }], enabled: true, confirmedHash: 'h' });
  assert.deepEqual(ui.loadConfig(storage).targets, [{ id: 'x' }]);
  assert.equal(Object.keys(data)[0], 'emiasSlotHunter:config');
});

// ---- C1: слияние события booked в сохранённые настройки ----

test('applyBookedUpdate: обновляет current/source/scenario цели по совпадению id, не трогая остальное', () => {
  const cfg = {
    enabled: true, confirmedFor: 'dr123',
    targets: [
      { id: 'lab', scenario: 'bookLab', title: 'Кровь', current: null, source: { moId: 1 } },
      { id: 'other', scenario: 'shiftLdp', title: 'УЗИ', current: '2026-09-25T10:00:00+03:00', source: { appointmentId: 5 } },
    ],
  };
  const payload = {
    targetId: 'lab', current: '2026-09-24T10:30:00+03:00',
    source: { moId: 1, appointmentId: 42 }, scenario: 'shiftLab',
  };
  const next = ui.applyBookedUpdate(cfg, payload);
  assert.notEqual(next, cfg, 'при реальном изменении должен вернуться новый объект');
  assert.equal(next.targets[0].current, '2026-09-24T10:30:00+03:00');
  assert.equal(next.targets[0].scenario, 'shiftLab');
  assert.deepEqual(next.targets[0].source, { moId: 1, appointmentId: 42 });
  assert.equal(next.targets[0].title, 'Кровь', 'остальные поля цели не трогаем');
  assert.deepEqual(next.targets[1], cfg.targets[1], 'чужая цель не меняется');
  assert.equal(next.confirmedFor, 'dr123', 'confirmedFor — отпечаток ДО мутации, applyBookedUpdate его не трогает');
});

test('applyBookedUpdate: id не найден или конфига нет — возвращает исходный cfg без изменений', () => {
  const cfg = { enabled: true, targets: [{ id: 'lab', current: null }] };
  const same = ui.applyBookedUpdate(cfg, { targetId: 'нет-такого', current: 'x' });
  assert.equal(same, cfg, 'без совпадения по id объект возвращается как есть — сохранять нечего');
  assert.equal(ui.applyBookedUpdate(null, { targetId: 'lab' }), null);
  assert.equal(ui.applyBookedUpdate({ enabled: true }, { targetId: 'lab' }).enabled, true, 'нет targets — cfg возвращается как есть');
});

test('buildTarget: «в тот же день, но раньше» подставляет день текущей записи', () => {
  const t = ui.buildTarget(option, { when: 'sameDayEarlier', where: 'any', mode: 'auto' });
  assert.equal(t.onlyDay, option.current.slice(0, 10));
  assert.equal(t.anyTime, false);
});

test('buildTarget: «в выбранный день» делает цель выполнимой, даже если день позже текущей записи', () => {
  const t = ui.buildTarget(option, { when: 'onlyDay', day: '2026-10-05', where: 'any', mode: 'auto' });
  assert.equal(t.onlyDay, '2026-10-05');
  assert.equal(t.anyTime, true);
});

test('buildTarget: deadline ограничивает dateTo и попадает в цель отдельным полем', () => {
  const withDeadline = { ...option, deadline: '2026-10-14' };
  const t1 = ui.buildTarget(withDeadline, { when: 'earlier', where: 'any', mode: 'auto', dateTo: '2026-11-30' });
  assert.equal(t1.dateTo, '2026-10-14');
  assert.equal(t1.deadline, '2026-10-14');

  const t2 = ui.buildTarget(withDeadline, { when: 'earlier', where: 'any', mode: 'auto' });
  assert.equal(t2.dateTo, null);
  assert.equal(t2.deadline, '2026-10-14');
});

test('describeTarget: для записи по направлению без текущей записи называет период поиска', () => {
  const referralOption = { id: 'ref:1', scenario: 'bookLab', title: 'Анализ крови', current: null, deadline: '2026-10-14', source: {} };
  const t = ui.buildTarget(referralOption, { when: 'earlier', where: 'any', mode: 'auto' });
  const s = ui.describeTarget(t);
  assert.match(s, /по 14 октября/);
  assert.doesNotMatch(s, /раньше/);
});

test('describeTarget: prefer с timeTo и near вместе называют время предпочтения и конец интервала', () => {
  const t = ui.buildTarget(option, {
    when: 'earlier', where: 'any', mode: 'auto',
    preferUntil: '2026-09-27', preferTimeTo: '11:00',
    nearStart: '2026-09-25T11:00:00+03:00', nearEnd: '2026-09-25T11:15:00+03:00',
  });
  const s = ui.describeTarget(t);
  assert.match(s, /11:00/);
  assert.match(s, /11:15/);
});

test('buildTarget: по умолчанию после записи останавливаемся', () => {
  const lab = ui.buildTarget({ ...option, scenario: 'bookLab' }, { when: 'earlier', where: 'any', mode: 'auto' });
  assert.equal(lab.keepImproving, false);
  assert.match(ui.describeTarget(lab), /после записи останавливаюсь/);
});

test('buildTarget: «искать ещё раньше» включает keepImproving, кроме bookReferral', () => {
  const form = { when: 'earlier', where: 'any', mode: 'auto', afterBooking: 'improve' };
  const lab = ui.buildTarget({ ...option, scenario: 'bookLab' }, form);
  const doctor = ui.buildTarget({ ...option, scenario: 'bookDoctor', source: { referralId: 1, needPurpose: false } }, form);
  const referral = ui.buildTarget({ ...option, scenario: 'bookReferral' }, form);
  assert.equal(lab.keepImproving, true);
  assert.equal(doctor.keepImproving, true);
  assert.equal(referral.keepImproving, false);
  assert.match(ui.describeTarget(lab), /после записи ищу ещё раньше/);
});

// ---- Task 12b: bookDoctor — цель визита ----

const doctorOption = {
  id: 'ref:1', scenario: 'bookDoctor', title: 'Врач-эндокринолог', current: null, deadline: '2026-10-13',
  address: 'Тестовая поликлиника', source: { referralId: 1, lpuId: 2, specialityId: 10, needPurpose: true, availableResourceId: null },
};

test('buildTarget: needPurpose даёт цель визита «плохое самочувствие» по умолчанию', () => {
  const t = ui.buildTarget(doctorOption, { when: 'earlier', where: 'any', mode: 'auto' });
  assert.deepEqual(t.purpose, { inquiryPurposeId: 61, inquiryPurposeCode: 251 });
});

test('buildTarget: needPurpose с выбором «оформление документов»', () => {
  const t = ui.buildTarget(doctorOption, { when: 'earlier', where: 'any', mode: 'auto', purpose: 'documents' });
  assert.deepEqual(t.purpose, { inquiryPurposeId: 63, inquiryPurposeCode: 255 });
});

test('buildTarget: без needPurpose цель визита не выставляется', () => {
  const noPurposeOption = { ...doctorOption, source: { ...doctorOption.source, needPurpose: false } };
  const t = ui.buildTarget(noPurposeOption, { when: 'earlier', where: 'any', mode: 'auto' });
  assert.equal(t.purpose, null);
});

test('describeTarget: bookDoctor формулируется как «Запишу к <специальность> по направлению до <дата>»', () => {
  const t = ui.buildTarget({ ...doctorOption, source: { ...doctorOption.source, needPurpose: false } }, { when: 'earlier', where: 'any', mode: 'auto' });
  const s = ui.describeTarget(t);
  assert.match(s, /^Запишу к Врач-эндокринолог по направлению до 13 октября/);
});

test('describeTarget: bookLdp формулируется как «Запишу на <исследование> по направлению до <дата>», без цели визита', () => {
  const ldpOption = {
    id: 'ref:4', scenario: 'bookLdp', title: 'Электрокардиография', current: null, deadline: '2026-10-05',
    address: 'Тестовая больница', source: { referralId: 4, lpuId: 2, ldpTypeId: 599930 },
  };
  const t = ui.buildTarget(ldpOption, { when: 'earlier', where: 'any', mode: 'auto' });
  assert.equal(t.purpose, null);
  assert.equal(t.keepImproving, false);
  const s = ui.describeTarget(t);
  assert.match(s, /^Запишу на Электрокардиография по направлению до 5 октября/);
  assert.doesNotMatch(s, /с .* по 5 октября/, 'дата уже в начале фразы — не дублируем');
});

test('describeTarget: bookDoctor упоминает выбранную цель визита', () => {
  const t = ui.buildTarget(doctorOption, { when: 'earlier', where: 'any', mode: 'auto', purpose: 'documents' });
  const s = ui.describeTarget(t);
  assert.match(s, /цель визита: Оформление документов/i);
});

test('shouldShowThanks: не чаще раза в 3 дня, после «Поддержать» — 3 месяца тишины', () => {
  const DAY = 24 * 3600000;
  const now = Date.parse('2026-12-01T10:00:00Z');
  assert.equal(ui.shouldShowThanks(null, now), true, 'ни разу не показывали — показываем');
  assert.equal(ui.shouldShowThanks({ shownAt: now - 2 * DAY }, now), false, 'показывали 2 дня назад');
  assert.equal(ui.shouldShowThanks({ shownAt: now - 3 * DAY - 1 }, now), true, 'прошло больше 3 дней');
  assert.equal(ui.shouldShowThanks({ donatedAt: now - 30 * DAY, shownAt: now - 30 * DAY }, now), false, 'перевели месяц назад');
  assert.equal(ui.shouldShowThanks({ donatedAt: now - 91 * DAY, shownAt: now - 91 * DAY }, now), true, 'прошло 3 месяца');
});

test('bookedHeadline: новая запись, перенос раньше на дни и на часы, перенос не раньше', () => {
  const slot = (startTime) => ({ startTime });
  assert.equal(ui.bookedHeadline({ slot: slot('2026-12-03T09:15:00+03:00'), previous: null }),
    '🎉 Охотник записал вас на 3 декабря, 9:15');
  assert.equal(ui.bookedHeadline({ slot: slot('2026-12-03T09:15:00+03:00'), previous: '2026-12-15T13:45:00+03:00' }),
    '🎉 Перенёс запись на 3 декабря, 9:15. Это на 12 дней раньше.');
  assert.equal(ui.bookedHeadline({ slot: slot('2026-12-31T10:00:00+03:00'), previous: '2027-01-01T08:00:00+03:00' }),
    '🎉 Перенёс запись на 31 декабря, 10:00. Это на 1 день раньше.', 'через Новый год, 1 день');
  assert.match(ui.bookedHeadline({ slot: slot('2026-12-01T10:00:00+03:00'), previous: '2026-12-22T10:00:00+03:00' }), /на 21 день раньше/);
  assert.match(ui.bookedHeadline({ slot: slot('2026-12-01T10:00:00+03:00'), previous: '2026-12-04T10:00:00+03:00' }), /на 3 дня раньше/);
  assert.match(ui.bookedHeadline({ slot: slot('2026-12-01T10:00:00+03:00'), previous: '2026-12-12T10:00:00+03:00' }), /на 11 дней раньше/);
  assert.equal(ui.bookedHeadline({ slot: slot('2026-12-03T09:15:00+03:00'), previous: '2026-12-03T11:45:00+03:00' }),
    '🎉 Перенёс запись на 3 декабря, 9:15. Это на 2 часа 30 минут раньше.', 'в тот же день');
  assert.match(ui.bookedHeadline({ slot: slot('2026-12-03T09:15:00+03:00'), previous: '2026-12-03T10:16:00+03:00' }), /на 1 час 1 минуту раньше/);
  assert.match(ui.bookedHeadline({ slot: slot('2026-12-03T09:15:00+03:00'), previous: '2026-12-03T09:40:00+03:00' }), /на 25 минут раньше/);
  assert.equal(ui.bookedHeadline({ slot: slot('2026-12-20T18:30:00+03:00'), previous: '2026-12-15T09:00:00+03:00' }),
    '🎉 Перенёс запись на 20 декабря, 18:30', 'перенос на более удобное, но позднее время: без «раньше»');
  assert.equal(ui.bookedHeadline({}), '🎉 Охотник записал вас', 'без времени не падаем');
});

test('buildTarget: у «выбранного дня» диапазон дат не применяется, время — применяется', () => {
  const t = ui.buildTarget(option, { when: 'onlyDay', day: '2026-10-05', where: 'any', mode: 'auto',
    dateFrom: '2026-10-10', dateTo: '2026-10-20', timeFrom: '08:00', timeTo: '10:00' });
  assert.equal(t.onlyDay, '2026-10-05');
  assert.equal(t.dateFrom, null, 'старое «с» из формы не отсекает выбранный день');
  assert.equal(t.dateTo, null);
  assert.equal(t.timeFrom, '08:00');
  assert.equal(t.timeTo, '10:00');
});

test('normalizeForm: у «как можно раньше» скрытые даты и время не применяются', () => {
  const filled = { when: 'earlier', dateFrom: '2026-10-10', dateTo: '2026-10-20', timeFrom: '18:00', timeTo: '' };
  const f = ui.normalizeForm(filled);
  assert.deepEqual([f.dateFrom, f.dateTo, f.timeFrom, f.timeTo], ['', '', '', '']);
  assert.equal(filled.dateFrom, '2026-10-10', 'сама форма не меняется — вернувшись к пункту, человек увидит свои даты');
});

test('диапазон только по времени: в любой день, но после 18:00', () => {
  const f = ui.normalizeForm({ when: 'range', dateFrom: '', dateTo: '', timeFrom: '18:00', timeTo: '' });
  const t = ui.buildTarget({ ...option, current: null }, { ...f, where: 'any', mode: 'auto' });
  assert.equal(t.dateFrom, null);
  assert.equal(t.dateTo, null);
  assert.equal(t.timeFrom, '18:00');
  assert.match(ui.describeTarget(t), /время после 18:00/);
  // у переноса без дат — по-прежнему «раньше текущей записи», но в это время
  const shift = ui.buildTarget(option, { ...f, where: 'any', mode: 'auto' });
  assert.equal(shift.anyTime, false);
  assert.equal(shift.timeFrom, '18:00');
});

test('диапазон: даты и время вместе', () => {
  const t = ui.buildTarget({ ...option, current: null }, { ...ui.normalizeForm({ when: 'range', dateFrom: '2026-10-10', dateTo: '2026-10-20', timeFrom: '08:00', timeTo: '' }), where: 'any', mode: 'auto' });
  assert.equal(t.onlyDay, null);
  assert.equal(t.dateFrom, '2026-10-10');
  assert.equal(t.dateTo, '2026-10-20');
  assert.equal(t.timeFrom, '08:00');
  assert.equal(t.timeTo, null, 'не указано — без ограничения');
});

test('диапазон с одной датой — это один день, в любое время', () => {
  const f = ui.normalizeForm({ when: 'range', dateFrom: '2026-10-12', dateTo: '2026-10-12', timeFrom: '', timeTo: '' });
  const t = ui.buildTarget(option, { ...f, where: 'any', mode: 'auto' });
  assert.equal(t.onlyDay, '2026-10-12');
  assert.equal(t.anyTime, true);
  assert.equal(t.dateFrom, null);
});

test('перенос с диапазоном дат: в эти дни, даже позже текущей записи', () => {
  // option.current — 30 сентября; даты после неё не должны отсекаться как «позже текущей записи».
  const t = ui.buildTarget(option, { ...ui.normalizeForm({ when: 'range', dateFrom: '2026-10-05', dateTo: '2026-10-09' }), where: 'any', mode: 'auto' });
  assert.equal(t.anyTime, true);
  assert.equal(t.onlyDay, null);
  assert.match(ui.describeTarget(t), /перенесу в выбранные даты/);
});

test('describeTarget: «с 18:00 до 09:00» — «после 18:00 или до 09:00»', () => {
  const t = ui.buildTarget({ ...option, current: null }, { when: 'earlier', where: 'any', mode: 'auto', timeFrom: '18:00', timeTo: '09:00' });
  assert.match(ui.describeTarget(t), /время после 18:00 или до 09:00/);
});

test('врач по фамилии: только если выбран пункт «фамилия», попадает в описание', () => {
  const docOption = { ...doctorOption, source: { ...doctorOption.source, needPurpose: false } };
  const hidden = ui.buildTarget(docOption, { ...ui.normalizeForm({ when: 'earlier', doctor: 'any', doctorContains: 'Иванова' }), where: 'any', mode: 'auto' });
  assert.equal(hidden.doctorContains, null, 'выбран «любой» — фамилия не применяется');
  const t = ui.buildTarget(docOption, { ...ui.normalizeForm({ when: 'earlier', doctor: 'byName', doctorContains: ' Иванова ' }), where: 'any', mode: 'auto' });
  assert.equal(t.doctorContains, 'Иванова');
  assert.match(ui.describeTarget(t), /врач: Иванова/);
});

test('теги адреса и врача → фильтр ядра и человеческое описание', () => {
  const { addressMatches } = require('../core/filters.js');
  const f = ui.normalizeForm({ when: 'earlier', where: 'list', addrAny: ['Знамя труда', 'Остафьево'], addrNone: ['Шишкин лес'], addrAnyDraft: '', addrNoneDraft: '' });
  assert.equal(f.where, 'contains');
  assert.equal(addressMatches('посёлок Знамя труда, д. 1', f.addressContains), true);
  assert.equal(addressMatches('село Остафьево, д. 3', f.addressContains), true);
  assert.equal(addressMatches('Шишкин лес, Знамя труда', f.addressContains), false, '«кроме» сильнее «подходят»');
  assert.equal(addressMatches('улица Ленина, д. 5', f.addressContains), false);
  const t = ui.buildTarget({ ...option, current: null }, { ...f, mode: 'auto' });
  assert.match(ui.describeTarget(t), /адрес: Знамя труда или Остафьево, кроме Шишкин лес/);
  // набранный, но не добавленный тег тоже учитывается; «+»/«-»/«;» из текста не становятся синтаксисом
  const g = ui.normalizeForm({ when: 'earlier', where: 'list', addrAny: [], addrNone: [], addrAnyDraft: '-Тестовая; д. 2', addrNoneDraft: '' });
  assert.equal(addressMatches('улица Тестовая д. 2', g.addressContains), true);
  const d = ui.normalizeForm({ when: 'earlier', doctor: 'byName', docAny: ['Иванова'], docNone: [] });
  assert.equal(addressMatches('Иванова А.П.', d.doctorContains), true);
  assert.equal(addressMatches('Петрова Б.В.', d.doctorContains), false);
});

test('готовые варианты «когда»: утро, вечер, до или после работы, тот же день', () => {
  const build = (opt, preset) => ui.buildTarget(opt, { ...ui.normalizeForm({ whenPreset: preset, dateFrom: '2026-10-10', timeFrom: '07:00' }), where: 'any', mode: 'auto' });
  const fresh = { ...option, current: null };
  const m = build(fresh, 'morning');
  assert.deepEqual([m.dateFrom, m.timeFrom, m.timeTo], [null, null, '12:00'], 'утро — только время, старые даты не мешают');
  const e = build(fresh, 'evening');
  assert.deepEqual([e.timeFrom, e.timeTo], ['18:00', null]);
  const w = build(fresh, 'work');
  assert.deepEqual([w.timeFrom, w.timeTo], ['18:00', '09:00']);
  assert.match(ui.describeTarget(w), /после 18:00 или до 09:00/);
  // у переноса утро — «раньше текущей записи, но утром», не «в любые даты»
  const ms = build(option, 'morning');
  assert.equal(ms.anyTime, false);
  assert.equal(ms.timeTo, '12:00');
  const sd = build(option, 'sameDay');
  assert.equal(sd.onlyDay, String(option.current).slice(0, 10));
  const asap = build(fresh, 'asap');
  assert.deepEqual([asap.dateFrom, asap.timeFrom, asap.timeTo], [null, null, null]);
});

test('describeTarget: выбранный день с ограничением по времени не пишет «любое время»', () => {
  const base = { id: 'appt:1', scenario: 'shiftDoctor', title: 'Врач-эндокринолог', current: '2026-10-08T10:00:00+03:00', onlyDay: '2026-10-05', anyTime: true, mode: 'auto', keepImproving: false, source: {} };
  const withTime = ui.describeTarget({ ...base, timeFrom: '13:00' });
  assert.doesNotMatch(withTime, /любое время/);
  assert.match(withTime, /5 октября, время после 13:00/);
  assert.match(ui.describeTarget(base), /5 октября, любое время/);
});

test('formFromTarget: условия из готовой цели собираются в ту же цель', () => {
  const option = { id: 'appt:1', scenario: 'shiftDoctor', title: 'Врач-эндокринолог', current: '2026-10-08T10:00:00+03:00', address: 'улица Тестовая, д. 3, к. 1', source: { appointmentId: 1 } };
  const defaults = {
    when: 'earlier', day: '', dateFrom: '', dateTo: '', timeFrom: '', timeTo: '',
    where: 'sameCampus', addressContains: '', respectTravel: true, mode: 'auto', purpose: 'unwell', afterBooking: 'stop',
    addrAny: [], addrNone: [], doctor: 'any', docAny: [], docNone: [], open: null, whenPreset: 'asap', specPurposeId: null,
  };
  const forms = [
    { whenPreset: 'custom', dateFrom: '2026-10-05', dateTo: '2026-10-05', timeFrom: '13:00' },
    { whenPreset: 'asap' },
    { whenPreset: 'sameDay' },
    { whenPreset: 'evening' },
    { whenPreset: 'work', mode: 'confirm', afterBooking: 'improve' },
    { whenPreset: 'custom', dateFrom: '2026-12-01', dateTo: '2026-12-20', timeFrom: '09:00', timeTo: '14:00' },
    { whenPreset: 'custom', timeTo: '11:00', where: 'list', addrAny: ['Тестовая'], addrNone: ['Шишкин лес'] },
    { where: 'any', doctor: 'byName', docAny: ['Петров'], docNone: [] },
  ];
  for (const patch of forms) {
    const t = ui.buildTarget(option, ui.normalizeForm({ ...defaults, ...patch }));
    const back = ui.buildTarget(option, ui.normalizeForm(ui.formFromTarget(t, option, defaults)));
    assert.deepEqual(back, t, JSON.stringify(patch));
  }
});

// Выбор дат, вариант 2: дни недели и поправимые границы утра и вечера.
test('buildTarget: дни недели попадают в цель, только если выбраны не все', () => {
  const fresh = { ...option, current: null };
  const t = ui.buildTarget(fresh, { ...ui.normalizeForm({ whenPreset: 'custom', dateFrom: '2026-12-17', dateTo: '2026-12-30', weekdays: [0, 2, 3, 4, 5, 6] }), where: 'any', mode: 'auto' });
  assert.deepEqual(t.weekdays, [0, 2, 3, 4, 5, 6]);
  assert.match(ui.describeTarget(t), /кроме вт/);
  const all = ui.buildTarget(fresh, { ...ui.normalizeForm({ whenPreset: 'custom', dateFrom: '2026-12-17', dateTo: '2026-12-30', weekdays: null }), where: 'any', mode: 'auto' });
  assert.equal(all.weekdays, undefined);
  const morning = ui.buildTarget(fresh, { ...ui.normalizeForm({ whenPreset: 'morning', weekdays: [0, 2] }), where: 'any', mode: 'auto' });
  assert.equal(morning.weekdays, undefined, 'у «только утром» дни недели из «своих дат» не применяются');
});

test('weekdaysText: «кроме …» или «только …», что короче', () => {
  assert.equal(ui.weekdaysText([0, 2, 3, 4, 5, 6]), 'кроме вт');
  assert.equal(ui.weekdaysText([0, 2]), 'только пн, ср');
  assert.equal(ui.weekdaysText([4, 0, 1, 2, 3]), 'по будням');
  assert.equal(ui.weekdaysText([5, 6]), 'по выходным');
});

test('утро и вечер: границу можно поправить, старое время от «своих дат» не мешает', () => {
  const fresh = { ...option, current: null };
  const build = (form) => ui.buildTarget(fresh, { ...ui.normalizeForm(form), where: 'any', mode: 'auto' });
  assert.equal(build({ whenPreset: 'morning', morningTo: '11:00', timeTo: '20:00' }).timeTo, '11:00');
  assert.equal(build({ whenPreset: 'evening', eveningFrom: '19:30', timeFrom: '07:00' }).timeFrom, '19:30');
  const w = build({ whenPreset: 'work', workFrom: '19:00', workTo: '08:30' });
  assert.deepEqual([w.timeFrom, w.timeTo], ['19:00', '08:30']);
});

test('formFromTarget: старое «утром, до 11:00» открывается часами по дням, дни недели восстанавливаются', () => {
  const fresh = { ...option, current: null };
  const old = ui.buildTarget(fresh, { ...ui.normalizeForm({ whenPreset: 'morning', morningTo: '11:00' }), where: 'any', mode: 'auto' });
  const m = ui.formFromTarget(old, fresh, {});
  assert.equal(m.whenPreset, 'custom');
  assert.deepEqual(ui.dayRows(m).map((r) => [r.on, r.from, r.to]), Array(7).fill([true, '', '11:00']));
  // Тот же поиск: цель из восстановленной формы совпадает со старой.
  const again = ui.buildTarget(fresh, { ...ui.normalizeForm(m), where: 'any', mode: 'auto' });
  assert.equal(again.timeTo, '11:00');
  assert.equal(again.timeFrom, null);
  assert.equal(again.dayTimes, undefined);
  const c = ui.formFromTarget(ui.buildTarget(fresh, { ...ui.normalizeForm({ whenPreset: 'custom', weekdays: [0, 2] }), where: 'any', mode: 'auto' }), fresh, {});
  assert.equal(c.whenPreset, 'custom');
  assert.deepEqual(c.weekdays, [0, 2]);
});

// 0.1.10: часы по дням и адреса из списка.
const labOption = { id: 'asg:1', scenario: 'bookLdp', title: 'Анализ крови', supported: true, deadline: '2026-10-30', source: { referralId: 5 } };

test('часы по дням: разное время у дней → dayTimes только у отмеченных', () => {
  const dayTimes = {}; for (let i = 0; i < 7; i++) dayTimes[i] = { from: '', to: '' };
  dayTimes[0] = { from: '', to: '11:00' }; dayTimes[2] = { from: '18:00', to: '' };
  const f = ui.normalizeForm({ whenPreset: 'custom', weekdays: [0, 2, 3], dayTimes, where: 'any', mode: 'auto' });
  assert.equal(f.when, 'range');
  assert.deepEqual(f.dayTimes, { 0: { from: '', to: '11:00' }, 2: { from: '18:00', to: '' }, 3: { from: '', to: '' } });
  assert.equal(f.timeFrom, ''); assert.equal(f.timeTo, '');
  const t = ui.buildTarget(labOption, f);
  assert.deepEqual(t.weekdays, [0, 2, 3]);
  assert.deepEqual(Object.keys(t.dayTimes), ['0', '2', '3']);
  assert.match(ui.describeTarget(t), /пн до 11:00; ср после 18:00; чт в любое время/);
});

test('часы по дням: одинаковое время у отмеченных дней → общее «с … до …», без dayTimes', () => {
  const dayTimes = {}; for (let i = 0; i < 7; i++) dayTimes[i] = { from: '', to: '11:00' };
  dayTimes[5] = { from: '10:00', to: '' }; // сб снят: его время не считается
  const f = ui.normalizeForm({ whenPreset: 'custom', weekdays: [0, 1, 2, 3, 4], dayTimes, where: 'any' });
  assert.equal(f.dayTimes, null);
  assert.equal(f.timeTo, '11:00'); assert.equal(f.timeFrom, '');
  const t = ui.buildTarget(labOption, f);
  assert.equal(t.dayTimes, undefined);
  assert.match(ui.describeTarget(t), /по будням, время до 11:00/);
});

test('часы по дням: один день в календаре берёт время своего дня недели', () => {
  const dayTimes = { 0: { from: '', to: '11:00' }, 2: { from: '18:00', to: '' } };
  // 2026-09-30 — среда
  const f = ui.normalizeForm({ whenPreset: 'custom', dateFrom: '2026-09-30', dateTo: '2026-09-30', weekdays: [0, 2], dayTimes, where: 'any' });
  assert.equal(f.when, 'onlyDay');
  assert.equal(f.day, '2026-09-30');
  assert.equal(f.timeFrom, '18:00');
  assert.equal(f.dayTimes, null);
});

test('formFromTarget: часы по дням восстанавливаются и собираются в ту же цель', () => {
  const f0 = ui.normalizeForm({ whenPreset: 'custom', dateFrom: '2026-10-01', dateTo: '2026-10-14', weekdays: [0, 2],
    dayTimes: { 0: { from: '', to: '11:00' }, 2: { from: '18:00', to: '' } }, where: 'any' });
  const t = ui.buildTarget(labOption, f0);
  const back = ui.formFromTarget(t, labOption, { where: 'any', mode: 'auto' });
  assert.equal(back.whenPreset, 'custom');
  assert.deepEqual(ui.dayRows(back).map((r) => [r.on, r.from, r.to]).slice(0, 3), [[true, '', '11:00'], [false, '', ''], [true, '18:00', '']]);
  assert.equal(ui.describeTarget(ui.buildTarget(labOption, ui.normalizeForm(back))), ui.describeTarget(t));
});

test('адреса из списка: buildTarget даёт addressIn без дублей, описание называет адреса', () => {
  const f = ui.normalizeForm({ whenPreset: 'asap', where: 'pick', addrPick: ['ул. Ленина, д. 1', ' ул. Ленина, д. 1 ', 'пос. Остафьево, д. 3'], addressContains: 'старое' });
  const t = ui.buildTarget(labOption, f);
  assert.deepEqual(t.addressIn, ['ул. Ленина, д. 1', 'пос. Остафьево, д. 3']);
  assert.ok(!t.addressContains);
  assert.match(ui.describeTarget(t), /адрес: ул\. Ленина, д\. 1 или пос\. Остафьево, д\. 3/);
  const many = ui.buildTarget(labOption, ui.normalizeForm({ whenPreset: 'asap', where: 'pick', addrPick: ['a, 1', 'b, 2', 'c, 3'] }));
  assert.match(ui.describeTarget(many), /по 3 адресам из списка/);
  const back = ui.formFromTarget(t, labOption, { where: 'any' });
  assert.equal(back.where, 'pick');
  assert.deepEqual(back.addrPick, t.addressIn);
});

test('upgradeForm: «только утром» и подобное из прошлых версий → часы по дням', () => {
  assert.deepEqual(
    (({ whenPreset, timeFrom, timeTo, weekdays, dayTimes }) => ({ whenPreset, timeFrom, timeTo, weekdays, dayTimes }))(ui.upgradeForm({ whenPreset: 'morning', morningTo: '11:00', timeFrom: '15:00' })),
    { whenPreset: 'custom', timeFrom: '', timeTo: '11:00', weekdays: null, dayTimes: null });
  const ev = ui.upgradeForm({ whenPreset: 'evening' });
  assert.equal(ev.timeFrom, '18:00'); assert.equal(ev.timeTo, '');
  const w = ui.upgradeForm({ whenPreset: 'work', workTo: '08:30' });
  assert.equal(w.timeFrom, '18:00'); assert.equal(w.timeTo, '08:30');
  assert.equal(w.morningTo, undefined);
  const asap = ui.upgradeForm({ whenPreset: 'asap', where: 'contains', addrAny: ['Ленина'] });
  assert.equal(asap.whenPreset, 'asap');
  assert.equal(asap.where, 'list', 'старый фильтр «Подходят/Кроме» остаётся как был');
  assert.deepEqual(asap.addrPick, []);
  // Новое время собирается в ту же цель, что давал старый пресет.
  const old = ui.buildTarget(labOption, ui.normalizeForm({ whenPreset: 'morning', morningTo: '11:00', where: 'any' }));
  const now = ui.buildTarget(labOption, ui.normalizeForm(ui.upgradeForm({ whenPreset: 'morning', morningTo: '11:00', where: 'any' })));
  assert.equal(ui.describeTarget(now), ui.describeTarget(old));
});

test('pickFromTags: старый фильтр адреса отмечает подходящие адреса из списка', () => {
  const { addressMatches } = require('../core/filters.js');
  const list = ['ул. Знамя Труда, д. 15', 'пос. Остафьево, д. 3', 'Шишкин лес, д. 30'];
  assert.deepEqual(ui.pickFromTags(list, ['Знамя труда', 'Остафьево'], [], addressMatches), ['ул. Знамя Труда, д. 15', 'пос. Остафьево, д. 3']);
  assert.deepEqual(ui.pickFromTags(list, [], ['Шишкин'], addressMatches), ['ул. Знамя Труда, д. 15', 'пос. Остафьево, д. 3']);
  assert.deepEqual(ui.pickFromTags(list, [], [], addressMatches), []);
});

test('кнопки времени: по умолчанию «любое», готовые кнопки узнаются по времени, иначе «своё…»', () => {
  assert.equal(ui.timeChipOf({ timeFrom: '', timeTo: '' }), 'any');
  assert.equal(ui.timeChipOf({}), 'any');
  assert.equal(ui.timeChipOf({ timeFrom: '', timeTo: '12:00' }), 'morning');
  assert.equal(ui.timeChipOf({ timeFrom: '12:00', timeTo: '18:00' }), 'day');
  assert.equal(ui.timeChipOf({ timeFrom: '18:00', timeTo: '' }), 'evening');
  assert.equal(ui.timeChipOf({ timeFrom: '', timeTo: '11:00' }), 'own');
  assert.equal(ui.timeChipOf({ timeFrom: '', timeTo: '', timeChip: 'own' }), 'own', '«своё…» нажали, поля ещё пустые');
  // «Только утром» из 0.1.9 после upgradeForm попадает на кнопку «утром».
  assert.equal(ui.timeChipOf(ui.upgradeForm({ whenPreset: 'morning' })), 'morning');
  assert.equal(ui.timeChipOf(ui.upgradeForm({ whenPreset: 'evening' })), 'evening');
});

test('кнопки времени: «утром» у отмеченных дней даёт цель «до 12:00», без dayTimes', () => {
  const t = ui.buildTarget(option, ui.normalizeForm({ whenPreset: 'custom', where: 'any', mode: 'auto', weekdays: [0, 1, 2, 3, 4], timeFrom: '', timeTo: '12:00', timeChip: null, dayTimes: null }));
  assert.equal(t.timeTo, '12:00');
  assert.equal(t.timeFrom, null);
  assert.deepEqual(t.weekdays, [0, 1, 2, 3, 4]);
  assert.equal(t.dayTimes, undefined);
  assert.equal('timeChip' in t, false, 'кнопка времени в цель не попадает');
});

test('разное время в разные дни: строки заполнены общим временем, одинаковые сворачиваются обратно', () => {
  const dt = {};
  for (let i = 0; i < 7; i++) dt[String(i)] = { from: '', to: '12:00' };
  const same = ui.buildTarget(option, ui.normalizeForm({ whenPreset: 'custom', where: 'any', mode: 'auto', weekdays: [0, 1, 2, 3, 4], dayTimes: dt }));
  assert.equal(same.timeTo, '12:00');
  assert.equal(same.dayTimes, undefined);
  const diff = ui.buildTarget(option, ui.normalizeForm({ whenPreset: 'custom', where: 'any', mode: 'auto', weekdays: [0, 1, 2, 3, 4], dayTimes: { ...dt, 2: { from: '18:00', to: '' } } }));
  assert.deepEqual(diff.dayTimes['2'], { from: '18:00', to: '' });
  assert.deepEqual(diff.dayTimes['0'], { from: '', to: '12:00' });
  assert.equal(diff.dayTimes['5'], undefined, 'суббота не отмечена');
  const back = ui.formFromTarget(diff);
  assert.ok(back.dayTimes, 'при правке поиск откроется строками по дням');
});

test('врачи из списка: цель с doctorIn, описание и восстановление при правке', () => {
  const doc = { id: 'appt:9', scenario: 'shiftDoctor', title: 'Терапевт', current: '2026-09-30T13:45:00+03:00', supported: true, source: { appointmentId: 9 } };
  const form = { whenPreset: 'asap', where: 'any', mode: 'auto', doctor: 'pick',
    docPick: [{ id: '5', name: 'Иванова И.И.' }, { id: 5, name: 'Иванова И.И.' }, { id: '7', name: 'Петров П.П.' }] };
  const t = ui.buildTarget(doc, ui.normalizeForm(form));
  assert.deepEqual(t.doctorIn, [{ id: '5', name: 'Иванова И.И.' }, { id: '7', name: 'Петров П.П.' }], 'без повторов');
  assert.equal(t.doctorContains, null);
  assert.match(ui.describeTarget(t), /к врачам Иванова И\.И\. или Петров П\.П\./);
  const back = ui.formFromTarget(t, doc);
  assert.equal(back.doctor, 'pick');
  assert.deepEqual(back.docPick, t.doctorIn);
  assert.equal(ui.doctorInText([{ id: '1', name: 'А' }, { id: '2', name: 'Б' }, { id: '3', name: 'В' }]), 'к 3 врачам из списка');
  assert.equal(ui.doctorInText([{ id: '1', name: 'Иванова И.И.' }]), 'к врачу Иванова И.И.');
  const anyDoc = ui.buildTarget(doc, ui.normalizeForm({ ...form, doctor: 'any' }));
  assert.equal('doctorIn' in anyDoc, false, '«к любому врачу»: поля нет');
});
