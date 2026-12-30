import { BUNDLED_CALENDAR_CLIENT_ID, CALENDAR_ACCOUNT_ENDPOINT, CALENDAR_ACCOUNT_KEY, CALENDAR_AUTH_SCOPES,
    CALENDAR_CLIENT_KEY, CALENDAR_HIDE_TITLES_KEY, CALENDAR_MISSING_ROOM_DOMAIN_SHA256, CALENDAR_PREVIEW_CACHE_KEY,
    CALENDAR_READ_SCOPE, CALENDAR_REVOKE_ENDPOINT, CALENDAR_SESSION_KEY, CALENDAR_SHOW_DECLINED_KEY,
    CALENDAR_STATE_LOCK, ROOM_ENDPOINT, ROOM_RESOURCE_HASH, calendarEventPreferences, calendarRoomFinderEmail, isCalendarClientId, newCalendarCacheRevision } from './calendar-config.js';

import { inviteRoomFinder, readCalendarJson, respondToCalendarEvent } from './calendar-events.js';

const OWNED_EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';
const CALLBACK_PATH = 'google-calendar';
const PERMISSION = { permissions: ['identity'] };
const GENERATION_KEY = 'googleCalendarGeneration';
const GOOGLE_EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';

class CalendarAuthorizationDenied extends Error {}
class CalendarConsentError extends CalendarAuthorizationDenied {}
export class CalendarRenewalUnavailable extends Error {}

function transportFailure(error) {
    if (error instanceof TypeError || error?.name === 'TimeoutError') throw new CalendarRenewalUnavailable();
    throw error;
}

export function calendarRedirectUrl(extensionId) {
    return `https://${extensionId}.chromiumapp.org/${CALLBACK_PATH}`;
}

export function createCalendarAuthUrl(clientId, redirectUrl, state, subject, { requestEmail = false, interactive = !subject, edit = false, nonce } = {}) {
    if (edit && !validSubject(subject)) throw new Error('Missing Calendar account.');
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUrl,
        response_type: nonce ? 'id_token token' : 'token',
        ...(nonce && { nonce }),
        scope: edit ? `openid ${OWNED_EVENTS_SCOPE}` : requestEmail ? `${CALENDAR_AUTH_SCOPES} email` : CALENDAR_AUTH_SCOPES,
        state,
        ...(edit ? { login_hint: subject } : subject ? { prompt: interactive ? 'consent' : 'none', login_hint: subject } : { prompt: 'select_account' })
    });
    return url.href;
}

export function parseCalendarAuthResponse(responseUrl, expectedUrl, expectedState, now = Date.now(), requestedEmail = false, edit = false) {
    const response = new URL(responseUrl);
    const actual = new URL(response);
    actual.hash = '';
    if (actual.href !== expectedUrl) throw new Error('Invalid Calendar sign-in redirect.');

    const params = new URLSearchParams(response.hash.slice(1));
    if (params.getAll('state').length !== 1 || params.get('state') !== expectedState) {
        throw new Error('Invalid Calendar sign-in response.');
    }
    if (params.getAll('error').length === 1 && ['server_error', 'temporarily_unavailable'].includes(params.get('error'))) {
        throw new CalendarRenewalUnavailable();
    }
    if (requestedEmail && ['access_denied', 'consent_required', 'interaction_required', 'invalid_scope'].includes(params.get('error'))) {
        throw new CalendarConsentError('Invalid Calendar sign-in response.');
    }
    if (params.has('error')) throw new CalendarAuthorizationDenied('Invalid Calendar sign-in response.');
    // Do not combine grants. Extra authority, including edit access on a read, fails closed.
    if (params.getAll('scope').length !== 1) throw new Error('Invalid Calendar sign-in response.');
    const scopes = params.get('scope')?.trim().split(/\s+/) ?? [];
    // Google can return both names for the same optional email grant.
    const grantedEmailAliases = requestedEmail ? ['email', GOOGLE_EMAIL_SCOPE].filter(alias => scopes.includes(alias)) : [];
    const token = params.get('access_token');
    const expiry = params.get('expires_in');
    const expiresIn = Number(expiry);
    if (params.getAll('access_token').length !== 1 || !token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
        token.length > 4096 || params.get('token_type')?.toLowerCase() !== 'bearer' ||
        scopes.length !== 2 + grantedEmailAliases.length || !scopes.includes('openid') || !scopes.includes(edit ? OWNED_EVENTS_SCOPE : CALENDAR_READ_SCOPE) ||
        !/^\d{1,6}$/.test(expiry) || expiresIn < 1) {
        throw new Error('Invalid Calendar sign-in response.');
    }

    return { token, expiresAt: now + Math.min(expiresIn, 3600) * 1000, ...(grantedEmailAliases.length > 0 && { emailGranted: true }) };
}

