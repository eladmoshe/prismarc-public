import assert from 'node:assert/strict';
import { test } from 'node:test';
import { disconnectCalendar, calendarRedirectUrl, createCalendarAuthUrl, parseCalendarAuthResponse } from '../../calendar-auth.js';
import { CALENDAR_DEFAULT_COLOR_KEY, CALENDAR_EVENTS_ENDPOINT, CALENDAR_READ_SCOPE, calendarFavoriteUrl,
    getCalendarDefaultColor, getCalendarHideTitles } from '../../calendar-config.js';
import { CalendarPreview } from '../../calendar-preview.js';
import { HOUR, getLocalCalendarDay, listCalendarEvents, placeCalendarEvents } from '../../calendar-events.js';

const callback = calendarRedirectUrl('abcdefghijklmnopabcdefghijklmnop');
const state = 'local-fixture-state';
const clientId = '123456789-fixtureclient.apps.googleusercontent.com';
const token = 'synthetic-fixture-data';

function fragment(params = {}) {
    return new URLSearchParams({
        access_token: token, state, scope: CALENDAR_READ_SCOPE, expires_in: '3600', token_type: 'Bearer', ...params
    });
}

test('Calendar preview recognizes HTTPS Google Calendar Favorites', () => {
    for (const url of ['https://calendar.google.com.example.org', 'https://calendar.google.com@x.test',
        'https://x@calendar.google.com', 'http://calendar.google.com', 'https://calendar.google.com:444/', 'not a url']) {
        assert.equal(calendarFavoriteUrl(url), null);
    }
    assert.equal(calendarFavoriteUrl('https://calendar.google.com/calendar/u/2/r/day').origin, 'https://calendar.google.com');
});

test('Google auth uses the exact callback, an unhinted account chooser and one owned-events read scope', () => {
    assert.equal(CALENDAR_READ_SCOPE, 'https://www.googleapis.com/auth/calendar.events.owned.readonly');
    const url = new URL(createCalendarAuthUrl(clientId, callback, state));
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.pathname, '/o/oauth2/v2/auth');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        client_id: clientId, redirect_uri: callback, response_type: 'token',
        scope: CALENDAR_READ_SCOPE, state, prompt: 'select_account'
    });
});

test('OAuth response validates destination, state, format, scope and expiry', () => {
    assert.deepEqual(parseCalendarAuthResponse(`${callback}#${fragment()}`, callback, state, 100), {
        token, expiresAt: 3600100
    });
    assert.equal(parseCalendarAuthResponse(`${callback}#${fragment({ expires_in: '7200' })}`, callback, state, 0).expiresAt, 3600000);
    for (const result of [
        `https://example.test/google-calendar#${fragment()}`,
        `${callback}/other#${fragment()}`, `${callback}?${fragment()}`,
        `${callback}?unexpected=true#${fragment()}`,
        `${callback}#${fragment()}&state=${state}`,
        `${callback}#${fragment()}&access_token=${token}`,
        ...[{ state: 'different' }, { scope: 'other' }, { scope: `${CALENDAR_READ_SCOPE} other` },
            { expires_in: '0' }, { expires_in: '-42' }, { expires_in: 'Infinity' }, { token_type: 'Other' },
            { access_token: 'bad\nheader' }, { error: 'access_denied' }].map(params => `${callback}#${fragment(params)}`)
    ]) assert.throws(() => parseCalendarAuthResponse(result, callback, state), /Invalid Calendar sign-in/);
});

test('Calendar day uses local midnights through DST changes', () => {
    const original = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
        const spring = getLocalCalendarDay(new Date(2026, 2, 8, 12));
        const fall = getLocalCalendarDay(new Date(2026, 10, 1, 12));
        assert.equal(spring.date, '2026-03-08');
        assert.equal((spring.end - spring.start) / HOUR, 23);
        assert.equal((fall.end - fall.start) / HOUR, 25);
    } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
    }
});

