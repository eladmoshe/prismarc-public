import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPickerToolbar } from '../../picker-toolbar.js';
import { authorizeQuickSwitcherWindow, confirmQuickSwitcherDeletion, forgetQuickSwitcherPrompt, handleFullscreenSearchAction,
    toggleQuickSwitcher } from '../../quick-switcher-window.js';

function fixture() {
    let source = { id: 1, left: -1440, top: 60, width: 1440, height: 900 };
    let popups = [];
    const stored = {};
    const calls = [];
    const page = 'chrome-extension://arcify/quick-switcher.html';
    const url = `${page}?windowId=1`;
    const api = {
        runtime: { id: 'arcify' },
        storage: { session: { get: async key => ({ [key]: stored[key] }), set: async changes => Object.assign(stored, changes) } },
        tabs: { update: async (id, options) => { calls.push(['tab-update', id, options]); } },
        windows: {
            getLastFocused: async () => source,
            get: async id => [source, ...popups].find(window => window.id === id),
            getAll: async () => popups,
            create: async options => { calls.push(['create', options]); return { id: 77, type: 'popup' }; },
            update: async (id, options) => { calls.push(['update', id, options]); },
            remove: async id => { calls.push(['remove', id]); },
        },
    };
    return { api, calls, setSource: value => { source = value; },
        setPopups: value => { popups = value; }, url, page, stored };
}

function fullscreenFixture(incognito = false) {
    const f = fixture();
    const tab = { id: 32, windowId: 1, url: 'chrome://settings/', active: true, incognito };
    const source = { id: 1, type: 'normal', state: 'fullscreen', focused: true, incognito, tabs: [tab] };
    f.setSource(source);
    let popupUrl, nextTabId = 78;
    f.api.action = {
        setPopup: async options => {
            f.calls.push(['set-popup', options]);
            if (options.popup) popupUrl = new URL(options.popup, f.page).href;
        },
        openPopup: async options => { f.calls.push(['open-popup', options]); },
    };
    f.api.runtime.getURL = path => new URL(path, f.page).href;
    f.api.runtime.getContexts = async filter => {
        const context = { contextType: 'POPUP', documentId: 'toolbar-document', documentUrl: popupUrl,
            frameId: 0, tabId: -1, windowId: -1, incognito: false };
        return (!filter.contextTypes || filter.contextTypes.includes(context.contextType)) &&
            (!filter.documentIds || filter.documentIds.includes(context.documentId)) &&
            (!filter.documentUrls || filter.documentUrls.includes(context.documentUrl)) ? [context] : [];
    };
    f.api.tabs.get = async id => source.tabs.find(candidate => candidate.id === id);
    f.api.tabs.remove = async id => { f.calls.push(['tab-remove', id]); };
    f.api.tabs.create = async options => {
        f.calls.push(['tab-create', options]);
        const created = { ...options, url: new URL(options.url, f.page).href, id: nextTabId++, incognito };
        for (const other of source.tabs) other.active = false;
        source.tabs.push(created);
        return created;
    };
    // A Chrome toolbar view reports its origin and URL, without top-frame tab metadata.
    const toolbarSender = () => ({ id: f.api.runtime.id, origin: 'chrome-extension://arcify', url: popupUrl });
    return { ...f, tab, source, toolbarSender };
}

test('full-screen search uses a compact toolbar popup in the source window even with another palette open', async () => {
    const f = fullscreenFixture();
    f.setPopups([{ id: 44, type: 'popup', tabs: [{ id: 101, url: f.url }] }]);
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id, { openSearch: async () => false }), true);
    const actions = f.calls.filter(([name]) => ['set-popup', 'open-popup'].includes(name));
    assert.deepEqual(actions.map(([name]) => name), ['set-popup', 'open-popup', 'set-popup']);
    assert.equal(actions[0][1].tabId, f.tab.id);
    assert.deepEqual(actions[1][1], { windowId: f.source.id });
    assert.deepEqual(actions[2][1], { tabId: f.tab.id, popup: '' });
    assert.ok(!f.calls.some(([name]) => ['tab-create', 'create', 'update', 'tab-update'].includes(name)));
    const sender = f.toolbarSender();
    assert.equal((await authorizeQuickSwitcherWindow(f.api, sender)).windowId, f.source.id);
    for (const change of [{ url: f.url }, { origin: 'https://source.test' }, { documentLifecycle: 'cached' },
        { documentId: 'another-document' }]) {
        assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, { ...sender, ...change }), {});
    }
    f.api.runtime.getContexts = async () => [];
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), {});
});

