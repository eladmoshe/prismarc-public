import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { connectCalendar, restoreCalendar, expireCalendarSession, getCalendarSession, disconnectCalendar, calendarRedirectUrl, createCalendarAuthUrl, parseCalendarAuthResponse,
    calendarEmailMatchesDomain } from '../../calendar-auth.js';
import { CALENDAR_ACCOUNT_ENDPOINT, CALENDAR_ACCOUNT_KEY, CALENDAR_CLIENT_KEY, CALENDAR_SESSION_KEY, CALENDAR_AUTH_SCOPES, CALENDAR_DEFAULT_COLOR_KEY, CALENDAR_EVENTS_ENDPOINT, CALENDAR_HIDE_TITLES_KEY, CALENDAR_READ_SCOPE,
    CALENDAR_PREVIEW_CACHE_KEY, CALENDAR_SHOW_DECLINED_KEY, CALENDAR_STATE_LOCK, calendarFavoriteUrl, getCalendarDefaultColor, getCalendarEventPreferences,
    readCalendarMetrics, readCalendarOpenTraces, saveCalendarEventPreference } from '../../calendar-config.js';
import { CalendarPreview } from '../../calendar-preview.js';
import { HOUR, respondToCalendarEvent, inviteRoomFinder, getCurrentWorkingLocation, getDayWorkingLocation, getLocalCalendarDay, listCalendarEvents, placeCalendarEvents } from '../../calendar-events.js';

const callback = calendarRedirectUrl('abcdefghijklmnopabcdefghijklmnop');
const state = 'local-fixture-state';
const clientId = '123456789-fixtureclient.apps.googleusercontent.com';
const token = 'synthetic-fixture-data';

function fragment(params = {}) {
    return new URLSearchParams({
        access_token: token, state, scope: CALENDAR_AUTH_SCOPES, expires_in: '3600', token_type: 'Bearer', ...params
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
        scope: CALENDAR_AUTH_SCOPES, state, prompt: 'select_account'
    });
});

test('OAuth response validates destination, state, format, scope and expiry', () => {
    assert.deepEqual(parseCalendarAuthResponse(`${callback}#${fragment()}`, callback, state, 100), {
        token, expiresAt: 3600100
    });
    assert.equal(parseCalendarAuthResponse(`${callback}#${fragment({ expires_in: '7200' })}`, callback, state, 0).expiresAt, 3600000);
    assert.equal(parseCalendarAuthResponse(`${callback}#${fragment({ scope: `  ${CALENDAR_AUTH_SCOPES}  ` })}`, callback, state).token, token);
    for (const result of [
        `${callback}#${fragment()}&scope=other`,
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

test('Calendar room email permission is optional and accepts either or both Google scope names', () => {
    const consent = new URL(createCalendarAuthUrl(clientId, callback, state, 'fixture-subject', { requestEmail: true, interactive: true }));
    assert.equal(consent.searchParams.get('scope'), `${CALENDAR_AUTH_SCOPES} email`);
    assert.equal(consent.searchParams.get('prompt'), 'consent');
    assert.equal(consent.searchParams.get('login_hint'), 'fixture-subject');
    assert.deepEqual(parseCalendarAuthResponse(`${callback}#${fragment()}`, callback, state, 100, true), { token, expiresAt: 3600100 });
    const canonicalEmail = 'https://www.googleapis.com/auth/userinfo.email';
    const bothEmailNames = `email ${CALENDAR_READ_SCOPE} ${canonicalEmail} openid`;
    for (const scope of [`${CALENDAR_AUTH_SCOPES} email`, `${CALENDAR_AUTH_SCOPES} ${canonicalEmail}`, bothEmailNames]) {
        const authorized = `${callback}#${fragment({ scope })}`;
        assert.deepEqual(parseCalendarAuthResponse(authorized, callback, state, 100, true), { token, expiresAt: 3600100, emailGranted: true });
        assert.throws(() => parseCalendarAuthResponse(authorized, callback, state, 100), /Invalid Calendar sign-in/);
    }
    for (const scope of [`${bothEmailNames} profile`, `openid email ${canonicalEmail}`, `${CALENDAR_READ_SCOPE} email ${canonicalEmail}`,
        `${bothEmailNames} email`]) {
        const response = `${callback}#${fragment({ scope })}`;
        assert.throws(() => parseCalendarAuthResponse(response, callback, state, 100, true), /Invalid Calendar sign-in/);
    }
});

test('Calendar room eligibility requires a verified account email on the exact configured domain', async () => {
    const domain = 'office.example.test';
    const digest = createHash('sha256').update(domain).digest('hex');
    const email = 'fixture@OFFICE.EXAMPLE.TEST';
    assert.equal(await calendarEmailMatchesDomain({ email, email_verified: true }, digest), true);
    for (const user of [
        { email: 'fixture@personal.example.test', email_verified: true, hd: domain },
        { email: `fixture@sub.${domain}`, email_verified: true },
        { email: `fixture@${domain}.example.test`, email_verified: true },
        { email, email_verified: false },
        { email, email_verified: 'true' },
        { email },
        { hd: domain }
    ]) assert.equal(await calendarEmailMatchesDomain(user, digest), false);
    assert.equal(await calendarEmailMatchesDomain({ email, email_verified: true }, ''), false);
});

test('Calendar day uses local midnights through DST changes', () => {
    const original = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
        const spring = getLocalCalendarDay(new Date(2026, 2, 7, 12), 1);
        const fall = getLocalCalendarDay(new Date(2026, 10, 2, 12), -1);
        assert.equal(spring.date, '2026-03-08');
        assert.equal((spring.end - spring.start) / HOUR, 23);
        assert.equal(spring.start.toISOString(), '2026-03-08T05:00:00.000Z');
        assert.equal(spring.end.toISOString(), '2026-03-09T04:00:00.000Z');
        assert.equal((fall.end - fall.start) / HOUR, 25);
        assert.equal(fall.start.toISOString(), '2026-11-01T04:00:00.000Z');
        assert.equal(fall.end.toISOString(), '2026-11-02T05:00:00.000Z');
    } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
    }
});

test('Calendar half-hour labels follow elapsed time across DST gaps and repeated times', t => {
    const previousZone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    t.after(() => {
        if (previousZone === undefined) delete process.env.TZ;
        else process.env.TZ = previousZone;
        delete globalThis.document;
    });
    globalThis.document = { createElement: () => ({ append(label) { this.label = label; } }) };
    const preview = {
        date: {}, events: null,
        hours: { replaceChildren(...children) { this.slots = children.slice(0, -1); } },
        renderDayLabel() {}, renderEvents() {}, updateNow() {}
    };
    for (const { date, count, transitionHours } of [
        { date: new Date(2026, 2, 8, 12), count: 46, transitionHours: [1, 1, 3, 3] },
        { date: new Date(2026, 10, 1, 12), count: 50, transitionHours: [1, 1, 1, 1] }
    ]) {
        const day = getLocalCalendarDay(date);
        CalendarPreview.prototype.renderDay.call(preview, day);
        const { slots } = preview.hours;
        assert.equal(slots.length, count);
        assert.deepEqual(slots.map(slot => Date.parse(slot.dateTime) - day.start),
            Array.from({ length: count }, (_, index) => index * HOUR / 2));
        assert.deepEqual(slots.slice(2, 6).map(slot => new Date(slot.dateTime).getHours()), transitionHours);
        assert.notEqual(slots[2].label.textContent, slots[3].label.textContent);
        if (count === 50) assert.equal(slots[2].label.textContent, slots[4].label.textContent);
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

test('Calendar events query requests only the selected local date and includes declined events by default', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 16, 12), 2);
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
        return Response.json({ items: [{ summary: 'Timed', colorId: '4', location: '  Room <b>fixture</b>\n east  ', description: 'private fixture unused',
            htmlLink: 'https://example.com/', start: { dateTime: day.start.toISOString() },
            end: { dateTime: new Date(+day.start + HOUR).toISOString() } }] });
    });
    const result = await listCalendarEvents(token, day, new AbortController().signal);
    assert.deepEqual(result, { events: [
        { title: 'Declined but still shown', rsvp: 'declined', color: '#3f51b5', allDay: true },
        { title: 'All day', allDay: true },
        { title: 'Timed', color: '#e67c73', location: 'Room <b>fixture</b> east', start: +day.start, end: +day.start + HOUR }
    ], workingLocations: [], partial: false });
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

test('A two-day Calendar request splits overnight meetings and working locations across a DST change', async t => {
    const original = process.env.TZ;
    process.env.TZ = 'America/New_York';
    t.after(() => {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
    });
    const day = getLocalCalendarDay(new Date(2026, 9, 31, 12));
    const tomorrow = getLocalCalendarDay(day.end);
    const dates = { start: { date: tomorrow.date }, end: { date: '2026-11-02' } };
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [
        { summary: 'Overnight', start: { dateTime: '2026-10-31T23:00:00-04:00' }, end: { dateTime: '2026-11-01T02:00:00-05:00' } },
        { ...dates, summary: 'Tomorrow only', location: 'North office' },
        { ...dates, summary: 'Declined', attendees: [{ self: true, responseStatus: 'declined' }] },
        { ...dates, eventType: 'workingLocation', workingLocationProperties: { type: 'homeOffice' } }
    ] }));
    const read = hideTitles => listCalendarEvents(token, day, new AbortController().signal,
        { includeTomorrow: true, hideTitles, showDeclined: false });
    const visible = await read(false);
    const query = new URL(fetch.mock.calls[0].arguments[0]);
    assert.equal(query.searchParams.get('timeMin'), '2026-10-31T04:00:00.000Z');
    assert.equal(query.searchParams.get('timeMax'), '2026-11-02T05:00:00.000Z');
    assert.deepEqual(visible.events.map(event => event.title), ['Overnight']);
    assert.deepEqual(visible.workingLocations, []);
    assert.deepEqual(visible.tomorrow.events.map(event => event.title), ['Overnight', 'Tomorrow only']);
    assert.equal(visible.tomorrow.partial, false);
    assert.equal(getDayWorkingLocation(visible.tomorrow.workingLocations, tomorrow).label, 'Home');
    const hidden = await read(true);
    assertCalendarFields(new URL(fetch.mock.calls[1].arguments[0]), { hideTitles: true, showDeclined: false });
    assert.deepEqual(hidden.tomorrow.events.map(event => event.title), ['Busy', 'Busy']);
    assert.deepEqual(hidden.tomorrow.workingLocations, []);
    assert.doesNotMatch(JSON.stringify(hidden), /Overnight|Tomorrow only|North office|Home/);
    assert.equal(fetch.mock.callCount(), 2);
});

test('Only visible invitations expose the self response and actionable instance identifiers', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const instance = { id: 'example_20261118T093000Z', etag: '"123"' };
    const self = responseStatus => ({ self: true, responseStatus, email: 'fixture@example.test' });
    const rows = [
        ...['needsAction', 'tentative', 'declined', 'accepted', 'unknown'].map(status => ({
            attendees: [{ responseStatus: 'accepted' }, self(status)]
        })),
        { attendees: [{ responseStatus: 'needsAction' }] },
        { attendees: [self('needsAction'), self('tentative')] },
        { attendees: [self('needsAction')], organizer: { self: true } },
        { attendees: [self('needsAction')], id: '../other' },
        { attendees: [self('needsAction')], etag: '*' }
    ];
    t.mock.method(globalThis, 'fetch', async () => Response.json({ items: rows.map(row => ({
        ...instance, ...row, summary: 'Invitation', start: { date: day.date }, end: { date: '2026-11-19' }
    })) }));
    const read = async hideTitles => (await listCalendarEvents(token, day, new AbortController().signal, { hideTitles })).events;
    const base = { allDay: true, title: 'Invitation' };
    assert.deepEqual(await read(false), [
        ...['needsAction', 'tentative', 'declined', 'accepted'].map(rsvp => ({ ...base, ...instance, rsvp })),
        base, base, base, base,
        { ...base, rsvp: 'needsAction' }, { ...base, rsvp: 'needsAction' }
    ]);
    assert.deepEqual(await read(true), rows.map(() => ({ allDay: true, title: 'Busy' })));
});

for (const [rsvp, responseStatus] of [
    ['needsAction', 'accepted'], ['tentative', 'accepted'], ['declined', 'accepted'],
    ['needsAction', 'declined'], ['tentative', 'declined'], ['accepted', 'declined']
]) test(`RSVP ${rsvp} → ${responseStatus} changes only the verified self response for the selected occurrence`, async t => {
    const event = { id: 'instance_20261118T093000Z', etag: '"123"', rsvp };
    const email = 'guest@example.test';
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push(options.method ?? 'GET');
        assert.equal(url.origin + url.pathname, CALENDAR_EVENTS_ENDPOINT + '/' + event.id);
        assert.equal(url.searchParams.get('maxAttendees'), '1');
        assert.equal(options.headers.Authorization, 'Bearer ' + token);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.referrerPolicy, 'no-referrer');
        assert.ok(options.signal instanceof AbortSignal);
        if (calls.length === 1) {
            assert.match(url.searchParams.get('fields'), /attendees\(self,email,responseStatus,comment,additionalGuests,optional\)/);
            return Response.json({ id: event.id, etag: event.etag, attendees: [
                { email: 'other@example.test' }, { self: true, email, responseStatus: event.rsvp, comment: 'Note', additionalGuests: 1, optional: true }
            ] });
        }
        assert.equal(url.searchParams.get('fields'), 'id,attendees(self,responseStatus)');
        assert.equal(options.headers['If-Match'], event.etag);
        assert.equal(options.headers['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(options.body), { attendeesOmitted: true, attendees: [{ email, responseStatus, comment: 'Note', additionalGuests: 1, optional: true }] });
        return Response.json({ id: event.id, attendees: [{ self: true, responseStatus }] });
    });
    await respondToCalendarEvent(token, event, responseStatus, async write => {
        calls.push('guard');
        await write();
        calls.push('done');
    });
    assert.deepEqual(calls, ['GET', 'guard', 'PATCH', 'done']);
});

