import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../sidebar.js', import.meta.url), 'utf8');
const start = source.indexOf('async function moveTabToSpace(');
const end = source.indexOf('// The bookmark is the durable favorite', start);
const functionSource = source.slice(start, end).trim();

test('native unpin after closure leaves membership/DOM untouched and releases the move lock', async () => {
    const spaces = [{ id: 'home', temporaryTabs: [8], spaceBookmarks: [9], lastTab: 9 }];
    const before = structuredClone(spaces);
    const processingTabMoves = new Set();
    const move = vm.runInNewContext(`(${functionSource})`, {
        spaces, processingTabMoves,
        chrome: { tabs: { get: async () => { throw new Error('No tab with id: 9.'); } } },
        document: { querySelector() { assert.fail('Closed-tab move must not touch the DOM'); } },
        saveSpaces() { assert.fail('Closed-tab move must not save changed membership'); },
    });
    await move(9, 'home');
    assert.deepEqual(spaces, before);
    assert.equal(processingTabMoves.size, 0);
});

test('other native lookup failures remain visible and release the move lock', async () => {
    const spaces = [{ id: 'home', temporaryTabs: [8], spaceBookmarks: [9], lastTab: 9 }];
    const before = structuredClone(spaces);
    const processingTabMoves = new Set();
    const move = vm.runInNewContext(`(${functionSource})`, {
        spaces, processingTabMoves,
        chrome: { tabs: { get: async () => { throw new Error('Native API unavailable'); } } },
    });
    await assert.rejects(move(9, 'home'), /Native API unavailable/);
    assert.deepEqual(spaces, before);
    assert.equal(processingTabMoves.size, 0);
});

test('a destination removed during native lookup leaves the source membership untouched', async () => {
    const original = { id: 'source', temporaryTabs: [9], spaceBookmarks: [], lastTab: 9 };
    const spaces = [structuredClone(original), { id: 'target', temporaryTabs: [], spaceBookmarks: [] }];
    const processingTabMoves = new Set();
    let release;
    const move = vm.runInNewContext(`(${functionSource})`, {
        spaces, processingTabMoves, Logger: { warn() {} },
        chrome: { tabs: { get: () => new Promise(resolve => { release = resolve; }) } },
        document: { querySelector() { assert.fail('Canceled move must not change DOM'); } },
        saveSpaces() { assert.fail('Canceled move must not save a partial membership change'); },
    });
    const pending = move(9, 'target');
    spaces.pop();
    release({ id: 9, windowId: 1 });
    await pending;
    assert.deepEqual(spaces, [original]);
    assert.equal(processingTabMoves.size, 0);
});

test('native unpin moves only the Space row and leaves the Favorite button for grid reconciliation', async () => {
    const spaces = [{ id: 'home', temporaryTabs: [], spaceBookmarks: [] }];
    const processingTabMoves = new Set();
    const effects = [];
    const button = { remove: () => effects.push('remove-favorite-button') };
    const oldRow = { remove: () => effects.push('remove-old-row') };
    const newRow = {};
    const container = { children: [], appendChild: row => effects.push(row) };
    const move = vm.runInNewContext(`(${functionSource})`, {
        spaces, processingTabMoves, currentWindow: { id: 1 },
        chrome: { tabs: { get: async () => ({ id: 9, windowId: 1, pinned: false }) } },
        document: { querySelector: selector => ({
            '[data-tab-id="9"]': button, // The grid precedes the Space rows in the document.
            '.tab[data-tab-id="9"]': oldRow,
            '[data-space-id="home"]': { querySelector: () => container },
        })[selector] },
        createTabElement: async () => newRow,
        saveSpaces: () => effects.push('save-membership'),
    });
    await move(9, 'home');
    assert.deepEqual(effects, ['remove-old-row', newRow, 'save-membership']);
    assert.deepEqual(spaces[0].temporaryTabs, [9]);
    assert.equal(processingTabMoves.size, 0);
});

for (const bound of [true, false]) {
    test(`native pinning ${bound ? 'a bound Space pin refreshes its saved row' : 'a temporary row does not dirty bookmarks'}`, async () => {
        const spaces = [{ id: 'home', spaceBookmarks: bound ? [9] : [], temporaryTabs: bound ? [] : [9] }];
        const effects = [];
        const row = {
            dataset: bound ? { bookmarkId: '8' } : {},
            querySelector: () => null,
            remove: () => effects.push('remove-row'),
        };
        let update;
        const onUpdated = source.slice(source.indexOf('function handleTabUpdate('), source.indexOf('const removingTabIds'));
        const handler = vm.runInNewContext(`(${onUpdated.trim()})`, {
            spaces, Logger: { log() {} }, openingBookmark: () => false, isAudioOnlyTabChange: () => false,
            releasingFavoriteTabs: new Set(), chrome: { windows: { getCurrent: (_, callback) => { update = callback({ id: 1 }); } } },
            document: { querySelector: () => row }, editorSessions: { dispose() {} }, disposeEditorsInElement() {},
            Utils: { removePinnedTabState: async id => effects.push(`detach-${id}`) },
            saveSpaces: () => effects.push('save-membership'),
            scheduleBookmarkRefresh: () => effects.push('refresh-bookmarks'),
            updatePinnedFavicons: () => effects.push('refresh-grid'),
        });
        handler(9, { pinned: true }, { id: 9, windowId: 1, pinned: true, url: 'https://same.test/' });
        await update;
        assert.deepEqual(spaces, [{ id: 'home', spaceBookmarks: [], temporaryTabs: [] }]);
        assert.deepEqual(effects, ['detach-9', 'save-membership', 'remove-row',
            ...(bound ? ['refresh-bookmarks'] : []), 'refresh-grid']);
    });
}
