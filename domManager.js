import { isTrustedExtensionMessage } from './message-security.js';
import { DEFAULT_SPACE_COLOR, LIGHT_SPACE_COLOR, SPACE_COLOR_NAMES, paletteName, solidUsesLightInk } from './space-colors.js';
import { spaceRequest } from './space-client.js';
import { setSidebarFavicon, wrapSidebarFavicon } from './sidebar-favicon.js';
/**
 * DOMManager - Sidebar DOM manipulation and UI component management
 * 
 * Purpose: Handles dynamic DOM creation, updates, and event handling for sidebar interface
 * Key Functions: Space/tab DOM rendering, context menus, input dialogs, drag-and-drop visual feedback
 * Architecture: Collection of utility functions for DOM manipulation and UI state management
 * 
 * Critical Notes:
 * - Separates DOM manipulation logic from business logic in sidebar.js
 * - Handles complex UI interactions like drag-and-drop visual feedback
 * - Manages context menus and modal dialogs for user interactions
 * - Provides reusable UI components for consistent user experience
 */

import { Utils } from './utils.js';
import { RESTORE_ICON } from './icons.js';
import { Logger } from './logger.js';

// DOM Elements
const spacesList = document.getElementById('spacesList');
const spaceSwitcher = document.getElementById('spaceSwitcher');
const addSpaceBtn = document.getElementById('addSpaceBtn');
const spaceTemplate = document.getElementById('spaceTemplate');
let openSpaceOptions;
let spaceOptionsId = 0;

export function setupDOMElements(createNewSpace) {
    const dismissOptionsOutside = event => {
        if (openSpaceOptions && !openSpaceOptions.container.contains(event.target)) closeSpaceOptions();
    };
    document.addEventListener('pointerdown', dismissOptionsOutside, true);
    document.addEventListener('focusin', dismissOptionsOutside, true);
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !openSpaceOptions) return;
        if (!openSpaceOptions.trigger.isConnected) {
            closeSpaceOptions();
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        closeSpaceOptions(openSpaceOptions.container.contains(document.activeElement));
    }, true);
    window.addEventListener('resize', placeSpaceOptions);
    window.addEventListener('blur', () => closeSpaceOptions());
    document.addEventListener('scroll', event => {
        if (event.target !== openSpaceOptions?.panel) placeSpaceOptions();
    }, true);
    // Mouse-wheel scroll support for the space chip strip.
    //
    // Why this handler exists: the strip has `overflow-x: auto`, so trackpad
    // horizontal swipes already scroll it natively (with momentum). But a
    // standard vertical mouse wheel has no horizontal axis, so users with a
    // mouse couldn't scroll the chips at all. This handler translates vertical
    // wheel ticks into horizontal scrollLeft to fix that.
    //
    // Native horizontal scrolling retains trackpad momentum. Stop bubbling in
    // both directions so chip scrolling never turns into a Space switch.
    spaceSwitcher.addEventListener('wheel', (event) => {
        if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
            event.stopPropagation();
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        spaceSwitcher.scrollLeft += event.deltaY;
    }, { passive: false });

    // Add event listeners for buttons
    addSpaceBtn.addEventListener('click', () => {
        const inputContainer = document.getElementById('addSpaceInputContainer');
        const spaceNameInput = document.getElementById('newSpaceName');
        const isInputVisible = inputContainer.classList.contains('visible');

        // Toggle visibility classes
        inputContainer.classList.toggle('visible');
        addSpaceBtn.classList.toggle('active');

        // Toggle space switcher visibility
        if (isInputVisible) {
            spaceSwitcher.style.opacity = '1';
            spaceSwitcher.style.visibility = 'visible';
        } else {
            spaceNameInput.value = '';
            document.getElementById('createSpaceBtn').disabled = true;
            select.value = DEFAULT_SPACE_COLOR;
            select.dispatchEvent(new Event('change'));
            spaceSwitcher.style.opacity = '0';
            spaceSwitcher.style.visibility = 'hidden';
        }
    });

    document.getElementById('createSpaceBtn').addEventListener('click', createNewSpace);

    const select = document.getElementById('spaceColor');
    setupSpaceColorPicker(select, document.getElementById('createSpaceColorSwatch'));

    // Add input validation for new space name
    document.getElementById('newSpaceName').addEventListener('input', (e) => {
        const createSpaceBtn = document.getElementById('createSpaceBtn');
        createSpaceBtn.disabled = !e.target.value.trim();
    });
}