test('Calendar blocks clip across midnight and use separate columns for overlaps', () => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const start = +day.start;
    const events = [
        { title: 'overnight', start: start - HOUR, end: start + HOUR },
        { title: 'overlap', start: start + HOUR / 2, end: start + 2 * HOUR },
        { title: 'later', start: start + 3 * HOUR, end: start + 4 * HOUR }
    ];
    assert.deepEqual(placeCalendarEvents(events, day).map(({ title, column, columns, top, height }) =>
        ({ title, column, columns, top, height })), [
        { title: 'overnight', column: 0, columns: 2, top: 0, height: 1 },
        { title: 'overlap', column: 1, columns: 2, top: .5, height: 1.5 },
        { title: 'later', column: 0, columns: 1, top: 3, height: 1 }
    ]);
});

test('Calendar events query requests only today and keeps events regardless of unsolicited attendee status', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push({ url: new URL(url), options });
        if (requests.length === 1) return Response.json({
            nextPageToken: 'next synthetic page',
            items: [
                { summary: 'Declined but still shown', colorId: '9', attendees: [{ self: true, responseStatus: 'declined' }],
                    start: { date: day.date }, end: { date: '2026-11-19' } },
                { summary: 'All day', colorId: '__proto__', color: '#aabbcc', start: { date: '2026-11-17' }, end: { date: '2026-11-19' } },
                { summary: 'Tomorrow', start: { date: '2026-11-19' }, end: { date: '2026-11-20' } },
                { status: 'cancelled', summary: 'Cancelled', start: { date: day.date }, end: { date: '2026-11-19' } }
            ]
        });
        return Response.json({ items: [{ summary: 'Timed', colorId: '4', description: 'private fixture unused',
            htmlLink: 'https://example.com/', start: { dateTime: day.start.toISOString() },
            end: { dateTime: new Date(+day.start + HOUR).toISOString() } }] });
    });
    const result = await listCalendarEvents(token, day, new AbortController().signal);
    assert.deepEqual(result, { events: [
        { title: 'Declined but still shown', color: '#3f51b5', allDay: true },
        { title: 'All day', allDay: true },
        { title: 'Timed', color: '#e67c73', start: +day.start, end: +day.start + HOUR }
    ], partial: false });
    assert.equal(requests.length, 2);
    for (const { url, options } of requests) {
        assert.equal(url.origin + url.pathname, CALENDAR_EVENTS_ENDPOINT);
        assert.equal(url.searchParams.get('timeMin'), day.start.toISOString());
        assert.equal(url.searchParams.get('timeMax'), day.end.toISOString());
        assert.equal(url.searchParams.get('singleEvents'), 'true');
        assertCalendarFields(url, { hideTitles: false });
        assert.equal(url.href.includes(token), false);
        assert.equal(options.headers.Authorization, `Bearer ${token}`);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.referrerPolicy, 'no-referrer');
    }
    assert.equal(requests[1].url.searchParams.get('pageToken'), 'next synthetic page');
});

function assertCalendarFields(url, { hideTitles }) {
    const fields = url.searchParams.get('fields');
    assert.match(fields, /\bnextPageToken\b/);
    assert.match(fields, /\bstart\b/);
    assert.match(fields, /\bend\b/);
    assert.match(fields, /\bstatus\b/);
    assert.doesNotMatch(fields, /attendees|responseStatus/i);
    assert.equal(url.searchParams.has('maxAttendees'), false);
    assert.equal(/\bsummary\b/.test(fields), !hideTitles);
    assert.equal(/\bcolorId\b/.test(fields), !hideTitles);
}

