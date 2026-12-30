export const CALENDAR_ORIGIN = 'https://calendar.google.com';
export const CALENDAR_EVENTS_ENDPOINT = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
export const CALENDAR_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
export const CALENDAR_READ_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
export const CALENDAR_AUTH_SCOPES = `openid ${CALENDAR_READ_SCOPE}`;
export const CALENDAR_ACCOUNT_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
export const CALENDAR_ACCOUNT_KEY = 'googleCalendarAccount';
export const CALENDAR_CLIENT_KEY = 'googleCalendarClientId';
export const CALENDAR_DEFAULT_COLOR_KEY = 'googleCalendarDefaultColor';
export const CALENDAR_HIDE_TITLES_KEY = 'googleCalendarHideTitles';
export const CALENDAR_SHOW_DECLINED_KEY = 'googleCalendarShowDeclined';
export const CALENDAR_SESSION_KEY = 'googleCalendarSession';
export const CALENDAR_PREVIEW_CACHE_KEY = 'googleCalendarPreviewCache';
export const CALENDAR_STATE_LOCK = 'googleCalendarState';
export const BUNDLED_CALENDAR_CLIENT_ID = typeof __PRISMARC_CALENDAR_CLIENT_ID__ === 'string'
    ? __PRISMARC_CALENDAR_CLIENT_ID__
    : '';
export const CALENDAR_MISSING_ROOM_DOMAIN_SHA256 = typeof __PRISMARC_CALENDAR_MISSING_ROOM_DOMAIN_SHA256__ === 'string'
    ? __PRISMARC_CALENDAR_MISSING_ROOM_DOMAIN_SHA256__
    : '';
export const ROOM_ENDPOINT = typeof __PRISMARC_ROOM_ENDPOINT__ === 'string' ? __PRISMARC_ROOM_ENDPOINT__ : '';
export const ROOM_RESOURCE_HASH = typeof __PRISMARC_ROOM_RESOURCE_SHA256__ === 'string' ? __PRISMARC_ROOM_RESOURCE_SHA256__ : '';
export const CALENDAR_ROOM_WARNINGS_DISCLOSURE = ROOM_ENDPOINT
    ? 'Optional email access checks your Workspace. For eligible accounts only, PrismArc sends a Google ID token containing your email to its Room Finder service at sign-in and renewal. No events or Calendar access tokens are shared.'
    : 'Room warnings use optional access to your verified Google email to check eligibility on this device. PrismArc does not save the address.';

export function calendarRoomFinderEmail() {
    return typeof __PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__ === 'string' ? __PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__ : '';
}

export async function getCalendarEventPreferences() {
    const settings = await chrome.storage.local.get([CALENDAR_HIDE_TITLES_KEY, CALENDAR_SHOW_DECLINED_KEY]);
    return calendarEventPreferences(settings);
}

export function calendarEventPreferences(settings) {
    return {
        hideTitles: settings[CALENDAR_HIDE_TITLES_KEY] === true,
        showDeclined: settings[CALENDAR_SHOW_DECLINED_KEY] !== false
    };
}

export function newCalendarCacheRevision({ denied = false } = {}) {
    return { revision: crypto.randomUUID(), ...(denied && { denied }) };
}

export function saveCalendarEventPreference(key, value) {
    return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
        const { [key]: current } = await chrome.storage.local.get(key);
        const defaultValue = key === CALENDAR_SHOW_DECLINED_KEY;
        if ((defaultValue ? current !== false : current === true) !== value) {
            await chrome.storage.session.set({ [CALENDAR_PREVIEW_CACHE_KEY]: newCalendarCacheRevision() });
        }
        await chrome.storage.local.set({ [key]: value });
    });
}

export async function getCalendarDefaultColor() {
    const settings = await chrome.storage.local.get(CALENDAR_DEFAULT_COLOR_KEY);
    const color = settings[CALENDAR_DEFAULT_COLOR_KEY];
    return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null;
}

export function calendarFavoriteUrl(value) {
    try {
        const url = new URL(value);
        if (url.origin === CALENDAR_ORIGIN && !url.username && !url.password) return url;
    } catch {
        // A Favorite can be tracked before its URL is available.
    }
    return null;
}

export function isCalendarClientId(value) {
    return typeof value === 'string' && /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(value);
}

// Only measure passive opens. Never persist schedule or account fields here.
const METRICS_KEY = 'calendarOpenMetrics';
const METRIC_FIELDS = ['hit', 'refresh', 'retry', 'cold', 'renewed'];
const utcDate = time => new Date(time).toISOString().slice(0, 10);

async function metricDays(now) {
    const stored = (await chrome.storage.local.get(METRICS_KEY))[METRICS_KEY];
    const days = [];
    for (let offset = 0; offset < 7; offset++) {
        const day = utcDate(now - offset * 86_400_000);
        const row = Array.isArray(stored) && stored.find(item => item?.day === day);
        if (row || !offset) {
            const counts = { day };
            for (const field of METRIC_FIELDS) {
                const value = row?.[field];
                counts[field] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
            }
            days.push(counts);
        }
    }
    return days;
}

function diagnosticsEnabled() {
    return typeof __PRISMARC_DEVELOPER_DIAGNOSTICS__ !== 'undefined' && __PRISMARC_DEVELOPER_DIAGNOSTICS__ &&
        chrome.extension?.inIncognitoContext === false;
}

