export const INLINE_SWITCHER = 'tabSwitcherInline';
export const SWITCHER_HOST_ACCESS = { origins: ['<all_urls>'] };
export const INLINE_ACCESS = { ...SWITCHER_HOST_ACCESS, permissions: ['scripting'] };
export const SWITCHER_SETTINGS_LOCK = 'tabSwitcherPreviewSettings';

// A missing choice predates the default (or is a fresh install). Never infer
// consent from scripting alone, a single site, or a temporary activeTab grant.
export async function initializeInlineDefault(chromeApi, locks = navigator.locks) {
    const storage = chromeApi.storage.local;
    if ((await storage.get(INLINE_SWITCHER))[INLINE_SWITCHER] !== undefined ||
        !await chromeApi.permissions.contains(INLINE_ACCESS)) return;
    await locks.request(SWITCHER_SETTINGS_LOCK, async () => {
        if ((await storage.get(INLINE_SWITCHER))[INLINE_SWITCHER] === undefined &&
            await chromeApi.permissions.contains(INLINE_ACCESS)) {
            await storage.set({ [INLINE_SWITCHER]: true });
        }
    });
}

// Dismissing the offer must not revoke grants used by capture or overwrite a
// decision made in another window while Chrome's approval dialog was open.
export function declineInlineDefault(chromeApi, locks = navigator.locks) {
    return locks.request(SWITCHER_SETTINGS_LOCK, async () => {
        const storage = chromeApi.storage.local;
        if ((await storage.get(INLINE_SWITCHER))[INLINE_SWITCHER] === undefined) {
            await storage.set({ [INLINE_SWITCHER]: false });
        }
    });
}

export async function setInlineSwitcher(chromeApi, enabled, previousChoice, locks = navigator.locks) {
    if (enabled && !await chromeApi.permissions.request(INLINE_ACCESS).catch(() => false)) return false;
    return locks.request(SWITCHER_SETTINGS_LOCK, async () => {
        const storage = chromeApi.storage.local;
        const current = (await storage.get(INLINE_SWITCHER))[INLINE_SWITCHER];
        if (!enabled) {
            await storage.set({ [INLINE_SWITCHER]: false });
            await releaseInlineAccess(chromeApi);
            return true;
        }
        try {
            if ((current !== true && current !== previousChoice) || !await chromeApi.permissions.contains(INLINE_ACCESS)) {
                if (current !== true) await releaseInlineAccess(chromeApi);
                return false;
            }
            if (current !== true) await storage.set({ [INLINE_SWITCHER]: true });
            return true;
        } catch (error) {
            if (current !== true) await releaseInlineAccess(chromeApi).catch(() => {});
            throw error;
        }
    });
}

async function releaseInlineAccess(chromeApi) {
    await chromeApi.permissions.remove({ permissions: INLINE_ACCESS.permissions });
    await releaseSwitcherHostAccess(chromeApi);
}

export async function releaseSwitcherHostAccess(chromeApi) {
    const settings = await chromeApi.storage.local.get([INLINE_SWITCHER, 'tabSwitcherCaptureOnVisit']);
    if (settings[INLINE_SWITCHER] !== true && settings.tabSwitcherCaptureOnVisit !== true) {
        await chromeApi.permissions.remove(SWITCHER_HOST_ACCESS);
    }
}
