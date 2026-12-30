import { watchAppearance } from './space-client.js';
import { calendarRedirectUrl, disconnectCalendar, getCalendarClient, getCalendarSession, saveCalendarClient, verifyCalendarRoomWarnings } from './calendar-auth.js';
import { BUNDLED_CALENDAR_CLIENT_ID, CALENDAR_CLIENT_KEY, CALENDAR_DEFAULT_COLOR_KEY, CALENDAR_HIDE_TITLES_KEY,
    CALENDAR_ACCOUNT_KEY, CALENDAR_MISSING_ROOM_DOMAIN_SHA256, CALENDAR_ROOM_WARNINGS_DISCLOSURE, CALENDAR_SESSION_KEY,
    CALENDAR_SHOW_DECLINED_KEY, getCalendarDefaultColor, getCalendarEventPreferences, isCalendarClientId,
    readCalendarMetrics, readCalendarOpenTraces, saveCalendarEventPreference } from './calendar-config.js';

watchAppearance();

const GOOGLE_CLIENTS_URL = 'https://console.cloud.google.com/auth/clients';
const repair = !BUNDLED_CALENDAR_CLIENT_ID && new URLSearchParams(location.search).get('repair') === '1';
const states = {
    copy: {
        title: 'Copy the redirect address',
        description: 'You’ll add this address to a Web application in your Google Cloud project.',
        action: 'Copy redirect address'
    },
    manual: {
        title: 'Copy the redirect address',
        description: 'Copy the selected address manually, then continue to Google Cloud.',
        action: 'Continue'
    },
    cloud: {
        title: 'Set up Google Cloud',
        description: 'Enable the Calendar API and add the OpenID and Calendar Events Owned read-only scopes. Add Calendar Events Owned for Accept, Decline and Room Finder.' +
            (CALENDAR_MISSING_ROOM_DOMAIN_SHA256 ? ' Add the optional userinfo.email scope for room warnings.' : '') +
            ' In Clients, create a Web application and add the copied address under Authorized redirect URIs. Then return here.',
        action: 'Open Google Cloud'
    },
    paste: {
        title: 'Save the setup',
        description: 'Paste the public client ID from your Google Cloud Web application.',
        action: 'Save setup'
    },
    ready: {
        title: 'Ready to sign in',
        description: 'Open the Google Calendar favorite in your sidebar to sign in.',
        action: 'Done'
    },
    connected: {
        title: 'Google Calendar connected',
        description: 'Disconnect to remove local Calendar access and ask Google to revoke this app’s grant. Other installations using the same Google project may need to sign in again.',
        action: 'Disconnect'
    },
    expired: {
        title: 'Calendar access expired',
        description: 'Disconnect to clear this browser’s Calendar connection.',
        action: 'Disconnect'
    },
    error: {
        title: 'Calendar settings are unavailable',
        description: 'Try loading settings again.',
        action: 'Retry'
    }
};

const byId = id => document.getElementById(id);
const heading = byId('calendarSettingsHeading');
const description = byId('calendarSettingsDescription');
const form = byId('calendarSettingsForm');
const field = byId('calendarSettingsField');
const input = byId('calendarSettingsClient');
const manual = byId('calendarSettingsManual');
const address = byId('calendarSettingsAddress');
const action = byId('calendarSettingsAction');
const back = byId('calendarSettingsBack');
const change = byId('calendarSettingsChange');
const status = byId('calendarSettingsStatus');
const roomWarningsSetup = byId('calendarRoomWarningsSetup');
const verifyRoomWarnings = byId('calendarVerifyRoomWarnings');
const defaultColor = byId('calendarDefaultColor');
const toggleDefaultColor = byId('calendarDefaultColorAction');
const colorMode = byId('calendarDefaultColorMode');
const colorStatus = byId('calendarDefaultColorStatus');

let state;
let busy = false;
let updating = 0;
let colorRevision = 0;
let savingColor = false;
let usesThemeColor = true;

if (CALENDAR_MISSING_ROOM_DOMAIN_SHA256) {
    byId('calendarRoomWarningsDisclosure').textContent = CALENDAR_ROOM_WARNINGS_DISCLOSURE;
}

async function loadDefaultColorPreference() {
    if (savingColor) return;
    const revision = ++colorRevision;
    try {
        const color = await getCalendarDefaultColor();
        if (revision !== colorRevision) return;
        usesThemeColor = color === null;
        defaultColor.value = color ?? defaultColor.defaultValue;
        defaultColor.disabled = toggleDefaultColor.disabled = false;
        toggleDefaultColor.textContent = usesThemeColor ? 'Use this color' : 'Use theme color';
        colorMode.textContent = usesThemeColor ? 'Using the theme color.' : '';
    } catch {
        if (revision !== colorRevision) return;
        defaultColor.disabled = toggleDefaultColor.disabled = true;
        colorStatus.textContent = 'Could not read the event color setting. Reload Calendar settings to try again.';
    }
}

