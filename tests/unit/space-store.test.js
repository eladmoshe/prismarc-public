import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { SpaceStore, applySpacePatch, ownerOf } from '../../space-store.js';
import { syncSpaceGroups } from '../../tab-group-sync.js';
import { DEFAULT_SPACE_COLOR, LIGHT_SPACE_COLOR } from '../../space-colors.js';
import { Utils } from '../../utils.js';
import { restoreLifetime } from '../../space-restore.js';
import { restoreSpacePinBatch } from '../../space-bookmarks.js';

let local, session, tabs, mutations, groups;
const area = data => ({
    async get(keys) {
        const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || data);
        return Object.fromEntries(names.map(k => [k, structuredClone(data[k] ?? keys?.[k])]));
    },
    async set(values) { Object.assign(data, structuredClone(values)); }
});
const space = (id, ids = []) => ({ id, spaceUuid: id, name: id, color: 'blue', bookmarkFolderId: id, spaceBookmarks: [], temporaryTabs: ids });
beforeEach(() => {
    local = { spaceModelVersion: 2, spaces: [space('a', [1]), space('b', [2])], arcifyBookmarkRootId: 'root' };
    session = { spaceSession: true }; mutations = []; groups = [];
    tabs = [{ id: 1, windowId: 1, index: 0, url: 'https://one.test/', groupId: -1 },
        { id: 2, windowId: 1, index: 1, url: 'https://two.test/', groupId: -1 }];
    const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, emit(...args) { this.listeners.forEach(fn => fn(...args)); } });
    globalThis.chrome = {
        runtime: { getURL: path => `chrome-extension://arcify/${path}` },
        storage: { local: area(local), session: area(session), onChanged: event() },
        windows: { get: async id => ({ id, focused: id === 1 }) },
        tabs: { onCreated: event(), onUpdated: event(), onRemoved: event(), onReplaced: event(), onActivated: event(), onMoved: event(), query: async query => tabs.filter(t => query.groupId === undefined || query.groupId === t.groupId),
            get: async id => {
                const tab = tabs.find(tab => tab.id === id);
                if (!tab) throw new Error(`No tab with id: ${id}.`);
                return structuredClone(tab);
            },
            group: async args => { mutations.push(['group', args]); const id = args.groupId ?? 100 + groups.length; if (!groups.some(g => g.id === id)) groups.push({ id, windowId: 1 }); tabs.filter(t => args.tabIds.includes(t.id)).forEach(t => t.groupId = id); return id; },
            move: async (...args) => mutations.push(['move', ...args]) },
        tabGroups: { onRemoved: event(), onUpdated: event(), query: async () => groups, update: async (id, attrs) => { mutations.push(['update', id, attrs]); Object.assign(groups.find(g => g.id === id), attrs); } },
        bookmarks: { onRemoved: event(), onMoved: event(), search: async () => [{ id: 'root' }], get: async id => id === 'root' ? [{ id, title: 'Arcify' }] : [],
            getChildren: async () => [], create: async ({ title }) => ({ id: title, title }) }
    };
});

function sharedBookmarkFixture() {
    const url = tabs[0].url;
    tabs[1].url = url;
    tabs.push({ ...tabs[1], id: 3, windowId: 2, index: 0 });
    local.spaces[0].spaceBookmarks = [1, 2, 3];
    local.spaces[0].temporaryTabs = [];
    local.spaces[1].temporaryTabs = [];
    local.pinnedTabStatesById = {
        1: { bookmarkId: 'other-pin', pinnedUrl: url },
        2: { bookmarkId: 'removed-pin', pinnedUrl: url },
        3: { bookmarkId: 'removed-pin', pinnedUrl: url },
    };
    const parent = { id: 'a', parentId: 'root', title: 'a' };
    const bookmark = { id: 'removed-pin', parentId: 'a', index: 1, title: 'Removed', url };
    const other = { ...bookmark, id: 'other-pin', index: 0, title: 'Other' };
    const get = chrome.bookmarks.get;
    let bookmarks = [other, bookmark];
    chrome.bookmarks.get = async id => id === 'a' ? [parent] : get(id);
    chrome.bookmarks.getChildren = async id => id === 'a' ? bookmarks : id === 'root' ? [parent] : [];
    chrome.bookmarks.remove = async id => {
        const node = bookmarks.find(item => item.id === id);
        assert.ok(node);
        bookmarks = bookmarks.filter(item => item.id !== id).map((item, index) => ({ ...item, index }));
        chrome.bookmarks.onRemoved.emit(id, { node, parentId: node.parentId });
    };
    let nextBookmark = 0;
    chrome.bookmarks.create = async data => {
        const node = { ...data, id: `restored-${++nextBookmark}` };
        bookmarks.splice(node.index ?? bookmarks.length, 0, node);
        return node;
    };
    return { bookmark, other };
}

const undoPins = (store, removed) => restoreSpacePinBatch(removed, bindings =>
    store.dispatch({ action: 'restoreFavoriteTabs', bindings }));

test('removing a saved Space pin demotes all live bindings and records their positions for Undo', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    const store = new SpaceStore();
    store.install();
    const { removed } = await store.removeSavedPin({ spaceId: 'a', bookmarkId: bookmark.id });
    assert.deepEqual(removed, { spaceId: 'a', parentId: 'a', index: 1, title: bookmark.title, url: bookmark.url,
        relatedTabs: [{ id: 2, index: 1, spaceId: 'a' }, { id: 3, index: 2, spaceId: 'a' }] });
    await store.run(() => store.persist()); // Drain the native event from the explicit delete.
    assert.deepEqual(await chrome.bookmarks.getChildren('a'), [other]);
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1]);
    assert.deepEqual(local.spaces[0].temporaryTabs, [2, 3]);
    assert.deepEqual(local.pinnedTabStatesById, { 1: { bookmarkId: other.id, pinnedUrl: other.url } });
    assert.deepEqual(tabs.map(tab => [tab.id, tab.windowId]), [[1, 1], [2, 1], [3, 2]]);
    assert.ok(local.spaceTabSnapshot.filter(record => record.tabId !== 1).every(record =>
        record.section === 'temporaryTabs' && !record.pinnedState));
});

test('live Unpin captures both windows; Undo skips closed, reassigned and newly pinned exact former tabs', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    for (const id of [4, 5, 6, 7]) {
        tabs.push({ ...tabs[1], id, index: id });
        local.spaces[0].spaceBookmarks.push(id);
        local.pinnedTabStatesById[id] = { bookmarkId: bookmark.id, pinnedUrl: bookmark.url };
    }
    const store = new SpaceStore();
    store.install();
    const { removed } = await store.removeSavedPin({ spaceId: 'a', bookmarkId: bookmark.id, tabId: 3, windowId: 2 });
    assert.deepEqual(removed.relatedTabs.map(tab => tab.id), [2, 3, 4, 5, 6, 7]);
    tabs = tabs.filter(tab => tab.id !== 4);
    await store.dispatch({ action: 'assign', tabId: 5, spaceId: 'b', pinned: false });
    tabs.find(tab => tab.id === 6).pinned = true;
    await Utils.setPinnedTabState(7, { bookmarkId: other.id, pinnedUrl: other.url });
    await undoPins(store, [removed]);
    const siblings = await chrome.bookmarks.getChildren('a');
    assert.deepEqual(siblings, [other, { ...bookmark, id: 'restored-1' }]);
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3]);
    assert.deepEqual(local.spaces[1].temporaryTabs, [5]);
    assert.deepEqual(Object.fromEntries(Object.entries(local.pinnedTabStatesById).map(([id, state]) => [id, state.bookmarkId])),
        { 1: other.id, 2: 'restored-1', 3: 'restored-1', 7: other.id });
});

test('bulk Undo restores independent shared pin siblings and their original tab order', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    tabs.push({ ...tabs[2], id: 4, index: 1 });
    local.spaces[0].spaceBookmarks.splice(2, 0, 4);
    local.pinnedTabStatesById[4] = { bookmarkId: other.id, pinnedUrl: other.url };
    const store = new SpaceStore();
    store.install();
    const { removedPins, spaces } = await store.removeSavedPins({ spaceId: 'a', windowId: 2, pins: [
        { tabId: 4, bookmarkId: other.id }, { tabId: 3, bookmarkId: bookmark.id }, { tabId: 2 }
    ] });
    assert.deepEqual(removedPins.map(({ bookmarkId, removed }) => [bookmarkId, removed.index]), [[other.id, 0], [bookmark.id, 1]]);
    assert.deepEqual(removedPins.map(({ removed }) => removed.relatedTabs.map(({ id, index }) => [id, index])),
        [[[1, 0], [4, 2]], [[2, 1], [3, 3]]]);
    assert.deepEqual(spaces[0].temporaryTabs, [1, 4, 2, 3]);
    await undoPins(store, removedPins.map(({ removed }) => removed));
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 4, 3]);
    assert.deepEqual((await chrome.bookmarks.getChildren('a')).map(pin => pin.title), [other.title, bookmark.title]);
    assert.deepEqual(Object.fromEntries(Object.entries(local.pinnedTabStatesById).map(([id, state]) => [id, state.bookmarkId])),
        { 1: 'restored-1', 2: 'restored-2', 3: 'restored-2', 4: 'restored-1' });
});

