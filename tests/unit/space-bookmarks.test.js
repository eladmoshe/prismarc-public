import test from 'node:test';
import assert from 'node:assert/strict';
import { bookmarkPageForTab, editSpacePin, forgetRemovedSpacePinNames, getSpaceBookmarkById, getSpaceBookmarkFolder, getSpaceBookmarkTree,
    removeSpacePin, restoreSpacePin, restoreSpacePinBatch, updateSpacePinUrl } from '../../space-bookmarks.js';
import { BookmarkUtils } from '../../bookmark-utils.js';
import { Utils } from '../../utils.js';
function mock() {
    const removed = [];
    const tree = { root: [{ id: 'space', parentId: 'root', title: 'Renamed' }, { id: 'other', parentId: 'root', title: 'Old name' }], other: [{ id: 'url-twin', parentId: 'other', url: 'https://saved.test/' }], space: [{ id: 'folder', parentId: 'space', title: 'Nested' }], folder: [
        { id: 'first', title: 'Twin', url: 'https://saved.test/' }, { id: 'bound', title: 'Saved', url: 'https://saved.test/' }
    ] };
    const pins = { 1: { bookmarkId: 'bound', pinnedUrl: 'https://saved.test/' } };
    const local = { arcifyBookmarkRootId: 'root', pinnedTabStatesById: pins };
    globalThis.chrome = {
        storage: { local: { async get() { return structuredClone(local); }, async set(items) { Object.assign(local, items); } } },
        runtime: { async sendMessage() { return { success: true, spaces: [{ id: 's', spaceBookmarks: [1], temporaryTabs: [2] }] }; } },
        tabs: { async query() { return [{ id: 1, url: 'https://navigated.test/' }, { id: 2, url: 'https://saved.test/' }]; } },
        bookmarks: { async get(id) {
            return id === 'root' ? [{ id, title: 'PrismArc' }] : Object.values(tree).flat().filter(node => node.id === id);
        }, async getChildren(id) { return tree[id] || []; }, async remove(id) { removed.push(id); } } };
    return { removed, tree, local };
}
test('unpin removes the bound nested bookmark after navigation, preserving URL twins', async () => {
    const { removed } = mock();
    const space = { bookmarkFolderId: 'space', name: 'Old name' };
    assert.equal((await getSpaceBookmarkFolder(space)).id, 'space');
    await removeSpacePin(space, { id: 1, url: 'https://navigated.test/' });
    assert.deepEqual(removed, ['bound']);
});
test('the new URL follows the exact nested bookmark across windows and preserves its alias and URL twin', async () => {
    const { tree, local } = mock();
    const space = { bookmarkFolderId: 'space', spaceBookmarks: [1, 2, 3] };
    const url = 'https://saved.test/?new=1#target';
    local.spacePinNameDefaults = { bound: 'Original title' };
    local.pinnedTabStatesById[2] = { ...local.pinnedTabStatesById[1] };
    local.pinnedTabStatesById[3] = { ...local.pinnedTabStatesById[1], bookmarkId: 'first' };
    chrome.tabs.get = async id => ({ id, windowId: 4, url, title: 'New page' });
    chrome.bookmarks.update = async (id, changes) => Object.assign(tree.folder.find(node => node.id === id), changes);
    await updateSpacePinUrl(space, 'bound', 1, 4);
    assert.deepEqual(tree.folder[1], { id: 'bound', url, title: 'Saved' });
    assert.equal(local.spacePinNameDefaults.bound, 'New page');
    assert.equal(tree.folder[0].url, 'https://saved.test/');
    assert.deepEqual(Object.values(local.pinnedTabStatesById).map(state => state.pinnedUrl), [url, url, tree.folder[0].url]);
});

test('an updated native bookmark remains the saved destination if caching its URL fails', async () => {
    const { tree } = mock();
    const space = { bookmarkFolderId: 'space', spaceBookmarks: [1] };
    const url = 'https://new.test/#saved';
    chrome.tabs.get = async id => ({ id, windowId: 4, url, title: 'New page' });
    chrome.bookmarks.update = async (id, changes) => Object.assign(tree.folder.find(node => node.id === id), changes);
    let attempted;
    chrome.storage.local.set = async changes => {
        attempted = changes.pinnedTabStatesById;
        throw new Error('Storage unavailable');
    };
    await updateSpacePinUrl(space, 'bound', 1, 4);
    assert.equal(attempted[1].pinnedUrl, url);
    assert.equal((await getSpaceBookmarkById(space, 'bound')).url, url);
});

