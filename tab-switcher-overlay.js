import { INLINE_SWITCHER } from './tab-switcher-inline-settings.js';
import { INLINE_MESSAGE, attachInlineListener, inlinePage, registerInlineSwitcher, updateChildSearchFocus } from './tab-switcher-inline-registration.js';
import { confirmQuickSwitcherDeletion } from './quick-switcher-window.js';
import { historyDestinationIdentity } from './quick-switcher-search.js';
import { activeSwitcherSource, activeSwitcherTab, usesOptionShortcut } from './tab-switcher-tabs.js';

const FRAME_PAGE = 'tab-switcher.html';
const SEARCH_PAGE = 'quick-switcher.html';
const PICKER_READY_MS = 1500;
const SEARCH_FOCUS_MS = 600;
const HOST_REPLY_MS = 500;

function unavailable(trace, reason) {
    trace?.(reason);
    return false;
}

function waitForHost(reply, timeoutValue) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, HOST_REPLY_MS, timeoutValue); });
    return Promise.race([reply, timeout]).finally(() => clearTimeout(timer));
}

export class TabSwitcherOverlay {
    constructor(chromeApi, { input, lost }) {
        this.chrome = chromeApi;
        this.input = input;
        this.lost = lost;
    }

    register() {
        registerInlineSwitcher(this.chrome, () => this.reset());
        this.chrome.runtime.onConnect.addListener(port => {
            const attempt = this.current;
            const panelPort = Boolean(attempt?.sidebarProof && port.name === 'recent-tabs-sidebar:' + attempt.sidebarProof &&
                this.isPanelSender(port.sender, attempt.sidebarProof));
            const keyPort = panelPort || port.name === 'recent-tabs-inline-keys';
            if (!keyPort && port.name !== 'recent-tabs-inline-lifetime') return;
            if (!attempt || (!panelPort && (!this.matchesSource(attempt, port.sender) ||
                port.sender.documentId !== (keyPort ? attempt.keyDocument : attempt.host)))) {
                port.disconnect();
                return;
            }
            port.onMessage.addListener(nonce => {
                if (this.current !== attempt || nonce !== attempt.nonce) port.disconnect();
            });
            port.onDisconnect.addListener(() => {
                if (this.current === attempt) this.reset(true);
            });
        });
    }

    async available(source, page = FRAME_PAGE, trace) {
        if (!source || source.incognito) return false;
        if (!inlinePage(source.url)) return unavailable(trace, 'page-ineligible');
        if (source.pendingUrl) return unavailable(trace, 'navigation-pending');
        if (!this.chrome.scripting) return unavailable(trace, 'scripting-unavailable');
        const url = new URL(source.url);
        const origin = url.protocol + '//' + url.hostname;
        const settings = await this.chrome.storage.local.get(INLINE_SWITCHER);
        if (settings[INLINE_SWITCHER] !== true) return unavailable(trace, 'placement-disabled');
        const siteAccess = this.chrome.permissions.contains({ origins: [origin + '/*'], permissions: ['scripting'] });
        if (page === SEARCH_PAGE) return await siteAccess || unavailable(trace, 'site-permission-missing');
        const [permission, commands, platform] = await Promise.all([
            siteAccess, this.chrome.commands.getAll(), this.chrome.runtime.getPlatformInfo(),
        ]);
        if (!permission) return unavailable(trace, 'site-permission-missing');
        if (platform.os !== 'mac') return unavailable(trace, 'platform-unsupported');
        return usesOptionShortcut(commands) || unavailable(trace, 'option-shortcut-missing');
    }

    send(attempt, action, options, extra = {}) {
        const { source, nonce, pressedAt } = attempt;
        if (options?.documentId && options.documentId === attempt.sidebarDocument) {
            return this.chrome.runtime.sendMessage({ type: INLINE_MESSAGE, sidebarKeys: true, action, nonce, pressedAt, ...extra });
        }
        return this.chrome.tabs.sendMessage(source.id, { type: INLINE_MESSAGE, action, nonce, pressedAt, ...extra }, options);
    }