test('bulk Unpin rejects stale/wrong-window identities and keeps going after a failed native removal', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    const store = new SpaceStore();
    const remove = chrome.bookmarks.remove;
    const attempted = [];
    chrome.bookmarks.remove = id => {
        attempted.push(id);
        return id === other.id ? Promise.reject(new Error('Synthetic denial')) : remove(id);
    };
    const { removedPins, spaces } = await store.removeSavedPins({ spaceId: 'a', windowId: 1, pins: [
        { tabId: 1, bookmarkId: bookmark.id }, // Rebound identity.
        { tabId: 3, bookmarkId: bookmark.id }, // Selected tab belongs to another window.
        { tabId: 1, bookmarkId: other.id }, // Chrome denies deletion.
        { tabId: 2 }, // An unprojected live binding can still explicitly Unpin.
    ] });
    assert.deepEqual(attempted, [other.id, bookmark.id]);
    assert.deepEqual(removedPins.map(({ bookmarkId }) => bookmarkId), [bookmark.id]);
    assert.deepEqual(spaces[0].spaceBookmarks, [1]);
    assert.deepEqual(spaces[0].temporaryTabs, [2, 3]);
    assert.deepEqual((await chrome.bookmarks.getChildren('a')).map(pin => pin.id), [other.id]);
});

for (const area of ['local', 'session']) {
    test(`native deletion still delivers usable Undo after a ${area} write fails`, async () => {
        const { bookmark, other } = sharedBookmarkFixture();
        const store = new SpaceStore();
        store.install();
        await store.dispatch({ action: 'get', discoverBookmarks: false });
        const write = chrome.storage[area].set;
        let failed = false;
        chrome.storage[area].set = async values => {
            if (!failed) { failed = true; throw new Error(`Synthetic ${area} write failure`); }
            return write(values);
        };
        const { removed } = await store.removeSavedPin({ spaceId: 'a', bookmarkId: bookmark.id });
        assert.ok(failed);
        assert.deepEqual(await chrome.bookmarks.getChildren('a'), [other]);
        assert.deepEqual(removed.relatedTabs.map(tab => tab.id), [2, 3]);
        await undoPins(store, [removed]);
        assert.deepEqual(await chrome.bookmarks.getChildren('a'), [other, { ...bookmark, id: 'restored-1' }]);
        assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3]);
        assert.equal(local.pinnedTabStatesById[2].bookmarkId, 'restored-1');
        assert.equal(local.pinnedTabStatesById[3].bookmarkId, 'restored-1');
        await store.run(() => store.persist());
    });
}

for (const failureArea of ['local', 'session']) {
    test(`Undo completes all eligible exact-ID rebindings after a one-shot ${failureArea} write failure`, async () => {
        const { bookmark, other } = sharedBookmarkFixture();
        const store = new SpaceStore();
        store.install();
        const { removed } = await store.removeSavedPin({ spaceId: 'a', bookmarkId: bookmark.id, tabId: 3, windowId: 2 });
        await store.chain;
        const attempts = { local: 0, session: 0 };
        for (const area of ['local', 'session']) {
            const write = chrome.storage[area].set;
            chrome.storage[area].set = async values => {
                attempts[area]++;
                if (area === failureArea && attempts[area] === 1) {
                    assert.deepEqual(local.spaces[0].spaceBookmarks, area === 'local' ? [1] : [1, 2, 3]);
                    throw new Error(`Synthetic ${area} failure during Undo`);
                }
                return write(values);
            };
        }
        await undoPins(store, [removed]);
        assert.deepEqual(attempts, { local: failureArea === 'local' ? 2 : 1, session: failureArea === 'session' ? 2 : 1 });
        assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3]);
        assert.deepEqual(local.spaces[0].temporaryTabs, []);
        assert.deepEqual((await chrome.bookmarks.getChildren('a')).map(pin => pin.id), [other.id, 'restored-1']);
        assert.deepEqual(Object.fromEntries(Object.entries(local.pinnedTabStatesById).map(([id, state]) => [id, state.bookmarkId])),
            { 1: other.id, 2: 'restored-1', 3: 'restored-1' });
    });
}

for (const failureArea of ['local', 'session']) {
    test(`Undo bounds prolonged ${failureArea} failure without recreating or deleting the recovered bookmark`, async () => {
        const { bookmark, other } = sharedBookmarkFixture();
        const store = new SpaceStore();
        store.install();
        const { removed } = await store.removeSavedPin({ spaceId: 'a', bookmarkId: bookmark.id });
        await store.chain;
        const attempts = { local: 0, session: 0 };
        let bindings;
        for (const area of ['local', 'session']) {
            const write = chrome.storage[area].set;
            chrome.storage[area].set = async values => {
                attempts[area]++;
                if (area === failureArea) throw new Error(`Prolonged ${area} failure during Undo`);
                return write(values);
            };
        }
        const undo = restoreSpacePinBatch([removed], requested => {
            bindings = requested;
            return store.dispatch({ action: 'restoreFavoriteTabs', bindings });
        });
        if (failureArea === 'local') await assert.rejects(undo, { code: 'space_storage_unavailable' });
        else await undo;
        assert.deepEqual(attempts, failureArea === 'local' ? { local: 2, session: 0 } : { local: 1, session: 2 });
        assert.deepEqual(local.spaces[0].spaceBookmarks, failureArea === 'local' ? [1] : [1, 2, 3]);
        assert.deepEqual((await chrome.bookmarks.getChildren('a')).map(pin => pin.id), [other.id, 'restored-1']);
        // Once storage recovers, reapplying those exact IDs is safe even if
        // the whole local batch committed before session storage failed.
        chrome.storage.local = { ...area(local) };
        chrome.storage.session = { ...area(session) };
        await store.dispatch({ action: 'restoreFavoriteTabs', bindings });
        await store.dispatch({ action: 'restoreFavoriteTabs', bindings });
        assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3]);
        assert.deepEqual((await chrome.bookmarks.getChildren('a')).map(pin => pin.id), [other.id, 'restored-1']);
    });
}

test('unrelated native bookmark removals and moves do not rewrite tab snapshot storage', async () => {
    sharedBookmarkFixture();
    const store = new SpaceStore();
    store.install();
    await store.dispatch({ action: 'get', discoverBookmarks: false });
    const written = [];
    for (const area of ['local', 'session']) {
        const write = chrome.storage[area].set;
        chrome.storage[area].set = async values => { written.push(area); return write(values); };
    }
    chrome.bookmarks.onMoved.emit('other-native', { oldParentId: 'old', parentId: 'new' });
    chrome.bookmarks.onRemoved.emit('unrelated', { node: { id: 'unrelated', url: 'https://example.test/' } });
    await store.chain;
    assert.deepEqual(written, []);
});

test('external bookmark deletion demotes only the exact binding read after concurrent writes', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    const store = new SpaceStore();
    store.install();
    await store.dispatch({ action: 'get', discoverBookmarks: false });
    await chrome.bookmarks.remove(bookmark.id);
    const changed = { bookmarkId: 'rebound-pin', pinnedUrl: bookmark.url };
    // A sidebar can replace a binding after Chrome removes the old bookmark but
    // before the worker publishes the new snapshot. It must not be cleared.
    await Utils.setPinnedTabState(3, changed);
    await store.run(() => store.persist());
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 3]);
    assert.deepEqual(local.spaces[0].temporaryTabs, [2]);
    assert.deepEqual(local.pinnedTabStatesById, { 1: { bookmarkId: other.id, pinnedUrl: other.url }, 3: changed });
    assert.equal(await Utils.setPinnedTabState(3, { bookmarkId: 'undo-pin', pinnedUrl: other.url },
        { onlyIfUnbound: true }), false);
    assert.deepEqual(local.pinnedTabStatesById[3], changed);
});

test('native reparenting transfers the live exact-ID pins into the verified destination Space', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    const get = chrome.bookmarks.get;
    const children = chrome.bookmarks.getChildren;
    const work = { id: 'b', parentId: 'root', title: 'b' };
    const nested = { id: 'nested', parentId: 'b', title: 'Nested' };
    let parentId = 'a';
    chrome.bookmarks.get = async id => id === 'b' ? [work] : id === 'nested' ? [nested] :
        id === bookmark.id ? [{ ...bookmark, parentId }] : get(id);
    chrome.bookmarks.getChildren = async id => id === 'root' ? [...await children(id), work] : children(id);
    const store = new SpaceStore();
    store.install();
    await store.dispatch({ action: 'get', discoverBookmarks: false });
    const emitMove = () => chrome.bookmarks.onMoved.emit(bookmark.id, { oldParentId: 'a', parentId: 'nested' });

    // An old move announcement is not authority if a rollback restored the old parent.
    emitMove();
    await store.chain;
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3]);
    parentId = 'nested';
    emitMove();
    await store.chain;
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1]);
    assert.deepEqual(local.spaces[1].spaceBookmarks, [2, 3]);
    assert.ok(local.spaces.every(space => !space.temporaryTabs.length));
    assert.deepEqual(local.pinnedTabStatesById, {
        1: { bookmarkId: other.id, pinnedUrl: other.url },
        2: { bookmarkId: bookmark.id, pinnedUrl: bookmark.url },
        3: { bookmarkId: bookmark.id, pinnedUrl: bookmark.url },
    });
    assert.deepEqual(tabs.map(tab => [tab.id, tab.windowId]), [[1, 1], [2, 1], [3, 2]]);
});

