import { CALENDAR_EVENTS_ENDPOINT, calendarRoomFinderEmail } from './calendar-config.js';

export const HOUR = 60 * 60 * 1000;
export const CALENDAR_DAY_LIMIT = 3;
const MAX_PREVIEW_ITEMS = 1000;
const WORKING_LOCATION_LABELS = new Map([
    ['homeOffice', 'Home'], ['officeLocation', 'Office'], ['customLocation', 'Custom location']
]);
const LAUNCH_WORD = /(?<![\p{L}\p{M}\p{N}_])launch(?![\p{L}\p{M}\p{N}_])/iu;
const VIRTUAL_LOCATION = /^(?:(?:online|virtual|remote)(?: (?:meeting|event|only))?|(?:join |(?:online )?via )?(?:zoom|google meet|microsoft teams|ms teams|teams|webex|skype|slack huddle)(?: (?:video )?(?:meeting|call|link|room))?(?: only)?|(?:meeting id|passcode|password|dial[ -]in|phone)\s*[:#].*)$/i;
const UNKNOWN_LOCATION = /^(?:(?:room|location)\s*:?\s*)?(?:tbd|tba|unknown|none|n\/a|not (?:set|assigned)|to be (?:confirmed|determined|announced))$|^no (?:room|location)$/i;

// Google Calendar's Modern palette for the built-in event color IDs.
const EVENT_COLORS = new Map([
    ['1', '#7986cb'], // Lavender
    ['2', '#33b679'], // Sage
    ['3', '#8e24aa'], // Grape
    ['4', '#e67c73'], // Flamingo
    ['5', '#f6bf26'], // Banana
    ['6', '#f4511e'], // Tangerine
    ['7', '#039be5'], // Peacock
    ['8', '#616161'], // Graphite
    ['9', '#3f51b5'], // Blueberry
    ['10', '#0b8043'], // Basil
    ['11', '#d50000'] // Tomato
]);

function localDateKey(date) {
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map(part => String(part).padStart(2, '0')).join('-');
}

export function getLocalCalendarDay(now = new Date(), offset = 0) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset + 1);
    const date = localDateKey(start);
    return { start, end, date, key: `${date}/${start.getTime()}/${end.getTime()}` };
}

// Only direct meeting destinations, never an arbitrary Calendar-supplied navigation.
function zoomMeetingUrl(value) {
    if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return null;
    try {
        const url = new URL(value);
        if (url.username || url.password || url.port || !/(^|\.)zoom\.(us|com)$|(^|\.)zoomgov\.com$/.test(url.hostname)) return null;
        if (/^\/(?:[jw]\/\d+|my\/[a-z0-9._-]+|wc\/(?:join\/\d+|\d+\/join))\/?$/i.test(url.pathname)) return url.href;
    } catch { /* Ignore malformed invitation data. */ }
    return null;
}

