import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { registerInlineSwitcher } from '../../tab-switcher-inline-registration.js';
import { TabSwitcherOverlay } from '../../tab-switcher-overlay.js';
import { INLINE_ACCESS, INLINE_SWITCHER, setInlineSwitcher } from '../../tab-switcher-inline-settings.js';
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
    await f.overlay.receive(bridge(nonce, 'released-probe'), f.tabOnly('source-key-frame'));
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
    const open = f.overlay.openSearch(f.source);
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
    await f.overlay.receive(bridge(nonce, 'dismiss'), picker);
    assert.equal(await f.overlay.receive(bridge(nonce, 'activate'), picker), undefined);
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
    assert.equal(await open, false);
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

function preloadedFrame({ href = 'https://source.test/page', topUrl, denied = false } = {}) {
    const keys = new Map();
    const messages = [];
    const window = { addEventListener(type, listener) { keys.set(type, listener); } };
    window.top = topUrl ? { get location() {
        if (denied) throw new Error('Opaque frame');
        return new URL(topUrl);
    } } : window;
    let receive;
    const timeOrigin = 100_000;
    let now = timeOrigin + 50;
    let focused = true;
    const chrome = {
        extension: { inIncognitoContext: false },
        runtime: {
            id: 'prismarc',
            onMessage: { addListener(listener) { receive = listener; } },
            async sendMessage(message) { messages.push(message.action); },
        },
        storage: { onChanged: { addListener() {} } },
    };
    const script = readFileSync(new URL('../../public/tab-switcher-inline.js', import.meta.url), 'utf8');
    runInNewContext(script, { window, chrome, location: new URL(href), navigator: { platform: 'MacIntel' },
        document: { addEventListener() {}, hasFocus: () => focused }, Date: { now: () => now },
        performance: { timeOrigin, now: () => now - timeOrigin } });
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
        follow: pressedAt => receive({ ...bridge('focus-transfer', 'follow-release'), pressedAt }, { id: chrome.runtime.id }, () => {}),
        now: () => now, advance: ms => { now += ms; },
        blur: () => { focused = false; keys.get('blur')(); },
    };
}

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
        frame => frame.keys.get('keydown')({ key: 'j', altKey: false, isTrusted: true }),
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
