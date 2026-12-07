import { BUNDLED_CALENDAR_CLIENT_ID, CALENDAR_ACCOUNT_ENDPOINT, CALENDAR_ACCOUNT_KEY, CALENDAR_AUTH_SCOPES, CALENDAR_CLIENT_KEY, CALENDAR_READ_SCOPE, CALENDAR_REVOKE_ENDPOINT, CALENDAR_SESSION_KEY, isCalendarClientId } from './calendar-config.js';

import { readCalendarJson } from './calendar-events.js';

const CALLBACK_PATH = 'google-calendar';
const PERMISSION = { permissions: ['identity'] };
const STATE_LOCK = 'googleCalendarState';
const GENERATION_KEY = 'googleCalendarGeneration';

export function calendarRedirectUrl(extensionId) {
    return `https://${extensionId}.chromiumapp.org/${CALLBACK_PATH}`;
}

export function createCalendarAuthUrl(clientId, redirectUrl, state, subject) {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUrl,
        response_type: 'token',
        scope: CALENDAR_AUTH_SCOPES,
        state,
        ...(subject ? { prompt: 'none', login_hint: subject } : { prompt: 'select_account' })
    });
    return url.href;
}

export function parseCalendarAuthResponse(responseUrl, expectedUrl, expectedState, now = Date.now()) {
    const response = new URL(responseUrl);
    const actual = new URL(response);
    actual.hash = '';
    if (actual.href !== expectedUrl) throw new Error('Invalid Calendar sign-in redirect.');

    const params = new URLSearchParams(response.hash.slice(1));
    const scopes = params.get('scope')?.split(/\s+/) ?? [];
    const token = params.get('access_token');
    const expiry = params.get('expires_in');
    const expiresIn = Number(expiry);
    if (params.getAll('state').length !== 1 || params.get('state') !== expectedState || params.has('error') ||
        params.getAll('access_token').length !== 1 || !token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
        token.length > 4096 || params.get('token_type')?.toLowerCase() !== 'bearer' ||
        scopes.length !== 2 || !scopes.includes('openid') || !scopes.includes(CALENDAR_READ_SCOPE) || !/^\d{1,6}$/.test(expiry) || expiresIn < 1) {
        throw new Error('Invalid Calendar sign-in response.');
    }

    return { token, expiresAt: now + Math.min(expiresIn, 3600) * 1000 };
}

export async function getCalendarClient() {
    if (BUNDLED_CALENDAR_CLIENT_ID) return BUNDLED_CALENDAR_CLIENT_ID;
    const { [CALENDAR_CLIENT_KEY]: clientId } = await chrome.storage.local.get(CALENDAR_CLIENT_KEY);
    return isCalendarClientId(clientId) ? clientId : null;
}

function validSubject(subject) {
    return typeof subject === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(subject);
}

async function rememberedAccount(clientId) {
    const { [CALENDAR_ACCOUNT_KEY]: account } = await chrome.storage.local.get(CALENDAR_ACCOUNT_KEY);
    return account?.clientId === clientId && typeof account.id === 'string' && validSubject(account.subject) ? account : null;
}

export async function getCalendarSession(clientId) {
    const [{ [CALENDAR_SESSION_KEY]: stored }, account] = await Promise.all([
        chrome.storage.session.get(CALENDAR_SESSION_KEY), rememberedAccount(clientId)
    ]);
    const session = stored?.clientId === clientId && typeof stored.id === 'string' && Number.isFinite(stored.expiresAt) &&
        (!stored.accountId || stored.accountId === account?.id) ? stored : null;
    if (!session && !account) return null;
    if ((session?.token || account) && !await chrome.permissions.contains(PERMISSION)) {
        const expired = await handleCalendarPermissionRemoval();
        return expired?.clientId === clientId ? expired : null;
    }
    return session || { clientId, id: account.id, accountId: account.id, expiresAt: 0 };
}

