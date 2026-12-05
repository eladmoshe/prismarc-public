import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectWindowSpaceTabs, mergeVisibleOrder, mergeCapturedTemporaryOrder } from '../../sidebar-tabs.js';
import { samePinnedProjection } from '../../sidebar-folder-projection.js';

test('window-scoped space tabs retain extension order despite native order and duplicate URLs', () => {
    const space = { spaceBookmarks: [3, 2], temporaryTabs: [4, 1, 5] };
    const tabs = [1, 2, 3, 4, 5].map(id => ({ id, windowId: id % 2 ? 10 : 20, url: 'https://same.test', pinned: id === 5 }));
    assert.deepEqual(selectWindowSpaceTabs(space, tabs, 10).map(t => t.id), [3, 1]);
    assert.deepEqual(selectWindowSpaceTabs(space, tabs, 20).map(t => t.id), [2, 4]);
    tabs[0].windowId = 20;
    assert.deepEqual(selectWindowSpaceTabs(space, tabs, 10).map(t => t.id), [3]);
    assert.deepEqual(selectWindowSpaceTabs(space, tabs, 20).map(t => t.id), [2, 4, 1]);
});
test('reordering one window preserves other window slots and membership', () => {
    assert.deepEqual(mergeVisibleOrder([1, 2, 3, 4], [3, 1]), [3, 2, 1, 4]);
    assert.deepEqual(mergeVisibleOrder([1, 2, 3], [3, 1, 5]), [3, 2, 1, 5]);
});
test('captured temporary drop order survives delayed demotion and preserves other-window slots', () => {
    assert.deepEqual(mergeCapturedTemporaryOrder([1, 20, 2, 21, 3], [3, 1, 2], false), [3, 20, 1, 21, 2]);
    assert.deepEqual(mergeCapturedTemporaryOrder([1, 20, 2, 21, 3], [3, 1, 2], true), [2, 20, 1, 21, 3]);
});

function projectedNode(attributes, children = [], text = '') {
    const attrs = { ...attributes };
    return {
        cloneNode: () => projectedNode(attrs, children.map(child => child.cloneNode(true)), text),
        matches: selector => selector === '.tab[data-tab-id]' && Object.hasOwn(attrs, 'data-tab-id'),
        querySelectorAll: selector => children.flatMap(child => [
            ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
        ]),
        getAttribute: key => attrs[key],
        removeAttribute: key => { delete attrs[key]; },
        classList: { remove: (...classes) => { attrs.class = attrs.class.split(' ').filter(token => !classes.includes(token)).join(' '); } },
        signature: () => [Object.entries(attrs).sort(), children.map(child => child.signature()), text],
        isEqualNode(node) { return JSON.stringify(this.signature()) === JSON.stringify(node.signature()); },
    };
}

test('an equivalent pinned projection keeps exact trigger identity despite transient selection and focus', () => {
    const liveRow = projectedNode({ class: 'tab active multi-selected', 'data-tab-id': '1', 'data-bookmark-id': '8', 'aria-selected': 'true', tabindex: '-1' });
    const stagedRow = projectedNode({ class: 'tab', 'data-tab-id': '1', 'data-bookmark-id': '8', 'aria-selected': 'false' });
    const folder = (row, id = '5') => projectedNode({ class: 'folder', 'data-bookmark-id': id }, [row]);
    assert.equal(samePinnedProjection([folder(liveRow)], [folder(stagedRow)]), true);
    assert.equal(liveRow.getAttribute('aria-selected'), 'true', 'comparison does not change live state');
    assert.equal(liveRow.getAttribute('tabindex'), '-1');
    const otherRow = projectedNode({ class: 'tab', 'data-tab-id': '1', 'data-bookmark-id': '9' });
    assert.equal(samePinnedProjection([folder(liveRow)], [folder(otherRow)]), false);
    assert.equal(samePinnedProjection([folder(liveRow)], [folder(stagedRow, '6')]), false);
    assert.equal(samePinnedProjection([folder(liveRow)], [stagedRow]), false);
    const renamed = projectedNode({ class: 'tab', 'data-tab-id': '1', 'data-bookmark-id': '8' }, [], 'Edited title');
    assert.equal(samePinnedProjection([folder(liveRow)], [folder(renamed)]), false);
});
