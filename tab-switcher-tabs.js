export const TAB_FOCUS_TIMES = 'openTabFocusTimes';

export function usesOptionShortcut(commands) {
    const shortcut = commands.find(command => command.name === 'cycleOpenTabs')?.shortcut ?? '';
    return shortcut.includes('⌥') || /(?:^|\+)(?:Alt|Option)(?:\+|$)/i.test(shortcut);
}

export function tabLastViewed(tab, focusTimes) {
    const native = Number.isFinite(tab.lastAccessed) ? tab.lastAccessed : 0;
    const focused = focusTimes?.[tab.id];
    return Math.max(0, native, Number.isFinite(focused) ? focused : 0);
}

export function recentTabOrder(sourceId, focusTimes) {
    return (left, right) => Number(right.id === sourceId) - Number(left.id === sourceId) ||
        tabLastViewed(right, focusTimes) - tabLastViewed(left, focusTimes) ||
        right.id - left.id;
}

export async function recentOpenTabs(chromeApi, sourceTab, focusTimes = {}) {
    const [windows, times] = await Promise.all([
        chromeApi.windows.getAll({ windowTypes: ['normal'], populate: true }), focusTimes,
    ]);
    const incognito = Boolean(sourceTab.incognito);
    return windows
        .filter(window => window.type === 'normal' && Boolean(window.incognito) === incognito)
        .flatMap(window => window.tabs ?? [])
        .filter(tab => Number.isInteger(tab.id) && tab.id >= 0 && Boolean(tab.incognito) === incognito)
        .sort(recentTabOrder(sourceTab.id, times));
}

export async function focusOpenTab(chromeApi, tabId) {
    const tab = await chromeApi.tabs.update(tabId, { active: true });
    await chromeApi.windows.update(tab.windowId, { focused: true });
    return tab;
}

export async function activeSwitcherTab(chromeApi, source) {
    if (!Number.isInteger(source?.id) || !Number.isInteger(source.windowId)) return null;
    const window = await chromeApi.windows.get(source.windowId, { populate: true }).catch(() => null);
    if (!window?.focused || window.type !== 'normal' || Boolean(window.incognito) !== Boolean(source.incognito)) return null;
    return window.tabs?.find(tab => tab.active && tab.id === source.id && tab.windowId === source.windowId &&
        Boolean(tab.incognito) === Boolean(source.incognito) && tab.pendingUrl === source.pendingUrl) ?? null;
}

export async function activeSwitcherSource(chromeApi, source) {
    const tab = await activeSwitcherTab(chromeApi, source);
    return tab && tab.url === source.url ? tab : null;
}

function tabAddress(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        return '';
    }

    switch (url.protocol) {
        case 'blob:': {
            const origin = url.origin === 'null' ? '' : new URL(url.origin).host;
            return origin ? `Embedded document · ${origin}` : 'Embedded document';
        }
        case 'data:':
        case 'filesystem:':
            return 'Embedded document';
        case 'javascript:':
            return 'JavaScript URL';
        case 'view-source:':
            return 'Page source';
        case 'file:':
            return 'Local file';
        case 'http:':
        case 'https:':
            return url.host + (url.pathname === '/' ? '' : url.pathname);
        case 'chrome-extension:':
            return 'Browser extension';
        default:
            return url.host ? `${url.protocol}//${url.host}` : 'Browser page';
    }
}

export function describeOpenTab(tab) {
    const url = tab.url || tab.pendingUrl || '';
    const address = tabAddress(url);
    const title = tab.title?.trim();
    if (title && title !== url && !/^(?:blob|data|filesystem|javascript|view-source):/i.test(title)) {
        return { title, address };
    }
    return { title: address || 'Untitled tab', address: '' };
}
