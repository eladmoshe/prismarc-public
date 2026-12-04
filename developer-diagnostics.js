import events from './developer-diagnostics-events.json' with { type: 'json' };

// One worker serializes short batches so opening a picker never waits for disk I/O.
const pending = [];
let sending = false;
let timer;
let developmentInstall;
let retryAfter = 0;

async function flush() {
    timer = undefined;
    sending = true;
    try {
        developmentInstall ??= chrome.management.getSelf().then(info => info.installType === 'development');
        if (!await developmentInstall) {
            pending.length = 0;
            return;
        }
        while (pending.length) {
            const records = pending.splice(0, 32);
            const reply = await chrome.runtime.sendNativeMessage('org.prismarc.developer_diagnostics', { records });
            if (!reply?.ok) throw new Error('Diagnostics writer unavailable');
        }
    } catch {
        // A missing or outdated helper must never interrupt the user's command.
        developmentInstall = undefined;
        pending.length = 0;
        retryAfter = Date.now() + 60_000;
    } finally {
        sending = false;
    }
}

export function startDeveloperTrace(feature, sourceTab) {
    if (typeof __PRISMARC_DEVELOPER_DIAGNOSTICS__ === 'undefined' || !__PRISMARC_DEVELOPER_DIAGNOSTICS__ ||
        sourceTab?.incognito !== false || !Object.hasOwn(events, feature) || Date.now() < retryAfter) return;
    const trace = crypto.randomUUID();
    return event => {
        if (!events[feature].includes(event) || pending.length >= 256 || Date.now() < retryAfter) return;
        pending.push({ feature, trace, event, at: Date.now() });
        if (!sending && timer === undefined) timer = setTimeout(flush, 80);
    };
}
