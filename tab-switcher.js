import { hasLiveToolbar, openPickerToolbar } from './picker-toolbar.js';
import { startDeveloperTrace } from './developer-diagnostics.js';
import { isTrustedExtensionMessage } from './message-security.js';
import { activeSwitcherSource, focusOpenTab, recentOpenTabs, TAB_FOCUS_TIMES } from './tab-switcher-tabs.js';
import { TAB_PREVIEW_HINT_DISMISSED } from './tab-switcher-preview-settings.js';
import { TAB_SWITCHER_CAPTURE_ON_VISIT } from './tab-switcher-previews.js';
import { recentTabsPopupSize } from './tab-switcher-layout.js';

export const TAB_SWITCHER_SESSION = 'openTabSwitcher';
export const TAB_SWITCHER_PAGE = 'tab-switcher.html';
export const TAB_SWITCHER_LIMIT = 5;
const PRIVATE_BURST_MS = 800;

export class TabSwitcher {
    constructor(chromeApi, previews, overlay) {
        this.chrome = chromeApi;
        this.previews = previews;
        this.overlay = overlay;
        this.privateCycle = null;
        this.popupOpenedAt = 0;
        this.pending = Promise.resolve();
    }

    run(operation) {
        const result = this.pending.then(operation);
        this.pending = result.catch(() => {});
        return result;
    }

    async session() {
        const stored = await this.chrome.storage.session.get(TAB_SWITCHER_SESSION);
        return stored[TAB_SWITCHER_SESSION];
    }

    save(session) {
        return this.chrome.storage.session.set({ [TAB_SWITCHER_SESSION]: session });
    }

    clear() {
        return this.chrome.storage.session.remove(TAB_SWITCHER_SESSION);
    }

    async tabFocusTimes() {
        const stored = await this.chrome.storage.session.get(TAB_FOCUS_TIMES);
        return stored[TAB_FOCUS_TIMES] ?? {};
    }

    pickerPage() {
        // runtime.getURL(path) can use the dynamic origin reserved for web-accessible frames.
        return `chrome-extension://${this.chrome.runtime.id}/${TAB_SWITCHER_PAGE}`;
    }

    pageUrl(token = '') {
        return `${this.pickerPage()}#${token}`;
    }

    fullscreenUrl(session) {
        return `${this.pickerPage()}?surface=${session.surface}&invocation=${session.token}`;
    }

    async fullscreenPickerActive(session, documentId) {
        const source = await this.chrome.windows.get(session.originWindowId, { populate: true }).catch(() => null);
        if (source?.type !== 'normal' || source.incognito) return false;
        const active = source.tabs?.find(tab => tab.active);
        const url = this.fullscreenUrl(session);
        if (session.surface === 'toolbar') {
            return active?.id === session.originId && hasLiveToolbar(this.chrome, source, url, documentId);
        }
        return source.focused && active && active.id === session.pickerTabId && (active.pendingUrl ?? active.url) === url;
    }