test('Hide titles omits summaries and color IDs on every page and drops unsolicited titles and colors', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const pageTokens = [];
    t.mock.method(globalThis, 'fetch', async url => {
        const query = new URL(url);
        assertCalendarFields(query, { hideTitles: true });
        pageTokens.push(query.searchParams.get('pageToken'));
        if (pageTokens.length === 1) return Response.json({
            nextPageToken: 'second fixture page',
            items: [{ summary: 'Unexpected all-day summary', colorId: '9', start: { date: day.date }, end: { date: '2026-11-19' } }]
        });
        return Response.json({ items: [
            { summary: 'Unexpected timed summary', colorId: '4', start: { dateTime: day.start.toISOString() },
                end: { dateTime: new Date(+day.start + HOUR).toISOString() } },
            { summary: 'Cancelled fixture', status: 'cancelled', start: { date: day.date }, end: { date: '2026-11-19' } }
        ] });
    });
    assert.deepEqual(await listCalendarEvents(token, day, new AbortController().signal, { hideTitles: true }), {
        events: [{ title: 'Busy', allDay: true }, { title: 'Busy', start: +day.start, end: +day.start + HOUR }],
        partial: false
    });
    assert.deepEqual(pageTokens, [null, 'second fixture page']);
});

test('Calendar title mode reads only the explicit local boolean', async t => {
    let stored = {};
    const get = t.mock.fn(async () => stored);
    t.mock.method(globalThis, 'fetch', () => assert.fail('Reading a local setting must not contact Google'));
    globalThis.chrome = { storage: { local: { get } } };
    t.after(() => { delete globalThis.chrome; });
    assert.equal(await getCalendarHideTitles(), false);
    for (const value of [false, 'true', true]) {
        stored = { googleCalendarHideTitles: value };
        assert.equal(await getCalendarHideTitles(), value === true);
    }
    assert.deepEqual(get.mock.calls.map(call => call.arguments), Array.from({ length: 4 }, () => ['googleCalendarHideTitles']));
});

test('Calendar default color reads and normalizes only six-digit hex from local settings', async t => {
    let stored = {};
    const get = t.mock.fn(async () => stored);
    t.mock.method(globalThis, 'fetch', () => assert.fail('Reading a local setting must not contact Google'));
    globalThis.chrome = { storage: { local: { get } } };
    t.after(() => { delete globalThis.chrome; });

    assert.equal(await getCalendarDefaultColor(), null);
    for (const value of [null, 0xabcdef, '#abc', '#abcdef00', '#aabbcc\n', ' #aabbcc', 'var(--example)', '#aabbcc;']) {
        stored = { [CALENDAR_DEFAULT_COLOR_KEY]: value };
        assert.equal(await getCalendarDefaultColor(), null);
    }
    stored = { [CALENDAR_DEFAULT_COLOR_KEY]: '#ABCDEF' };
    assert.equal(await getCalendarDefaultColor(), '#abcdef');
    for (const call of get.mock.calls) assert.deepEqual(call.arguments, ['googleCalendarDefaultColor']);
});

test('A failed Calendar settings open preserves consent for visible sign-in', async t => {
    globalThis.document = { activeElement: null };
    globalThis.chrome = { runtime: { getURL: path => `chrome-extension://fixture/${path}` } };
    t.after(() => { delete globalThis.document; delete globalThis.chrome; });
    const preview = Object.assign(Object.create(CalendarPreview.prototype), {
        anchor: {}, card: { contains: () => false, classList: { toggle() {} } },
        headerTitle: {}, date: {}, source: {}, statusTitle: {}, status: {}, settings: {}, settingsError: { hidden: true },
        schedule: {}, allDay: {}, allDayRow: {}, signIn: {}, refresh: {}, footer: {},
        openTab: t.mock.fn(async () => { throw new Error('Fixture tab open failed'); }),
        close: t.mock.fn()
    });
    preview.setLoadState('disconnected');
    const consent = preview.status.textContent;
    assert.match(consent, /read-only.*events.*calendars you own/i);
    assert.match(consent, /today.*primary calendar/i);
    await preview.openSettings();
    assert.equal(preview.openTab.mock.callCount(), 1);
    assert.equal(preview.close.mock.callCount(), 0);
    assert.equal(preview.settings.disabled, false);
    assert.equal(preview.signIn.hidden, false);
    assert.equal(preview.status.textContent, consent);
    assert.equal(preview.settingsError.hidden, false);
    assert.match(preview.settingsError.textContent, /could not open calendar settings/i);
});

