import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { registerInlineSwitcher, updateChildSearchFocus } from '../../tab-switcher-inline-registration.js';
import { TabSwitcherOverlay } from '../../tab-switcher-overlay.js';
import { declineInlineDefault, initializeInlineDefault, INLINE_ACCESS, INLINE_SWITCHER, setInlineSwitcher } from '../../tab-switcher-inline-settings.js';
import { setPreviewPreferences } from '../../tab-switcher-preview-settings.js';

function fixture() {
    const source = { id: 42, windowId: 7, incognito: false, active: true, url: 'https://source.test/page' };
    const tabOnly = action => ({
        id: 'prismarc', tab: source, documentLifecycle: 'active', documentId: action,
        frameId: 0, url: source.url, origin: 'https://source.test',
    });
    const renderer = { ...tabOnly('renderer'), frameId: 9, url: 'chrome-extension://dynamic/tab-switcher.html',
        origin: 'chrome-extension://dynamic' };
    let probeReady;
    const probe = new Promise(resolve => { probeReady = resolve; });
    const sends = [];
    const steps = [];
    const api = {
        scripting: {},
        commands: { async getAll() { return [{ name: 'cycleOpenTabs', shortcut: '⌥⇥' }]; } },
        storage: { local: { async get() { return { [INLINE_SWITCHER]: true }; } } },
        permissions: { async contains() { return true; } },
        windows: { async get() { return { type: 'normal', focused: true, incognito: false, tabs: [source] }; } },
        tabs: { async sendMessage(_id, message) {
            sends.push(message.action);
            if (message.action === 'probe') probeReady(message.nonce);
            return true;
        } },
        runtime: {
            id: 'prismarc', getURL: path => 'chrome-extension://dynamic/' + path,
            async getPlatformInfo() { return { os: 'mac' }; },
        },
    };
    const overlay = new TabSwitcherOverlay(api, {
        input: (...call) => steps.push(call), lost: token => steps.push(['lost', token]),
    });
    return { overlay, source, tabOnly, renderer, probe, sends, steps, api };
}

const bridge = (nonce, action) => ({ type: 'recent-tabs-inline', nonce, action });

test('only the renderer that proves the isolated host capability can access the picker', async () => {
    const f = fixture();
    const events = [];
    const opened = f.overlay.open(f.source, 'picker-token', Date.now(), undefined, event => events.push(event));
    const nonce = await f.probe;
    assert.equal(await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer), undefined);
    await f.overlay.receive(bridge(nonce, 'probe'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    for (const sender of [
        { ...f.renderer, origin: 'null' },
        { ...f.renderer, id: 'other' },
        { ...f.renderer, frameId: 0 },
        { ...f.renderer, documentLifecycle: 'cached' },
        { ...f.renderer, tab: { ...f.source, id: 99 } },
        { ...f.renderer, tab: { ...f.source, incognito: true } },
    ]) {
        assert.equal(await f.overlay.receive(bridge(nonce, 'renderer'), sender), undefined);
    }
    assert.equal(await f.overlay.receive(bridge('wrong', 'renderer'), f.renderer), undefined);
    assert.deepEqual(await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer), { token: 'picker-token' });
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, true);
    assert.deepEqual(events, ['overlay-started', 'key-probe-received', 'host-accepted', 'renderer-accepted', 'overlay-visible']);
    assert.equal(f.overlay.authorizes({ token: 'picker-token' }, f.renderer), true);
    assert.equal(f.overlay.authorizes({ token: 'picker-token' }, { ...f.renderer, documentId: 'independent' }), false);
    await f.overlay.close('picker-token');
    assert.ok(!f.overlay.authorizes({ token: 'picker-token' }, f.renderer));
});

test('developer diagnostics report the blocking placement check without recording the page', async () => {
    const f = fixture();
    const events = [];
    const trace = event => events.push(event);
    assert.equal(await f.overlay.openSearch({ ...f.source, url: 'chrome://settings/' }, trace), false);
    f.api.storage.local.get = async () => ({ [INLINE_SWITCHER]: false });
    assert.equal(await f.overlay.openSearch(f.source, trace), false);
    f.api.storage.local.get = async () => ({ [INLINE_SWITCHER]: true });
    f.api.permissions.contains = async () => false;
    assert.equal(await f.overlay.openSearch(f.source, trace), false);
    assert.equal(await f.overlay.openSearch({ ...f.source, incognito: true }, trace), false);
    assert.deepEqual(events, ['page-ineligible', 'placement-disabled', 'site-permission-missing']);
});

test('only a regular inherited child of the same web origin may claim the key input', async () => {
    const f = fixture();
    const opened = f.overlay.open(f.source, 'same-origin-child', Date.now());
    const nonce = await f.probe;
    const child = { ...f.tabOnly('child'), frameId: 5, url: 'about:srcdoc' };
    const probe = bridge(nonce, 'probe');
    for (const invalid of [{ frameId: 0 }, { origin: 'null' }, { origin: 'https://unrelated.test' },
        { url: 'data:text/plain,document' }, { url: 'blob:https://other.test/test' }, { url: 'blob:null/test' },
        { documentLifecycle: 'cached' }]) {
        assert.equal(await f.overlay.receive(probe, { ...child, ...invalid }), undefined);
    }
    assert.deepEqual(await f.overlay.receive(probe, child), {});
    assert.equal((await f.overlay.receive(bridge(nonce, 'host'), child)).success, false);
    await f.overlay.close('same-origin-child');
    assert.equal(await opened, false);
});