function eventZoomUrl(event) {
    const entries = event.conferenceData?.entryPoints;
    if (Array.isArray(entries)) {
        for (const entry of entries) {
            const url = entry?.entryPointType === 'video' && zoomMeetingUrl(entry.uri);
            if (url) return url;
        }
    }
    if (typeof event.location === 'string') {
        for (const match of event.location.matchAll(/(?:^|[\s(<])(https:\/\/[^\s<>"')]+)/gi)) {
            const url = zoomMeetingUrl(match[1].replace(/[.,;]+$/, ''));
            if (url) return url;
        }
    }
    return null;
}

function cleanLocationLabel(label) {
    return typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
}

function toWorkingLocation(event, day) {
    if (event.status === 'cancelled') return null;
    const properties = event.workingLocationProperties;
    const type = properties?.type;
    const fallback = WORKING_LOCATION_LABELS.get(type);
    if (!fallback) return null;

    // All-day working locations cover one calendar date, with an exclusive end.
    const allDay = event.start?.date != null || event.end?.date != null;
    if (allDay && (event.start?.date !== day.date || event.end?.date !== localDateKey(day.end))) return null;
    const start = allDay ? +day.start : Date.parse(event.start?.dateTime);
    const end = allDay ? +day.end : Date.parse(event.end?.dateTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end <= +day.start || start >= +day.end) return null;

    const created = Date.parse(event.created);
    const label = type === 'homeOffice' ? fallback : cleanLocationLabel(properties[type]?.label) || fallback;
    return { type, label, start, end, allDay,
        recurring: typeof event.recurringEventId === 'string' && event.recurringEventId.length > 0,
        created: Number.isFinite(created) ? created : null };
}

function compareWorkingLocationPriority(left, right) {
    return Number(left.allDay) - Number(right.allDay) ||
        Number(left.recurring) - Number(right.recurring) ||
        right.start - left.start ||
        (left.end - left.start) - (right.end - right.start) ||
        (right.created ?? -Infinity) - (left.created ?? -Infinity) ||
        // Keep exact ties stable if Google's response order changes.
        Number(left.type > right.type) - Number(left.type < right.type) ||
        Number(left.label > right.label) - Number(left.label < right.label);
}

export function getCurrentWorkingLocation(workingLocations = [], now = Date.now()) {
    let current = null;
    for (const location of workingLocations) {
        // Timed locations change at their actual start and end, independent of the visual event lanes.
        if (location.start <= now && now < location.end &&
            (!current || compareWorkingLocationPriority(location, current) < 0)) current = location;
    }
    return current && { type: current.type, label: current.label };
}

function ownAttendee(event) {
    if (!Array.isArray(event?.attendees)) return;
    const matches = event.attendees.filter(attendee => attendee?.self === true);
    if (matches.length === 1) return matches[0];
}

function validOccurrence({ id, etag }) {
    // Expanded recurring instances have an underscore and a date suffix.
    return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,1100}$/.test(id) &&
        typeof etag === 'string' && /^"[!#-~]{1,256}"$/.test(etag);
}

function isKnownRsvp(status) {
    return ['needsAction', 'accepted', 'tentative', 'declined'].includes(status);
}

function isInvitation(event) {
    return event.organizer?.self !== true && (!event.eventType || event.eventType === 'default');
}

function isVirtualLocationUrl(value, conferenceUris) {
    if (/^(?:sip|tel):/i.test(value) || conferenceUris.has(value)) return true;
    try {
        const { hostname } = new URL(/^www\./i.test(value) ? 'https://' + value : value);
        return /(^|\.)(?:zoom\.(?:us|com)|zoomgov\.com|webex\.com)$/.test(hostname) ||
            hostname === 'meet.google.com' || hostname === 'teams.microsoft.com' || hostname === 'teams.live.com';
    } catch {
        return false;
    }
}

function hasMissingRoomLocation(event) {
    const value = event.location;
    if (typeof value !== 'string') return true;
    const entryPoints = event.conferenceData?.entryPoints;
    const conferenceUris = new Set(Array.isArray(entryPoints) ? entryPoints.map(entry => entry?.uri) : []);
    const urls = /(?:(?:https?|sip|tel):(?:\/\/)?|www\.)[^\s<>"')]+/gi;
    for (const [url] of value.matchAll(urls)) {
        if (!isVirtualLocationUrl(url.replace(/[.,;]+$/, ''), conferenceUris)) return false;
    }
    return value.replace(urls, '').split(/[\r\n|]+/).every(line => {
        const location = cleanLocationLabel(line).replace(/^[\s:;,.()[\]{}\-–—]+|[\s:;,.()[\]{}\-–—]+$/g, '');
        return !/[\p{L}\p{N}]/u.test(location) || VIRTUAL_LOCATION.test(location) || UNKNOWN_LOCATION.test(location) ||
            (/^\+?[\d ().-]+$/.test(location) && location.replace(/\D/g, '').length >= 7);
    });
}

function canInviteRoom(event) {
    if (event.locked || event.privateCopy || event.recurrence || !validOccurrence(event)) return false;
    if (event.organizer?.self === true) return true;
    return !!ownAttendee(event) && event.guestsCanSeeOtherGuests !== false &&
        (event.guestsCanModify === true || event.guestsCanInviteOthers !== false);
}

function roomWarning(event, roomFinderEmail) {
    if ((event.eventType && event.eventType !== 'default') ||
        (typeof event.summary === 'string' && LAUNCH_WORD.test(event.summary)) ||
        event.attendeesOmitted === true || ownAttendee(event)?.responseStatus === 'declined') return;

    const attendees = Array.isArray(event.attendees) ? event.attendees : [];
    const isFinder = attendee => roomFinderEmail && typeof attendee?.email === 'string' &&
        attendee.email.toLowerCase() === roomFinderEmail;
    const guests = attendees.filter(attendee => attendee && !isFinder(attendee));
    const meeting = guests.some(attendee => attendee.self !== true && attendee.resource !== true) ||
        (isInvitation(event) && guests.some(attendee => attendee.self === true));
    if (!meeting) return;
    const rooms = guests.filter(attendee => attendee.resource === true);
    if (rooms.some(room => room.responseStatus === 'accepted')) return;
    // Resource names often remain in location even after a decline.
    if (attendees.some(isFinder)) return { roomFinder: true };
    if (!rooms.length && !hasMissingRoomLocation(event)) return;
    return { missingRoom: true, ...(roomFinderEmail && canInviteRoom(event) && { canAddRoomFinder: true, id: event.id, etag: event.etag }) };
}

function matchesWorkingLocationAllDay(workingLocations, day, matches) {
    const boundaries = [+day.start, ...workingLocations.flatMap(location => [location.start, location.end])];
    return boundaries.every(time => time < +day.start || time >= +day.end ||
        matches(getCurrentWorkingLocation(workingLocations, time)));
}

export function getDayWorkingLocation(workingLocations, day) {
    const startLocation = getCurrentWorkingLocation(workingLocations, +day.start);
    if (!startLocation) return null;
    return matchesWorkingLocationAllDay(workingLocations, day,
        location => location?.type === startLocation.type && location.label === startLocation.label) ? startLocation : null;
}

function toPreviewEvent(event, day, { hideTitles, showDeclined }) {
    if (!event || event.status === 'cancelled') return null;
    const preview = { title: 'Busy' };
    if (event.start?.date && event.end?.date) {
        if (!(event.start.date <= day.date && event.end.date > day.date)) return null;
        preview.allDay = true;
    } else {
        const start = Date.parse(event.start?.dateTime);
        const end = Date.parse(event.end?.dateTime);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
            end < +day.start || (end === +day.start && end !== start) || start >= +day.end) return null;
        preview.start = start;
        preview.end = end;
    }
    // Even with maxAttendees=1, Google includes the participant representing this calendar.
    // Missing or unknown RSVP information is not evidence of a decline.
    const rsvp = ownAttendee(event)?.responseStatus;
    if (!showDeclined && rsvp === 'declined') return null;
    if (!hideTitles) {
        if (isInvitation(event) && isKnownRsvp(rsvp)) {
            preview.rsvp = rsvp;
            const { id, etag } = event;
            if (validOccurrence(event)) Object.assign(preview, { id, etag });
        }
        preview.title = (typeof event.summary === 'string' && event.summary.trim().slice(0, 300)) || 'Untitled event';
        const location = cleanLocationLabel(event.location);
        if (location) preview.location = location;
        const zoomUrl = eventZoomUrl(event);
        if (zoomUrl) preview.zoomUrl = zoomUrl;
        const color = EVENT_COLORS.get(event.colorId);
        if (color) preview.color = color;
    }
    return preview;
}

export function placeCalendarEvents(events, day) {
    const minHeight = HOUR / 3;
    const timed = events.filter(event => !event.allDay)
        .sort((left, right) => left.start - right.start || right.end - left.end);
    let lanes = [];
    let group = [];
    const placed = [];
    const completeGroup = () => {
        for (const event of group) placed.push({ ...event, columns: lanes.length });
        lanes = [];
        group = [];
    };
    for (const event of timed) {
        const start = Math.max(event.start, +day.start);
        const end = Math.min(Math.max(event.end, start + minHeight), +day.end);
        let column = lanes.findIndex(previousEnd => previousEnd <= start);
        if (lanes.length && lanes.every(previousEnd => previousEnd <= start)) {
            completeGroup();
            column = -1;
        }
        if (column === -1) column = lanes.length;
        lanes[column] = end;
        group.push({ ...event, column, top: (start - day.start) / HOUR, height: (end - start) / HOUR });
    }
    completeGroup();
    return placed;
}

export class CalendarAccessError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

export async function readCalendarJson(response, limit) {
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('application/json') || !response.body) {
        throw new CalendarAccessError('unavailable');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let json = '';
    try {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
            bytes += part.value.byteLength;
            if (bytes > limit) {
                await reader.cancel();
                throw new CalendarAccessError('unavailable');
            }
            json += decoder.decode(part.value, { stream: true });
        }
    } finally {
        reader.releaseLock();
    }
    return JSON.parse(json + decoder.decode());
}

async function readCalendarPage(response) {
    const page = await readCalendarJson(response, 1024 * 1024);
    if (!page || typeof page !== 'object' || !Array.isArray(page.items ?? []) ||
        (page.nextPageToken != null && (typeof page.nextPageToken !== 'string' || page.nextPageToken.length > 4096))) {
        throw new CalendarAccessError('unavailable');
    }
    return page;
}

async function editOccurrence(token, { id, etag }, withWrite, { fields, responseFields, selfOnly, prepare, confirmed }) {
    if (!validOccurrence({ id, etag })) throw new CalendarAccessError('changed');
    const url = new URL(`${CALENDAR_EVENTS_ENDPOINT}/${id}`);
    if (selfOnly) url.searchParams.set('maxAttendees', '1');
    url.searchParams.set('fields', 'id,etag,status,eventType,recurrence,organizer(self),' + fields);
    const limit = selfOnly ? 16384 : 1024 * 1024;
    const options = {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(12_000)
    };
    const response = await fetch(url, options);
    if (!response.ok) throw new CalendarAccessError('unavailable');
    const current = await readCalendarJson(response, limit);
    if (current?.id !== id || current.etag !== etag || current.status === 'cancelled' || current.recurrence) {
        throw new CalendarAccessError('changed');
    }
    const update = prepare(current);
    return withWrite(async () => {
        options.signal.throwIfAborted();
        const target = new URL(url);
        target.searchParams.set('fields', 'id,' + responseFields);
        const result = await fetch(target, {
            ...options, method: 'PATCH',
            headers: { ...options.headers, 'Content-Type': 'application/json', 'If-Match': etag },
            body: JSON.stringify(update)
        });
        if (!result.ok) throw new CalendarAccessError(result.status === 412 ? 'changed' : 'unavailable');
        const updated = await readCalendarJson(result, limit);
        if (updated?.id !== id || !confirmed(updated)) throw new CalendarAccessError('unavailable');
    });
}

function validGuest(attendee) {
    return typeof attendee?.email === 'string' && attendee.email.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(attendee.email);
}

export async function respondToCalendarEvent(token, event, responseStatus, withWrite) {
    const { rsvp } = event;
    if (!isKnownRsvp(rsvp) || !['accepted', 'declined'].includes(responseStatus) || rsvp === responseStatus) {
        throw new CalendarAccessError('changed');
    }
    return editOccurrence(token, event, withWrite, {
        selfOnly: true,
        fields: 'attendees(self,email,responseStatus,comment,additionalGuests,optional)',
        responseFields: 'attendees(self,responseStatus)',
        prepare(current) {
            const self = ownAttendee(current);
            if (!isInvitation(current) || self?.responseStatus !== rsvp || !validGuest(self)) {
                throw new CalendarAccessError('changed');
            }
            const participant = { email: self.email, responseStatus };
            if (typeof self.comment === 'string') participant.comment = self.comment;
            if (Number.isSafeInteger(self.additionalGuests) && self.additionalGuests >= 0) participant.additionalGuests = self.additionalGuests;
            if (typeof self.optional === 'boolean') participant.optional = self.optional;
            return { attendeesOmitted: true, attendees: [participant] };
        },
        confirmed: updated => ownAttendee(updated)?.responseStatus === responseStatus
    });
}

export async function inviteRoomFinder(token, event, withWrite, email = calendarRoomFinderEmail()) {
    // Never take the recipient from an event, page, or stored schedule.
    if (!email || event.missingRoom !== true || event.canAddRoomFinder !== true || event.roomFinder) {
        throw new CalendarAccessError('changed');
    }
    return editOccurrence(token, event, withWrite, {
        fields: 'summary,location,conferenceData(entryPoints(uri)),attendeesOmitted,locked,privateCopy,' +
            'guestsCanModify,guestsCanInviteOthers,guestsCanSeeOtherGuests,' +
            'attendees(self,email,displayName,responseStatus,comment,additionalGuests,optional,resource,asyncOperation)',
        responseFields: 'attendeesOmitted,attendees(email,resource)',
        prepare(current) {
            // PATCH replaces arrays. Preserve every writable attendee field and
            // refuse incomplete lists, including group expansion in progress.
            if (!roomWarning(current, email)?.canAddRoomFinder ||
                !current.attendees.every(guest => validGuest(guest) && !guest.asyncOperation)) {
                throw new CalendarAccessError('changed');
            }
            const attendees = current.attendees.map(({ email, displayName, responseStatus, comment, additionalGuests, optional, resource }) =>
                ({ email, displayName, responseStatus, comment, additionalGuests, optional, resource }));
            attendees.push({ email, resource: true });
            return { attendees };
        },
        confirmed: updated => !updated.attendeesOmitted && Array.isArray(updated.attendees) &&
            updated.attendees.some(guest => guest?.resource === true && guest.email?.toLowerCase() === email)
    });
}

export async function listCalendarEvents(token, day, signal, {
    hideTitles = false, showDeclined = true, missingRoomEligible = false, roomResource = calendarRoomFinderEmail(),
    includeTomorrow = false
} = {}) {
    const tomorrow = includeTomorrow === true && getLocalCalendarDay(day.end);
    const url = new URL(CALENDAR_EVENTS_ENDPOINT);
    const fields = ['eventType', 'start(date,dateTime)', 'end(date,dateTime)', 'status'];
    if (!hideTitles) fields.push('summary', 'colorId', 'location', 'conferenceData(entryPoints(entryPointType,uri))',
        'workingLocationProperties(type,officeLocation(label),customLocation(label))', 'recurringEventId', 'created',
        'id', 'etag', 'organizer(self)');
    const roomWarnings = missingRoomEligible === true && !hideTitles;
    if (roomWarnings && roomResource) fields.push('attendees(self,responseStatus,resource,email)',
        'attendeesOmitted', 'locked', 'privateCopy', 'guestsCanModify', 'guestsCanInviteOthers', 'guestsCanSeeOtherGuests');
    else if (roomWarnings) fields.push('attendees(self,responseStatus,resource)', 'attendeesOmitted');
    else if (!hideTitles || !showDeclined) fields.push('attendees(self,responseStatus)');
    url.search = new URLSearchParams({
        timeMin: day.start.toISOString(),
        timeMax: (tomorrow || day).end.toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        fields: `nextPageToken,items(${fields.join(',')})`,
        maxResults: '250'
    });

    if (!roomWarnings && (!hideTitles || !showDeclined)) url.searchParams.set('maxAttendees', '1');

    // Project each page immediately. An overnight meeting can belong to both
    // dates, but its room warning depends on each date's working locations.
    const schedules = (tomorrow ? [day, tomorrow] : [day]).map(date =>
        ({ day: date, events: [], workingLocations: [], roomWarningCandidates: [] }));
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    let pageToken;
    for (let page = 0; page < 5; page++) {
        deadline.throwIfAborted();
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const response = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal: deadline
        });
        // A denial already received still invalidates the matching projection
        // if the hover ended while the response was being delivered.
        if (response.status === 401) throw new CalendarAccessError('expired');
        if (response.status === 403) throw new CalendarAccessError('forbidden');
        deadline.throwIfAborted();
        if (!response.ok) throw new CalendarAccessError('unavailable');

        const result = await readCalendarPage(response);
        deadline.throwIfAborted();
        for (const { day, events, workingLocations, roomWarningCandidates } of schedules) {
            for (const item of result.items ?? []) {
                // Keep at most one extra item to detect truncation, even for an oversized page.
                if (item?.eventType === 'workingLocation') {
                    if (workingLocations.length > MAX_PREVIEW_ITEMS) continue;
                    const location = !hideTitles && toWorkingLocation(item, day);
                    if (location) workingLocations.push(location);
                    continue;
                }
                if (events.length > MAX_PREVIEW_ITEMS) continue;
                const event = toPreviewEvent(item, day, { hideTitles, showDeclined });
                if (!event) continue;
                events.push(event);
                if (roomWarnings && (event.allDay || event.end > event.start)) {
                    const warning = roomWarning(item, roomResource);
                    if (warning) roomWarningCandidates.push({ event, warning });
                }
            }
        }
        if (pageToken && result.nextPageToken === pageToken) throw new CalendarAccessError('unavailable');
        pageToken = result.nextPageToken;
        if (!pageToken || schedules[0].events.length > MAX_PREVIEW_ITEMS) break;
    }

    // Unread pages can conceal either date. Once the list is complete,
    // tomorrow's item limit must not suppress today's room warnings.
    const partial = ({ events, workingLocations }) =>
        !!pageToken || events.length > MAX_PREVIEW_ITEMS || workingLocations.length > MAX_PREVIEW_ITEMS;
    const result = finishSchedule(schedules[0], partial(schedules[0]));
    if (tomorrow && !partial(schedules[1])) result.tomorrow = finishSchedule(schedules[1], false);
    return result;
}

function finishSchedule({ day, events, workingLocations, roomWarningCandidates }, partial) {
    if (!partial) {
        let officeAllDay;
        for (const { event, warning } of roomWarningCandidates) {
            const inOffice = event.allDay ? officeAllDay ??= matchesWorkingLocationAllDay(workingLocations, day,
                location => location?.type === 'officeLocation')
                : event.start >= +day.start && getCurrentWorkingLocation(workingLocations, event.start)?.type === 'officeLocation';
            if (inOffice) Object.assign(event, warning);
        }
    }

    return {
        events: events.slice(0, MAX_PREVIEW_ITEMS),
        workingLocations: workingLocations.slice(0, MAX_PREVIEW_ITEMS),
        partial
    };
}
