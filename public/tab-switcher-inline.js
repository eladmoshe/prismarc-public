// The webpage and extension sidebar share the same trusted Option gesture rules.
(() => {
    if (chrome.extension.inIncognitoContext) return;
    const sidebar = location.protocol === 'chrome-extension:' && window === window.top &&
        location.href === chrome.runtime.getURL('sidebar.html');
    if (!sidebar && !/^https?:$/.test(location.protocol)) {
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
    // A late attachment can still identify an already-parsed document. At
    // document_start the script's own arrival marks the active document.
    const parsedAt = performance.getEntriesByType?.('navigation')[0]?.domInteractive;
    // A late attachment can also land on a restored, previously hidden
    // document. Chrome's visibility timing predates this isolated listener.
    const visibleAt = parsedAt && performance.getEntriesByType('visibility-state').at(-1)?.startTime;
    let activeSince = parsedAt ? performance.timeOrigin + Math.max(parsedAt, visibleAt || 0) : Date.now();
    let enabled = !sidebar;
    let panelWindow;
    if (sidebar) {
        chrome.windows.getCurrent().then(owner => { panelWindow = owner.id; });
        chrome.storage.local.get('tabSwitcherInline').then(settings => { enabled = settings.tabSwitcherInline === true; });
    }
    globalThis.prismArcInlineActivate = () => { enabled = true; };

    function send(action, nonce, extra) {
        const panel = sidebar && watch?.proof ? { sidebarProof: watch.proof } : {};
        return chrome.runtime.sendMessage({ type, action, nonce, ...panel, ...extra }).catch(() => null);
    }

    function focusedElement() {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        return active;
    }

    function inFront(host) {
        const view = window.visualViewport;
        const x = view.offsetLeft + view.width / 2;
        const y = view.offsetTop + view.height / 2;
        return document.elementFromPoint(x, y) === host;
    }

    function presentFrame(picker) {
        const { host, dialog, frame } = picker;
        frame.style.visibility = 'visible';
        frame.style.pointerEvents = 'auto';
        // A page's modal or fullscreen subtree can make a sibling popover inert.
        // Promote the same extension frame without navigating or replacing it.
        if (inFront(host)) return true;
        if (!dialog.matches(':modal')) {
            host.removeAttribute('popover');
            dialog.close();
            dialog.showModal();
            if (inFront(host)) return true;
        }
        frame.style.visibility = 'hidden';
        return false;
    }

    function hide(nonce, restoreFocus = true) {
        if (mounting === nonce) mounting = null;
        let previousFocus = watch?.nonce === nonce ? watch.focus : null;
        if (watch?.nonce === nonce) {
            watch.lifetime?.disconnect();
            watch = null;
        }
        if (releaseFollow === nonce) releaseFollow = null;
        if (sheet?.nonce === nonce) {
            const { host, frame, dialog, observer, port, heartbeat, listeners } = sheet;
            if (restoreFocus && focusedElement() === host) {
                previousFocus = sheet.focus || previousFocus;
                if (sheet.search) frame.blur();
            }
            sheet = null;
            listeners.abort();
            observer.disconnect();
            clearInterval(heartbeat);
            if (restoreFocus && dialog.open) dialog.close();
            host.remove();
            port.disconnect();
        }
        if (restoreFocus && previousFocus?.isConnected && previousFocus !== document.body) {
            return new Promise(resolve => requestAnimationFrame(() => {
                if (document.hasFocus() && document.activeElement === document.body) {
                    previousFocus.focus({ preventScroll: true });
                }
                resolve();
            }));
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
        frame.style.cssText = 'all:initial;color-scheme:only light;position:absolute;display:block;border:0;visibility:hidden;pointer-events:auto;';
        const view = window.visualViewport;
        const fitViewport = () => {
            frame.style.left = view.offsetLeft + 'px';
            frame.style.top = view.offsetTop + 'px';
            frame.style.width = view.width + 'px';
            frame.style.height = view.height + 'px';
        };
        const listeners = new AbortController();
        view.addEventListener('scroll', fitViewport, { signal: listeners.signal });
        view.addEventListener('resize', fitViewport, { signal: listeners.signal });
        fitViewport();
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
        sheet = { nonce, host, frame, search, dialog, observer, port, listeners, fullscreen: document.fullscreenElement,
            heartbeat: setInterval(keepPresent, 20_000) };
        // If a new page modal takes focus above a visible picker, cancel while
        // the page owns the keyboard. Never commit a hidden selection behind it.
        document.addEventListener('focusin', () => {
            if (sheet?.nonce === nonce && sheet.visible && !inFront(host)) {
                sheet.visible = false;
                send('focus-lost', nonce);
            }
        }, { capture: true, signal: listeners.signal });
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
            if (event.timeStamp <= lastOptionUpStamp || event.repeat) return;
            if (gesture && !gesture.ended && event.timeStamp <= gesture.startStamp) return;
            const started = inputTime(event);
            const ambiguous = Boolean(gesture && !gesture.used && gesture.ended && started - gesture.ended <= releaseFreshMs);
            gesture = { started, startStamp: event.timeStamp, ended: 0, used: false, ambiguous };
        } else if (gesture?.ended && event.timeStamp > lastOptionUpStamp) {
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
        // A click can interrupt a finished tap while the worker is waking,
        // but a click with Option still held belongs to the same physical hold.
        if (event.isTrusted && !watch && (gesture?.ended || !event.altKey)) gesture = null;
    }, true);
    function clearDocumentState(restoreFocus) {
        if (sheet) hide(sheet.nonce, restoreFocus);
        if (watch) hide(watch.nonce, restoreFocus);
        gesture = watch = mounting = releaseFollow = null;
        lastOptionUp = lastOptionUpStamp = -Infinity;
    }
    function deactivate() {
        enabled = false;
        clearDocumentState(true);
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
    window.addEventListener('pagehide', event => {
        if (!event.isTrusted) return;
        activeSince = Infinity;
        if (sheet) send('lost', sheet.nonce);
        if (watch && (sidebar || window.top !== window)) send('key-lost', watch.nonce);
        // A cached document can freeze before the worker's close reply arrives.
        clearDocumentState(false);
        delete globalThis.prismArcSearchFocus;
    });
    window.addEventListener('pageshow', event => { if (event.isTrusted && event.persisted) activeSince = Date.now(); });
    document.addEventListener('prerenderingchange', () => { activeSince = Date.now(); });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.tabSwitcherInline) return;
        if (changes.tabSwitcherInline.newValue !== true) deactivate();
        else if (sidebar) enabled = true;
    });

    chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (sender.id !== chrome.runtime.id || message?.type !== type) return;
        if (sidebar && (!message.sidebarKeys || sender.tab ||
            sender.url !== chrome.runtime.getURL(chrome.runtime.getManifest().background.service_worker))) return;
        if (sidebar && (message.action === 'probe' ? panelWindow !== message.windowId : watch?.nonce !== message.nonce)) return;
        if (message.action === 'off') {
            deactivate();
            return;
        }
        if (typeof message.nonce !== 'string') return;
        const { action, nonce, pressedAt, page } = message;
        if (action === 'close') {
            const restoring = hide(nonce, message.restoreFocus !== false);
            if (restoring) {
                restoring.then(() => respond(true));
                return true;
            }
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
        } else if (enabled && action === 'probe' && !sidebar && window.top === window && activeSince > pressedAt) {
            // A cold worker can first probe after a same-URL reload commits.
            // The replacement saw no physical press and must not open a popup.
            respond('document-replaced');
        } else if (enabled && action === 'probe' && gesture && !gesture.used && !(gesture.ambiguous && gesture.ended) &&
            document.hasFocus() && !document.hidden && !['IFRAME', 'FRAME'].includes(document.activeElement?.tagName) &&
            gesture.started <= pressedAt && (!gesture.ended ||
                (pressedAt - gesture.ended <= releaseFreshMs && Date.now() - gesture.ended <= maxReleasedAgeMs))) {
            const claim = proof => {
                gesture.used = true;
                watch = { nonce, proof, focus: focusedElement() };
                if (proof) history.replaceState(history.state, '', '#' + proof);
                send(gesture.ended ? 'released-probe' : 'probe', nonce).then(reply => {
                    if (proof && location.hash === '#' + proof) history.replaceState(history.state, '', location.pathname);
                    if (watch?.nonce !== nonce) return;
                    if (!reply?.success) {
                        if (sidebar) hide(nonce);
                        return;
                    }
                    if (!sidebar && window === window.top) return;
                    if (sidebar && gesture?.ended) send('release', nonce);
                    const name = sidebar ? 'recent-tabs-sidebar:' + proof : 'recent-tabs-inline-keys';
                    watch.lifetime = chrome.runtime.connect({ name });
                    watch.lifetime.postMessage(nonce);
                });
                respond(true);
            };
            if (sidebar) {
                const pressed = gesture;
                chrome.windows.getCurrent({ populate: true }).then(owner => {
                    if (enabled && pressed === gesture && !pressed.used && document.hasFocus() && !document.hidden &&
                        owner.focused && !owner.incognito && owner.id === message.windowId &&
                        owner.tabs?.some(tab => tab.active && tab.id === message.tabId)) claim(crypto.randomUUID());
                    else respond(false);
                }).catch(() => respond(false));
                return true;
            }
            claim();
        } else if (action === 'previewHint' && watch?.nonce === nonce) {
            watch.previewHint = message.visible === true;
            respond(true);
        } else if (action === 'armed' && watch?.nonce === nonce) {
            watch.open = !sidebar || (document.hasFocus() && !document.hidden);
            respond(watch.open);
        } else if (action === 'focus' && sheet?.nonce === nonce && sheet.search && sheet.host.isConnected) {
            sheet.focus = focusedElement();
            // Check the interactive surface while the renderer is transparent.
            sheet.frame.style.opacity = '0';
            const visible = presentFrame(sheet);
            sheet.frame.style.pointerEvents = 'none';
            if (visible) sheet.frame.focus({ preventScroll: true });
            respond(visible);
        } else if (action === 'show' && sheet?.nonce === nonce && sheet.host.isConnected &&
            (document.hasFocus() || (message.fromSidebar && !document.hidden)) && (!sheet.search || focusedElement() === sheet.host)) {
            sheet.focus ??= focusedElement();
            const visible = presentFrame(sheet);
            if (visible) {
                if (watch?.nonce === nonce) watch.open = true;
                if (!sheet.search && (message.fromSidebar || sheet.dialog.matches(':modal'))) sheet.frame.focus({ preventScroll: true });
                sheet.frame.style.opacity = '';
                sheet.visible = true;
            }
            respond(visible);
        } else if (action === 'confirm-fallback') {
            respond(Boolean(enabled && window.top === window && document.visibilityState === 'visible' &&
                location.href === message.url && activeSince < pressedAt));
        } else if (action === 'confirm-route' || action === 'confirm-document') {
            const owns = mounting === nonce || sheet?.nonce === nonce || watch?.nonce === nonce;
            respond(Boolean(enabled && owns && window.top === window && document.visibilityState === 'visible' &&
                (message.before === undefined || activeSince < message.before) &&
                (action === 'confirm-route' ? location.href === message.url : location.origin === message.origin)));
        } else if (action === 'mount' && !sidebar && enabled && window.top === window) {
            mounting = nonce;
            const childFocused = page === 'quick-switcher.html' && ['IFRAME', 'FRAME'].includes(focusedElement()?.tagName);
            send('host', nonce, { childFocused, newlyActive: activeSince > pressedAt }).then(response => {
                if (response?.success && mounting === nonce) mount(nonce, page);
            }).finally(() => { if (mounting === nonce) mounting = null; });
            respond(true);
        }
    });
})();
