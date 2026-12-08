import { getLiveTab } from './chromeHelper.js';
import { AIR_TRAFFIC_RULE_LIMIT, AIR_TRAFFIC_RULES_KEY, compileAirTrafficRule, findAirTrafficDestination, readAirTrafficRules, sameAirTrafficRules } from './air-traffic.js';
import { Logger } from './logger.js';
import { isPracticeUrl } from './tour-practice.js';
import { syncSpaceGroups } from './tab-group-sync.js';
import { LocalStorage } from './localstorage.js';
import { getMovedPinPlacements, getSpaceBookmarkById, getSpaceBookmarkFolder, isFolderInBookmarkRoot, removeSpacePin, withSpacePinMoves } from './space-bookmarks.js';
import { Utils } from './utils.js';
import { APPEARANCE_THEME_KEY, DEFAULT_SPACE_COLOR, LIGHT_SPACE_COLOR, isAppearanceTheme } from './space-colors.js';
import { beginUngroupedCohort, boundRestoreRecords, groupedWindowUrl, matchGroupedWindowRestore, matchStartupRestores,
    matchUngroupedWindowRestore, restoreLifetime, restoreUrl, ungroupedCreationUrl } from './space-restore.js';

const sections = ['spaceBookmarks', 'temporaryTabs'];
export const tabIds = space => sections.flatMap(key => space?.[key] || []);
export const ownerOf = (spaces, tabId) => spaces.find(space => tabIds(space).includes(tabId));
export const resolveDefaultSpace = (spaces, name = 'Home') => spaces.find(space => space.name === name) || spaces[0];
const clone = value => structuredClone(value);
const savedAirTrafficRules = rules => rules.map(({ pattern, spaceId }) => ({ pattern, spaceId }));
const persistenceDelay = 150;
const storageUnavailable = cause => Object.assign(new Error('Space storage is unavailable.', { cause }),
    { code: 'space_storage_unavailable' });
const bookmarksUnavailable = cause => Object.assign(new Error('The space bookmark folders are unavailable.', { cause }),
    { code: 'bookmark_folder_unavailable' });

async function storageCall(operation) {
    try { return await operation(); }
    catch (error) { throw storageUnavailable(error); }
}
// Only use native IDs after Chrome reports an in-place extension reload.
// A tab's index can move before the previous worker flushes its snapshot.
function matchReloadTabs(records, liveById) {
    const matches = new Map();
    const seen = new Set();
    for (const record of records) {
        const id = record.tabId;
        if (seen.has(id)) {
            matches.delete(id);
            continue;
        }
        seen.add(id);
        const tab = liveById.get(id);
        if (tab && !tab.pinned && !tab.incognito && tab.windowId === record.windowId && restoreUrl(tab) === record.url) {
            matches.set(id, record);
        }
    }
    return matches;
}

// The service worker is the only writer. UI patches express changes relative to the
// panel's previous view, so a stale panel cannot erase tabs created in another window.
export function applySpacePatch(current, before, after) {
    const removed = new Set(before.filter(s => !after.some(n => n.id === s.id)).map(s => s.id));
    let result = clone(current.filter(s => !removed.has(s.id)));
    for (const next of after) {
        const prev = before.find(s => s.id === next.id);
        let target = result.find(s => s.id === next.id);
        if (!target) {
            if (prev) continue; // A different panel deleted this space.
            target = { ...clone(next), spaceBookmarks: [], temporaryTabs: [] };
            result.push(target);
        }
        for (const [key, value] of Object.entries(next)) {
            if (!sections.includes(key) && JSON.stringify(value) !== JSON.stringify(prev?.[key])) target[key] = clone(value);
        }
        for (const key of sections) {
            const oldIds = prev?.[key] || [];
            const newIds = next[key] || [];
            if (JSON.stringify(oldIds) === JSON.stringify(newIds)) continue;
            const deleted = oldIds.filter(id => !newIds.includes(id));
            const added = newIds.filter(id => !oldIds.includes(id));
            for (const id of added) {
                for (const space of result) for (const section of sections) space[section] = space[section].filter(t => t !== id);
            }
            const existing = target[key].filter(id => !deleted.includes(id));
            target[key] = [...newIds.filter(id => existing.includes(id) || added.includes(id)), ...existing.filter(id => !newIds.includes(id))];
        }
    }
    if (JSON.stringify(before.map(s => s.id)) !== JSON.stringify(after.map(s => s.id))) {
        result.sort((a, b) => {
            const rank = s => { const i = after.findIndex(n => n.id === s.id); return i < 0 ? after.length : i; };
            return rank(a) - rank(b);
        });
    }
    return result;
}