for (const responseStatus of ['accepted', 'declined']) test(`RSVP ${responseStatus} rejects unsafe targets, stale invitations and unconfirmed writes without retry`, async t => {
    const event = { id: 'invitation', etag: '"123"', rsvp: 'needsAction' };
    const attendee = { self: true, email: 'guest@example.test', responseStatus: event.rsvp };
    const valid = { id: event.id, etag: event.etag, attendees: [attendee] };
    let current = valid;
    let result;
    let writes = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async (_, options) => {
        if (options.method !== 'PATCH') return Response.json(current);
        writes++;
        return result;
    });
    const respond = (changes, guard = write => write()) => respondToCalendarEvent(token, { ...event, ...changes }, responseStatus, guard);
    for (const changes of [{ id: '..' }, { id: 'bad?path' }, { etag: '*' }, { etag: '"123", "456"' }, { rsvp: responseStatus }, { rsvp: 'unknown' }]) {
        await assert.rejects(respond(changes), { code: 'changed' });
    }
    for (const invalid of ['needsAction', 'tentative', undefined]) {
        await assert.rejects(respondToCalendarEvent(token, event, invalid, write => write()), { code: 'changed' });
    }
    assert.equal(fetch.mock.callCount(), 0);
    for (const changes of [
        { id: 'different' }, { etag: '"456"' }, { status: 'cancelled' }, { organizer: { self: true } },
        { recurrence: ['RRULE:FREQ=WEEKLY'] }, { attendees: [{ ...attendee, self: false }] },
        { attendees: [attendee, attendee] }, { attendees: [{ ...attendee, responseStatus: 'accepted' }] }
    ]) {
        current = { ...valid, ...changes };
        await assert.rejects(respond(), { code: 'changed' });
    }
    current = valid;
    await assert.rejects(respond({}, () => { throw new Error('Disconnected'); }), /Disconnected/);
    assert.equal(writes, 0);
    result = new Response(null, { status: 412 });
    await assert.rejects(respond(), { code: 'changed' });
    result = Response.json({ id: event.id, attendees: [{ responseStatus }] });
    await assert.rejects(respond(), { code: 'unavailable' });
    result = Response.json({ id: event.id, attendees: [{ self: true, responseStatus: responseStatus === 'declined' ? 'accepted' : 'declined' }] });
    await assert.rejects(respond(), { code: 'unavailable' });
    assert.equal(writes, 3);
});

test('Only direct Zoom meetings survive projection, with video preferred over location', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const meeting = 'https://fixture.zoom.us/j/123456789?pwd=fixture&from=calendar';
    const personal = 'https://zoom.us/my/fixture';
    const location = `Room 2 (${personal})`;
    const video = uri => ({ entryPointType: 'video', uri });
    const rows = [
        { location, conferenceData: { entryPoints: [null, video(meeting)] } },
        { location, conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: meeting }] } },
        ...['https://zoom.us.example.test/j/123', 'https://example.test@zoom.us/j/123',
            'https://zoom.us@fixture.test/j/123', 'http://zoom.us/j/123', 'https://zoom.us:8000/j/123',
            'https://zoom.us/redirect', 'https://example.test/?next=https://zoom.us/j/123',
            'javascript:alert(1)'].map(location => ({ location }))
    ];
    t.mock.method(globalThis, 'fetch', async () => Response.json({ items: rows.map(row => ({ ...row,
        start: { date: day.date }, end: { date: '2026-11-19' } })) }));
    const read = async hideTitles => (await listCalendarEvents(token, day, new AbortController().signal, { hideTitles })).events;
    const normal = await read(false);
    assert.deepEqual(normal.map(row => row.zoomUrl), [meeting, personal, ...rows.slice(2).map(() => undefined)]);
    assert.deepEqual(await read(true), rows.map(() => ({ title: 'Busy', allDay: true })));
});

function assertCalendarFields(url, { hideTitles, showDeclined = true }) {
    const fields = url.searchParams.get('fields');
    const base = 'eventType,start(date,dateTime),end(date,dateTime),status';
    const details = 'summary,colorId,location,conferenceData(entryPoints(entryPointType,uri)),' +
        'workingLocationProperties(type,officeLocation(label),customLocation(label)),recurringEventId,created,id,etag,organizer(self)';
    const omitAttendees = hideTitles && showDeclined;
    assert.equal(fields, `nextPageToken,items(${base}${hideTitles ? '' : `,${details}`}${omitAttendees ? '' : ',attendees(self,responseStatus)'})`);
    assert.equal(url.searchParams.get('maxAttendees'), omitAttendees ? null : '1');
}

for (const hideTitles of [false, true]) {
    test(`Declined filter uses only self RSVP on every page (hide titles: ${hideTitles})`, async t => {
        const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
        const allDay = { start: { date: day.date }, end: { date: '2026-11-19' } };
        const timed = { start: { dateTime: day.start.toISOString() }, end: { dateTime: new Date(+day.start + HOUR).toISOString() } };
        let page = 0;
        t.mock.method(globalThis, 'fetch', async url => {
            assertCalendarFields(new URL(url), { hideTitles, showDeclined: false });
            if (++page === 1) return Response.json({ nextPageToken: 'fixture-page', items: [
                { ...allDay, summary: 'Own declined all-day', attendees: [{ self: true, responseStatus: 'declined' }] },
                { ...allDay, summary: 'Missing RSVP', attendees: [{ self: true }], location: ' \n ' },
                { ...timed, summary: 'Another attendee declined', attendees: [
                    { self: false, responseStatus: 'declined', email: 'fixture@example.test', displayName: 'Fixture' },
                    { self: true, responseStatus: 'accepted' }
                ], location: '<img src=fixture>' }
            ] });
            return Response.json({ items: [
                { ...timed, summary: 'Own declined timed', attendees: [{ self: true, responseStatus: 'declined' }] },
                { ...timed, summary: 'Unverified decline', location: 'x'.repeat(400),
                    attendees: [null, { self: 'true', responseStatus: 'declined' }, { responseStatus: 'declined' }] }
            ] });
        });
        const timedPreview = { start: +day.start, end: +day.start + HOUR };
        const events = hideTitles
            ? [{ title: 'Busy', allDay: true }, { title: 'Busy', ...timedPreview }, { title: 'Busy', ...timedPreview }]
            : [{ title: 'Missing RSVP', allDay: true }, { title: 'Another attendee declined', rsvp: 'accepted', location: '<img src=fixture>', ...timedPreview },
                { title: 'Unverified decline', location: 'x'.repeat(300), ...timedPreview }];
        assert.deepEqual(await listCalendarEvents(token, day, new AbortController().signal, { hideTitles, showDeclined: false }),
            { events, workingLocations: [], partial: false });
        assert.equal(page, 2);
    });
}

test('Hide titles omits and discards titles, colors and locations on every page', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const pageTokens = [];
    t.mock.method(globalThis, 'fetch', async url => {
        const query = new URL(url);
        assertCalendarFields(query, { hideTitles: true });
        pageTokens.push(query.searchParams.get('pageToken'));
        if (pageTokens.length === 1) return Response.json({
            nextPageToken: 'second fixture page',
            items: [{ summary: 'Unexpected all-day summary', colorId: '9', location: 'Unexpected room', start: { date: day.date }, end: { date: '2026-11-19' } }]
        });
        return Response.json({ items: [
            { summary: 'Unexpected timed summary', colorId: '4', location: 'Unexpected room', start: { dateTime: day.start.toISOString() },
                end: { dateTime: new Date(+day.start + HOUR).toISOString() } },
            { summary: 'Cancelled fixture', status: 'cancelled', start: { date: day.date }, end: { date: '2026-11-19' } }
        ] });
    });
    assert.deepEqual(await listCalendarEvents(token, day, new AbortController().signal, { hideTitles: true }), {
        events: [{ title: 'Busy', allDay: true }, { title: 'Busy', start: +day.start, end: +day.start + HOUR }],
        workingLocations: [], partial: false
    });
    assert.deepEqual(pageTokens, [null, 'second fixture page']);
});

test('Missing-room checks use the working location at each meeting start and discard eligibility details', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const dateTime = (hour, minute = 0) => new Date(2026, 10, 18, hour, minute).toISOString();
    const timed = (hour, minute = 0) => ({ start: { dateTime: dateTime(hour, minute) },
        end: { dateTime: dateTime(hour + 1, minute) } });
    const allDay = { start: { date: day.date }, end: { date: '2026-11-19' } };
    const meeting = { ...timed(12), organizer: { self: true }, attendees: [
        { self: true, responseStatus: 'accepted' }, { responseStatus: 'accepted' }
    ] };
    const cases = [
        { ...meeting, summary: 'Team planning' },
        { ...meeting },
        { ...meeting, summary: 'Recalibration lunch' },
        { ...meeting, summary: 'Relaunch review' },
        { ...meeting, summary: 'Video only', location: 'https://fixture.zoom.us/j/123456789' },
        { ...meeting, summary: 'Invited meeting', organizer: { self: false }, attendees: [{ self: true, responseStatus: 'accepted' }] },
        { ...meeting, summary: 'Quarterly LAUNCH review' },
        { ...meeting, summary: 'Calendar block', attendees: [{ self: true, responseStatus: 'accepted' }] },
        { ...meeting, summary: 'Physical room', location: 'Meeting Room 2' },
        { ...meeting, summary: 'Numeric room', location: '402' },
        { ...meeting, summary: 'Venue link', location: 'https://maps.example.test/room-402' },
        { ...meeting, summary: 'Hybrid meeting', location: 'Room 402 (https://fixture.zoom.us/j/123456789)' },
        { ...meeting, summary: 'Room resource', attendees: [...meeting.attendees, { resource: true, responseStatus: 'accepted' }] },
        { ...meeting, summary: 'Own decline', attendees: [{ self: true, responseStatus: 'declined' }, { responseStatus: 'accepted' }] },
        { ...meeting, summary: 'Truncated details', attendeesOmitted: true },
        { ...meeting, ...timed(11, 59), summary: 'Starts before office hours' },
        { ...meeting, ...timed(15), summary: 'Starts after office hours' },
        { ...meeting, ...allDay, summary: 'Mixed-location all-day meeting' }
    ];
    const office = { eventType: 'workingLocation', start: { dateTime: dateTime(12) }, end: { dateTime: dateTime(15) },
        workingLocationProperties: { type: 'officeLocation', officeLocation: { label: 'Fixture office' } } };
    let locations = [office];
    const requests = [];
    t.mock.method(globalThis, 'fetch', async url => {
        const request = new URL(url);
        requests.push(request);
        return Response.json(request.searchParams.has('pageToken')
            ? { items: locations }
            : { items: cases, nextPageToken: 'location-fixture' });
    });
    const read = async options => {
        requests.length = 0;
        const result = await listCalendarEvents(token, day, new AbortController().signal, options);
        assert.equal(requests.length, 2);
        return result.events;
    };
    const flagged = events => events.filter(event => event.missingRoom).map(event => event.title);
    const events = await read({ missingRoomEligible: true });
    assert.deepEqual(flagged(events), ['Team planning', 'Untitled event', 'Recalibration lunch', 'Relaunch review', 'Video only', 'Invited meeting']);
    assert.deepEqual(events[0], { title: 'Team planning', start: Date.parse(dateTime(12)), end: Date.parse(dateTime(13)), missingRoom: true });
    assert.ok(events.some(event => event.title === 'Own decline'));
    for (const request of requests) {
        const fields = request.searchParams.get('fields');
        assert.ok(fields.includes('attendees(self,responseStatus,resource)'));
        assert.ok(fields.includes('organizer(self)'));
        assert.ok(fields.includes('attendeesOmitted'));
        assert.equal(request.searchParams.has('maxAttendees'), false);
        assert.doesNotMatch(fields, /email|displayName/);
    }

    locations = [{ ...office, ...allDay }];
    assert.ok(flagged(await read({ missingRoomEligible: true })).includes('Mixed-location all-day meeting'));
    assert.deepEqual(flagged(await read({})), []);
    requests.forEach(request => assertCalendarFields(request, { hideTitles: false }));
    const hidden = await read({ hideTitles: true, missingRoomEligible: true });
    assert.ok(hidden.every(event => event.title === 'Busy' && !Object.hasOwn(event, 'missingRoom')));
    requests.forEach(request => assertCalendarFields(request, { hideTitles: true }));
});