export async function getCalendarClient() {
    if (BUNDLED_CALENDAR_CLIENT_ID) return BUNDLED_CALENDAR_CLIENT_ID;
    const { [CALENDAR_CLIENT_KEY]: clientId } = await chrome.storage.local.get(CALENDAR_CLIENT_KEY);
    return calendarClientId(clientId);
}

function calendarClientId(saved) {
    return BUNDLED_CALENDAR_CLIENT_ID || (isCalendarClientId(saved) ? saved : null);
}

function validSubject(subject) {
    return typeof subject === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(subject);
}

export async function calendarEmailMatchesDomain(identity, expectedHash) {
    const { email, email_verified: verified } = identity ?? {};
    if (verified !== true || !expectedHash || typeof email !== 'string' || email.length > 254) return false;
    const domain = /^[^@\s]+@([a-z0-9.-]+)$/i.exec(email)?.[1];
    if (!domain) return false;
    if (ROOM_ENDPOINT && (typeof identity.hd !== 'string' || identity.hd.toLowerCase() !== domain.toLowerCase())) return false;
    return await digest(domain.toLowerCase()) === expectedHash;
}

async function digest(value) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Bind an authenticated service response to this build's one approved recipient.
// Recheck on session reads too. Never take a destination from event data.
async function pinnedResource(value) {
    if (typeof value !== 'string' || !/^[a-z0-9._+-]{1,200}@resource\.calendar\.google\.com$/.test(value)) return '';
    return await digest(value) === ROOM_RESOURCE_HASH ? value : '';
}

async function fetchRoomResource(responseUrl, nonce, subject, accessToken, signal) {
    const params = new URLSearchParams(new URL(responseUrl).hash.slice(1));
    const proof = params.get('id_token');
    if (params.getAll('id_token').length !== 1 || proof === accessToken || proof.length > 8192 ||
        !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(proof)) return '';
    try {
        const timeout = AbortSignal.timeout(4000);
        const response = await fetch(ROOM_ENDPOINT, {
            method: 'POST', headers: { Authorization: `Bearer ${proof}` }, credentials: 'omit', redirect: 'error',
            referrerPolicy: 'no-referrer', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
        });
        if (!response.ok) return '';
        const result = await readCalendarJson(response, 1024);
        if (result?.subject === subject && result.nonce === nonce) return await pinnedResource(result.resource);
    } catch {
        signal?.throwIfAborted();
        // A room service outage must not block the general Calendar preview.
    }
    return '';
}

async function rememberedAccount(clientId) {
    const { [CALENDAR_ACCOUNT_KEY]: account } = await chrome.storage.local.get(CALENDAR_ACCOUNT_KEY);
    return matchingAccount(clientId, account);
}

function matchingAccount(clientId, account) {
    return account?.clientId === clientId && typeof account.id === 'string' && validSubject(account.subject) ? account : null;
}