export class SpaceStore {
    constructor() {
        this.chain = Promise.resolve();
        this.initialized = false;
        this.restoredDestinations = new Map();
        this.closedRestoreBatches = new Map();
        this.ungroupedRestoreCohorts = new Map();
        this.deferredGroupedRoutes = new Map();
        this.retainedNativeOrders = new Map();
        this.nativeLayouts = new Map();
        this.prunedTabMembership = new Map();
        this.removedBookmarkIds = new Set();
        this.movedBookmarkIds = new Set();
    }
    enqueue(operation) {
        const pending = this.chain.then(operation);
        this.chain = pending.catch(() => {});
        return pending;
    }
    run(operation) {
        return this.enqueue(async () => { await this.initialize(); return operation(); });
    }
    favoriteContext(windowId) {
        return this.run(() => ({
            spaceIds: this.spaces.map(space => space.id),
            initialSpaceIds: this.initialSpaceIds,
            activeSpaceId: (this.spaces.find(space => space.id === this.active[windowId]) ||
                this.spaces.find(space => space.id === this.lastActiveSpaceId) ||
                resolveDefaultSpace(this.spaces, this.defaultSpaceName))?.id
        }));
    }
    appearanceTheme({ action, theme, windowId, tabId }) {
        return this.enqueue(async () => {
            if (action === 'get') {
                const stored = await chrome.storage.local.get(APPEARANCE_THEME_KEY);
                if (isAppearanceTheme(stored[APPEARANCE_THEME_KEY])) return stored[APPEARANCE_THEME_KEY];
                // Take one snapshot of the old per-space choice on upgrade.
                await this.initialize();
                const space = this.spaces.find(item => item.id === this.active[windowId])
                    || ownerOf(this.spaces, tabId)
                    || this.spaces.find(item => item.id === this.lastActiveSpaceId)
                    || this.spaces[0];
                theme = space?.color === LIGHT_SPACE_COLOR ? 'light' : 'dark';
            } else if (action !== 'set' || !isAppearanceTheme(theme)) {
                throw new Error('Choose a light or dark appearance.');
            }
            await chrome.storage.local.set({ [APPEARANCE_THEME_KEY]: theme });
            return theme;
        });
    }
    airTraffic({ action, rules, expectedRules }) {
        return this.enqueue(async () => {
            const data = await storageCall(() => chrome.storage.local.get([AIR_TRAFFIC_RULES_KEY, 'spaces', 'spaceModelVersion']));
            const current = readAirTrafficRules(data[AIR_TRAFFIC_RULES_KEY]);
            if (action === 'get') return current;
            if (action !== 'set') throw new Error('Unknown Air Traffic action.');
            if (expectedRules !== undefined && !sameAirTrafficRules(current, expectedRules)) {
                throw Object.assign(new Error('Air Traffic rules changed. Review the latest rules and try again.'),
                    { code: 'air_traffic_conflict' });
            }
            if (!Array.isArray(rules) || rules.length > AIR_TRAFFIC_RULE_LIMIT) {
                throw new Error(`Save up to ${AIR_TRAFFIC_RULE_LIMIT} Air Traffic rules.`);
            }
            // Stable Space IDs are persisted already on established profiles. Editing
            // rules needs those IDs, while routing initializes tab and bookmark state.
            if (!this.initialized && !(data.spaceModelVersion === 2 && Array.isArray(data.spaces) && data.spaces.length)) {
                await this.initialize();
            }
            const spaces = this.initialized ? this.spaces : data.spaces;
            const compiled = rules.map((rule, index) => {
                const compiledRule = compileAirTrafficRule(rule);
                if (!compiledRule) throw new Error(`Enter a valid URL pattern and Space for rule ${index + 1}.`);
                const { pattern, spaceId } = compiledRule;
                if (!spaces.some(space => space.id === spaceId) &&
                    !current.some(rule => rule.spaceId === spaceId && rule.pattern === pattern)) {
                    throw new Error(`The Space for rule ${index + 1} is no longer available.`);
                }
                return compiledRule;
            });
            const saved = savedAirTrafficRules(compiled);
            await storageCall(() => chrome.storage.local.set({ [AIR_TRAFFIC_RULES_KEY]: saved }));
            this.airTrafficRules = compiled;
            return saved;
        });
    }
    async makeSpace(name, color, folder = null) {
        if (!folder) {
            try { folder = await LocalStorage.getOrCreateSpaceFolder(name); }
            catch (error) {
                if (error.code === 'space_storage_unavailable') throw error;
                throw bookmarksUnavailable(error);
            }
        }
        const entry = await storageCall(() =>
            LocalStorage.getOrCreateSpaceRegistryEntry(folder.id, { name, color: color || DEFAULT_SPACE_COLOR }));
        return { id: entry.spaceUuid, spaceUuid: entry.spaceUuid, uuid: entry.spaceUuid,
            bookmarkFolderId: folder.id, name, color: color || entry.color || DEFAULT_SPACE_COLOR, spaceBookmarks: [], temporaryTabs: [] };
    }
    async initialize({ workerWakeOnly = false } = {}) {
        if (this.initialized) return;
        const session = await storageCall(() => chrome.storage.session.get([
            'spaceSession', 'spaceRestoreQueue', 'spaceRestoreWindows', 'spaceKnownWindows', 'spaceStartupPending', 'activeSpaces',
            'lastActiveSpaceId', 'restoredTabRanks', 'pendingRestoredTabs'
        ]));
        if (workerWakeOnly && !session.spaceSession) return;
        const data = await storageCall(() => chrome.storage.local.get([
            'spaces', 'spaceModelVersion', 'spaceTabSnapshot', 'archivedTabs', 'lastActiveSpaceId', 'defaultSpaceName',
            AIR_TRAFFIC_RULES_KEY, 'syncTabGroups'
        ]));
        this.spaces = data.spaces || [];
        this.groupSyncEnabled = Boolean(data.syncTabGroups);
        const rules = data[AIR_TRAFFIC_RULES_KEY];
        this.airTrafficRules = Array.isArray(rules) ?
            rules.slice(0, AIR_TRAFFIC_RULE_LIMIT).map(compileAirTrafficRule).filter(Boolean) : [];
        this.restoreQueue = [];
        this.restoreWindows = new Map();
        this.startupPending = new Set();
        this.snapshotByTab = new Map();
        this.restoredMetadata = [];
        this.restoredRanks = new Map(session.restoredTabRanks || []);
        this.active = session.activeSpaces || {};
        this.lastActiveSpaceId = session.lastActiveSpaceId || data.lastActiveSpaceId || null;
        this.defaultSpaceName = data.defaultSpaceName || 'Home';
        const live = await chrome.tabs.query({});
        this.rememberNativeLayout(new Map(live.map(tab => [tab.id, tab])));
        this.knownWindows = new Set(live.map(tab => tab.windowId));
        let startupMatches = new Map();
        if (data.spaceModelVersion !== 2) {
            const idMap = new Map();
            const migrated = [];
            const legacyGroups = this.spaces.length ? await chrome.tabGroups.query({}) : [];
            for (const old of this.spaces) {
                const space = await this.makeSpace(old.name, old.color);
                idMap.set(old.id, space.id);
                // Legacy groups are read once to preserve existing users' membership.
                const namedGroups = legacyGroups.filter(g => g.title === old.name);
                const legacyIds = new Set(namedGroups.length ? namedGroups.map(g => g.id) : [old.id]);
                const members = live.filter(t => legacyIds.has(t.groupId) && !t.pinned);
                const pinned = old.spaceBookmarks || [];
                space.spaceBookmarks = members.filter(t => pinned.includes(t.id)).map(t => t.id);
                space.temporaryTabs = members.filter(t => !pinned.includes(t.id)).map(t => t.id);
                const existing = migrated.find(s => s.id === space.id);
                if (existing) {
                    for (const key of sections) existing[key].push(...space[key]);
                } else migrated.push(space);
            }
            this.spaces = migrated;
            if (migrated.length) await storageCall(() => chrome.storage.local.set({ tabGroupImportDismissed: true }));
            if (data.archivedTabs) await storageCall(() => chrome.storage.local.set({
                archivedTabs: data.archivedTabs.map(t => ({ ...t, spaceId: idMap.get(t.spaceId) || t.spaceId }))
            }));
        } else if (!session.spaceSession) {
            // Older versions mixed closed tabs into the durable snapshot. A recorded
            // ID must still be listed as live in the saved space and section.
            const records = (data.spaceTabSnapshot || []).filter(record => sections.includes(record?.section) &&
                this.spaces.some(space => space.id === record.spaceId &&
                    (record.tabId == null || space[record.section]?.includes(record.tabId))));
            if (this.extensionReloaded && !this.browserStarting) {
                const matches = matchReloadTabs(boundRestoreRecords(records), this.liveDetails);
                this.reloadedTabIds = new Set(matches.keys());
                for (const space of this.spaces) {
                    for (const key of sections) space[key] = (space[key] || []).filter(id => {
                        const record = matches.get(id);
                        return record?.spaceId === space.id && record.section === key;
                    });
                    if (matches.get(space.lastTab)?.spaceId !== space.id) delete space.lastTab;
                }
                for (const [id, record] of matches) {
                    const tab = this.liveDetails.get(id);
                    if (tab.status !== 'complete' || tab.discarded || tab.pendingUrl) this.keepRestoredDestination(id, record.url);
                }
            } else {
                // Native IDs can be reused after a browser restart. Only use URL
                // and layout evidence in this path, even if the old IDs all exist.
                const expiresAt = Date.now() + restoreLifetime;
                this.restoreQueue = boundRestoreRecords(records.map(record => ({ ...record, source: 'startup', expiresAt })));
                startupMatches = matchStartupRestores(this.restoreQueue, live);
                this.startupPending = new Set(live.filter(tab => !tab.pinned && !tab.incognito &&
                    !tab.url && !tab.pendingUrl).map(tab => tab.id));
                this.spaces.forEach(s => { s.spaceBookmarks = []; s.temporaryTabs = []; delete s.lastTab; });
            }
            this.active = {};
            this.restoredRanks.clear();
            this.resetTabMetadata = true;
        } else {
            this.restoreQueue = session.spaceRestoreQueue || [];
            this.pruneRestoreQueue();
            if (session.spaceKnownWindows) {
                this.knownWindows = new Set(session.spaceKnownWindows.filter(id => this.knownWindows.has(id)));
            }
            this.restoreWindows = new Map((session.spaceRestoreWindows || [])
                .filter(([id, state]) => this.knownWindows.has(id) && state.expiresAt > Date.now()));
            this.startupPending = new Set(session.spaceStartupPending || []);
            this.snapshotByTab = new Map((data.spaceTabSnapshot || []).filter(record => record?.tabId)
                .map(record => [record.tabId, record]));
            for (const id of session.pendingRestoredTabs || []) {
                const saved = this.snapshotByTab.get(id);
                const tab = this.liveDetails.get(id);
                if (saved && tab && (tab.status !== 'complete' || tab.discarded || tab.pendingUrl)) {
                    this.keepRestoredDestination(id, saved.url);
                }
            }
        }
        await this.discoverBookmarkSpaces();
        if (!this.spaces.length) {
            this.spaces.push(await this.makeSpace(this.defaultSpaceName));
        }
        await storageCall(() => LocalStorage.syncSpaceRegistryColors(this.spaces));
        const valid = new Set(live.map(t => t.id));
        for (const space of this.spaces) for (const key of sections) space[key] = (space[key] || []).filter(id => valid.has(id));
        for (const tab of live) this.track(tab, startupMatches.get(tab.id));
        // Rebuild a missing per-window selection from the active owned tab. Session
        // storage survives worker restarts, but not a full browser restart.
        for (const tab of live.filter(tab => tab.active && !this.active[tab.windowId])) {
            const owner = ownerOf(this.spaces, tab.id);
            if (owner) this.active[tab.windowId] = owner.id;
        }
        if (!this.spaces.some(space => space.id === this.lastActiveSpaceId)) {
            this.lastActiveSpaceId = Object.values(this.active)
                .find(spaceId => this.spaces.some(space => space.id === spaceId)) || null;
        }
        this.initialSpaceIds = this.spaces.map(space => space.id);
        this.initialized = true;
        await this.persist();
    }
    // Bookmark folders are durable space definitions regardless of Chrome group sync.
    // Run on every worker startup and sidebar read, including version-2 installations.
    async discoverBookmarkSpaces() {
        const before = JSON.stringify(this.spaces);
        let folders;
        try {
            const root = await LocalStorage.getOrCreateArcifyFolder();
            folders = (await chrome.bookmarks.getChildren(root.id)).filter(node => !node.url);
        } catch (error) {
            if (error.code === 'space_storage_unavailable') throw error;
            throw bookmarksUnavailable(error);
        }
        for (const folder of folders) {
            let space = this.spaces.find(space => space.bookmarkFolderId === folder.id);
            if (!space) {
                // Recover a missing/stale folder association without duplicating the space.
                space = this.spaces.find(space => space.name === folder.title && !folders.some(node => node.id === space.bookmarkFolderId));
                if (space) space.bookmarkFolderId = folder.id;
                else { this.spaces.push(await this.makeSpace(folder.title, undefined, folder)); continue; }
            }
            space.name = folder.title;
        }
        const unconfigured = this.spaces.filter(space => !space.color);
        if (unconfigured.length) {
            const registry = await storageCall(() => LocalStorage.getSpaceRegistry());
            for (const space of unconfigured) {
                space.color = registry[space.bookmarkFolderId]?.color || DEFAULT_SPACE_COLOR;
            }
        }
        // Bookmark folders are durable, so discovery also restores their order in the switcher.
        const rank = new Map(folders.map((folder, index) => [folder.id, index]));
        this.spaces.sort((a, b) =>
            (rank.get(a.bookmarkFolderId) ?? folders.length) - (rank.get(b.bookmarkFolderId) ?? folders.length));
        return before !== JSON.stringify(this.spaces);
    }
    rememberNativeLayout(tabs) {
        this.liveDetails = tabs;
        this.nativeLayouts.clear();
        for (const tab of tabs.values()) {
            // Native pins never enter the Space model. Keep the original indices
            // of the other tabs, but don't require records for native pins.
            if (tab.pinned) continue;
            const layout = this.nativeLayouts.get(tab.windowId) || { size: 0, ungrouped: true };
            layout.size++;
            if (tab.groupId >= 0) layout.ungrouped = false;
            this.nativeLayouts.set(tab.windowId, layout);
        }
    }
    boundedRestoreQueue() {
        const now = Date.now();
        const validSpaces = new Set(this.spaces.map(space => space.id));
        return boundRestoreRecords(this.restoreQueue.filter(record => record?.expiresAt > now
            && sections.includes(record.section) && validSpaces.has(record.spaceId)));
    }
    pruneRestoreQueue() {
        this.restoreQueue = this.boundedRestoreQueue();
    }
    registerWindow(tab, createdAt) {
        if (this.knownWindows.has(tab.windowId)) return;
        this.knownWindows.add(tab.windowId);
        const now = Date.now();
        if (!this.groupSyncEnabled && this.restoreQueue.length && tab.index === 0 && ungroupedCreationUrl(tab)) {
            const closed = this.boundedRestoreQueue().filter(record => record.source === 'closed' && record.windowId !== tab.windowId);
            const cohort = beginUngroupedCohort(closed, tab, createdAt + persistenceDelay);
            if (cohort) {
                // Withhold every restore assignment until the whole strip agrees.
                // A failed cohort must not fall through to matching later links.
                this.ungroupedRestoreCohorts.set(tab.windowId, cohort);
                return;
            }
        }
        // Outside a corroborated cohort, an NTP marks an ordinary new window.
        // Chrome can instead report an unresolved address for a restored tab.
        if (tab.incognito || tab.openerTabId || (!restoreUrl(tab) && (tab.url || tab.pendingUrl))) return;
        if (this.restoreQueue.some(record => record.source === 'closed' && record.expiresAt > now)) {
            this.restoreWindows.set(tab.windowId, { expiresAt: now + restoreLifetime, pendingTabs: [],
                ...(tab.pinned && { firstPinnedTabId: tab.id }) });
        }
    }
    recordUngroupedCreation(tab, createdAt) {
        const cohort = this.ungroupedRestoreCohorts.get(tab.windowId);
        if (!cohort) return;
        const url = ungroupedCreationUrl(tab);
        if (url && tab.index === cohort.created.size && !cohort.created.has(tab.id) && createdAt <= cohort.deadline) {
            cohort.candidates = cohort.candidates.filter(strip => strip[tab.index]?.url === url);
            if (cohort.candidates.length) {
                cohort.created.set(tab.id, { index: tab.index, url });
                return;
            }
        }
        this.ungroupedRestoreCohorts.delete(tab.windowId);
    }
    checkUngroupedCreation(tab) {
        const cohort = this.ungroupedRestoreCohorts.get(tab.windowId);
        const creation = cohort?.created.get(tab.id);
        if (creation && (tab.index !== creation.index || ungroupedCreationUrl(tab) !== creation.url)) {
            this.ungroupedRestoreCohorts.delete(tab.windowId);
        }
    }
    reconcileUngroupedWindowRestores(tabs) {
        const recovered = new Set();
        if (!this.ungroupedRestoreCohorts.size) return recovered;
        const now = Date.now();
        const pending = new Set(this.restoreQueue.filter(record => record.expiresAt > now));
        const claimed = new Set([...this.restoreWindows.values()]
            .filter(state => state.expiresAt > now).map(state => state.sourceWindowId));
        for (const [windowId, cohort] of this.ungroupedRestoreCohorts) {
            const live = [...tabs.values()].filter(tab => tab.windowId === windowId);
            const strip = matchUngroupedWindowRestore(cohort, live, pending, claimed);
            if (!strip || live.some(tab => !ownerOf(this.spaces, tab.id))) continue;
            const selected = strip[0].selectedSpaceId;
            const keepSelection = this.spaces.some(space => space.id === selected) &&
                strip.every(record => record.selectedSpaceId === selected);
            const duplicateUrls = new Set(strip.filter(record => strip.some(other => other !== record && other.url === record.url))
                .map(record => record.url));
            for (const tab of live) {
                const record = strip[tab.index];
                const previous = ownerOf(this.spaces, tab.id);
                this.track(tab, record, { withoutIdentity: !restoreUrl(tab) || duplicateUrls.has(record.url) });
                if (previous?.id !== record.spaceId && previous?.lastTab === tab.id) delete previous.lastTab;
                if (!tab.active) continue;
                const space = ownerOf(this.spaces, tab.id);
                space.lastTab = tab.id;
                this.active[windowId] = keepSelection ? selected : space.id;
                if (this.lastActivatedTabId === tab.id) this.lastActiveSpaceId = this.active[windowId];
            }
            claimed.add(strip[0].windowId);
            recovered.add(windowId);
        }
        // Never carry provisional creation evidence across persistence or a wake.
        this.ungroupedRestoreCohorts.clear();
        return recovered;
    }
    matchClosedWindow(tab, isCreated) {
        const now = Date.now();
        const window = this.restoreWindows.get(tab.windowId);
        const url = restoreUrl(tab);
        if (!url || !window || window.expiresAt <= now || !Number.isInteger(tab.index)) return;
        const linkedToNativePin = tab.openerTabId && isCreated && tab.openerTabId === window.firstPinnedTabId;
        if (tab.openerTabId && !linkedToNativePin) return;
        const matches = this.restoreQueue.filter(record => record.source === 'closed' && record.expiresAt > now
            && record.url === url && record.index === tab.index && record.windowId !== tab.windowId
            && (window.sourceWindowId === undefined || window.sourceWindowId === record.windowId)
            && ![...this.restoreWindows].some(([id, state]) =>
                id !== tab.windowId && state.expiresAt > now && state.sourceWindowId === record.windowId));
        if (matches.length === 1) {
            const record = matches[0];
            if (window.sourceWindowId === undefined) {
                this.beginGroupedWindowRestore(tab.windowId, record);
                if (!linkedToNativePin || this.closedRestoreBatches.has(tab.windowId)) window.sourceWindowId = record.windowId;
            }
            // A pinned foreground tab can be the opener for the whole batch.
            // That link only permits collecting evidence, not matching a tab.
            if (!linkedToNativePin) return record;
        }
    }
    beginGroupedWindowRestore(windowId, anchor) {
        if (!anchor.windowSize) return;
        // Bound by count and bytes before copying any records into a batch.
        this.pruneRestoreQueue();
        const records = this.restoreQueue.filter(record => record.source === 'closed' && record.windowId === anchor.windowId);
        if (records.length !== anchor.windowSize || !records.includes(anchor) ||
            records.some(record => record.windowSize !== anchor.windowSize) ||
            !records.some(record => record.groupId >= 0)) return;
        const byIndex = new Map(records.map(record => [record.index, record]));
        if (byIndex.size !== records.length) return;
        const seen = new Set(), ambiguousUrls = new Set();
        for (const { url } of records) {
            if (seen.has(url)) ambiguousUrls.add(url);
            seen.add(url);
        }
        this.closedRestoreBatches.set(windowId, { records, byIndex, ambiguousUrls, created: new Map(), matched: new Map() });
    }
    recordGroupedCreation(tab) {
        const batch = this.closedRestoreBatches.get(tab.windowId);
        if (!batch) return;
        const record = batch.byIndex.get(tab.index);
        if (batch.created.size >= batch.records.length || !record || record.url !== groupedWindowUrl(tab)) {
            this.closedRestoreBatches.delete(tab.windowId);
        } else {
            batch.created.set(tab.id, tab.index);
        }
    }
    reconcileGroupedWindowRestores(tabs) {
        const recoveredWindows = new Set();
        const recoveredOrders = new Map();
        const pending = new Set(this.restoreQueue);
        const now = Date.now();
        for (const [windowId, { records, created, matched, ambiguousUrls }] of this.closedRestoreBatches) {
            if (records.some(record => record.expiresAt <= now)) continue;
            const windowTabs = [...tabs.values()].filter(tab => tab.windowId === windowId);
            const matches = matchGroupedWindowRestore(records, created, windowTabs.filter(tab => !tab.pinned));
            // A record absent from the queue must have been matched to this exact
            // tab already. An eviction or changed record invalidates the batch.
            if (!matches || [...matches].some(([tab, record]) =>
                !pending.has(record) && matched.get(record) !== tab.id)) continue;
            for (const [tab, record] of matches) {
                if (!pending.has(record)) continue;
                const previous = ownerOf(this.spaces, tab.id);
                this.track(tab, record);
                if (tab.active && (!this.active[windowId] || this.active[windowId] === previous?.id)) {
                    this.active[windowId] = record.spaceId;
                    if (previous?.lastTab === tab.id) delete previous.lastTab;
                    ownerOf(this.spaces, tab.id).lastTab = tab.id;
                    if (this.lastActivatedTabId === tab.id) this.lastActiveSpaceId = record.spaceId;
                }
            }
            // Chrome can make a native pin foreground on reopen. It has no
            // Space owner, so use the selection from this proven source window,
            // not the last global selection or a URL-based guess.
            const selected = records[0].selectedSpaceId;
            if (windowTabs.some(tab => tab.pinned && tab.active) && this.spaces.some(space => space.id === selected) &&
                records.every(record => record.selectedSpaceId === selected)) {
                this.active[windowId] = selected;
            }
            recoveredWindows.add(windowId);
            // Demoting an ambiguous pin changes its sidebar section, not its
            // verified native slot. Record only the affected groups' exact order.
            const demotedSpaces = new Set(records.filter(record => record.section === 'spaceBookmarks' &&
                ambiguousUrls.has(record.url)).map(record => record.spaceId));
            for (const spaceId of demotedSpaces) {
                const members = [...matches].filter(([, record]) => record.spaceId === spaceId).map(([tab]) => tab);
                recoveredOrders.set(`${spaceId}:${windowId}`, members.sort((a, b) => a.index - b.index).map(tab => tab.id));
            }
        }
        // This is creation-burst evidence, not permission to match later links.
        this.closedRestoreBatches.clear();
        return { recoveredWindows, recoveredOrders };
    }
    invalidateGroupedRestoreForTabs(ids) {
        for (const id of ids) {
            const windowId = this.liveDetails.get(id)?.windowId;
            this.closedRestoreBatches.delete(windowId);
            this.ungroupedRestoreCohorts.delete(windowId);
            this.deferredGroupedRoutes.delete(id);
        }
    }
    invalidateGroupedRestoreForWindow(windowId) {
        this.closedRestoreBatches.delete(windowId);
        this.ungroupedRestoreCohorts.delete(windowId);
        for (const [id, route] of this.deferredGroupedRoutes) {
            if (route.windowId === windowId) this.deferredGroupedRoutes.delete(id);
        }
    }
    track(tab, restored, { createdAt, withoutIdentity = false } = {}) {
        const isCreated = createdAt !== undefined;
        const url = tab.url || tab.pendingUrl;
        if (isCreated && !this.liveDetails.has(tab.id)) this.nativeLayouts.delete(tab.windowId);
        this.liveDetails.set(tab.id, tab);
        if (isCreated) {
            this.registerWindow(tab, createdAt);
            this.recordUngroupedCreation(tab, createdAt);
        } else this.checkUngroupedCreation(tab);
        if (tab.pinned) {
            this.startupPending.delete(tab.id);
            for (const space of this.spaces) for (const key of sections) space[key] = space[key].filter(id => id !== tab.id);
            return;
        }
        if (url?.startsWith(chrome.runtime?.getURL?.('') || 'chrome-extension://invalid/') && !isPracticeUrl(url)) {
            this.startupPending.delete(tab.id);
            for (const space of this.spaces) for (const key of sections) space[key] = space[key].filter(id => id !== tab.id);
            return;
        }
        if (!tab.incognito && !restored) {
            if (this.startupPending.has(tab.id) && restoreUrl(tab)) {
                const now = Date.now();
                restored = matchStartupRestores(this.restoreQueue.filter(record => record.source === 'startup' &&
                    record.expiresAt > now), [...this.liveDetails.values()], { exactLayouts: false }).get(tab.id);
                this.startupPending.delete(tab.id);
            }
            const state = this.restoreWindows.get(tab.windowId);
            if (state) {
                const pendingIndex = state.pendingTabs.indexOf(tab.id);
                if (isCreated && !url && !tab.openerTabId && pendingIndex < 0) state.pendingTabs.push(tab.id);
                if (url && pendingIndex >= 0) state.pendingTabs.splice(pendingIndex, 1);
                if (!restored && (isCreated || pendingIndex >= 0)) restored = this.matchClosedWindow(tab, isCreated);
            }
        }
        if (isCreated) this.recordGroupedCreation(tab);
        const batch = this.closedRestoreBatches.get(tab.windowId);
        const groupedMatch = restored?.source === 'closed' && batch?.byIndex.get(restored.index) === restored;
        withoutIdentity ||= groupedMatch && batch.ambiguousUrls.has(restored.url);
        if (groupedMatch) batch.matched.set(restored, tab.id);
        const existing = ownerOf(this.spaces, tab.id);
        if (existing) {
            if (!restored) return;
            for (const key of sections) existing[key] = existing[key].filter(id => id !== tab.id);
        }
        if (restored) this.restoreQueue = this.restoreQueue.filter(record => record !== restored);
        // Chrome can attach the current tab as opener even for Cmd/Ctrl+T.
        // A blank new-tab page belongs to the selected space, not that incidental opener.
        const isNewTabPage = !url || /^(chrome:\/\/(newtab|new-tab-page)\/?|about:blank)$/.test(url);
        const openerSpace = isNewTabPage ? null : ownerOf(this.spaces, tab.openerTabId);
        const selectedSpace = this.spaces.find(s => s.id === this.active[tab.windowId])
            || this.spaces.find(s => s.id === this.lastActiveSpaceId);
        const space = this.spaces.find(s => s.id === restored?.spaceId) || openerSpace
            || selectedSpace
            || resolveDefaultSpace(this.spaces, this.defaultSpaceName);
        if (!space) return;
        // Without independent identity, leave the saved bookmark closed. Putting
        // the tab in spaceBookmarks would let sidebar hydration guess by URL.
        const key = (!withoutIdentity && restored?.section) || 'temporaryTabs';
        if (restored) {
            if (tab.status !== 'complete' || tab.discarded || tab.pendingUrl) {
                this.keepRestoredDestination(tab.id, restored.url);
            }
            if (!withoutIdentity) this.restoredMetadata.push({ ...restored, tabId: tab.id });
            // Preserve extension order when Chrome restores tabs in a different order.
            this.restoredRanks.set(tab.id, groupedMatch ? restored.index : restored.order);
            space[key].push(tab.id);
            space[key].sort((a, b) => (this.restoredRanks.get(a) ?? Infinity) - (this.restoredRanks.get(b) ?? Infinity));
            return true;
        }
        const openerIndex = space[key].indexOf(tab.openerTabId);
        if (openerIndex >= 0) space[key].splice(openerIndex + 1, 0, tab.id);
        else space[key].push(tab.id);
    }
    assignTab(tabId, target, pinned) {
        this.invalidateGroupedRestoreForTabs([tabId]);
        this.startupPending.delete(tabId);
        this.restoredRanks.delete(tabId);
        for (const space of this.spaces) for (const key of sections) space[key] = space[key].filter(id => id !== tabId);
        target[pinned ? 'spaceBookmarks' : 'temporaryTabs'].push(tabId);
    }
    keepRestoredDestination(tabId, url) {
        this.restoredDestinations.set(tabId, url);
    }
    async routeTab(tab, checkedTab) {
        this.checkUngroupedCreation(tab);
        const restored = this.restoredDestinations.get(tab.id);
        if (restored) {
            // Created and committed-URL events can both describe the reopened page.
            if (!tab.url || tab.url === restored || tab.pendingUrl === restored) return false;
            checkedTab ??= await getLiveTab(tab.id);
            if (!checkedTab || checkedTab.url !== tab.url || checkedTab.pendingUrl === restored) return false;
            this.restoredDestinations.delete(tab.id);
        }
        if (!this.airTrafficRules.length || !tab.url || tab.pinned || tab.incognito || tab.discarded) return Boolean(restored);
        const source = ownerOf(this.spaces, tab.id);
        if (!source?.temporaryTabs.includes(tab.id)) return Boolean(restored);
        const target = findAirTrafficDestination(this.airTrafficRules, this.spaces, tab.url);
        if (!target || source === target) return Boolean(restored);

        // A queued URL event can outlive a redirect, a pin or the tab itself.
        const current = checkedTab ?? await getLiveTab(tab.id);
        if (!current || current.url !== tab.url || current.pinned || current.incognito || current.discarded ||
            (current.pendingUrl && current.pendingUrl !== current.url)) return Boolean(restored);

        if (this.closedRestoreBatches.get(current.windowId)?.created.has(current.id) ||
            this.ungroupedRestoreCohorts.get(current.windowId)?.created.has(current.id)) {
            // The initial navigation can commit before the restore is verified.
            // Only route it if the creation cohort does not recover the window.
            this.deferredGroupedRoutes.set(current.id, { url: current.url, windowId: current.windowId });
            return Boolean(restored);
        }
        this.assignTab(current.id, target, false);
        if (source.lastTab === current.id) delete source.lastTab;
        if (current.active) {
            target.lastTab = current.id;
            // Follow the active tab while leaving a manually selected Space in place.
            const selected = this.active[current.windowId];
            if (!selected || selected === source.id) {
                this.active[current.windowId] = target.id;
                const window = await chrome.windows.get(current.windowId).catch(() => null);
                if (window?.focused) this.lastActiveSpaceId = target.id;
            }
        }
        return true;
    }
    schedulePersistence() {
        this.persistencePending = true;
        if (this.persistenceTimer) return;
        // A short, fixed window coalesces native events without postponing writes
        // indefinitely during a burst. Requests that mutate spaces still await disk.
        this.persistenceTimer = setTimeout(() => {
            this.persistenceTimer = null;
            this.run(() => this.persistencePending && this.persist()).catch(error => this.reportFailure(error));
        }, persistenceDelay);
    }
    reportFailure(error) {
        Logger.error(Logger.context('Could not update the space model.'), error);
        if (!error.code || this.failureCode === error.code) return;
        if (this.initialized) this.persistenceFailed = true;
        this.failureCode = error.code;
        chrome.runtime?.sendMessage?.({ type: 'spaceStoreStatus', code: error.code })?.catch?.(() => {});
    }
    clearFailure(code) {
        if (this.failureCode !== code) return;
        this.failureCode = null;
        chrome.runtime?.sendMessage?.({ type: 'spaceStoreStatus', code: null })?.catch?.(() => {});
    }
    async persist({ bookmarkEventsOnly = false, restorePins = null } = {}) {
        const canSkip = (bookmarkEventsOnly || restorePins) && !this.persistencePending && !this.persistenceFailed;
        clearTimeout(this.persistenceTimer);
        this.persistenceTimer = null;
        this.persistencePending = true;
        try {
            const snapshot = () => this.writeSnapshot({ canSkip, restorePins });
            let result;
            try { result = await snapshot(); }
            catch (error) {
                if (!restorePins || error.code !== 'space_storage_unavailable') throw error;
                // Only Undo retries the uncommitted local batch. The next
                // attempt rereads eligibility and never recreates bookmarks.
                result = await snapshot();
            }
            if (result.written) {
                try { await this.writeSessionSnapshot(); }
                catch (error) {
                    if (!restorePins) throw error;
                    // All eligible bindings already committed together. Retry
                    // only the session projection, not the local attachments.
                    try { await this.writeSessionSnapshot(); }
                    catch (failure) {
                        this.persistencePending = false;
                        this.persistenceFailed = true;
                        this.reportFailure(failure);
                        return;
                    }
                }
                const { recoveredWindows, recoveredOrders } = result;
                try {
                    await syncSpaceGroups(this.spaces, this.active, { recoveredWindows, recoveredOrders, retainedOrders: this.retainedNativeOrders });
                } catch (error) { Logger.warn('Tab group sync deferred:', error); }
            }
            this.persistencePending = false;
            this.persistenceFailed = false;
            this.clearFailure('space_storage_unavailable');
        } catch (error) {
            this.persistenceFailed = true;
            throw error;
        }
    }
    async writeSnapshot({ canSkip, restorePins }) {
        const tabs = new Map((await chrome.tabs.query({})).map(t => [t.id, t]));
        this.pruneRestoreQueue();
        const recovery = this.reconcileGroupedWindowRestores(tabs);
        const recoveredUngrouped = this.reconcileUngroupedWindowRestores(tabs);
        const routes = this.deferredGroupedRoutes;
        this.deferredGroupedRoutes = new Map();
        for (const [id, { url, windowId }] of routes) {
            if (recoveredUngrouped.has(windowId) || recovery.recoveredWindows.has(windowId)) continue;
            const tab = tabs.get(id);
            if (tab?.windowId === windowId && tab.url === url) await this.routeTab(tab);
        }
        for (const [id, state] of this.restoreWindows) {
            if (state.expiresAt <= Date.now()) this.restoreWindows.delete(id);
            else {
                // A new window's native pin is only evidence for its initial burst.
                delete state.firstPinnedTabId;
                state.pendingTabs = state.pendingTabs.filter(tabId => tabs.has(tabId));
            }
        }
        const hasStartupRecords = this.restoreQueue.some(record => record.source === 'startup');
        for (const id of this.startupPending) {
            if (!tabs.has(id) || !hasStartupRecords) this.startupPending.delete(id);
        }
        if (!this.startupPending.size) this.restoreQueue = this.restoreQueue.filter(record => record.source !== 'startup');
        const written = await Utils.withPinnedTabStates(() => this.writeLocalSnapshot(tabs, { canSkip, restorePins }));
        return { written, ...recovery };
    }
    async writeSessionSnapshot() {
        await storageCall(() => chrome.storage.session.set({
            spaceSession: true, activeSpaces: this.active, lastActiveSpaceId: this.lastActiveSpaceId,
            spaceRestoreQueue: this.restoreQueue, spaceRestoreWindows: [...this.restoreWindows],
            spaceKnownWindows: [...this.knownWindows], spaceStartupPending: [...this.startupPending],
            restoredTabRanks: [...this.restoredRanks],
            // The existing tab snapshot already holds its destination. Persist only IDs.
            pendingRestoredTabs: [...this.restoredDestinations.keys()].filter(id =>
                this.snapshotByTab.get(id)?.url === this.restoredDestinations.get(id))
        }));
    }
    async writeLocalSnapshot(tabs, { canSkip, restorePins }) {
        const metadata = !this.resetTabMetadata || this.reloadedTabIds?.size ? await storageCall(() =>
            chrome.storage.local.get(['pinnedTabStatesById', 'tabNameOverridesById'])) : {};
        // Use the latest per-ID data on reload, not an older copy in the debounced
        // snapshot. Never carry it over to another occurrence of the same URL.
        const retainMetadata = states => this.reloadedTabIds ? Object.fromEntries(Object.entries(states || {})
            .filter(([id]) => this.reloadedTabIds.has(Number(id)) && tabs.has(Number(id)))) : states || {};
        const pinnedStates = retainMetadata(metadata.pinnedTabStatesById);
        const overrides = retainMetadata(metadata.tabNameOverridesById);
        for (const record of this.restoredMetadata) {
            if (!tabs.has(record.tabId)) continue;
            if (record.pinnedState && !pinnedStates[record.tabId]) pinnedStates[record.tabId] = record.pinnedState;
            if (record.nameOverride && !overrides[record.tabId]) overrides[record.tabId] = record.nameOverride;
        }
        const detachedBookmarks = new Set(this.removedBookmarkIds);
        const relocations = new Map();
        if (this.movedBookmarkIds.size) {
            const boundIds = new Set([
                ...Object.values(pinnedStates),
                ...this.restoreQueue.map(record => record.pinnedState),
                ...[...this.snapshotByTab.values()].map(record => record.pinnedState),
            ].map(state => state?.bookmarkId).filter(id => id && !detachedBookmarks.has(id)));
            for (const [id, destination] of await getMovedPinPlacements(this.spaces, boundIds, this.movedBookmarkIds)) {
                if (destination === null) detachedBookmarks.add(id);
                else relocations.set(id, destination);
            }
        }
        const isDetached = state => detachedBookmarks.has(state?.bookmarkId);
        const detachedBindings = new Set();
        for (const [id, state] of Object.entries(pinnedStates)) {
            if (!isDetached(state)) continue;
            detachedBindings.add(Number(id));
            delete pinnedStates[id];
        }
        const nextSpaces = detachedBindings.size || relocations.size || restorePins ? clone(this.spaces) : this.spaces;
        let relocated = false;
        if (detachedBindings.size) {
            for (const space of nextSpaces) {
                space.spaceBookmarks = space.spaceBookmarks.filter(id => {
                    if (!detachedBindings.has(id)) return true;
                    if (tabs.has(id) && !space.temporaryTabs.includes(id)) space.temporaryTabs.push(id);
                    return false;
                });
            }
        }
        if (relocations.size) {
            for (const source of nextSpaces) {
                source.spaceBookmarks = source.spaceBookmarks.filter(id => {
                    const destination = relocations.get(pinnedStates[id]?.bookmarkId);
                    if (!tabs.has(id) || !destination || source.id === destination) return true;
                    const target = nextSpaces.find(space => space.id === destination);
                    if (!target.spaceBookmarks.includes(id)) target.spaceBookmarks.push(id);
                    if (source.lastTab === id) delete source.lastTab;
                    relocated = true;
                    return false;
                });
            }
        }
        const reconcileRestore = record => {
            if (isDetached(record.pinnedState)) {
                const { pinnedState: _removed, ...rest } = record;
                return { ...rest, section: 'temporaryTabs' };
            }
            const destination = relocations.get(record.pinnedState?.bookmarkId);
            return record.section === 'spaceBookmarks' && destination && destination !== record.spaceId
                ? { ...record, spaceId: destination } : record;
        };
        const hasPlacementChanges = detachedBookmarks.size || relocations.size;
        const nextRestoreQueue = hasPlacementChanges ? this.restoreQueue.map(reconcileRestore) : this.restoreQueue;
        const restoreChanged = hasPlacementChanges && (nextRestoreQueue.some((record, index) => record !== this.restoreQueue[index]) ||
            [...this.snapshotByTab.values()].some(record => reconcileRestore(record) !== record));
        const attached = restorePins && await this.attachRestoredPins(nextSpaces, pinnedStates, restorePins);
        if (canSkip && !detachedBindings.size && !relocated && !restoreChanged && !attached) {
            this.removedBookmarkIds.clear();
            this.movedBookmarkIds.clear();
            return false;
        }
        const snapshot = [];
        const liveIds = new Set();
        for (const id of this.prunedTabMembership.keys()) {
            if (tabs.has(id)) this.prunedTabMembership.delete(id);
        }
        for (const space of nextSpaces) for (const section of sections) {
            const order = [...new Set(space[section])];
            space[section] = order.filter((id, index) => {
                if (tabs.has(id)) return true;
                if (this.liveDetails.has(id)) this.prunedTabMembership.set(id, { spaceId: space.id, section, index, order });
                return false;
            });
            space[section].forEach((id, order) => {
                const tab = tabs.get(id);
                liveIds.add(id);
                if (!restoreUrl(tab) || tab.incognito || tab.pinned) return;
                const record = { tabId: id, spaceId: space.id, section, order, url: restoreUrl(tab),
                    windowId: tab.windowId, index: tab.index,
                    ...(pinnedStates[id] ? { pinnedState: pinnedStates[id] } : {}),
                    ...(overrides[id] ? { nameOverride: overrides[id] } : {}) };
                snapshot.push(record);
            });
        }
        for (const id of this.restoredRanks.keys()) if (!liveIds.has(id)) this.restoredRanks.delete(id);
        this.rememberNativeLayout(tabs);
        const nextSnapshot = boundRestoreRecords(snapshot);
        // A removal callback can be queued while tabs.query is in flight.
        const writeMetadata = this.resetTabMetadata || this.restoredMetadata.length;
        await storageCall(() => chrome.storage.local.set({
            spaces: clone(nextSpaces), spaceModelVersion: 2, spaceTabSnapshot: nextSnapshot,
            lastActiveSpaceId: this.lastActiveSpaceId,
            ...(writeMetadata || detachedBindings.size || attached ? { pinnedTabStatesById: pinnedStates } : {}),
            ...(writeMetadata ? { tabNameOverridesById: overrides } : {})
        }));
        this.previousSnapshotByTab = hasPlacementChanges
            ? new Map([...this.snapshotByTab].map(([id, record]) => [id, reconcileRestore(record)])) : this.snapshotByTab;
        this.snapshotByTab = new Map(nextSnapshot.map(record => [record.tabId, record]));
        this.spaces = nextSpaces;
        this.restoreQueue = nextRestoreQueue;
        this.removedBookmarkIds.clear();
        this.movedBookmarkIds.clear();
        this.restoredMetadata = [];
        this.resetTabMetadata = false;
        this.reloadedTabIds = null;
        return true;
    }
    async attachRestoredPins(spaces, pinnedStates, bindings) {
        const bySpace = new Map(spaces.map(space => [space.id, space]));
        const bookmarksBySpace = new Map();
        let attached = false;
        // Membership positions are independent of the native bookmark order.
        for (const { tabId, spaceId, fromSpaceId, index, bookmarkId } of [...bindings].sort((a, b) => a.index - b.index)) {
            const source = bySpace.get(fromSpaceId);
            const target = bySpace.get(spaceId);
            if (!target || !source?.temporaryTabs.includes(tabId) || pinnedStates[tabId]?.bookmarkId) continue;
            if (!bookmarksBySpace.has(spaceId)) bookmarksBySpace.set(spaceId, new Map());
            const bookmarks = bookmarksBySpace.get(spaceId);
            if (!bookmarks.has(bookmarkId)) bookmarks.set(bookmarkId, await getSpaceBookmarkById(target, bookmarkId));
            const bookmark = bookmarks.get(bookmarkId);
            const tab = bookmark && await getLiveTab(tabId);
            if (!tab || tab.pinned) continue;
            pinnedStates[tabId] = { bookmarkId: bookmark.id, pinnedUrl: bookmark.url };
            source.temporaryTabs = source.temporaryTabs.filter(id => id !== tabId);
            target.spaceBookmarks.splice(Math.max(0, index), 0, tabId);
            attached = true;
        }
        return attached;
    }
    async removeOneSavedPin(space, bookmarkId, tabId, windowId) {
        if (!space) return;
        let removedId;
        const removed = await Utils.withPinnedTabStates(async () => {
            const bindings = await storageCall(() => Utils.getPinnedTabStates());
            if (tabId !== undefined) {
                if (!space.spaceBookmarks.includes(tabId)) return;
                bookmarkId ??= bindings[tabId]?.bookmarkId;
                if (bindings[tabId]?.bookmarkId !== bookmarkId) return;
            }
            if (typeof bookmarkId !== 'string') return;
            const tabs = await chrome.tabs.query({ pinned: false });
            const live = new Map(tabs.filter(tab => !tab.pinned).map(tab => [tab.id, tab]));
            if (tabId !== undefined && (!live.has(tabId) || live.get(tabId).windowId !== windowId)) return;
            const relatedTabs = space.spaceBookmarks.flatMap((id, index) =>
                live.has(id) && bindings[id]?.bookmarkId === bookmarkId ? [{ id, index, spaceId: space.id }] : []);
            const bookmark = await removeSpacePin(space, { bookmarkId });
            if (!bookmark) return;
            removedId = bookmarkId;
            return { ...bookmark, spaceId: space.id, relatedTabs };
        });
        if (!removed) return;
        this.removedBookmarkIds.add(removedId);
        try {
            await this.persist();
        } catch (error) {
            // Native deletion already committed. Keep its recovery payload,
            // even if local state or the follow-up session write failed.
            this.reportFailure(error);
            this.schedulePersistence();
        }
        return { bookmarkId: removedId, removed };
    }

