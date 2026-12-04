import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';

async function fixture(t, installType, sendNativeMessage) {
    t.after(() => {
        delete globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__;
        delete globalThis.chrome;
    });
    globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__ = true;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    globalThis.chrome = {
        management: { getSelf: t.mock.fn(async () => ({ installType })) },
        runtime: { sendNativeMessage: sendNativeMessage ?? (async (host, batch) => {
            calls.push({ host, ...batch });
            return { ok: true };
        }) },
    };
    const { startDeveloperTrace } = await import('../../developer-diagnostics.js?test=' + encodeURIComponent(t.name));
    return { startDeveloperTrace, calls, flush: async () => { t.mock.timers.runAll(); await setImmediate(); } };
}

test('developer traces send only approved labels for each invocation in timestamped batches', async t => {
    const { startDeveloperTrace, calls, flush } = await fixture(t, 'development');
    const source = { incognito: false, url: 'https://example.test/', title: 'Example page' };
    const trace = startDeveloperTrace('recent-tabs', source);
    const second = startDeveloperTrace('recent-tabs', source);
    trace('invoked');
    trace(source.title);
    trace('popup-opened');
    second('invoked');
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, 'org.prismarc.developer_diagnostics');
    const records = calls[0].records;
    assert.deepEqual(records.map(r => r.event), ['invoked', 'popup-opened', 'invoked']);
    for (const record of records) {
        assert.deepEqual(Object.keys(record).sort(), ['at', 'event', 'feature', 'trace']);
        assert.ok(Number.isInteger(record.at));
        assert.equal(record.feature, 'recent-tabs');
    }
    assert.equal(records[0].trace, records[1].trace);
    assert.notEqual(records[1].trace, records[2].trace);
});

test('Incognito, unknown contexts and disabled builds never touch Chrome diagnostics APIs', async t => {
    const { startDeveloperTrace, calls, flush } = await fixture(t, 'development');
    for (const source of [undefined, {}, { incognito: true }]) {
        assert.equal(startDeveloperTrace('recent-tabs', source), undefined);
    }
    globalThis.__PRISMARC_DEVELOPER_DIAGNOSTICS__ = false;
    assert.equal(startDeveloperTrace('recent-tabs', { incognito: false }), undefined);
    await flush();
    assert.deepEqual(calls, []);
    assert.equal(chrome.management.getSelf.mock.callCount(), 0);
});

test('a packaged installation cannot write even when built with developer support', async t => {
    const { startDeveloperTrace, calls, flush } = await fixture(t, 'normal');
    startDeveloperTrace('quick-switcher', { incognito: false })('invoked');
    await flush();
    assert.equal(chrome.management.getSelf.mock.callCount(), 1);
    assert.deepEqual(calls, []);
});

test('an unavailable local writer pauses delivery without failing the command', async t => {
    const unavailable = t.mock.fn(async () => { throw new Error('missing'); });
    const { startDeveloperTrace, flush } = await fixture(t, 'development', unavailable);
    startDeveloperTrace('recent-tabs', { incognito: false })('invoked');
    await flush();
    assert.equal(unavailable.mock.callCount(), 1);
    assert.equal(startDeveloperTrace('recent-tabs', { incognito: false }), undefined);
});