export async function readCalendarMetrics() {
    if (!diagnosticsEnabled() || (await chrome.management.getSelf()).installType !== 'development') return [];
    return metricDays(Date.now());
}

export async function recordCalendarOpen(outcome) {
    if (!diagnosticsEnabled() || !METRIC_FIELDS.includes(outcome)) return;
    // Separate from the account lock so disk writes never delay rendering.
    await navigator.locks.request(METRICS_KEY, async () => {
        const days = await readCalendarMetrics();
        if (!days.length) return;
        days[0][outcome]++;
        await chrome.storage.local.set({ [METRICS_KEY]: days });
    });
}

// Keep one row per actual open, including interrupted loads. Only copy known
// fields, even when reading old or malformed data for the Settings clipboard.
const TRACES_KEY = 'calendarOpenTraces';
const TRACE_LIMIT = 100;
const TRACE_LABELS = {
    trigger: ['hover', 'keyboard'],
    cache: ['unchecked', 'sidebar', 'session', 'missing', 'expired', 'mismatch', 'renewal'],
    renewal: ['missing', 'expired', 'rejected'],
    phase: ['open', 'wait', 'scope', 'renewal', 'request', 'recheck', 'render'],
    outcome: ['pending', 'ready', 'closed', 'superseded', 'setup', 'disconnected', 'connecting', 'renewable',
        'expired', 'forbidden', 'unavailable', 'timeout', 'error', 'stale', 'access-changed', 'privacy-changed', 'declined-changed']
};
const TRACE_TIMES = ['delayMs', 'hoverMs', 'revealMs', 'loadingMs', 'firstMs', 'waitMs', 'scopeMs',
    'renewalMs', 'requestMs', 'recheckMs', 'renderMs', 'totalMs'];

function cleanTrace(row, today, oldest) {
    if (typeof row?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(row.id) ||
        typeof row.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.day) || row.day < oldest || row.day > today) return;
    const clean = { id: row.id, day: row.day };
    for (const [key, allowed] of Object.entries(TRACE_LABELS)) {
        if (key === 'renewal' && row[key] === undefined) continue;
        if (!allowed.includes(row[key])) return;
        clean[key] = row[key];
    }
    if (![0, 1, 2].includes(row.requests)) return;
    clean.requests = row.requests;
    for (const key of TRACE_TIMES) {
        if (Number.isSafeInteger(row[key]) && row[key] >= 0 && row[key] <= 86_400_000) clean[key] = row[key];
    }
    return clean;
}

async function openTraces(update) {
    if (!diagnosticsEnabled() || (await chrome.management.getSelf()).installType !== 'development') return [];
    const stored = (await chrome.storage.local.get(TRACES_KEY))[TRACES_KEY];
    const now = Date.now();
    const today = utcDate(now);
    const oldest = utcDate(now - 6 * 86_400_000);
    const rows = Array.isArray(stored) ? stored.slice(0, TRACE_LIMIT).map(row => cleanTrace(row, today, oldest)).filter(Boolean) : [];
    if (update) {
        const row = cleanTrace(update, today, oldest);
        if (!row) return;
        const index = rows.findIndex(item => item.id === row.id);
        if (index < 0) rows.unshift(row);
        else rows[index] = row;
        await chrome.storage.local.set({ [TRACES_KEY]: rows.slice(0, TRACE_LIMIT) });
    } else {
        for (const row of rows) delete row.id;
        return rows;
    }
}

export function readCalendarOpenTraces() {
    return openTraces();
}

export function startCalendarOpenTrace({ start = performance.now(), delayMs = 0 } = {}) {
    if (!diagnosticsEnabled()) return;
    const elapsed = () => Math.round(performance.now() - start);
    const row = {
        id: crypto.randomUUID(), day: utcDate(Date.now()), trigger: delayMs ? 'hover' : 'keyboard',
        delayMs, hoverMs: delayMs ? elapsed() : 0, cache: 'unchecked', requests: 0, phase: 'open', outcome: 'pending'
    };
    let since = elapsed();
    function checkpoint() {
        const copy = { ...row };
        navigator.locks.request(METRICS_KEY, () => openTraces(copy)).catch(() => {});
    }
    function endPhase() {
        const now = elapsed();
        const key = row.phase + 'Ms';
        if (row.phase !== 'open') row[key] = (row[key] ?? 0) + now - since;
        since = now;
        return now;
    }
    function step(phase) {
        if (row.outcome !== 'pending') return;
        endPhase();
        row.phase = phase;
        if (phase === 'request') row.requests++;
        if (phase === 'request' || phase === 'renewal') checkpoint();
    }
    checkpoint();
    return {
        step,
        mark(key) { if (row.outcome === 'pending') row[key] ??= elapsed(); },
        cache(source) {
            if (row.outcome !== 'pending') return;
            if (!row.requests && (row.cache === 'unchecked' || source === 'sidebar' || source === 'session')) row.cache = source;
        },
        renew(reason) {
            if (row.outcome !== 'pending') return;
            row.renewal = reason;
            step('renewal');
        },
        finish(outcome) {
            if (row.outcome !== 'pending') return;
            row.outcome = TRACE_LABELS.outcome.includes(outcome) ? outcome : 'error';
            row.totalMs = endPhase();
            checkpoint();
        }
    };
}