test('Escape from a focused Favorite menu item belongs to the context menu, not the Calendar preview', t => {
    const menuItem = { closest: () => null };
    globalThis.document = { activeElement: menuItem };
    t.after(() => { delete globalThis.document; });
    const favorite = { contains: node => node === favorite, focus: t.mock.fn() };
    const preview = Object.assign(Object.create(CalendarPreview.prototype), {
        anchor: favorite, card: { contains: () => false }, close: t.mock.fn()
    });
    const event = { key: 'Escape', target: menuItem, preventDefault: t.mock.fn(), stopPropagation: t.mock.fn() };
    preview.keydown(event);
    assert.equal(event.preventDefault.mock.callCount(), 0);
    assert.equal(event.stopPropagation.mock.callCount(), 0);
    assert.equal(favorite.focus.mock.callCount(), 0);
    assert.equal(document.activeElement, menuItem);
});

function previewLoadFixture(t, { expiresAt = Date.now() + 600_000, readTitleMode = async () => false } = {}) {
    const day = getLocalCalendarDay();
    let session = { id: 'fixture-session', clientId, token, expiresAt };
    globalThis.chrome = {
        storage: {
            local: { get: async key => key === 'googleCalendarHideTitles'
                ? { [key]: await readTitleMode() } : { [key]: clientId } },
            session: {
                get: async () => ({ googleCalendarSession: session }),
                set: async ({ googleCalendarSession }) => { session = googleCalendarSession; }
            }
        },
        permissions: { contains: async () => true }
    };
    const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_key, callback) => callback() } });
    // Exercise the real load path without constructing a DOM or running the preview's 15s clock.
    const preview = Object.assign(Object.create(CalendarPreview.prototype), {
        anchor: {}, day, cache: null, setLoadState: t.mock.fn(), showResults: t.mock.fn(), renderEvents: t.mock.fn(),
        renderDay(today) { this.day = today; }
    });
    t.after(() => {
        delete globalThis.chrome;
        if (locks) Object.defineProperty(navigator, 'locks', locks);
        else delete navigator.locks;
        preview.clearCache();
    });
    return { preview, day, sessionId: session.id };
}

function fixtureCalendarResponse(day) {
    return Response.json({ items: [{ summary: 'Obsolete title', start: { date: day.date },
        end: { date: getLocalCalendarDay(day.end).date } }] });
}

async function waitForLoadGate(gate, loading) {
    const completed = Symbol('load completed');
    const value = await Promise.race([gate, loading.then(() => completed)]);
    assert.notEqual(value, completed, 'Preview returned before reaching the test gate');
    return value;
}

test('Preview drops a titled result if the local mode changed before the storage notification', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 18, 12) });
    let hideTitles = false;
    const { preview, day } = previewLoadFixture(t, { readTitleMode: async () => hideTitles });
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: response, resolve: deliver } = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', url => {
        markStarted(new URL(url));
        return response;
    });
    const loading = preview.load();
    const request = await waitForLoadGate(started, loading);
    hideTitles = true;
    deliver(fixtureCalendarResponse(day));
    await loading;
    assertCalendarFields(request, { hideTitles: false });
    assert.equal(preview.cache, null);
    assert.equal(preview.showResults.mock.callCount(), 0);
});