test('overlapping picker requests open their own document and restore the sidebar action', async () => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const opened = [];
    let configured;
    const api = { action: {
        async setPopup({ popup }) { configured = popup; },
        async openPopup() {
            if (configured === 'quick-switcher.html') {
                entered.resolve();
                await resume.promise;
            }
            opened.push(configured);
        },
    } };
    const search = openPickerToolbar(api, 1, 2, 'quick-switcher.html');
    await entered.promise;
    const recent = openPickerToolbar(api, 1, 2, 'tab-switcher.html');
    resume.resolve();
    assert.deepEqual(await Promise.all([search, recent]), [true, true]);
    assert.deepEqual(opened, ['quick-switcher.html', 'tab-switcher.html']);
    assert.equal(configured, '');
});

test('full-screen search keeps the permitted page overlay first', async () => {
    const f = fullscreenFixture();
    f.tab.url = 'https://source.test/';
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id, { async openSearch(tab) {
        assert.equal(tab, f.tab);
        return true;
    } }), true);
    assert.deepEqual(f.calls, []);
});

test('the macOS toolbar panel can take focus from its full-screen window and activate the chosen result', async () => {
    const f = fullscreenFixture();
    await toggleQuickSwitcher(f.api, f.source.id);
    f.source.focused = false;
    const sender = f.toolbarSender();
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), { windowId: f.source.id, incognito: false, surface: 'toolbar' });
    const before = f.calls.length;
    const url = 'https://destination.test/';
    assert.deepEqual(await handleFullscreenSearchAction(f.api, { action: 'activate', item: { url }, newTab: true }, sender),
        { handled: true });
    assert.deepEqual(f.calls.slice(before), [
        ['tab-create', { url, windowId: f.source.id, active: true, openerTabId: f.tab.id }],
        ['update', f.source.id, { focused: true }],
    ]);
});

test('toolbar panel focus still requires the original window, active tab, and live popup', async () => {
    const f = fullscreenFixture();
    await toggleQuickSwitcher(f.api, f.source.id);
    f.source.focused = false;
    const sender = f.toolbarSender();
    const before = f.calls.length;
    const action = { action: 'activate', newTab: true, item: { url: 'https://destination.test/' } };
    const lastFocused = f.api.windows.getLastFocused;
    f.api.windows.getLastFocused = async () => ({ id: 7, type: 'normal', focused: true });
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), {});
    assert.deepEqual(await handleFullscreenSearchAction(f.api, action, sender), { handled: false });
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id), false);
    f.api.windows.getLastFocused = lastFocused;
    f.tab.active = false;
    f.source.tabs.push({ ...f.tab, id: 42, active: true });
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), {});
    f.source.tabs.pop();
    f.tab.active = true;
    f.api.runtime.getContexts = async () => [];
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), {});
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id), false);
    assert.deepEqual(f.calls.slice(before), []);
});

test('repeating the shortcut dismisses the live toolbar search without opening another picker', async () => {
    for (const focused of [true, false]) {
        const f = fullscreenFixture();
        f.api.runtime.sendMessage = async message => { f.calls.push(['message', message]); };
        assert.equal(await toggleQuickSwitcher(f.api, f.source.id), true);
        const opened = f.calls.length;
        f.source.focused = focused;
        assert.equal(await toggleQuickSwitcher(f.api, f.source.id), true);
        assert.deepEqual(f.calls.slice(opened), [['message', { type: 'dismissSearchToolbar', windowId: f.source.id }]]);
    }
});

