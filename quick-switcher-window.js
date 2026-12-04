import { startDeveloperTrace } from './developer-diagnostics.js';
import { activateBrowserResult } from './quick-switcher-search.js';
import { validPopupToken } from './popup-renderer.js';
import { activeSwitcherSource } from './tab-switcher-tabs.js';

const popupKey = incognito => incognito ? 'privateQuickSwitcherWindow' : 'quickSwitcherWindow';
const fullscreenKey = windowId => `fullscreenQuickSwitcher:${windowId}`;
const popupPage = chromeApi => `chrome-extension://${chromeApi.runtime.id}/quick-switcher.html`;
const popupUrl = (chromeApi, windowId, nonce) => `${popupPage(chromeApi)}?windowId=${windowId}&invocation=${nonce}`;

// Serialize toggles and bind a new palette before its renderer starts reading.
let pending = Promise.resolve();
let deletionPrompt;

export function forgetQuickSwitcherPrompt(windowId, chromeApi = globalThis.chrome) {
    chromeApi?.storage?.session?.remove?.(fullscreenKey(windowId)).catch(() => {});
    if (deletionPrompt?.popupId === windowId) deletionPrompt = undefined;
}

function rendererUrl(chromeApi, sender) {
    if (sender.id !== chromeApi.runtime.id || !sender.url?.startsWith(`${popupPage(chromeApi)}?`)) return null;
    if (sender.tab) {
        if (sender.documentLifecycle !== 'active' || sender.frameId !== 0) return null;
    } else if (sender.origin !== `chrome-extension://${chromeApi.runtime.id}` ||
        (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active') ||
        (sender.frameId !== undefined && sender.frameId !== 0)) return null;
    return new URL(sender.url);
}

async function hasLiveToolbar(chromeApi, source, url, documentId) {
    // A toolbar popup can own macOS keyboard focus while its parent window
    // reports focused:false. Chrome still tracks the last focused normal window.
    if (!source.focused) {
        const last = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
        if (last?.id !== source.id) return false;
    }
    const contexts = await chromeApi.runtime.getContexts({ contextTypes: ['POPUP'], documentUrls: [url] });
    return contexts.some(ctx => ctx.contextType === 'POPUP' && ctx.frameId === 0 && ctx.documentId &&
        ctx.documentUrl === url && (!documentId || documentId === ctx.documentId) &&
        (ctx.windowId === -1 || ctx.windowId === source.id));
}

async function fullscreenBinding(chromeApi, sender, url) {
    const windowId = Number(url.searchParams.get('windowId'));
    const key = fullscreenKey(windowId);
    const { [key]: binding } = await chromeApi.storage.session.get(key);
    if (!validPopupToken(binding?.nonce) || sender.url !== popupUrl(chromeApi, windowId, binding.nonce)) return;
    const source = await chromeApi.windows.get(windowId, { populate: true }).catch(() => null);
    if (source?.type !== 'normal' || Boolean(source.incognito) !== binding.incognito) return;
    const active = source.tabs?.find(tab => tab.active);
    if (binding.surface === 'toolbar') {
        if (sender.tab || active?.id !== binding.originId) return;
        // Chrome may supply only id, url and origin for a toolbar sender. Resolve
        // its native view by the exact URL we assigned to this invocation.
        if (!await hasLiveToolbar(chromeApi, source, sender.url, sender.documentId)) return;
    } else if (binding.surface !== 'tab' || !source.focused || sender.frameId !== 0 || !sender.tab ||
        sender.tab.id !== binding.tabId || sender.tab.windowId !== windowId || sender.tab.incognito ||
        active?.id !== binding.tabId || active.pendingUrl || active.url !== sender.url) return;
    return { ...binding, windowId };
}

function takeDeletion(response, nonce) {
    if (!response.incognito && deletionPrompt?.nonce === nonce) {
        response.deletion = deletionPrompt.draft;
        deletionPrompt = undefined;
    }
    return response;
}

export async function authorizeQuickSwitcherWindow(chromeApi, sender) {
    const url = rendererUrl(chromeApi, sender);
    if (!url) return {};
    await pending;
    const binding = await fullscreenBinding(chromeApi, sender, url);
    if (binding) {
        const { windowId, incognito, surface, nonce } = binding;
        return takeDeletion({ windowId, incognito, surface }, nonce);
    }
    if (sender.frameId !== 0 || !sender.tab) return {};
    const incognito = Boolean(sender.tab.incognito);
    const key = popupKey(incognito);
    const [stored, window] = await Promise.all([
        chromeApi.storage.session.get(key), chromeApi.windows.get(sender.tab.windowId),
    ]);
    const state = stored[key];
    if (!validPopupToken(state?.nonce) || window.type !== 'popup' || state.popupId !== sender.tab.windowId ||
        sender.url !== popupUrl(chromeApi, state.windowId, state.nonce)) return {};
    return takeDeletion({ windowId: state.windowId, incognito }, state.nonce);
}

async function closePickerTab(chromeApi, binding, restore) {
    const tab = await chromeApi.tabs.get(binding.tabId).catch(() => null);
    if (!tab || tab.windowId !== binding.windowId || tab.pendingUrl ||
        tab.url !== popupUrl(chromeApi, binding.windowId, binding.nonce)) return;
    if (restore && tab.active) {
        const origin = await chromeApi.tabs.get(binding.originId).catch(() => null);
        if (origin?.windowId === tab.windowId) await chromeApi.tabs.update(origin.id, { active: true }).catch(() => {});
    }
    await chromeApi.tabs.remove(tab.id);
}

export async function handleFullscreenSearchAction(chromeApi, message, sender, spaceMessage) {
    const url = rendererUrl(chromeApi, sender);
    if (!url) return { handled: false };
    await pending;
    const binding = await fullscreenBinding(chromeApi, sender, url);
    if (!binding) return { handled: false };
    if (message.action === 'activate') {
        // The toolbar document disappears as soon as a different tab gains focus.
        await activateBrowserResult(message.item, { id: binding.windowId, incognito: binding.incognito,
            exact: true, originId: binding.originId }, message.newTab === true, chromeApi, spaceMessage);
    } else if (message.action !== 'dismiss') return { handled: false };
    if (binding.surface === 'tab') await closePickerTab(chromeApi, binding, message.action === 'dismiss');
    return { handled: true };
}

function run(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
}

function findPickerTab(chromeApi, window) {
    const page = popupPage(chromeApi);
    return window.tabs?.find(tab => tab.url === page || tab.url?.startsWith(`${page}?`));
}

async function findPopup(chromeApi, source) {
    // Leave other desktops alone when search belongs to a full-screen window.
    if (source.type === 'normal' && source.state === 'fullscreen') return null;
    const popups = await chromeApi.windows.getAll({ windowTypes: ['popup'], populate: true });
    return popups.find(window => Boolean(window.incognito) === Boolean(source.incognito) && findPickerTab(chromeApi, window));
}

async function openNative(chromeApi, source, existing, draft, trace) {
    trace?.('popup-requested');
    if (!source.incognito) deletionPrompt = undefined;
    const nonce = crypto.randomUUID();
    const url = popupUrl(chromeApi, source.id, nonce);
    if (existing) {
        // Refresh the renderer even when opening from the same window again.
        await chromeApi.tabs.update(findPickerTab(chromeApi, existing).id, { url });
    }

    const width = Math.min(640, source.width ?? 640);
    const height = Math.min(560, source.height ?? 560);
    const bounds = {
        width, height,
        left: (source.left ?? 0) + Math.round(((source.width ?? width) - width) / 2),
        top: (source.top ?? 0) + Math.round(((source.height ?? height) - height) / 2),
        focused: true,
    };
    const open = options => existing
        ? chromeApi.windows.update(existing.id, options)
        : chromeApi.windows.create({ url, type: 'popup', incognito: Boolean(source.incognito), ...options });
    let opened;
    try {
        opened = await open(bounds);
    } catch (error) {
        // A disconnected display or a virtual test screen can invalidate the bounds.
        if (!/bounds.*visible screen space/i.test(error.message)) throw error;
        trace?.('popup-bounds-retry');
        opened = await open({ width, height, focused: true });
    }
    const popupId = existing?.id ?? opened?.id;
    if (!Number.isInteger(popupId)) {
        trace?.('popup-failed');
        return false;
    }
    try {
        await chromeApi.storage.session.set({ [popupKey(source.incognito)]: { windowId: source.id, nonce, popupId } });
    } catch (error) {
        await chromeApi.windows.remove(popupId).catch(() => {});
        throw error;
    }
    trace?.(existing ? 'popup-reused' : 'popup-opened');
    if (draft) deletionPrompt = { nonce, draft, popupId };
    return true;
}

async function openFullscreen(chromeApi, source, active, draft, trace) {
    trace?.('fullscreen-fallback');
    if (!active || !source.focused) return false;
    const key = fullscreenKey(source.id);
    const nonce = crypto.randomUUID();
    const url = popupUrl(chromeApi, source.id, nonce);
    const binding = { originId: active.id, incognito: Boolean(source.incognito), nonce };
    let toolbarOpened = false;
    if (chromeApi.action?.openPopup) {
        await chromeApi.storage.session.set({ [key]: { ...binding, surface: 'toolbar' } });
        try {
            await chromeApi.action.setPopup({ tabId: active.id, popup: url });
            await chromeApi.action.openPopup({ windowId: source.id });
            toolbarOpened = true;
            trace?.('toolbar-opened');
        } catch {
            // Chrome 118–126 restricts openPopup to policy-installed extensions.
        } finally {
            await chromeApi.action.setPopup({ tabId: active.id, popup: '' }).catch(() => {});
        }
    }
    if (!toolbarOpened) {
        // Chrome prohibits extension tabs in a spanning extension's Incognito window.
        trace?.('toolbar-unavailable');
        if (source.incognito || !await activeSwitcherSource(chromeApi, active)) {
            trace?.('source-changed');
            return false;
        }
        const tab = await chromeApi.tabs.create({ windowId: source.id, openerTabId: active.id, active: true, url });
        try {
            await chromeApi.storage.session.set({ [key]: { ...binding, surface: 'tab', tabId: tab.id } });
        } catch (error) {
            await chromeApi.tabs.remove(tab.id).catch(() => {});
            throw error;
        }
        trace?.('picker-tab-opened');
    }
    if (draft) deletionPrompt = { nonce, draft, popupId: source.id };
    return true;
}

export function confirmQuickSwitcherDeletion(chromeApi, tab, draft, verify) {
    return run(async () => {
        const source = await chromeApi.windows.get(tab.windowId).catch(() => null);
        if (!source?.focused || source.incognito || source.type !== 'normal') return false;
        const existing = await findPopup(chromeApi, source);
        if (!await verify()) return false;
        const deletion = { ...draft, source: { id: tab.id, url: tab.url } };
        const trace = startDeveloperTrace('quick-switcher', tab);
        trace?.('deletion-confirmation-requested');
        if (source.state === 'fullscreen') return openFullscreen(chromeApi, source, tab, deletion, trace);
        return openNative(chromeApi, source, existing, deletion, trace);
    });
}

export function toggleQuickSwitcher(chromeApi = globalThis.chrome, sourceWindowId, overlay) {
    return run(async () => {
        let source;
        if (Number.isInteger(sourceWindowId) && sourceWindowId >= 0) {
            source = await chromeApi.windows.get(sourceWindowId, { populate: true }).catch(() => null);
        } else source = await chromeApi.windows.getLastFocused({ populate: true });
        if (!source) return false;
        const sourceTab = !source.incognito && source.tabs?.find(tab => tab.active);
        const trace = startDeveloperTrace('quick-switcher', sourceTab);
        trace?.('invoked');
        const existing = await findPopup(chromeApi, source);

        if (existing?.id === source.id) {
            await chromeApi.windows.remove(existing.id);
            trace?.('popup-closed');
            return true;
        }

        const key = fullscreenKey(source.id);
        const { [key]: binding } = source.type === 'normal' ? await chromeApi.storage.session.get(key) : {};
        if (binding?.surface === 'toolbar' && binding.incognito === Boolean(source.incognito) &&
            source.tabs?.some(tab => tab.active && tab.id === binding.originId) &&
            await hasLiveToolbar(chromeApi, source, popupUrl(chromeApi, source.id, binding.nonce))) {
            trace?.('toolbar-dismiss-requested');
            await chromeApi.runtime.sendMessage({ type: 'dismissSearchToolbar', windowId: source.id }).catch(() => {});
            return true;
        }
        if (source.type === 'normal' && source.focused === false) {
            const focused = await chromeApi.windows.getLastFocused({ populate: true });
            if (!focused?.focused || focused.id !== source.id) {
                trace?.('source-changed');
                return false;
            }
            source = focused;
        }
        const active = source.focused && source.type === 'normal' && source.tabs?.find(tab => tab.active);
        if (active && binding?.surface === 'tab') {
            const closesActivePicker = binding.tabId === active.id &&
                active.url === popupUrl(chromeApi, source.id, binding.nonce);
            await closePickerTab(chromeApi, { ...binding, windowId: source.id }, closesActivePicker);
            if (closesActivePicker) {
                trace?.('picker-tab-closed');
                return true;
            }
        }
        if (overlay && active) {
            if (await overlay.openSearch(active, trace).catch(() => {
                trace?.('overlay-error');
                return false;
            })) {
                if (existing) await chromeApi.windows.remove(existing.id).catch(() => {});
                return true;
            }
            if (!await activeSwitcherSource(chromeApi, active)) {
                trace?.('source-changed');
                return false;
            }
        }

        try {
            if (source.type === 'normal' && source.state === 'fullscreen') {
                return await openFullscreen(chromeApi, source, active, undefined, trace);
            }
            return await openNative(chromeApi, source, existing, undefined, trace);
        } catch (error) {
            trace?.('picker-open-failed');
            throw error;
        }
    });
}
