const maxRecords = 500;
const maxBytes = 1024 * 1024;
const maxRecordBytes = 8 * 1024;
const encoder = new TextEncoder();
const newTabPageUrl = 'chrome://newtab/';

export const restoreLifetime = 2 * 60 * 1000;

export function restoreUrl(tab) {
    const url = tab.pendingUrl || tab.url;
    if (url && !/^(chrome:\/\/(newtab|new-tab-page)\/?|about:blank)$/.test(url)) return url;
}

// Only a corroborated whole-window batch can match Chrome's built-in New Tab
// Page. It remains excluded from the durable snapshot and cannot anchor a restore.
export function groupedWindowUrl(tab) {
    const url = tab.pendingUrl || tab.url;
    return restoreUrl(tab) || (/^chrome:\/\/(newtab|new-tab-page)\/?$/.test(url) ? newTabPageUrl : undefined);
}

export function boundRestoreRecords(records) {
    let bytes = 2;
    const bounded = [];
    for (const record of records) {
        if (!record?.url || record.url.length > maxRecordBytes) continue;
        const size = encoder.encode(JSON.stringify(record)).byteLength + 1;
        if (size > maxRecordBytes || bytes + size > maxBytes) continue;
        bounded.push(record);
        bytes += size;
        if (bounded.length === maxRecords) break;
    }
    return bounded;
}

function groupBy(items, key) {
    const groups = new Map();
    for (const item of items) {
        const value = key(item);
        if (!groups.has(value)) groups.set(value, []);
        groups.get(value).push(item);
    }
    return groups;
}

function startupWindowLayouts(items, urlOf) {
    const layouts = [];
    for (const [windowId, members] of groupBy(items, item => item.windowId)) {
        if (!Number.isInteger(windowId)) continue;
        members.sort((a, b) => a.index - b.index);
        const urls = members.map(urlOf);
        // A partial view, repeated position, or single-address strip is not
        // enough evidence for this fallback. Do not compact away missing slots.
        if (new Set(urls).size < 2 || !urls.every(Boolean) || members.some((item, index) => item.index !== index)) continue;
        layouts.push({ windowId, key: JSON.stringify(urls) });
    }
    return groupBy(layouts, layout => layout.key);
}

function addExactStartupLayoutMatches(records, tabs, savedByUrl, currentByUrl, matches) {
    const savedLayouts = startupWindowLayouts(records, record => record.url);
    const currentLayouts = startupWindowLayouts(tabs, tab => !tab.pinned && !tab.incognito && restoreUrl(tab));
    const tabsById = new Map(tabs.map(tab => [tab.id, tab]));
    const evidence = [...matches].map(([id, record]) => ({ old: record.windowId, current: tabsById.get(id).windowId }))
        .filter(pair => Number.isInteger(pair.old) && Number.isInteger(pair.current));
    const oldEvidence = groupBy(evidence, pair => pair.old);
    const newEvidence = groupBy(evidence, pair => pair.current);
    const pairedWindows = new Map();
    for (const [key, old] of savedLayouts) {
        const current = currentLayouts.get(key);
        if (old.length !== 1 || current?.length !== 1) continue;
        const from = old[0].windowId;
        const to = current[0].windowId;
        if ((oldEvidence.get(from) || []).every(pair => pair.current === to) &&
            (newEvidence.get(to) || []).every(pair => pair.old === from)) pairedWindows.set(from, to);
    }
    for (const [url, current] of currentByUrl) {
        const saved = savedByUrl.get(url);
        if (saved?.length !== current.length || current.every(tab => matches.has(tab.id))) continue;
        const byWindow = new Map(current.map(tab => [tab.windowId, tab]));
        // Account for every occurrence across its competing windows. A layout
        // does not distinguish same-address peers inside one window.
        if (byWindow.size !== current.length || new Set(saved.map(record => record.windowId)).size !== saved.length) continue;
        if (saved.some(record => !pairedWindows.has(record.windowId))) continue;
        const pairs = saved.map(record => [record, byWindow.get(pairedWindows.get(record.windowId))]);
        if (pairs.every(([record, tab]) => tab && record.index === tab.index &&
            (!matches.has(tab.id) || matches.get(tab.id) === record))) {
            for (const [record, tab] of pairs) matches.set(tab.id, record);
        }
    }
}