export function setupSpaceColorPicker(select, palette) {
    const swatches = Array.from(select.options, option => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'color-swatch';
        button.dataset.color = option.value;
        button.title = option.text;
        button.setAttribute('aria-label', option.text);
        if (option.value === DEFAULT_SPACE_COLOR) {
            button.classList.add('preset-swatch');
            button.title = 'Use the current appearance color';
            const chip = document.createElement('span');
            chip.className = 'prismarc-color-chip';
            chip.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.textContent = option.text;
            button.append(chip, label);
        } else {
            button.style.backgroundImage = `var(--space-${option.value}-gradient)`;
            button.style.backgroundColor = `var(--space-${option.value}-base)`;
            button.style.color = `var(--space-${option.value}-ink, var(--swatch-ink))`;
        }
        button.addEventListener('click', () => {
            if (select.value === option.value) return;
            select.value = option.value;
            select.dispatchEvent(new Event('change'));
        });
        return button;
    });
    const updateSelection = () => {
        for (const swatch of swatches) {
            const selected = swatch.dataset.color === select.value;
            swatch.classList.toggle('selected', selected);
            swatch.setAttribute('aria-pressed', String(selected));
        }
    };
    palette.append(...swatches);
    select.addEventListener('change', updateSelection);
    updateSelection();
}

function closeSpaceOptions(restoreFocus = false) {
    if (!openSpaceOptions) return;
    const options = openSpaceOptions;
    const { trigger, panel } = options;
    openSpaceOptions = null;
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus || document.activeElement === trigger) options.suppressAutoOpen = true;
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
}

function placeSpaceOptions() {
    if (!openSpaceOptions) return;
    const { trigger, panel } = openSpaceOptions;
    const { top, right, bottom, width } = trigger.getBoundingClientRect();
    const viewport = document.documentElement;
    if (!width || bottom <= 0 || top >= viewport.clientHeight) {
        closeSpaceOptions();
        return;
    }
    const edge = 6;
    const gap = 4;
    const below = viewport.clientHeight - bottom - gap - edge;
    const above = top - gap - edge;
    const opensAbove = panel.scrollHeight + 2 > below && above > below;
    panel.style.maxHeight = `${Math.max(0, opensAbove ? above : below)}px`;
    const panelWidth = panel.offsetWidth;
    panel.style.left = `${Math.max(edge, Math.min(right - panelWidth, viewport.clientWidth - panelWidth - edge))}px`;
    panel.style.top = `${opensAbove ? top - gap - panel.offsetHeight : bottom + gap}px`;
}

export function setupSpaceOptions(container) {
    const trigger = container.querySelector('.space-options');
    const panel = container.querySelector('.space-options-dropdown');
    const options = { container, trigger, panel, explicit: false };
    panel.id = `space-options-panel-${++spaceOptionsId}`;
    trigger.setAttribute('aria-controls', panel.id);
    let leaveTimer;

    function open(explicit) {
        if (openSpaceOptions !== options) {
            closeSpaceOptions();
            openSpaceOptions = options;
            options.explicit = false;
            panel.hidden = false;
            trigger.setAttribute('aria-expanded', 'true');
            placeSpaceOptions();
        }
        options.explicit ||= explicit;
    }

    trigger.addEventListener('click', () => {
        if (openSpaceOptions === options && options.explicit) closeSpaceOptions(true);
        else open(true);
    });
    trigger.addEventListener('focus', () => {
        if (!options.suppressAutoOpen) open(false);
    });
    trigger.addEventListener('blur', ({ relatedTarget }) => {
        // Native confirmation can blur the sidebar and later focus the same button.
        if (relatedTarget && relatedTarget !== document.body) options.suppressAutoOpen = false;
    });
    container.addEventListener('pointerenter', event => {
        clearTimeout(leaveTimer);
        if (event.pointerType === 'mouse' && !event.buttons) open(false);
    });
    container.addEventListener('pointerleave', event => {
        if (event.pointerType !== 'mouse') return;
        // The small gap under the trigger should stay traversable by pointer.
        leaveTimer = setTimeout(() => {
            if (openSpaceOptions === options && !options.explicit && !container.contains(document.activeElement)) {
                closeSpaceOptions();
            }
        }, 140);
    });
    container.addEventListener('focusout', event => {
        if (openSpaceOptions === options && !container.contains(event.relatedTarget)) closeSpaceOptions();
    });
    panel.addEventListener('wheel', event => event.stopPropagation());

    return () => { if (openSpaceOptions === options) closeSpaceOptions(true); };
}

const solidInkThemes = new Map();

export function setSpaceColorOverrides(overrides) {
    solidInkThemes.clear();
    const style = document.documentElement.style;
    for (const name of SPACE_COLOR_NAMES) {
        const value = overrides?.[name];
        const prefix = `--space-${name}-`;
        if (/^#[0-9a-f]{6}$/i.test(value)) {
            const lightInk = solidUsesLightInk(value);
            style.setProperty(prefix + 'base', value);
            style.setProperty(prefix + 'gradient', 'none');
            style.setProperty(prefix + 'ink', lightInk ? '#fff' : '#161921');
            solidInkThemes.set(name, lightInk ? DEFAULT_SPACE_COLOR : LIGHT_SPACE_COLOR);
        } else {
            for (const property of ['base', 'gradient', 'ink']) style.removeProperty(prefix + property);
        }
    }
}

export function spaceInkTheme(color) {
    return solidInkThemes.get(color) ??
        (document.documentElement.dataset.appearance === 'light' ? LIGHT_SPACE_COLOR : DEFAULT_SPACE_COLOR);
}