test('moving an exact bookmark outside managed Spaces detaches its live and dormant tabs without altering bookmarks', async () => {
    const { bookmark, other } = sharedBookmarkFixture();
    const get = chrome.bookmarks.get;
    const outside = { ...bookmark, parentId: 'bookmark-bar', index: 0 };
    const nodes = {
        [bookmark.id]: outside,
        [other.id]: other,
        'bookmark-bar': { id: 'bookmark-bar', parentId: 'tree-root', title: 'Bookmarks Bar' },
        'tree-root': { id: 'tree-root', title: '' },
    };
    let failParentRead = true;
    chrome.bookmarks.get = async id => {
        if (id === 'bookmark-bar' && failParentRead) throw new Error('Bookmark read unavailable');
        return nodes[id] ? [structuredClone(nodes[id])] : get(id);
    };
    for (const method of ['update', 'move', 'remove']) {
        chrome.bookmarks[method] = async () => assert.fail(`reconciliation must not call bookmarks.${method}`);
    }
    local.spacePinNameDefaults = { [bookmark.id]: 'Original label' };
    const store = new SpaceStore();
    store.install();
    await store.dispatch({ action: 'get', discoverBookmarks: false });
    const dormant = { source: 'closed', tabId: 42, windowId: 9, spaceId: 'a', index: 0, order: 4,
        url: bookmark.url, section: 'spaceBookmarks', expiresAt: Date.now() + restoreLifetime,
        pinnedState: { bookmarkId: bookmark.id, pinnedUrl: bookmark.url } };
    const dormantTwin = { ...dormant, tabId: 43, index: 1, pinnedState: { bookmarkId: other.id, pinnedUrl: other.url } };
    store.restoreQueue.push(dormant, dormantTwin);
    const emitMove = () => chrome.bookmarks.onMoved.emit(bookmark.id, { oldParentId: 'a', parentId: 'bookmark-bar' });
    emitMove();
    await store.chain;
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3], 'a failed read does not prove the move is unmanaged');
    failParentRead = false;
    emitMove();
    await store.chain;
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1]);
    assert.deepEqual(local.spaces[0].temporaryTabs, [2, 3]);
    assert.deepEqual(local.pinnedTabStatesById, { 1: { bookmarkId: other.id, pinnedUrl: other.url } });
    assert.deepEqual(tabs.map(tab => [tab.id, tab.windowId]), [[1, 1], [2, 1], [3, 2]]);
    const { pinnedState: _binding, ...dormantTab } = dormant;
    assert.deepEqual(session.spaceRestoreQueue, [{ ...dormantTab, section: 'temporaryTabs' }, dormantTwin]);
    const fresh = new SpaceStore();
    const spaces = await fresh.dispatch({ action: 'assign', spaceId: 'b', tabId: 2, pinned: false });
    assert.deepEqual(spaces[1].temporaryTabs, [2]);
    assert.deepEqual(await chrome.bookmarks.get(bookmark.id), [outside]);
    assert.deepEqual(await chrome.bookmarks.get(other.id), [other]);
    assert.deepEqual(local.spacePinNameDefaults, { [bookmark.id]: 'Original label' });
});

for (const destination of ['b', 'bookmark-bar']) {
    test(`a native ancestor-only move reconciles exact descendant pins to ${destination}`, async () => {
        const { bookmark, other } = sharedBookmarkFixture();
        const get = chrome.bookmarks.get;
        const children = chrome.bookmarks.getChildren;
        const work = { id: 'b', parentId: 'root', title: 'b' };
        const ancestor = { id: 'ancestor', parentId: 'a', title: 'Ancestor' };
        const nested = { id: 'nested', parentId: ancestor.id, title: 'Nested' };
        const alternate = { id: 'alternate', parentId: 'a', title: 'Another Home folder' };
        const leaf = { ...bookmark, parentId: nested.id };
        const dormantLeaf = { ...leaf, id: 'dormant-leaf', title: 'Dormant' };
        const nodes = {
            b: work, ancestor, nested, alternate, [leaf.id]: leaf, [other.id]: other, [dormantLeaf.id]: dormantLeaf,
            'bookmark-bar': { id: 'bookmark-bar', parentId: 'chrome-root', title: 'Bookmarks Bar' },
            'chrome-root': { id: 'chrome-root', title: '' },
        };
        let failRead = false;
        chrome.bookmarks.get = async id => {
            if (id === nested.id && failRead) throw new Error('Bookmark ancestry unavailable');
            return nodes[id] ? [structuredClone(nodes[id])] : get(id);
        };
        chrome.bookmarks.getChildren = async id => id === 'root' ? [...await children(id), work] : children(id);
        const store = new SpaceStore();
        store.install();
        await store.dispatch({ action: 'get', discoverBookmarks: false });
        for (const api of ['getTree', 'getSubTree', 'getChildren', 'move', 'remove', 'update']) {
            chrome.bookmarks[api] = async () => assert.fail(`ancestor reconciliation must not call bookmarks.${api}`);
        }
        const dormant = { source: 'closed', tabId: 42, windowId: 9, spaceId: 'a', index: 0, order: 3,
            url: bookmark.url, section: 'spaceBookmarks', expiresAt: Date.now() + restoreLifetime,
            pinnedState: { bookmarkId: dormantLeaf.id, pinnedUrl: dormantLeaf.url } };
        const dormantTwin = { ...dormant, tabId: 43, index: 1, pinnedState: { bookmarkId: other.id, pinnedUrl: other.url } };
        store.restoreQueue.push(dormant, dormantTwin);
        const written = [];
        for (const area of ['local', 'session']) {
            const write = chrome.storage[area].set;
            chrome.storage[area].set = async values => { written.push(area); return write(values); };
        }
        const move = async parentId => {
            const oldParentId = ancestor.parentId;
            ancestor.parentId = parentId;
            chrome.bookmarks.onMoved.emit(ancestor.id, { parentId, oldParentId });
            await store.chain;
        };
        await move('alternate');
        assert.deepEqual(written, [], 'reparenting wholly within the same Space should not rewrite snapshots');
        failRead = true;
        await move(destination);
        assert.deepEqual(written, [], 'an unreadable ancestor chain cannot prove a departure');
        assert.deepEqual(local.spaces[0].spaceBookmarks, [1, 2, 3]);
        failRead = false;
        chrome.bookmarks.onMoved.emit(ancestor.id, { parentId: destination, oldParentId: 'alternate' });
        await store.chain;
        assert.deepEqual(local.spaces[0].spaceBookmarks, [1]);
        if (destination === 'b') {
            assert.deepEqual(local.spaces[1].spaceBookmarks, [2, 3]);
            assert.deepEqual(local.spaces[0].temporaryTabs, []);
            assert.equal(local.pinnedTabStatesById[2].bookmarkId, leaf.id);
            assert.equal(local.pinnedTabStatesById[3].bookmarkId, leaf.id);
            assert.deepEqual(session.spaceRestoreQueue, [{ ...dormant, spaceId: 'b' }, dormantTwin]);
        } else {
            assert.deepEqual(local.spaces[0].temporaryTabs, [2, 3]);
            assert.deepEqual(Object.keys(local.pinnedTabStatesById), ['1']);
            const { pinnedState: _binding, ...dormantTab } = dormant;
            assert.deepEqual(session.spaceRestoreQueue, [{ ...dormantTab, section: 'temporaryTabs' }, dormantTwin]);
        }
        assert.equal(local.pinnedTabStatesById[1].bookmarkId, other.id);
        assert.deepEqual(await chrome.bookmarks.get(leaf.id), [leaf]);
        assert.deepEqual(await chrome.bookmarks.get(other.id), [other]);
        assert.deepEqual(tabs.map(tab => [tab.id, tab.windowId]), [[1, 1], [2, 1], [3, 2]]);
    });
}