export async function getCalendarSession(clientId) {
    const [{ [CALENDAR_SESSION_KEY]: stored }, account] = await Promise.all([
        chrome.storage.session.get(CALENDAR_SESSION_KEY), rememberedAccount(clientId)
    ]);
    return verifyCalendarSession(clientId, stored, account, true);
}

export async function readCalendarPreviewScope() {
    const [local, memory] = await Promise.all([
        chrome.storage.local.get([CALENDAR_CLIENT_KEY, CALENDAR_ACCOUNT_KEY, CALENDAR_HIDE_TITLES_KEY, CALENDAR_SHOW_DECLINED_KEY]),
        chrome.storage.session.get([CALENDAR_SESSION_KEY, CALENDAR_PREVIEW_CACHE_KEY])
    ]);
    const clientId = calendarClientId(local[CALENDAR_CLIENT_KEY]);
    const session = clientId ? await verifyCalendarSession(clientId, memory[CALENDAR_SESSION_KEY],
        matchingAccount(clientId, local[CALENDAR_ACCOUNT_KEY]), false) : null;
    return {
        clientId, session, cache: memory[CALENDAR_PREVIEW_CACHE_KEY],
        preferences: { ...calendarEventPreferences(local), missingRoomEligible: session?.missingRoomEligible === true,
            ...(ROOM_ENDPOINT && { roomResource: session?.roomResource || '' }) }
    };
}

async function verifyCalendarSession(clientId, stored, account, waitForPermissionCleanup) {
    const session = stored?.clientId === clientId && typeof stored.id === 'string' && Number.isFinite(stored.expiresAt) &&
        (!stored.accountId || stored.accountId === account?.id) ? stored : null;
    if (!session && !account) return null;
    if ((session?.token || account) && !await chrome.permissions.contains(PERMISSION)) {
        const cleanup = handleCalendarPermissionRemoval();
        // Preview reads already hold the state lock, so their cleanup runs
        // after the read releases it.
        const expired = waitForPermissionCleanup ? await cleanup : session && { id: session.id, clientId, expiresAt: 0 };
        if (!waitForPermissionCleanup) cleanup.catch(() => {});
        return expired?.clientId === clientId ? expired : null;
    }
    if (ROOM_ENDPOINT && session) {
        const resource = session.missingRoomEligible === true && session.accountId && account?.emailGranted === true
            ? await pinnedResource(session.roomResource) : '';
        session.roomResource = resource;
        session.missingRoomEligible = Boolean(resource);
    }
    return {
        ...(session || { clientId, id: account.id, accountId: account.id, expiresAt: 0 }),
        ...(session?.missingRoomEligible === true && { missingRoomEligible: Boolean(CALENDAR_MISSING_ROOM_DOMAIN_SHA256) }),
        ...(CALENDAR_MISSING_ROOM_DOMAIN_SHA256 && account?.emailGranted === true && { roomWarningsEmailGranted: true })
    };
}

function saveCalendarSession(session) {
    return chrome.storage.session.set({
        [CALENDAR_SESSION_KEY]: session, [CALENDAR_PREVIEW_CACHE_KEY]: newCalendarCacheRevision()
    });
}

// The connection ID is random for every explicit sign-in. A silent renewal
// rotates the access session, but can leave the existing Today projection alone.
export function sameCalendarConnection(previous, next) {
    return Boolean(previous?.accountId && next?.token && !previous.needsReconnect && !next.needsReconnect &&
        previous.accountId === next.accountId && previous.clientId === next.clientId &&
        (previous.missingRoomEligible === true) === (next.missingRoomEligible === true) &&
        (previous.roomResource ?? '') === (next.roomResource ?? ''));
}