export function applySpaceColor(color = DEFAULT_SPACE_COLOR, { refresh = false } = {}) {
    const sidebar = document.getElementById('sidebar-container');
    color = paletteName(color);
    if (sidebar.dataset.spaceColor === color && !refresh) return;
    sidebar.classList.add('updating-space-color');
    sidebar.dataset.spaceColor = color;
    sidebar.dataset.spaceTheme = spaceInkTheme(color);
    sidebar.style.setProperty('--space-gradient', `var(--space-${color}-gradient)`);
    sidebar.style.setProperty('--space-base-color', `var(--space-${color}-base)`);
    sidebar.style.setProperty('--space-base-color-dark', 'color-mix(in srgb, var(--space-base-color) 80%, black)');
    // Commit the new palette together, then restore transitions for hover and selection.
    void sidebar.offsetWidth;
    sidebar.classList.remove('updating-space-color');
}

export function showSpaceNameInput() {
    const addSpaceBtn = document.getElementById('addSpaceBtn');
    const addSpaceInputContainer = document.getElementById('addSpaceInputContainer');

    addSpaceBtn.classList.toggle('active');
    addSpaceInputContainer.classList.toggle('visible');
    const errorPopup = document.createElement('div');
    errorPopup.className = 'error-popup';
    errorPopup.textContent = 'A space with this name already exists';
    const inputContainer = document.getElementById('addSpaceInputContainer');
    inputContainer.appendChild(errorPopup);

    // Remove the error message after 3 seconds
    setTimeout(() => {
        errorPopup.remove();
    }, 3000);
    return;
}

export function activateTabInDOM(tabId) {
    // Remove active class from all tabs and pinned favicons
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.pinned-favicon').forEach(f => f.classList.remove('active'));

    // If there's a tab element with this ID, mark it active
    const targetTab = document.querySelector(`[data-tab-id="${tabId}"]`);
    if (targetTab) {
        targetTab.classList.add('active');
    }
}

export function activateSpaceInDOM(spaceId, spaces, updateSpaceSwitcher) {
    if (openSpaceOptions && (!openSpaceOptions.trigger.isConnected ||
        openSpaceOptions.trigger.closest('.space')?.dataset.spaceId !== String(spaceId))) {
        closeSpaceOptions();
    }
    // Show/hide space containers
    document.querySelectorAll('.space').forEach(s => {
        const isActive = s.dataset.spaceId === String(spaceId);
        s.classList.toggle('active', isActive);
        s.style.display = isActive ? 'flex' : 'none';
    });

    const space = spaces.find(s => s.id === spaceId);
    if (space) applySpaceColor(space.color);

    // Update space switcher
    updateSpaceSwitcher();
}

function enableTabMenuKeyboard(menu, session) {
    for (const item of menu.querySelectorAll('.context-menu-item')) {
        item.setAttribute('role', 'menuitem');
        item.tabIndex = -1;
    }
    menu.addEventListener('keydown', event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === 'Tab') {
            session.close(true);
            return;
        }
        const item = event.target.closest('[role="menuitem"]');
        const list = item?.parentElement || menu;
        const options = [...list.querySelectorAll(':scope > [role="menuitem"]')];
        const index = options.indexOf(item);
        const submenu = item?.querySelector(':scope > .submenu');
        const firstChild = submenu?.querySelector('[role="menuitem"]');
        const enterSubmenu = () => {
            item.setAttribute('aria-expanded', 'true');
            firstChild.focus();
        };
        switch (event.key) {
            case 'ArrowDown': options[(index + 1) % options.length]?.focus(); break;
            case 'ArrowUp': (options[index - 1] || options.at(-1))?.focus(); break;
            case 'Home': options[0]?.focus(); break;
            case 'End': options.at(-1)?.focus(); break;
            case 'ArrowLeft':
                if (list === menu) return;
                list.parentElement.setAttribute('aria-expanded', 'false');
                list.parentElement.focus();
                break;
            case 'ArrowRight':
                if (!firstChild) return;
                enterSubmenu();
                break;
            case 'Enter':
            case ' ':
                if (!item) return;
                if (!event.repeat) {
                    if (firstChild) enterSubmenu();
                    else item.click();
                }
                break;
            default: return;
        }
        event.preventDefault();
    });
}

