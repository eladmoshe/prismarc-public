import { DEFAULT_SPACE_COLOR, LIGHT_SPACE_COLOR } from './space-colors.js';

const equalOrder = (a, b) => a.length === b.length && a.every((id, index) => id === b[index]);
const presetGroupColors = new Map([[DEFAULT_SPACE_COLOR, 'grey'], [LIGHT_SPACE_COLOR, 'blue']]);

// Optional, one-way projection. This is the only module allowed to mutate groups.
// Space identity and ordering never depend on the projection succeeding.
export async function syncSpaceGroups(spaces, activeSpaces = {}, {
    recoveredWindows = new Set(), recoveredOrders = new Map(), retainedOrders = new Map(),
} = {}) {
    const syncEnabled = async () => (await chrome.storage.local.get('syncTabGroups')).syncTabGroups;
    if (!await syncEnabled()) return retainedOrders.clear();
    const { spaceGroupProjection = {} } = await chrome.storage.session.get('spaceGroupProjection');
    const groups = await chrome.tabGroups.query({});
    const tabs = await chrome.tabs.query({});
    const byId = new Map(tabs.map(t => [t.id, t]));
    const next = {};
    for (const space of spaces) {
        const members = [...space.spaceBookmarks, ...space.temporaryTabs].map(id => byId.get(id)).filter(t => t && !t.pinned);
        const windows = [...new Set(members.map(t => t.windowId))];
        for (const windowId of windows) {
            // Recheck between spaces so disabling the setting stops a long projection.
            if (!await syncEnabled()) return retainedOrders.clear();
            const key = `${space.id}:${windowId}`;
            const ordered = members.filter(t => t.windowId === windowId);
            const ids = ordered.map(t => t.id);
            const containsActiveTab = ordered.some(t => t.active);
            let groupId = spaceGroupProjection[key];
            let liveGroup = groups.find(g => g.id === groupId && g.windowId === windowId);
            if (!liveGroup && recoveredWindows.has(windowId)) {
                // The browser has already restored the group. Recreating an
                // exact group would needlessly move its tabs in the strip.
                const candidate = ordered[0].groupId;
                if (candidate >= 0 && ordered.every(tab => tab.groupId === candidate) &&
                    tabs.filter(tab => tab.windowId === windowId && tab.groupId === candidate).length === ids.length) {
                    liveGroup = groups.find(g => g.id === candidate && g.windowId === windowId);
                }
            }
            groupId = liveGroup?.id;
            const existingGroup = groupId !== undefined && ordered.every(tab => tab.groupId === groupId);
            if (!existingGroup) {
                // Grouping the foreground tab into a collapsed group can make Chrome switch tabs.
                if (liveGroup?.collapsed && containsActiveTab) await chrome.tabGroups.update(groupId, { collapsed: false });
                groupId = await chrome.tabs.group({ tabIds: ids, ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }) });
            }
            next[key] = groupId;
            const collapsed = Boolean(!containsActiveTab && activeSpaces[windowId] && activeSpaces[windowId] !== space.id);
            // Chrome tab groups accept named solid colors only.
            const color = presetGroupColors.get(space.color) ?? space.color;
            if (!liveGroup || liveGroup.title !== space.name || liveGroup.color !== color || liveGroup.collapsed !== collapsed) {
                await chrome.tabGroups.update(groupId, { title: space.name, color, collapsed });
            }
            const current = await chrome.tabs.query({ groupId });
            const native = current.sort((a, b) => a.index - b.index).map(tab => tab.id);
            const recovered = recoveredOrders.get(key);
            const retained = retainedOrders.get(key);
            if (existingGroup && (recovered || retained) && native.length === ids.length &&
                ids.every(id => native.includes(id))) {
                const pins = new Set(space.spaceBookmarks);
                const pinCount = ids.filter(id => pins.has(id)).length;
                if ((recovered && equalOrder(recovered, native)) || (retained?.groupId === groupId &&
                    retained.pinCount === pinCount && equalOrder(retained.projected, ids) && equalOrder(retained.native, native))) {
                    // Keep the verified order across ordinary refreshes, but only
                    // while the group and both orderings remain unchanged.
                    if (!equalOrder(native, ids)) retainedOrders.set(key, { groupId, pinCount, projected: ids, native });
                    continue;
                }
            }
            retainedOrders.delete(key);
            if (native.length === ids.length && !equalOrder(native, ids)) {
                await chrome.tabs.move(ids, { index: current[0].index });
            }
        }
    }
    for (const key of retainedOrders.keys()) if (!Object.hasOwn(next, key)) retainedOrders.delete(key);
    await chrome.storage.session.set({ spaceGroupProjection: next });
}