    removeSavedPin({ spaceId, bookmarkId, tabId, windowId }) {
        return this.run(async () => {
            if (typeof bookmarkId !== 'string') return {};
            const result = await this.removeOneSavedPin(this.spaces.find(item => item.id === spaceId), bookmarkId, tabId, windowId);
            return result ? { removed: result.removed, spaces: clone(this.spaces) } : {};
        }).catch(error => {
            this.reportFailure(error);
            throw error;
        });
    }

    // One worker request owns the complete menu action, even if the sidebar
    // goes away. Keep the old sequential demotion order and the pre-batch
    // indices that Undo uses to put bookmarks and live bindings back.
    removeSavedPins({ spaceId, pins, windowId }) {
        return this.run(async () => {
            const space = this.spaces.find(item => item.id === spaceId);
            if (!space || !Number.isInteger(windowId) || !Array.isArray(pins)) return {};
            const originalPositions = new Map(space.spaceBookmarks.map((id, index) => [id, index]));
            const removedPins = [];
            const indicesByParent = new Map();
            for (const pin of pins) {
                if (!Number.isInteger(pin?.tabId) || (pin.bookmarkId !== undefined && typeof pin.bookmarkId !== 'string')) continue;
                try {
                    const current = this.spaces.find(item => item.id === spaceId);
                    const result = await this.removeOneSavedPin(current, pin.bookmarkId, pin.tabId, windowId);
                    if (!result) continue;
                    const { removed } = result;
                    // Add previously removed siblings back when computing the Undo position.
                    const previous = indicesByParent.get(removed.parentId) || [];
                    for (const index of previous) if (index <= removed.index) removed.index++;
                    indicesByParent.set(removed.parentId, [...previous, removed.index].sort((a, b) => a - b));
                    for (const tab of removed.relatedTabs) tab.index = originalPositions.get(tab.id) ?? tab.index;
                    removedPins.push(result);
                } catch (error) {
                    this.reportFailure(error);
                }
            }
            return { removedPins, spaces: clone(this.spaces) };
        });
    }