export function showTabContextMenu(session, x, y, tab, isPinned, isBookmarkOnly, tabElement, closeTab, spaces, moveTabToSpace, setActiveSpace, allBookmarkSpaceFolders, createSpaceFromInactive, onReplaceBookmarkUrlWithCurrent = null, moveFavoriteToSpace = null, bulkActions = null, createFolder = null, addToFavorites = null, unpinTabs = null) {
    const contextMenu = document.createElement('div');
    contextMenu.id = 'tab-context-menu';
    contextMenu.className = 'context-menu'; // Reuse general context menu styling
    contextMenu.style.position = 'fixed';
    contextMenu.style.left = `${x}px`;
    contextMenu.style.top = `${y}px`;
    contextMenu.setAttribute('role', 'menu');
    contextMenu.setAttribute('aria-label', bulkActions ? `${bulkActions.tabIds.length} selected tabs` : 'Tab actions');
    contextMenu.tabIndex = -1;

    const selectedCount = bulkActions?.tabIds?.length || 1;
    const plural = selectedCount > 1;
    const finishBulkAction = () => bulkActions?.clearSelection?.();

    // --- Menu Items ---

    // Only show these options for actual tabs that are part of a space
    if (!isBookmarkOnly) {
        if (addToFavorites) {
            const addToFavoritesOption = document.createElement('button');
            addToFavoritesOption.type = 'button';
            addToFavoritesOption.className = 'context-menu-item';
            addToFavoritesOption.textContent = plural ? `Add ${selectedCount} Tabs to Favorites` : 'Add to Favorites';
            addToFavoritesOption.setAttribute('role', 'menuitem');
            addToFavoritesOption.addEventListener('click', async () => {
                session.close();
                try {
                    await addToFavorites(bulkActions?.tabIds || [tab.id]);
                    finishBulkAction();
                } catch (error) {
                    alert(error.message);
                }
            });
            contextMenu.appendChild(addToFavoritesOption);
        }

        const pinInSpaceOption = document.createElement('div');
        pinInSpaceOption.className = 'context-menu-item';
        const pinAction = isPinned ? 'Unpin' : 'Pin';
        const affected = plural ? (isPinned ? bulkActions.pinnedCount : selectedCount - bulkActions.pinnedCount) : 1;
        pinInSpaceOption.textContent = plural
            ? `${pinAction} ${affected} ${affected === 1 ? 'Tab' : 'Tabs'}`
            : `${pinAction} Tab`;
        pinInSpaceOption.setAttribute('role', 'menuitem');
        pinInSpaceOption.addEventListener('click', async () => {
            session.close();
            if (isPinned && unpinTabs) await unpinTabs();
            else if (bulkActions) await bulkActions.pin(bulkActions.tabIds);
            else chrome.runtime.sendMessage({ command: 'toggleSpacePin', tabId: tab.id });
            finishBulkAction();
        });
        contextMenu.appendChild(pinInSpaceOption);

        if (!bulkActions && isPinned && !tab.incognito && tabElement.dataset.bookmarkId &&
            typeof onReplaceBookmarkUrlWithCurrent === 'function') {
            const replaceBookmarkUrlOption = document.createElement('button');
            replaceBookmarkUrlOption.type = 'button';
            replaceBookmarkUrlOption.className = 'context-menu-item';
            replaceBookmarkUrlOption.textContent = 'Update to Current URL';
            replaceBookmarkUrlOption.addEventListener('click', async () => {
                session.close();
                try {
                    await onReplaceBookmarkUrlWithCurrent(tab, tabElement);
                    showUrlToast('Saved URL updated');
                } catch (e) {
                    Logger.warn('[ContextMenu] Could not update the saved URL:', e);
                    alert('Could not update the saved URL. Check that the tab is still open and try again.');
                }
            });
            contextMenu.appendChild(replaceBookmarkUrlOption);
        }

    }

    if (createFolder) {
        const newFolderOption = document.createElement('div');
        newFolderOption.className = 'context-menu-item';
        newFolderOption.setAttribute('role', 'menuitem');
        newFolderOption.textContent = plural ? `New Folder with ${selectedCount} Items` : 'Add to New Folder';
        newFolderOption.addEventListener('click', async () => {
            session.close();
            try {
                await createFolder();
            } catch (error) {
                alert(error.message);
            }
        });
        contextMenu.appendChild(newFolderOption);
    }

    if (!isBookmarkOnly || createFolder) {
        const separator = document.createElement('div');
        separator.className = 'context-menu-separator';
        contextMenu.appendChild(separator);
    }

    // Favorites must carry their saved bookmark so moving them does not silently unpin them.
    if (!isBookmarkOnly || typeof moveFavoriteToSpace === 'function') {
        const moveToSpaceItem = document.createElement('div');
        moveToSpaceItem.className = 'context-menu-item with-submenu';
        moveToSpaceItem.textContent = plural ? `Move ${selectedCount} Tabs to Space` : 'Move to Space';
        moveToSpaceItem.setAttribute('role', 'menuitem');

        const submenu = document.createElement('div');
        submenu.className = 'context-menu submenu';

        // Add active spaces
        const currentSpace = isBookmarkOnly
            ? spaces.find(s => s.id === tabElement.closest('.space')?.dataset.spaceId)
            : spaces.find(s => s.temporaryTabs.includes(tab.id) || s.spaceBookmarks.includes(tab.id));
        const otherActiveSpaces = spaces.filter(s => s.id !== currentSpace?.id);
        otherActiveSpaces.forEach(space => {
            const submenuItem = document.createElement('div');
            submenuItem.className = 'context-menu-item';
            submenuItem.textContent = space.name;
            submenuItem.addEventListener('click', async (e) => {
                e.stopPropagation();
                session.close();

                if (bulkActions) {
                    await bulkActions.moveToSpace(bulkActions.tabIds, space.id);
                } else {
                    if (isPinned && typeof moveFavoriteToSpace === 'function') {
                        try {
                            await moveFavoriteToSpace(tab, tabElement, space.id);
                        } catch (error) {
                            Logger.warn('[ContextMenu] Failed to move favorite to space:', error);
                            return;
                        }
                    } else {
                        await moveTabToSpace(tab.id, space.id, false);
                    }
                    // Set the space as active, but prevent it from auto-activating a different tab
                    await setActiveSpace(space.id, false);
                    // Explicitly activate the tab that was just moved
                    if (!isBookmarkOnly) await Utils.focusTab(tab.id);
                }
            });
            submenu.appendChild(submenuItem);
        });

        // Add inactive spaces
        const activeSpaceNames = new Set(spaces.map(s => s.name));
        // Creating an inactive space needs a live tab, which unloaded favorites do not have.
        const inactiveSpaceFolders = isBookmarkOnly ? [] : allBookmarkSpaceFolders.filter(f => !f.url && !activeSpaceNames.has(f.title));

        if (otherActiveSpaces.length > 0 && inactiveSpaceFolders.length > 0) {
            const separator = document.createElement('div');
            separator.className = 'context-menu-separator';
            submenu.appendChild(separator);
        }

        inactiveSpaceFolders.forEach(folder => {
            const submenuItem = document.createElement('div');
            submenuItem.className = 'context-menu-item';
            submenuItem.textContent = folder.title;
            submenuItem.addEventListener('click', async (e) => {
                e.stopPropagation();
                session.close();
                if (bulkActions) await bulkActions.createInactiveSpace(folder.title, bulkActions.tabIds);
                else await createSpaceFromInactive(folder.title, tab);
            });
            submenu.appendChild(submenuItem);
        });

        // Only add the "Move to" menu if there's somewhere to move to
        if (submenu.hasChildNodes()) {
            moveToSpaceItem.appendChild(submenu);
            contextMenu.appendChild(moveToSpaceItem);

            // Adjust submenu position when it becomes visible
            const placeSubmenu = () => {
                // Wait for next frame to ensure submenu is rendered
                requestAnimationFrame(() => {
                    submenu.removeAttribute('style');
                    const submenuRect = submenu.getBoundingClientRect();
                    if (!submenuRect.width) return;
                    const parentRect = moveToSpaceItem.getBoundingClientRect();
                    const viewportWidth = window.innerWidth;
                    const viewportHeight = window.innerHeight;
                    const gutter = 5;
                    const fitsRight = parentRect.right + submenuRect.width <= viewportWidth - gutter;
                    const fitsLeft = parentRect.left - submenuRect.width >= gutter;

                    if (fitsRight || fitsLeft) {
                        const top = Math.max(gutter, Math.min(parentRect.top - gutter, viewportHeight - submenuRect.height - gutter));
                        submenu.style.left = fitsRight ? '100%' : `${-submenuRect.width}px`;
                        submenu.style.top = `${top - parentRect.top}px`;
                        return;
                    }

                    // Keep the mouse path continuous by attaching the menu directly above or below its trigger.
                    const above = parentRect.top - gutter;
                    const below = viewportHeight - parentRect.bottom - gutter;
                    const openBelow = below >= submenuRect.height || below >= above;
                    const width = Math.min(viewportWidth - 2 * gutter, Math.max(parentRect.width, submenuRect.width));
                    const left = Math.max(gutter, Math.min(parentRect.left, viewportWidth - width - gutter));
                    submenu.style.width = `${width}px`;
                    submenu.style.left = `${left - parentRect.left}px`;
                    submenu.style.top = openBelow ? '100%' : 'auto';
                    submenu.style.bottom = openBelow ? 'auto' : '100%';
                    submenu.style.maxHeight = `${openBelow ? below : above}px`;
                });
            };
            moveToSpaceItem.setAttribute('aria-haspopup', 'menu');
            moveToSpaceItem.setAttribute('aria-expanded', 'false');
            moveToSpaceItem.addEventListener('focusout', event => {
                if (!moveToSpaceItem.contains(event.relatedTarget) && !moveToSpaceItem.matches(':hover')) {
                    moveToSpaceItem.setAttribute('aria-expanded', 'false');
                }
            });
            submenu.setAttribute('role', 'menu');
            submenu.setAttribute('aria-label', 'Move to Space');
            moveToSpaceItem.addEventListener('mouseenter', () => {
                moveToSpaceItem.setAttribute('aria-expanded', 'true');
                placeSubmenu();
            });
            moveToSpaceItem.addEventListener('mouseleave', () => {
                if (!submenu.contains(document.activeElement)) moveToSpaceItem.setAttribute('aria-expanded', 'false');
            });
            submenu.addEventListener('focusin', placeSubmenu);
        }
    }

    // Archive rows persist in the regular profile.
    if (!isBookmarkOnly && !tab.incognito) {
        const archiveOption = document.createElement('div');
        archiveOption.className = 'context-menu-item';
        archiveOption.textContent = plural ? `Archive ${selectedCount} Tabs` : 'Archive Tab';
        archiveOption.setAttribute('role', 'menuitem');
        archiveOption.addEventListener('click', async () => {
            session.close();
            if (bulkActions) await bulkActions.archive(bulkActions.tabIds);
            else await Utils.archiveSelectedTabs([tab.id], tab.windowId, tabElement.closest('.space')?.dataset.spaceId);
            finishBulkAction();
        });
        contextMenu.appendChild(archiveOption);
    }

    // Close Tab / Remove Bookmark
    const closeOption = document.createElement('div');
    closeOption.className = 'context-menu-item';
    closeOption.textContent = isBookmarkOnly
        ? 'Remove Bookmark'
        : plural ? `Close ${selectedCount} Tabs` : 'Close Tab';
    closeOption.setAttribute('role', 'menuitem');
    closeOption.addEventListener('click', async () => {
        session.close();
        if (bulkActions) await bulkActions.close(bulkActions.tabIds);
        else await closeTab(tabElement, tab, isPinned, isBookmarkOnly);
        finishBulkAction();
    });
    contextMenu.appendChild(closeOption);

    enableTabMenuKeyboard(contextMenu, session);
    if (session.open(contextMenu)) {
        Utils.adjustMenuPosition(contextMenu, x, y);
        contextMenu.focus({ preventScroll: true });
    }
}