test('Only a domain-configured local Calendar build accepts a fixed room resource', async t => {
    const { createArcifyConfig } = await import('../../vite-plugins/vite-plugin-arcify-extension.js');
    const domain = 'PRISMARC_CALENDAR_MISSING_ROOM_DOMAIN_SHA256';
    const resource = 'PRISMARC_CALENDAR_ROOM_FINDER_EMAIL';
    for (const key of [domain, resource]) {
        const previous = process.env[key];
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
    const recipient = options => JSON.parse(createArcifyConfig(options).define.__PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__);
    process.env[domain] = '';
    process.env[resource] = 'FINDER@resource.calendar.google.com';
    assert.equal(recipient(), '');
    process.env[domain] = createHash('sha256').update('office.example.test').digest('hex');
    assert.equal(recipient(), 'finder@resource.calendar.google.com');
    assert.equal(recipient({ isStore: true }), '');
    process.env[resource] = 'finder@resource.calendar.google.com.example.test';
    assert.throws(() => recipient(), /Google Calendar resource address/);
    delete process.env[resource];
    assert.equal(recipient(), '');
});

test('Office room status follows resource responses across refreshes without caching attendee data', async t => {
    const day = getLocalCalendarDay();
    const dates = { start: { date: day.date }, end: { date: getLocalCalendarDay(day.start, 1).date } };
    const office = { ...dates, eventType: 'workingLocation', workingLocationProperties: { type: 'officeLocation' } };
    const instance = { id: 'teamreview', etag: '"1"' };
    const self = { self: true, responseStatus: 'accepted' };
    const other = { email: 'guest@example.test', displayName: 'Room Finder' };
    const finder = { resource: true, email: 'FINDER@resource.calendar.google.com', displayName: 'Office-0-Room Finder (1)' };
    const room = { resource: true, email: 'room@resource.calendar.google.com' };
    const meeting = { ...dates, ...instance, organizer: { self: true }, attendees: [self, other] };
    globalThis.__PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__ = finder.email.toLowerCase();
    t.after(() => { delete globalThis.__PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__; });
    let item, fields, partial = false, page = 0;
    t.mock.method(globalThis, 'fetch', async url => {
        fields = url.searchParams.get('fields');
        return Response.json({ items: [office, item], ...(partial && { nextPageToken: String(++page) }) });
    });
    const read = async (resources, changes = {}, preferences = {}) => {
        item = { ...meeting, attendees: [...meeting.attendees, ...resources], ...changes };
        const { events } = await listCalendarEvents(token, day, new AbortController().signal, {
            missingRoomEligible: true, ...preferences
        });
        return events[0];
    };
    const base = { allDay: true, title: 'Untitled event' };
    const missing = { ...base, ...instance, missingRoom: true, canAddRoomFinder: true };
    assert.deepEqual(await read([]), missing);
    assert.match(fields, /attendees\(self,responseStatus,resource,email\)/);
    assert.doesNotMatch(fields, /displayName|comment/);
    for (const responseStatus of ['declined', 'tentative', 'needsAction', undefined]) {
        assert.deepEqual(await read([{ ...room, responseStatus }], { location: 'Office-2-Room' }), { ...missing, location: 'Office-2-Room' });
    }
    for (const responseStatus of ['accepted', 'declined', 'tentative', 'needsAction', undefined]) {
        const assigned = { ...finder, responseStatus, displayName: undefined };
        assert.deepEqual(await read([assigned], { location: 'Room Finder' }), { ...base, location: 'Room Finder', roomFinder: true });
        assert.deepEqual(await read([assigned, { ...room, responseStatus: 'accepted' }]), base);
    }
    assert.deepEqual(await read([{ ...room, displayName: 'Room Finder', responseStatus: 'accepted' }]), base);
    assert.deepEqual(await read([finder], { attendeesOmitted: true }), base);
    assert.deepEqual(await read([finder], {}, { hideTitles: true }), { title: 'Busy', allDay: true });
    assert.doesNotMatch(fields, /attendees|email|displayName|guestsCan/);
    assert.deepEqual(await read([finder], {}, { missingRoomEligible: false }), base);
    assert.doesNotMatch(fields, /resource|email|displayName|guestsCan/);
    assert.deepEqual(await read([], { locked: true }), { ...base, missingRoom: true });
    // A partial organizer(self) projection can leave only our attendee record on an invitation.
    assert.deepEqual(await read([], { organizer: undefined, attendees: [self] }), { ...missing, rsvp: 'accepted' });
    assert.deepEqual(await read([], { organizer: undefined, attendees: [self, finder] }), { ...base, ...instance, rsvp: 'accepted', roomFinder: true });
    assert.deepEqual(await read([], { attendees: [self] }), base);
    assert.deepEqual(await read([], { organizer: {}, guestsCanInviteOthers: false }), { ...base, ...instance, missingRoom: true, rsvp: 'accepted' });
    assert.deepEqual(await read([], { organizer: {}, guestsCanSeeOtherGuests: false }), { ...base, ...instance, missingRoom: true, rsvp: 'accepted' });
    partial = true;
    assert.deepEqual(await read([finder]), base);
});

test('Room Finder refuses stale or unsafe writes and preserves all guests on a conditional occurrence edit', async t => {
    const event = { id: 'teamreview_20261230T123000Z', etag: '"123"', missingRoom: true, canAddRoomFinder: true };
    const guest = { email: 'guest@example.test', displayName: 'Guest', responseStatus: 'declined', optional: true, comment: 'Away', additionalGuests: 2 };
    const room = { resource: true, responseStatus: 'declined', email: 'room@resource.calendar.google.com' };
    const finder = { resource: true, email: 'finder@resource.calendar.google.com' };
    const valid = { id: event.id, etag: event.etag, organizer: { self: true }, attendees: [guest, room] };
    let current = valid;
    let response, writes = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url.origin + url.pathname, CALENDAR_EVENTS_ENDPOINT + '/' + event.id);
        assert.equal(url.searchParams.has('maxAttendees'), false);
        assert.equal(options.headers.Authorization, 'Bearer ' + token);
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        if (options.method !== 'PATCH') return Response.json(current);
        writes++;
        assert.equal(options.headers['If-Match'], event.etag);
        assert.deepEqual(JSON.parse(options.body), { attendees: [guest, room, finder] });
        return response;
    });
    const invite = (changes = {}, guard = write => write()) =>
        inviteRoomFinder(token, { ...event, ...changes }, guard);
    await assert.rejects(invite(), { code: 'changed' });
    globalThis.__PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__ = finder.email;
    t.after(() => { delete globalThis.__PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__; });
    for (const changes of [{ id: '../other' }, { etag: '*' }, { roomFinder: true }, { missingRoom: false }, { canAddRoomFinder: false }]) {
        await assert.rejects(invite(changes), { code: 'changed' });
    }
    assert.equal(fetch.mock.callCount(), 0);
    for (const changes of [
        { id: 'different' }, { etag: '"456"' }, { status: 'cancelled' }, { locked: true }, { privateCopy: true },
        { eventType: 'focusTime' }, { recurrence: ['RRULE:FREQ=WEEKLY'] }, { attendeesOmitted: true },
        { summary: 'Launch review' }, { location: 'Physical room', attendees: [guest] },
        { attendees: [guest, {}] }, { attendees: [{ ...guest, asyncOperation: 'inProgress' }] },
        { attendees: [guest, { ...room, responseStatus: 'accepted' }] },
        { attendees: [guest, { ...finder, email: finder.email.toUpperCase(), responseStatus: 'declined' }] },
        { organizer: {}, guestsCanInviteOthers: false, attendees: [guest, { self: true, email: 'me@example.test' }] }
    ]) {
        current = { ...valid, ...changes };
        await assert.rejects(invite(), { code: 'changed' });
    }
    current = valid;
    await assert.rejects(invite({}, () => { throw new Error('Disconnected'); }), /Disconnected/);
    assert.equal(writes, 0);
    response = new Response(null, { status: 412 });
    await assert.rejects(invite(), { code: 'changed' });
    response = Response.json(valid);
    await assert.rejects(invite(), { code: 'unavailable' });
    response = Response.json({ ...valid, attendees: [guest, room, { ...finder, responseStatus: 'declined' }] });
    await invite({ roomFinderEmail: 'other@resource.calendar.google.com' });
    assert.equal(writes, 3);
});

test('Calendar separates working locations from events and keeps only their display and priority fields', async t => {
    const previousZone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    t.after(() => {
        if (previousZone === undefined) delete process.env.TZ;
        else process.env.TZ = previousZone;
    });
    const day = getLocalCalendarDay(new Date(2026, 10, 1, 12));
    const allDay = { eventType: 'workingLocation', start: { date: day.date }, end: { date: '2026-11-02' } };
    const timed = {
        eventType: 'workingLocation', start: { dateTime: '2026-11-01T01:30:00-04:00' }, end: { dateTime: '2026-11-01T01:30:00-05:00' }
    };
    const office = { ...allDay, summary: 'Ignored office summary', recurringEventId: 'fixture-series',
        created: '2026-10-01T00:00:00Z', workingLocationProperties: {
            type: 'officeLocation', officeLocation: { label: '  North  Office \n ', buildingId: 'fixture-building', deskId: 'fixture-desk' }
        } };
    const home = { ...allDay, summary: 'Ignored home summary', workingLocationProperties: { type: 'homeOffice' } };
    const custom = { ...timed, location: 'Ignored ordinary event location', recurringEventId: 'fixture-timed-series',
        workingLocationProperties: { type: 'customLocation', customLocation: { label: '<b>' + 'x'.repeat(400) } } };
    const ordinary = { summary: 'Regular meeting', start: allDay.start, end: allDay.end, workingLocationProperties: home.workingLocationProperties };
    t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [office, home, custom, ordinary,
        { ...home, status: 'cancelled' }, { ...home, end: { date: '2026-11-03' } },
        { ...home, start: { date: '2026-11-02' } }, { ...home, workingLocationProperties: { type: 'unknown' } },
        { ...timed, end: timed.start, workingLocationProperties: home.workingLocationProperties }
    ] }));
    const read = hideTitles => listCalendarEvents(token, day, new AbortController().signal, { hideTitles });
    const result = await read(false);
    assert.deepEqual(result.events, [{ title: 'Regular meeting', allDay: true }]);
    const allDayRange = { start: +day.start, end: +day.end, allDay: true };
    const customRange = { start: Date.parse(timed.start.dateTime), end: Date.parse(timed.end.dateTime), allDay: false };
    const customLabel = '<b>' + 'x'.repeat(297);
    assert.deepEqual(result.workingLocations, [
        { type: 'officeLocation', label: 'North Office', ...allDayRange, recurring: true, created: Date.parse(office.created) },
        { type: 'homeOffice', label: 'Home', ...allDayRange, recurring: false, created: null },
        { type: 'customLocation', label: customLabel, ...customRange, recurring: true, created: null }
    ]);
    const current = now => getCurrentWorkingLocation(result.workingLocations, now);
    assert.deepEqual(current(+day.start), { type: 'homeOffice', label: 'Home' });
    assert.deepEqual(current(customRange.start), { type: 'customLocation', label: customLabel });
    assert.deepEqual(current(customRange.end), { type: 'homeOffice', label: 'Home' });
    assert.deepEqual(current(+day.end - 1), { type: 'homeOffice', label: 'Home' });
    assert.equal(current(+day.end), null);
    assert.deepEqual(await read(true), { events: [{ title: 'Busy', allDay: true }], workingLocations: [], partial: false });
});

test('Working location precedence uses one-off status, later start, shorter duration, and newer creation in order', () => {
    const earlier = 9 * HOUR;
    const later = 10 * HOUR;
    const end = 15 * HOUR;
    const start = { type: 'officeLocation', label: 'Fixture office', start: earlier, end, allDay: false, recurring: false, created: 2000 };
    const finish = { ...start, type: 'customLocation', label: 'Fixture location' };
    const cases = [
        ['one-off', { ...start, recurring: true, start: later }, { ...finish, created: null }],
        ['later start', { ...start, end: end - HOUR }, { ...finish, start: later, created: null }],
        ['shorter duration', start, { ...finish, end: end - HOUR, created: null }],
        ['newer creation', start, { ...finish, created: 3000 }],
        ['known creation', { ...start, created: null }, finish],
        ['type breaks complete priority ties', start, { ...finish, label: 'Later label' }],
        ['label breaks ties within one type', { ...start, created: null }, { ...start, created: null, label: 'Annex' }]
    ];
    for (const [name, other, preferred] of cases) {
        const expected = { type: preferred.type, label: preferred.label };
        assert.deepEqual(getCurrentWorkingLocation([other, preferred], later), expected, name);
        assert.deepEqual(getCurrentWorkingLocation([preferred, other], later), expected, name);
    }
    assert.equal(getCurrentWorkingLocation([start, finish], earlier - 1), null);
    assert.equal(getCurrentWorkingLocation([start, finish], end), null);
});

test('A selected date shows a working location only when it is consistent through the whole local day', () => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12), -1);
    const office = { type: 'officeLocation', label: 'Fixture office' };
    const booked = { ...office, allDay: true, start: +day.start, end: +day.end };
    const changeStart = +day.start + 8 * HOUR;
    const changeEnd = changeStart + HOUR;
    const change = { ...office, allDay: false, start: changeStart, end: changeEnd };
    assert.deepEqual(getDayWorkingLocation([booked, change], day), office);
    assert.equal(getDayWorkingLocation([booked, { ...change, label: 'Other office' }], day), null);
    assert.equal(getDayWorkingLocation([booked, { ...change, type: 'homeOffice', label: 'Home' }], day), null);
    assert.equal(getDayWorkingLocation([change], day), null);
});