test('a stale, private, or navigating row cannot replace a saved bookmark', async () => {
    const { local } = mock();
    const space = { bookmarkFolderId: 'space', spaceBookmarks: [1] };
    const read = { id: 1, windowId: 4, url: 'https://new.test/' };
    chrome.bookmarks.update = async () => assert.fail('unexpected bookmark update');
    for (const change of [{ windowId: 5 }, { pinned: true }, { incognito: true }, { url: '' }, { pendingUrl: 'https://next.test/' }]) {
        chrome.tabs.get = async () => ({ ...read, ...change });
        await assert.rejects(updateSpacePinUrl(space, 'bound', 1, 4), /no longer available/);
    }
    chrome.tabs.get = async () => read;
    await assert.rejects(updateSpacePinUrl(space, 'first', 1, 4), /no longer bound/);
    chrome.tabs.get = async () => { throw new Error('Tab closed'); };
    await assert.rejects(updateSpacePinUrl(space, 'bound', 1, 4), /Tab closed/);
    assert.equal(local.pinnedTabStatesById[1].pinnedUrl, 'https://saved.test/');
});

test('startup bookmark binding preserves navigated pins and does not steal their URL twin', async () => {
    mock();
    const bindings = [];
    const ids = await BookmarkUtils.matchTabsWithBookmarks({ id: 'space' }, 's', null,
        async (id, binding) => bindings.push([id, binding]), null, url => url);
    assert.deepEqual(ids, [1]);
    assert.equal(bindings.find(([id]) => id === 1)[1].bookmarkId, 'bound');
});

test('opening a Space pin establishes membership before navigating to its saved URL', async () => {
    mock();
    const events = [];
    const url = 'https://saved.test/';
    const tab = { id: 1, title: 'Live title' };
    chrome.tabs.create = async ({ url }) => {
        events.push(['create', url]);
        return tab;
    };
    chrome.runtime.sendMessage = async message => {
        events.push(['assign', message.spaceId, message.tabId, message.pinned]);
        return { success: true, spaces: [{ id: 's', spaceBookmarks: [1], temporaryTabs: [] }] };
    };
    chrome.tabs.update = async (id, changes) => {
        events.push(['update', id, changes]);
        return { ...tab, ...changes };
    };
    const spaces = [{ id: 's', spaceBookmarks: [], temporaryTabs: [] }];
    const replacement = { seen: null, replaceWith(element) { this.seen = element; } };
    const result = await BookmarkUtils.openBookmarkAsTab({ url, title: 'Saved', bookmarkId: 'bound' }, 's', replacement, {
        spaces, currentWindow: { id: 2 }, saveSpaces() {},
        createTabElement: async tab => ({ tab, classList: { add() {} } }),
        Utils: { async setPinnedTabState(id, binding) { events.push(['bind', id, binding]); } },
    }, true);
    assert.equal(result.url, url);
    assert.equal(replacement.seen.tab.pinTitle, 'Saved');
    assert.deepEqual(spaces[0].spaceBookmarks, [1]);
    assert.deepEqual(events, [
        ['create', 'about:blank'],
        ['assign', 's', 1, true],
        ['bind', 1, { bookmarkId: 'bound', pinnedUrl: url }],
        ['update', 1, { url, active: true }],
    ]);
});

test('a Space pin whose destination disappeared closes the unused blank tab', async () => {
    mock();
    chrome.tabs.create = async () => ({ id: 1, url: 'about:blank' });
    chrome.tabs.get = async () => ({ id: 1, url: 'about:blank' });
    const removed = [];
    chrome.tabs.remove = async id => removed.push(id);
    chrome.tabs.update = async () => assert.fail('must not navigate an unassigned pin');
    await assert.rejects(BookmarkUtils.openBookmarkAsTab({ url: 'https://saved.test/' }, 'missing', null, {
        spaces: [], currentWindow: { id: 2 },
    }, true), /no longer available/);
    assert.deepEqual(removed, [1]);
});