async function authorize(clientId, account, signal, {
    interactive = !account, edit = false,
    requestEmail = Boolean(CALENDAR_MISSING_ROOM_DOMAIN_SHA256 && (!account || account.emailGranted === true))
} = {}) {
    const redirectUrl = chrome.identity.getRedirectURL(CALLBACK_PATH);
    if (redirectUrl !== calendarRedirectUrl(chrome.runtime.id)) throw new Error('Unexpected Calendar sign-in redirect.');
    const state = crypto.randomUUID();
    const nonce = ROOM_ENDPOINT && requestEmail && !edit ? crypto.randomUUID() : undefined;
    signal?.throwIfAborted();
    const responseUrl = await chrome.identity.launchWebAuthFlow({
        url: createCalendarAuthUrl(clientId, redirectUrl, state, account?.subject, { requestEmail, interactive, edit, nonce }),
        interactive,
        ...(!interactive && { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 10000 })
    }).catch(error => {
        if (navigator.onLine === false) throw new CalendarRenewalUnavailable();
        transportFailure(error);
    });
    const { emailGranted, ...session } = parseCalendarAuthResponse(responseUrl, redirectUrl, state, Date.now(), requestEmail, edit);
    // A hint is not proof of identity. Verify the subject of this exact bearer
    // token with Google before committing it or allowing any Calendar request.
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch(CALENDAR_ACCOUNT_ENDPOINT, {
        headers: { Authorization: `Bearer ${session.token}` }, credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    }).catch(transportFailure);
    if (response.status === 408 || response.status === 429 || response.status >= 500) throw new CalendarRenewalUnavailable();
    if (!response.ok) throw new CalendarAuthorizationDenied('Could not confirm Calendar account.');
    const identity = await readCalendarJson(response, 8192).catch(transportFailure);
    const sub = identity?.sub;
    if (!validSubject(sub) || (account && account.subject !== sub)) throw new CalendarAuthorizationDenied('Calendar account did not match.');
    const eligible = emailGranted && await calendarEmailMatchesDomain(identity, CALENDAR_MISSING_ROOM_DOMAIN_SHA256);
    const resource = eligible && nonce && await fetchRoomResource(responseUrl, nonce, sub, session.token, signal);
    signal?.throwIfAborted();
    const missingRoomEligible = eligible && (!ROOM_ENDPOINT || Boolean(resource));
    return {
        session: { clientId, id: state, ...session, accountId: account?.id || state,
            ...(missingRoomEligible && { missingRoomEligible }),
            ...(resource && { roomResource: resource }),
            ...(eligible && ROOM_ENDPOINT && !resource && { roomUnavailable: true }) },
        subject: sub,
        emailGranted
    };
}

// Caller holds the state lock. Never carry a click across account or session changes.
async function editAccount({ sessionId, room, rsvp }, afterConsent = false) {
    const { clientId, session, preferences } = await readCalendarPreviewScope();
    if (!session?.accountId || session.id !== sessionId || session.needsReconnect || preferences.hideTitles ||
        (rsvp === 'declined' && !preferences.showDeclined) ||
        (room && (!(preferences.roomResource || calendarRoomFinderEmail()) || !preferences.missingRoomEligible)) ||
        ((!afterConsent || room) && (!session.token || session.expiresAt <= Date.now()))) throw new Error('Refresh Calendar.');
    const account = await rememberedAccount(clientId);
    if (account?.id !== session.accountId) throw new Error('Refresh Calendar.');
    return room ? { ...account, roomResource: preferences.roomResource || calendarRoomFinderEmail() } : account;
}

export function respondToCalendarInvitation(event, sessionId, responseStatus) {
    return editCalendarEvent(event, sessionId, (token, occurrence, withWrite) =>
        respondToCalendarEvent(token, occurrence, responseStatus, withWrite));
}

export function addCalendarRoomFinder(event, sessionId) {
    return editCalendarEvent(event, sessionId, inviteRoomFinder);
}

