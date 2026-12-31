import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchMatcher } from '../../quick-switcher-match.js';
import { mergeSearchResults, searchBrowser } from '../../quick-switcher-search.js';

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

// Force saved rows through the recent-item filter, without native text hits.
async function searchRecent(query, { tabs, bookmarks = [], history = [] }) {
    const api = {
        tabs: { query: async () => tabs },
        bookmarks: { search: async () => [], getRecent: async () => bookmarks },
        history: { search: async ({ text }) => text ? [] : history },
        runtime: { sendMessage: async () => ({ success: true, spaces: [] }) },
    };
    const { results, unavailable } = await searchBrowser(query, { id: 1, incognito: false }, api);
    assert.deepEqual(unavailable, [], query);
    return results;
}

const competingTabs = [
    'Google Calendar', 'Dashboard', 'Weekly Review', 'תוכנית עבודה', 'Site Performance Tracking',
    'Garden Calendar: planting onions', 'How to add widgets to your dashboard',
    'Notes from weekly review of vendor requests', 'הודעה על תוכנית עבודה ישנה',
    'The safest places to travel this summer', 'How to use Google Calendar offline',
    'Calendar archive for previous year',
].map((title, id) => ({
    id, title, windowId: 1, lastAccessed: id + 1,
    url: id === 0 ? 'https://calendar.google.test/' : `https://notes.test/view/${id}`,
}));

for (const [query, expected] of [
    ['dshbrd', 'Dashboard'],
    ['weekyl review', 'Weekly Review'],
    ['review weekyl', 'Weekly Review'],
    ['gcal', 'Google Calendar'],
    ['תוכינת עבודה', 'תוכנית עבודה'],
    ['spt', 'Site Performance Tracking'],
    ['calnedar', 'Google Calendar'],
]) {
    test(`Quick Switcher prefers "${expected}" over newer, longer titles for "${query}"`, async () => {
        const results = await searchRecent(query, { tabs: competingTabs });
        assert.equal(results[0]?.title, expected);
    });
}

const rawTitles = {
    tabs: [{ id: 1, windowId: 1, title: 'news.test/path?ref=strawberry', url: 'https://news.test/path?ref=strawberry' }],
    bookmarks: [{ id: 2, title: 'press.test/path?term=blueberry', url: 'https://press.test/path?term=blueberry' }],
    history: [{ id: 3, title: 'https://journal.test/path/blackberry', url: 'https://journal.test/path/blackberry/' }],
};

for (const [source, literal, typo, hostTypo] of [
    ['tab', 'strawberry', 'strawberyr', 'nwes'],
    ['bookmark', 'blueberry', 'blueberyr', 'prses'],
    ['history', 'blackberry', 'blackberyr', 'juornal'],
]) {
    test(`a URL used as a ${source} title allows host typos but requires literal path and query text`, async () => {
        assert.deepEqual(await searchRecent(typo, rawTitles), [], typo);
        for (const query of [literal, hostTypo]) {
            assert.equal((await searchRecent(query, rawTitles))[0]?.source, source, query);
        }
    });
}

test('decoded spaces in an address do not turn a URL path into a page title', async () => {
    const tabs = [
        ['docs.test/Q4 Calendar.pdf', 'https://www.docs.test/Q4%20Calendar.pdf'],
        ['https://docs.test/Annual Calendar.pdf', 'https://docs.test/Annual%20Calendar.pdf'],
        ['file:///Documents/My Calendar.pdf', 'file:///Documents/My%20Calendar.pdf'],
        ['münchen.test/Calendar.pdf', 'https://münchen.test/Calendar.pdf'],
        ['https://münchen.test/Q4 Calendar.pdf', 'https://münchen.test/Q4%20Calendar.pdf'],
        ['Annual Calendar.pdf', 'https://docs.test/view'],
    ].map(([title, url], id) => ({ id, title, url, windowId: 1 }));
    const results = await searchRecent('calnedar', { tabs });
    assert.deepEqual(results.map(row => row.title), ['Annual Calendar.pdf']);
});

test('descriptive titles with a web address still match on international sites and local files', async () => {
    const tabs = [
        { id: 1, title: 'Q4 Calendar @münchen.test/2026', url: 'https://münchen.test/page' },
        { id: 2, title: 'https://example.test - Calendar Notes', url: 'file:///docs/notes.html' },
    ];
    assert.deepEqual((await searchRecent('calnedar', { tabs })).map(row => row.tabId).sort(), [1, 2]);
});

test('strong transposed prefixes and words in hyphenated hosts stay searchable without guessing IDs', async () => {
    const tabs = [
        ['Calendar', 'schedule.test'], ['Designers directory', 'directory.test'], ['Notifications', 'alerts.test'],
        ['Code review', 'github-enterprise.test'], ['Team chat', 'work-slack.test'], ['Site traffic', 'analytics-dashboard.test'],
        ['Designer319', 'designer319.test'], ['Shopping', 'xn--bcher-kva.test'],
    ].map(([title, host], id) => ({ id, title, windowId: 1, url: `https://${host}/` }));
    for (const [query, expected] of [
        ['calned', 'Calendar'], ['desgin', 'Designers directory'], ['notificta', 'Notifications'],
        ['gituhb', 'Code review'], ['slcak', 'Team chat'], ['anlaytics', 'Site traffic'],
    ]) {
        assert.deepEqual((await searchRecent(query, { tabs })).map(row => row.title), [expected], query);
    }
    for (const query of ['calne', 'bhcer', 'gituhb.test']) assert.deepEqual(await searchRecent(query, { tabs }), [], query);
});