test('Working locations do not consume the ordinary event budget, including with Hide event titles', async t => {
    const day = getLocalCalendarDay(new Date(2026, 10, 18, 12));
    const dates = { start: { date: day.date }, end: { date: '2026-11-19' } };
    const workingLocation = { ...dates, eventType: 'workingLocation', workingLocationProperties: { type: 'officeLocation' } };
    let page = 0;
    t.mock.method(globalThis, 'fetch', async () => ++page <= 4
        ? Response.json({ items: Array.from({ length: 250 }, () => workingLocation), nextPageToken: `fixture-page-${page}` })
        : Response.json({ items: [workingLocation, { ...dates, summary: 'Regular meeting' }] }));
    const read = hideTitles => listCalendarEvents(token, day, new AbortController().signal, { hideTitles });
    const visible = await read(false);
    assert.equal(page, 5);
    assert.equal(visible.workingLocations.length, 1000);
    assert.deepEqual(getCurrentWorkingLocation(visible.workingLocations, +day.start), { type: 'officeLocation', label: 'Office' });
    assert.deepEqual(visible.events, [{ title: 'Regular meeting', allDay: true }]);
    assert.equal(visible.partial, true);
    page = 0;
    assert.deepEqual(await read(true), { events: [{ title: 'Busy', allDay: true }], workingLocations: [], partial: false });
    assert.equal(page, 5);
});

test('Calendar event preferences read local booleans and default to showing titles and declined events', async t => {
    let stored = {};
    const get = t.mock.fn(async () => stored);
    t.mock.method(globalThis, 'fetch', () => assert.fail('Reading a local setting must not contact Google'));
    globalThis.chrome = { storage: { local: { get } } };
    t.after(() => { delete globalThis.chrome; });
    assert.deepEqual(await getCalendarEventPreferences(), { hideTitles: false, showDeclined: true });
    for (const value of [false, 'false', null, true]) {
        stored = { [CALENDAR_HIDE_TITLES_KEY]: value, [CALENDAR_SHOW_DECLINED_KEY]: value };
        assert.deepEqual(await getCalendarEventPreferences(), { hideTitles: value === true, showDeclined: value !== false });
    }
    for (const call of get.mock.calls) assert.deepEqual(call.arguments, [[CALENDAR_HIDE_TITLES_KEY, CALENDAR_SHOW_DECLINED_KEY]]);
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
        anchor: {}, card: { style: {}, contains: () => false, classList: { toggle() {} } },
        headerTitle: {}, date: {}, dayNavigation: {}, source: {}, statusRegion: {}, statusTitle: {}, status: {}, settings: {},
        settingsError: { hidden: true },
        schedule: {}, allDay: {}, allDayRow: {}, signIn: {}, refresh: {}, footer: {},
        openTab: t.mock.fn(async () => { throw new Error('Fixture tab open failed'); }),
        close: t.mock.fn()
    });
    preview.setLoadState('disconnected');
    const consent = preview.status.textContent;
    assert.match(consent, /read-only.*events.*calendars you own/i);
    assert.match(consent, /today and tomorrow together.*primary calendar.*within three days of today/i);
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

function storageAreaFixture(values = {}) {
    return {
        async get(keys) {
            const selected = Array.isArray(keys) ? keys : [keys];
            return structuredClone(Object.fromEntries(selected.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]])));
        },
        async set(data) {
            Object.assign(values, structuredClone(data));
        },
        async remove(keys) {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key];
        }
    };
}

function previewLoadFixture(t, { expiresAt = Date.now() + HOUR, readPreferences = async () => ({}) } = {}) {
    const day = getLocalCalendarDay();
    const sessionValues = { [CALENDAR_SESSION_KEY]: { id: 'fixture-session', clientId, token, expiresAt } };
    const localValues = { [CALENDAR_CLIENT_KEY]: clientId };
    const local = storageAreaFixture(localValues);
    globalThis.chrome = {
        storage: {
            local: {
                ...local,
                get: async keys => Array.isArray(keys) ? { ...await local.get(keys), ...await readPreferences() } : local.get(keys)
            },
            session: storageAreaFixture(sessionValues)
        },
        permissions: { contains: async () => true }
    };
    const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    const lockQueue = new Map();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
        request(name, options, callback = options) {
            const operation = (lockQueue.get(name) ?? Promise.resolve()).then(() => {
                options.signal?.throwIfAborted();
                return callback({ name });
            });
            lockQueue.set(name, operation.catch(() => {}));
            return operation;
        }
    } });
    const previews = [];
    function createPreview() {
        // Exercise the real load path without constructing a DOM or running the 15s clock.
        const preview = Object.assign(Object.create(CalendarPreview.prototype), {
            anchor: { setAttribute() {} }, card: { style: {} }, settingsError: {}, day, today: day, dayOffset: 0,
            cache: null, setLoadState: t.mock.fn(),
            showResults: t.mock.fn(), renderEvents: t.mock.fn(), setFetching: t.mock.fn(),
            renderDay(day, offset = 0) { this.day = day; this.dayOffset = offset; }
        });
        previews.push(preview);
        return preview;
    }
    t.after(() => {
        for (const preview of previews) {
            preview.cancelLoad();
            preview.clearCache();
        }
        delete globalThis.chrome;
        if (locks) Object.defineProperty(navigator, 'locks', locks);
        else delete navigator.locks;
    });
    return {
        preview: createPreview(), day, createPreview,
        changeSession(values) { Object.assign(sessionValues[CALENDAR_SESSION_KEY], values); },
        setClient(value) { localValues[CALENDAR_CLIENT_KEY] = value; }
    };
}

function fixtureCalendarResponse(day, summary = 'Obsolete title', tomorrowTitle) {
    const tomorrow = getLocalCalendarDay(day.end);
    const items = [{ summary, start: { date: day.date }, end: { date: tomorrow.date } }];
    if (tomorrowTitle) items.push({ summary: tomorrowTitle, start: { date: tomorrow.date },
        end: { date: getLocalCalendarDay(tomorrow.end).date } });
    return Response.json({ items });
}

async function waitForLoadGate(gate, loading) {
    const completed = Symbol('load completed');
    const value = await Promise.race([gate, loading.then(() => completed)]);
    assert.notEqual(value, completed, 'Preview returned before reaching the test gate');
    return value;
}

test('An RSVP in another window supersedes an older schedule without reporting lost access', async t => {
    const { preview, day } = previewLoadFixture(t);
    t.mock.method(globalThis, 'fetch', async () => {
        await chrome.storage.session.set({ [CALENDAR_PREVIEW_CACHE_KEY]: { revision: 'updated' } });
        return fixtureCalendarResponse(day);
    });
    await preview.load();
    assert.equal(preview.showResults.mock.callCount(), 0);
    assert.match(preview.setLoadState.mock.calls.at(-1).arguments[1], /updated elsewhere.*Refresh/);
});

test('Preview drops a titled result if the local mode changed before the storage notification', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 18, 12) });
    let hideTitles = false;
    const { preview, day } = previewLoadFixture(t, { readPreferences: async () => ({ [CALENDAR_HIDE_TITLES_KEY]: hideTitles }) });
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
            let prime = cached;
            const { preview, day } = previewLoadFixture(t, {
                expiresAt: rollsOver ? +start + 600_000 : cutoff,
                async readPreferences() {
                    if (cached && !prime) {
                        gate.resolve();
                        await release.promise;
                    }
                    return {};
                }
            });
            const fetch = t.mock.method(globalThis, 'fetch', async () => {
                if (!cached) {
                    gate.resolve();
                    await release.promise;
                }
                return fixtureCalendarResponse(day, 'Yesterday', 'Next morning');
            });
            if (cached) {
                await preview.load();
                assert.ok(preview.cache);
                preview.showResults.mock.resetCalls();
                prime = false;
            }
            const loading = preview.load({ opening: true });
            await waitForLoadGate(gate.promise, loading);
            assert.equal(fetch.mock.callCount(), 1);
            assert.equal(preview.day, day);
            t.mock.timers.setTime(cutoff);
            assert.equal(getLocalCalendarDay().key !== day.key, rollsOver);
            release.resolve();
            await loading;
            if (cached && rollsOver) {
                assert.deepEqual(preview.showResults.mock.calls.map(call => call.arguments[0].events[0].title), ['Next morning']);
                assert.equal(fetch.mock.callCount(), 1);
                return;
            }
            assert.equal(preview.showResults.mock.callCount(), 0);
            assert.ok(preview.renderEvents.mock.calls.every(call => !call.arguments[0]?.length));
            assert.equal(preview.setLoadState.mock.calls.at(-1)?.arguments[0], rollsOver ? 'stale' : 'expired');
            assert.equal(fetch.mock.callCount(), 1);
            assert.equal(preview.cache, null);
        });
    }
}

test('A recreated sidebar shows even a brand-new Today cache before applying a changed response', async t => {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { preview, createPreview, day } = previewLoadFixture(t);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const fetch = t.mock.method(globalThis, 'fetch', async () => fixtureCalendarResponse(day, 'Original'));
    await preview.load({ opening: true });
    t.mock.timers.setTime(+start + 1);
    fetch.mock.mockImplementationOnce(() => {
        started.resolve();
        return response.promise;
    });
    const recreated = createPreview();
    const loading = recreated.load({ opening: true });
    await waitForLoadGate(started.promise, loading);
    const titles = () => recreated.showResults.mock.calls.map(call => call.arguments[0].events[0].title);
    assert.deepEqual(titles(), ['Original']);
    assert.equal(recreated.setLoadState.mock.callCount(), 0);
    response.resolve(fixtureCalendarResponse(day, 'Updated'));
    await loading;
    assert.deepEqual(titles(), ['Original', 'Updated']);
    const { [CALENDAR_PREVIEW_CACHE_KEY]: stored } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(stored.snapshot.events[0].title, 'Updated');
    assert.equal(fetch.mock.callCount(), 2);
});

test('Calendar opens every two minutes show the previous result and refresh every time', async t => {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { preview, day } = previewLoadFixture(t);
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => fixtureCalendarResponse(day, 'Schedule ' + ++requests));
    const anchor = preview.anchor;
    for (let minute = 0; minute < 20; minute += 2) {
        t.mock.timers.setTime(+start + minute * 60_000);
        preview.anchor = anchor;
        preview.showResults.mock.resetCalls();
        preview.setLoadState.mock.resetCalls();
        await preview.load({ opening: true });
        const titles = preview.showResults.mock.calls.map(call => call.arguments[0].events[0].title);
        const previous = minute / 2;
        assert.deepEqual(titles, previous ? ['Schedule ' + previous, 'Schedule ' + (previous + 1)] : ['Schedule 1']);
        assert.equal(preview.setLoadState.mock.calls.some(call => call.arguments[0] === 'loading'), !previous);
        preview.close();
    }
    assert.equal(requests, 10);
});

function measuredPreview(t) {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const fixture = previewLoadFixture(t);
    globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__ = true;
    t.after(() => { delete globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__; });
    chrome.extension = { inIncognitoContext: false };
    chrome.management = { getSelf: async () => ({ installType: 'development' }) };
    const fetch = t.mock.method(globalThis, 'fetch', async () => fixtureCalendarResponse(fixture.day));
    const drain = () => navigator.locks.request('calendarOpenMetrics', () => {});
    return { ...fixture, fetch, start, drain };
}

function menuOpener(t, view) {
    const load = t.mock.method(view, 'load');
    view.position = () => {};
    view.setLoadState.mock.mockImplementation(state => { view.loadState = state; });
    t.after(() => view.close());
    return gesture => {
        view.open({ isConnected: true, matches: () => true, setAttribute() {} }, gesture);
        return load.mock.calls.at(-1).result;
    };
}

async function rememberedToday(t, { holdRenewal = false } = {}) {
    const fixture = measuredPreview(t);
    const { preview, changeSession, start, fetch } = fixture;
    const account = { clientId, id: 'fixture-account', subject: 'chosen-fixture' };
    await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: account });
    changeSession({ accountId: account.id });
    const renewing = Promise.withResolvers();
    const grant = Promise.withResolvers();
    chrome.runtime = { id: new URL(callback).hostname.split('.')[0] };
    chrome.identity = {
        getRedirectURL: () => callback,
        launchWebAuthFlow: async ({ url }) => {
            renewing.resolve();
            const state = new URL(url).searchParams.get('state');
            const error = holdRenewal && await grant.promise;
            return `${callback}#${error ? new URLSearchParams({ state, error }) : fragment({ state, access_token: 'renewed-token' })}`;
        }
    };
    // Prime through a manual load so the measured open owns the only diagnostic row.
    fetch.mock.mockImplementationOnce(async () => fixtureCalendarResponse(fixture.day, 'Obsolete title', 'Morning meeting'));
    await preview.load();
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Obsolete title');
    preview.showResults.mock.resetCalls();
    preview.setLoadState.mock.resetCalls();
    fetch.mock.resetCalls();
    t.mock.timers.setTime(+start + HOUR);
    return { ...fixture, account, renewing: renewing.promise, grant: grant.resolve };
}

