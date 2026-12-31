import { searchMatcher } from './quick-switcher-match.js';

// Query Chrome's own stores on demand. Nothing here is indexed or persisted.
const DAY = 24 * 60 * 60 * 1000;
const HISTORY_LIMIT = 100;
const RESULT_LIMIT = 30;
const sourceOrder = { tab: 0, bookmark: 1, history: 2 };
const safeChromePages = new Set(['newtab', 'new-tab-page', 'settings', 'history', 'bookmarks', 'downloads', 'extensions']);

export function searchableUrl(value) {
    try {
        const url = new URL(value);
        if (url.protocol === 'chrome:') {
            // Non-special schemes preserve host casing. Inspect the raw authority
            // too, so an empty credential or port delimiter cannot be normalized away.
            if (!/^chrome:\/\/[a-z0-9-]+(?:[/?#]|$)/i.test(value) ||
                /[\s\p{Cc}\p{Cf}\\]|%(?![\da-f]{2})/iu.test(value)) return null;
            const host = url.hostname.toLowerCase();
            if (!safeChromePages.has(host)) return null;
            url.hostname = host;
            if (!url.pathname) url.pathname = '/';
            return url.href;
        }
        if (['http:', 'https:', 'file:', 'ftp:'].includes(url.protocol) ||
            (url.protocol === 'about:' && url.pathname === 'blank')) return url.href;
    } catch { /* A missing or malformed URL is not a result. */ }
    return null;
}

export function urlIdentity(value) {
    const href = searchableUrl(value);
    if (!href) return null;
    const url = new URL(href);
    url.hash = '';
    return url.href;
}

const callbackResponseKeys = ['code', 'state', 'error', 'access_token', 'id_token'];
const oktaHosts = ['okta.com', 'oktapreview.com', 'okta-emea.com'];
const signInHost = /^(?:auth|oauth2?|sso|login|signin|sign-in|idp)\.[^.]+\./;
const signInRoute = /^\/(?:log-?in|log-?out|sign[-_]?in|sign[-_]?out)(?:\.(?:html?|php|aspx?))?$/;
const accountSignInRoute = /^\/(?:login\/login\.htm|(?:users|accounts?)\/(?:login|sign[-_]?in)|sessions?\/new)$/;
const authProtocolRoute = /^\/(?:(?:api\/)?auth|oauth2?|oidc|saml2?|sso|connect)(?:\/(?:default|v\d[\d.]*))*\/([^/]+)(?:\/[^/]+)?$/;
const authEndpoints = new Set(['authorize', 'authorization', 'consent', 'callback', 'redirect', 'token', 'acs']);
const providerAuthRoute = /^\/(?:login\/oauth\/(?:authorize|access_token)|(?:auth\/)?realms\/[^/]+\/protocol\/openid-connect\/(?:auth|token|logout))$/;
const callbackRoute = /^\/(?:callback|(?:auth|oauth2?|oidc|login)[-_/]callback)$/;

function isOktaHost(host) {
    return oktaHosts.some(domain => host === domain || host.endsWith(`.${domain}`));
}

function isAuthRequest(params) {
    return params.has('response_type') && (params.has('client_id') || params.has('redirect_uri'));
}

function isAuthResponse(params) {
    return params.has('state') && (params.has('code') || params.has('error'));
}

function suggestionUrl(value) {
    const href = searchableUrl(value);
    if (!href) return null;
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return href;
    const host = url.hostname.replace(/\.$/, '');
    const path = url.pathname.toLowerCase().replace(/\/$/, '');
    const endpoint = authProtocolRoute.exec(path)?.[1];
    if (signInHost.test(host) || host === 'accounts.google.com' || path === '/auth' || path === '/sso' ||
        signInRoute.test(path) || accountSignInRoute.test(path) || providerAuthRoute.test(path) ||
        (endpoint && (authEndpoints.has(endpoint) || signInRoute.test(`/${endpoint}`)))) return null;

    const fragment = new URLSearchParams(url.hash.slice(1));
    const query = url.searchParams;
    const hasField = key => query.has(key) || fragment.has(key);
    if (['access_token', 'id_token', 'SAMLRequest', 'SAMLResponse'].some(hasField) ||
        isAuthRequest(query) || isAuthRequest(fragment) ||
        isAuthResponse(fragment) || (callbackRoute.test(path) && isAuthResponse(query)) ||
        (path === '/enduser/callback' && isOktaHost(host) && callbackResponseKeys.some(hasField))) return null;
    return href;
}

function oktaDestination(href) {
    const url = new URL(href);
    if (!['http:', 'https:'].includes(url.protocol) || !isOktaHost(url.hostname)) return null;
    if (url.pathname === '/app/UserHome') {
        // Remove only issuer decoration, without reserializing unknown query fields.
        if (url.searchParams.has('iss')) {
            url.search = url.search.slice(1).split('&').filter(field => !new URLSearchParams(field).has('iss')).join('&');
        }
        const displayUrl = url.href;
        const detail = `Dashboard${url.search ? ` ${url.search}` : ''}`;
        url.hash = '';
        return { identity: url.href, title: 'Okta dashboard', detail, displayUrl };
    }
    return null;
}

export function historyDestinationIdentity(href) {
    return oktaDestination(href)?.identity || urlIdentity(href);
}

export async function resolveSearchWindow(windowId, chromeApi = globalThis.chrome, exact = false) {
    if (Number.isInteger(windowId) && windowId >= 0) {
        try {
            const window = await chromeApi.windows.get(windowId);
            if (window.type === 'normal') return window;
        } catch { /* The originating window may have been closed. */ }
    }
    if (exact) throw new Error('The originating browser window is unavailable');
    const window = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] });
    if (window.type !== 'normal') throw new Error('No browser window is available');
    return window;
}