test('Air Traffic settings are ordered, validated, persisted, and protected from stale edits', async () => {
    const store = new SpaceStore();
    const rules = [{ pattern: ' one.test/* ', spaceId: 'b' }, { pattern: 'two.test/example', spaceId: 'a' }];
    assert.deepEqual(await store.airTraffic({ action: 'get' }), []);
    const saved = await store.airTraffic({ action: 'set', rules, expectedRules: [] });
    assert.deepEqual(saved, [{ ...rules[0], pattern: 'one.test/*' }, rules[1]]);
    assert.deepEqual(await new SpaceStore().airTraffic({ action: 'get' }), saved);
    await assert.rejects(store.airTraffic({ action: 'set', rules: [], expectedRules: [saved[1], saved[0]] }),
        { code: 'air_traffic_conflict' });
    await assert.rejects(store.airTraffic({ action: 'set', rules: [{ pattern: 'https://', spaceId: 'a' }] }), /valid URL pattern/);
    await assert.rejects(store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test', spaceId: 'removed' }] }), /no longer available/);
    assert.deepEqual(local.airTrafficRules, saved);
    assert.equal(ownerOf(local.spaces, 1).id, 'a');
});

test('an established profile can save Air Traffic rules before bookmark discovery succeeds', async () => {
    const store = new SpaceStore();
    const readChildren = chrome.bookmarks.getChildren;
    const original = [{ pattern: 'one.test', spaceId: 'a' }];
    const edited = [{ pattern: 'one.test', spaceId: 'b' }];
    local.airTrafficRules = structuredClone(original);
    chrome.bookmarks.getChildren = async () => { throw new Error('Bookmark model unavailable'); };

    await assert.rejects(store.dispatch({ action: 'get' }), { code: 'bookmark_folder_unavailable' });
    assert.deepEqual(await store.airTraffic({ action: 'get' }), original);
    const [first, stale] = await Promise.allSettled([
        store.airTraffic({ action: 'set', rules: edited, expectedRules: original }),
        store.airTraffic({ action: 'set', rules: [], expectedRules: original })
    ]);
    assert.deepEqual(first, { status: 'fulfilled', value: edited });
    assert.equal(stale.reason?.code, 'air_traffic_conflict');

    chrome.bookmarks.getChildren = readChildren;
    const fresh = new SpaceStore();
    await fresh.dispatch({ action: 'get' });
    assert.equal(fresh.airTrafficRules[0].spaceId, 'b');
});

test('Air Traffic cannot overwrite rules it could not read', async () => {
    const store = new SpaceStore();
    const original = [{ pattern: 'one.test', spaceId: 'a' }];
    local.airTrafficRules = structuredClone(original);
    const readLocal = chrome.storage.local.get;
    chrome.storage.local.get = async () => { throw new Error('Temporary read failure'); };
    await assert.rejects(store.airTraffic({ action: 'set', rules: [], expectedRules: [] }),
        { code: 'space_storage_unavailable' });
    assert.deepEqual(local.airTrafficRules, original);

    chrome.storage.local.get = readLocal;
    const malformed = [...original, { spaceId: 'a' }];
    local.airTrafficRules = structuredClone(malformed);
    await assert.rejects(store.airTraffic({ action: 'get' }), /rules could not be read/);
    await assert.rejects(store.airTraffic({ action: 'set', rules: [], expectedRules: original }), /rules could not be read/);
    assert.deepEqual(local.airTrafficRules, malformed);
});

test('Air Traffic follows new committed URLs and preserves the selected Space for background tabs', async () => {
    session.activeSpaces = { 1: 'a' };
    tabs[0].active = true;
    local.spaces[0].lastTab = 1;
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });
    assert.equal(ownerOf(local.spaces, 1).id, 'a'); // No sweep on rule edits.

    const background = { id: 3, windowId: 1, openerTabId: 1, url: 'https://one.test/background' };
    tabs.push(background);
    chrome.tabs.onCreated.emit(background);
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 3).id, 'b');
    assert.equal(session.activeSpaces[1], 'a');

    tabs[0].url = 'https://one.test/foreground';
    chrome.tabs.onUpdated.emit(1, { url: tabs[0].url }, tabs[0]);
    await store.run(() => store.persist());
    assert.deepEqual(local.spaces.map(space => space.temporaryTabs), [[], [2, 3, 1]]);
    assert.equal(local.spaces[0].lastTab, undefined);
    assert.equal(local.spaces[1].lastTab, 1);
    assert.equal(session.activeSpaces[1], 'b');

    tabs[0].url = 'https://other.test/';
    chrome.tabs.onUpdated.emit(1, { url: tabs[0].url }, tabs[0]);
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1).id, 'b');
    assert.deepEqual(mutations, []);
});

test('Air Traffic follows a same-address reload and preserves a manual move while it loads', async () => {
    session.activeSpaces = { 1: 'a' };
    tabs[0].active = true;
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });
    assert.equal(ownerOf(store.spaces, 1).id, 'a');

    chrome.tabs.onUpdated.emit(1, { status: 'loading' }, { ...tabs[0], status: 'loading' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1).id, 'b');
    assert.equal(session.activeSpaces[1], 'b');

    await store.dispatch({ action: 'assign', tabId: 1, spaceId: 'a' });
    chrome.tabs.onUpdated.emit(1, { status: 'complete' }, { ...tabs[0], status: 'complete' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1).id, 'a');
});

test('routing the active tab in an unfocused window leaves the new-window default alone', async () => {
    session.activeSpaces = { 1: 'a', 2: 'a' };
    session.lastActiveSpaceId = 'a';
    tabs[0].active = true;
    const background = { id: 3, windowId: 2, url: 'https://one.test/background', active: true };
    tabs.push(background);
    local.spaces[0].temporaryTabs.push(background.id);
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });

    chrome.tabs.onUpdated.emit(background.id, { status: 'loading' }, { ...background, status: 'loading' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, background.id).id, 'b');
    assert.deepEqual(session.activeSpaces, { 1: 'a', 2: 'b' });
    assert.equal(session.lastActiveSpaceId, 'a');

    const newWindow = { id: 4, windowId: 3, active: true, url: 'https://other.test/' };
    tabs.push(newWindow);
    chrome.tabs.onCreated.emit(newWindow);
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, newWindow.id).id, 'a');
});

test('Air Traffic preserves the selected Space when an active tab from another Space routes', async () => {
    local.spaces.push(space('c'));
    session.activeSpaces = { 1: 'c' };
    session.lastActiveSpaceId = 'c';
    tabs[0].active = true;
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });

    chrome.tabs.onUpdated.emit(1, { status: 'loading' }, { ...tabs[0], status: 'loading' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1).id, 'b');
    assert.equal(session.activeSpaces[1], 'c');
    assert.equal(session.lastActiveSpaceId, 'c');
});

test('sidebar startup supplies a default only when the window has no valid selection', async () => {
    session.activeSpaces = { 1: 'b', 2: 'removed' };
    session.lastActiveSpaceId = 'b';
    const store = new SpaceStore();
    await store.dispatch({ action: 'activate', windowId: 1, spaceId: 'a', onlyIfUnset: true });
    assert.equal(session.activeSpaces[1], 'b');
    assert.equal(session.lastActiveSpaceId, 'b');
    await store.dispatch({ action: 'activate', windowId: 2, spaceId: 'a', onlyIfUnset: true });
    assert.equal(session.activeSpaces[2], 'a');
});

test('explicit archive restoration keeps its first URL and later navigation follows Air Traffic', async () => {
    session.activeSpaces = { 1: 'a' };
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });
    const tab = { id: 13, windowId: 1, active: false, url: '', pendingUrl: 'https://one.test/restored' };
    tabs.push(tab);
    chrome.tabs.onCreated.emit({ ...tab });
    await store.dispatch({ action: 'assignRestored', tabId: tab.id, spaceId: 'a', url: tab.pendingUrl });

    // Resuming the worker during a slow initial navigation must retain the original Space.
    const resumed = new SpaceStore();
    await resumed.run(() => {});
    tab.url = tab.pendingUrl;
    delete tab.pendingUrl;
    await resumed.routeTab(tab);
    assert.equal(ownerOf(resumed.spaces, tab.id).id, 'a');

    tab.url = 'https://one.test/next';
    await resumed.routeTab(tab);
    assert.equal(ownerOf(resumed.spaces, tab.id).id, 'b');
    assert.equal(session.activeSpaces[1], 'a');
});

test('an archive restore stays in its Space through the first load and routes on a later reload', async () => {
    session.activeSpaces = { 1: 'a' };
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });
    const tab = { id: 13, windowId: 1, active: false, url: '', pendingUrl: 'https://one.test/restored' };
    tabs.push(tab);
    chrome.tabs.onCreated.emit({ ...tab });
    await store.dispatch({ action: 'assignRestored', tabId: tab.id, spaceId: 'a', url: tab.pendingUrl });

    tab.url = tab.pendingUrl;
    delete tab.pendingUrl;
    chrome.tabs.onUpdated.emit(tab.id, { status: 'loading' }, { ...tab, status: 'loading' });
    chrome.tabs.onUpdated.emit(tab.id, { status: 'complete' }, { ...tab, status: 'complete' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, tab.id).id, 'a');

    chrome.tabs.onUpdated.emit(tab.id, { status: 'loading' }, { ...tab, status: 'loading' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, tab.id).id, 'b');
});

