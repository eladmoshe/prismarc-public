// Both pickers temporarily use the same toolbar action. Keep each configuration
// installed until Chrome opens that document and restores the sidebar action.
let opening = Promise.resolve();

export function openPickerToolbar(chromeApi, tabId, windowId, url, verifySource) {
    if (!chromeApi.action?.openPopup) return Promise.resolve(false);
    const result = opening.then(async () => {
        try {
            await chromeApi.action.setPopup({ tabId, popup: url });
            if (verifySource && !await verifySource()) return false;
            await chromeApi.action.openPopup({ windowId });
            return true;
        } catch {
            // Chrome 118–126 restricts openPopup to policy-installed extensions.
            return false;
        } finally {
            await chromeApi.action.setPopup({ tabId, popup: '' }).catch(() => {});
        }
    });
    opening = result.catch(() => {});
    return result;
}

export async function hasLiveToolbar(chromeApi, source, url, documentId) {
    // Chrome can report the normal window as unfocused while its toolbar has
    // macOS keyboard focus. Bind the live document to the last focused window.
    if (!source.focused) {
        const last = await chromeApi.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
        if (last?.id !== source.id) return false;
    }
    const contexts = await chromeApi.runtime.getContexts({ contextTypes: ['POPUP'], documentUrls: [url] });
    return contexts.some(ctx => ctx.contextType === 'POPUP' && ctx.frameId === 0 && ctx.documentId &&
        ctx.documentUrl === url && (!documentId || documentId === ctx.documentId) &&
        (ctx.windowId === -1 || ctx.windowId === source.id));
}