export async function showArchivedTabsPopup(popup) {
    const allArchived = await Utils.getArchivedTabs();
    if (!popup.isConnected || !popup.classList.contains('visible')) return;
    const list = popup.querySelector('.archived-tabs-list');
    const message = popup.querySelector('.no-archived-tabs-message');
    const oldRows = Array.from(list.children);
    const focusIndex = oldRows.findIndex(row => row.contains(document.activeElement));
    const focusKey = oldRows[focusIndex]?.dataset.archiveKey;
    let nextFocus;
    list.replaceChildren();

    // Manual archives remain restorable even when automatic cleanup is off.
    message.style.display = 'block';
    if (allArchived.length === 0) {
        message.textContent = 'No archived tabs.';
        list.style.display = 'none';
    } else {
        message.textContent = '';
        list.style.display = 'block';
        allArchived.forEach(archivedTab => {
            const item = document.createElement('div');
            item.className = 'tab archived-item';
            item.dataset.archiveKey = JSON.stringify([archivedTab.spaceId, archivedTab.url]);
            item.title = `${archivedTab.name}\n${archivedTab.url}\nArchived: ${new Date(archivedTab.archivedAt).toLocaleString()}`;

            const favicon = document.createElement('img');
            setSidebarFavicon(favicon, archivedTab.url);
            favicon.className = 'tab-favicon';
            favicon.alt = '';

            const details = document.createElement('div');
            details.className = 'tab-details';
            const titleSpan = document.createElement('span');
            titleSpan.className = 'tab-title-display';
            titleSpan.textContent = archivedTab.name;
            details.appendChild(titleSpan);

            const restoreButton = document.createElement('button');
            if (item.dataset.archiveKey === focusKey) nextFocus = restoreButton;
            restoreButton.type = 'button';
            restoreButton.innerHTML = RESTORE_ICON;
            restoreButton.className = 'tab-restore';
            restoreButton.title = 'Restore tab';
            restoreButton.setAttribute('aria-label', `Restore tab: ${archivedTab.name || archivedTab.url}`);
            item.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (restoreButton.disabled) return;
                restoreButton.disabled = true;
                try {
                    await Utils.restoreArchivedTab(archivedTab);
                } catch {
                    restoreButton.disabled = false;
                    message.textContent = 'Could not restore this tab.';
                }
            });

            item.appendChild(wrapSidebarFavicon(favicon));
            item.appendChild(details);
            item.appendChild(restoreButton);
            list.appendChild(item);
        });
    }
    if (focusIndex >= 0) {
        // Refreshes can arrive from another window or the archive alarm.
        // Keep keyboard position on the same row, or its nearest survivor.
        nextFocus ??= list.children[Math.min(focusIndex, list.children.length - 1)]?.querySelector('.tab-restore');
        (nextFocus ?? popup.closest('.space')?.querySelector('#archive-button'))?.focus({ preventScroll: true });
    }
}