    async probeKeys(attempt) {
        let missing = 'key-probe-unanswered';
        try {
            const found = await this.send(attempt, 'probe');
            if (found === 'document-replaced' && this.current === attempt) this.reset(true);
            if (found || this.current !== attempt) return;
        } catch { missing = 'key-probe-unreachable'; }
        // The invoking window's real side panel can own a gesture that never
        // reached the webpage. Chrome supplies that document's identity.
        const runtime = this.chrome.runtime;
        const panels = await runtime.getContexts?.({ contextTypes: ['SIDE_PANEL'],
            documentUrls: [runtime.getURL('sidebar.html')], incognito: false });
        if (this.current !== attempt) return;
        // Chromium can report WINDOW_ID_NONE for a native side panel. Its
        // packaged listener checks its own current window and active tab.
        attempt.sidebarCandidates = new Set(panels?.filter(panel => panel.windowId === -1 ||
            panel.windowId === attempt.source.windowId).map(panel => panel.documentId).filter(Boolean));
        if (attempt.sidebarCandidates.size) {
            const { source, nonce, pressedAt } = attempt;
            const probed = await runtime.sendMessage({ type: INLINE_MESSAGE, sidebarKeys: true,
                action: 'probe', nonce, pressedAt, windowId: source.windowId, tabId: source.id }).catch(() => false);
            if (probed) return;
        }
        attempt.settle(missing);
    }

    isPanelSender(sender, proof) {
        const url = this.chrome.runtime.getURL('sidebar.html');
        return sender.id === this.chrome.runtime.id && !sender.tab &&
            (sender.url === url || sender.url === url + '#' + proof) && sender.origin === `chrome-extension://${this.chrome.runtime.id}`;
    }

