import { isTrustedExtensionMessage } from '../../message-security.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { TabSwitcher } from '../../tab-switcher.js';
import { ElementCapture, ELEMENT_CAPTURE_COMMAND } from '../../element-capture.js';

const source = readFileSync(new URL('../../background.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '');
function background(onboardingSettings = {}) {
    const installed = [], messages = [], commands = [], opened = [];
    const commandFailures = [];
    const menus = new Map();
    const menuClicks = [];
    const event = { addListener() {} };
    const chrome = {
        runtime: {
            id: 'arcify',
            getURL: path => `chrome-extension://arcify/${path}`,
            onInstalled: { addListener: listener => installed.push(listener) },
            onMessage: { addListener: listener => messages.push(listener) },
            onStartup: event,
            getManifest: () => ({ version: '5.1.0' })
        },
        sidePanel: { setPanelBehavior: async () => {} },
        windows: {}, permissions: {},
        contextMenus: {
            onClicked: { addListener: listener => menuClicks.push(listener) },
            remove(id, done) {
                menus.delete(id);
                done();
            },
            create(options, done) {
                assert.equal(menus.has(options.id), false);
                menus.set(options.id, options);
                done();
            },
        },
        commands: { onCommand: { addListener: listener => commands.push(listener) } },
        alarms: { onAlarm: event, get: async () => undefined, clear: async () => {} },
        bookmarks: { onCreated: event, onMoved: event, onChanged: event, onRemoved: event },
        storage: { onChanged: event, local: { get: async () => onboardingSettings } },
        tabs: { create: async tab => opened.push(tab), onActivated: event, onUpdated: event, onRemoved: event }
    };
    runInNewContext(source, {
        registerZoomLaunchTabs() {}, ElementCapture, ELEMENT_CAPTURE_COMMAND,
        chrome, console, isTrustedExtensionMessage, TabSwitcher, dispatchTourMessage: async () => 'tour',
        TabSwitcherOverlay: class { register() {} receive() {} coversTab() { return false; } isOverlayFrame() { return false; } },
        TabSwitcherPreviews: class { register() {} },
        registerBookmarkListeners() {}, createCleanTabsHandler: () => () => {},
        SpaceFavorites: class { install() {} async dispatch() { return []; } },
        enqueueBookmarkOperation: async () => ({ orders: {} }),
        SpaceStore: class {
            install() {}
            async dispatch() { return [{ id: 'home' }]; }
            async appearanceTheme() { return 'dark'; }
        },
        Utils: {
            getSettings: async () => ({ autoArchiveEnabled: false }),
            moveToPrevTabInSpace: async () => { throw new Error('Tab closed during shortcut'); }
        },
        ownerOf: (_spaces, tabId) => tabId === 1 ? { id: 'home' } : undefined,
        Logger: { log() {}, error: (...args) => commandFailures.push(args), context: value => value }
    });
    return { installed, messages, commands, opened, commandFailures, menus, menuClicks, chrome };
}

test('a fresh install opens the onboarding guide once', async () => {
    const app = background();
    await Promise.all(app.installed.map(listener => listener({ reason: 'install' })));
    assert.equal(app.opened.length, 1);
    assert.equal(app.opened[0].url, 'installation-onboarding.html');
    assert.equal(app.opened[0].active, true);
});

test('an install with existing onboarding completion leaves the guide closed', async () => {
    const app = background({ onboardingCompleted: true });
    await Promise.all(app.installed.map(listener => listener({ reason: 'install' })));
    assert.equal(app.opened.length, 0);
});

test('an extension update leaves the guide closed with completion from a previous version', async () => {
    const app = background({ onboardingCompleted: true, onboardingVersion: '5.0.0' });
    await Promise.all(app.installed.map(listener => listener({ reason: 'update', previousVersion: '5.0.0' })));
    assert.equal(app.opened.length, 0);
});

test('an extension update leaves the guide closed with no onboarding state', async () => {
    const app = background();
    await Promise.all(app.installed.map(listener => listener({ reason: 'update', previousVersion: '5.0.0' })));
    assert.equal(app.opened.length, 0);
});

test('a Chrome update leaves the guide closed', async () => {
    const app = background();
    await Promise.all(app.installed.map(listener => listener({ reason: 'chrome_update' })));
    assert.equal(app.opened.length, 0);
});

test('the Capture element menu stays registered once and opens the picker in the clicked tab', async () => {
    const { installed, menus, menuClicks: [click], chrome } = background();
    for (const reason of ['install', 'update']) {
        await Promise.all(installed.map(listener => listener({ reason })));
        assert.equal(menus.size, 1);
        const menu = menus.get(ELEMENT_CAPTURE_COMMAND);
        assert.equal(menu.title, 'Capture element');
        for (const context of ['page', 'action', 'image', 'link']) assert.ok(menu.contexts.includes(context));
    }

    const tab = { id: 42, windowId: 3, active: true, url: 'https://example.org/article' };
    const requests = [];
    const injections = [];
    const messages = [];
    chrome.permissions.request = async permission => { requests.push(permission); return true; };
    chrome.tabs.query = async () => assert.fail('Use the tab provided by the menu click.');
    chrome.windows.get = async (id, options) => {
        assert.equal(id, tab.windowId);
        assert.equal(options.populate, true);
        return { type: 'normal', focused: true, tabs: [tab] };
    };
    chrome.scripting = { async executeScript(details) {
        injections.push(details);
        return [{ documentId: 'top-document', frameId: 0 }];
    } };
    chrome.tabs.sendMessage = async (tabId, message, options) => {
        messages.push({ tabId, action: message.action, documentId: options.documentId });
        return { success: true };
    };

    await click({ menuItemId: 'unrelated' }, tab);
    assert.deepEqual(requests, []);
    try {
        await click({ menuItemId: ELEMENT_CAPTURE_COMMAND }, tab);
        assert.deepEqual(requests, [{ permissions: ['scripting'] }]);
        assert.deepEqual(injections.map(details => details.target), [{ tabId: tab.id }]);
        assert.deepEqual(messages, [{ tabId: tab.id, action: 'start', documentId: 'top-document' }]);
    } finally {
        await click({ menuItemId: ELEMENT_CAPTURE_COMMAND }, tab);
    }
});

test('space-store replies are not intercepted by unrelated Promise listeners', async () => {
    const app = background();
    const replies = [];
    assert.equal(app.messages.length, 1);
    const claims = app.messages.map(listener => listener({ type: 'spaceStore', action: 'get' }, { id: 'arcify' }, reply => replies.push(reply)));
    assert.equal(claims.filter(claim => claim === true).length, 1);
    assert.equal(claims.some(claim => typeof claim?.then === 'function'), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].success, true);
    assert.equal(replies[0].spaces[0].id, 'home');
});

test('privileged background listeners ignore untrusted senders before reading or mutating data', async () => {
    const app = background();
    for (const sender of [{}, { id: 'other-extension' }, { id: 'arcify', url: 'https://example.com/' }]) {
        for (const message of [null, { type: 'spaceStore', action: 'get' },
            { type: 'bookmarkOrder', operation: {} }, { type: 'nativeFavorites', action: 'pin' },
            { type: 'sidebarTour', action: 'start' }, { action: 'searchBookmarks', query: '' },
            { action: 'openNewTab', url: 'https://example.com' }, { type: 'openTabSwitcher', action: 'commit' }]) {
            for (const listener of app.messages) {
                assert.equal(listener(message, sender, () => assert.fail('untrusted sender received a reply')), undefined);
            }
        }
    }
    assert.deepEqual(app.opened, []);
});

test('a single trusted router dispatches Favorites and tour and ignores unrelated messages', async () => {
    const { messages: [listen] } = background();
    const sender = { id: 'arcify', url: 'chrome-extension://arcify/sidebar.html' };
    assert.equal(listen({ target: 'offscreen', type: 'copyToClipboard' }, sender, () => assert.fail('Unowned response')), undefined);
    const request = message => new Promise(resolve => assert.equal(listen(message, sender, resolve), true));
    assert.equal((await request({ type: 'nativeFavorites', action: 'get' })).tabs.length, 0);
    assert.equal((await request({ type: 'sidebarTour', action: 'start' })).state, 'tour');
    assert.equal((await request({ type: 'bookmarkOrder', operation: {} })).success, true);
});

test('Quick Pin follows the command tab across focus changes and ignores lost or moved targets', async t => {
    const { commands: [command], chrome, commandFailures } = background();
    globalThis.chrome = chrome;
    globalThis.document = { getElementById: () => null };
    t.after(() => { delete globalThis.chrome; delete globalThis.document; });
    const { setupQuickPinListener } = await import('../../domManager.js');
    const invoking = { id: 1, windowId: 5 };
    const other = { id: 2, windowId: 5 };
    const tabs = new Map([[1, invoking], [2, other]]);
    const actions = [];
    let sidebar, windowId = 5;
    chrome.windows.getCurrent = async () => ({ id: windowId });
    chrome.tabs.query = async () => [other]; // Focus changed before the sidebar received the command.
    chrome.tabs.get = async id => {
        if (!tabs.has(id)) throw new Error('Tab closed');
        return tabs.get(id);
    };
    chrome.runtime.onMessage.addListener = listener => { sidebar = listener; };
    chrome.runtime.sendMessage = async message => {
        if (message.type === 'spaceStore') {
            return { success: true, spaces: [{ id: 'home', temporaryTabs: [1], spaceBookmarks: [2] }] };
        }
        sidebar(message, { id: chrome.runtime.id });
    };
    setupQuickPinListener(null, (_, tab) => actions.push(['pin', tab.id]), (_, tab) => actions.push(['unpin', tab.id]));
    const invoke = async tab => {
        await command('quickPinToggle', tab);
        await new Promise(resolve => setImmediate(resolve));
    };
    await invoke(invoking);
    await invoke(other);
    await invoke(undefined); // With no supplied tab, use the worker's active tab.
    chrome.tabs.query = async () => [];
    await invoke(undefined);
    await invoke({ id: -1, windowId: 5 });
    tabs.delete(1);
    await invoke(invoking);
    tabs.set(1, { ...invoking, windowId: 6 });
    await invoke(invoking);
    windowId = 6; // The destination sidebar must also ignore an old-window command.
    await invoke(invoking);
    assert.deepEqual(actions, [['pin', 1], ['unpin', 2], ['unpin', 2]]);
    assert.deepEqual(commandFailures, []);
});

test('adjacent-tab shortcuts tolerate no active or owned tab and report navigation failures', async () => {
    const { commands: [command], commandFailures, chrome } = background();
    chrome.tabs.query = async () => [];
    await command('NextTabInSpace');
    await command('NextTabInSpace', { id: 2 });
    assert.equal(commandFailures.length, 0);
    await command('PrevTabInSpace', { id: 1 });
    assert.equal(commandFailures.length, 1);
    assert.equal(commandFailures[0][1].message, 'Tab closed during shortcut');
});