export function showUrlToast(message = 'Copied current URL') {
    const toast = document.getElementById('urlCopyToast');
    if (!toast) return;

    // Clear any existing timeout
    if (toast.hideTimeout) {
        clearTimeout(toast.hideTimeout);
    }

    toast.textContent = message;
    toast.classList.add('show');

    // Hide the toast after 2 seconds
    toast.hideTimeout = setTimeout(() => {
        toast.classList.remove('show');
        toast.hideTimeout = null;
    }, 2000);
}

export function showUndoToast(message, onUndo, duration = 5000) {
    document.getElementById('undoToast')?.remove();
    const toast = document.createElement('div');
    toast.id = 'undoToast';
    toast.className = 'undo-toast';
    toast.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = message;
    const undoButton = document.createElement('button');
    undoButton.className = 'undo-toast-button';
    undoButton.type = 'button';
    undoButton.textContent = 'Undo';
    const hide = () => {
        clearTimeout(toast.hideTimeout);
        toast.remove();
    };
    undoButton.addEventListener('click', async () => {
        hide();
        try {
            await onUndo();
        } catch (error) {
            Logger.error('Undo failed:', error);
            alert(error.message);
        }
    });
    toast.append(text, undoButton);
    document.body.appendChild(toast);
    toast.hideTimeout = setTimeout(hide, duration);
    return toast;
}