async function saveDefaultColor(color) {
    if (savingColor) return;
    savingColor = true;
    colorRevision++;
    colorStatus.textContent = '';
    defaultColor.disabled = toggleDefaultColor.disabled = true;
    try {
        if (color === null) await chrome.storage.local.remove(CALENDAR_DEFAULT_COLOR_KEY);
        else await chrome.storage.local.set({ [CALENDAR_DEFAULT_COLOR_KEY]: color });
    } catch {
        colorStatus.textContent = 'Could not save the event color setting. Try again.';
    } finally {
        savingColor = false;
        await loadDefaultColorPreference();
    }
}

defaultColor.addEventListener('change', () => saveDefaultColor(defaultColor.value));
toggleDefaultColor.addEventListener('click', () => saveDefaultColor(usesThemeColor ? defaultColor.value : null));

function bindEventPreference({ key, input, feedback, name, preference }) {
    let revision = 0;
    async function read() {
        const request = ++revision;
        try {
            const settings = await getCalendarEventPreferences();
            if (request !== revision) return;
            input.checked = settings[preference];
            input.disabled = false;
        } catch {
            if (request !== revision) return;
            input.disabled = true;
            feedback.textContent = `Could not read the ${name} setting. Reload Calendar settings to try again.`;
        }
    }
    input.addEventListener('change', async () => {
        const request = ++revision;
        feedback.textContent = '';
        try {
            await saveCalendarEventPreference(key, input.checked);
        } catch {
            if (request !== revision) return;
            feedback.textContent = `Could not save the ${name} setting. Try again.`;
            read();
        }
    });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[key]) read();
    });
    read();
}

bindEventPreference({ key: CALENDAR_HIDE_TITLES_KEY, input: byId('calendarHideTitles'),
    feedback: byId('calendarSettingsPrivacyStatus'), name: 'event title', preference: 'hideTitles' });
bindEventPreference({ key: CALENDAR_SHOW_DECLINED_KEY, input: byId('calendarShowDeclined'),
    feedback: byId('calendarShowDeclinedStatus'), name: 'declined event', preference: 'showDeclined' });

function show(nextState, focus = false) {
    state = nextState;
    const view = states[state];
    heading.textContent = view.title;
    description.textContent = view.description;
    action.textContent = view.action;
    status.textContent = '';
    form.hidden = false;
    field.hidden = state !== 'paste';
    if (field.hidden) input.value = '';
    manual.hidden = state !== 'manual';
    address.value = manual.hidden ? '' : calendarRedirectUrl(chrome.runtime.id);
    back.hidden = !['manual', 'cloud', 'paste'].includes(state) && !(state === 'copy' && repair);
    change.hidden = !(state === 'ready' && repair);
    roomWarningsSetup.hidden = true;
    if (focus) heading.focus();
}

async function load(focus = false) {
    const request = ++updating;
    try {
        const client = await getCalendarClient();
        const session = client ? await getCalendarSession(client) : null;
        if (request !== updating) return;
        if (session) show(session.accountId || (session.token && session.expiresAt > Date.now()) ? 'connected' : 'expired', focus);
        else show(client ? 'ready' : 'copy', focus);
        roomWarningsSetup.hidden = !(CALENDAR_MISSING_ROOM_DOMAIN_SHA256 && session?.accountId &&
            (!session.roomWarningsEmailGranted || session.roomUnavailable));
        verifyRoomWarnings.textContent = session?.roomUnavailable ? 'Retry Room Finder' : 'Verify email for room warnings';
        if (session?.roomUnavailable) status.textContent = 'Room Finder is unavailable. Your calendar still works.';
    } catch {
        if (request === updating) show('error', focus);
    }
}

back.addEventListener('click', () => {
    if (state === 'copy') load(true);
    else show(state === 'paste' ? 'cloud' : 'copy', true);
});
change.addEventListener('click', () => show('copy', true));

async function disconnect() {
    const revoked = await disconnectCalendar();
    show('ready', true);
    if (!revoked) status.textContent = 'Disconnected locally. To confirm removal of Google access, open your Google Account and review third-party connections.';
}

const actions = {
    async copy() {
        const redirect = calendarRedirectUrl(chrome.runtime.id);
        try {
            await navigator.clipboard.writeText(redirect);
        } catch {
            const buffer = document.createElement('textarea');
            buffer.className = 'calendar-settings-copy-buffer';
            buffer.readOnly = true;
            buffer.value = redirect;
            document.body.append(buffer);
            let copied = false;
            try {
                buffer.select();
                copied = document.execCommand('copy');
            } catch {
                // Managed browser policies can block the older clipboard API too.
            } finally {
                buffer.remove();
            }
            if (!copied) {
                show('manual');
                address.focus();
                address.select();
                return;
            }
        }
        show('cloud', true);
    },
    manual: () => show('cloud', true),
    async cloud() {
        await chrome.tabs.create({ url: GOOGLE_CLIENTS_URL });
        show('paste', true);
    },
    async paste() {
        const client = input.value.trim();
        if (!isCalendarClientId(client)) {
            status.textContent = 'Paste the public client ID from your Google Cloud Web application.';
            input.focus();
            return;
        }
        await saveCalendarClient(client);
        show('ready', true);
    },
    connected: disconnect,
    expired: disconnect,
    async ready() {
        const tab = await chrome.tabs.getCurrent();
        if (tab) await chrome.tabs.remove(tab.id);
    },
    error: () => load(true)
};