for (const source of ['cache hit', 'late response']) {
    for (const boundary of ['session expiry', 'local midnight']) {
        test(`Preview rejects a ${source} crossing ${boundary} without a clock tick`, async t => {
            const cached = source === 'cache hit';
            const rollsOver = boundary === 'local midnight';
            const start = new Date(2026, 10, 18, ...(rollsOver ? [23, 59, 59, 990] : [12]));
            t.mock.timers.enable({ apis: ['Date'], now: start });
            const cutoff = +start + 10;
            const gate = Promise.withResolvers();
            const release = Promise.withResolvers();
            const { preview, day, sessionId } = previewLoadFixture(t, {
                expiresAt: rollsOver ? +start + 600_000 : cutoff,
                async readTitleMode() {
                    if (cached) {
                        gate.resolve();
                        await release.promise;
                    }
                    return false;
                }
            });
            const fetch = t.mock.method(globalThis, 'fetch', async () => {
                if (!cached) {
                    gate.resolve();
                    await release.promise;
                }
                return fixtureCalendarResponse(day);
            });
            if (cached) preview.cache = {
                day: day.key, sessionId, hideTitles: false, fetchedAt: +start,
                events: [{ title: 'Cached fixture title', allDay: true }], partial: false
            };
            const loading = preview.load();
            await waitForLoadGate(gate.promise, loading);
            assert.equal(fetch.mock.callCount(), cached ? 0 : 1);
            assert.equal(preview.day, day);
            t.mock.timers.setTime(cutoff);
            assert.equal(getLocalCalendarDay().key !== day.key, rollsOver);
            release.resolve();
            await loading;
            assert.equal(preview.showResults.mock.callCount(), 0);
            assert.ok(preview.renderEvents.mock.calls.every(call => !call.arguments[0]?.length));
            assert.equal(preview.setLoadState.mock.calls.at(-1)?.arguments[0], rollsOver ? 'stale' : 'expired');
            assert.equal(fetch.mock.callCount(), cached ? 0 : 1);
            assert.equal(preview.cache, null);
        });
    }
}

test('Calendar query bounds pagination and rejects malformed and oversized responses', async t => {
    const day = getLocalCalendarDay();
    let calls = 0;
    let mode = 'pages';
    t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        if (mode === 'pages') return Response.json({ nextPageToken: String(calls), items: [] });
        if (mode === 'bad') return new Response('<html>sign in</html>');
        if (mode === 'token') return Response.json({ nextPageToken: {}, items: [] });
        if (mode === 'unauthorized') return new Response(null, { status: 401 });
        return Response.json({ items: [], unused: 'X'.repeat(1024 ** 2) });
    });
    const run = () => listCalendarEvents(token, day, new AbortController().signal);
    assert.deepEqual(await run(), { events: [], partial: true });
    assert.equal(calls, 5);
    for (mode of ['bad', 'token', 'oversized']) {
        await assert.rejects(run, { code: 'unavailable' });
    }
    mode = 'unauthorized';
    await assert.rejects(run, { code: 'expired' });
});

test('Disconnect clears local access and posts the token only to the revocation endpoint, including offline failures', async t => {
    const stored = {};
    let removed = 0;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_key, callback) => callback() } });
    t.after(() => { delete navigator.locks; });
    globalThis.chrome = {
        storage: { session: {
            get: async () => ({ ...stored }),
            set: async values => Object.assign(stored, values),
            remove: async key => { delete stored[key]; }
        } },
        permissions: { remove: async () => { removed++; } }
    };
    t.after(() => { delete globalThis.chrome; });
    let online = true;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'https://oauth2.googleapis.com/revoke');
        assert.equal(options.method, 'POST');
        assert.equal(options.body.get('token'), token);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        assert.equal(stored.googleCalendarSession, undefined);
        if (!online) throw new TypeError('Offline');
        return new Response();
    });
    for (const expected of [true, false]) {
        online = expected;
        stored.googleCalendarSession = { token };
        assert.equal(await disconnectCalendar(), expected);
        assert.equal(stored.googleCalendarSession, undefined);
    }
    assert.equal(removed, 2);
});