function activationFixture() {
    const { local } = mock();
    local.pinnedTabStatesById = {};
    let nextId = 0;
    const tabs = new Map();
    const activated = [];
    const url = 'https://saved.test/';
    chrome.tabs = {
        create: async options => {
            const tab = { ...options, id: ++nextId };
            tabs.set(tab.id, tab);
            return { ...tab };
        },
        query: async ({ windowId }) => [...tabs.values()].filter(tab => tab.windowId === windowId),
        update: async (id, options) => ({ ...Object.assign(tabs.get(id), options) }),
        remove: async id => { tabs.delete(id); },
    };
    chrome.runtime.sendMessage = async ({ tabId }) => ({
        success: true, spaces: [{ id: 's', spaceBookmarks: [tabId], temporaryTabs: [] }],
    });
    const activate = (bookmarkId, windowId = 1) => BookmarkUtils.activateSpacePin(bookmarkId, 's', null, {
        currentWindow: { id: windowId }, spaces: [{ id: 's', spaceBookmarks: [], temporaryTabs: [] }], saveSpaces() {},
        readBookmark: async () => ({ bookmarkId, url, title: bookmarkId }),
        Utils: { getPinnedTabStates: Utils.getPinnedTabStates.bind(Utils), setPinnedTabState: Utils.setPinnedTabState.bind(Utils),
            removePinnedTabState: Utils.removePinnedTabState.bind(Utils), focusTab: async id => activated.push(id) },
    });
    return { activate, activated, tabs, local };
}

test('concurrent activation reuses only the exact bookmark in the invoking window', async () => {
    const { activate, activated, tabs } = activationFixture();
    const create = chrome.tabs.create;
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    let held = false;
    chrome.tabs.create = async options => {
        if (!held) {
            held = true;
            entered.resolve();
            await resume.promise;
        }
        return create(options);
    };
    const first = activate('alpha');
    await entered.promise;
    const repeat = activate('alpha');
    const [beta, secondWindow] = await Promise.all([activate('beta'), activate('alpha', 2)]);
    assert.equal(tabs.size, 2, 'other identities and windows are not blocked by the first activation');
    resume.resolve();
    const [alpha, same] = await Promise.all([first, repeat]);
    assert.equal(alpha.id, same.id);
    assert.equal(alpha.windowId, 1);
    assert.equal(secondWindow.windowId, 2);
    assert.equal(new Set([alpha.id, beta.id, secondWindow.id]).size, 3);
    assert.equal(tabs.size, 3);
    assert.deepEqual(activated, [alpha.id]);
});

test('a failed pin navigation removes its provisional tab and binding before the queued retry', async () => {
    const { activate, tabs, local } = activationFixture();
    const update = chrome.tabs.update;
    chrome.tabs.update = async (id, options) => {
        if (id === 1) throw new Error('Navigation failed');
        return update(id, options);
    };
    const [failed, retry] = await Promise.allSettled([activate('alpha'), activate('alpha')]);
    assert.match(failed.reason?.message, /Navigation failed/);
    assert.equal(retry.value?.id, 2);
    assert.deepEqual([...tabs.keys()], [2]);
    assert.deepEqual(Object.keys(local.pinnedTabStatesById), ['2']);
    assert.equal(local.pinnedTabStatesById[2].bookmarkId, 'alpha');
});

test('a stale binding never deletes the first URL twin', async () => {
    const { removed } = mock();
    await removeSpacePin({ bookmarkFolderId: 'space' }, { bookmarkId: 'missing', url: 'https://saved.test/' });
    assert.deepEqual(removed, []);
});

test('an unbound temporary tab cannot delete a same-URL favorite', async () => {
    const { removed } = mock();
    await assert.rejects(removeSpacePin({ bookmarkFolderId: 'space' }, { id: 2, url: 'https://saved.test/' }), /identity/);
    assert.deepEqual(removed, []);
});

test('closed favorites delete their exact node and preserve a duplicate sibling', async () => {
    const { removed } = mock();
    await removeSpacePin({ bookmarkFolderId: 'space' }, { bookmarkId: 'bound' });
    assert.deepEqual(removed, ['bound']);
});

test('missing folder identity never falls back to a same-named folder', async () => {
    mock();
    await assert.rejects(getSpaceBookmarkFolder({ name: 'Old name', bookmarkFolderId: 'missing' }), /unavailable/);
    await assert.rejects(getSpaceBookmarkFolder({ name: 'Old name' }), /association/);
});

test('bookmark identity is accepted only inside the associated space subtree', async () => {
    mock();
    assert.equal((await getSpaceBookmarkById({ bookmarkFolderId: 'space' }, 'bound')).id, 'bound');
    assert.equal(await getSpaceBookmarkById({ bookmarkFolderId: 'space' }, 'url-twin'), null);
});