test('the toolbar search takes its private browsing scope from the full-screen invoking tab', async () => {
    const f = fullscreenFixture(true);
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id), true);
    const result = await authorizeQuickSwitcherWindow(f.api, f.toolbarSender());
    assert.equal(result.windowId, f.source.id);
    assert.equal(result.incognito, true);
});

test('an unavailable toolbar cannot open an Incognito search in a regular browsing tab', async () => {
    const f = fullscreenFixture(true);
    delete f.api.action.openPopup;
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id), false);
    assert.deepEqual(f.calls, []);
});

test('when Chrome declines the toolbar popup, only the picker tab created in the full-screen window can load search', async () => {
    const f = fullscreenFixture();
    f.api.action.openPopup = async () => { throw new Error('Toolbar popup unavailable'); };
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id), true);
    const picker = f.source.tabs.find(candidate => candidate.id !== f.tab.id);
    assert.equal(picker.windowId, f.source.id);
    assert.equal(picker.active, true);
    assert.ok(!f.calls.some(([name]) => ['create', 'update'].includes(name)));
    assert.ok(f.calls.some(([name, options]) => name === 'set-popup' && options.popup === ''));
    const sender = { id: f.api.runtime.id, documentId: 'picker-document', documentLifecycle: 'active',
        frameId: 0, url: picker.url, tab: picker };
    f.source.focused = false;
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), {});
    assert.deepEqual(await handleFullscreenSearchAction(f.api, { action: 'dismiss' }, sender), { handled: false });
    f.source.focused = true;
    assert.equal((await authorizeQuickSwitcherWindow(f.api, sender)).windowId, f.source.id);
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, { ...sender, tab: { ...picker, id: 90 } }), {});
    assert.deepEqual(await handleFullscreenSearchAction(f.api, { action: 'dismiss' }, sender), { handled: true });
    assert.deepEqual(f.calls.slice(-2), [['tab-update', f.tab.id, { active: true }], ['tab-remove', picker.id]]);
});

test('a new result opened from the fallback tab belongs to the original tab and keeps focus', async () => {
    const f = fullscreenFixture();
    delete f.api.action.openPopup;
    await toggleQuickSwitcher(f.api, f.source.id);
    const picker = f.source.tabs.find(tab => tab.active);
    const sender = { id: f.api.runtime.id, documentLifecycle: 'active', frameId: 0, url: picker.url, tab: picker };
    const url = 'https://destination.test/';
    const before = f.calls.length;
    assert.deepEqual(await handleFullscreenSearchAction(f.api, { action: 'activate', newTab: true, item: { url } }, sender),
        { handled: true });
    assert.deepEqual(f.calls.slice(before), [
        ['tab-create', { url, windowId: f.source.id, active: true, openerTabId: f.tab.id }],
        ['update', f.source.id, { focused: true }], ['tab-remove', picker.id],
    ]);
});

test('a failed toolbar open cannot pull the user back after they switch tabs', async () => {
    const f = fullscreenFixture();
    f.api.action.openPopup = async () => {
        f.tab.active = false;
        f.source.tabs.push({ ...f.tab, active: true, id: 42, url: 'https://next.test/' });
        throw new Error('The invoking tab is no longer active');
    };
    assert.equal(await toggleQuickSwitcher(f.api, f.source.id), false);
    assert.ok(!f.calls.some(([name]) => ['tab-create', 'create', 'update'].includes(name)));
});

test('palette opens centered on the invoking Chrome window, including negative monitor coordinates', async () => {
    const { api, calls, url, stored } = fixture();
    assert.equal(await toggleQuickSwitcher(api), true);
    assert.match(stored.quickSwitcherWindow.nonce, /^[a-f0-9-]{36}$/);
    assert.equal(stored.quickSwitcherWindow.popupId, 77);
    assert.deepEqual(calls, [['create', { url: `${url}&invocation=${stored.quickSwitcherWindow.nonce}`, type: 'popup', incognito: false, width: 640, height: 560,
        left: -1040, top: 230, focused: true }]]);
});