for (const source of ['sidebar', 'session', 'overnight']) {
    test(`Calendar shows the ${source} schedule before access renewal and keeps it until fresh events arrive`, async t => {
        const { preview, createPreview, fetch, day, drain, account, renewing, grant } = await rememberedToday(t, { holdRenewal: true });
        preview.close();
        const overnight = source === 'overnight';
        if (overnight) t.mock.timers.setTime(+day.end + 7 * HOUR);
        const selected = getLocalCalendarDay();
        const expected = overnight ? 'Morning meeting' : 'Obsolete title';
        const view = source === 'sidebar' ? preview : createPreview();
        const open = menuOpener(t, view);
        const requested = Promise.withResolvers();
        const response = Promise.withResolvers();
        fetch.mock.mockImplementation(async (url, options) => {
            if (url === CALENDAR_ACCOUNT_ENDPOINT) return Response.json({ sub: account.subject });
            requested.resolve(options.headers.Authorization);
            return response.promise;
        });
        let title;
        view.showResults.mock.mockImplementation(({ events }) => { title = events[0].title; });
        view.renderEvents.mock.mockImplementation(() => { title = undefined; });
        const delayMs = source === 'sidebar' ? 120 : 380;
        let now = delayMs;
        t.mock.method(performance, 'now', () => now);
        const loading = open({ start: 0, delayMs });
        await waitForLoadGate(renewing, loading);
        assert.equal(view.day.key, selected.key);
        assert.equal(title, expected);
        assert.equal(fetch.mock.callCount(), 0);
        now += 500;
        grant();
        assert.equal(await waitForLoadGate(requested.promise, loading), 'Bearer renewed-token');
        assert.equal(title, expected);
        assert.equal(view.setLoadState.mock.callCount(), 0);
        const { [CALENDAR_PREVIEW_CACHE_KEY]: shared } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
        assert.equal(shared.snapshot.events[0].title, title);
        now += 200;
        response.resolve(fixtureCalendarResponse(selected, 'Updated'));
        await loading;
        assert.equal(title, 'Updated');
        await drain();
        const rows = await readCalendarOpenTraces();
        assert.equal(rows.length, 1);
        const [row] = rows;
        assert.deepEqual([row.cache, row.firstMs, row.loadingMs, row.renewal, row.renewalMs, row.requests, row.outcome],
            [overnight ? 'session' : source, delayMs, undefined, 'expired', 500, 1, 'ready']);
        const [counts] = await readCalendarMetrics();
        assert.deepEqual([counts.hit, counts.cold, counts.renewed], [1, 0, 0]);
    });
}

test('The open Today clock rolls a remembered schedule over once without renewing or polling', async t => {
    const { preview, fetch, day } = await rememberedToday(t);
    const auth = t.mock.method(chrome.identity, 'launchWebAuthFlow');
    preview.updateNow = () => {};
    await preview.tick();
    assert.equal(preview.cache?.events[0].title, 'Obsolete title');
    assert.equal(preview.setLoadState.mock.callCount(), 0);
    t.mock.timers.setTime(+day.end);
    await preview.tick();
    assert.equal(preview.day.key, getLocalCalendarDay(day.end).key);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Morning meeting');
    t.mock.timers.setTime(+getLocalCalendarDay(day.end).end);
    await preview.tick();
    assert.equal(preview.cache, null);
    assert.equal(preview.setLoadState.mock.calls.at(-1)?.arguments[0], 'renewable');
    assert.equal(auth.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
});

for (const phase of ['renewal', 'events']) {
    test(`Crossing midnight during ${phase} shows the saved new day without a clock tick`, async t => {
        const { preview, start, day, account, fetch, renewing, grant } = await rememberedToday(t, { holdRenewal: true });
        const started = Promise.withResolvers();
        const response = Promise.withResolvers();
        if (phase === 'events') t.mock.timers.setTime(+start + HOUR - 1);
        fetch.mock.mockImplementation(async url => {
            if (url === CALENDAR_ACCOUNT_ENDPOINT) return Response.json({ sub: account.subject });
            started.resolve();
            return response.promise;
        });
        const pending = preview.load();
        await waitForLoadGate(phase === 'events' ? started.promise : renewing, pending);
        t.mock.timers.setTime(+day.end);
        if (phase === 'events') response.resolve(fixtureCalendarResponse(day, 'Too late', 'Stale response'));
        else grant();
        await pending;
        assert.equal(preview.day.key, getLocalCalendarDay(day.end).key);
        assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Morning meeting');
        assert.equal(fetch.mock.callCount(), 1);
    });
}

test('Expiry during a request for an uncached date offers renewal immediately and leaves Today intact', async t => {
    const { preview, start, fetch } = await rememberedToday(t);
    t.mock.timers.setTime(+start + HOUR - 2);
    fetch.mock.mockImplementationOnce(async () => {
        t.mock.timers.setTime(+start + HOUR);
        return new Response(null, { status: 503 });
    });
    await preview.selectCalendarDay(2);
    assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], 'renewable');
    assert.equal(preview.showResults.mock.callCount(), 0);
    assert.equal(preview.cache.events[0].title, 'Obsolete title');
    assert.equal(fetch.mock.callCount(), 1);
});

test('A Tomorrow-only cache survives token expiry during a failed refresh', async t => {
    const { createPreview, start, day, fetch } = await rememberedToday(t);
    t.mock.timers.setTime(+start + HOUR - 2);
    await chrome.storage.session.remove(CALENDAR_PREVIEW_CACHE_KEY);
    const preview = createPreview();
    fetch.mock.mockImplementationOnce(async () => fixtureCalendarResponse(getLocalCalendarDay(day.end), 'Only tomorrow'));
    await preview.selectCalendarDay(1);
    fetch.mock.mockImplementationOnce(async () => {
        t.mock.timers.setTime(+start + HOUR);
        return new Response(null, { status: 503 });
    });
    await preview.load();
    const [shown, message] = preview.showResults.mock.calls.at(-1).arguments;
    assert.equal(shown.events[0].title, 'Only tomorrow');
    assert.match(message, /could not refresh/i);
    assert.equal(fetch.mock.callCount(), 2);
});

test('Expiry keeps the selected Tomorrow visible without polling or discarding Today', async t => {
    const { preview, fetch, start, day } = await rememberedToday(t);
    t.mock.timers.setTime(+start + HOUR - 10);
    fetch.mock.mockImplementationOnce(async () => fixtureCalendarResponse(getLocalCalendarDay(day.start, 1), 'Tomorrow'));
    await preview.selectCalendarDay(1);
    assert.deepEqual(preview.showResults.mock.calls.map(call => call.arguments[0].events[0].title), ['Morning meeting', 'Tomorrow']);
    preview.loadState = 'connected';
    preview.setLoadState.mock.resetCalls();
    preview.updateNow = () => {};
    t.mock.timers.setTime(+start + HOUR);
    await preview.tick();
    assert.equal(preview.setLoadState.mock.callCount(), 0);
    assert.equal(preview.cache?.events[0].title, 'Obsolete title');
    const { [CALENDAR_PREVIEW_CACHE_KEY]: shared } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(shared.snapshot.events[0].title, 'Obsolete title');
    assert.equal(shared.tomorrow.events[0].title, 'Tomorrow');
    assert.equal(fetch.mock.callCount(), 1);
});

test('A late Today response cannot blank or replace a schedule renewed in another sidebar', async t => {
    const { preview, createPreview, fetch, start, day, account } = await rememberedToday(t);
    t.mock.timers.setTime(+start + HOUR - 10);
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    fetch.mock.mockImplementationOnce(() => { started.resolve(); return late.promise; });
    fetch.mock.mockImplementation(async url => url === CALENDAR_ACCOUNT_ENDPOINT
        ? Response.json({ sub: account.subject }) : fixtureCalendarResponse(day, 'Renewed schedule'));
    const first = menuOpener(t, preview)();
    await waitForLoadGate(started.promise, first);
    t.mock.timers.setTime(+start + HOUR);
    await menuOpener(t, createPreview())();
    late.resolve(fixtureCalendarResponse(day, 'Superseded response'));
    await first;
    assert.equal(preview.setLoadState.mock.callCount(), 0);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Renewed schedule');
    const { [CALENDAR_PREVIEW_CACHE_KEY]: shared } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(shared.snapshot.events[0].title, 'Renewed schedule');
});

for (const after of ['closing the preview', 'another sidebar renewing access']) {
    test(`A late events 403 retires the original Today snapshot after ${after}`, async t => {
        const { preview, createPreview, fetch, start, account } = await rememberedToday(t);
        t.mock.timers.setTime(+start + HOUR - 10);
        const started = Promise.withResolvers();
        const late = Promise.withResolvers();
        fetch.mock.mockImplementationOnce(() => { started.resolve(); return late.promise; });
        const first = menuOpener(t, preview)();
        await waitForLoadGate(started.promise, first);
        assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Obsolete title');
        const pending = Promise.withResolvers();
        let second;
        if (after === 'closing the preview') preview.close();
        else {
            t.mock.timers.setTime(+start + HOUR);
            const rotated = Promise.withResolvers();
            fetch.mock.mockImplementation(async (url, options) => {
                if (url === CALENDAR_ACCOUNT_ENDPOINT) return Response.json({ sub: account.subject });
                rotated.resolve(options.headers.Authorization);
                return pending.promise;
            });
            second = menuOpener(t, createPreview())();
            assert.equal(await waitForLoadGate(rotated.promise, second), 'Bearer renewed-token');
        }
        late.resolve(new Response(null, { status: 403 }));
        await first;
        const { [CALENDAR_PREVIEW_CACHE_KEY]: shared } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
        pending.resolve(new Response(null, { status: 503 }));
        await second;
        assert.equal(shared?.snapshot, undefined);
        assert.equal(preview.showResults.mock.callCount(), 1);
        if (!second) assert.equal(preview.setLoadState.mock.callCount(), 0);
    });
}

test('Retiring the old token during renewal still lets the verified replacement load events', async t => {
    const { preview, fetch, day, account, renewing, grant } = await rememberedToday(t, { holdRenewal: true });
    fetch.mock.mockImplementation(async url => url === CALENDAR_ACCOUNT_ENDPOINT
        ? Response.json({ sub: account.subject }) : fixtureCalendarResponse(day, 'From the new grant'));
    const loading = menuOpener(t, preview)();
    await waitForLoadGate(renewing, loading);
    // Another sidebar received a terminal 401 before the replacement grant arrived.
    await expireCalendarSession((await getCalendarSession(clientId)).id);
    assert.equal((await getCalendarSession(clientId)).token, undefined);
    grant();
    await loading;
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'From the new grant');
});

test('Closing during renewal retains Today and discards the late grant', async t => {
    const { preview, fetch, drain, renewing, grant } = await rememberedToday(t, { holdRenewal: true });
    const loading = menuOpener(t, preview)();
    await waitForLoadGate(renewing, loading);
    preview.close();
    grant();
    await loading;
    await drain();
    const [row] = await readCalendarOpenTraces();
    assert.deepEqual([row.cache, row.phase, row.outcome], ['sidebar', 'renewal', 'closed']);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(preview.cache?.events[0].title, 'Obsolete title');
});

test('A matching OAuth denial after closing during renewal prevents showing Today again', async t => {
    const { preview, fetch, renewing, grant } = await rememberedToday(t, { holdRenewal: true });
    const open = menuOpener(t, preview);
    const loading = open();
    await waitForLoadGate(renewing, loading);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Obsolete title');
    preview.close();
    grant('access_denied');
    await loading;
    const { [CALENDAR_PREVIEW_CACHE_KEY]: shared } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(shared?.snapshot, undefined);
    preview.showResults.mock.resetCalls();
    await open();
    assert.equal(preview.showResults.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
});

for (const change of ['hiding titles', 'reconnecting', 'losing permission', 'disconnecting', 'two midnights']) {
    test(`Calendar cannot reuse the prior schedule on renewal after ${change}`, async t => {
        const { preview, day, fetch, account } = await rememberedToday(t);
        fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
        if (change === 'hiding titles') await chrome.storage.local.set({ [CALENDAR_HIDE_TITLES_KEY]: true });
        if (change === 'reconnecting') await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: { ...account, id: 'reconnected' } });
        if (change === 'losing permission') chrome.permissions.contains = async () => false;
        if (change === 'disconnecting') {
            chrome.permissions.remove = async () => true;
            await disconnectCalendar();
        }
        if (change === 'two midnights') t.mock.timers.setTime(+getLocalCalendarDay(day.end).end);
        await menuOpener(t, preview)();
        assert.equal(preview.showResults.mock.callCount(), 0);
    });
}

for (const failure of ['outage', 'different subject', 'privacy changed during outage']) {
    test(`Calendar rechecks the cached schedule after a renewal failure (${failure})`, async t => {
        const { preview, fetch, drain } = await rememberedToday(t);
        fetch.mock.mockImplementation(async () => {
            if (failure === 'different subject') return Response.json({ sub: 'someone-else' });
            if (failure === 'privacy changed during outage') await saveCalendarEventPreference(CALENDAR_HIDE_TITLES_KEY, true);
            return new Response(null, { status: 503 });
        });
        await menuOpener(t, preview)();
        assert.equal(fetch.mock.callCount(), 1);
        assert.equal(fetch.mock.calls[0].arguments[0], CALENDAR_ACCOUNT_ENDPOINT);
        assert.equal(preview.showResults.mock.calls[0]?.arguments[0].events[0].title, 'Obsolete title');
        const { [CALENDAR_PREVIEW_CACHE_KEY]: stored } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
        if (failure === 'outage') {
            assert.equal(stored.snapshot.events[0].title, 'Obsolete title');
            assert.match(preview.showResults.mock.calls.at(-1).arguments[1], /could not refresh/i);
            await drain();
            assert.equal((await readCalendarOpenTraces())[0].outcome, 'unavailable');
        } else {
            assert.equal(stored?.snapshot, undefined);
            assert.equal(preview.cache, null);
            assert.equal(preview.showResults.mock.callCount(), 1);
        }
    });
}

