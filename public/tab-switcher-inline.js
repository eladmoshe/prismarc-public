// Runs only in Chrome's isolated world on opted-in, permitted web documents.
(() => {
    if (chrome.extension.inIncognitoContext) return;
    if (!/^https?:$/.test(location.protocol)) {
        // Origin fallback can also select opaque documents. Only a same-origin
        // blank, srcdoc or blob child of an eligible website may watch a shortcut there.
        const inherited = /^about:(?:blank|srcdoc)(?:[?#]|$)/.test(location.href);
        if (window === window.top || (!inherited && location.protocol !== 'blob:')) return;
        try {
            const top = window.top.location;
            if (location.protocol === 'blob:' && location.origin !== top.origin) return;
            if (!/^https?:$/.test(top.protocol) || ['https://chrome.google.com', 'https://chromewebstore.google.com'].includes(top.origin)) return;
        } catch {
            return;
        }
    }
    if (globalThis.prismArcInlineActivate) {
        globalThis.prismArcInlineActivate();
        return;
    }
    const type = 'recent-tabs-inline';
    const recentKeys = /^mac/i.test(navigator.userAgentData?.platform || navigator.platform);
    // onCommand can wake a cold worker after a release actually reached the page.
    const releaseFreshMs = 1000;
    // Allow additional worker setup time, but never revive a long-finished gesture.
    const maxReleasedAgeMs = 2500;
    const isOption = event => event.key === 'Alt' || event.code === 'AltLeft' || event.code === 'AltRight';
    // Use the input time in the same epoch and millisecond precision as onCommand.
    // A busy page can dispatch its queued Option-down after the worker gets the shortcut.
    function inputTime(event) {
        return Date.now() - Math.max(0, Math.round(performance.now() - event.timeStamp));
    }
    let gesture;
    let watch;
    let releaseFollow;
    let lastOptionUp = -Infinity;
    let lastOptionUpStamp = -Infinity;
    let sheet;
    let mounting;
    let enabled = true;
    globalThis.prismArcInlineActivate = () => { enabled = true; };

    function send(action, nonce) {
        return chrome.runtime.sendMessage({ type, action, nonce }).catch(() => null);
    }

    function focusedElement() {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        return active;
    }

    function presentFrame(picker) {
        const { host, dialog, frame } = picker;
        frame.style.visibility = 'visible';
        frame.style.pointerEvents = 'auto';
        const inFront = () => document.elementFromPoint(innerWidth / 2, innerHeight / 2) === host;
        // A page's modal or fullscreen subtree can make a sibling popover inert.
        // Promote the same extension frame without navigating or replacing it.
        if (inFront()) return true;
        if (!dialog.matches(':modal')) {
            host.removeAttribute('popover');
            dialog.close();
            dialog.showModal();
            if (inFront()) return true;
        }
        frame.style.visibility = 'hidden';
        return false;
    }

    function hide(nonce) {
        if (mounting === nonce) mounting = null;
        let previousFocus = watch?.nonce === nonce ? watch.focus : null;
        if (watch?.nonce === nonce) {
            watch.lifetime?.disconnect();
            watch = null;
        }
        if (releaseFollow === nonce) releaseFollow = null;
        if (sheet?.nonce === nonce) {
            const { host, frame, dialog, observer, port, heartbeat } = sheet;
            if (focusedElement() === host) {
                previousFocus = sheet.focus || previousFocus;
                if (sheet.search) frame.blur();
            }
            sheet = null;
            observer.disconnect();
            clearInterval(heartbeat);
            if (dialog.open) dialog.close();
            host.remove();
            port.disconnect();
        }
        if (previousFocus?.isConnected && previousFocus !== document.body) {
            requestAnimationFrame(() => {
                if (document.hasFocus() && document.activeElement === document.body) {
                    previousFocus.focus({ preventScroll: true });
                }
            });
        }
    }

    function mount(nonce, page) {
        if (!enabled || !document.documentElement || window.top !== window) return;
        if (sheet) hide(sheet.nonce);
        const host = document.createElement('div');
        const shadow = host.attachShadow({ mode: 'closed' });
        const frame = document.createElement('iframe');
        const search = page === 'quick-switcher.html';
        frame.title = search ? 'Quick Switcher' : 'Recent Tabs';
        frame.src = chrome.runtime.getURL(search ? page : 'tab-switcher.html');
        const dialog = document.createElement('dialog');
        const layerStyle = 'all:initial!important;display:block!important;position:fixed!important;inset:0!important;margin:0!important;pointer-events:none!important;';
        host.popover = 'manual';
        host.style.cssText = layerStyle;
        dialog.style.cssText = layerStyle;
        // Both picker documents use this same canvas scheme so Chromium can composite them transparently.
        frame.style.cssText = 'all:initial;color-scheme:only light;display:block;width:100%;height:100%;border:0;visibility:hidden;pointer-events:auto;';
        frame.addEventListener('load', () => {
            if (sheet?.nonce !== nonce) return;
            const dynamicOrigin = frame.src.slice(0, frame.src.lastIndexOf('/'));
            const stableOrigin = `chrome-extension://${chrome.runtime.id}`;
            // The only cross-document payload is an ephemeral capability.
            // Post exclusively to the owned frame at an extension origin.
            frame.contentWindow?.postMessage({ type, nonce }, dynamicOrigin);
            if (dynamicOrigin !== stableOrigin) frame.contentWindow?.postMessage({ type, nonce }, stableOrigin);
        });
        const styles = new CSSStyleSheet();
        styles.replaceSync('dialog::backdrop { background: transparent; pointer-events: none; }');
        shadow.adoptedStyleSheets = [styles];
        // An initially nonmodal shell preserves the page's keyboard focus while
        // loading. show() would run the dialog focusing steps here.
        dialog.open = true;
        dialog.append(frame);
        shadow.append(dialog);
        dialog.addEventListener('cancel', event => { event.preventDefault(); send('lost', nonce); });
        const observer = new MutationObserver(() => { if (!host.isConnected) send('lost', nonce); });
        const port = chrome.runtime.connect({ name: 'recent-tabs-inline-lifetime' });
        const keepPresent = () => {
            try { port.postMessage(nonce); } catch { hide(nonce); }
        };
        sheet = { nonce, host, frame, search, dialog, observer, port, fullscreen: document.fullscreenElement,
            heartbeat: setInterval(keepPresent, 20_000) };
        port.onDisconnect.addListener(() => hide(nonce));
        keepPresent();
        document.documentElement.append(host);
        host.showPopover();
        observer.observe(document.documentElement, { childList: true });
    }

    if (recentKeys) window.addEventListener('keydown', event => {
        if (enabled && event.isTrusted && watch?.open && !event.ctrlKey && !event.metaKey) {
            const keys = { Escape: 'cancel', Enter: 'commit', ArrowRight: 'next', ArrowDown: 'next',
                ArrowLeft: 'previous', ArrowUp: 'previous' };
            let action = keys[event.key];
            if (event.altKey && event.shiftKey && event.key === 'Tab') action = 'previous';
            if (watch.previewHint && event.altKey && !event.repeat && event.code === 'KeyP') action = 'previewSettings';
            if (watch.previewHint && event.altKey && !event.repeat && event.code === 'KeyX') action = 'dismissPreviewHint';
            if (action) {
                event.preventDefault();
                event.stopImmediatePropagation();
                send(action, watch.nonce);
            }
        }
        if (!enabled || !event.isTrusted || watch) return;
        if (isOption(event)) {
            // Chrome can replay the original Option-down after delivering its
            // release, even with repeat=false. Compare raw document timestamps.
            if (event.timeStamp <= lastOptionUpStamp || event.repeat || event.ctrlKey || event.metaKey) return;
            if (gesture && !gesture.ended && event.timeStamp <= gesture.startStamp) return;
            const started = inputTime(event);
            const ambiguous = Boolean(gesture && !gesture.used && gesture.ended && started - gesture.ended <= releaseFreshMs);
            gesture = { started, startStamp: event.timeStamp, ended: 0, used: false, ambiguous };
        } else if (gesture?.ended) {
            gesture = null;
        }
    }, true);
    if (recentKeys) window.addEventListener('keyup', event => {
        if (!enabled || !event.isTrusted || !isOption(event) || event.altKey) return;
        if (event.timeStamp < lastOptionUpStamp || event.timeStamp < gesture?.startStamp) return;
        lastOptionUpStamp = event.timeStamp;
        lastOptionUp = inputTime(event);
        if (gesture && !gesture.ended) {
            gesture.ended = lastOptionUp;
            if (watch) send('release', watch.nonce);
        }
        if (releaseFollow && document.hasFocus() && !document.hidden) {
            send('release-after-focus', releaseFollow);
            releaseFollow = null;
        }
    }, true);
    if (recentKeys) window.addEventListener('pointerdown', event => {
        if (event.isTrusted && !watch) gesture = null;
    }, true);
    function deactivate() {
        enabled = false;
        if (sheet) hide(sheet.nonce);
        if (watch) hide(watch.nonce);
        gesture = watch = mounting = releaseFollow = null;
        lastOptionUp = lastOptionUpStamp = -Infinity;
    }
    window.addEventListener('blur', () => {
        if (watch || releaseFollow) send('key-blurred', watch?.nonce || releaseFollow);
        if (!watch) gesture = null;
        if (sheet) setTimeout(() => {
            if (sheet && !document.hasFocus()) send('lost', sheet.nonce);
        }, 0);
    });
    document.addEventListener('fullscreenchange', () => {
        // Entry can be queued before mount and delivered after the picker opens.
        if (sheet && document.fullscreenElement !== sheet.fullscreen) send('lost', sheet.nonce);
    });
    window.addEventListener('pagehide', () => {
        if (sheet) send('lost', sheet.nonce);
        if (watch && window.top !== window) send('key-lost', watch.nonce);
        gesture = null;
    });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.tabSwitcherInline) return;
        if (changes.tabSwitcherInline.newValue !== true) deactivate();
    });

    chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (sender.id !== chrome.runtime.id || message?.type !== type) return;
        if (message.action === 'off') {
            deactivate();
            return;
        }
        if (typeof message.nonce !== 'string') return;
        const { action, nonce, pressedAt, page } = message;
        if (action === 'close') {
            hide(nonce);
            respond(true);
        } else if (action === 'forget-release') {
            if (releaseFollow === nonce) releaseFollow = null;
        } else if (enabled && recentKeys && action === 'follow-release' && !watch) {
            // The page moved focus after Option-down. The new keyboard document
            // can see Option-up even if the worker's message arrives just after it.
            releaseFollow = nonce;
            if (lastOptionUp >= pressedAt && document.hasFocus() && !document.hidden) {
                send('release-after-focus', nonce);
                releaseFollow = null;
            }
        } else if (enabled && action === 'probe' && gesture && !gesture.used && !(gesture.ambiguous && gesture.ended) &&
            document.hasFocus() && !document.hidden && !['IFRAME', 'FRAME'].includes(document.activeElement?.tagName) &&
            gesture.started <= pressedAt && (!gesture.ended ||
                (pressedAt - gesture.ended <= releaseFreshMs && Date.now() - gesture.ended <= maxReleasedAgeMs))) {
            gesture.used = true;
            watch = { nonce, focus: focusedElement() };
            send(gesture.ended ? 'released-probe' : 'probe', nonce).then(reply => {
                if (window === window.top || watch?.nonce !== nonce || !reply?.success) return;
                watch.lifetime = chrome.runtime.connect({ name: 'recent-tabs-inline-keys' });
                watch.lifetime.postMessage(nonce);
            });
            respond(true);
        } else if (action === 'previewHint' && watch?.nonce === nonce) {
            watch.previewHint = message.visible === true;
            respond(true);
        } else if (action === 'armed' && watch?.nonce === nonce) {
            watch.open = true;
            respond(true);
        } else if (action === 'focus' && sheet?.nonce === nonce && sheet.search && sheet.host.isConnected) {
            sheet.focus = focusedElement();
            // Check the interactive surface while the renderer is transparent.
            sheet.frame.style.opacity = '0';
            const visible = presentFrame(sheet);
            sheet.frame.style.pointerEvents = 'none';
            if (visible) sheet.frame.focus({ preventScroll: true });
            respond(visible);
        } else if (action === 'show' && sheet?.nonce === nonce && sheet.host.isConnected &&
            document.hasFocus() && (!sheet.search || focusedElement() === sheet.host)) {
            sheet.focus ??= focusedElement();
            const visible = presentFrame(sheet);
            if (visible) {
                if (watch?.nonce === nonce) watch.open = true;
                if (!sheet.search && sheet.dialog.matches(':modal')) sheet.frame.focus({ preventScroll: true });
                sheet.frame.style.opacity = '';
            }
            respond(visible);
        } else if (action === 'confirm-route') {
            const owns = mounting === nonce || sheet?.nonce === nonce;
            respond(Boolean(enabled && owns && window.top === window && document.visibilityState === 'visible' &&
                location.href === message.url));
        } else if (action === 'mount' && enabled && window.top === window) {
            mounting = nonce;
            send('host', nonce).then(response => {
                if (response?.success && mounting === nonce) mount(nonce, page);
            }).finally(() => { if (mounting === nonce) mounting = null; });
            respond(true);
        }
    });
})();