test('only a proven side panel in the source window can complete a gesture before the webpage reveals it', async () => {
    const f = fixture();
    const proof = 'da625f8f-f041-4a5d-a033-ddc710b488a9';
    const url = f.api.runtime.getURL('sidebar.html');
    const sender = { id: 'prismarc', url, origin: 'chrome-extension://prismarc' };
    let probed;
    const probing = new Promise(resolve => { probed = resolve; });
    const panelMessages = [];
    f.api.runtime.getContexts = async filter => {
        assert.deepEqual(filter.contextTypes, ['SIDE_PANEL']);
        assert.equal(filter.incognito, false);
        if (filter.documentUrls[0] === url) return [
            { documentId: 'panel', windowId: -1 }, { documentId: 'other', windowId: 99 },
        ];
        return [{ documentId: filter.documentUrls[0] === url + '#' + proof ? 'panel' : 'other' }];
    };
    f.api.runtime.sendMessage = async message => {
        panelMessages.push(message.action);
        if (message.action === 'probe') {
            assert.equal(message.windowId, f.source.windowId);
            assert.equal(message.tabId, f.source.id);
            assert.equal(message.sidebarKeys, true);
            probed(message.nonce);
        }
        return true;
    };
    f.api.tabs.sendMessage = async (_id, message) => message.action !== 'probe';
    const events = [];
    const opened = f.overlay.open(f.source, 'sidebar-session', Date.now(), undefined, event => events.push(event));
    const nonce = await probing;
    const key = (action, sidebarProof = proof) => ({ ...bridge(nonce, action), sidebarProof });
    for (const invalid of [{ ...sender, tab: f.source }, { ...sender, url: url + '?ordinary-tab' },
        { ...sender, id: 'other-extension' }, { ...sender, origin: 'null' }]) {
        assert.equal(await f.overlay.receive(key('released-probe'), invalid), undefined);
    }
    assert.equal(await f.overlay.receive(key('released-probe', '00000000-0000-0000-0000-000000000000'), sender), undefined);
    assert.deepEqual(await f.overlay.receive(key('released-probe'), sender), {});
    assert.equal(await f.overlay.receive(key('host'), sender), undefined);
    assert.equal(await f.overlay.receive(key('renderer'), sender), undefined);
    assert.equal(await f.overlay.receive(bridge(nonce, 'release'), sender), undefined);
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, true);
    await f.overlay.receive(key('release'), sender);
    assert.deepEqual(f.steps, [['sidebar-session', 'commit']]);
    assert.deepEqual(events, ['overlay-started', 'sidebar-key-probe', 'modifier-released',
        'host-accepted', 'renderer-accepted', 'overlay-visible']);
    await f.overlay.close('sidebar-session');
    assert.deepEqual(panelMessages, ['probe', 'armed', 'close']);
});

test('a trusted keyboard document can hand release observation to a newly focused frame', async () => {
    const f = fixture();
    const events = [];
    const opened = f.overlay.open(f.source, 'changing-focus', Date.now(), undefined, event => events.push(event));
    const nonce = await f.probe;
    const host = f.tabOnly('host');
    const child = { ...f.tabOnly('child'), frameId: 3, url: 'about:blank' };
    const send = (action, sender) => f.overlay.receive(bridge(nonce, action), sender);
    await send('probe', host);
    await send('host', host);
    await send('renderer', f.renderer);
    await send('interactive', f.renderer);
    assert.equal(await opened, true);
    assert.equal(await send('release-after-focus', child), undefined);
    assert.equal(await send('key-blurred', child), undefined);
    assert.deepEqual(await send('key-blurred', host), {});
    assert.equal(f.sends.at(-1), 'follow-release');
    assert.equal(await send('next', child), undefined);
    assert.equal(await send('commit', child), undefined);
    assert.deepEqual(await send('release-after-focus', child), {});
    assert.equal(await send('release-after-focus', child), undefined);
    await send('release', host);
    assert.deepEqual(events.slice(-2), ['focus-handoff', 'modifier-released']);
    assert.deepEqual(f.steps, [['changing-focus', 'commit']]);
    await f.overlay.close('changing-focus');
    assert.ok(f.sends.includes('forget-release'));
});

test('an early release is committed only after the same source prepares a renderer', async () => {
    const f = fixture();
    const opened = f.overlay.open(f.source, 'same-session', Date.now());
    const nonce = await f.probe;
    await f.overlay.receive(bridge(nonce, 'released-probe'), { ...f.tabOnly('source-key-frame'), frameId: 3 });
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('top-host'));
    assert.deepEqual(f.steps, []);
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, true);
    assert.deepEqual(f.steps, [['same-session', 'commit']]);
    f.overlay.reset();
    assert.deepEqual(f.steps.at(-1), ['lost', 'same-session']);
});

test('Recent Tabs still opens after the former startup deadline and preserves the captured release', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    const opened = f.overlay.open(f.source, 'slow-picker', Date.now());
    const nonce = await f.probe;
    await f.overlay.receive(bridge(nonce, 'released-probe'), f.tabOnly('host'));
    t.mock.timers.tick(500);
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, true);
    assert.deepEqual(f.steps, [['slow-picker', 'commit']]);
    await f.overlay.close('slow-picker');
});