test('a reopened Chrome window restores loaded and lazy tabs to their saved Spaces', async () => {
    Object.assign(tabs[1], { windowId: 2, index: 0 });
    tabs.push({ id: 3, windowId: 2, index: 1, url: 'https://two.test/already-loaded' });
    local.spaces[1].temporaryTabs.push(3);
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'two.test/*', spaceId: 'a' }] });

    const closed = tabs.splice(1);
    for (const tab of closed) chrome.tabs.onRemoved.emit(tab.id, { windowId: 2, isWindowClosing: true });
    await store.run(() => store.persist());
    const [lazy, loaded] = closed.map((tab, index) => ({ ...tab, id: tab.id + 10, windowId: 3,
        status: index ? 'complete' : 'unloaded', discarded: index === 0 }));
    tabs.push(lazy, loaded);
    for (const tab of [lazy, loaded]) chrome.tabs.onCreated.emit({ ...tab });
    await store.run(() => store.persist());
    assert.deepEqual(local.spaces[1].temporaryTabs, [lazy.id, loaded.id]);

    Object.assign(lazy, { status: 'loading', discarded: false });
    chrome.tabs.onUpdated.emit(lazy.id, { status: 'loading', discarded: false }, { ...lazy });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, lazy.id).id, 'b');
    assert.deepEqual(session.pendingRestoredTabs, [lazy.id]);
    lazy.status = 'complete';
    chrome.tabs.onUpdated.emit(lazy.id, { status: 'complete' }, { ...lazy });
    await store.run(() => store.persist());
    assert.deepEqual(session.pendingRestoredTabs, []);

    for (const tab of [lazy, loaded]) {
        tab.status = 'loading';
        chrome.tabs.onUpdated.emit(tab.id, { status: 'loading' }, { ...tab });
    }
    await store.run(() => store.persist());
    assert.deepEqual(local.spaces[0].temporaryTabs, [1, lazy.id, loaded.id]);
});

test('Air Traffic keeps Space pins, native Favorites, and private tabs out of routing', async () => {
    local.spaces[0].spaceBookmarks = [1];
    local.spaces[0].temporaryTabs = [3];
    tabs[1].pinned = true;
    tabs.push({ id: 3, windowId: 2, incognito: true, url: 'https://one.test/' });
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });

    for (const tab of tabs) {
        tab.url = 'https://one.test/subpage';
        chrome.tabs.onUpdated.emit(tab.id, { url: tab.url }, tab);
    }
    await store.run(() => store.persist());
    assert.deepEqual(local.spaces[0].spaceBookmarks, [1]);
    assert.deepEqual(local.spaces[0].temporaryTabs, [3]);
    assert.deepEqual(local.spaces[1].temporaryTabs, []);
    assert.equal(ownerOf(local.spaces, 2), undefined);
});

test('Air Traffic skips a stale committed URL and a tab that closes while the lookup is queued', async () => {
    session.activeSpaces = { 1: 'a' };
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });

    tabs[0].url = 'https://other.test/latest';
    chrome.tabs.onUpdated.emit(1, { url: 'https://one.test/stale' }, { ...tabs[0], url: 'https://one.test/stale' });
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1).id, 'a');

    tabs[0].url = 'https://one.test/close';
    tabs[0].active = true;
    const nativeGet = chrome.tabs.get;
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    chrome.tabs.get = async id => {
        reached.resolve();
        await resume.promise;
        return nativeGet(id);
    };
    chrome.tabs.onUpdated.emit(1, { url: tabs[0].url }, tabs[0]);
    await reached.promise;
    tabs = tabs.filter(tab => tab.id !== 1);
    chrome.tabs.onRemoved.emit(1, { windowId: 1, isWindowClosing: false });
    resume.resolve();
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1), undefined);
    assert.equal(session.activeSpaces[1], 'a');
    assert.equal(local.spaces[1].lastTab, undefined);
});

test('Air Traffic routes a replacement tab after a native prerender swap', async () => {
    const store = new SpaceStore();
    store.install();
    await store.airTraffic({ action: 'set', rules: [{ pattern: 'one.test/*', spaceId: 'b' }] });
    tabs[0] = { ...tabs[0], id: 9, url: 'https://one.test/prerender' };
    chrome.tabs.onReplaced.emit(9, 1);
    await store.run(() => store.persist());
    assert.equal(ownerOf(local.spaces, 1), undefined);
    assert.equal(ownerOf(local.spaces, 9).id, 'b');
});
test('independent default ignores group identity and order and retains empty spaces', async () => {
    tabs[0].groupId = 99; tabs.reverse();
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.equal(ownerOf(store.spaces, 1).id, 'a');
    tabs = tabs.filter(t => t.id !== 1);
    await store.dispatch({ action: 'activate', spaceId: 'a', windowId: 1 });
    assert.deepEqual(local.spaces[0].temporaryTabs, []);
    assert.equal(local.spaces[0].id, 'a');
    assert.deepEqual(mutations, []);
});
test('new Home and discovered bookmark spaces default to PrismArc', async () => {
    local.spaces = [];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.equal(local.spaces[0].name, 'Home');
    assert.equal(local.spaces[0].color, DEFAULT_SPACE_COLOR);
    const folder = { id: 'new-folder', title: 'Projects' };
    chrome.bookmarks.getChildren = async () => [folder];
    await store.dispatch({ action: 'get' });
    assert.equal(local.spaces.find(space => space.bookmarkFolderId === folder.id).color, DEFAULT_SPACE_COLOR);
    assert.equal(local.spaceRegistry[folder.id].color, DEFAULT_SPACE_COLOR);
});

test('existing colors and recovered folder colors survive new defaults', async () => {
    delete local.spaces[1].color;
    local.spaceRegistry = {
        a: { spaceUuid: 'a', color: 'grey' },
        b: { spaceUuid: 'b', color: 'pink' },
        c: { spaceUuid: 'c', color: 'yellow' },
    };
    chrome.bookmarks.getChildren = async () => [
        { id: 'a', title: 'a' }, { id: 'b', title: 'b' }, { id: 'c', title: 'c' },
    ];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.deepEqual(local.spaces.map(space => space.color), ['blue', 'pink', 'yellow']);
    assert.equal(local.spaceRegistry.a.color, 'blue');
    const before = structuredClone(local.spaces);
    const after = structuredClone(before);
    after[1].color = DEFAULT_SPACE_COLOR;
    await store.dispatch({ action: 'patch', before, after });
    assert.equal(local.spaces[1].color, DEFAULT_SPACE_COLOR);
    assert.equal(local.spaceRegistry.b.color, DEFAULT_SPACE_COLOR);
});

test('appearance migrates from the active window once and persists independently of space and worker', async () => {
    local.spaces[1].color = LIGHT_SPACE_COLOR;
    session.activeSpaces = { 1: 'a', 2: 'b' };
    session.lastActiveSpaceId = 'a';
    const store = new SpaceStore();
    const get = windowId => ({ action: 'get', windowId });
    assert.equal(await store.appearanceTheme(get(2)), 'light');
    assert.equal(local.appearanceTheme, 'light');
    assert.equal(await store.appearanceTheme(get(1)), 'light');
    assert.equal(await new SpaceStore().appearanceTheme(get(1)), 'light');
    assert.deepEqual(local.spaces.map(item => item.color), ['blue', LIGHT_SPACE_COLOR]);
});

test('opening Settings first migrates from the last active space and named colors default to dark', async () => {
    local.spaces[1].color = LIGHT_SPACE_COLOR;
    local.lastActiveSpaceId = 'b';
    const store = new SpaceStore();
    assert.equal(await store.appearanceTheme({ action: 'get' }), 'light');
    delete local.appearanceTheme;
    local.spaces[1].color = 'yellow';
    assert.equal(await new SpaceStore().appearanceTheme({ action: 'get' }), 'dark');
});

test('explicit appearance survives competing migration, validates choices, and works without bookmarks', async () => {
    local.spaces[0].color = LIGHT_SPACE_COLOR;
    const store = new SpaceStore();
    const get = { action: 'get' };
    const setDark = { action: 'set', theme: 'dark' };
    const values = await Promise.all([store.appearanceTheme(get), store.appearanceTheme(setDark), store.appearanceTheme(get)]);
    assert.deepEqual(values, ['light', 'dark', 'dark']);
    await assert.rejects(store.appearanceTheme({ action: 'set', theme: 'yellow' }));
    assert.equal(local.appearanceTheme, 'dark');
    chrome.bookmarks.getChildren = async () => { throw new Error('Unavailable'); };
    const next = new SpaceStore();
    await next.appearanceTheme({ action: 'set', theme: 'light' });
    assert.equal(await next.appearanceTheme(get), 'light');
});

