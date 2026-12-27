import { Utils } from './utils.js';
import { LocalStorage } from './localstorage.js';
import { Logger } from './logger.js';

export const SPACE_PIN_NAME_DEFAULTS = 'spacePinNameDefaults';

// Relocation events must wait until an extension-initiated move commits or
// rolls back. A native move has no sidebar transaction holding this lock.
export function withSpacePinMoves(operation) {
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request('spacePinMoves', operation) : operation();
}

// Follow current ancestry only for bookmarks already referenced by live or
// recoverable tabs. Chrome may emit only the moved folder's ID, so check those
// ancestor paths without walking the native bookmark tree or its subtrees.
export async function getMovedPinPlacements(spaces, boundIds, movedIds) {
    const placements = new Map();
    if (!boundIds.size) return placements;
    const reads = new Map();
    const read = id => {
        if (!reads.has(id)) reads.set(id, chrome.bookmarks.get(id).then(([node]) => node, () => null));
        return reads.get(id);
    };
    const spaceByFolder = new Map(spaces.map(space => [space.bookmarkFolderId, space.id]));
    const movedFolders = new Set();
    for (const id of movedIds) {
        // Relocating a Space's own folder is not an ordinary nested-folder move.
        if (boundIds.has(id) || spaceByFolder.has(id)) continue;
        const node = await read(id);
        if (node && !node.url) movedFolders.add(id);
    }
    if (!movedFolders.size && ![...movedIds].some(id => boundIds.has(id))) return placements;
    const root = await LocalStorage.getArcifyFolder();
    if (!root) return placements;
    movedFolders.delete(root.id);
    for (const id of boundIds) {
        let affected = movedIds.has(id);
        if (!affected && !movedFolders.size) continue;
        const bookmark = await read(id);
        if (!bookmark?.url) continue;
        let parentId = bookmark.parentId;
        const visited = new Set();
        // A Space ID means managed, null means proven unmanaged. A failed or
        // incomplete read never proves the bookmark has left its Space.
        let destination;
        while (parentId && !visited.has(parentId)) {
            if (parentId === root.id) { destination = null; break; }
            visited.add(parentId);
            if (movedFolders.has(parentId)) affected = true;
            const parent = await read(parentId);
            if (!parent || parent.url) break;
            if (parent.parentId === root.id) { destination = spaceByFolder.get(parent.id); break; }
            if (parent.parentId == null) { destination = null; break; }
            parentId = parent.parentId;
        }
        if (affected && destination !== undefined) placements.set(id, destination);
    }
    return placements;
}

export function bookmarkPageForTab(tab) {
    const url = tab?.pendingUrl || tab?.url;
    if (!url) return null;
    return { url, title: url === tab.url ? tab.title || url : url };
}

export async function getSpacePinNameDefaults() {
    const { [SPACE_PIN_NAME_DEFAULTS]: defaults = {} } = await chrome.storage.local.get(SPACE_PIN_NAME_DEFAULTS);
    return defaults;
}

function withPinNames(operation) {
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request(SPACE_PIN_NAME_DEFAULTS, operation) : operation();
}

async function saveNameDefault(defaults, id, title) {
    const next = { ...defaults };
    if (title === null) delete next[id];
    else next[id] = title;
    await chrome.storage.local.set({ [SPACE_PIN_NAME_DEFAULTS]: next });
}

// The bookmark holds the visible name. The original title proves a user edit
// and supplies the automatic title when an alias is cleared while away.
export function editSpacePin(space, bookmarkId, update) {
    return withPinNames(async () => {
        const defaults = await getSpacePinNameDefaults();
        const bookmark = await getSpaceBookmarkById(space, bookmarkId);
        if (!bookmark) throw new Error('The favorite binding is no longer valid for this space.');
        const original = typeof defaults[bookmark.id] === 'string' ? defaults[bookmark.id] : null;
        const { changes, nameDefault = original } = update(bookmark, original);
        if (nameDefault !== original) await saveNameDefault(defaults, bookmark.id, nameDefault);
        try {
            if (nameDefault !== original && !await getSpaceBookmarkById(space, bookmarkId)) {
                throw new Error('The favorite binding is no longer valid for this space.');
            }
            const updated = await chrome.bookmarks.update(bookmark.id, changes);
            return nameDefault === null ? '' : updated.title;
        } catch (error) {
            if (nameDefault !== original) await chrome.storage.local.set({ [SPACE_PIN_NAME_DEFAULTS]: defaults });
            throw error;
        }
    });
}

// Hold the same binding lock as Unpin. A saved row can have a live tab in
// several windows, but only the tab whose menu was opened supplies the URL.
export function updateSpacePinUrl(space, bookmarkId, tabId, windowId) {
    return Utils.withPinnedTabStates(async () => {
        const bindings = await Utils.getPinnedTabStates();
        if (!bookmarkId || !space?.spaceBookmarks.includes(tabId) || bindings[tabId]?.bookmarkId !== bookmarkId) {
            throw new Error('This tab is no longer bound to the saved bookmark.');
        }
        const tab = await chrome.tabs.get(tabId);
        const { url, title } = tab;
        if (!url || tab.windowId !== windowId || tab.pinned || tab.incognito || (tab.pendingUrl && tab.pendingUrl !== url)) {
            throw new Error('The tab is no longer available or is still navigating.');
        }
        await editSpacePin(space, bookmarkId, (_bookmark, original) => ({
            changes: { url, ...(original === null && title && { title }) },
            nameDefault: original === null ? null : title || original,
        }));
        for (const binding of Object.values(bindings)) {
            if (binding.bookmarkId === bookmarkId) binding.pinnedUrl = url;
        }
        // The native bookmark has committed. A failed fallback cache write
        // must not report the edit as rejected or prevent a sidebar refresh.
        await Utils.savePinnedTabStates(bindings)
            .catch(error => Logger.warn('Could not cache the updated bookmark URL.', error));
    });
}