test('a rejected reveal returns the observed Option-up for the still-active tab controller', async () => {
    const f = fixture();
    const opened = f.overlay.open(f.source, 'released', Date.now());
    const nonce = await f.probe;
    f.api.tabs.sendMessage = async (_id, message) => message.action !== 'show';
    await f.overlay.receive(bridge(nonce, 'released-probe'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, 'released');
    assert.equal(f.overlay.current, null);
});

test('a slow session save gives the inline frame its full readiness window', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    let finishSave, saving;
    const saved = new Promise(resolve => { finishSave = resolve; });
    const started = new Promise(resolve => { saving = resolve; });
    const opened = f.overlay.open(f.source, 'slow-storage', Date.now(), () => {
        saving();
        return saved;
    });
    await started;
    t.mock.timers.tick(1600);
    finishSave();
    const nonce = await f.probe;
    await f.overlay.receive(bridge(nonce, 'released-probe'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, true);
    assert.deepEqual(f.steps, [['slow-storage', 'commit']]);
    await f.overlay.close('slow-storage');
});

test('a host lost while revealing Recent Tabs dismisses the prepared gesture', async () => {
    const f = fixture();
    const opened = f.overlay.open(f.source, 'interrupted-picker', Date.now());
    const nonce = await f.probe;
    await f.overlay.receive(bridge(nonce, 'probe'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    f.api.tabs.sendMessage = async (_id, message) => {
        if (message.action !== 'show') return true;
        await f.overlay.receive(bridge(nonce, 'lost'), f.tabOnly('host'));
        return false;
    };
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    assert.equal(await opened, true);
    assert.deepEqual(f.steps, [['lost', 'interrupted-picker']]);
    assert.equal(f.overlay.current, null);
});

test('an unanswered reveal cannot open a second surface or stall the gesture', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    const events = [];
    const opened = f.overlay.open(f.source, 'unanswered-picker', Date.now(), undefined, event => events.push(event));
    const nonce = await f.probe;
    await f.overlay.receive(bridge(nonce, 'probe'), f.tabOnly('host'));
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('host'));
    let revealing;
    const started = new Promise(resolve => { revealing = resolve; });
    f.api.tabs.sendMessage = async (_id, message) => {
        if (message.action !== 'show') return true;
        revealing();
        return new Promise(() => {});
    };
    await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
    await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
    await started;
    t.mock.timers.tick(600);
    assert.equal(await opened, true);
    assert.deepEqual(f.steps, [['lost', 'unanswered-picker']]);
    assert.equal(events.at(-1), 'reveal-timeout');
    assert.ok(!events.includes('overlay-visible'));
    assert.equal(f.overlay.current, null);
});

test('Quick Switcher reveals only after focus is confirmed, even past the initial setup deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    let mount;
    let focus;
    const mounted = new Promise(resolve => { mount = resolve; });
    const focusRequested = new Promise(resolve => { focus = resolve; });
    const record = f.api.tabs.sendMessage;
    f.api.tabs.sendMessage = async (id, message) => {
        if (message.action === 'mount') mount(message.nonce);
        if (message.action === 'focus') focus();
        return record(id, message);
    };
    const picker = { ...f.renderer, url: 'chrome-extension://dynamic/quick-switcher.html' };
    const events = [];
    const open = f.overlay.openSearch(f.source, event => events.push(event));
    const nonce = await mounted;
    await f.overlay.receive(bridge(nonce, 'host'), f.tabOnly('top-host'));
    assert.equal(await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer), undefined);
    assert.equal((await f.overlay.receive(bridge(nonce, 'renderer'), picker)).windowId, f.source.windowId);
    await f.overlay.receive(bridge(nonce, 'interactive'), { ...picker, documentId: 'other' });
    assert.deepEqual(f.sends, ['mount']);
    t.mock.timers.tick(1450);
    await f.overlay.receive(bridge(nonce, 'interactive'), picker);
    await focusRequested;
    t.mock.timers.tick(100);
    assert.deepEqual(f.sends, ['mount', 'focus']);
    await f.overlay.receive(bridge(nonce, 'focused'), picker);
    assert.equal(await open, true);
    assert.deepEqual(f.sends, ['mount', 'focus', 'show']);
    assert.equal(await f.overlay.receive(bridge(nonce, 'focus-lost'), { ...picker, documentId: 'other' }), undefined);
    await f.overlay.receive(bridge(nonce, 'focus-lost'), picker);
    assert.equal(events.at(-1), 'picker-focus-lost');
    assert.equal(await f.overlay.receive(bridge(nonce, 'activate'), picker), undefined);
});

test('search restores a child-local element only in the exact eligible document that regained focus', async () => {
    for (const scenario of ['restore', 'forget', 'other-input', 'inactive', 'removed', 'srcdoc', 'blob', 'opaque', 'store']) {
        const original = { tagName: 'INPUT', isConnected: true, focus() { this.restored = true; } };
        const state = {
            chrome: { extension: { inIncognitoContext: false } },
            location: new URL(scenario === 'srcdoc' ? 'about:srcdoc' : scenario === 'blob' ? 'blob:https://site.test/editor' : 'https://child.test/editor'),
            window: { origin: scenario === 'opaque' ? 'null' : 'https://site.test', top: { location: new URL('https://site.test/page') } },
            document: { body: { tagName: 'BODY' }, activeElement: original, hasFocus: () => true },
        };
        if (scenario === 'store') state.location = new URL('https://chromewebstore.google.com/page');
        const targets = [];
        const api = { scripting: { async executeScript({ target, func, args }) {
            targets.push(target);
            state.args = args;
            const result = runInNewContext(`(${func})(...args)`, state);
            return [{ frameId: 2, documentId: 'child-document', result }];
        } } };
        const documentId = await updateChildSearchFocus(api, 9, 'first', 'save');
        if (['store', 'opaque'].includes(scenario)) {
            assert.equal(documentId, undefined);
            continue;
        }
        assert.equal(documentId, 'child-document');
        state.document.activeElement = scenario === 'other-input' ? { tagName: 'INPUT' } : state.document.body;
        state.document.hasFocus = () => scenario !== 'inactive';
        original.isConnected = scenario !== 'removed';
        await updateChildSearchFocus(api, 9, 'first', scenario === 'forget' ? 'forget' : 'restore', documentId);
        assert.deepEqual(targets, [{ tabId: 9, allFrames: true }, { tabId: 9, documentIds: ['child-document'] }]);
        assert.equal(Boolean(original.restored), ['restore', 'srcdoc', 'blob'].includes(scenario));
        assert.equal(state.prismArcSearchFocus, undefined);
    }
});