test('stale panel patch preserves concurrent tabs, moves and metadata', () => {
    const before = [space('a', [1]), space('b', [2])];
    const current = structuredClone(before); current[0].temporaryTabs.push(3); current[1].color = 'red';
    const after = structuredClone(before); after[0].temporaryTabs = []; after[1].temporaryTabs.push(1);
    const result = applySpacePatch(current, before, after);
    assert.deepEqual(result[0].temporaryTabs, [3]);
    assert.deepEqual(result[1].temporaryTabs, [2, 1]);
    assert.equal(result[1].color, 'red');
});
for (const [defaultName, protectedId] of [['b', 'b'], ['missing', 'a']]) {
    test(`a panel patch cannot remove the main space when the configured default is ${defaultName}`, async () => {
        local.defaultSpaceName = defaultName;
        const store = new SpaceStore();
        const before = await store.dispatch({ action: 'get' });
        const after = before.filter(space => space.id !== protectedId);
        await assert.rejects(store.dispatch({ action: 'patch', before, after }), { code: 'default_space_protected' });
        assert.deepEqual(store.spaces, before);
        assert.deepEqual(local.spaces, before);
    });
}
test('restart remaps URLs to new IDs and retains stored order', async () => {
    session.spaceSession = false;
    local.spaceTabSnapshot = [
        { spaceId: 'a', section: 'temporaryTabs', order: 0, url: 'https://two.test/' },
        { spaceId: 'a', section: 'temporaryTabs', order: 1, url: 'https://one.test/' }
    ];
    tabs = [{ id: 9, windowId: 1, url: 'https://one.test/' }, { id: 8, windowId: 1, url: 'https://two.test/' }, { id: 2, windowId: 1, url: 'https://unrelated.test/' }];
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    assert.deepEqual(store.spaces[0].temporaryTabs, [8, 9, 2]);
    assert.deepEqual(store.spaces[1].temporaryTabs, []);
});
test('worker restart preserves session membership and opener determines new tab space', async () => {
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    const child = { id: 3, windowId: 1, openerTabId: 2, url: 'https://child.test/' }; tabs.push(child);
    await store.run(async () => { store.track(child); await store.persist(); });
    const next = new SpaceStore(); await next.dispatch({ action: 'get' });
    assert.deepEqual(next.spaces[1].temporaryTabs, [2, 3]);
});
test('external links without an opener use the last selected space in a new window', async () => {
    const store = new SpaceStore();
    await store.dispatch({ action: 'activate', spaceId: 'b', windowId: 1 });
    const external = { id: 3, windowId: 2, url: 'https://external.test/' };
    tabs.push(external);
    await store.run(async () => { store.track(external); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 3).id, 'b');
    assert.equal(session.lastActiveSpaceId, 'b');
    assert.equal(local.lastActiveSpaceId, 'b');
});
test('external links use the durable last selected space after a browser restart', async () => {
    session.spaceSession = false;
    local.lastActiveSpaceId = 'b';
    local.spaceTabSnapshot = [
        { spaceId: 'a', section: 'temporaryTabs', order: 0, url: 'https://one.test/' },
        { spaceId: 'b', section: 'temporaryTabs', order: 0, url: 'https://two.test/' }
    ];
    const external = { id: 3, windowId: 1, active: true, url: 'https://external.test/' };
    tabs.push(external);
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.equal(ownerOf(local.spaces, 3).id, 'b');
});
test('ordinary links still follow their opener instead of the last selected space', async () => {
    const store = new SpaceStore();
    await store.dispatch({ action: 'activate', spaceId: 'b', windowId: 1 });
    const child = { id: 3, windowId: 1, openerTabId: 1, url: 'https://linked.test/' };
    tabs.push(child);
    await store.run(async () => { store.track(child); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 3).id, 'a');
});
test('explicit assignment beats creation fallback', async () => {
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    await store.dispatch({ action: 'assign', tabId: 1, spaceId: 'b', pinned: true });
    assert.deepEqual(local.spaces[0].temporaryTabs, []);
    assert.deepEqual(local.spaces[1].spaceBookmarks, [1]);
});
test('sync is opt-in and disabling it performs no mutations', async () => {
    await syncSpaceGroups(local.spaces); assert.deepEqual(mutations, []);
    local.syncTabGroups = true; await syncSpaceGroups(local.spaces);
    assert.equal(mutations.filter(m => m[0] === 'group').length, 2);
    assert.deepEqual(local.spaces.map(s => s.id), ['a', 'b']);
    mutations.length = 0; local.syncTabGroups = false;
    await syncSpaceGroups(local.spaces); assert.deepEqual(mutations, []);
});
test('PrismArc presets project to native grey and blue while retaining their saved colors', async () => {
    local.syncTabGroups = true;
    local.spaces[0].color = DEFAULT_SPACE_COLOR;
    local.spaces[1].color = LIGHT_SPACE_COLOR;
    await syncSpaceGroups(local.spaces);
    assert.equal(groups[0].color, 'grey');
    assert.equal(groups[1].color, 'blue');
    assert.equal(local.spaces[0].color, DEFAULT_SPACE_COLOR);
    assert.equal(local.spaces[1].color, LIGHT_SPACE_COLOR);
    mutations.length = 0;
    await syncSpaceGroups(local.spaces);
    assert.deepEqual(mutations, []);
});

test('sync creates each group in its tabs original window', async () => {
    tabs[1].windowId = 2;
    local.syncTabGroups = true;
    await syncSpaceGroups(local.spaces);
    assert.deepEqual(mutations.filter(m => m[0] === 'group').map(m => m[1]), [
        { tabIds: [1], createProperties: { windowId: 1 } },
        { tabIds: [2], createProperties: { windowId: 2 } }
    ]);
});
test('legacy membership and archived IDs migrate once without group writes', async () => {
    delete local.spaceModelVersion;
    local.spaces = [space(42, [1])]; local.spaces[0].name = 'Work';
    local.archivedTabs = [{ url: 'https://archive.test', spaceId: 42 }];
    tabs[0].groupId = 42;
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    assert.equal(typeof local.spaces[0].id, 'string');
    assert.equal(local.archivedTabs[0].spaceId, local.spaces[0].id);
    assert.equal(ownerOf(local.spaces, 1).id, local.spaces[0].id);
    assert.deepEqual(mutations, []);
});
test('optional import copies groups without changing them', async () => {
    groups = [{ id: 42, title: 'Imported', color: 'green', windowId: 1 }]; tabs[1].groupId = 42;
    const store = new SpaceStore(); await store.dispatch({ action: 'import', windowId: 1 });
    assert.equal(ownerOf(local.spaces, 2).name, 'Imported');
    assert.equal(ownerOf(local.spaces, 2).color, 'green');
    assert.equal(local.tabGroupImportDismissed, true);
    assert.deepEqual(mutations, []);
});
test('late restored URL is assigned after an initially blank tab resolves', async () => {
    session.spaceSession = false;
    local.spaceTabSnapshot = [{ spaceId: 'b', section: 'temporaryTabs', order: 0, url: 'https://late.test/' }];
    tabs = [{ id: 10, windowId: 1 }];
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    tabs[0].url = 'https://late.test/';
    await store.run(async () => { store.track(tabs[0]); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 10).id, 'b');
});
test('native pinning removes a space binding even when the sidebar is closed', async () => {
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    tabs[0].pinned = true;
    await store.run(async () => { store.track(tabs[0]); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 1), undefined);
    tabs[0].pinned = false;
    await store.run(async () => { store.track(tabs[0]); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 1).id, 'a');
});
test('background event handlers track tab replacement and preserve window-close restore records', async () => {
    const store = new SpaceStore(); store.install(); await store.run(() => {});
    tabs[0].id = 11;
    chrome.tabs.onReplaced.emit(11, 1); await store.run(() => {});
    assert.equal(ownerOf(store.spaces, 11).id, 'a');
    tabs = tabs.filter(t => t.id !== 11);
    chrome.tabs.onRemoved.emit(11, { isWindowClosing: true }); await store.run(() => store.persist());
    assert.equal(local.spaces[0].temporaryTabs.length, 0);
    assert.equal(local.spaceTabSnapshot.some(t => t.url === 'https://one.test/'), false);
    assert.equal(session.spaceRestoreQueue.find(t => t.url === 'https://one.test/').spaceId, 'a');
});
test('extension pages are removed when a blank helper tab finishes navigating', async () => {
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    tabs[0].url = 'chrome-extension://arcify/options.html';
    await store.run(async () => { store.track(tabs[0]); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 1), undefined);
});
test('migration recovers legacy groups whose IDs changed before the upgrade', async () => {
    delete local.spaceModelVersion;
    local.spaces = [space(42, [1])]; local.spaces[0].name = 'Work';
    local.spaces.push({ ...space(88, []), name: 'Home' });
    groups = [{ id: 77, title: 'Work', color: 'blue', windowId: 1 }, { id: 42, title: 'Unrelated', color: 'red', windowId: 1 }];
    tabs[0].groupId = 77;
    tabs[1].groupId = 42;
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    assert.equal(ownerOf(local.spaces, 1).name, 'Work');
    assert.equal(ownerOf(local.spaces, 2).name, 'Home');
    assert.deepEqual(mutations, []);
});
test('restart restores bookmark bindings even after navigation away from the pinned URL', async () => {
    session.spaceSession = false;
    local.pinnedTabStatesById = { 1: { bookmarkId: 'old-wrong' } };
    local.spaceTabSnapshot = [{ spaceId: 'b', section: 'spaceBookmarks', order: 0,
        url: 'https://navigated.test/', pinnedState: { bookmarkId: 'favorite', pinnedUrl: 'https://original.test/' } }];
    tabs = [{ id: 12, windowId: 1, url: 'https://navigated.test/' }];
    const store = new SpaceStore(); await store.dispatch({ action: 'get' });
    assert.deepEqual(local.spaces[1].spaceBookmarks, [12]);
    assert.equal(local.pinnedTabStatesById[12].bookmarkId, 'favorite');
    assert.equal(local.pinnedTabStatesById[1], undefined);
});
test('ordinary new-tab pages use the selected space even with an incidental opener', async () => {
    const store = new SpaceStore();
    await store.dispatch({ action: 'activate', spaceId: 'b', windowId: 1 });
    const tab = { id: 3, windowId: 1, openerTabId: 1, url: 'chrome://newtab/' };
    tabs.push(tab);
    await store.run(async () => { store.track(tab); await store.persist(); });
    assert.equal(ownerOf(local.spaces, 3).id, 'b');
});
function archivedTabFixture(record) {
    local.archivedTabs = [record];
    let nextId = 20;
    const created = [];
    chrome.tabs.create = async options => {
        assert.equal(options.active, false);
        const tab = { ...options, id: nextId++, windowId: 1, groupId: -1 };
        created.push(tab);
        return tab;
    };
    chrome.tabs.get = async id => {
        const tab = created.find(tab => tab.id === id);
        if (!tab) throw new Error('Missing tab');
        return tab;
    };
    chrome.tabs.remove = async id => { created.splice(created.findIndex(tab => tab.id === id), 1); };
    chrome.tabs.update = async (id, update) => Object.assign(await chrome.tabs.get(id), update);
    chrome.runtime.sendMessage = async () => ({ success: true, spaces: local.spaces });
    return created;
}