test('A Calendar menu open keeps the first schedule separate from lock, renewal and retry time', async t => {
    const { preview, fetch, changeSession, drain, day } = measuredPreview(t);
    const open = menuOpener(t, preview);
    let now = 385;
    t.mock.method(performance, 'now', () => now);
    const account = { clientId, id: 'fixture-account', subject: 'chosen-fixture' };
    await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: account });
    changeSession({ accountId: account.id });
    chrome.runtime = { id: new URL(callback).hostname.split('.')[0] };
    chrome.identity = {
        getRedirectURL: () => callback,
        launchWebAuthFlow: async ({ url }) => {
            now += 240;
            return `${callback}#${fragment({ state: new URL(url).searchParams.get('state') })}`;
        }
    };
    fetch.mock.mockImplementationOnce(async () => { now += 80; return new Response(null, { status: 401 }); }, 0);
    fetch.mock.mockImplementationOnce(async () => Response.json({ sub: account.subject }), 1);
    fetch.mock.mockImplementationOnce(async () => { now += 510; return fixtureCalendarResponse(day); }, 2);
    const loading = open({ start: 0, delayMs: 380 });
    now += 25;
    await loading;
    await drain();
    const rows = await readCalendarOpenTraces();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
        day: new Date().toISOString().slice(0, 10), trigger: 'hover', cache: 'missing', renewal: 'rejected',
        outcome: 'ready', phase: 'render', requests: 2, delayMs: 380, hoverMs: 385, waitMs: 25, scopeMs: 0,
        loadingMs: 410, renewalMs: 240, requestMs: 590, recheckMs: 0, renderMs: 0, firstMs: 1240, totalMs: 1240
    });
    assert.equal((await readCalendarMetrics())[0].cold, 1);
});

test('A Calendar open closed before scope and an overlapping sidebar load keep distinct outcomes', async t => {
    const { preview, createPreview, drain, fetch } = measuredPreview(t);
    const first = menuOpener(t, preview);
    const second = menuOpener(t, createPreview());
    const aborted = first();
    preview.close();
    fetch.mock.mockImplementationOnce(async () => { throw new DOMException('Private failure detail', 'TimeoutError'); });
    await Promise.all([aborted, second()]);
    await drain();
    const rows = await readCalendarOpenTraces();
    assert.deepEqual(rows.map(row => [row.trigger, row.outcome, row.phase, row.requests, row.firstMs]), [
        ['keyboard', 'timeout', 'render', 1, undefined], ['keyboard', 'closed', 'wait', 0, undefined]
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /Private failure detail/);
    assert.equal(fetch.mock.callCount(), 1);
});

test('Closing during Calendar card reveal preserves the final phase and never starts renewal', async t => {
    const { preview, drain, fetch } = measuredPreview(t);
    const open = menuOpener(t, preview);
    await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: { clientId, id: 'fixture-account', subject: 'chosen-fixture' } });
    await chrome.storage.session.remove(CALENDAR_SESSION_KEY);
    preview.setLoadState.mock.mockImplementation(state => {
        if (state === 'checking') preview.close();
    });
    await open();
    await drain();
    const rows = await readCalendarOpenTraces();
    assert.deepEqual(rows.map(row => [row.outcome, row.phase, row.renewal, row.requests]), [['closed', 'scope', undefined, 0]]);
    assert.equal(fetch.mock.callCount(), 0);
});

test('An expired sidebar snapshot and renewable session are distinct Calendar diagnostics', async t => {
    const { preview, drain, start, changeSession, fetch, day } = measuredPreview(t);
    const open = menuOpener(t, preview);
    await open();
    await chrome.storage.session.remove(CALENDAR_PREVIEW_CACHE_KEY);
    t.mock.timers.setTime(+start + HOUR);
    await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: { clientId, id: 'fixture-account', subject: 'chosen-fixture' } });
    changeSession({ expiresAt: +start + 2 * HOUR, accountId: 'fixture-account' });
    const gate = Promise.withResolvers();
    const reply = Promise.withResolvers();
    fetch.mock.mockImplementationOnce(() => { gate.resolve(); return reply.promise; });
    const loading = open();
    await waitForLoadGate(gate.promise, loading);
    t.mock.timers.setTime(+start + 2 * HOUR);
    preview.updateNow = () => {};
    preview.tick();
    reply.resolve(fixtureCalendarResponse(day));
    await loading;
    await drain();
    const [sample] = await readCalendarOpenTraces();
    assert.equal(sample.cache, 'expired');
    assert.equal(sample.outcome, 'renewable');
    assert.equal(sample.phase, 'request');
});

test('Calendar samples expire, cap at 100 and exclude unexpected storage fields from readback and writes', async t => {
    const { preview, start, drain, setClient } = measuredPreview(t);
    const open = menuOpener(t, preview);
    setClient('');
    await open();
    await drain();
    const [sample] = (await chrome.storage.local.get('calendarOpenTraces')).calendarOpenTraces;
    assert.equal(sample.outcome, 'setup');
    const old = new Date(+start - 7 * 24 * HOUR).toISOString().slice(0, 10);
    const rows = Array.from({ length: 100 }, (_, index) => ({ ...sample, id: crypto.randomUUID(), totalMs: index, title: 'Never copy' }));
    await chrome.storage.local.set({ calendarOpenTraces: [{ ...sample, day: old }, { ...sample, outcome: 'Never copy' }, ...rows] });
    const safe = await readCalendarOpenTraces();
    assert.equal(safe.length, 98);
    assert.doesNotMatch(JSON.stringify(safe), /Never copy|"id"/);
    await chrome.storage.local.set({ calendarOpenTraces: rows });
    await open();
    await drain();
    const saved = (await chrome.storage.local.get('calendarOpenTraces')).calendarOpenTraces;
    assert.equal(saved.length, 100);
    assert.equal(saved.at(-1).totalMs, 98);
    assert.doesNotMatch(JSON.stringify(saved), /Never copy/);
});

test('Calendar diagnostics count passive decisions across sidebars without saving event details or manual actions', async t => {
    const { preview, createPreview, fetch, start, drain } = measuredPreview(t);
    await preview.load({ opening: true });
    await Promise.all([preview, createPreview()].map(view => view.load({ opening: true })));
    t.mock.timers.setTime(+start + 600_000);
    await preview.load({ opening: true });
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await preview.load(); // Failed manual Refresh is excluded, but the next passive retry counts.
    await preview.load({ opening: true });
    await drain();
    const counts = [{ day: start.toISOString().slice(0, 10), cold: 1, hit: 4, refresh: 0, retry: 0, renewed: 0 }];
    assert.deepEqual(await readCalendarMetrics(), counts);
    assert.deepEqual(await chrome.storage.local.get('calendarOpenMetrics'), { calendarOpenMetrics: counts });
    assert.equal(fetch.mock.callCount(), 6);
});

for (const outcome of ['renewal', 'denial', 'repeated denial']) {
    test(`Two sidebars share one ${outcome} even with a late storage notification`, async t => {
        const denied = outcome !== 'renewal';
        const { createPreview, fetch, day, account, grant, renewing } = await rememberedToday(t, { holdRenewal: true });
        chrome.storage.session = storageAreaFixture(); // Browser restart retains only the remembered account.
        if (outcome === 'repeated denial') {
            await chrome.storage.session.set({
                [CALENDAR_SESSION_KEY]: { id: 'prior-denial', accountId: account.id, clientId, needsReconnect: true, expiresAt: 0 }
            });
        }
        const auth = t.mock.method(chrome.identity, 'launchWebAuthFlow');
        const listeners = [];
        chrome.storage.onChanged = { addListener(listener) { listeners.push(listener); } };
        chrome.permissions.onRemoved = { addListener() {} };
        const views = [createPreview(), createPreview()];
        for (const view of views) view.observeAccessChanges();
        const queued = Promise.withResolvers();
        views[1].setLoadState.mock.mockImplementation(state => {
            if (state === 'checking') queued.resolve();
        });
        const bothRequests = Promise.withResolvers();
        let requests = 0;
        fetch.mock.mockImplementation(async (url, { signal }) => {
            if (url === CALENDAR_ACCOUNT_ENDPOINT) return Response.json({ sub: account.subject });
            if (++requests === 2) bothRequests.resolve(notify());
            await bothRequests.promise;
            signal.throwIfAborted();
            return fixtureCalendarResponse(day, 'After restart');
        });
        async function notify() {
            const values = await chrome.storage.session.get([CALENDAR_SESSION_KEY, CALENDAR_PREVIEW_CACHE_KEY]);
            const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }]));
            for (const listener of listeners) listener(changes, 'session');
        }
        const first = views[0].load({ opening: true });
        await waitForLoadGate(renewing, first);
        const second = views[1].load({ opening: true });
        await waitForLoadGate(queued.promise, second);
        grant(denied ? 'access_denied' : undefined);
        await Promise.all([first, second]);
        if (denied) {
            await notify();
            await navigator.locks.request(CALENDAR_STATE_LOCK, () => {});
        }
        assert.equal(auth.mock.callCount(), 1);
        assert.equal(requests, denied ? 0 : 2);
        for (const view of views) {
            assert.deepEqual(view.showResults.mock.calls.map(call => call.arguments[0].events[0].title), denied ? [] : ['After restart']);
            const states = view.setLoadState.mock.calls.map(call => call.arguments);
            assert.equal(states.some(([state]) => state === 'access-changed'), false);
            if (denied) assert.match(states.at(-1)[1], /reopen the preview/i);
        }
    });
}

test('A passive open after silent renewal counts once and prunes old UTC totals', async t => {
    const { preview, fetch, drain, start } = measuredPreview(t);
    const subject = 'chosen-fixture';
    const previous = new Date(+start - 7 * 24 * HOUR).toISOString().slice(0, 10);
    await chrome.storage.local.set({
        [CALENDAR_ACCOUNT_KEY]: { clientId, id: 'fixture-account', subject },
        calendarOpenMetrics: [{ day: previous, cold: 1, hit: 4, refresh: 1, retry: 0, renewed: 0 }]
    });
    await chrome.storage.session.remove(CALENDAR_SESSION_KEY);
    chrome.runtime = { id: new URL(callback).hostname.split('.')[0] };
    chrome.identity = {
        getRedirectURL: () => callback,
        launchWebAuthFlow: async ({ url }) => `${callback}#${fragment({ state: new URL(url).searchParams.get('state') })}`
    };
    fetch.mock.mockImplementationOnce(async () => Response.json({ sub: subject }));
    await preview.load({ opening: true });
    await drain();
    assert.equal(preview.showResults.mock.callCount(), 1);
    assert.deepEqual((await chrome.storage.local.get('calendarOpenMetrics')).calendarOpenMetrics,
        [{ day: start.toISOString().slice(0, 10), cold: 0, hit: 0, refresh: 0, retry: 0, renewed: 1 }]);
});

test('Calendar diagnostics skip disabled, private, unknown and packaged contexts and tolerate unavailable storage', async t => {
    const { preview, drain } = measuredPreview(t);
    const open = menuOpener(t, preview);
    globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__ = false;
    await open();
    globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__ = true;
    for (const value of [true, undefined]) {
        chrome.extension.inIncognitoContext = value;
        await open();
    }
    await drain();
    chrome.extension.inIncognitoContext = false;
    chrome.management.getSelf = async () => ({ installType: 'normal' });
    await open();
    await drain();
    assert.deepEqual(await chrome.storage.local.get(['calendarOpenMetrics', 'calendarOpenTraces']), {});
    chrome.management.getSelf = async () => ({ installType: 'development' });
    const write = t.mock.method(chrome.storage.local, 'set', async () => { throw new Error('Storage unavailable'); });
    preview.showResults.mock.resetCalls();
    await open();
    await drain();
    assert.ok(write.mock.callCount() > 0);
    assert.equal(preview.showResults.mock.calls[0].arguments[0].events[0].title, 'Obsolete title');
});

test('A partial schedule retries on open, and future snapshots cannot mask a new result', async t => {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { preview, createPreview, day } = previewLoadFixture(t);
    let pages = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
        if (++pages <= 5) return Response.json({ items: [], nextPageToken: String(pages) });
        return fixtureCalendarResponse(day, pages === 6 ? 'Recovered' : 'New schedule');
    });
    await preview.load();
    assert.equal(preview.cache.partial, true);
    t.mock.timers.setTime(+start + 1);
    await preview.load({ opening: true });
    assert.equal(preview.cache.events[0].title, 'Recovered');

    t.mock.timers.setTime(+start);
    const recreated = createPreview();
    await recreated.load({ opening: true });
    assert.deepEqual(recreated.showResults.mock.calls.map(call => call.arguments[0].events[0].title), ['New schedule']);
    assert.equal(fetch.mock.callCount(), 7);
});