    async dispatch(message) {
        return this.run(async () => {
            switch (message.action) {
                case 'get':
                    if ((message.discoverBookmarks !== false && await this.discoverBookmarkSpaces()) ||
                        this.persistenceFailed || this.restoredMetadata.length) {
                        await this.persist();
                    }
                    if (message.discoverBookmarks !== false) this.clearFailure('bookmark_folder_unavailable');
                    break;
                case 'patch': {
                    const previous = this.spaces;
                    const proposed = applySpacePatch(previous, message.before, message.after);
                    const main = resolveDefaultSpace(previous, this.defaultSpaceName);
                    if (main && !proposed.some(space => space.id === main.id)) {
                        throw Object.assign(new Error('The default space cannot be deleted.'), { code: 'default_space_protected' });
                    }
                    if (message.dropDestination) {
                        const destination = proposed.find(space => space.id === message.dropDestination);
                        const folder = destination && await getSpaceBookmarkFolder(destination).catch(() => null);
                        const stillInSpace = folder && (!message.dropParentId ||
                            await isFolderInBookmarkRoot(message.dropParentId, folder.id).catch(() => false));
                        if (!stillInSpace || message.dropTransfers.some(([id, { spaceId, section }]) =>
                            !proposed.find(space => space.id === spaceId)?.[section].includes(id))) {
                            throw Object.assign(new Error('The drop destination is no longer available.'), { code: 'space_drop_conflict' });
                        }
                    }
                    for (const next of message.after) {
                        const prev = message.before.find(s => s.id === next.id);
                        for (const key of sections) if (JSON.stringify(next[key]) !== JSON.stringify(prev?.[key])) {
                            this.invalidateGroupedRestoreForTabs([...(prev?.[key] || []), ...(next[key] || [])]);
                            for (const id of next[key] || []) this.restoredRanks.delete(id);
                        }
                    }
                    this.spaces = proposed;
                    const colorChanges = this.spaces.filter(space =>
                        space.color && previous.find(old => old.id === space.id)?.color !== space.color);
                    try {
                        if (colorChanges.length) await storageCall(() => LocalStorage.syncSpaceRegistryColors(colorChanges));
                        if (!this.spaces.length) this.spaces.push(await this.makeSpace(this.defaultSpaceName));
                        await this.persist();
                    } catch (error) {
                        // If local storage succeeded before a later write failed,
                        // keep the committed model. Otherwise do not retry the
                        // rejected optimistic patch on the next read.
                        const saved = await chrome.storage.local.get('spaces').catch(() => ({}));
                        this.spaces = saved.spaces || previous;
                        throw error;
                    }
                    return clone(this.spaces);
                }
                case 'activate':
                    if (message.onlyIfUnset && this.ungroupedRestoreCohorts.has(message.windowId)) await this.persist();
                    // A sidebar bootstrap is a fallback, not a newer user choice.
                    if (message.onlyIfUnset && this.closedRestoreBatches.has(message.windowId)) await this.persist();
                    if (message.onlyIfUnset && this.spaces.some(space => space.id === this.active[message.windowId])) {
                        return clone(this.spaces);
                    }
                    if (!message.onlyIfUnset) this.invalidateGroupedRestoreForWindow(message.windowId);
                    this.active[message.windowId] = message.spaceId;
                    this.lastActivatedTabId = undefined;
                    this.lastActiveSpaceId = message.spaceId;
                    break;
                case 'restoreFavoriteTabs': {
                    const restorePins = (Array.isArray(message.bindings) ? message.bindings : []).filter(binding => binding && Number.isInteger(binding.tabId) &&
                        Number.isInteger(binding.index) && typeof binding.bookmarkId === 'string');
                    this.invalidateGroupedRestoreForTabs(restorePins.map(binding => binding.tabId));
                    if (restorePins.length) await this.persist({ restorePins });
                    return clone(this.spaces);
                }
                case 'assignRestored': {
                    const tab = await getLiveTab(message.tabId);
                    if (!tab) throw new Error('The reopened tab is unavailable.');
                    // If its Space was deleted, restore into the selected Space of this window.
                    const target = this.spaces.find(s => s.id === message.spaceId) ||
                        this.spaces.find(s => s.id === this.active[tab.windowId]);
                    const address = tab.pendingUrl || tab.url;
                    if (target && (!address || address === message.url)) {
                        this.keepRestoredDestination(tab.id, message.url);
                        this.assignTab(tab.id, target, false);
                    }
                    break;
                }
                case 'assign': {
                    const target = this.spaces.find(s => s.id === message.spaceId);
                    if (target) this.assignTab(message.tabId, target, message.pinned);
                    break;
                }
                case 'import': {
                    this.invalidateGroupedRestoreForWindow(message.windowId);
                    const groups = await chrome.tabGroups.query({ windowId: message.windowId });
                    const tabs = await chrome.tabs.query({ windowId: message.windowId });
                    for (const group of groups) {
                        let name = group.title || 'Imported space';
                        const base = name;
                        for (let i = 2; this.spaces.some(s => s.name === name); i++) name = `${base} ${i}`;
                        const space = await this.makeSpace(name, group.color);
                        const ids = tabs.filter(t => t.groupId === group.id && !t.pinned).map(t => t.id);
                        for (const old of this.spaces) for (const key of sections) old[key] = old[key].filter(id => !ids.includes(id));
                        space.temporaryTabs = ids;
                        this.spaces.push(space);
                    }
                    await storageCall(() => chrome.storage.local.set({ tabGroupImportDismissed: true }));
                    break;
                }
                default: throw new Error('Unknown space action');
            }
            if (message.action !== 'get') await this.persist();
            return clone(this.spaces);
        }).catch(error => {
            if (error.code !== 'space_drop_conflict' && error.code !== 'default_space_protected') this.reportFailure(error);
            throw error;
        });
    }
    install() {
        // An unpacked Reload reports an update with the same manifest version.
        // Session storage disappearing alone cannot distinguish it from Chrome
        // restarting. Let the lifecycle event start recovery instead of running
        // ahead of it at worker evaluation. Other wakes can still initialize on demand.
        const initialize = () => this.run(() => {}).catch(error => this.reportFailure(error));
        chrome.runtime.onStartup?.addListener(() => {
            this.browserStarting = true;
            return initialize();
        });
        chrome.runtime.onInstalled?.addListener(({ reason, previousVersion }) => {
            this.extensionReloaded = reason === 'update' && previousVersion === chrome.runtime.getManifest().version;
            return initialize();
        });
        const handle = operation => this.run(async () => {
            if (await operation() !== false) this.schedulePersistence();
        }).catch(error => this.reportFailure(error));
        chrome.bookmarks.onMoved?.addListener((id, { parentId, oldParentId }) => {
            if (parentId === oldParentId) return;
            // Acquire outside the Space queue: a sidebar holding this lock may
            // still need to send its membership patch to this worker.
            return withSpacePinMoves(() => this.run(async () => {
                this.movedBookmarkIds.add(id);
                await this.persist({ bookmarkEventsOnly: true });
            })).catch(error => this.reportFailure(error));
        });
        chrome.bookmarks.onRemoved?.addListener((id, { node } = {}) => this.run(async () => {
            const stack = [node];
            this.removedBookmarkIds.add(id);
            while (stack.length) {
                const item = stack.pop();
                if (!item) continue;
                if (item.url) this.removedBookmarkIds.add(item.id);
                if (item.children) stack.push(...item.children);
            }
            await this.persist({ bookmarkEventsOnly: true });
        }).catch(error => this.reportFailure(error)));
        chrome.tabs.onCreated.addListener(tab => {
            const createdAt = Date.now();
            return handle(async () => {
                if (!this.track(tab, undefined, { createdAt })) await this.routeTab(tab);
            });
        });
        chrome.tabs.onUpdated.addListener((id, change, tab) => {
            if (change.url || change.pinned !== undefined) return handle(async () => {
                // Chrome can emit an unpin update after detaching a closing
                // native pin (index -1). It is not a new Space member.
                if (tab.index < 0) return false;
                if (change.pinned !== undefined && this.liveDetails.get(id)?.pinned !== change.pinned) {
                    this.nativeLayouts.delete(tab.windowId);
                }
                const restored = this.track(tab);
                if (!restored && change.url && change.url === tab.url) await this.routeTab(tab);
            });
            // Reloads and same-address navigation can start without a URL change.
            if (change.status === 'loading') return handle(() => this.routeTab(tab));
            if (change.status === 'complete') return handle(() => {
                if (!this.restoredDestinations.has(id) || this.restoredDestinations.get(id) !== tab.url) return false;
                this.restoredDestinations.delete(id);
            });
        });
        chrome.tabs.onRemoved.addListener((id, info) => handle(() => {
            this.prunedTabMembership.delete(id);
            let previous = this.snapshotByTab.get(id) || this.previousSnapshotByTab?.get(id);
            const tab = this.liveDetails.get(id);
            const space = ownerOf(this.spaces, id);
            const section = sections.find(key => space?.[key].includes(id));
            const windowId = info?.windowId ?? tab?.windowId ?? previous?.windowId;
            const index = tab?.index ?? previous?.index;
            const layout = this.nativeLayouts.get(windowId);
            const windowSize = layout?.size;
            // An ungrouped NTP records only current membership and position, not
            // any durable metadata left over from a prior address on this tab.
            const ungroupedNtp = tab && space && windowSize && layout.ungrouped && !this.groupSyncEnabled &&
                !restoreUrl(tab) && groupedWindowUrl(tab);
            if (ungroupedNtp) previous = undefined;
            const url = ungroupedNtp || (tab && (windowSize && tab.groupId >= 0 ? groupedWindowUrl(tab) : restoreUrl(tab))) || previous?.url;
            this.ungroupedRestoreCohorts.delete(windowId);
            if (info?.isWindowClosing) {
                this.knownWindows.delete(windowId);
                this.restoreWindows.delete(windowId);
                this.invalidateGroupedRestoreForWindow(windowId);
                // Capture once, even if Chrome removes a native pin first.
                if (layout && !Object.hasOwn(layout, 'selectedSpaceId')) layout.selectedSpaceId = this.active[windowId] ?? null;
                delete this.active[windowId];
                const staleGroupedPosition = tab?.groupId >= 0 && !windowSize;
                if (url && !staleGroupedPosition && !tab?.incognito && !tab?.pinned &&
                    Number.isInteger(windowId) && Number.isInteger(index) && index >= 0 && (space || previous)) {
                    this.restoreQueue.unshift({
                        ...previous, tabId: id, spaceId: space?.id ?? previous.spaceId,
                        section: section ?? previous.section, order: previous?.order ?? space[section].indexOf(id),
                        url, windowId, index, source: 'closed', expiresAt: Date.now() + restoreLifetime,
                        ...(windowSize && { windowSize, groupId: tab?.groupId ?? -1, selectedSpaceId: layout.selectedSpaceId })
                    });
                }
            } else {
                this.nativeLayouts.delete(windowId);
            }
            this.deferredGroupedRoutes.delete(id);
            this.restoredDestinations.delete(id);
            this.snapshotByTab.delete(id);
            this.previousSnapshotByTab?.delete(id);
            this.liveDetails.delete(id);
            this.startupPending.delete(id);
            this.restoredRanks.delete(id);
            for (const space of this.spaces) {
                for (const key of sections) space[key] = space[key].filter(t => t !== id);
                if (space.lastTab === id) delete space.lastTab;
            }
        }));
        chrome.tabs.onReplaced.addListener((added, removed) => handle(async () => {
            this.ungroupedRestoreCohorts.delete(this.liveDetails.get(removed)?.windowId);
            this.deferredGroupedRoutes.delete(removed);
            const destination = this.restoredDestinations.get(removed);
            if (destination) this.keepRestoredDestination(added, destination);
            this.restoredDestinations.delete(removed);
            const record = this.snapshotByTab.get(removed);
            if (record) this.snapshotByTab.set(added, { ...record, tabId: added });
            this.snapshotByTab.delete(removed);
            this.previousSnapshotByTab?.delete(removed);
            const tab = this.liveDetails.get(removed);
            if (tab) this.liveDetails.set(added, { ...tab, id: added });
            this.liveDetails.delete(removed);
            if (this.startupPending.delete(removed)) this.startupPending.add(added);
            if (tab) {
                const window = this.restoreWindows.get(tab.windowId);
                const pendingIndex = window?.pendingTabs.indexOf(removed) ?? -1;
                if (pendingIndex >= 0) window.pendingTabs[pendingIndex] = added;
            }
            const rank = this.restoredRanks.get(removed);
            if (rank !== undefined) this.restoredRanks.set(added, rank);
            this.restoredRanks.delete(removed);
            if (this.lastActivatedTabId === removed) this.lastActivatedTabId = added;
            const hadOwner = Boolean(ownerOf(this.spaces, removed));
            for (const space of this.spaces) {
                if (hadOwner) {
                    for (const key of sections) {
                        space[key] = space[key].filter(id => id !== added).map(id => id === removed ? added : id);
                    }
                }
                if (space.lastTab === removed) space.lastTab = added;
            }
            const pruned = this.prunedTabMembership.get(removed);
            const rememberedOrders = new Set([...this.prunedTabMembership.values()].map(slot => slot.order));
            for (const order of rememberedOrders) {
                const index = order.indexOf(removed);
                if (index >= 0) order[index] = added;
            }
            this.prunedTabMembership.delete(removed);
            const replacement = await getLiveTab(added);
            if (!replacement) {
                // Chrome can replace the new ID again before this event runs.
                if (pruned) this.prunedTabMembership.set(added, pruned);
                return;
            }
            // A snapshot can see the new native ID before this event runs and
            // prune the old membership. Use surviving siblings as anchors so a
            // second replacement or closure cannot shift the remembered slot.
            if (pruned && !ownerOf(this.spaces, added)) {
                const target = this.spaces.find(space => space.id === pruned.spaceId);
                const members = target?.[pruned.section];
                if (members) {
                    const present = new Set(members);
                    const successor = pruned.order.find((id, index) => index > pruned.index && present.has(id));
                    const insertAt = successor !== undefined ? members.indexOf(successor) :
                        members.indexOf(pruned.order.findLast((id, index) => index < pruned.index && present.has(id))) + 1;
                    members.splice(insertAt, 0, added);
                }
            }
            if (!this.track(replacement) && this.airTrafficRules.length) await this.routeTab(replacement, replacement);
        }));
        chrome.tabs.onActivated.addListener(info => handle(async () => {
            const space = ownerOf(this.spaces, info.tabId);
            if (!space) return false;
            const tab = await getLiveTab(info.tabId);
            // A queued activation can be superseded by Chrome before it runs.
            if (!tab?.active || tab.windowId !== info.windowId) return false;
            space.lastTab = info.tabId;
            this.active[info.windowId] = space.id;
            this.lastActivatedTabId = info.tabId;
            this.lastActiveSpaceId = space.id;
        }));
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && (changes.pinnedTabStatesById || changes.tabNameOverridesById)) handle(() => {});
            if (area === 'local' && changes.syncTabGroups) handle(() => {
                this.groupSyncEnabled = Boolean(changes.syncTabGroups.newValue);
                if (this.groupSyncEnabled) this.ungroupedRestoreCohorts.clear();
                else this.retainedNativeOrders.clear();
            });
            if (area === 'local' && changes.defaultSpaceName) handle(() => { this.defaultSpaceName = changes.defaultSpaceName.newValue || 'Home'; });
        });
        // A move changes sibling indices too. The next complete tab query can
        // vouch for the layout again; until then it cannot prove a group restore.
        chrome.tabs.onMoved.addListener((id, info) => handle(() => {
            const windowId = info?.windowId ?? this.liveDetails.get(id)?.windowId;
            this.nativeLayouts.delete(windowId);
            this.ungroupedRestoreCohorts.delete(windowId);
        }));
        chrome.tabs.onDetached?.addListener((_id, info) => handle(() => {
            this.nativeLayouts.delete(info.oldWindowId);
            this.ungroupedRestoreCohorts.delete(info.oldWindowId);
        }));
        chrome.tabs.onAttached?.addListener((id, info) => handle(() => {
            this.nativeLayouts.delete(info.newWindowId);
            this.ungroupedRestoreCohorts.delete(info.newWindowId);
            this.knownWindows.add(info.newWindowId);
        }));
        let syncTimer;
        const scheduleSync = () => {
            if (syncTimer) return;
            syncTimer = setTimeout(() => {
                syncTimer = null;
                this.run(() => {
                    if (!this.persistencePending) return syncSpaceGroups(this.spaces, this.active, { retainedOrders: this.retainedNativeOrders });
                }).catch(error => this.reportFailure(error));
            }, 200);
        };
        chrome.tabs.onUpdated.addListener((id, change, tab) => {
            // Chrome strips group membership after detaching closing tabs
            // (index -1), before onRemoved reports the whole-window close.
            // Keep the last attached group as the close evidence.
            if (change.groupId === undefined || tab.index < 0) return;
            // Grouping already-contiguous tabs need not move them. Capture the
            // new group independently, without making older indices fresh.
            this.run(() => {
                const previous = this.liveDetails.get(id);
                if (previous) this.liveDetails.set(id, { ...previous, groupId: change.groupId });
                if (change.groupId >= 0) {
                    const layout = this.nativeLayouts.get(tab.windowId);
                    if (layout) layout.ungrouped = false;
                    this.ungroupedRestoreCohorts.delete(tab.windowId);
                }
            }).catch(error => this.reportFailure(error));
            scheduleSync();
        });
        chrome.tabGroups.onRemoved.addListener(scheduleSync);
        chrome.tabGroups.onUpdated.addListener(scheduleSync);
        // Keep eager initialization on ordinary worker wakes with a live session.
        this.enqueue(() => this.initialize({ workerWakeOnly: true })).catch(error => this.reportFailure(error));
    }
}