    invoke(tab, pressedAt = Date.now()) {
        if (tab?.incognito === false && !this.overlay?.isOnTab(tab.id) && /^https?:\/\//i.test(tab.url)) {
            try {
                // Start the best-effort foreground capture before reading the
                // candidate list. Preview work must not delay picker focus.
                this.previews?.capture(tab)?.catch(() => {});
            } catch {
                // Tabs remain switchable when the browser rejects capture.
            }
        }
        return this.run(async () => {
            const source = tab ?? (await this.chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
            if (!source) return;
            const trace = startDeveloperTrace('recent-tabs', source);
            trace?.('invoked');
            const session = await this.session();
            if (session?.surface === 'overlay' && session.originId === source.id && this.overlay?.isOnTab(source.id)) {
                trace?.('existing-picker-advanced');
                await this.move(session, 1);
                return;
            }
            const fullscreenPicker = session?.surface === 'toolbar' || session?.surface === 'tab';
            if (fullscreenPicker && source.windowId === session.originWindowId &&
                (source.id === session.originId || source.id === session.pickerTabId) &&
                await this.fullscreenPickerActive(session)) {
                trace?.('existing-picker-advanced');
                await this.move(session, 1);
                return;
            }
            if (session && !session.surface) {
                // Chrome may still dispatch a shortcut repeat to the original tab
                // during the focus transfer to the standalone picker.
                const pickerTab = [source.url, source.pendingUrl].includes(this.pageUrl(session.token));
                if (pickerTab || (session.originId === source.id &&
                    (pressedAt <= this.popupOpenedAt || (await this.findPopup(session))?.focused))) {
                    trace?.('existing-picker-advanced');
                    await this.move(session, 1);
                    return;
                }
            }
            if (session) await this.finish(session);

            const tabs = await recentOpenTabs(this.chrome, source, this.tabFocusTimes());
            if (tabs[0]?.id !== source.id) {
                trace?.('source-changed');
                return;
            }
            if (source.incognito) {
                await this.switchPrivate(source, tabs, pressedAt);
                return;
            }
            this.privateCycle = null;
            const tabIds = tabs.slice(0, TAB_SWITCHER_LIMIT).map(tab => tab.id);
            if (tabIds.length < 2) {
                trace?.('no-other-tabs');
                return;
            }
            await this.open(tabIds, tabs[0].windowId, source, pressedAt, trace);
        });
    }

    async switchPrivate(source, tabs, pressedAt) {
        const previous = this.privateCycle;
        this.privateCycle = null;
        const visibleIds = tabs.map(tab => tab.id);
        let tabIds = visibleIds.slice(0, TAB_SWITCHER_LIMIT);
        let index = 0;
        if (previous && pressedAt <= previous.expiresAt &&
            (previous.targetId === source.id ||
                (previous.beforeId === source.id && pressedAt <= previous.focusedAt))) {
            const live = new Set(visibleIds);
            const remaining = previous.tabIds.filter(id => live.has(id));
            if (remaining.includes(previous.targetId)) {
                tabIds = remaining;
                index = tabIds.indexOf(previous.targetId);
            }
        }
        if (tabIds.length < 2) return;
        const targetId = tabIds[(index + 1) % tabIds.length];
        const touched = await focusOpenTab(this.chrome, targetId);
        this.privateCycle = {
            beforeId: tabIds[index],
            targetId,
            targetWindowId: touched.windowId,
            tabIds,
            expiresAt: pressedAt + PRIVATE_BURST_MS,
            focusedAt: Date.now(),
        };
    }

    tabActivated({ tabId, windowId }) {
        if (this.privateCycle && this.privateCycle.targetWindowId === windowId && this.privateCycle.targetId !== tabId) {
            this.privateCycle = null;
        }
        return this.run(() => this.dismissInactivePickerTab({ tabId, windowId }));
    }

    async dismissInactivePickerTab({ tabId, windowId }) {
        const session = await this.session();
        if (session?.surface !== 'tab' || session.originWindowId !== windowId || session.pickerTabId === tabId) return;
        const window = await this.chrome.windows.get(windowId, { populate: true }).catch(() => null);
        if (window?.tabs?.some(tab => tab.id === tabId && tab.active)) await this.finish(session);
    }

    windowFocused(windowId, focusedAt = Date.now()) {
        if (windowId < 0) return Promise.resolve();
        if (this.privateCycle && this.privateCycle.targetWindowId !== windowId) {
            this.privateCycle = null;
        }
        return this.run(async () => {
            const window = await this.chrome.windows.get(windowId, { populate: true }).catch(() => null);
            if (window?.type !== 'normal' || !window.focused) return;
            const active = window.tabs?.find(tab => tab.active);
            if (Number.isInteger(active?.id) && active.id >= 0) {
                // Moving between windows can leave the selected tab's native
                // lastAccessed unchanged. Retain only IDs and focus times.
                const times = await this.tabFocusTimes();
                times[active.id] = focusedAt;
                await this.chrome.storage.session.set({ [TAB_FOCUS_TIMES]: times });
            }
            const session = await this.session();
            if (!session || (session.surface !== 'overlay' && focusedAt <= this.popupOpenedAt)) return;
            if (!session.surface || session.originWindowId !== windowId) await this.finish(session);
        });
    }

    async open(tabIds, windowId, source, pressedAt, trace) {
        const session = {
            token: crypto.randomUUID(),
            originId: tabIds[0],
            originWindowId: windowId,
            tabIds,
            selectedId: tabIds[1],
            incognito: false,
        };
        let verifyFallback;
        if (this.overlay && source) {
            let prepared = false;
            const prepare = async verify => {
                verifyFallback = verify;
                await this.save({ ...session, surface: 'overlay' });
                prepared = true;
            };
            const opened = await this.overlay.open(source, session.token, pressedAt, prepare, trace).catch(() => {
                trace?.('overlay-error');
                return false;
            });
            if (opened === true) return;
            if (!await activeSwitcherSource(this.chrome, source)) {
                trace?.('source-changed');
                if (prepared) await this.clear();
                return;
            }
            if (opened === 'released') {
                if (!await this.canOpenFallback(verifyFallback, trace)) return;
                trace?.('released-before-fallback');
                return this.finish({ ...session, surface: 'overlay' }, session.selectedId);
            }
        }
        const window = await this.chrome.windows.get(session.originWindowId).catch(() => null);
        if (window?.type !== 'normal') {
            trace?.('source-changed');
            return this.clear();
        }
        if (window.state === 'fullscreen') {
            try {
                await this.openFullscreen(session, source, trace, verifyFallback);
            } catch (error) {
                trace?.('popup-failed');
                await this.clear();
                throw error;
            }
            return;
        }
        await this.openPopup(session, window, trace, verifyFallback);
    }

    async canOpenFallback(verifyFallback, trace) {
        if (!verifyFallback || await verifyFallback()) return true;
        trace?.('source-changed');
        await this.clear();
        return false;
    }

    async openFullscreen(session, source, trace, verifyFallback) {
        trace?.('fullscreen-fallback');
        if (!await activeSwitcherSource(this.chrome, source)) {
            trace?.('source-changed');
            return this.clear();
        }
        const toolbar = { ...session, surface: 'toolbar' };
        await this.save(toolbar);
        if (await openPickerToolbar(this.chrome, source.id, source.windowId, this.fullscreenUrl(toolbar), verifyFallback)) {
            trace?.('toolbar-opened');
            return;
        }

        trace?.('toolbar-unavailable');
        if (!await activeSwitcherSource(this.chrome, source)) {
            trace?.('source-changed');
            return this.clear();
        }
        if (!await this.canOpenFallback(verifyFallback, trace)) return;
        const fallback = { ...session, surface: 'tab' };
        const tab = await this.chrome.tabs.create({ windowId: source.windowId, openerTabId: source.id,
            active: true, url: this.fullscreenUrl(fallback) });
        try {
            await this.save({ ...fallback, pickerTabId: tab.id });
            trace?.('picker-tab-opened');
        } catch (error) {
            await this.closePickerTab({ ...fallback, pickerTabId: tab.id });
            throw error;
        }
    }

    async openPopup(session, window, trace, verifyFallback) {
        try {
            await this.save(session);
            if (!await this.canOpenFallback(verifyFallback, trace)) return;
            trace?.('popup-requested');
            const { width, height } = recentTabsPopupSize(session.tabIds.length, window);
            const options = {
                url: this.pageUrl(session.token), type: 'popup', focused: true,
                incognito: session.incognito, width, height,
            };
            try {
                await this.chrome.windows.create({
                    ...options,
                    left: (window.left ?? 0) + Math.round(((window.width ?? width) - width) / 2),
                    top: (window.top ?? 0) + Math.round(((window.height ?? height) - height) / 2),
                });
            } catch (error) {
                if (!/bounds.*visible screen space/i.test(error.message)) throw error;
                if (!await this.canOpenFallback(verifyFallback, trace)) return;
                trace?.('popup-bounds-retry');
                await this.chrome.windows.create(options);
            }
            this.popupOpenedAt = Date.now();
            trace?.('popup-opened');
        } catch (error) {
            trace?.('popup-failed');
            await this.finish(session);
            throw error;
        }
    }

    receive(message, sender) {
        if (message?.type !== TAB_SWITCHER_SESSION) return;
        const popupSender = isTrustedExtensionMessage(message, sender, this.chrome) &&
            (sender.url?.startsWith(this.pageUrl()) || sender.url?.startsWith(`${this.pickerPage()}?surface=`));
        if (!popupSender && !this.overlay?.isOverlayFrame(sender)) return;
        if (message.action === 'previews') return this.previewResponse(sender);
        return this.run(async () => {
            const session = await this.session();
            // Chrome has already removed the native POPUP context when a clicked-away
            // toolbar reports pagehide. That message may only discard its own session.
            if (message.action === 'closed' && session?.surface === 'toolbar' && this.toolbarSender(session, sender)) {
                return this.clear();
            }
            if (!await this.isCurrentPicker(session, sender)) return;
            switch (message.action) {
                case 'authorize': return { authorized: true };
                case 'next': return this.move(session, 1);
                case 'previous': return this.move(session, -1);
                case 'cancel': return this.finish(session, session.surface === 'toolbar' ? undefined : session.originId);
                case 'previewSettings': return this.openPreviewSettings(session);
                case 'inlinePreviewHint':
                    if (session.surface === 'overlay') this.overlay?.setPreviewHint(session.token, message.visible);
                    return;
                case 'commit': {
                    const target = message.tabId ?? session.selectedId;
                    if (session.tabIds.includes(target)) return this.finish(session, target);
                    break;
                }
            }
        });
    }

    toolbarSender(session, sender) {
        return !sender.tab && sender.url === this.fullscreenUrl(session) &&
            sender.origin === `chrome-extension://${this.chrome.runtime.id}` &&
            (sender.frameId === undefined || sender.frameId === 0) &&
            (sender.documentLifecycle === undefined || sender.documentLifecycle === 'active');
    }

    async isCurrentPicker(session, sender) {
        if (session?.surface === 'toolbar') {
            return this.toolbarSender(session, sender) && this.fullscreenPickerActive(session, sender.documentId);
        }
        if (session?.surface === 'tab') {
            return sender.frameId === 0 && sender.documentLifecycle === 'active' && sender.tab &&
                !sender.tab.incognito && sender.tab.id === session.pickerTabId &&
                sender.tab.windowId === session.originWindowId && sender.url === this.fullscreenUrl(session) &&
                this.fullscreenPickerActive(session);
        }
        if (session?.surface === 'overlay') return this.overlay?.authorizes(session, sender);
        return session && sender.tab && (sender.frameId === undefined || sender.frameId === 0) &&
            Boolean(sender.tab.incognito) === session.incognito && sender.url === this.pageUrl(session.token);
    }

    inlineInput(token, action) {
        return this.run(async () => {
            const session = await this.session();
            if (session?.surface !== 'overlay' || session.token !== token || !await this.overlay?.ownsGesture(token)) return;
            if (action === 'commit') await this.finish(session, session.selectedId);
            else if (action === 'cancel') await this.finish(session);
            else if (action === 'next' || action === 'previous') await this.move(session, action === 'next' ? 1 : -1);
            else if (this.overlay?.hasPreviewHint(token)) {
                if (action === 'previewSettings') await this.openPreviewSettings(session);
                if (action === 'dismissPreviewHint') await this.chrome.storage.local.set({ [TAB_PREVIEW_HINT_DISMISSED]: true });
            }
        });
    }

    inlineLost(token) {
        return this.run(async () => {
            const session = await this.session();
            if (session?.surface !== 'overlay' || session.token !== token) return;
            await this.finish(session);
        });
    }

    async openPreviewSettings(session) {
        const window = await this.chrome.windows.get(session.originWindowId);
        if (window?.type !== 'normal' || window.incognito || session.incognito) {
            throw new Error('Cannot open preview settings in the original window.');
        }
        await this.chrome.tabs.create({
            windowId: window.id,
            url: this.chrome.runtime.getURL(`options.html#${TAB_SWITCHER_CAPTURE_ON_VISIT}`),
            active: true,
        });
        try {
            await this.chrome.windows.update(window.id, { focused: true });
        } finally {
            await this.finish(session);
        }
    }

    async previewResponse(sender) {
        const session = await this.session();
        if (!await this.isCurrentPicker(session, sender)) return;
        const previews = await this.previews?.get(session.tabIds);
        return { previews: previews ?? {} };
    }

    move(session, direction) {
        const index = session.tabIds.indexOf(session.selectedId);
        const count = session.tabIds.length;
        const selectedId = session.tabIds[(index + direction + count) % count];
        return this.save({ ...session, selectedId });
    }

    async closePickerTab(session) {
        const tab = await this.chrome.tabs.get(session.pickerTabId).catch(() => null);
        if (tab && !tab.incognito && tab.windowId === session.originWindowId &&
            (tab.pendingUrl ?? tab.url) === this.fullscreenUrl(session)) await this.chrome.tabs.remove(tab.id);
    }

    async finish(session, tabId) {
        try {
            if (Number.isInteger(tabId)) {
                const tab = await this.chrome.tabs.get(tabId).catch(() => null);
                if (tab && Boolean(tab.incognito) === session.incognito) await focusOpenTab(this.chrome, tab.id);
            }
        } finally {
            if (session.surface === 'overlay') await this.overlay?.close(session.token);
            else if (session.surface === 'tab') await this.closePickerTab(session);
            else if (!session.surface) {
                const popup = await this.findPopup(session);
                if (popup) await this.chrome.windows.remove(popup.id);
            }
            await this.clear();
        }
    }

    removeTab(tabId) {
        return this.run(async () => {
            const times = await this.tabFocusTimes();
            if (Object.hasOwn(times, tabId)) {
                delete times[tabId];
                await this.chrome.storage.session.set({ [TAB_FOCUS_TIMES]: times });
            }
            const session = await this.session();
            if (!session) return;
            if (session.surface === 'tab' && session.pickerTabId === tabId) return this.clear();
            if (!session.tabIds.includes(tabId)) return;
            if (session.surface && session.originId === tabId) {
                await this.finish(session);
                return;
            }
            const tabIds = session.tabIds.filter(id => id !== tabId);
            if (tabIds.length < 2) {
                await this.finish(session);
                return;
            }
            const selectedId = tabId === session.selectedId
                ? tabIds[session.tabIds.indexOf(tabId) % tabIds.length] : session.selectedId;
            await this.save({ ...session, tabIds, selectedId });
        });
    }

    async findPopup(session) {
        const url = this.pageUrl(session.token);
        const windows = await this.chrome.windows.getAll({ windowTypes: ['popup'], populate: true });
        return windows.find(window => window.type === 'popup' && Boolean(window.incognito) === session.incognito &&
            window.tabs?.some(tab => tab.url === url || tab.pendingUrl === url));
    }

    removeWindow(windowId) {
        return this.run(async () => {
            const session = await this.session();
            if (!session) return;
            if (session.surface === 'toolbar' || session.surface === 'tab') {
                if (session.originWindowId === windowId) await this.clear();
            } else if (!session.surface && !(await this.findPopup(session))) await this.clear();
        });
    }
}
