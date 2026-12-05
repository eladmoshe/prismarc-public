// Resolve Option/Alt shortcuts against the currently displayed order.
// Repeats still identify a shortcut so the UI can consume them without reopening a row.
export function numberShortcutIndex(event, resultCount) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.getModifierState?.('AltGraph') ||
        !/^Digit[1-9]$/.test(event.code)) return null;
    // Option can produce a symbol; use the physical top-row key instead of event.key.
    // The first row keeps Enter; 1–9 address the following nine rows.
    const index = Number(event.code.at(-1));
    return index < resultCount ? index : null;
}