function compareMatch(a, b) {
    return a.fuzzy - b.fuzzy || b.hostname - a.hostname || b.match - a.match;
}

function rankHistoryForSiteQuery(matches, scores) {
    const historyByHost = new Map();
    for (const [index, item] of matches.entries()) {
        if (item.source !== 'history' || !scores.get(item).siteQuery) continue;
        const url = new URL(item.displayUrl || item.url);
        let group = historyByHost.get(url.host);
        if (!group) {
            group = { slots: [], entries: [] };
            historyByHost.set(url.host, group);
        }
        group.slots.push(index);
        group.entries.push({
            item,
            depth: url.pathname.split('/').filter(Boolean).length,
            hasQuery: Number(Boolean(url.search)),
        });
    }

    // Keep the original slots, including those of bookmarks and other hosts.
    // Stable sorting also preserves relevance and recency for equally specific URLs.
    for (const { slots, entries } of historyByHost.values()) {
        entries.sort((a, b) => a.depth - b.depth || a.hasQuery - b.hasQuery);
        slots.forEach((slot, index) => { matches[slot] = entries[index].item; });
    }
}

function displayTitle(title, href) {
    const destination = oktaDestination(href);
    const detail = destination?.detail || '';
    const displayUrl = destination?.displayUrl || href;
    const cleaned = (title || '').replace(/^\(\d+\)\s*/, '').trim();
    const rawDestinationTitle = destination && (searchableUrl(cleaned) !== null || cleaned === href.replace(/^https?:\/\//, ''));
    const genericTitle = !cleaned || cleaned === href || rawDestinationTitle ||
        /^(home(?:\s*[/|–—-]\s*(?:x|twitter))?|x|twitter|untitled|new tab|loading[.…]*)$/i.test(cleaned);
    if (!genericTitle) return { title: cleaned, genericTitle: false, detail, displayUrl };
    if (destination) return { title: destination.title, genericTitle: false, destinationFallback: true, detail, displayUrl };
    const url = new URL(href);
    if (/^(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com)$/.test(url.hostname)) {
        const post = url.pathname.match(/^\/([\w]+)\/status\/(\d+)(?:\/(photo|video)\/(\d+))?\/?$/i);
        if (post) return { title: `${post[1] === 'i' ? 'X' : `@${post[1]}`} · Post ${post[2]}`,
            genericTitle: true, detail: post[3] ? `${post[3] === 'photo' ? 'Photo' : 'Video'} ${post[4]}` : '' };
        if (/^\/(?:home)?\/?$/.test(url.pathname)) return { title: 'X · Home', genericTitle: true, detail: '' };
    }
    // Chrome may have saved only a generic SPA title. Use its URL rather than inventing page content.
    return { title: `${url.host}${url.pathname === '/' ? '' : url.pathname}${url.search}` || href,
        genericTitle: true, detail: '' };
}

export function mergeSearchResults({ tabs = [], bookmarks = [], history = [], spaces = [] }, query, context, now = Date.now()) {
    const text = query.trim().toLowerCase();
    const matcher = searchMatcher(text);
    const candidates = [];
    // Preserve the first owner if a move temporarily lists a tab in two spaces.
    const spaceByTab = new Map();
    for (const space of spaces) {
        for (const id of [...(space.spaceBookmarks || []), ...(space.temporaryTabs || [])]) {
            if (!spaceByTab.has(id)) spaceByTab.set(id, space);
        }
    }
    for (const tab of tabs) {
        if (Boolean(tab.incognito) !== Boolean(context.incognito)) continue;
        const url = suggestionUrl(tab.pendingUrl || tab.url);
        if (!url) continue;
        const display = displayTitle(tab.title, url);
        // Original titles (including unread counts) are searchable but never rendered as aliases.
        if (tab.title && tab.title !== display.title && tab.title !== url) display.originalTitle = tab.title;
        const space = spaceByTab.get(tab.id);
        candidates.push({ id: `tab-${tab.id}`, source: 'tab', tabId: tab.id, windowId: tab.windowId,
            ...display, url, context: space?.name || (tab.windowId === context.id ? 'This window' : 'Other window'),
            time: tab.lastAccessed || 0, currentWindow: tab.windowId === context.id });
    }
    for (const bookmark of bookmarks) {
        const url = suggestionUrl(bookmark.url);
        if (url) candidates.push({ id: `bookmark-${bookmark.id}`, source: 'bookmark', ...displayTitle(bookmark.title, url), matched: true,
            url, context: 'Saved bookmark', time: bookmark.dateLastUsed || bookmark.dateAdded || 0 });
    }
    for (const page of history) {
        const url = suggestionUrl(page.url);
        if (url) candidates.push({ id: `history-${page.id}`, source: 'history', ...displayTitle(page.title, url), matched: true,
            url, historyUrls: [page.url], context: 'Visited', time: page.lastVisitTime || 0 });
    }
    // Ignore section fragments when grouping; retain the winning entry's full URL.
    // Prefer an open tab for a duplicate URL; prefer the invoking window among URL twins.
    candidates.sort((a, b) => sourceOrder[a.source] - sourceOrder[b.source] ||
        Number(Boolean(b.currentWindow)) - Number(Boolean(a.currentWindow)) || b.time - a.time);
    const merged = new Map();
    const historyDestinations = new Map();
    const scores = new Map();
    for (const item of candidates) {
        const identity = urlIdentity(item.url);
        const destination = oktaDestination(item.url)?.identity || identity;
        // Relax only history duplicates. Explicit tabs/bookmarks retain their own URL identities.
        const previous = merged.get(identity) || (item.source === 'history' && historyDestinations.get(destination));
        // Chrome can supply native matches that don't contain the literal query
        // (e.g. punctuation). Keep those and the best evidence from URL twins.
        const score = matcher.score(item) || (item.matched && { hostname: 0, fuzzy: 0, match: 0 });
        const result = previous || { ...item, bookmarked: item.source === 'bookmark' };
        if (score && (!scores.has(result) || compareMatch(score, scores.get(result)) < 0)) {
            scores.set(result, score);
            result.matched = true;
        }
        if (previous) {
            if (previous.source === 'history') previous.historyUrls = [...new Set([...previous.historyUrls, ...item.historyUrls])];
            previous.bookmarked ||= item.source === 'bookmark';
            // Keep alternate titles for the next keystroke without changing the
            // visible title, action URL or history deletion provenance.
            if (item.title !== previous.title && !item.genericTitle && !item.destinationFallback &&
                !previous.genericTitle && !previous.destinationFallback && !previous.alternateTitles?.includes(item.title)) {
                (previous.alternateTitles ??= []).push(item.title);
            }
            previous.time = Math.max(previous.time, item.time);
            if ((previous.genericTitle || previous.destinationFallback) && !item.genericTitle && !item.destinationFallback) {
                previous.title = item.title;
                previous.genericTitle = false;
                previous.destinationFallback = false;
                previous.detail = item.detail;
            }
        } else {
            merged.set(identity, result);
            if (!historyDestinations.has(destination)) historyDestinations.set(destination, result);
        }
    }
    const genericHistoryHosts = new Set();
    const matches = [...merged.values()].filter(item => item.matched);
    matches.sort((a, b) =>
        scores.get(a).fuzzy - scores.get(b).fuzzy ||
        scores.get(b).hostname - scores.get(a).hostname ||
        // Within the same hostname relevance, prefer switching to an open tab.
        Number(b.source === 'tab') - Number(a.source === 'tab') ||
        // Keep live tabs/bookmarks available; generic history should not crowd out useful recent pages.
        (!text ? Number(a.source === 'history' && a.genericTitle) - Number(b.source === 'history' && b.genericTitle) : 0) ||
        scores.get(b).match - scores.get(a).match ||
        (text ? Number(b.source === 'bookmark') - Number(a.source === 'bookmark') : 0) || b.time - a.time ||
        sourceOrder[a.source] - sourceOrder[b.source] || a.title.localeCompare(b.title));
    if (text) rankHistoryForSiteQuery(matches, scores);
    return matches
        .filter(item => {
            if (text || item.source !== 'history' || !item.genericTitle) return true;
            const host = new URL(item.url).hostname.replace(/^(www|mobile|m)\./, '');
            if (genericHistoryHosts.has(host)) return false;
            genericHistoryHosts.add(host);
            return true;
        })
        .slice(0, RESULT_LIMIT).map(item => ({ ...item, age: item.time ? Math.max(0, now - item.time) : null }));
}

async function searchHistory(text, now, history) {
    const options = { text, startTime: text ? 0 : now - 30 * DAY, maxResults: HISTORY_LIMIT };
    const native = history.search(options);
    // Chrome treats a short word after a hyphen as a whole word. Also search
    // the stem to find literal completions while that word is being typed.
    const suffix = /(?<=[\p{L}\p{N}])-[\p{L}\p{N}]{1,2}$/u.exec(text);
    if (!suffix) return native;
    const stem = text.slice(0, suffix.index);
    const [pages, candidates] = await Promise.all([
        native,
        history.search({ ...options, text: stem }).catch(() => []),
    ]);
    const terms = text.toLowerCase().split(/\s+/);
    const urls = new Set(pages.map(page => page.url));
    const results = [...pages];
    for (const page of candidates) {
        if (results.length >= HISTORY_LIMIT) break;
        const fields = `${page.title || ''} ${page.url || ''}`.toLowerCase();
        if (!urls.has(page.url) && terms.every(term => fields.includes(term))) {
            results.push(page);
            urls.add(page.url);
        }
    }
    return results;
}

// Native text search misses misspellings and initials. For sparse queries
// supplement it from the same bounded sources as the initial picker. Filter
// each extra record before grouping so unrelated fragments never enter a row.
function addRecentMatches(native, recent, matcher) {
    const urls = new Set(native.map(item => item.url));
    const results = [...native];
    for (const entry of recent) {
        if (results.length >= HISTORY_LIMIT) break;
        if (urls.has(entry.url)) continue;
        const url = suggestionUrl(entry.url);
        if (!url || !matcher.score({ ...displayTitle(entry.title, url), url })) continue;
        results.push(entry);
        urls.add(entry.url);
    }
    return results;
}

export async function searchBrowser(query, context, chromeApi = globalThis.chrome) {
    const text = query.trim();
    const now = Date.now();
    const matcher = searchMatcher(text);
    const failed = new Set();
    async function read(name, getPrimary, getRecent) {
        let native = [];
        try {
            native = await getPrimary() || [];
            if (getRecent && matcher.allowRecent && native.length < RESULT_LIMIT) {
                return addRecentMatches(native, await getRecent(), matcher);
            }
        } catch {
            // Keep primary hits. An incomplete lookup must not trigger pending Google navigation.
            if (name) failed.add(name);
        }
        return native;
    }
    const [tabs, bookmarks, history, spaces] = await Promise.all([
        read('Tabs', () => chromeApi.tabs.query({})),
        read('Bookmarks', async () => {
            if (!text) return chromeApi.bookmarks.getRecent(RESULT_LIMIT);
            return (await chromeApi.bookmarks.search(text)).filter(item => item.url);
        }, () => chromeApi.bookmarks.getRecent(HISTORY_LIMIT)),
        context.incognito ? [] : read('History', () => searchHistory(text, now, chromeApi.history),
            () => searchHistory('', now, chromeApi.history)),
        read(null, async () => {
            const response = await chromeApi.runtime.sendMessage({ type: 'spaceStore', action: 'get', discoverBookmarks: false });
            return response?.success ? response.spaces : [];
        }),
    ]);
    return {
        results: mergeSearchResults({ tabs, bookmarks, history, spaces }, text, context, now),
        unavailable: ['Tabs', 'Bookmarks', 'History'].filter(name => failed.has(name)),
    };
}

export async function activateBrowserResult(item, context, newTab = false, chromeApi = globalThis.chrome,
    spaceMessage = message => chromeApi.runtime.sendMessage(message)) {
    const url = searchableUrl(item.url);
    if (!url) throw new Error('This URL cannot be opened');
    const identity = urlIdentity(url);
    const source = await resolveSearchWindow(context.id, chromeApi, context.exact);
    if (Boolean(source.incognito) !== Boolean(context.incognito)) throw new Error('Browser context changed');
    if (!newTab) {
        const tabs = await chromeApi.tabs.query({});
        // Exclude sign-in tabs when matching destinations without fragments.
        const matches = tabs.filter(tab => Boolean(tab.incognito) === Boolean(context.incognito) &&
            urlIdentity(suggestionUrl(tab.pendingUrl || tab.url)) === identity);
        matches.sort((a, b) => Number(b.id === item.tabId) - Number(a.id === item.tabId) ||
            Number(b.windowId === source.id) - Number(a.windowId === source.id));
        if (matches.length) {
            const tab = await chromeApi.tabs.update(matches[0].id, { active: true });
            // An already-active tab in another window may emit no activation event.
            // Explicitly reveal its owner through the existing authoritative writer.
            const response = await spaceMessage({ type: 'spaceStore', action: 'get', discoverBookmarks: false });
            if (!response?.success) throw new Error('Could not read tab spaces');
            const owner = response.spaces.find(space =>
                [...(space.spaceBookmarks || []), ...(space.temporaryTabs || [])].includes(tab.id));
            if (owner) {
                const activated = await spaceMessage({ type: 'spaceStore', action: 'activate',
                    spaceId: owner.id, windowId: tab.windowId });
                if (!activated?.success) throw new Error('Could not reveal tab space');
            }
            await chromeApi.windows.update(tab.windowId, { focused: true });
            return tab;
        }
    }
    const opener = Number.isInteger(context.originId)
        ? await chromeApi.tabs.get(context.originId).catch(() => null)
        : (await chromeApi.tabs.query({ active: true, windowId: source.id }))[0];
    const tab = await chromeApi.tabs.create({ url, windowId: source.id, active: true,
        ...(opener && (context.originId === undefined || opener.windowId === source.id) ? { openerTabId: opener.id } : {}) });
    // SpaceStore already assigns native new tabs using their opener/selected space.
    await chromeApi.windows.update(source.id, { focused: true });
    return tab;
}

// Delete only exact native URLs represented by this history row, never unseen variants.
export async function deleteHistoryResult(item, context, chromeApi = globalThis.chrome) {
    const urls = item?.historyUrls;
    const href = searchableUrl(item?.url);
    const identity = href && historyDestinationIdentity(href);
    if (context?.incognito !== false || item?.source !== 'history' || !Array.isArray(urls) ||
        !href || !urls.length || urls.length > HISTORY_LIMIT || !urls.some(url => searchableUrl(url) === href) ||
        urls.some(url => typeof url !== 'string' || !searchableUrl(url) ||
            historyDestinationIdentity(url) !== identity)) throw new Error('Not a deletable history result');
    const source = await resolveSearchWindow(context.id, chromeApi, context.exact);
    if (source.incognito) throw new Error('Browser context changed');
    const unique = [...new Set(urls)];
    const responses = await Promise.allSettled(unique.map(url =>
        Promise.resolve().then(() => chromeApi.history.deleteUrl({ url }))));
    return {
        deleted: unique.filter((url, index) => responses[index].status === 'fulfilled'),
        failed: unique.filter((url, index) => responses[index].status === 'rejected'),
    };
}