test('existing palette is reused after a worker restart and unrelated popup URLs are ignored', async () => {
    const f = fixture();
    f.setPopups([{ id: 40, tabs: [{ id: 100, url: `${f.page}.other` }] }, { id: 41, tabs: [{ id: 101, url: f.url }] }]);
    await toggleQuickSwitcher(f.api);
    assert.deepEqual(f.calls[0], ['tab-update', 101, { url: `${f.url}&invocation=${f.stored.quickSwitcherWindow.nonce}` }]);
    assert.equal(f.calls[1][0], 'update');
    assert.equal(f.calls[1][1], 41);
    assert.equal(f.calls[1][2].focused, true);
    assert.equal(f.stored.quickSwitcherWindow.popupId, 41);
    f.setSource({ id: 41 });
    assert.equal(await toggleQuickSwitcher(f.api), true);
    assert.deepEqual(f.calls[2], ['remove', 41]);
});

test('rapid shortcut events serialize creation and the following toggle closes the same palette', async () => {
    const f = fixture();
    f.api.windows.create = async options => {
        await new Promise(resolve => setTimeout(resolve, 5));
        f.calls.push(['create', options]);
        const popup = { id: 42, tabs: [{ url: f.url }] };
        f.setSource(popup);
        f.setPopups([popup]);
    };
    await Promise.all([toggleQuickSwitcher(f.api), toggleQuickSwitcher(f.api)]);
    assert.deepEqual(f.calls.map(call => call[0]), ['create', 'remove']);
    assert.equal(f.calls[1][1], 42);
});

test('a failed window operation does not disable the next shortcut', async () => {
    const f = fixture();
    const create = f.api.windows.create;
    f.api.windows.create = async () => { throw new Error('Window closed during shortcut'); };
    await assert.rejects(toggleQuickSwitcher(f.api), /Window closed/);
    f.api.windows.create = create;
    await toggleQuickSwitcher(f.api);
    assert.equal(f.calls[0][0], 'create');
});

test('a failed renderer binding removes its empty popup and does not disable the next shortcut', async () => {
    const f = fixture();
    const set = f.api.storage.session.set;
    f.api.storage.session.set = async () => { throw new Error('Session storage unavailable'); };
    await assert.rejects(toggleQuickSwitcher(f.api), /Session storage unavailable/);
    assert.deepEqual(f.calls.map(call => call[0]), ['create', 'remove']);
    assert.deepEqual(f.calls[1], ['remove', 77]);
    f.api.storage.session.set = set;
    await toggleQuickSwitcher(f.api);
    assert.equal(f.calls[2][0], 'create');
});

test('offscreen coordinates fall back to Chrome placement without weakening unrelated error handling', async () => {
    const f = fixture();
    f.api.windows.create = async options => {
        f.calls.push(options);
        if ('left' in options) throw new Error('Invalid value for bounds. Bounds must be at least 50% within visible screen space.');
    };
    await toggleQuickSwitcher(f.api);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].left, undefined);
    assert.equal(f.calls[1].top, undefined);
    assert.equal(new URL(f.calls[1].url).searchParams.get('windowId'), '1');
    assert.equal(f.calls[1].focused, true);
});

test('an explicit invoking window wins over stale global focus when opening from a sidebar', async () => {
    const f = fixture();
    f.api.windows.get = async id => ({ id, left: 0, top: 0, width: 800, height: 600 });
    await toggleQuickSwitcher(f.api, 9);
    assert.equal(new URL(f.calls[0][1].url).searchParams.get('windowId'), '9');
    assert.equal(f.calls[0][1].left, 80);
});

test('only the created native window and exact renderer URL can load the search', async () => {
    const f = fixture();
    await toggleQuickSwitcher(f.api);
    f.setPopups([{ id: 77, type: 'popup' }, { id: 88, type: 'popup' }]);
    const sender = { id: 'arcify', tab: { windowId: 77 }, frameId: 0, documentLifecycle: 'active', url: f.calls[0][1].url };
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), { windowId: 1, incognito: false });
    for (const change of [{ tab: { windowId: 88 } }, { frameId: 3 }, { id: 'unrelated' }, { url: f.url }]) {
        assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, { ...sender, ...change }), {});
    }
});