export async function restoreSpacePin({ parentId, index, title, url, nameDefault }) {
    const siblings = await chrome.bookmarks.getChildren(parentId);
    const bookmark = await chrome.bookmarks.create({ parentId, title, url, index: Math.min(index, siblings.length) });
    if (typeof nameDefault === 'string') {
        await withPinNames(async () => saveNameDefault(await getSpacePinNameDefaults(), bookmark.id, nameDefault))
            .catch(error => Logger.warn('The bookmark was restored, but its automatic title could not be saved.', error));
    }
    return bookmark;
}

export async function restoreSpacePinBatch(removed, restoreTabs) {
    const bindings = [];
    try {
        // Bookmark indices refer to siblings, so insert earlier siblings first.
        for (const item of [...removed].sort((a, b) => a.index - b.index)) {
            const { id: bookmarkId } = await restoreSpacePin(item);
            if (item.tabId) bindings.push({ spaceId: item.spaceId, tabId: item.tabId, index: item.favoriteIndex,
                bookmarkId, fromSpaceId: item.fromSpaceId ?? item.spaceId });
            for (const { id, index } of item.relatedTabs || []) {
                bindings.push({ spaceId: item.spaceId, tabId: id, index, bookmarkId, fromSpaceId: item.spaceId });
            }
        }
    } finally {
        // Even if a later bookmark could not be recreated, attach tabs to the
        // exact bookmarks already restored, without issuing another creation.
        if (bindings.length) await restoreTabs(bindings);
    }
}

export function forgetRemovedSpacePinNames(id, node) {
    const removedIds = [id];
    const descendants = [...(node?.children || [])];
    while (descendants.length) {
        const child = descendants.pop();
        removedIds.push(child.id);
        if (child.children) descendants.push(...child.children);
    }
    return withPinNames(async () => {
        const defaults = await getSpacePinNameDefaults();
        const removed = removedIds.filter(id => Object.hasOwn(defaults, id));
        if (!removed.length) return;
        for (const id of removed) delete defaults[id];
        await chrome.storage.local.set({ [SPACE_PIN_NAME_DEFAULTS]: defaults });
    });
}

export async function getSpaceBookmarkFolder(space) {
    if (!space?.bookmarkFolderId) throw new Error('This space has no bookmark folder association.');
    const [folder] = await chrome.bookmarks.get(space.bookmarkFolderId);
    if (!folder || folder.url) throw new Error('The bookmark folder for this space is unavailable.');
    const root = await LocalStorage.getArcifyFolder();
    if (!root || String(folder.parentId) !== String(root.id)) {
        throw new Error('The bookmark folder is no longer inside the PrismArc bookmark folder.');
    }
    return folder;
}

export async function isFolderInBookmarkRoot(folderId, rootId) {
    while (folderId && folderId !== rootId) {
        const [folder] = await chrome.bookmarks.get(folderId);
        if (!folder || folder.url) return false;
        folderId = folder.parentId;
    }
    return Boolean(rootId) && folderId === rootId;
}

export async function getSpaceBookmarkTree(space) {
    const folder = await getSpaceBookmarkFolder(space);
    const read = async node => ({
        ...node,
        children: await Promise.all((await chrome.bookmarks.getChildren(node.id)).map(child =>
            child.url ? Promise.resolve({ ...child }) : read(child)))
    });
    return read(folder);
}

export async function getSpaceBookmarkById(space, bookmarkId) {
    if (!bookmarkId) return null;
    const folder = await getSpaceBookmarkFolder(space);
    async function find(parentId) {
        for (const node of await chrome.bookmarks.getChildren(parentId)) {
            if (String(node.id) === String(bookmarkId)) return node.url ? node : null;
            if (!node.url) {
                const match = await find(node.id);
                if (match) return match;
            }
        }
        return null;
    }
    return find(folder.id);
}

export function removeSpacePin(space, tab) {
    return withPinNames(async () => {
        const binding = tab.id ? await Utils.getPinnedTabState(tab.id) : null;
        const bookmarkId = tab.bookmarkId || binding?.bookmarkId;
        if (!bookmarkId) throw new Error('Cannot remove a favorite without its bookmark identity.');
        const nameDefault = (await getSpacePinNameDefaults())[bookmarkId];
        const bookmark = await getSpaceBookmarkById(space, bookmarkId);
        if (!bookmark) return null;
        const { parentId, index, title, url } = bookmark;
        await chrome.bookmarks.remove(bookmark.id);
        // Keep the bookmark details because Chrome cannot recover them after deletion.
        return { parentId, index, title, url, ...(typeof nameDefault === 'string' && { nameDefault }) };
    });
}