test('A clock correction cannot make an old shared schedule supersede a fresh response', async t => {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { preview, createPreview, day } = previewLoadFixture(t);
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        if (++calls === 2) t.mock.timers.setTime(+start + 200);
        if (calls === 3) t.mock.timers.setTime(+start - 200);
        return fixtureCalendarResponse(day, 'Schedule ' + calls);
    });
    await preview.load();
    t.mock.timers.setTime(+start - 800);
    const reopened = createPreview();
    await reopened.load({ opening: true });
    assert.equal(reopened.cache.events[0].title, 'Schedule 2');
    await reopened.load();
    const another = createPreview();
    await another.load({ opening: true });
    assert.equal(another.showResults.mock.calls[0].arguments[0].events[0].title, 'Schedule 3');
    assert.equal(another.cache.events[0].title, 'Schedule 4');
    assert.equal(calls, 4);
});

test('A cancelled manual refresh retries on the next open even with a recent schedule', async t => {
    const { preview, day } = previewLoadFixture(t);
    const started = Promise.withResolvers();
    let requests = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        if (++requests !== 2) return fixtureCalendarResponse(day, 'Current schedule');
        started.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    await preview.load({ opening: true });
    const manual = preview.load();
    await waitForLoadGate(started.promise, manual);
    const anchor = preview.anchor;
    preview.close();
    await manual;
    preview.anchor = anchor;
    await preview.load({ opening: true });
    assert.equal(fetch.mock.callCount(), 3);
    await preview.load({ opening: true });
    assert.equal(fetch.mock.callCount(), 4);
});

test('Reopening paints an older same-day cache, starts a fresh request, and ignores a closed request that finishes last', async t => {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { preview, day } = previewLoadFixture(t);
    const old = Promise.withResolvers();
    const newest = Promise.withResolvers();
    const oldStarted = Promise.withResolvers();
    const newStarted = Promise.withResolvers();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        if (++calls === 1) return fixtureCalendarResponse(day, 'Cached schedule');
        if (calls === 2) {
            oldStarted.resolve(signal);
            return old.promise;
        }
        newStarted.resolve();
        return newest.promise;
    });
    await preview.load();
    const cached = preview.cache;
    const anchor = preview.anchor;
    preview.close();
    t.mock.timers.setTime(+start + 720_000);
    preview.anchor = anchor;
    const firstReopen = preview.load({ opening: true });
    const oldSignal = await waitForLoadGate(oldStarted.promise, firstReopen);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, cached.events[0].title);
    assert.deepEqual(preview.setFetching.mock.calls.at(-1).arguments, [true, true, true]);

    preview.close();
    assert.equal(oldSignal.aborted, true);
    assert.deepEqual(preview.setFetching.mock.calls.at(-1).arguments, [false]);
    preview.anchor = anchor;
    const secondReopen = preview.load({ opening: true });
    await waitForLoadGate(newStarted.promise, secondReopen);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, cached.events[0].title);
    newest.resolve(fixtureCalendarResponse(day, 'New schedule'));
    await secondReopen;
    old.resolve(fixtureCalendarResponse(day));
    await firstReopen;
    assert.equal(calls, 3);
    assert.equal(preview.cache.events[0].title, 'New schedule');
    assert.deepEqual(preview.setFetching.mock.calls.at(-1).arguments, [false]);
});

for (const changed of ['session', 'client', 'titles', 'declined']) {
    test(`A changed ${changed} scope cannot paint the previous cache, even before notification`, async t => {
        const settings = {};
        const { preview, day, changeSession, setClient } = previewLoadFixture(t, { readPreferences: async () => settings });
        const started = Promise.withResolvers();
        const response = Promise.withResolvers();
        let calls = 0;
        t.mock.method(globalThis, 'fetch', async () => {
            if (++calls === 1) return fixtureCalendarResponse(day);
            started.resolve();
            return response.promise;
        });
        await preview.load();
        preview.showResults.mock.resetCalls();
        if (changed === 'session') changeSession({ id: 'other-fixture-session' });
        if (changed === 'client') {
            const newClient = clientId.replace('fixtureclient', 'secondfixture');
            changeSession({ clientId: newClient });
            setClient(newClient);
        }
        if (changed === 'titles') settings[CALENDAR_HIDE_TITLES_KEY] = true;
        if (changed === 'declined') settings[CALENDAR_SHOW_DECLINED_KEY] = false;
        const loading = preview.load({ opening: true });
        await waitForLoadGate(started.promise, loading);
        assert.equal(preview.showResults.mock.callCount(), 0);
        assert.equal(preview.cache, null);
        response.resolve(fixtureCalendarResponse(day, 'New schedule'));
        await loading;
        assert.equal(preview.cache.events[0].title, changed === 'titles' ? 'Busy' : 'New schedule');
    });
}

test('An older Calendar request cannot restore the cache after title privacy changes and returns to its original value', { timeout: 5000 }, async t => {
    const { preview, day, createPreview } = previewLoadFixture(t);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async url => {
        if (++requests === 1) return fixtureCalendarResponse(day, 'Schedule before privacy change', 'Tomorrow before privacy change');
        if (requests === 2) {
            started.resolve(new URL(url));
            return response.promise;
        }
        return fixtureCalendarResponse(day, 'Schedule after privacy change');
    });
    await preview.load();

    const loading = preview.load();
    const request = await waitForLoadGate(started.promise, loading);
    assertCalendarFields(request, { hideTitles: false });
    await saveCalendarEventPreference(CALENDAR_HIDE_TITLES_KEY, true);
    await saveCalendarEventPreference(CALENDAR_HIDE_TITLES_KEY, false);
    preview.showResults.mock.resetCalls();
    response.resolve(fixtureCalendarResponse(day, 'Obsolete schedule', 'Obsolete tomorrow'));
    await loading;
    assert.equal(preview.showResults.mock.callCount(), 0);
    const { [CALENDAR_PREVIEW_CACHE_KEY]: stored } = await chrome.storage.session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(stored.snapshot, undefined);
    assert.equal(stored.tomorrow, undefined);

    const recreated = createPreview();
    await recreated.load();
    assert.equal(requests, 3);
    assert.deepEqual(recreated.showResults.mock.calls.map(call => call.arguments[0].events[0].title), ['Schedule after privacy change']);
});

for (const delta of [100, -100]) test(`An earlier Calendar request finishing last preserves a later sidebar’s snapshot (clock ${delta} ms)`, { timeout: 5000 }, async t => {
    const start = new Date(2026, 10, 18, 12);
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { preview, day, createPreview } = previewLoadFixture(t);
    const earlierStarted = Promise.withResolvers();
    const earlierResponse = Promise.withResolvers();
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        if (++requests === 1) {
            earlierStarted.resolve();
            return earlierResponse.promise;
        }
        return fixtureCalendarResponse(day, 'Later schedule');
    });
    const earlier = preview.load();
    await waitForLoadGate(earlierStarted.promise, earlier);
    t.mock.timers.setTime(+start + delta);
    const later = createPreview();
    await later.load();
    earlierResponse.resolve(fixtureCalendarResponse(day, 'Earlier schedule'));
    await earlier;

    const recreated = createPreview();
    await recreated.load();
    assert.equal(requests, 3);
    assert.equal(recreated.showResults.mock.calls[0].arguments[0].events[0].title, 'Later schedule');
    assert.deepEqual(recreated.setFetching.mock.calls[0].arguments, [true, true, false]);
});

test('Changing the declined setting aborts a cached refresh, clears the snapshot, and does not fetch', async t => {
    const { preview, day } = previewLoadFixture(t);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        if (++calls === 1) return fixtureCalendarResponse(day);
        started.resolve(signal);
        return response.promise;
    });
    await preview.load();
    const loading = preview.load();
    const signal = await waitForLoadGate(started.promise, loading);
    preview.showResults.mock.resetCalls();
    await preview.invalidate('declined-changed');
    assert.equal(signal.aborted, true);
    assert.equal(preview.cache, null);
    response.resolve(fixtureCalendarResponse(day));
    await loading;
    assert.equal(calls, 2);
    assert.equal(preview.showResults.mock.callCount(), 0);
    assert.deepEqual(preview.setFetching.mock.calls.at(-1).arguments, [false]);
    assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], 'declined-changed');
});

test('A transient refresh failure preserves only a verified cache; authorization errors and scope changes discard it', async t => {
    const settings = {};
    const { preview, day } = previewLoadFixture(t, { readPreferences: async () => settings });
    let status = 200;
    let changePreference = false;
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
        if (changePreference) settings[CALENDAR_SHOW_DECLINED_KEY] = false;
        return status === 200 ? fixtureCalendarResponse(day, 'Cached schedule') : new Response(null, { status });
    });
    await preview.load();
    const cached = preview.cache;
    status = 503;
    await preview.load();
    assert.deepEqual(preview.setFetching.mock.calls.at(-1).arguments, [false]);
    assert.equal(preview.cache, cached);
    assert.match(preview.showResults.mock.calls.at(-1).arguments[1], /could not refresh/i);
    changePreference = true;
    await preview.load({ opening: true });
    assert.equal(preview.cache, null);
    assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], 'declined-changed');
    changePreference = false;
    await preview.load();
    assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], 'error');
    for (const [code, state] of [[403, 'error'], [401, 'expired']]) {
        status = 200;
        await preview.load();
        status = code;
        await preview.load();
        assert.equal(preview.cache, null);
        assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], state);
        assert.deepEqual(preview.setFetching.mock.calls.at(-1).arguments, [false]);
    }
    assert.equal(fetch.mock.callCount(), 8);
});

test('Calendar denial removes both shared days if writing the denial marker fails', { timeout: 5000 }, async t => {
    const { preview, day, createPreview } = previewLoadFixture(t);
    let status = 200;
    const fetch = t.mock.method(globalThis, 'fetch', async () => status === 200
        ? fixtureCalendarResponse(day, 'Previously authorized schedule', 'Authorized tomorrow') : new Response(null, { status }));
    await preview.load();
    const session = chrome.storage.session;
    const { [CALENDAR_PREVIEW_CACHE_KEY]: initial } = await session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(initial.snapshot.events[0].title, 'Previously authorized schedule');
    assert.equal(initial.tomorrow.events[0].title, 'Authorized tomorrow');

    const save = session.set;
    let denialWrites = 0;
    t.mock.method(session, 'set', async data => {
        if (data[CALENDAR_PREVIEW_CACHE_KEY]?.denied) {
            if (++denialWrites === 1) throw new Error('Temporary session storage failure');
            assert.deepEqual(await session.get(CALENDAR_PREVIEW_CACHE_KEY), {});
        }
        await save(data);
    });
    status = 403;
    await preview.load();
    assert.equal(preview.cache, null);
    assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], 'error');
    assert.equal(denialWrites, 2);
    const { [CALENDAR_PREVIEW_CACHE_KEY]: invalidated } = await session.get(CALENDAR_PREVIEW_CACHE_KEY);
    assert.equal(invalidated.denied, true);
    assert.equal(invalidated.snapshot, undefined);
    assert.equal(invalidated.tomorrow, undefined);

    status = 503;
    const recreated = createPreview();
    await recreated.load();
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal(recreated.showResults.mock.callCount(), 0);
    assert.equal(recreated.setLoadState.mock.calls.at(-1).arguments[0], 'error');
});

for (const delay of [0, 10]) {
    test(`An older two-day read cannot replace a newer Tomorrow selection (${delay} ms apart)`, async t => {
        const now = new Date(2026, 10, 18, 23, 59);
        t.mock.timers.enable({ apis: ['Date'], now });
        const { preview, createPreview, day } = previewLoadFixture(t);
        const tomorrow = getLocalCalendarDay(day.end);
        const started = Promise.withResolvers();
        const older = Promise.withResolvers();
        const fetch = t.mock.method(globalThis, 'fetch', async () => fixtureCalendarResponse(day, 'Today', 'Prefetched'));
        await preview.load();
        assert.equal(new URL(fetch.mock.calls[0].arguments[0]).searchParams.get('timeMax'), tomorrow.end.toISOString());
        fetch.mock.mockImplementationOnce(() => { started.resolve(); return older.promise; });
        t.mock.timers.setTime(+now + 10);
        const pending = createPreview().load();
        await waitForLoadGate(started.promise, pending);
        t.mock.timers.setTime(+now + 10 + delay);
        fetch.mock.mockImplementationOnce(async () => fixtureCalendarResponse(tomorrow, 'Manually updated'));
        await preview.selectCalendarDay(1);
        const query = new URL(fetch.mock.calls.at(-1).arguments[0]).searchParams;
        assert.equal(query.get('timeMin'), tomorrow.start.toISOString());
        assert.equal(query.get('timeMax'), tomorrow.end.toISOString());
        assert.deepEqual(preview.showResults.mock.calls.map(call => call.arguments[0].events[0].title),
            ['Today', 'Prefetched', 'Manually updated']);
        older.resolve(fixtureCalendarResponse(day, 'Refreshed Today', 'Superseded'));
        await pending;

        t.mock.timers.setTime(+day.end);
        fetch.mock.mockImplementationOnce(async () => fixtureCalendarResponse(tomorrow, 'Fresh'));
        const recreated = createPreview();
        await menuOpener(t, recreated)();
        assert.deepEqual(recreated.showResults.mock.calls.map(call => call.arguments[0].events[0].title), ['Manually updated', 'Fresh']);
        assert.equal(fetch.mock.callCount(), 4);
    });
}