    async claimSidebar(attempt, message, sender) {
        const proof = message.sidebarProof;
        if (!attempt.sidebarCandidates?.size || attempt.keyDocument || !this.isPanelSender(sender, proof) ||
            typeof proof !== 'string' || !/^[a-f0-9-]{36}$/.test(proof)) return;
        // Non-tab Chrome senders can omit documentId and lifecycle. The
        // claimant marks its own URL until this independent check completes.
        const panels = await this.chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'], incognito: false,
            documentUrls: [this.chrome.runtime.getURL('sidebar.html') + '#' + proof] });
        if (this.current !== attempt || attempt.keyDocument || panels.length !== 1 ||
            !attempt.sidebarCandidates.has(panels[0].documentId)) return;
        attempt.sidebarProof = proof;
        attempt.sidebarDocument = panels[0].documentId;
        return this.receive(message, sender);
    }

    async open(source, token, pressedAt, prepare = () => {}, trace) {
        if (!await this.available(source, FRAME_PAGE, trace)) return false;
        if (this.current?.page === SEARCH_PAGE) await this.close(this.current.token);
        return this.openFrame(source, token, FRAME_PAGE, pressedAt, prepare, trace);
    }

    async openSearch(source, trace, invokedAt = Date.now()) {
        if (this.current?.page === SEARCH_PAGE) {
            const sameTab = this.current.source.id === source?.id;
            await this.close(this.current.token);
            if (sameTab) {
                trace?.('overlay-closed');
                return true;
            }
        }
        if (!await this.available(source, SEARCH_PAGE, trace)) return false;
        if (this.current?.page === FRAME_PAGE) await this.input(this.current.token, 'cancel');
        return this.openFrame(source, crypto.randomUUID(), SEARCH_PAGE, invokedAt, undefined, trace);
    }

    // A failed Recent Tabs reveal can still have seen a genuine source release.
    // Return that outcome to the tab controller before it opens another surface.
    async unfinished(attempt) {
        if (this.current === attempt && (attempt.host || attempt.loading)) {
            // Host acknowledgement can precede the lifetime port. A page that
            // blocks the renderer can still answer. A replaced document cannot.
            const intact = attempt.host && await this.checkActiveSource(attempt, attempt.host, false);
            if (!intact && this.current === attempt) {
                attempt.trace?.('source-changed');
                this.reset(true);
            }
        }
        if (attempt.interrupted) return true;
        if (attempt.page === FRAME_PAGE && attempt.released) return 'released';
        return false;
    }

    async fallbackOnSource(attempt) {
        const { source } = attempt;
        const tab = await activeSwitcherSource(this.chrome, source);
        if (!tab || !await this.available(tab, attempt.page).catch(() => false)) return false;
        // An unbound probe can fail before Chrome announces a same-URL reload.
        // Check the original document after session storage and overlay cleanup.
        const documentId = attempt.host || attempt.intendedHost;
        const target = documentId ? { documentId } : { frameId: 0 };
        const reply = await waitForHost(this.send(attempt, 'confirm-fallback', target, { url: source.url })
            .catch(error => /Receiving end does not exist/i.test(error?.message) ? 'missing-listener' : false), false);
        if (reply !== 'missing-listener' || documentId || attempt.triedFallbackAttachment) return reply === true;

        // An existing tab can predate content-script registration. Repair only
        // a missing receiver, then address Chrome's exact injected document.
        attempt.triedFallbackAttachment = true;
        if (!await activeSwitcherSource(this.chrome, source) || !await this.available(source, attempt.page).catch(() => false)) return false;
        const [injected] = await attachInlineListener(this.chrome, source.id).catch(() => []);
        if (injected?.frameId !== 0 || !injected.documentId) return false;
        attempt.trace?.('listener-reattach');
        attempt.intendedHost = injected.documentId;
        return this.fallbackOnSource(attempt);
    }

    async openFrame(source, token, page, pressedAt, prepare, trace) {
        if (this.current) return unavailable(trace, 'overlay-busy');
        trace?.('overlay-started');
        let settle;
        const ready = new Promise(resolve => { settle = resolve; });
        let focus;
        const focused = page === SEARCH_PAGE ? new Promise(resolve => { focus = resolve; }) : null;
        const attempt = { source, token, page, nonce: crypto.randomUUID(), pressedAt, settle, focus, trace };
        this.current = attempt;
        let timer;
        try {
            await prepare?.(() => this.fallbackOnSource(attempt));
            if (this.current !== attempt) {
                trace?.('overlay-interrupted');
                return await this.unfinished(attempt);
            }
            timer = setTimeout(() => settle('renderer-ready-timeout'), PICKER_READY_MS);
            if (page === SEARCH_PAGE) this.mount(attempt);
            else this.probeKeys(attempt).catch(() => settle('key-probe-unreachable'));
            const readyResult = await ready;
            if (readyResult !== true || this.current !== attempt) {
                trace?.(typeof readyResult === 'string' ? readyResult : 'overlay-interrupted');
                return await this.unfinished(attempt);
            }
            clearTimeout(timer);
            const fromSidebar = Boolean(attempt.sidebarDocument && attempt.keyDocument === attempt.sidebarDocument);
            if (attempt.keyDocument) {
                const armed = this.send(attempt, 'armed', { documentId: attempt.keyDocument }).catch(() => false);
                if (fromSidebar && (!await waitForHost(armed, false) || !await this.stillOnSource(attempt) || this.current !== attempt)) {
                    if (this.current === attempt) this.reset(true);
                    return true;
                }
            }
            const host = { documentId: attempt.host };
            if (focused) {
                if (attempt.childFocused) {
                    attempt.focusDocument = await waitForHost(updateChildSearchFocus(this.chrome, source.id, attempt.nonce, 'save'));
                    if (this.current !== attempt) return await this.unfinished(attempt);
                }
                // Keyboard focus has its own deadline. The overlay stays transparent until input is ready.
                timer = setTimeout(() => focus('focus-timeout'), SEARCH_FOCUS_MS);
                this.send(attempt, 'focus', host).then(accepted => {
                    if (!accepted) focus('focus-rejected');
                }, () => focus('focus-unreachable'));
                const focusResult = await focused;
                if (focusResult !== true || this.current !== attempt) {
                    trace?.(typeof focusResult === 'string' ? focusResult : 'overlay-interrupted');
                    return await this.unfinished(attempt);
                }
            }
            attempt.showing = true;
            const stopped = new Promise(resolve => { attempt.stopShowing = resolve; });
            const shown = await waitForHost(Promise.race([this.send(attempt, 'show', host, { fromSidebar }).catch(() => false), stopped]), null);
            if (shown === null && this.current === attempt) {
                trace?.('reveal-timeout');
                this.reset();
            }
            if (shown && this.current === attempt) {
                trace?.('overlay-visible');
                attempt.visible = true;
                if (attempt.released) this.input(attempt.token, 'commit');
                return true;
            }
            if (shown !== null) trace?.(attempt.interrupted ? 'overlay-interrupted' : 'reveal-unconfirmed');
            return await this.unfinished(attempt);
        } finally {
            clearTimeout(timer);
            if (!attempt.visible) await this.close(token);
        }
    }

    async mount(attempt) {
        const extra = attempt.page === SEARCH_PAGE ? { page: SEARCH_PAGE } : {};
        const target = attempt.intendedHost ? { documentId: attempt.intendedHost } : { frameId: 0 };
        const mounted = await this.send(attempt, 'mount', target, extra).catch(error => {
            if (attempt.intendedHost) {
                if (this.current === attempt) this.reset(true);
                return false;
            }
            if (/Receiving end does not exist/i.test(error?.message)) {
                attempt.trace?.('listener-reattach');
                return this.attachHost(attempt, extra).catch(() => false);
            }
            return false;
        });
        if (!mounted) attempt.settle('mount-rejected');
    }

    async attachHost(attempt, extra) {
        // An already-open document can predate registration. Repair a missing
        // receiver on the opted-in active tab using only the packaged listener.
        if (!await this.stillOnSource(attempt) || !await this.available(attempt.source, attempt.page) || this.current !== attempt) return false;
        const [injected] = await attachInlineListener(this.chrome, attempt.source.id);
        if (injected?.frameId !== 0 || !injected.documentId || !await this.stillOnSource(attempt) || this.current !== attempt) return false;
        attempt.intendedHost = injected.documentId;
        return this.send(attempt, 'mount', { documentId: injected.documentId }, extra);
    }

    stillOnSource(attempt) {
        // Renderer setup, tab updates and activation may see one route change
        // concurrently. They must all wait for the same document verification.
        attempt.sourceCheck ??= this.checkActiveSource(attempt).finally(() => { attempt.sourceCheck = null; });
        return attempt.sourceCheck;
    }

    async checkActiveSource(attempt, candidateDocument, verifyPrior = Boolean(candidateDocument)) {
        const { source } = attempt;
        if (source.incognito || source.pendingUrl) return false;
        const tab = await activeSwitcherTab(this.chrome, source);
        if (!tab || this.current !== attempt) return false;
        if (tab.url === attempt.source.url && !candidateDocument) return true;
        const documentId = candidateDocument || attempt.host || attempt.intendedHost;
        const origin = new URL(source.url).origin;
        const onSite = tab => inlinePage(tab?.url) && new URL(tab.url).origin === origin;
        if (!documentId || !onSite(tab)) return false;
        // Once the exact top document owns this nonce, its origin remains
        // stable even if the page replaces its path again during the handshake.
        const [confirmed, eligible] = await Promise.all([
            waitForHost(this.send(attempt, 'confirm-document', { documentId }, {
                origin, before: verifyPrior ? attempt.pressedAt : undefined,
            }).catch(() => false), false),
            this.available(tab, attempt.page).catch(() => false),
        ]);
        if (!eligible || confirmed !== true || this.current !== attempt) return false;
        const latest = await activeSwitcherTab(this.chrome, source);
        if (!onSite(latest) || this.current !== attempt) return false;
        attempt.source = latest;
        return true;
    }

    async confirmsInlineRoute(attempt, documentId) {
        const target = { documentId };
        const route = { url: attempt.source.url };
        const confirmed = await this.send(attempt, 'confirm-route', target, route).catch(() => false);
        return confirmed === true && this.current === attempt && await this.stillOnSource(attempt) && this.current === attempt;
    }

    close(token) {
        const attempt = this.current;
        if (attempt?.token !== token) return;
        this.current = null;
        attempt.settle(false);
        attempt.focus?.(false);
        attempt.stopShowing?.(false);
        if (attempt.followingFocus) this.send(attempt, 'forget-release').catch(() => {});
        // A nested input frame must not acknowledge removal of the top frame.
        const documents = new Set([attempt.host, attempt.keyDocument].filter(Boolean));
        const close = documentId => this.send(attempt, 'close', { documentId }, { restoreFocus: !attempt.focusDeparted });
        return waitForHost(Promise.allSettled([...documents].map(close))).then(async () => {
            if (attempt.focusDocument) {
                await waitForHost(updateChildSearchFocus(this.chrome, attempt.source.id, attempt.nonce,
                    attempt.focusDeparted ? 'forget' : 'restore', attempt.focusDocument));
            }
            if (this.covered === attempt) {
                this.covered = null;
                this.coverVersion++;
            }
        });
    }

    reset(cancelGesture = false) {
        const attempt = this.current;
        if (attempt) {
            this.close(attempt.token);
            if (cancelGesture || attempt.visible || attempt.showing) {
                attempt.interrupted = true;
                if (attempt.page === FRAME_PAGE) this.lost(attempt.token);
            }
        }
    }

    async ownsGesture(token) {
        const attempt = this.current;
        if (attempt?.token !== token || !attempt.visible) return false;
        return (!attempt.sourceCheck || await attempt.sourceCheck) && this.current === attempt;
    }

    isOnTab(tabId) {
        return Boolean(this.current?.host && this.current.page !== SEARCH_PAGE && this.current.source.id === tabId);
    }

    sourceChanged(tabId, change, tab) {
        const attempt = this.current;
        if (attempt?.source.id !== tabId) return;
        // A loading notification alone does not identify a different document.
        // If no original receiver survives it, don't reopen on a same-URL reload.
        if (change?.status === 'loading') attempt.loading = true;
        if (!change || change.discarded || tab?.pendingUrl || !tab || !inlinePage(tab.url) ||
            new URL(tab.url).origin !== new URL(attempt.source.url).origin) {
            this.reset(true);
        } else if (tab.url !== attempt.source.url) {
            if (!attempt.host && !attempt.intendedHost) {
                // The host reply can follow the URL notification. Keep the
                // original URL until that exact document proves ownership.
                attempt.unboundRoute = true;
                return;
            }
            return this.stillOnSource(attempt).then(valid => {
                if (!valid && this.current === attempt) this.reset(true);
            });
        }
    }

    tabActivated({ tabId, windowId }) {
        const attempt = this.current;
        if (attempt && !attempt.activating && attempt.source.windowId === windowId && attempt.source.id !== tabId) {
            this.reset();
        }
    }

    coversTab(tabId) {
        return this.covered?.source.id === tabId;
    }

    isOverlayFrame(sender, page = FRAME_PAGE) {
        const runtime = this.chrome.runtime;
        const urls = [runtime.getURL(page), `chrome-extension://${runtime.id}/${page}`];
        return sender?.frameId > 0 && urls.includes(sender.url) &&
            urls.some(url => sender.origin === url.slice(0, url.lastIndexOf('/')));
    }

    authorizes(session, sender) {
        const attempt = this.current;
        return attempt && session && attempt.token === session.token && attempt.open && this.matchesSource(attempt, sender) &&
            this.isOverlayFrame(sender) && sender.documentId === attempt.renderer;
    }

    matchesSource(attempt, sender) {
        return sender.id === this.chrome.runtime.id && sender.tab?.id === attempt.source.id &&
            !sender.tab.incognito && sender.tab.windowId === attempt.source.windowId &&
            sender.documentLifecycle === 'active' && typeof sender.documentId === 'string';
    }

    recordRelease(attempt) {
        if (attempt.released) return;
        attempt.released = true;
        attempt.trace?.('modifier-released');
        if (attempt.visible) this.input(attempt.token, 'commit');
    }

    receive(message, sender) {
        const attempt = this.current;
        if (!attempt || message?.type !== INLINE_MESSAGE || message.nonce !== attempt.nonce) return;
        const sidebar = Boolean(attempt.sidebarProof && message.sidebarProof === attempt.sidebarProof &&
            this.isPanelSender(sender, attempt.sidebarProof));
        if (!sidebar && message.sidebarProof && (message.action === 'probe' || message.action === 'released-probe')) {
            return this.claimSidebar(attempt, message, sender);
        }
        if (sidebar) sender = { ...sender, documentId: attempt.sidebarDocument };
        if (!sidebar && !this.matchesSource(attempt, sender)) return;
        if (sidebar && !['probe', 'released-probe', 'release', 'key-lost', 'key-blurred', 'cancel', 'commit',
            'next', 'previous', 'previewSettings', 'dismissPreviewHint'].includes(message.action)) return;
        if (message.action === 'renderer') return this.acceptRenderer(attempt, sender);
        if (message.action === 'focus-lost' && attempt.visible && !attempt.activating &&
            (sender.documentId === attempt.host || (attempt.page === SEARCH_PAGE &&
                sender.documentId === attempt.renderer && this.isOverlayFrame(sender, SEARCH_PAGE)))) {
            attempt.trace?.('picker-focus-lost');
            attempt.focusDeparted = true;
            this.reset(true);
            return Promise.resolve({});
        }
        if (message.action === 'interactive' && attempt.renderer === sender.documentId &&
            this.isOverlayFrame(sender, attempt.page)) {
            attempt.settle(true);
            return Promise.resolve({});
        }
        if (attempt.page === SEARCH_PAGE && attempt.renderer === sender.documentId && this.isOverlayFrame(sender, SEARCH_PAGE)) {
            if (message.action === 'focused') {
                attempt.focus(true);
                return Promise.resolve({});
            }
            if (message.action === 'dismiss') {
                attempt.interrupted = true;
                return this.close(attempt.token).then(() => ({}));
            }
            if (message.action === 'confirmDelete') return this.confirmDelete(attempt, message.details);
            if (message.action === 'activate') return this.verifySearch(attempt, true);
            if (message.action === 'resume') {
                attempt.activating = false;
                return this.verifySearch(attempt).then(result => {
                    if (!result.valid) this.close(attempt.token);
                    return result;
                });
            }
        }
        if (!sidebar && !inlinePage(sender.url)) {
            // Only keyboard messages may come from inherited child documents.
            // Chrome supplies the origin, active tab and document identity.
            if (attempt.page !== FRAME_PAGE || !(sender.frameId > 0) || sender.origin !== new URL(attempt.source.url).origin) return;
            const inherited = /^about:(?:blank|srcdoc)(?:[?#]|$)/.test(sender.url);
            const sameOriginBlob = sender.url?.startsWith(`blob:${sender.origin}/`);
            if (!inherited && !sameOriginBlob) return;
        }
        switch (message.action) {
            case 'probe':
            case 'released-probe':
                if (attempt.keyDocument) return;
                attempt.trace?.(sidebar ? 'sidebar-key-probe' : 'key-probe-received');
                attempt.keyDocument = sender.documentId;
                if (sender.frameId === 0 && (sender.url === attempt.source.url ||
                    (attempt.unboundRoute && sender.origin === new URL(attempt.source.url).origin))) attempt.intendedHost = sender.documentId;
                if (message.action === 'released-probe') this.recordRelease(attempt);
                this.mount(attempt);
                return Promise.resolve({});
            case 'host': return this.acceptHost(attempt, sender, message.childFocused, message.newlyActive);
            case 'key-lost':
                if (sender.documentId === attempt.keyDocument) this.reset(true);
                return Promise.resolve({});
            case 'key-blurred':
                if (attempt.page !== FRAME_PAGE || !attempt.keyDocument ||
                    (sender.documentId !== attempt.keyDocument && !attempt.followingFocus)) return;
                if (!attempt.followingFocus) attempt.trace?.('focus-handoff');
                attempt.followingFocus = true;
                this.send(attempt, 'follow-release').catch(() => {});
                return Promise.resolve({});
            case 'release-after-focus':
                if (!attempt.followingFocus || attempt.released) return;
                this.recordRelease(attempt);
                return Promise.resolve({});
            case 'release':
                if (sender.documentId !== attempt.keyDocument) return;
                this.recordRelease(attempt);
                return Promise.resolve({});
            case 'next':
            case 'previous':
            case 'commit':
            case 'cancel':
            case 'previewSettings':
            case 'dismissPreviewHint':
                if (sender.documentId !== attempt.keyDocument) return;
                if (attempt.visible) this.input(attempt.token, message.action);
                return Promise.resolve({});
            case 'lost':
                if (sender.documentId === attempt.host && !attempt.activating) this.reset(true);
                return Promise.resolve({});
        }
    }

    async acceptHost(attempt, sender, childFocused, newlyActive) {
        if (sender.frameId !== 0 || attempt.host || (attempt.intendedHost && sender.documentId !== attempt.intendedHost)) {
            return { success: false };
        }
        if (newlyActive === true) {
            this.reset(true);
            return { success: false };
        }
        if (attempt.unboundRoute || (sender.tab.url && sender.tab.url !== attempt.source.url)) {
            // The Chrome URL from document creation anchors a previously
            // unbound host. A known top keyboard document supplies its own proof.
            const known = sender.documentId === attempt.intendedHost;
            if ((!known && sender.url !== attempt.source.url) ||
                sender.origin !== new URL(attempt.source.url).origin || !await this.checkActiveSource(attempt, sender.documentId)) {
                if (this.current === attempt && attempt.unboundRoute) this.reset(true);
                return { success: false };
            }
        } else if (sender.url !== attempt.source.url) {
            // On a single-page route Chrome retains the original sender.url.
            // Verify Chrome's current tab URL AND the exact current route in the
            // active top document that received this invocation's capability.
            const origin = new URL(attempt.source.url).origin;
            if (sender.origin !== origin || new URL(sender.url).origin !== origin ||
                sender.tab.url !== attempt.source.url || !await this.confirmsInlineRoute(attempt, sender.documentId) || attempt.host) {
                return { success: false };
            }
        }
        if (this.current !== attempt || attempt.host) return { success: false };
        attempt.trace?.('host-accepted');
        attempt.childFocused = attempt.page === SEARCH_PAGE && childFocused === true;
        attempt.host = sender.documentId;
        this.covered = attempt;
        this.coverVersion = (this.coverVersion || 0) + 1;
        return {};
    }

    setPreviewHint(token, visible) {
        const attempt = this.current;
        if (attempt?.token !== token) return;
        attempt.previewHint = visible === true;
        this.send(attempt, 'previewHint', { documentId: attempt.keyDocument }, { visible: attempt.previewHint }).catch(() => {});
    }

    hasPreviewHint(token) {
        const attempt = this.current;
        return attempt?.token === token && attempt.previewHint === true;
    }

    async verifySearch(attempt, activating = false) {
        const live = await this.stillOnSource(attempt) && await this.available(attempt.source, SEARCH_PAGE);
        const valid = Boolean(live && this.current === attempt && attempt.visible);
        if (valid && activating) attempt.activating = true;
        return { valid };
    }

    async confirmDelete(attempt, draft) {
        const { query, urls } = draft ?? {};
        if (typeof query !== 'string' || query.length > 1000 || !Array.isArray(urls) || urls.length < 1 ||
            urls.length > 100 || urls.some(url => typeof url !== 'string')) return { accepted: false };
        const identity = historyDestinationIdentity(urls[0]);
        if (!identity || urls.some(url => historyDestinationIdentity(url) !== identity)) return { accepted: false };
        const accepted = await confirmQuickSwitcherDeletion(this.chrome, attempt.source, { query, urls },
            async () => (await this.verifySearch(attempt, true)).valid).catch(() => false);
        if (accepted) await this.close(attempt.token);
        else {
            attempt.activating = false;
            if (!(await this.verifySearch(attempt)).valid) await this.close(attempt.token);
        }
        return { accepted };
    }

    async acceptRenderer(attempt, sender) {
        if (!attempt.host || attempt.renderer || !this.isOverlayFrame(sender, attempt.page) || !await this.stillOnSource(attempt) ||
            this.current !== attempt || attempt.renderer) return;
        attempt.trace?.('renderer-accepted');
        attempt.renderer = sender.documentId;
        attempt.open = true;
        return attempt.page === SEARCH_PAGE
            ? { token: attempt.token, windowId: attempt.source.windowId }
            : { token: attempt.token };
    }
}