async function authorize(clientId, account, signal) {
    const redirectUrl = chrome.identity.getRedirectURL(CALLBACK_PATH);
    if (redirectUrl !== calendarRedirectUrl(chrome.runtime.id)) throw new Error('Unexpected Calendar sign-in redirect.');
    const state = crypto.randomUUID();
    signal?.throwIfAborted();
    const responseUrl = await chrome.identity.launchWebAuthFlow({
        url: createCalendarAuthUrl(clientId, redirectUrl, state, account?.subject),
        interactive: !account,
        ...(account && { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 10000 })
    });
    const session = parseCalendarAuthResponse(responseUrl, redirectUrl, state);
    // A hint is not proof of identity. Verify the subject of this exact bearer
    // token with Google before committing it or allowing any Calendar request.
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch(CALENDAR_ACCOUNT_ENDPOINT, {
        headers: { Authorization: `Bearer ${session.token}` }, credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) throw new Error('Could not confirm Calendar account.');
    const { sub } = await readCalendarJson(response, 8192);
    if (!validSubject(sub) || (account && account.subject !== sub)) throw new Error('Calendar account did not match.');
    return { session: { clientId, id: state, ...session, accountId: account?.id || state }, subject: sub };
}

// Only called from an open/refresh action. Settings, startup and storage
// observers only inspect state. Share a single authorization across sidebars.
export function restoreCalendar(clientId, accountId, signal, rejectedId) {
    return navigator.locks.request(CALENDAR_SESSION_KEY, { signal }, async () => {
        const account = await rememberedAccount(clientId);
        if (!account || account.id !== accountId || !await chrome.permissions.contains(PERMISSION)) return;
        const current = await getCalendarSession(clientId);
        if (current?.token && current.expiresAt > Date.now() && current.id !== rejectedId) return;
        const { session } = await authorize(clientId, account, signal);
        await navigator.locks.request(STATE_LOCK, async () => {
            signal.throwIfAborted();
            if ((await rememberedAccount(clientId))?.id !== account.id || await getCalendarClient() !== clientId ||
                !await chrome.permissions.contains(PERMISSION)) return;
            await chrome.storage.session.set({ [CALENDAR_SESSION_KEY]: session });
        });
    });
}

export async function connectCalendar(clientId) {
    if (!isCalendarClientId(clientId)) throw new Error('Calendar setup is required.');
    const [attempt, granted] = await Promise.all([
        chrome.storage.session.get(GENERATION_KEY),
        chrome.permissions.request(PERMISSION)
    ]);
    if (!granted) throw new Error('Calendar sign-in permission is required.');
    // Recheck configuration after Google's asynchronous dialog so a settings
    // change or disconnect in another sidebar cannot revive an old attempt.
    return navigator.locks.request(CALENDAR_SESSION_KEY, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Calendar sign-in is already open.');
        const generation = await chrome.storage.session.get(GENERATION_KEY);
        if (generation[GENERATION_KEY] !== attempt[GENERATION_KEY]) throw new Error('Calendar sign-in was disconnected.');
        const { session, subject } = await authorize(clientId);
        await navigator.locks.request(STATE_LOCK, async () => {
            const current = await chrome.storage.session.get(GENERATION_KEY);
            if (current[GENERATION_KEY] !== attempt[GENERATION_KEY] ||
                await getCalendarClient() !== clientId || !await chrome.permissions.contains(PERMISSION)) {
                throw new Error('Calendar sign-in was disconnected.');
            }
            await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: { clientId, id: session.accountId, subject } });
            await chrome.storage.session.set({ [CALENDAR_SESSION_KEY]: session });
        });
        return session.id;
    });
}

async function clearCalendarSession() {
    await chrome.storage.session.set({ [GENERATION_KEY]: crypto.randomUUID() });
    await chrome.storage.local.remove(CALENDAR_ACCOUNT_KEY);
    await chrome.storage.session.remove(CALENDAR_SESSION_KEY);
}

export function expireCalendarSession(id, needsReconnect = false) {
    return navigator.locks.request(STATE_LOCK, async () => {
        const { [CALENDAR_SESSION_KEY]: session } = await chrome.storage.session.get(CALENDAR_SESSION_KEY);
        if (session?.id === id && session?.token) {
            const { clientId, accountId } = session;
            await chrome.storage.session.set({ [CALENDAR_SESSION_KEY]: { id, clientId, ...(accountId && { accountId }), ...(needsReconnect && { needsReconnect }), expiresAt: 0 } });
        }
    });
}

export function handleCalendarPermissionRemoval() {
    return navigator.locks.request(STATE_LOCK, async () => {
        if (await chrome.permissions.contains(PERMISSION)) return null;
        const { [CALENDAR_SESSION_KEY]: session } = await chrome.storage.session.get(CALENDAR_SESSION_KEY);
        const changes = { [GENERATION_KEY]: crypto.randomUUID() };
        const expired = session && { id: session.id, clientId: session.clientId, expiresAt: 0 };
        await chrome.storage.local.remove(CALENDAR_ACCOUNT_KEY);
        if (session?.token || session?.accountId) changes[CALENDAR_SESSION_KEY] = expired;
        await chrome.storage.session.set(changes);
        return expired;
    });
}

export function disconnectCalendar() {
    return navigator.locks.request(STATE_LOCK, async () => {
        const { [CALENDAR_SESSION_KEY]: session } = await chrome.storage.session.get(CALENDAR_SESSION_KEY);
        await clearCalendarSession();
        try {
            if (!session?.token) return false;
            const response = await fetch(CALENDAR_REVOKE_ENDPOINT, {
                method: 'POST',
                body: new URLSearchParams({ token: session.token }),
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(5000)
            });
            return response.ok;
        } catch {
            return false;
        } finally {
            await chrome.permissions.remove(PERMISSION);
        }
    });
}

export function saveCalendarClient(clientId) {
    return navigator.locks.request(STATE_LOCK, async () => {
        await chrome.permissions.remove(PERMISSION);
        await clearCalendarSession();
        if (clientId) await chrome.storage.local.set({ [CALENDAR_CLIENT_KEY]: clientId });
        else await chrome.storage.local.remove(CALENDAR_CLIENT_KEY);
    });
}