async function runAction(operation) {
    if (busy) return;
    busy = true;
    action.disabled = back.disabled = change.disabled = verifyRoomWarnings.disabled = true;
    try {
        await operation();
    } catch {
        status.textContent = 'That action did not complete. Try again.';
    } finally {
        busy = false;
        action.disabled = back.disabled = change.disabled = verifyRoomWarnings.disabled = false;
    }
}

form.addEventListener('submit', event => {
    event.preventDefault();
    runAction(actions[state]);
});

verifyRoomWarnings.addEventListener('click', () => runAction(async () => {
    const client = await getCalendarClient();
    const session = client && await getCalendarSession(client);
    const verified = session?.accountId && await verifyCalendarRoomWarnings(client, session.accountId);
    await load(true);
    if (!status.textContent) status.textContent = verified ? 'Email access updated. Reopen the Calendar preview to refresh.' : 'Google did not grant email access.';
}));

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[CALENDAR_DEFAULT_COLOR_KEY]) loadDefaultColorPreference();
    if (!busy && ['ready', 'connected', 'expired'].includes(state) &&
        ((area === 'local' && (changes[CALENDAR_CLIENT_KEY] || changes[CALENDAR_ACCOUNT_KEY])) || (area === 'session' && changes[CALENDAR_SESSION_KEY]))) {
        load();
    }
});

loadDefaultColorPreference();
load();

function describeOpenTimes(traces) {
    const ready = traces.filter(row => Number.isFinite(row.firstMs)).sort((a, b) => a.firstMs - b.firstMs);
    const summary = `Schedule ready in ${ready.length} of ${traces.length} recent opens.`;
    if (!ready.length) return summary;
    const median = rows => Math.round((rows[Math.floor((rows.length - 1) / 2)].firstMs + rows[Math.floor(rows.length / 2)].firstMs) / 2);
    const p95 = ready[Math.ceil(ready.length * 0.95) - 1].firstMs;
    const cached = row => row.cache === 'sidebar' || row.cache === 'session';
    const hits = ready.filter(cached);
    const misses = ready.filter(row => !cached(row));
    const split = hits.length && misses.length
        ? ` Median with cache ${median(hits)} ms, without cache ${median(misses)} ms.` : '';
    return `${summary} From hover or keyboard focus, median ${median(ready)} ms · p95 ${p95} ms.${split}`;
}

function showOpenTraces(section, traces) {
    if (!traces.length) return;
    const summary = document.createElement('p');
    summary.id = 'calendarTraceSummary';
    summary.className = 'options-description';
    summary.textContent = describeOpenTimes(traces);
    const controls = document.createElement('div');
    controls.className = 'calendar-settings-actions';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.id = 'calendarCopyTraces';
    copy.textContent = 'Copy opening diagnostics';
    const feedback = document.createElement('p');
    feedback.setAttribute('role', 'status');
    const data = document.createElement('textarea');
    data.id = 'calendarTraceData';
    data.className = 'options-input';
    data.setAttribute('aria-label', 'Calendar opening diagnostics');
    data.hidden = data.readOnly = true;
    copy.addEventListener('click', async () => {
        const sample = JSON.stringify(traces);
        try {
            await navigator.clipboard.writeText(sample);
            data.hidden = true;
            feedback.textContent = 'Opening diagnostics copied.';
        } catch {
            feedback.textContent = 'Copy the selected diagnostics manually.';
            data.value = sample;
            data.hidden = false;
            data.focus();
            data.select();
        }
    });
    controls.append(copy);
    section.append(summary, controls, feedback, data);
}

async function showCalendarMetrics() {
    const days = await readCalendarMetrics();
    if (!days.length) return;
    const sum = field => days.reduce((total, row) => total + row[field], 0);
    // Earlier builds split cached displays by whether they also requested events.
    const cached = sum('hit') + sum('refresh') + sum('retry');
    const renewed = sum('renewed');
    const loading = sum('cold') + renewed;
    const opens = cached + loading;
    const section = document.createElement('section');
    section.className = 'calendar-settings-preferences';
    const title = document.createElement('h2');
    title.className = 'options-section-title';
    title.textContent = 'Calendar diagnostics';
    const summary = document.createElement('p');
    summary.id = 'calendarOpenSummary';
    summary.textContent = opens
        ? `Last 7 days (UTC) · Opens ${opens} · Cached first ${cached} (${Math.round(100 * cached / opens)}%) · Loading first ${loading}. ` +
          `Loading after access renewal ${renewed}.`
        : 'No measured opens in the last 7 days (UTC).';
    section.append(title, summary);
    document.querySelector('main').append(section);
    showOpenTraces(section, await readCalendarOpenTraces());
}

if (typeof __PRISMARC_DEVELOPER_DIAGNOSTICS__ !== 'undefined' && __PRISMARC_DEVELOPER_DIAGNOSTICS__) {
    showCalendarMetrics().catch(() => {});
}