test('bookmark tree loading is all-or-nothing and performs no recovery writes', async () => {
    mock();
    const writes = [];
    globalThis.chrome.bookmarks.create = async (...args) => writes.push(['create', ...args]);
    globalThis.chrome.bookmarks.update = async (...args) => writes.push(['update', ...args]);
    globalThis.chrome.bookmarks.move = async (...args) => writes.push(['move', ...args]);
    const loaded = await getSpaceBookmarkTree({ bookmarkFolderId: 'space' });
    assert.equal(loaded.id, 'space');
    assert.equal(loaded.children[0].id, 'folder');
    assert.deepEqual(loaded.children[0].children.map(node => node.id), ['first', 'bound']);
    assert.deepEqual(writes, []);

    const original = globalThis.chrome.bookmarks.getChildren;
    globalThis.chrome.bookmarks.getChildren = async id => {
        if (id === 'folder') throw new Error('injected read failure');
        return original(id);
    };
    await assert.rejects(getSpaceBookmarkTree({ bookmarkFolderId: 'space' }), /injected read failure/);
    assert.deepEqual(writes, []);
});

test('removing a favorite returns the snapshot needed to undo it', async () => {
    const { removed, tree } = mock();
    tree.folder[1] = { ...tree.folder[1], parentId: 'folder', index: 1 };
    const snapshot = await removeSpacePin({ bookmarkFolderId: 'space' }, { bookmarkId: 'bound' });
    assert.deepEqual(removed, ['bound']);
    assert.deepEqual(snapshot, { parentId: 'folder', index: 1, title: 'Saved', url: 'https://saved.test/' });
    assert.equal(await removeSpacePin({ bookmarkFolderId: 'space' }, { bookmarkId: 'missing' }), null);
});

test('an explicitly confirmed bookmark name retains its original title for rename and Undo', async () => {
    const { local, tree } = mock();
    const space = { bookmarkFolderId: 'space' };
    globalThis.chrome.bookmarks.update = async (id, changes) => {
        const node = tree.folder.find(node => node.id === id);
        Object.assign(node, changes);
        return node;
    };
    const confirmed = await editSpacePin(space, 'bound', bookmark => ({
        changes: { title: bookmark.title }, nameDefault: bookmark.title,
    }));
    assert.equal(confirmed, 'Saved');
    assert.deepEqual(local.spacePinNameDefaults, { bound: 'Saved' });
    const renamed = await editSpacePin(space, 'bound', () => ({ changes: { title: 'Chosen name' } }));
    assert.equal(renamed, 'Chosen name');
    Object.assign(tree.folder.find(node => node.id === 'bound'), { parentId: 'folder', index: 1 });
    const removed = await removeSpacePin(space, { bookmarkId: 'bound' });
    assert.equal(removed.title, 'Chosen name');
    assert.equal(removed.nameDefault, 'Saved');
    await forgetRemovedSpacePinNames('bound');
    globalThis.chrome.bookmarks.create = async details => ({ ...details, id: 'restored' });
    const restored = await restoreSpacePin(removed);
    assert.deepEqual(restored, { id: 'restored', parentId: 'folder', title: 'Chosen name', index: 1, url: 'https://saved.test/' });
    assert.deepEqual(local.spacePinNameDefaults, { restored: 'Saved' });
});

test('a rejected native bookmark rename leaves the existing alias metadata intact', async () => {
    const { local } = mock();
    local.spacePinNameDefaults = { first: 'Another prior title' };
    globalThis.chrome.bookmarks.update = async () => { throw new Error('Write rejected'); };
    await assert.rejects(editSpacePin({ bookmarkFolderId: 'space' }, 'bound', bookmark => ({
        changes: { title: 'New name' }, nameDefault: bookmark.title,
    })), /Write rejected/);
    assert.deepEqual(local.spacePinNameDefaults, { first: 'Another prior title' });
});

test('removing a bookmark folder prunes only the aliases in its removed tree', async () => {
    const { local } = mock();
    local.spacePinNameDefaults = { first: 'Retained name', bound: 'Removed name' };
    await forgetRemovedSpacePinNames('folder', { children: [{ id: 'nested', children: [{ id: 'bound' }] }] });
    assert.deepEqual(local.spacePinNameDefaults, { first: 'Retained name' });
});

test('unpin leaves a bookmark alone if it moves while reading name metadata', async () => {
    const { removed, tree } = mock();
    const storage = globalThis.chrome.storage.local;
    const get = storage.get;
    storage.get = async key => {
        if (key === 'spacePinNameDefaults') tree.other = [tree.folder.pop()];
        return get(key);
    };
    assert.equal(await removeSpacePin({ bookmarkFolderId: 'space' }, { bookmarkId: 'bound' }), null);
    assert.equal(tree.other[0].id, 'bound');
    assert.deepEqual(removed, []);
});

