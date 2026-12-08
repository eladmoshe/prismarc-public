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
export const CALENDAR_ROOM_WARNINGS_DISCLOSURE = 'Room warnings use optional access to your verified Google email to check eligibility on this device. PrismArc does not save the address.';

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