function editCalendarEvent(event, sessionId, edit) {
    const target = { sessionId, room: edit === inviteRoomFinder, rsvp: event.rsvp };
    return navigator.locks.request(CALENDAR_SESSION_KEY, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Calendar is busy.');
        const account = await navigator.locks.request(CALENDAR_STATE_LOCK, () => editAccount(target));
        // Keep the elevated token local to this one action. Let Google decide if consent is needed.
        const { session } = await authorize(account.clientId, account, undefined, {
            interactive: true, requestEmail: false, edit: true
        });
        const checkAccount = async () => {
            const current = await editAccount(target, true);
            if (current.id !== account.id || current.clientId !== account.clientId || current.subject !== account.subject ||
                current.roomResource !== account.roomResource ||
                session.expiresAt <= Date.now()) throw new Error('Refresh Calendar.');
        };
        await navigator.locks.request(CALENDAR_STATE_LOCK, checkAccount);
        await edit(session.token, event, write => navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
            await checkAccount();
            // Invalidate even on an ambiguous network failure. The lock keeps old loads
            // from publishing while the conditional write is in flight.
            await chrome.storage.session.set({ [CALENDAR_PREVIEW_CACHE_KEY]: newCalendarCacheRevision() });
            await write();
        }), account.roomResource);
    });
}

// Only called from an open/refresh action. Settings, startup and storage
// observers only inspect state. Share a single authorization across sidebars.
export function restoreCalendar(clientId, accountId, signal, { rejectedId, reconnectId } = {}) {
    return navigator.locks.request(CALENDAR_SESSION_KEY, { signal }, async () => {
        const account = await rememberedAccount(clientId);
        if (!account || account.id !== accountId || !await chrome.permissions.contains(PERMISSION)) return;
        const current = await getCalendarSession(clientId);
        // Share the previous lock holder's result, including a denial. Only a
        // new open that already saw the reconnect message may retry it.
        if (current?.needsReconnect && current.id !== reconnectId) return;
        if (current?.token && current.expiresAt > Date.now() && current.id !== rejectedId) return current.id;
        const { session, emailGranted } = await authorize(clientId, account, signal).catch(error => {
            if (!(error instanceof CalendarConsentError)) throw error;
            // Revoking optional email access should leave the original read grant usable.
            // Only a verified read grant can supersede the original denial.
            return authorize(clientId, account, signal, { requestEmail: false }).catch(() => { throw error; });
        }).catch(async error => {
            // Chrome can deliver a denial after the initiating sidebar closed.
            // Retire that grant before releasing the lock to another sidebar.
            if (error instanceof CalendarAuthorizationDenied ||
                (!signal.aborted && (rejectedId || !(error instanceof CalendarRenewalUnavailable)))) {
                await expireCalendarSession(current?.id ?? accountId, accountId);
            }
            throw error;
        });
        return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
            signal.throwIfAborted();
            const saved = await rememberedAccount(clientId);
            if (saved?.id !== account.id || saved.subject !== account.subject || await getCalendarClient() !== clientId ||
                !await chrome.permissions.contains(PERMISSION)) return;
            // Read the live grant under the state lock, without ever writing
            // back a snapshot captured before consent or a settings change.
            const { [CALENDAR_SESSION_KEY]: live } = await chrome.storage.session.get(CALENDAR_SESSION_KEY);
            if (current?.token && live?.id !== current.id) return;
            if (CALENDAR_MISSING_ROOM_DOMAIN_SHA256 && saved.emailGranted === true && !emailGranted) {
                await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: { ...saved, emailGranted: false } });
            }
            if (!rejectedId && sameCalendarConnection(live ?? current, session)) {
                await chrome.storage.session.set({ [CALENDAR_SESSION_KEY]: session });
            } else await saveCalendarSession(session);
            return session.id;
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
        const { session, subject, emailGranted } = await authorize(clientId);
        await navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
            const current = await chrome.storage.session.get(GENERATION_KEY);
            if (current[GENERATION_KEY] !== attempt[GENERATION_KEY] ||
                await getCalendarClient() !== clientId || !await chrome.permissions.contains(PERMISSION)) {
                throw new Error('Calendar sign-in was disconnected.');
            }
            await chrome.storage.local.set({
                [CALENDAR_ACCOUNT_KEY]: { clientId, id: session.accountId, subject, ...(emailGranted && { emailGranted }) }
            });
            await saveCalendarSession(session);
        });
        return session.id;
    });
}

