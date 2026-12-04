import { enableVisitPreviews, shouldOfferVisitPreviewHint, TAB_PREVIEW_HINT_DISMISSED, TAB_PREVIEW_HINT_PREFS } from './tab-switcher-preview-settings.js';

export async function setupSidebarPreviewHint(currentWindow) {
    if (currentWindow.type !== 'normal' || currentWindow.incognito) return;

    const hint = document.getElementById('tabPreviewHint');
    const toggle = document.getElementById('tabPreviewHintToggle');
    const details = document.getElementById('tabPreviewHintDetails');
    const enable = document.getElementById('tabPreviewHintEnable');
    const dismiss = document.getElementById('tabPreviewHintDismiss');
    const message = document.getElementById('tabPreviewHintMessage');
    let busy = false;
    let declinedHere = false;
    let dismissedHere = false;
    let revision = 0;

    function setExpanded(expanded) {
        toggle.setAttribute('aria-expanded', String(expanded));
        details.hidden = !expanded;
    }

    function setVisible(visible) {
        const moveFocus = !visible && hint.contains(document.activeElement);
        hint.hidden = !visible;
        if (!visible) {
            setExpanded(false);
            declinedHere = false;
            toggle.hidden = false;
            enable.hidden = false;
            message.textContent = '';
        }
        if (moveFocus) document.getElementById('quickSwitcherBtn').focus({ preventScroll: true });
    }

    async function refresh() {
        const request = ++revision;
        const settings = await chrome.storage.local.get(TAB_PREVIEW_HINT_PREFS);
        if (request !== revision) return;
        setVisible(!dismissedHere && shouldOfferVisitPreviewHint(settings, declinedHere));
    }

    function setBusy(value) {
        busy = value;
        for (const control of [toggle, enable, dismiss]) control.setAttribute('aria-disabled', String(value));
    }

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && TAB_PREVIEW_HINT_PREFS.some(key => changes[key])) refresh().catch(() => {});
    });
    toggle.addEventListener('click', () => {
        if (!busy && !hint.hidden) setExpanded(details.hidden);
    });
    hint.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || busy || details.hidden) return;
        event.preventDefault();
        setExpanded(false);
        toggle.focus({ preventScroll: true });
    });
    dismiss.addEventListener('click', async () => {
        if (busy || hint.hidden) return;
        setBusy(true);
        try {
            await chrome.storage.local.set({ [TAB_PREVIEW_HINT_DISMISSED]: true });
            dismissedHere = true;
            setVisible(false);
        } catch {
            message.textContent = 'Could not save dismissal. Try again.';
        } finally {
            setBusy(false);
        }
    });
    enable.addEventListener('click', async event => {
        if (!event.isTrusted || busy || declinedHere || hint.hidden || details.hidden) return;
        setBusy(true);
        message.textContent = '';
        try {
            const result = await enableVisitPreviews(chrome, undefined);
            if (result === 'denied') {
                declinedHere = true;
                if (document.activeElement === enable) dismiss.focus({ preventScroll: true });
                enable.hidden = true;
                toggle.hidden = true;
                setExpanded(false);
                message.textContent = 'Chrome didn’t grant access. Shortcut previews are still on.';
                await chrome.storage.local.set({ [TAB_PREVIEW_HINT_DISMISSED]: true }).catch(() => {});
            }
            await refresh();
        } catch {
            message.textContent = 'Could not enable previews as you browse. Try again in Settings.';
        } finally {
            setBusy(false);
        }
    });
    await refresh();
}