// Native window IDs can change on browser restart. Prefer globally unique URLs
// as anchors; fall back to distinct whole-window layouts for unresolved peers.
export function matchStartupRestores(records, tabs, { exactLayouts = true } = {}) {
    const savedByUrl = groupBy(records, record => record.url);
    const currentByUrl = groupBy(tabs.filter(tab => !tab.pinned && !tab.incognito && restoreUrl(tab)), restoreUrl);
    const matches = new Map();
    const anchors = [];
    for (const [url, current] of currentByUrl) {
        const saved = savedByUrl.get(url);
        if (saved?.length !== 1 || current.length !== 1) continue;
        const [record] = saved;
        const [tab] = current;
        matches.set(tab.id, record);
        if (Number.isInteger(record.windowId)) anchors.push({ old: record.windowId, current: tab.windowId });
    }
    const oldWindows = groupBy(anchors, pair => pair.old);
    const currentWindows = groupBy(anchors, pair => pair.current);
    function compatible(record, tab) {
        if (!Number.isInteger(record.index) || record.index !== tab.index) return false;
        const oldEvidence = oldWindows.get(record.windowId) || [];
        const newEvidence = currentWindows.get(tab.windowId) || [];
        return oldEvidence.every(pair => pair.current === tab.windowId)
            && newEvidence.every(pair => pair.old === record.windowId);
    }
    for (const [url, current] of currentByUrl) {
        const saved = savedByUrl.get(url);
        if (!saved?.length || (saved.length === 1 && current.length === 1)) continue;
        for (const tab of current) {
            const possible = saved.filter(record => compatible(record, tab));
            // Both sides must agree before transferring a space or bookmark binding.
            if (possible.length === 1 && current.filter(other => compatible(possible[0], other)).length === 1) {
                matches.set(tab.id, possible[0]);
            }
        }
    }
    if (exactLayouts) addExactStartupLayoutMatches(records, tabs, savedByUrl, currentByUrl, matches);
    return matches;
}

export function ungroupedCreationUrl(tab) {
    if (tab.pinned || tab.incognito || tab.openerTabId || tab.groupId >= 0) return;
    const url = groupedWindowUrl(tab);
    // An address change cannot supply new creation evidence for an existing tab.
    if (!tab.url || !tab.pendingUrl || url === groupedWindowUrl({ url: tab.url })) return url;
}

// Consider only complete, ungrouped strips. Positions must be dense from zero,
// so a layout missing a pinned, private, or otherwise untracked tab cannot match.
export function beginUngroupedCohort(records, first, deadline) {
    const url = ungroupedCreationUrl(first);
    if (!url || first.index !== 0) return;
    const firstMatches = records.filter(record => record.index === 0 && record.url === url);
    if (!firstMatches.length) return;
    const sources = groupBy(records, record => record.windowId);
    const candidates = firstMatches.flatMap(firstRecord => {
        const strip = sources.get(firstRecord.windowId);
        if (strip.length < 2 || (url !== newTabPageUrl && firstMatches.length === 1 &&
            !strip.some(record => record.url === newTabPageUrl))) return [];
        strip.sort((a, b) => a.index - b.index);
        return strip.every((record, index) => record.index === index && record.windowSize === strip.length &&
            record.groupId === -1) ? [strip] : [];
    });
    if (!candidates.length) return;
    const slots = groupBy(records, record => `${record.index}:${record.url}`);
    // Capture uniqueness before narrowing by layout. In particular, a later
    // creation must provide its own anchor; the New Tab Page never does.
    const anchors = new Set([...slots.values()].filter(([record, twin]) => !twin && record.url !== newTabPageUrl)
        .map(([record]) => record));
    return { candidates, anchors, created: new Map(), deadline };
}

export function matchUngroupedWindowRestore({ candidates, anchors, created }, live, pending, claimed) {
    if (live.length !== created.size || live.some(tab => {
        const creation = created.get(tab.id);
        return !creation || creation.index !== tab.index || creation.url !== ungroupedCreationUrl(tab);
    })) return;
    const matching = candidates.filter(strip => strip.length === live.length &&
        !claimed.has(strip[0].windowId) && strip.some(record => anchors.has(record)) &&
        strip.every(record => pending.has(record)));
    if (matching.length === 1) return matching[0];
}

// Chrome restores native groups after emitting tab-created events. The exact
// strip and a one-to-one partition of its native groups together corroborate
// the creation batch; opener-bearing tabs alone do not prove a native restore.
export function matchGroupedWindowRestore(records, created, live) {
    if (records.length !== created.size || records.length !== live.length) return null;
    const byIndex = new Map(records.map(record => [record.index, record]));
    if (byIndex.size !== records.length) return null;
    const oldGroups = new Map();
    const newGroups = new Map();
    const matches = new Map();
    for (const tab of live) {
        const record = byIndex.get(tab.index);
        if (!record || created.get(tab.id) !== tab.index || groupedWindowUrl(tab) !== record.url ||
            tab.pinned || tab.incognito) return null;
        byIndex.delete(tab.index);
        const from = record.groupId ?? -1;
        const to = tab.groupId ?? -1;
        if ((from < 0) !== (to < 0)) return null;
        if (from >= 0) {
            if ((oldGroups.has(from) && oldGroups.get(from) !== to) ||
                (newGroups.has(to) && newGroups.get(to) !== from)) return null;
            oldGroups.set(from, to);
            newGroups.set(to, from);
        }
        matches.set(tab, record);
    }
    return oldGroups.size ? matches : null;
}