export async function verifyCalendarRoomWarnings(clientId, accountId) {
    if (!CALENDAR_MISSING_ROOM_DOMAIN_SHA256) return false;
    return navigator.locks.request(CALENDAR_SESSION_KEY, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Calendar sign-in is already open.');
        const account = await rememberedAccount(clientId);
        if (!account || account.id !== accountId || !await chrome.permissions.contains(PERMISSION)) return false;
        const { session, emailGranted } = await authorize(clientId, account, undefined, { interactive: true, requestEmail: true });
        if (!emailGranted) return false;
        return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
            if ((await rememberedAccount(clientId))?.id !== account.id || await getCalendarClient() !== clientId ||
                !await chrome.permissions.contains(PERMISSION)) return false;
            await chrome.storage.local.set({ [CALENDAR_ACCOUNT_KEY]: { ...account, emailGranted } });
            await saveCalendarSession(session);
            return true;
        });
    });
}

async function clearCalendarSession() {
    await chrome.storage.session.set({
        [GENERATION_KEY]: crypto.randomUUID(), [CALENDAR_PREVIEW_CACHE_KEY]: newCalendarCacheRevision()
    });
    await chrome.storage.local.remove(CALENDAR_ACCOUNT_KEY);
    await chrome.storage.session.remove(CALENDAR_SESSION_KEY);
}

export function expireCalendarSession(id, expectedAccountId) {
    return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
        let { [CALENDAR_SESSION_KEY]: session } = await chrome.storage.session.get(CALENDAR_SESSION_KEY);
        if (expectedAccountId) {
            // A failed silent restoration may have started without a stored token.
            const clientId = await getCalendarClient();
            if (!clientId || (await rememberedAccount(clientId))?.id !== expectedAccountId ||
                !await chrome.permissions.contains(PERMISSION)) return;
            session ??= { id: expectedAccountId, clientId, accountId: expectedAccountId };
            if (session.clientId !== clientId || session.accountId !== expectedAccountId) return;
        }
        if (session?.id === id && (session.token || expectedAccountId)) {
            const { clientId, accountId } = session;
            // Keep the retired token's ID so an in-flight renewal can replace
            // it. Only a repeated denial needs a new ID to retire queued retries.
            const retiredId = session.needsReconnect ? crypto.randomUUID() : id;
            await saveCalendarSession({ id: retiredId, clientId, ...(accountId && { accountId }), needsReconnect: true, expiresAt: 0 });
        }
    });
}

export function handleCalendarPermissionRemoval() {
    return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
        if (await chrome.permissions.contains(PERMISSION)) return null;
        const { [CALENDAR_SESSION_KEY]: session } = await chrome.storage.session.get(CALENDAR_SESSION_KEY);
        const changes = { [GENERATION_KEY]: crypto.randomUUID(), [CALENDAR_PREVIEW_CACHE_KEY]: newCalendarCacheRevision() };
        const expired = session && { id: session.id, clientId: session.clientId, expiresAt: 0 };
        await chrome.storage.local.remove(CALENDAR_ACCOUNT_KEY);
        if (session?.token || session?.accountId) changes[CALENDAR_SESSION_KEY] = expired;
        await chrome.storage.session.set(changes);
        return expired;
    });
}

export function disconnectCalendar() {
    return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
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
    return navigator.locks.request(CALENDAR_STATE_LOCK, async () => {
        await chrome.permissions.remove(PERMISSION);
        await clearCalendarSession();
        if (clientId) await chrome.storage.local.set({ [CALENDAR_CLIENT_KEY]: clientId });
        else await chrome.storage.local.remove(CALENDAR_CLIENT_KEY);
    });
}