test('a same-document search route requires exact live tab and top-document confirmation', async () => {
    const f = fixture();
    f.source.url += '/workspace#redwood';
    const host = { ...f.tabOnly('top-document'), url: 'https://source.test/page' };
    let mounted, confirms = false;
    const mount = new Promise(resolve => { mounted = resolve; });
    f.api.tabs.sendMessage = async (_id, message, target) => {
        if (message.action === 'mount') mounted(message.nonce);
        if (message.action === 'confirm-route') {
            assert.deepEqual(target, { documentId: host.documentId });
            assert.equal(message.url, f.source.url);
            return confirms;
        }
        return true;
    };
    const open = f.overlay.openSearch(f.source);
    const nonce = await mount;
    const claim = sender => f.overlay.receive(bridge(nonce, 'host'), sender);
    for (const sender of [host, { ...host, frameId: 4 }, { ...host, origin: 'https://other.test' }, { ...host, url: 'https://other.test/page' },
        { ...host, tab: { ...f.source, url: host.url } }]) {
        assert.equal((await claim(sender))?.success, false);
        assert.equal(f.overlay.current.host, undefined);
    }
    confirms = true;
    const originalWindow = f.api.windows.get;
    f.api.windows.get = async () => ({ ...await originalWindow(), tabs: [{ ...f.source, url: 'https://source.test/changed' }] });
    assert.equal((await claim(host)).success, false);
    f.api.windows.get = originalWindow;
    await claim(host);
    assert.equal(f.overlay.current.host, host.documentId);
    f.overlay.sourceChanged(f.source.id, { status: 'loading' }, f.source);
    assert.equal(f.overlay.current.host, host.documentId);
    f.overlay.sourceChanged(f.source.id, { discarded: true }, f.source);
    assert.equal(await open, true); // Departure consumed the invocation; no second surface.
});

test('losing an authenticated document before reveal never reopens on a same-URL replacement', async () => {
    for (const stage of ['missing-target', 'newly-active', 'host-lost']) {
        const f = fixture();
        const send = f.api.tabs.sendMessage;
        f.api.tabs.sendMessage = async (id, message, options) => {
            if (stage === 'missing-target' && message.action === 'mount') {
                assert.deepEqual(options, { documentId: 'original' });
                throw new Error('Receiving end does not exist.');
            }
            return send(id, message, options);
        };
        const opened = f.overlay.open(f.source, 'gesture', Date.now());
        const nonce = await f.probe;
        const host = f.tabOnly('original');
        await f.overlay.receive(bridge(nonce, 'probe'), host);
        if (stage !== 'missing-target') {
            const claimed = await f.overlay.receive({ ...bridge(nonce, 'host'), newlyActive: stage === 'newly-active' }, host);
            if (stage === 'newly-active') assert.equal(claimed.success, false);
            else await f.overlay.receive(bridge(nonce, 'lost'), host);
        }
        assert.equal(await opened, true);
        assert.deepEqual(f.steps, [['lost', 'gesture']]);
        assert.equal(f.overlay.current, null);
    }
});

test('a renderer timeout can fall back only while its authenticated top document still answers', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const intact of [false, true]) {
        const f = fixture();
        const opened = f.overlay.open(f.source, 'gesture', Date.now());
        const nonce = await f.probe;
        const host = f.tabOnly('original');
        await f.overlay.receive(bridge(nonce, 'probe'), host);
        await f.overlay.receive(bridge(nonce, 'host'), host);
        f.overlay.sourceChanged(f.source.id, { status: 'loading' }, f.source);
        const send = f.api.tabs.sendMessage;
        f.api.tabs.sendMessage = (id, message, target) => {
            if (message.action !== 'confirm-document') return send(id, message, target);
            assert.deepEqual(target, { documentId: host.documentId });
            return Promise.resolve(intact);
        };
        t.mock.timers.tick(1501);
        assert.equal(await opened, !intact);
        assert.deepEqual(f.steps, intact ? [] : [['lost', 'gesture']]);
    }
});

test('a mounted picker follows continuous same-document routes only after the bound host confirms the live source', async () => {
    for (const failure of [null, 'document-replaced', 'departed', 'permission-removed', 'navigation-pending']) {
        const f = fixture();
        let live = { ...f.source };
        let focused = true;
        f.api.windows.get = async () => ({ type: 'normal', focused, incognito: false, tabs: [live] });
        const opened = f.overlay.open(f.source, 'gesture', Date.now());
        const nonce = await f.probe;
        const host = f.tabOnly('top-host');
        await f.overlay.receive(bridge(nonce, 'probe'), host);
        await f.overlay.receive(bridge(nonce, 'host'), host);
        await f.overlay.receive(bridge(nonce, 'renderer'), f.renderer);
        await f.overlay.receive(bridge(nonce, 'interactive'), f.renderer);
        assert.equal(await opened, true);
        live = { ...live, url: 'https://source.test/new-path' };
        let challenges = 0;
        const send = f.api.tabs.sendMessage;
        f.api.tabs.sendMessage = async (id, message, target) => {
            if (message.action !== 'confirm-document') return send(id, message, target);
            challenges++;
            assert.deepEqual(target, { documentId: host.documentId });
            assert.equal(message.origin, host.origin);
            live = { ...live, url: 'https://source.test/new-path#again' };
            if (failure === 'departed') focused = false;
            if (failure === 'navigation-pending') live.pendingUrl = 'https://source.test/next';
            return failure !== 'document-replaced';
        };
        f.api.permissions.contains = async () => failure !== 'permission-removed';
        await f.overlay.sourceChanged(live.id, { url: live.url }, live);
        assert.equal(challenges, 1);
        assert.equal(await f.overlay.ownsGesture('gesture'), !failure);
        if (!failure) assert.equal(f.overlay.current.source.url, live.url);
        await f.overlay.close('gesture');
    }
});