test('rename checks bookmark ownership again after persisting new name provenance', async () => {
    const { tree, local } = mock();
    const storage = globalThis.chrome.storage.local;
    const set = storage.set;
    storage.set = async items => {
        await set(items);
        if (Object.hasOwn(items.spacePinNameDefaults, 'bound')) tree.other = [tree.folder.pop()];
    };
    globalThis.chrome.bookmarks.update = async () => assert.fail('must not update the moved bookmark');
    await assert.rejects(editSpacePin({ bookmarkFolderId: 'space' }, 'bound', bookmark => ({
        changes: { title: 'New name' }, nameDefault: bookmark.title,
    })), /no longer valid/);
    assert.equal(tree.other[0].title, 'Saved');
    assert.deepEqual(local.spacePinNameDefaults, {});
});

test('Undo returns the restored native bookmark if restoring its alias metadata fails', async () => {
    mock();
    globalThis.chrome.bookmarks.create = async details => ({ ...details, id: 'restored' });
    globalThis.chrome.storage.local.set = async () => { throw new Error('Storage unavailable'); };
    const restored = await restoreSpacePin({ parentId: 'folder', index: 1, title: 'Alias', url: 'https://saved.test/', nameDefault: 'Home' });
    assert.equal(restored.id, 'restored');
    assert.equal(restored.title, 'Alias');
});

test('pinning or filing a loading tab bookmarks the destination and uses a matching title', () => {
    const url = 'https://new.test/';
    assert.deepEqual(bookmarkPageForTab({ pendingUrl: url }), { url, title: url });
    assert.deepEqual(bookmarkPageForTab({ pendingUrl: url, url: 'https://old.test/', title: 'Old page' }), { url, title: url });
    assert.deepEqual(bookmarkPageForTab({ url, title: 'Loaded' }), { url, title: 'Loaded' });
    assert.equal(bookmarkPageForTab({ url: '' }), null);
});

test('bulk unpin undo restores native bookmark siblings and cross-folder live tab order independently', async () => {
    mock();
    const folders = { one: ['old'], two: ['keep'] };
    chrome.bookmarks.getChildren = async id => folders[id];
    chrome.bookmarks.create = async ({ parentId, index, title }) => {
        folders[parentId].splice(index, 0, title);
        return { id: title };
    };
    const pins = [11, 13];
    const removed = [
        { tabId: 10, spaceId: 'home', favoriteIndex: 0, parentId: 'one', index: 1, title: 'First live tab' },
        { tabId: 12, spaceId: 'home', favoriteIndex: 2, parentId: 'two', index: 0, title: 'Second live tab' },
    ];
    await restoreSpacePinBatch(removed, async bindings => {
        bindings.sort((a, b) => a.index - b.index);
        assert.deepEqual(bindings.map(binding => binding.bookmarkId), ['First live tab', 'Second live tab']);
        for (const { spaceId, tabId, index, fromSpaceId } of bindings) {
            assert.equal(spaceId, 'home');
            assert.equal(fromSpaceId, 'home');
            pins.splice(index, 0, tabId);
        }
    });
    assert.deepEqual(pins, [10, 11, 12, 13]);
    assert.deepEqual(folders, { one: ['old', 'First live tab'], two: ['Second live tab', 'keep'] });
});

test('Undo submits already-created bookmark IDs even when creating a later bookmark fails', async () => {
    mock();
    let creates = 0;
    chrome.bookmarks.getChildren = async () => [];
    chrome.bookmarks.create = async () => {
        if (++creates === 1) return { id: 'first-restored' };
        throw new Error('Second bookmark unavailable');
    };
    const passed = [];
    await assert.rejects(restoreSpacePinBatch([
        { tabId: 10, spaceId: 'home', fromSpaceId: 'work', favoriteIndex: 2, parentId: 'one', index: 0,
            relatedTabs: [{ id: 11, index: 3 }] },
        { tabId: 12, spaceId: 'home', favoriteIndex: 4, parentId: 'one', index: 1 },
    ], async bindings => passed.push(bindings)), /Second bookmark unavailable/);
    assert.deepEqual(passed, [[
        { spaceId: 'home', fromSpaceId: 'work', tabId: 10, index: 2, bookmarkId: 'first-restored' },
        { spaceId: 'home', fromSpaceId: 'home', tabId: 11, index: 3, bookmarkId: 'first-restored' },
    ]]);
});