test('a loose hostname abbreviation cannot displace a corrected tab or bury its own homepage', async () => {
    const tabs = [{ id: 1, title: 'Google', url: 'https://workspace.test/' }];
    const history = [{ id: 1, title: 'Goggle store', url: 'https://goggles.test/' },
        { id: 2, title: 'Workspace', url: 'https://dashboard.test/', lastVisitTime: 1 },
        ...Array.from({ length: 34 }, (_, i) => ({
            id: i + 3, title: 'Test report', url: `https://dashboard.test/reports?id=${i}`, lastVisitTime: i + 2,
        }))];
    assert.deepEqual((await searchRecent('gogle', { tabs, history })).map(row => row.title), ['Google', 'Goggle store']);
    assert.equal((await searchRecent('dshbrd', { tabs, history }))[0].title, 'Workspace');
});

test('a date suffix does not penalize a matching calendar name or reward a match only in the suffix', async () => {
    const tabs = ['Garden Calendar', 'Google Calendar – Thursday, December 31', 'Guide | How to use Google Calendar']
        .map((title, id) => ({ id, title, url: `https://pages.test/${id}`, lastAccessed: id + 1 }));
    assert.equal((await searchRecent('gcal', { tabs }))[0].title, tabs[1].title);
    tabs[1].title = 'GoogleCalendar – Thursday, December 31';
    for (const query of ['gcal', 'calned']) assert.equal((await searchRecent(query, { tabs }))[0].title, tabs[1].title);
});

test('a strong history title beats a weak same-site abbreviation, even on a deeper path', async () => {
    const history = [{ id: 1, title: 'Google', url: 'https://goggles.test/deep/page' },
        { id: 2, title: 'Goggles', url: 'https://goggles.test/' }];
    const results = await searchRecent('gogle', { tabs: [], history });
    assert.deepEqual(results.map(row => row.title), ['Google', 'Goggles']);
});

test('a hyphenated site name can win a fuzzy tie against an incidental title mention', async () => {
    const tabs = [{ id: 1, title: 'Home', url: 'https://my-calendar.test/' },
        { id: 2, title: 'My Calendar Notes', url: 'https://blogs.test/' }];
    assert.equal((await searchRecent('calender', { tabs }))[0].tabId, 1);
    tabs[0].title = 'Welcome to My Calendar Team Scheduling';
    assert.equal((await searchRecent('calender', { tabs }))[0].tabId, 1);
});

test('acronyms in mixed-case titles keep both word boundaries and the original name', async () => {
    const tabs = [{ id: 1, title: 'HTMLParser', url: 'https://docs.test/1' },
        { id: 2, title: 'macOSVentura', url: 'https://docs.test/2' }];
    for (const [query, id] of [['pasrer', 1], ['htmlpasrer', 1], ['mov', 2]]) {
        assert.equal((await searchRecent(query, { tabs }))[0]?.tabId, id, query);
    }
    assert.deepEqual(await searchRecent('hp', { tabs }), []);
});

function markedText(query, title, url = 'https://docs.invalid/') {
    const [row] = mergeSearchResults({ tabs: [{ id: 1, title, url }] }, query, { id: 1 });
    assert.ok(row, query);
    const marks = searchMatcher(query).highlights(row);
    const pieces = (text, ranges) => ranges.map(([start, end]) => text.slice(start, end));
    return [pieces(row.title, marks.title), pieces(new URL(row.url).hostname, marks.hostname)];
}

test('title highlights preserve original letters and skip gaps in the matched words', () => {
    for (const [query, title, expected] of [
        ['x ze zen', 'ZenX', ['ZenX']],
        ['plan', 'Airplane | My Plan', ['Plan']],
        ['spt', 'Sprint Planning Tracker', ['S', 'P', 'T']],
        ['gcal', 'Google Calendar', ['G', 'Cal']],
        ['mov', 'macOSVentura', ['m', 'O', 'V']],
        ['πcal', 'ΠΟΣCalendar', ['Π', 'Cal']],
        ['ΠΡΟΣ', 'ΠΡΟΣFoo', ['ΠΡΟΣ']],
        ['dshbrd', 'MyDashboard', ['D', 'shb', 'rd']],
        ['review budegt', 'Budget Review', ['Budget', 'Review']],
        ['calned', 'Calendar', ['Calend']],
        ['calenar', 'Calendar', ['Calen', 'ar']],
        ['calendxr', 'Calendar', ['Calend', 'r']],
        ['calendaar', 'Calendar', ['Calendar']],
        ['cafe brulee', '☕ Cafe\u0301 Brûlée', ['Cafe\u0301', 'Brûlée']],
        ['cafe', '한글 Café', ['Café']],
        ['תוכינת', 'תוכנית עבודה', ['תוכנית']],
    ]) assert.deepEqual(markedText(query, title), [expected, []], query);
});

test('visible evidence can span title and site without exposing hidden URL or alternate-title matches', () => {
    assert.deepEqual(markedText('gcal slcak', 'Google Calendar', 'https://www.work-slack.test/'),
        [['G', 'Cal'], ['slack']]);
    assert.deepEqual(markedText('gcal', 'Google Calendar', 'https://docs.test/gcal'), [['G', 'Cal'], []]);
    assert.deepEqual(markedText('report hidden', 'Report', 'https://docs.test/hidden'), [['Report'], []]);
    assert.deepEqual(markedText('nwes', 'news.test/News', 'https://news.test/News'), [[], ['news']]);
    const url = 'https://docs.test/';
    const [merged] = mergeSearchResults({ tabs: [{ id: 1, title: 'Project', url }],
        bookmarks: [{ id: 'saved', title: 'Quarterly Forecast', url }] }, 'forecsat', { id: 1 });
    assert.equal(merged.title, 'Project');
    assert.deepEqual(searchMatcher('forecsat').highlights(merged), { title: [], hostname: [] });
});