export function setupQuickPinListener(moveTabToSpace, moveTabToPinned, moveTabToTemp, currentActiveSpaceId, setActiveSpaceFunc, activatePinnedTabByURL) {
    chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
        if (!isTrustedExtensionMessage(request, sender, chrome)) return;
        if (request.command === "quickPinToggle" || request.command === "toggleSpacePin") {
            const toggle = async () => {
                if (!Number.isInteger(request.tabId) || request.tabId < 0) return;
                const windowId = (await chrome.windows.getCurrent()).id;
                if (request.command === "quickPinToggle" && request.windowId !== windowId) return;
                const spaces = await spaceRequest('get', { discoverBookmarks: false });
                const tab = await chrome.tabs.get(request.tabId).catch(() => null);
                if (!tab || tab.windowId !== windowId) return;
                const temporary = spaces.find(space => space.temporaryTabs.includes(tab.id));
                if (temporary) {
                    await moveTabToPinned(temporary, tab);
                    return;
                }
                const bookmark = spaces.find(space => space.spaceBookmarks.includes(tab.id));
                if (bookmark) await moveTabToTemp(bookmark, tab);
            };
            void toggle().catch(error => Logger.error(Logger.context('Could not toggle the space pin.'), error));
        } else if (request.command === "copyCurrentUrl") {
            // SIDEBAR FALLBACK: Handle URL copy when sidebar is focused
            Logger.log(`[URLCopy] Sidebar fallback - copying URL: ${request.url}`);

            // Use clipboard API to copy the URL
            if (navigator.clipboard && request.url) {
                navigator.clipboard.writeText(request.url).then(() => {
                    Logger.log(`[URLCopy] Sidebar fallback succeeded: ${request.url}`);
                    showUrlToast(); // Show success toast
                    sendResponse({ success: true });
                }).catch(err => {
                    Logger.error("[URLCopy] Sidebar fallback failed:", err);
                    sendResponse({ success: false, error: err.message });
                });
            } else {
                Logger.error("[URLCopy] Sidebar fallback failed: navigator.clipboard not available or no URL");
                sendResponse({ success: false, error: "Clipboard API not available" });
            }
            return true; // Indicate async response
        } else if (request.action === "urlCopySuccess") {
            // Show toast when URL copy succeeds in the offscreen document
            Logger.log("[URLCopy] Received success message from background script");
            showUrlToast();
            sendResponse({ success: true });
            return false; // Synchronous response
        } else if (request.action === "activatePinnedTab") {
            Logger.log("[Sidebar] Activating pinned tab:", request);

            // Switch to the space if needed
            if (request.spaceId && currentActiveSpaceId !== request.spaceId) {
                Logger.log("[Sidebar] Switching to space:", request.spaceId, request.spaceName);
                setActiveSpaceFunc(request.spaceId);
            }

            // Use the utility function to handle pinned tab activation
            activatePinnedTabByURL(request.bookmarkUrl, request.spaceId, request.spaceName, request.bookmarkId || null);
        }
    });
}

// ============================================================================
// Unified Drag Helper Functions
// ============================================================================

/**
 * Unified function to find the element to insert after during drag-and-drop.
 * Replaces getDragAfterElementSwitcher, getDragAfterElement, and getDragAfterElementFavicon.
 *
 * @param {HTMLElement} container - The container element
 * @param {number} position - The mouse position (clientX for horizontal, clientY for vertical)
 * @param {Object} options - Configuration options
 * @param {string} options.axis - 'x' for horizontal, 'y' for vertical (default: 'y')
 * @param {string} options.selector - CSS selector for draggable elements
 * @param {string} options.placeholderSelector - CSS selector for placeholder element
 * @returns {HTMLElement|null} - The element to insert after, or null
 */
export function getDragAfterElement(container, position, options = {}) {
    const { axis = 'y', selector, placeholderSelector } = options;
    const draggableElements = [...container.querySelectorAll(selector)];

    // If no draggable elements exist, return the placeholder as a reference for empty containers
    if (draggableElements.length === 0) {
        return placeholderSelector ? container.querySelector(placeholderSelector) : null;
    }

    return draggableElements.reduce((closest, child) => {
        const box = child.getBoundingClientRect();
        const offset = axis === 'x'
            ? position - box.left - box.width / 2
            : position - box.top - box.height / 2;

        if (offset < 0 && offset > closest.offset) {
            return { offset, element: child };
        }
        return closest;
    }, { offset: Number.NEGATIVE_INFINITY }).element;
}