test('A full session store cannot bring back an obsolete Tomorrow after midnight', async t => {
    const { preview, fetch, day, start } = await rememberedToday(t);
    t.mock.timers.setTime(+start + 10);
    const set = chrome.storage.session.set;
    t.mock.method(chrome.storage.session, 'set', async values => {
        const days = values[CALENDAR_PREVIEW_CACHE_KEY];
        if (days?.snapshot && days.tomorrow) throw new Error('Quota exceeded');
        await set(values);
    });
    fetch.mock.mockImplementationOnce(async () => fixtureCalendarResponse(getLocalCalendarDay(day.end), 'Rescheduled'));
    await preview.selectCalendarDay(1);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Rescheduled');
    t.mock.timers.setTime(+day.end);
    await preview.tick();
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'Rescheduled');
    assert.equal(fetch.mock.callCount(), 1);
});

test('Local midnight cancels an off-day request and shows the prefetched schedule without fetching', async t => {
    const now = new Date(2026, 10, 18, 23, 59);
    t.mock.timers.enable({ apis: ['Date'], now });
    const { preview, day } = previewLoadFixture(t, { expiresAt: +now + HOUR });
    const started = Promise.withResolvers();
    const result = Promise.withResolvers();
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        if (fetch.mock.callCount() === 0) return fixtureCalendarResponse(day, 'Cached Today schedule', 'New day');
        started.resolve(signal);
        return result.promise;
    });
    await preview.load();
    assert.equal(preview.cache.events[0].title, 'Cached Today schedule');
    const loading = preview.selectCalendarDay(2);
    const signal = await waitForLoadGate(started.promise, loading);
    const otherDay = preview.day;
    assert.equal(preview.dayOffset, 2);
    preview.showResults.mock.resetCalls();

    t.mock.timers.setTime(+day.end);
    await preview.tick();
    assert.equal(signal.aborted, true);
    assert.equal(preview.day.date, '2026-11-19');
    assert.equal(preview.dayOffset, 0);
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].events[0].title, 'New day');
    result.resolve(fixtureCalendarResponse(otherDay));
    await loading;
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(preview.showResults.mock.callCount(), 1);
});

test('The open clock fades timed events at their actual end and shows a confirmed empty day at midnight', async t => {
    const now = new Date(2026, 10, 18, 23, 45);
    t.mock.timers.enable({ apis: ['Date'], now });
    const { preview, day } = previewLoadFixture(t, { expiresAt: +now + HOUR });
    preview.nowMarker = { style: {} };
    const finished = t.mock.fn();
    const ongoing = t.mock.fn();
    preview.timedBlocks = [
        { block: { classList: { toggle: finished } }, end: +now },
        { block: { classList: { toggle: ongoing } }, end: +now + 30_000 }
    ];
    const fetch = t.mock.method(globalThis, 'fetch', async () => fixtureCalendarResponse(day));
    await preview.load();
    await preview.tick();
    assert.deepEqual(finished.mock.calls.at(-1).arguments, ['calendar-preview-event-finished', true]);
    assert.deepEqual(ongoing.mock.calls.at(-1).arguments, ['calendar-preview-event-finished', false]);
    t.mock.timers.setTime(+now + 30_000);
    await preview.tick();
    assert.deepEqual(ongoing.mock.calls.at(-1).arguments, ['calendar-preview-event-finished', true]);
    t.mock.timers.setTime(+day.end);
    await preview.tick();
    const [empty] = preview.showResults.mock.calls.at(-1).arguments;
    assert.deepEqual(empty.events, []);
    assert.equal(empty.partial, false);
    assert.equal(fetch.mock.callCount(), 1);
});

test('An incomplete two-day read never reports a free day at midnight', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 18, 23, 59) });
    const { preview, day } = previewLoadFixture(t);
    const fetch = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ nextPageToken: String(fetch.mock.callCount() + 1), items: [] }));
    await preview.load();
    assert.equal(preview.showResults.mock.calls.at(-1).arguments[0].partial, true);
    preview.showResults.mock.resetCalls();
    t.mock.timers.setTime(+day.end);
    await preview.tick();
    assert.equal(preview.setLoadState.mock.calls.at(-1).arguments[0], 'stale');
    assert.equal(preview.showResults.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 5);
});

test('An exact-limit Today still reads the last page for tomorrow', async t => {
    const day = getLocalCalendarDay();
    const tomorrow = getLocalCalendarDay(day.end);
    const today = { start: { date: day.date }, end: { date: tomorrow.date } };
    let page = 0;
    t.mock.method(globalThis, 'fetch', async () => ++page <= 4
        ? Response.json({ items: Array(250).fill(today), nextPageToken: String(page) })
        : fixtureCalendarResponse(tomorrow, 'Final page'));
    const result = await listCalendarEvents(token, day, new AbortController().signal, { includeTomorrow: true });
    assert.equal(result.events.length, 1000);
    assert.equal(result.partial, false);
    assert.equal(result.tomorrow.events[0].title, 'Final page');
});

test('Tomorrow exceeding the event limit leaves Today complete with its missing-room warnings', async t => {
    const day = getLocalCalendarDay();
    const tomorrow = getLocalCalendarDay(day.end);
    const today = { start: { date: day.date }, end: { date: tomorrow.date } };
    const meeting = { ...today, summary: 'Team planning', organizer: { self: true },
        attendees: [{ self: true, responseStatus: 'accepted' }, { responseStatus: 'accepted' }] };
    const office = { ...today, eventType: 'workingLocation', workingLocationProperties: { type: 'officeLocation' } };
    const busy = { start: { date: tomorrow.date }, end: { date: getLocalCalendarDay(tomorrow.end).date } };
    const items = [office, meeting, ...Array(1001).fill(busy)];
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
        const page = items.splice(0, 250);
        return Response.json({ items: page, nextPageToken: items.length ? String(items.length) : undefined });
    });
    const result = await listCalendarEvents(token, day, new AbortController().signal,
        { includeTomorrow: true, missingRoomEligible: true });
    assert.equal(fetch.mock.callCount(), 5);
    assert.equal(result.partial, false);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].missingRoom, true);
    assert.equal(result.tomorrow, undefined);
});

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
    assert.deepEqual(await run(), { events: [], workingLocations: [], partial: true });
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
        storage: { local: storageAreaFixture(), session: storageAreaFixture(stored) },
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


test('Remember only the verified account, silently renew it, and reject mismatched or disconnected renewals', async t => {
    const local = { [CALENDAR_CLIENT_KEY]: clientId };
    const storage = { session: storageAreaFixture(), local: storageAreaFixture(local) };
    let granted = false, subject = 'chosen-fixture';
    const requests = [];
    const permission = t.mock.fn(async () => (granted = true));
    globalThis.chrome = { runtime: { id: new URL(callback).hostname.split('.')[0] }, storage,
        permissions: { request: permission, contains: async () => granted, remove: async () => (granted = false) },
        identity: { getRedirectURL: () => callback, launchWebAuthFlow: async ({ url, interactive }) => {
            const params = new URL(url).searchParams;
            requests.push([interactive, params.get('prompt'), params.get('login_hint')]);
            return `${callback}#${fragment({ state: params.get('state') })}`;
        } }
    };
    const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
        request: async (_key, ...args) => args.at(-1)({})
    } });
    t.after(() => {
        if (locks) Object.defineProperty(navigator, 'locks', locks);
        else delete navigator.locks;
        delete globalThis.chrome;
    });
    let duringIdentityCheck;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, CALENDAR_ACCOUNT_ENDPOINT);
        assert.equal(options.headers.Authorization, `Bearer ${token}`);
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        await duringIdentityCheck?.();
        return Response.json({ sub: subject });
    });
    const id = await connectCalendar(clientId);
    assert.deepEqual(local, { [CALENDAR_CLIENT_KEY]: clientId, [CALENDAR_ACCOUNT_KEY]: { clientId, id, subject } });
    storage.session = storageAreaFixture(); // Chrome resets this on reload/restart, but retains the optional permission.
    assert.equal((await getCalendarSession(clientId)).accountId, id);
    const renew = () => restoreCalendar(clientId, id, new AbortController().signal);
    await renew();
    assert.equal((await getCalendarSession(clientId)).token, token);
    assert.deepEqual(requests, [[true, 'select_account', null], [false, 'none', subject]]);
    await renew(); // A second sidebar can reuse the already renewed session.
    assert.equal(requests.length, 2);
    await storage.session.set({ [CALENDAR_SESSION_KEY]: { ...(await getCalendarSession(clientId)), expiresAt: 0 } });
    await renew();
    assert.ok((await getCalendarSession(clientId)).expiresAt > Date.now());
    storage.session = storageAreaFixture();
    subject = 'other-fixture';
    await assert.rejects(renew(), /account did not match/);
    assert.equal((await getCalendarSession(clientId)).token, undefined);
    subject = 'chosen-fixture';
    duringIdentityCheck = () => disconnectCalendar();
    const reconnectId = (await getCalendarSession(clientId)).id;
    await restoreCalendar(clientId, id, new AbortController().signal, { reconnectId });
    assert.equal(await getCalendarSession(clientId), null);
    assert.equal(local[CALENDAR_ACCOUNT_KEY], undefined);
    const count = requests.length;
    await renew();
    assert.equal(requests.length, count);
    assert.equal(permission.mock.callCount(), 1);
});

for (const responseStatus of ['accepted', 'declined']) test(`RSVP ${responseStatus} requires a separate verified grant and matching visible session through dispatch`, async t => {
    const { respondToCalendarInvitation } = await import('../../calendar-auth.js');
    const account = { clientId, id: 'account', subject: 'chosen-subject' };
    const session = { clientId, id: 'read-session', accountId: account.id, token, expiresAt: Date.now() + HOUR };
    const local = { [CALENDAR_CLIENT_KEY]: clientId, [CALENDAR_ACCOUNT_KEY]: account };
    const memory = { [CALENDAR_SESSION_KEY]: session, [CALENDAR_PREVIEW_CACHE_KEY]: { revision: 'before' } };
    const event = { id: 'instance', etag: '"version"', rsvp: 'needsAction' };
    const scope = 'openid https://www.googleapis.com/auth/calendar.events.owned';
    let granted = CALENDAR_AUTH_SCOPES, subject = account.subject, onRead, writes = 0;
    const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
        request: async (_key, ...args) => args.at(-1)({})
    } });
    t.after(() => {
        if (locks) Object.defineProperty(navigator, 'locks', locks);
        else delete navigator.locks;
        delete globalThis.chrome;
    });
    globalThis.chrome = {
        runtime: { id: new URL(callback).hostname.split('.')[0] },
        storage: { session: storageAreaFixture(memory), local: storageAreaFixture(local) },
        permissions: { contains: async () => true },
        identity: { getRedirectURL: () => callback, launchWebAuthFlow: async ({ url, interactive }) => {
            const params = new URL(url).searchParams;
            assert.equal(interactive, true);
            assert.equal(params.get('scope'), scope);
            assert.equal(params.get('login_hint'), account.subject);
            return `${callback}#${fragment({ state: params.get('state'), scope: granted, access_token: 'action-only' })}`;
        } }
    };
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.headers.Authorization, 'Bearer action-only');
        if (url === CALENDAR_ACCOUNT_ENDPOINT) return Response.json({ sub: subject });
        if (options.method === 'PATCH') {
            writes++;
            assert.notEqual(memory[CALENDAR_PREVIEW_CACHE_KEY].revision, 'before');
            assert.equal(JSON.parse(options.body).attendees[0].responseStatus, responseStatus);
            return Response.json({ id: event.id, attendees: [{ self: true, responseStatus }] });
        }
        onRead?.();
        return Response.json({ ...event, status: 'confirmed', attendees: [
            { self: true, email: 'me@example.test', responseStatus: event.rsvp }
        ] });
    });
    const respond = () => respondToCalendarInvitation(event, session.id, responseStatus);
    await assert.rejects(respondToCalendarInvitation(event, 'old-session', responseStatus), /Refresh/);
    await assert.rejects(respond(), /Invalid Calendar sign-in/);
    granted = scope;
    subject = 'different';
    await assert.rejects(respond(), /account did not match/);
    subject = account.subject;
    if (responseStatus === 'accepted') {
        event.rsvp = 'declined';
        onRead = () => { local[CALENDAR_SHOW_DECLINED_KEY] = false; };
        await assert.rejects(respond(), /Refresh/);
        assert.equal(writes, 0);
        local[CALENDAR_SHOW_DECLINED_KEY] = true;
    }
    onRead = () => { local[CALENDAR_HIDE_TITLES_KEY] = true; };
    await assert.rejects(respond(), /Refresh/);
    local[CALENDAR_HIDE_TITLES_KEY] = false;
    onRead = () => { delete local[CALENDAR_ACCOUNT_KEY]; };
    await assert.rejects(respond(), /Refresh/);
    assert.equal(writes, 0);
    local[CALENDAR_ACCOUNT_KEY] = account;
    onRead = () => { session.expiresAt = Date.now() - 1; };
    await respond();
    assert.equal(writes, 1);
    assert.equal(memory[CALENDAR_SESSION_KEY].token, token);
    assert.doesNotMatch(JSON.stringify([local, memory]), /action-only|me@example/);
});