test('a URL update before the first host acknowledgement requires the original document to predate the command', async () => {
    for (const scenario of ['same-document', 'new-document', 'restored-document']) {
        const f = fixture();
        const initial = { ...f.source };
        const live = { ...initial, url: initial.url + '#jump' };
        let at = initial;
        f.api.windows.get = async () => ({ type: 'normal', focused: true, incognito: false, tabs: [at] });
        let mount;
        const mounted = new Promise(resolve => { mount = resolve; });
        const invokedAt = Date.now();
        f.api.tabs.sendMessage = async (_id, message, target) => {
            if (message.action === 'mount') mount(message.nonce);
            if (message.action === 'confirm-document') {
                assert.deepEqual(target, { documentId: 'candidate-host' });
                assert.equal(message.before, invokedAt);
                return scenario !== 'restored-document';
            }
            return true;
        };
        const opened = f.overlay.openSearch(initial, undefined, invokedAt);
        const nonce = await mounted;
        at = live;
        await f.overlay.sourceChanged(live.id, { url: live.url }, live);
        const sender = { ...f.tabOnly('candidate-host'), tab: live, url: scenario === 'new-document' ? live.url : initial.url };
        const accepted = await f.overlay.receive(bridge(nonce, 'host'), sender);
        assert.equal(accepted.success === false, scenario !== 'same-document');
        if (scenario === 'same-document') {
            assert.equal(f.overlay.current.source.url, live.url);
            await f.overlay.close(f.overlay.current.token);
        }
        await opened;
    }
});