// ============================================================================
// Container Query Helpers
// ============================================================================

/**
 * Get a space element by its ID
 * @param {number|string} spaceId - The space ID
 * @returns {HTMLElement|null}
 */
export function getSpaceElement(spaceId) {
    return document.querySelector(`[data-space-id="${spaceId}"]`);
}

/**
 * Get both pinned and temporary containers for a space element
 * @param {HTMLElement} spaceElement - The space element
 * @returns {{pinned: HTMLElement|null, temp: HTMLElement|null}}
 */
export function getContainers(spaceElement) {
    return {
        pinned: spaceElement?.querySelector('[data-tab-type="pinned"]') ?? null,
        temp: spaceElement?.querySelector('[data-tab-type="temporary"]') ?? null
    };
}

/**
 * Get a tab element by its ID
 * @param {number|string} tabId - The tab ID
 * @returns {HTMLElement|null}
 */
export function getTabElement(tabId) {
    return document.querySelector(`[data-tab-id="${tabId}"]`);
}

/**
 * Get pinned container for a space element
 * @param {HTMLElement} spaceElement - The space element
 * @returns {HTMLElement|null}
 */
export function getPinnedContainer(spaceElement) {
    return spaceElement?.querySelector('[data-tab-type="pinned"]') ?? null;
}

/**
 * Get temporary container for a space element
 * @param {HTMLElement} spaceElement - The space element
 * @returns {HTMLElement|null}
 */
export function getTempContainer(spaceElement) {
    return spaceElement?.querySelector('[data-tab-type="temporary"]') ?? null;
}

// ============================================================================
// Active State Management
// ============================================================================

/**
 * Clear active state from all tabs and pinned favicons
 */
export function clearAllActiveStates() {
    document.querySelectorAll('.tab, .pinned-favicon')
        .forEach(el => el.classList.remove('active'));
}

// ============================================================================
// Drop Indicator Functions
// ============================================================================

/**
 * Hide all drop indicators in the document
 */
export function hideAllDropIndicators() {
    document.querySelectorAll('.drop-indicator-horizontal, .drop-indicator-vertical').forEach(element => {
        element.classList.remove('drop-indicator-horizontal', 'drop-indicator-vertical', 'above', 'below', 'left', 'right');
    });
    document.querySelectorAll('.space-pin-root-drop.drag-over').forEach(element => element.classList.remove('drag-over'));
}

/**
 * Show a drop indicator on the target element
 * @param {HTMLElement} targetElement - The element to show the indicator on
 * @param {string} position - Position: 'above', 'below', 'left', or 'right'
 * @param {boolean} isHorizontal - True for horizontal layout (favicons), false for vertical (tabs)
 */
export function showDropIndicator(targetElement, position, isHorizontal = false) {
    // First, hide all existing indicators
    hideAllDropIndicators();

    if (!targetElement) return;

    if (isHorizontal) {
        // For horizontal favicons (left/right positioning)
        targetElement.classList.add('drop-indicator-vertical');
        targetElement.classList.add(position); // 'left' or 'right'
    } else {
        // For vertical sidebar tabs (above/below positioning)
        targetElement.classList.add('drop-indicator-horizontal');
        targetElement.classList.add(position); // 'above' or 'below'
    }
}

/**
 * Get the drop position relative to an element
 * @param {HTMLElement} element - The target element
 * @param {number} clientX - Mouse X position
 * @param {number} clientY - Mouse Y position
 * @param {boolean} isHorizontal - True for horizontal layout, false for vertical
 * @returns {string|null} - Position: 'above', 'below', 'left', 'right', or null
 */
export function getDropPosition(element, clientX, clientY, isHorizontal = false) {
    if (!element) return null;

    const rect = element.getBoundingClientRect();

    if (isHorizontal) {
        // For horizontal favicons, use X position to determine left/right
        const centerX = rect.left + rect.width / 2;
        return clientX < centerX ? 'left' : 'right';
    } else {
        // For vertical tabs, use Y position to determine above/below
        const centerY = rect.top + rect.height / 2;
        return clientY < centerY ? 'above' : 'below';
    }
}

/**
 * Handle empty container drops consistently
 * @param {HTMLElement} container - The container element
 * @param {HTMLElement} draggingElement - The element being dragged
 * @param {HTMLElement} placeholder - The placeholder element
 * @returns {boolean} - True if handled successfully
 */
export function handleEmptyContainerDrop(container, draggingElement, placeholder) {
    if (!container || !draggingElement || !placeholder) return false;

    // Append element to container
    container.appendChild(draggingElement);

    // Hide placeholder appropriately based on type
    if (placeholder.classList.contains('pinned-placeholder-container')) {
        // For favorites area - use display none
        placeholder.style.display = 'none';
    } else if (placeholder.classList.contains('tab-placeholder')) {
        // For space containers - use hidden class
        placeholder.classList.add('hidden');
    }

    Logger.log('Handled empty container drop, hiding placeholder');
    return true;
}
