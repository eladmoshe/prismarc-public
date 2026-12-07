import { CALENDAR_EVENTS_ENDPOINT } from './calendar-config.js';

export const HOUR = 60 * 60 * 1000;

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

export function getLocalCalendarDay(now = new Date()) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const date = [start.getFullYear(), start.getMonth() + 1, start.getDate()]
        .map(part => String(part).padStart(2, '0')).join('-');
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

function toPreviewEvent(event, day, { hideTitles, showDeclined }) {
    if (!event || event.status === 'cancelled') return null;
    // Google includes the participant representing this calendar with maxAttendees=1.
    // Missing or unknown RSVP information is not evidence of a decline.
    if (!showDeclined && Array.isArray(event.attendees) &&
        event.attendees.some(attendee => attendee?.self === true && attendee.responseStatus === 'declined')) return null;
    const preview = { title: 'Busy' };
    if (!hideTitles) {
        preview.title = (typeof event.summary === 'string' && event.summary.trim().slice(0, 300)) || 'Untitled event';
        const location = typeof event.location === 'string' && event.location.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (location) preview.location = location;
        const zoomUrl = eventZoomUrl(event);
        if (zoomUrl) preview.zoomUrl = zoomUrl;
        const color = EVENT_COLORS.get(event.colorId);
        if (color) preview.color = color;
    }
    if (event.start?.date && event.end?.date) {
        return event.start.date <= day.date && event.end.date > day.date ? { ...preview, allDay: true } : null;
    }
    const start = Date.parse(event.start?.dateTime);
    const end = Date.parse(event.end?.dateTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
        end < +day.start || (end === +day.start && end !== start) || start >= +day.end) return null;
    return { ...preview, start, end };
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

export async function listCalendarEvents(token, day, signal, { hideTitles = false, showDeclined = true } = {}) {
    const url = new URL(CALENDAR_EVENTS_ENDPOINT);
    url.search = new URLSearchParams({
        timeMin: day.start.toISOString(),
        timeMax: day.end.toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        fields: `nextPageToken,items(${hideTitles ? '' : 'summary,colorId,location,conferenceData(entryPoints(entryPointType,uri)),'}start(date,dateTime),end(date,dateTime),status${showDeclined ? '' : ',attendees(self,responseStatus)'})`,
        maxResults: '250'
    });

    if (!showDeclined) url.searchParams.set('maxAttendees', '1');

    const events = [];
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
        deadline.throwIfAborted();
        if (response.status === 401) throw new CalendarAccessError('expired');
        if (response.status === 403) throw new CalendarAccessError('forbidden');
        if (!response.ok) throw new CalendarAccessError('unavailable');

        const result = await readCalendarPage(response);
        deadline.throwIfAborted();
        for (const item of result.items ?? []) {
            const event = toPreviewEvent(item, day, { hideTitles, showDeclined });
            if (event) events.push(event);
        }
        if (pageToken && result.nextPageToken === pageToken) throw new CalendarAccessError('unavailable');
        pageToken = result.nextPageToken;
        if (!pageToken || events.length >= 1000) break;
    }

    return { events: events.slice(0, 1000), partial: !!pageToken || events.length > 1000 };
}