test('two archive views can restore a stored occurrence only once', async () => {
    const record = { spaceId: 'b', url: 'https://archive.test/reopen', name: 'Reopen', archivedAt: 101 };
    const created = archivedTabFixture(record);
    const outcomes = await Promise.all([Utils.restoreArchivedTab(record), Utils.restoreArchivedTab(record)]);
    assert.equal(created.length, 1);
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.deepEqual(local.archivedTabs, []);
    assert.equal(created[0].active, true);

    local.archivedTabs = [{ ...record, archivedAt: 102 }];
    assert.equal(await Utils.restoreArchivedTab(record), null);
    assert.equal(created.length, 1);
    assert.equal(local.archivedTabs.length, 1);
});

test('failed archive assignment or storage leaves a legacy record retryable without extra tabs', async () => {
    const legacy = { spaceId: 'b', url: 'https://archive.test/legacy', name: 'Legacy' };
    const created = archivedTabFixture(legacy);
    chrome.runtime.sendMessage = async () => ({ success: false });
    await assert.rejects(Utils.restoreArchivedTab(legacy));
    assert.deepEqual(local.archivedTabs, [legacy]);
    assert.deepEqual(created, []);

    chrome.runtime.sendMessage = async () => ({ success: true, spaces: local.spaces });
    const save = chrome.storage.local.set;
    chrome.storage.local.set = async () => { throw new Error('Could not save'); };
    await assert.rejects(Utils.restoreArchivedTab(legacy));
    assert.deepEqual(local.archivedTabs, [legacy]);
    assert.deepEqual(created, []);

    chrome.storage.local.set = save;
    const restored = await Utils.restoreArchivedTab(legacy);
    assert.equal(restored.url, legacy.url);
    assert.equal(created.length, 1);
    assert.equal(created[0].active, true);
    assert.deepEqual(local.archivedTabs, []);
});

test('archive rollback leaves a tab the user has taken over and keeps the original recovery record', async () => {
    const record = { spaceId: 'b', url: 'https://archive.test/original', name: 'Original', archivedAt: 101 };
    const created = archivedTabFixture(record);
    chrome.runtime.sendMessage = async () => {
        Object.assign(created[0], { active: true, pendingUrl: 'https://archive.test/another' });
        return { success: false };
    };
    await assert.rejects(Utils.restoreArchivedTab(record));
    assert.equal(created.length, 1);
    assert.deepEqual(local.archivedTabs, [record]);
});

test('a restored tab closed before activation can be recovered from the archive again', async () => {
    const record = { spaceId: 'b', url: 'https://archive.test/closed', name: 'Closed', archivedAt: 101 };
    const created = archivedTabFixture(record);
    chrome.tabs.update = async id => { await chrome.tabs.remove(id); throw new Error('Missing tab'); };
    await assert.rejects(Utils.restoreArchivedTab(record));
    assert.deepEqual(created, []);
    assert.deepEqual(local.archivedTabs, [record]);
});
test('explicit tab focus raises the window returned by Chrome', async () => {
    const actions = [];
    chrome.tabs.update = async (id, update) => { actions.push(['tab', id, update]); return { id, windowId: 22 }; };
    chrome.windows = { update: async (id, update) => actions.push(['window', id, update]) };
    await Utils.focusTab(2);
    assert.deepEqual(actions, [['tab', 2, { active: true }], ['window', 22, { focused: true }]]);
});
test('version-2 startup discovers Arcify bookmark spaces with group sync off', async () => {
    local.spaces = [];
    local.spaceRegistry = { project: { spaceUuid: 'saved-project', color: 'purple', bookmarkFolderId: 'project' } };
    const tree = { root: [{ id: 'project', title: 'Project' }, { id: 'loose', title: 'Not a space', url: 'https://loose.test/' }], project: [{ id: 'saved-link', title: 'Saved', url: 'https://saved.test/' }, { id: 'nested', title: 'Reading' }], nested: [] };
    chrome.bookmarks.getChildren = async id => structuredClone(tree[id] || []);
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.equal(store.spaces.length, 1);
    assert.equal(store.spaces[0].id, 'saved-project');
    assert.equal(store.spaces[0].bookmarkFolderId, 'project');
    assert.equal(store.spaces[0].color, 'purple');
    await store.dispatch({ action: 'get' });
    assert.equal(store.spaces.length, 1);
    assert.deepEqual(mutations, []);
    assert.equal(tree.project[0].id, 'saved-link');
});
test('sidebar reads discover later bookmark folders and follow folder renames by ID', async () => {
    let folders = [{ id: 'a', title: 'Renamed' }, { id: 'b', title: 'b' }];
    chrome.bookmarks.getChildren = async id => id === 'root' ? structuredClone(folders) : [];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.equal(store.spaces.find(s => s.id === 'a').name, 'Renamed');
    folders.push({ id: 'later', title: 'Synced later' });
    await store.dispatch({ action: 'get' });
    assert.equal(store.spaces.length, 3);
    assert.equal(store.spaces[2].bookmarkFolderId, 'later');
    assert.deepEqual(mutations, []);
});
test('space order follows the order of space folders under Arcify', async () => {
    let folders = [{ id: 'b', title: 'b' }, { id: 'loose', title: 'Loose', url: 'https://loose.test/' }, { id: 'a', title: 'a' }];
    chrome.bookmarks.getChildren = async id => id === 'root' ? structuredClone(folders) : [];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.deepEqual(store.spaces.map(s => s.id), ['b', 'a']);
    assert.deepEqual(local.spaces.map(s => s.id), ['b', 'a']);
    folders = [folders[2], folders[0], folders[1]];
    const after = await store.dispatch({ action: 'get' });
    assert.deepEqual(after.map(s => s.id), ['a', 'b']);
    assert.deepEqual(local.spaces.map(s => s.id), ['a', 'b']);
});

test('restart uses positions and unique window anchors for duplicate URLs', async () => {
    delete session.spaceSession;
    local.spaces = [space('a', [1, 3]), space('b', [2, 4, 5])];
    const duplicate = 'https://duplicate.test/';
    local.spaceTabSnapshot = [
        { tabId: 1, spaceId: 'a', section: 'temporaryTabs', order: 0, windowId: 1, index: 0, url: duplicate },
        { tabId: 2, spaceId: 'b', section: 'temporaryTabs', order: 0, windowId: 2, index: 0, url: duplicate },
        { tabId: 3, spaceId: 'a', section: 'temporaryTabs', order: 1, windowId: 1, index: 1, url: 'https://one.test/' },
        { tabId: 4, spaceId: 'b', section: 'temporaryTabs', order: 1, windowId: 2, index: 1, url: 'https://two.test/' },
        { tabId: 5, spaceId: 'b', section: 'temporaryTabs', order: 2, windowId: 2, index: 2, url: duplicate }
    ];
    tabs = [
        { id: 24, windowId: 11, index: 2, url: duplicate },
        { id: 22, windowId: 11, index: 0, url: duplicate },
        { id: 21, windowId: 12, index: 0, url: duplicate },
        { id: 23, windowId: 12, index: 1, url: 'https://one.test/' },
        { id: 25, windowId: 11, index: 1, url: 'https://two.test/' }
    ];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.deepEqual(local.spaces.map(space => space.temporaryTabs), [[21, 23], [22, 25, 24]]);
});