test('Quick Switcher prefers the focused source tab inline and never falls back over a later tab', async () => {
    const f = fixture();
    const active = { id: 32, windowId: 1, active: true };
    f.setSource({ id: 1, type: 'normal', focused: true, tabs: [active] });
    assert.equal(await toggleQuickSwitcher(f.api, 1, { async openSearch(tab) {
        assert.equal(tab, active);
        return true;
    } }), true);
    assert.equal(await toggleQuickSwitcher(f.api, 1, { async openSearch() {
        f.setSource({ id: 1, focused: true, tabs: [{ id: 33, active: true }] });
        return false;
    } }), false);
    assert.deepEqual(f.calls, []);
});

test('a failed inline invocation does not pop up over a new route in the same tab or a different focused window', async () => {
    const f = fixture();
    const active = { id: 32, windowId: 1, active: true, url: 'https://source.test/start' };
    f.setSource({ id: 1, type: 'normal', focused: true, tabs: [active] });
    assert.equal(await toggleQuickSwitcher(f.api, 1, { async openSearch() {
        f.setSource({ id: 1, type: 'normal', focused: true, tabs: [{ ...active, url: 'https://source.test/later' }] });
        return false;
    } }), false);
    f.api.windows.get = async () => ({ id: 1, type: 'normal', focused: false, tabs: [active] });
    f.setSource({ id: 2, type: 'normal', focused: true, tabs: [] });
    assert.equal(await toggleQuickSwitcher(f.api, 1), false);
    assert.deepEqual(f.calls, []);
});

test('Quick Switcher falls back for an unchanged pending navigation and cancels if its destination changes', async () => {
    const f = fixture();
    const active = { id: 32, windowId: 1, active: true, url: 'https://source.test/start',
        pendingUrl: 'https://source.test/pending' };
    const source = { id: 1, type: 'normal', focused: true, tabs: [active] };
    f.setSource(source);
    assert.equal(await toggleQuickSwitcher(f.api, 1, { async openSearch() {
        f.setSource({ ...source, tabs: [{ ...active, pendingUrl: 'https://source.test/later' }] });
        return false;
    } }), false);
    assert.deepEqual(f.calls, []);
    f.setSource(source);
    assert.equal(await toggleQuickSwitcher(f.api, 1, { openSearch: async () => false }), true);
    assert.deepEqual(f.calls.map(([operation]) => operation), ['create']);
});

test('a history confirmation stays in the owning native window and can be read only once', async () => {
    const f = fixture();
    f.setSource({ id: 1, type: 'normal', focused: true });
    f.setPopups([{ id: 77, type: 'popup' }]);
    const tab = { id: 32, windowId: 1, url: 'https://source.test/' };
    const draft = { query: 'Synthetic query', urls: ['https://history.test/visited'] };
    assert.equal(await confirmQuickSwitcherDeletion(f.api, tab, draft, async () => false), false);
    assert.deepEqual(f.calls, []);
    assert.equal(await confirmQuickSwitcherDeletion(f.api, tab, draft, async () => true), true);
    const sender = { id: 'arcify', tab: { windowId: 77 }, frameId: 0, documentLifecycle: 'active', url: f.calls[0][1].url };
    assert.ok(!sender.url.includes('Synthetic') && !sender.url.includes('history.test'));
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), { windowId: 1, incognito: false,
        deletion: { ...draft, source: { id: tab.id, url: tab.url } } });
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, sender), { windowId: 1, incognito: false });

    assert.equal(await confirmQuickSwitcherDeletion(f.api, tab, draft, async () => true), true);
    forgetQuickSwitcherPrompt(77);
    assert.deepEqual(await authorizeQuickSwitcherWindow(f.api, { ...sender, url: f.calls[1][1].url }),
        { windowId: 1, incognito: false });
});
