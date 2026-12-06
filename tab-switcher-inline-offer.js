import { declineInlineDefault, initializeInlineDefault, INLINE_SWITCHER, setInlineSwitcher } from './tab-switcher-inline-settings.js';

export function setupInlineOffer() {
    if (chrome.extension.inIncognitoContext) return;
    const offer = document.getElementById('inlineOffer');
    const allow = document.getElementById('allowInline');
    const decline = document.getElementById('declineInline');
    const error = document.getElementById('inlineOfferError');
    let revision = 0;

    async function refresh() {
        const read = ++revision;
        const settings = await chrome.storage.local.get(INLINE_SWITCHER);
        if (read === revision) offer.hidden = settings[INLINE_SWITCHER] !== undefined;
    }
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[INLINE_SWITCHER]) refresh().catch(() => {});
    });
    async function choose(event) {
        if (!event.isTrusted || offer.hidden || allow.disabled) return;
        allow.disabled = decline.disabled = true;
        error.hidden = true;
        try {
            // Request directly from the trusted click, before any async reads.
            if (event.currentTarget === decline || !await setInlineSwitcher(chrome, true, undefined)) {
                await declineInlineDefault(chrome);
            }
            await refresh();
        } catch {
            error.textContent = 'Could not save your choice. Try again in Settings.';
            error.hidden = false;
        } finally {
            allow.disabled = decline.disabled = false;
        }
    }
    allow.addEventListener('click', choose);
    decline.addEventListener('click', choose);
    initializeInlineDefault(chrome).then(refresh).catch(() => {});
}