test('a missing search listener is attached once and mounted only in the recovered top document', async () => {
    const f = fixture();
    const options = [];
    f.api.scripting.executeScript = async injection => {
        assert.deepEqual(injection, { target: { tabId: f.source.id, frameIds: [0] }, files: ['tab-switcher-inline.js'], injectImmediately: true });
        return [{ frameId: 0, documentId: 'recovered' }];
    };
    f.api.tabs.sendMessage = async (_id, message, target) => {
        if (message.action !== 'mount') return true;
        options.push(target);
        if (options.length === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
        assert.equal((await f.overlay.receive(bridge(message.nonce, 'host'), f.tabOnly('replaced'))).success, false);
        return false;
    };
    assert.equal(await f.overlay.openSearch(f.source), false);
    assert.deepEqual(options, [{ frameId: 0 }, { documentId: 'recovered' }]);
});

test('an explicit refusal or lost site permission cannot trigger listener attachment', async () => {
    for (const missing of [false, true]) {
        const f = fixture();
        let permissionChecks = 0, injections = 0;
        f.api.permissions.contains = async () => ++permissionChecks === 1;
        f.api.scripting.executeScript = async () => { injections++; return []; };
        f.api.tabs.sendMessage = async () => {
            if (missing) throw new Error('Receiving end does not exist.');
            return false;
        };
        assert.equal(await f.overlay.openSearch(f.source), false);
        assert.equal(injections, 0);
    }
});

test('the popup default needs both grants and never overrides a saved choice', async () => {
    for (const initial of [undefined, false, true]) {
        for (const grant of ['none', 'scripting', 'hosts', 'both']) {
            let choice = initial;
            const api = {
                storage: { local: {
                    get: async () => ({ [INLINE_SWITCHER]: choice }),
                    set: async update => { choice = update[INLINE_SWITCHER]; },
                } },
                permissions: { contains: async access => {
                    assert.deepEqual(access, INLINE_ACCESS);
                    return grant === 'both';
                } },
            };
            const locks = { request: (_, run) => run() };
            await initializeInlineDefault(api, locks);
            assert.equal(choice, initial === undefined && grant === 'both' ? true : initial);
            await declineInlineDefault(api, locks);
            assert.equal(choice, initial ?? (grant === 'both'));
            await initializeInlineDefault(api, locks);
            assert.equal(choice, initial ?? (grant === 'both'));
        }
    }
});

test('the popup default rechecks a concurrent opt-out or withdrawn grant under the settings lock', async () => {
    for (const interruptedBy of ['setting', 'permission']) {
        let choice, granted = true;
        const api = {
            storage: { local: { get: async () => ({ [INLINE_SWITCHER]: choice }), set: () => assert.fail() } },
            permissions: { contains: async () => granted },
        };
        await initializeInlineDefault(api, { request: (_, run) => {
            if (interruptedBy === 'setting') choice = false;
            else granted = false;
            return run();
        } });
    }
});

test('a Chrome host grant is preserved for each explicitly enabled feature', async () => {
    const choices = { tabSwitcherCaptureOnVisit: true };
    const removals = [];
    const api = {
        storage: { local: { async get() { return { ...choices }; }, async set(change) { Object.assign(choices, change); } } },
        permissions: {
            async request(permission) { assert.deepEqual(permission, INLINE_ACCESS); return true; },
            async contains() { return true; },
            async remove(permission) { removals.push(permission); },
        },
    };
    const locks = { request: (_name, callback) => callback() };
    assert.equal(await setInlineSwitcher(api, true, undefined, locks), true);
    await setPreviewPreferences(api, { tabSwitcherCaptureOnVisit: false }, locks);
    assert.deepEqual(removals, []);
    await setInlineSwitcher(api, false, true, locks);
    assert.deepEqual(removals, [{ permissions: ['scripting'] }, { origins: ['<all_urls>'] }]);
});

function preloadedFrame({ href = 'https://source.test/page', topUrl, denied = false, panelWindowId, parsedAt, visibleAt } = {}) {
    const keys = new Map();
    const messages = [];
    const window = { addEventListener(type, listener) { keys.set(type, listener); } };
    window.top = topUrl ? { get location() {
        if (denied) throw new Error('Opaque frame');
        return new URL(topUrl);
    } } : window;
    let receive;
    const timeOrigin = 100_000;
    let now = timeOrigin;
    let focused = true;
    const chrome = {
        extension: { inIncognitoContext: false },
        windows: { async getCurrent() { return { id: panelWindowId, focused: true }; } },
        runtime: {
            id: 'prismarc', getURL: path => 'chrome-extension://prismarc/' + path,
            getManifest: () => ({ background: { service_worker: 'background.js' } }),
            onMessage: { addListener(listener) { receive = listener; } },
            async sendMessage(message) { messages.push(message.action); },
        },
        storage: { onChanged: { addListener() {} }, local: { async get() { return { tabSwitcherInline: true }; } } },
    };
    const script = readFileSync(new URL('../../public/tab-switcher-inline.js', import.meta.url), 'utf8');
    runInNewContext(script, { window, chrome, location: new URL(href), navigator: { platform: 'MacIntel' },
        document: { visibilityState: 'visible', addEventListener() {}, hasFocus: () => focused }, Date: { now: () => now },
        performance: { timeOrigin, now: () => now - timeOrigin, getEntriesByType(type) {
            if (type === 'navigation') return [{ domInteractive: parsedAt }];
            return visibleAt === undefined ? [] : [{ startTime: visibleAt }];
        } } });
    now += 50;
    const option = (type, extra) => keys.get(type)({
        key: 'Alt', altKey: type === 'keydown', isTrusted: true, timeStamp: now - timeOrigin, ...extra,
    });
    const probe = (id = chrome.runtime.id, pressedAt = now) => {
        let accepted;
        receive({ ...bridge('probe-token', 'probe'), pressedAt }, { id }, response => { accepted = response; });
        return accepted;
    };
    return {
        messages, keys, option, probe,
        panelMessage: (action, windowId, respond) => receive({ ...bridge('another-session', action), sidebarKeys: true,
            pressedAt: now, windowId, tabId: 42 }, { id: chrome.runtime.id, url: chrome.runtime.getURL('background.js') }, respond),
        confirmFallback(pressedAt, url = href) {
            let confirmed;
            receive({ ...bridge('test', 'confirm-fallback'), pressedAt, url }, { id: chrome.runtime.id }, value => { confirmed = value; });
            return confirmed;
        },
        follow: pressedAt => receive({ ...bridge('focus-transfer', 'follow-release'), pressedAt }, { id: chrome.runtime.id }, () => {}),
        now: () => now, advance: ms => { now += ms; },
        blur: () => { focused = false; keys.get('blur')(); },
    };
}

test('an unrelated side panel never answers broadcast probes, arm or close for another window', async () => {
    const panel = preloadedFrame({ href: 'chrome-extension://prismarc/sidebar.html', panelWindowId: 7 });
    await new Promise(resolve => setImmediate(resolve));
    // Even if this document still reports focus and has a fresh Option-down,
    // it must leave the response channel to the panel in window 8.
    panel.option('keydown');
    const responses = [];
    for (const action of ['probe', 'armed', 'close']) {
        assert.equal(panel.panelMessage(action, 8, value => responses.push(value)), undefined);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(responses, []);
    assert.deepEqual(panel.messages, []);
});

test('a native fallback can only continue on the visible original top document', () => {
    const frame = preloadedFrame();
    const pressedAt = frame.now();
    assert.equal(frame.confirmFallback(pressedAt), true);
    assert.equal(frame.confirmFallback(pressedAt, 'https://source.test/elsewhere'), false);
    const child = preloadedFrame({ topUrl: 'https://source.test/page' });
    assert.equal(child.confirmFallback(pressedAt), false);
    frame.advance(5);
    frame.keys.get('pageshow')({ isTrusted: true, persisted: true });
    assert.equal(frame.confirmFallback(pressedAt), false);
});

test('a late attachment cannot claim a cached document newly made visible after invocation', () => {
    const late = preloadedFrame({ parsedAt: 2, visibleAt: 45 });
    assert.equal(late.confirmFallback(late.now() - 10), false);
    assert.equal(late.confirmFallback(late.now()), true);
});

test('a lost probe rechecks the live top document even if Chrome has not announced its reload', async () => {
    const f = fixture();
    let verify;
    let intact = true;
    const pressedAt = Date.now();
    f.api.tabs.sendMessage = async (id, message, options) => {
        if (message.action === 'probe') throw new Error('Receiving end does not exist');
        assert.equal(id, f.source.id);
        assert.equal(message.action, 'confirm-fallback');
        assert.equal(message.url, f.source.url);
        assert.equal(message.pressedAt, pressedAt);
        assert.deepEqual(options, { frameId: 0 });
        return intact;
    };
    assert.equal(await f.overlay.open(f.source, 'cold-command', pressedAt, guard => { verify = guard; }), false);
    assert.equal(await verify(), true);
    intact = false;
    assert.equal(await verify(), false);
});

test('a missing fallback listener is repaired once and can only confirm its exact original document', async () => {
    for (const intact of [true, false]) {
        const f = fixture();
        let verify;
        let injections = 0;
        f.api.tabs.sendMessage = async (_id, message, options) => {
            if (message.action === 'probe' || !options.documentId) throw new Error('Receiving end does not exist');
            assert.equal(message.action, 'confirm-fallback');
            assert.equal(options.documentId, 'repaired-top');
            return intact;
        };
        f.api.scripting.executeScript = async spec => {
            injections++;
            assert.deepEqual(spec.target, { tabId: f.source.id, frameIds: [0] });
            assert.deepEqual(spec.files, ['tab-switcher-inline.js']);
            return [{ frameId: 0, documentId: 'repaired-top' }];
        };
        assert.equal(await f.overlay.open(f.source, 'test', Date.now(), guard => { verify = guard; }), false);
        assert.equal(await verify(), intact);
        assert.equal(await verify(), intact);
        assert.equal(injections, 1);
    }
});

test('a newly active top document rejects a delayed probe instead of opening a fallback', async () => {
    const frame = preloadedFrame();
    frame.keys.get('pageshow')({ isTrusted: true, persisted: true });
    assert.equal(frame.probe(undefined, frame.now() - 1), 'document-replaced');
    assert.deepEqual(frame.messages, []);
    const f = fixture();
    const send = f.api.tabs.sendMessage;
    f.api.tabs.sendMessage = (...args) => args[1].action === 'probe' ? Promise.resolve('document-replaced') : send(...args);
    assert.equal(await f.overlay.open(f.source, 'departed-gesture', Date.now()), true);
    assert.deepEqual(f.steps, [['lost', 'departed-gesture']]);
});

test('origin fallback installs no listeners in top-level, opaque, unrelated or non-web contexts', () => {
    const topUrl = 'https://source.test/page';
    for (const config of [{ href: 'about:blank' }, { href: 'data:text/plain,test', topUrl }, { href: 'blob:null/test', topUrl },
        { href: 'blob:https://other.test/test', topUrl }, { href: 'blob:https://source.test/test' },
        { href: 'about:srcdoc', topUrl, denied: true }, { href: 'about:blank', topUrl: 'chrome://settings/' },
        { href: 'about:srcdoc', topUrl: 'https://chromewebstore.google.com/' }]) {
        assert.equal(preloadedFrame(config).keys.size, 0);
    }
    for (const href of ['about:srcdoc', 'blob:https://source.test/test']) {
        const child = preloadedFrame({ href, topUrl });
        child.option('keydown');
        assert.equal(child.probe(), true);
    }
});

test('release in the newly focused document is observed on either side of the worker handoff', () => {
    for (const late of [false, true]) {
        const frame = preloadedFrame();
        const pressedAt = frame.now();
        frame.advance(15);
        frame.option('keyup', { isTrusted: false });
        if (!late) frame.follow(pressedAt);
        frame.option('keyup');
        if (late) frame.follow(pressedAt);
        assert.deepEqual(frame.messages, ['release-after-focus']);
    }
});

test('the preloaded listener can associate an early Option release with a cold worker callback only once', () => {
    const frame = preloadedFrame();
    frame.option('keydown');
    frame.option('keyup', { isTrusted: false });
    assert.deepEqual(frame.messages, []);
    frame.option('keyup');
    frame.advance(520);
    assert.equal(frame.probe('wrong-extension'), undefined);
    assert.equal(frame.probe(), true);
    assert.deepEqual(frame.messages, ['released-probe']);
    assert.equal(frame.probe(), undefined);
});

test('an Option press processed on a busy page can precede the worker command', () => {
    const frame = preloadedFrame();
    const pressedAt = frame.now();
    frame.advance(180);
    frame.option('keydown', { timeStamp: 45 });
    frame.option('keyup', { timeStamp: 70 });
    assert.equal(frame.probe(undefined, pressedAt), true);
    assert.deepEqual(frame.messages, ['released-probe']);
});

test('replayed Option-down events cannot overwrite a later trusted release before the worker probe', () => {
    const frame = preloadedFrame();
    const pressedAt = frame.now();
    frame.option('keydown', { timeStamp: 49.9 });
    frame.advance(20);
    frame.option('keyup', { timeStamp: 69.3 });
    frame.advance(4);
    for (const timeStamp of [0, 0, 49.9, 69.2, 69.3]) frame.option('keydown', { timeStamp, repeat: false });
    assert.equal(frame.probe(undefined, pressedAt), true);
    assert.deepEqual(frame.messages, ['released-probe']);
});

test('a stale Option-down cannot backdate a held physical press', () => {
    const frame = preloadedFrame();
    const earlierCommand = frame.now();
    frame.advance(12);
    frame.option('keydown');
    frame.option('keydown', { timeStamp: 0, repeat: false });
    assert.equal(frame.probe(undefined, earlierCommand), undefined);
    assert.equal(frame.probe(), true);
    assert.deepEqual(frame.messages, ['probe']);
});

test('an Option release fresh at command time survives a delayed probe', () => {
    const frame = preloadedFrame();
    frame.option('keydown');
    frame.option('keyup');
    frame.advance(100);
    const pressedAt = frame.now();
    frame.advance(1250);
    assert.equal(frame.probe(undefined, pressedAt), true);
    assert.deepEqual(frame.messages, ['released-probe']);
    assert.equal(frame.probe(undefined, pressedAt), undefined);
});

test('a long-stalled command cannot replay an old completed Option press', () => {
    const frame = preloadedFrame();
    frame.option('keydown');
    frame.option('keyup');
    const pressedAt = frame.now();
    frame.advance(3000);
    assert.equal(frame.probe(undefined, pressedAt), undefined);
    assert.deepEqual(frame.messages, []);
});

test('expired, interrupted, blurred, or ambiguous source Options cannot stand in for a new switcher gesture', () => {
    for (const interrupt of [
        frame => frame.advance(1100),
        frame => frame.keys.get('keydown')({ key: 'j', altKey: false, isTrusted: true, timeStamp: 51 }),
        frame => frame.keys.get('pointerdown')({ isTrusted: true }),
        frame => { frame.advance(1); frame.option('keydown'); frame.option('keyup'); },
        frame => frame.blur(),
    ]) {
        const frame = preloadedFrame();
        frame.option('keydown');
        frame.option('keyup');
        interrupt(frame);
        assert.equal(frame.probe(), undefined);
    }
});

test('a fresh held Option after a bare modifier tap can own the current shortcut', () => {
    const frame = preloadedFrame();
    frame.option('keydown');
    frame.option('keyup');
    frame.advance(120);
    frame.option('keydown');
    assert.equal(frame.probe(undefined, frame.now() - 1), undefined);
    assert.equal(frame.probe(), true);
    frame.option('keyup');
    assert.deepEqual(frame.messages, ['probe', 'release']);
});

test('an Option-click preserves a real hold through either side of the worker probe', () => {
    for (const released of [false, true]) {
        const frame = preloadedFrame();
        const click = () => frame.keys.get('pointerdown')({ isTrusted: true, altKey: true });
        click();
        assert.equal(frame.probe(), undefined);
        frame.option('keydown');
        click();
        if (released) frame.option('keyup');
        assert.equal(frame.probe(), true);
        if (!released) frame.option('keyup');
        assert.deepEqual(frame.messages, released ? ['released-probe'] : ['probe', 'release']);
    }
    const frame = preloadedFrame();
    frame.option('keydown');
    frame.keys.get('pointerdown')({ isTrusted: true, altKey: false });
    assert.equal(frame.probe(), undefined);
});

test('Option is tracked across overlapping modifiers and their stale replays', () => {
    for (const modifier of ['metaKey', 'ctrlKey']) {
        const frame = preloadedFrame();
        frame.option('keydown', { [modifier]: true });
        const pressedAt = frame.now();
        frame.advance(10);
        frame.option('keyup');
        frame.keys.get('keydown')({ key: modifier === 'metaKey' ? 'Meta' : 'Control', isTrusted: true, timeStamp: 0 });
        assert.equal(frame.probe(undefined, pressedAt), true);
        assert.deepEqual(frame.messages, ['released-probe']);
    }
});

test('a non-Option Chrome shortcut falls back even after a recent Option event', async () => {
    const f = fixture();
    f.api.commands.getAll = async () => [{ name: 'cycleOpenTabs', shortcut: '⇧⌘Y' }];
    assert.equal(await f.overlay.open(f.source, 'not-option', Date.now()), false);
    assert.deepEqual(f.sends, []);
});

test('ordinary keys after a swallowed Option release cannot switch, and a real Option release triggers once', () => {
    const frame = preloadedFrame();
    frame.option('keydown');
    assert.equal(frame.probe(), true);
    frame.keys.get('keyup')({ key: 'j', altKey: false, isTrusted: true });
    assert.deepEqual(frame.messages, ['probe']);
    frame.option('keyup');
    frame.option('keyup');
    assert.deepEqual(frame.messages, ['probe', 'release']);
});

test('failed overlay consent cannot retain newly unowned scripting or revoke browsing previews', async () => {
    for (const shouldKeepSiteAccess of [true, false]) {
        const choices = { tabSwitcherCaptureOnVisit: shouldKeepSiteAccess };
        const calls = [];
        const api = {
            storage: { local: {
                async get() { return { ...choices }; },
                async set() { throw new Error('Settings unavailable'); },
            } },
            permissions: {
                async request() { return true; },
                async contains() { return true; },
                async remove(permission) { calls.push(permission); },
            },
        };
        await assert.rejects(setInlineSwitcher(api, true, undefined, { request: (_name, act) => act() }), /Settings unavailable/);
        assert.deepEqual(calls, shouldKeepSiteAccess ? [{ permissions: ['scripting'] }] :
            [{ permissions: ['scripting'] }, { origins: ['<all_urls>'] }]);
        assert.equal(choices[INLINE_SWITCHER], undefined);
    }
});

test('the native grant is revalidated before enabling the overlay locally', async () => {
    const calls = [];
    const api = {
        storage: { local: {
            async get() { return { tabSwitcherCaptureOnVisit: true }; },
            async set() { assert.fail('Native permissions were removed'); },
        } },
        permissions: {
            async request() { return true; },
            async contains() { return false; },
            async remove(permission) { calls.push(permission); },
        },
    };
    assert.equal(await setInlineSwitcher(api, true, undefined, { request: (_name, act) => act() }), false);
    assert.deepEqual(calls, [{ permissions: ['scripting'] }]);
});

test('macOS upgrades the existing registration and older Chrome keeps the ordinary registration', async () => {
    for (const existing of [false, true]) {
        for (const supported of [false, true]) {
            const calls = [];
            const listener = { addListener() {} };
            async function record(action, [script]) {
                calls.push([action, Boolean(script.matchOriginAsFallback)]);
                if (!supported && script.matchOriginAsFallback) throw new Error('Unexpected property: matchOriginAsFallback');
            }
            const api = {
                tabs: { async query() { return []; } },
                storage: { onChanged: listener, local: { async get() { return { [INLINE_SWITCHER]: true }; } } },
                permissions: { onAdded: listener, onRemoved: listener, async contains() { return true; } },
                runtime: { async getPlatformInfo() { return { os: 'mac' }; } },
                scripting: {
                    async getRegisteredContentScripts() { return existing ? [{ id: 'tab-switcher-inline' }] : []; },
                    async registerContentScripts(scripts) { return record('register', scripts); },
                    async updateContentScripts(scripts) { return record('update', scripts); },
                },
            };
            registerInlineSwitcher(api, () => {});
            await new Promise(resolve => setImmediate(resolve));
            const action = existing ? 'update' : 'register';
            const expected = [[action, true]];
            if (!existing && !supported) expected.push(['register', false]);
            assert.deepEqual(calls, expected);
        }
    }
});