test('restart leaves ambiguous duplicates and legacy closed records unassigned', async () => {
    delete session.spaceSession;
    const duplicate = 'https://duplicate.test/';
    local.spaceTabSnapshot = [
        { tabId: 1, spaceId: 'a', section: 'temporaryTabs', order: 0, windowId: 1, index: 0, url: duplicate },
        { tabId: 2, spaceId: 'b', section: 'temporaryTabs', order: 0, windowId: 2, index: 0, url: duplicate },
        { tabId: 9, spaceId: 'b', section: 'temporaryTabs', order: 1, url: 'https://legacy-closed.test/' }
    ];
    tabs = [
        { id: 11, windowId: 12, index: 0, url: duplicate },
        { id: 12, windowId: 13, index: 0, url: duplicate },
        { id: 13, windowId: 13, index: 1, url: 'https://legacy-closed.test/' }
    ];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.deepEqual(local.spaces.map(space => space.temporaryTabs), [[11, 12, 13], []]);
    assert.equal(session.spaceRestoreQueue.some(record => record.tabId === 9), false);
});

test('unmatched startup entries do not take over an ordinary tab created later', async () => {
    delete session.spaceSession;
    local.spaceTabSnapshot = [{
        tabId: 2, spaceId: 'b', section: 'temporaryTabs', order: 0,
        windowId: 1, index: 1, url: 'https://missing.test/'
    }];
    tabs = [{ id: 11, windowId: 12, index: 0, url: 'https://one.test/' }];
    const store = new SpaceStore();
    store.install();
    await store.run(() => {});
    const ordinaryTab = { id: 12, windowId: 12, index: 1, url: 'https://missing.test/' };
    tabs.push(ordinaryTab);
    chrome.tabs.onCreated.emit(ordinaryTab);
    await store.run(() => store.persist());
    assert.equal(ownerOf(store.spaces, 12).id, 'a');
});

test('window-close recovery is session-local, position-matched, and expires', async t => {
    let now = 10_000;
    t.mock.method(Date, 'now', () => now);
    tabs[1].windowId = 2;
    tabs[1].index = 0;
    const store = new SpaceStore();
    store.install();
    await store.run(() => {});
    tabs.pop();
    chrome.tabs.onRemoved.emit(2, { windowId: 2, isWindowClosing: true });
    await store.run(() => store.persist());
    assert.equal(local.spaceTabSnapshot.some(record => record.tabId === 2), false);
    assert.equal(session.spaceRestoreQueue[0].expiresAt, now + restoreLifetime);
    const blank = { id: 14, windowId: 6, index: 0, url: 'chrome://newtab/' };
    tabs.push(blank);
    chrome.tabs.onCreated.emit(blank);
    await store.run(() => {});
    const navigated = { ...blank, url: 'https://two.test/' };
    tabs[tabs.length - 1] = navigated;
    chrome.tabs.onUpdated.emit(14, { url: navigated.url }, navigated);
    await store.run(() => {});
    assert.equal(ownerOf(store.spaces, 14).id, 'a');
    assert.equal(store.restoreQueue.length, 1);
    for (const tab of [
        { id: 3, windowId: 1, index: 0, url: 'https://two.test/' },
        { id: 4, windowId: 3, index: 1, url: 'https://two.test/' },
        { id: 5, windowId: 4, index: 0, url: 'https://two.test/' }
    ]) {
        tabs.push(tab);
        chrome.tabs.onCreated.emit(tab);
    }
    await store.run(() => store.persist());
    assert.deepEqual(local.spaces.map(space => space.temporaryTabs), [[1, 14, 3, 4], [5]]);
    assert.equal(session.spaceRestoreQueue.length, 0);

    tabs.pop();
    chrome.tabs.onRemoved.emit(5, { windowId: 4, isWindowClosing: true });
    await store.run(() => store.persist());
    now += restoreLifetime;
    const late = { id: 6, windowId: 5, index: 0, url: 'https://two.test/' };
    tabs.push(late);
    chrome.tabs.onCreated.emit(late);
    await store.run(() => store.persist());
    assert.equal(ownerOf(store.spaces, 6).id, 'a');
    assert.equal(session.spaceRestoreQueue.length, 0);
});

test('durable snapshot caps entries and skips oversize URLs without dropping live membership', async () => {
    tabs = [{ id: 1, windowId: 1, index: 0, url: `data:text/plain,${'x'.repeat(9000)}` },
        ...Array.from({ length: 520 }, (_, index) => ({
            id: index + 2, windowId: 1, index: index + 1, url: `https://many.test/${index}`
        }))];
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    assert.equal(local.spaces.flatMap(space => space.temporaryTabs).length, 521);
    assert.equal(local.spaceTabSnapshot.length, 500);
    assert.equal(local.spaceTabSnapshot.some(record => record.tabId === 1), false);
});

test('tab event bursts coalesce and explicit assignments await storage', async () => {
    const store = new SpaceStore();
    store.install();
    await store.run(() => {});
    const write = chrome.storage.local.set;
    let snapshotWrites = 0;
    let resolveSnapshot;
    const afterWrite = new Promise(resolve => { resolveSnapshot = resolve; });
    chrome.storage.local.set = async values => {
        await write(values);
        if (values.spaces) {
            snapshotWrites++;
            resolveSnapshot();
        }
    };
    for (const tab of [
        { id: 3, windowId: 1, index: 2, url: 'https://three.test/' },
        { id: 4, windowId: 1, index: 3, url: 'https://four.test/' },
        { id: 5, windowId: 1, index: 4, url: 'https://five.test/' }
    ]) {
        tabs.push(tab);
        chrome.tabs.onCreated.emit(tab);
    }
    await store.run(() => {});
    assert.equal(ownerOf(store.spaces, 5).id, 'a');
    assert.equal(snapshotWrites, 0);
    await afterWrite;
    await store.run(() => {});
    assert.equal(snapshotWrites, 1);
    assert.equal(ownerOf(local.spaces, 5).id, 'a');

    chrome.tabs.onActivated.emit({ tabId: 1, windowId: 1 });
    await store.dispatch({ action: 'assign', tabId: 5, spaceId: 'b', pinned: true });
    assert.equal(snapshotWrites, 2);
    assert.deepEqual(local.spaces[1].spaceBookmarks, [5]);
});

test('storage failure reaches callers and exposes only a status code to sidebars', async () => {
    const store = new SpaceStore();
    await store.dispatch({ action: 'get' });
    const notices = [];
    chrome.runtime.sendMessage = async message => notices.push(message);
    const write = chrome.storage.local.set;
    chrome.storage.local.set = async () => { throw new Error('QUOTA_BYTES exceeded'); };
    await assert.rejects(store.dispatch({ action: 'assign', tabId: 2, spaceId: 'a' }), {
        code: 'space_storage_unavailable', message: 'Space storage is unavailable.'
    });
    assert.equal(ownerOf(local.spaces, 2).id, 'b');
    chrome.storage.local.set = write;
    await store.dispatch({ action: 'get' });
    assert.equal(ownerOf(local.spaces, 2).id, 'a');
    assert.deepEqual(notices, [
        { type: 'spaceStoreStatus', code: 'space_storage_unavailable' },
        { type: 'spaceStoreStatus', code: null }
    ]);
});

for (const area of ['local', 'session']) {
    test(`a patch rejected by ${area} storage restores the last durable membership`, async () => {
        const store = new SpaceStore();
        const before = await store.dispatch({ action: 'get' });
        const after = structuredClone(before);
        after[0].temporaryTabs = [];
        after[1].temporaryTabs.push(1);
        const write = chrome.storage[area].set;
        chrome.storage[area].set = async () => { throw new Error('Synthetic storage failure'); };
        await assert.rejects(store.dispatch({ action: 'patch', before, after }), { code: 'space_storage_unavailable' });
        const expected = area === 'local' ? 'a' : 'b';
        assert.equal(ownerOf(store.spaces, 1).id, expected);
        assert.equal(ownerOf(local.spaces, 1).id, expected);
        chrome.storage[area].set = write;
        const recovered = await store.dispatch({ action: 'get', discoverBookmarks: false });
        assert.equal(ownerOf(recovered, 1).id, expected);
        assert.equal(ownerOf(local.spaces, 1).id, expected);
    });
}

for (const deletion of ['Space', 'bookmark folder']) {
    test(`a drag into a deleted ${deletion} leaves the original tab assigned`, async () => {
        const store = new SpaceStore();
        const before = await store.dispatch({ action: 'get' });
        const after = structuredClone(before);
        after[0].temporaryTabs = [];
        after[1].temporaryTabs.push(1);
        if (deletion === 'Space') await store.dispatch({ action: 'patch', before, after: before.slice(0, 1) });
        await assert.rejects(store.dispatch({
            action: 'patch', before, after, dropDestination: 'b',
            dropTransfers: [[1, { spaceId: 'b', section: 'temporaryTabs' }]]
        }), { code: 'space_drop_conflict' });
        assert.equal(ownerOf(store.spaces, 1).id, 'a');
        assert.equal(ownerOf(local.spaces, 1).id, 'a');
    });
}
