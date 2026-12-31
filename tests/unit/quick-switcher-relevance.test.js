import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSearchResults } from '../../quick-switcher-search.js';

// Later tabs are more recent, so weak matches have a real chance to displace the target.
const tabs = [
    'Map viewer', 'Atlas', 'Calendar', 'Sprint Planning Tracker', 'Dashboard',
    'Café Brûlée', 'תוכנית עבודה', 'Budget Review', 'Reviewing budgets',
    'My Plan', 'Airplane tickets', 'Contact', 'Contract', 'Ticket 41872',
    'Distributed Systems Design Handbook',
].map((title, id) => ({
    id, title, windowId: 1, lastAccessed: id + 1,
    url: id === 0 ? 'https://atlas.test/' : `https://docs.test/notes/${id}`,
}));

function search(query) {
    return mergeSearchResults({ tabs }, query, { id: 1, incognito: false });
}

for (const [query, expected] of [
    ['atlas', 'Map viewer'],
    ['plan', 'My Plan'],
    ['contact', 'Contact'],
    ['review budget', 'Budget Review'],
    ['review budegt', 'Budget Review'],
    ['spt', 'Sprint Planning Tracker'],
    ['dshbrd', 'Dashboard'],
    ['cafe brulee', 'Café Brûlée'],
    ['תוכינת', 'תוכנית עבודה'],
    ['calnedar', 'Calendar'],
    ['calenar', 'Calendar'],
    ['calendaar', 'Calendar'],
    ['calendxr', 'Calendar'],
]) {
    test(`Quick Switcher ranks "${expected}" first for "${query}"`, () => {
        assert.equal(search(query)[0]?.title, expected);
    });
}

test('scattered letters, short guesses, nearby ticket numbers and missing terms leave no local match', () => {
    for (const query of ['dbyk', 'pt', '41827', 'budget volcano']) {
        assert.deepEqual(search(query), [], query);
    }
});
