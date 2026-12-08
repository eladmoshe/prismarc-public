import { isTrustedExtensionMessage } from './message-security.js';
import { withTabCloseMotion, withRemovedTabMotion } from './tab-close-motion.js';
import { SidebarRemovalMotion } from './sidebar-removal-motion.js';
import { updateTabAudioIndicator, updateWindowTabAudio, isAudioOnlyTabChange, TabAudioEvents } from './tab-audio.js';
import { TabDragPreview } from './tab-drag-preview.js';
import { TabPointerDrag, addDragListener, dispatchPointerDrag } from './tab-pointer-drag.js';
import { bookmarkPageForTab, editSpacePin, getSpacePinNameDefaults, getSpaceBookmarkById, getSpaceBookmarkFolder, getSpaceBookmarkTree,
    isFolderInBookmarkRoot, removeSpacePin, restoreSpacePinBatch, SPACE_PIN_NAME_DEFAULTS, withSpacePinMoves } from './space-bookmarks.js';
import { initSidebarTour } from './sidebar-tour.js';
import { setupInlineOffer } from './tab-switcher-inline-offer.js';
import { setupSidebarPreviewHint } from './sidebar-preview-hint.js';
import { setupSpaceSwipe } from './sidebar-space-swipe.js';
import { CalendarPreview } from './calendar-preview.js';
import { calendarFavoriteUrl } from './calendar-config.js';
import { APPEARANCE_THEME_KEY, DEFAULT_SPACE_COLOR, paletteName } from './space-colors.js';
import { invalidateSidebarFavicons, setSidebarFavicon, wrapSidebarFavicon } from './sidebar-favicon.js';
import { beginSidebarContextMenu } from './sidebar-context-menu.js';
/**
 * Sidebar - Main extension UI and tab/space management
 * 
 * Purpose: Implements Arc-like vertical tab organization with spaces
 * Key Functions: Space creation/management, tab organization, drag-and-drop, archived tabs
 * Architecture: Side panel UI backed by extension-owned space data
 * 
 * Critical Notes:
 * - Primary user interface for tab and space management
 * - Real-time sync with extension data and active tab changes
 * - Handles drag-and-drop for tab/space reorganization
 * - Manages archived tabs and auto-archive settings
 */

import { ChromeHelper, getLiveTab, KEYBOARD_SHORTCUTS_ERROR, openKeyboardShortcuts } from './chromeHelper.js';
import { getAppearanceTheme, spaceRequest as requestSpace } from './space-client.js';
import { SpacePatchQueue } from './space-patch-queue.js';
import { RefreshCoordinator } from './refresh-coordinator.js';
import { EditSessionRegistry } from './edit-sessions.js';
import { setupCleanPreview, closeCleanPreview, reconcileCleanPreview, removeCleanCandidate } from './sidebar-clean.js';
import { setupCleanArchiveControls } from './sidebar-auto-archive.js';
import { favoriteRequest } from './native-favorites.js';
import { FavoriteDropPreview } from './favorite-drop-preview.js';
import { selectWindowSpaceTabs, mergeVisibleOrder, mergeCapturedTemporaryOrder, saveBookmarkOperation } from './sidebar-tabs.js';
import { ownerOf, resolveDefaultSpace } from './space-store.js';
import { canCreateFolder, canMoveFolder, createFolder } from './folder-policy.js';
import { loadFolderCollapsed, saveFolderCollapsed } from './folder-state.js';
import { projectCollapsedFolder, removeProjectedAnchor, samePinnedProjection, updateFolderPlaceholder } from './sidebar-folder-projection.js';
import { bookmarkOrderBaselines, bookmarkParentIdForContent, getFlattenedPinnedSectionTabIds, getTempSectionTabIds,
    makeBookmarkDropOperation, uniqPreserveOrder } from './sidebar-drop-order.js';
import { getContextTabIds, getTabSelectionRange, getToggledTabSelection } from './tab-selection.js';
import { LocalStorage } from './localstorage.js';
import { Utils } from './utils.js';
import {
    setupDOMElements,
    setupSpaceColorPicker,
    setSpaceColorOverrides,
    setupSpaceOptions,
    applySpaceColor,
    showSpaceNameInput,
    activateTabInDOM,
    activateSpaceInDOM,
    showTabContextMenu,
    showArchivedTabsPopup,
    setupQuickPinListener,
    getDragAfterElement,
    getSpaceElement,
    getContainers,
    getTabElement,
    clearAllActiveStates,
    hideAllDropIndicators,
    showDropIndicator,
    getDropPosition,
    handleEmptyContainerDrop,
    showUndoToast
} from './domManager.js';
import { BookmarkUtils } from './bookmark-utils.js';
import { Logger } from './logger.js';
import { MOUSE_BUTTON, CSS_CLASSES, TIMING } from './constants.js';

// DOM Elements
const spacesList = document.getElementById('spacesList');
const spaceSwitcher = document.getElementById('spaceSwitcher');
const addSpaceBtn = document.getElementById('addSpaceBtn');
const spaceTemplate = document.getElementById('spaceTemplate');
const pinnedFavicons = document.getElementById('pinnedFavicons');
const favoriteHint = pinnedFavicons.querySelector('.pinned-placeholder-container');
const favoriteDropPreview = new FavoriteDropPreview(pinnedFavicons);
const removalMotion = new SidebarRemovalMotion(document.getElementById('sidebar-container'));
const confirmedExits = new WeakMap();
const removingFavoriteTiles = new WeakSet();

function playSidebarRemoval(element, kind, clip, epoch) {
    if (epoch === undefined || isDraggingTab || draggedSpaceSwitcherButton) return;
    try {
        removalMotion.play(element, kind, clip, epoch);
    } catch (error) {
        Logger.warn('Could not display sidebar removal motion:', error);
    }
}

// Global state
let spaces = [];
let activeSpaceId = null;
let previousSpaceId = null;
let isCreatingSpace = false;
let isOpeningBookmark = false;
let pendingPinOpenCount = 0;
const openingBookmark = () => isOpeningBookmark || pendingPinOpenCount > 0;
let isDraggingTab = false;
let tabDropCommitting = false;
let draggedSpaceSwitcherButton = null;
let pendingMutationCount = 0;
let currentWindow = null;
let calendarPreview;
let spaceSwipe;
let defaultSpaceName = 'Home';
let showAllOpenTabsInCollapsedFolders = false;
let activeChromeTabId = null;
let activeOwnerBeforeReplacement;
const selectedTabIds = new Set();
let selectionRevision = 0;
let selectionAnchorTabId = null;
const toggleSelectionKey = /^mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'metaKey' : 'ctrlKey';
let draggingTabIds = [];
const tabDragPreview = new TabDragPreview(document, () => {
    clearFolderOpenTimer();
    endSpaceDragPreview();
    hideAllDropIndicators();
    document.querySelectorAll('.multi-dragging').forEach(row => row.classList.remove('multi-dragging'));
    tabPointerDrag.cancel();
});
const tabPointerDrag = new TabPointerDrag(document, tabDragPreview);

function getSelectableTabElements() {
    const activeSpace = document.querySelector('.space.active');
    if (!activeSpace) return [];
    return [...activeSpace.querySelectorAll('.tab[data-tab-id]:not(.bookmark-only)')];
}

function getSelectableTabIds() {
    // Hit-test visibility when collecting a selection. A drag preview can
    // hide its source rows after their IDs have already been captured.
    return getSelectableTabElements().filter(row => row.checkVisibility({ visibilityProperty: true }))
        .map(row => Number(row.dataset.tabId));
}

function syncTabSelectionUI() {
    document.querySelectorAll('.tab[data-tab-id]').forEach(element => {
        const selected = selectedTabIds.has(Number(element.dataset.tabId));
        element.classList.toggle('multi-selected', selected);
        element.setAttribute('aria-selected', String(selected));
    });
}

function getCurrentSelectableTabId() {
    const activeElement = document.querySelector('.space.active .tab.active[data-tab-id]:not(.bookmark-only)');
    if (activeElement) return Number(activeElement.dataset.tabId);
    const activeOwner = activeChromeTabId ? ownerOf(spaces, activeChromeTabId) : null;
    return activeOwner?.id === activeSpaceId ? activeChromeTabId : null;
}

function clearTabSelection({ keepAnchor = false } = {}) {
    selectionRevision++;
    selectedTabIds.clear();
    const currentTabId = getCurrentSelectableTabId();
    if (currentTabId) selectedTabIds.add(currentTabId);
    if (!keepAnchor) selectionAnchorTabId = currentTabId;
    syncTabSelectionUI();
}

function selectOnlyTab(tabId) {
    selectionRevision++;
    selectedTabIds.clear();
    selectedTabIds.add(tabId);
    selectionAnchorTabId = tabId;
    syncTabSelectionUI();
}

function isTabSelectionClick(event) {
    return event.shiftKey || event[toggleSelectionKey];
}

function extendTabSelection(targetTabId, event) {
    selectionRevision++;
    const orderedIds = getSelectableTabIds();
    let nextSelection;
    if (event.shiftKey) {
        selectionAnchorTabId ??= getCurrentSelectableTabId() ?? targetTabId;
        nextSelection = getTabSelectionRange(orderedIds, selectionAnchorTabId, targetTabId);
    } else {
        selectionAnchorTabId = targetTabId;
        nextSelection = getToggledTabSelection(orderedIds, selectedTabIds, targetTabId);
    }
    selectedTabIds.clear();
    nextSelection.forEach(id => selectedTabIds.add(id));
    syncTabSelectionUI();
}

function getOrderedTabElementsById(tabIds) {
    const ids = new Set(tabIds);
    return getSelectableTabElements().filter(element => ids.has(Number(element.dataset.tabId)));
}
function spaceAtOffset(offset) {
    const currentIndex = spaces.findIndex(space => space.id === activeSpaceId);
    if (currentIndex === -1 || (offset && spaces.length < 2)) return;
    return spaces[(currentIndex + offset + spaces.length) % spaces.length];
}

function disposeEditorsInElement(element) {
    if (!element) return;
    const dispose = node => {
        if (node.matches?.('.tab[data-tab-id]')) editorSessions?.dispose('tab', node.dataset.tabId);
        if (node.matches?.('.folder[data-bookmark-id]')) editorSessions?.dispose('folder', node.dataset.bookmarkId);
        if (node.matches?.('.space[data-space-id]')) editorSessions?.dispose('space', node.dataset.spaceId);
    };
    dispose(element);
    element.querySelectorAll?.('.tab[data-tab-id], .folder[data-bookmark-id], .space[data-space-id]').forEach(dispose);
}

chrome.runtime.onMessage.addListener((message, sender) => {
    if (!isTrustedExtensionMessage(message, sender, chrome)) return;
    if (message.type === 'spaceStoreStatus') {
        setSpaceStoreStatus(message.code);
        return;
    }
    if (message.action !== 'arcifyBookmarksChanged') return;
    scheduleBookmarkRefresh();
});

function setSpaceStoreStatus(code) {
    const notice = document.getElementById('spaceStoreStatus');
    notice.textContent = code === 'bookmark_folder_unavailable'
        ? 'Chrome could not access the space bookmark folders. Try again or reopen the sidebar.'
        : code === 'space_storage_unavailable'
            ? 'Chrome could not save or read your spaces. Try again or reopen the sidebar.'
            : '';
    notice.hidden = !notice.textContent;
}

function showSpaceStoreError(error, fallback = 'space_storage_unavailable') {
    if (error?.code === 'space_drop_conflict' || error?.code === 'default_space_protected') return;
    let code = fallback;
    if (error?.code === 'bookmark_folder_unavailable' || error?.code === 'space_storage_unavailable') {
        code = error.code;
    } else if (/quota/i.test(error?.message)) {
        code = 'space_storage_unavailable';
    }
    setSpaceStoreStatus(code);
}

async function spaceRequest(action, payload) {
    try {
        return await requestSpace(action, payload);
    } catch (error) {
        showSpaceStoreError(error);
        throw error;
    }
}

async function getSidebarBookmarkRoot() {
    try {
        return await LocalStorage.getOrCreateArcifyFolder();
    } catch (error) {
        showSpaceStoreError(error, 'bookmark_folder_unavailable');
        throw error;
    }
}

function scheduleBookmarkRefresh() {
    refreshCoordinator.invalidateBookmarks();
}

async function savePinAlias(tab, tabElement, name) {
    const binding = await Utils.getPinnedTabState(tab.id);
    if (!binding?.bookmarkId || String(binding.bookmarkId) !== tabElement.dataset.bookmarkId) {
        throw new Error('The favorite binding is no longer valid for this tab.');
    }
    const space = ownerOf(spaces, tab.id);
    let savedTitle;
    const alias = await editSpacePin(space, binding.bookmarkId, (bookmark, original) => {
        const automaticTitle = isAwayFromPin(tab.url, bookmark.url)
            ? original ?? bookmark.title
            : tab.title || original || bookmark.title;
        savedTitle = name || automaticTitle;
        return { changes: { title: savedTitle }, nameDefault: name ? original ?? bookmark.title : null };
    });
    tabElement.dataset.pinAlias = alias;
    tabElement.dataset.pinTitle = savedTitle;
    if (!name) await Utils.removeTabNameOverride(tab.id)
        .catch(error => Logger.warn('Could not clear the tab’s previous title override.', error));
}


async function replaceBookmarkUrlWithCurrentUrl(tab, tabElement) {
    if (!tab?.id) return;

    // Always prefer the live tab URL (the `tab` object captured by the UI can be stale).
    let liveTab = null;
    try {
        liveTab = await chrome.tabs.get(tab.id);
    } catch (e) {
        // We'll fall back to dataset/tab url below.
    }

    const newUrl = liveTab?.url || tabElement?.dataset?.url || tab?.url || null;
    if (!newUrl) {
        Logger.warn('[Arcify] Replace bookmark URL failed: missing current tab URL', { tabId: tab.id });
        return;
    }
    const newTitle = liveTab?.title || tab?.title || null;

    const stored = await Utils.getPinnedTabState(tab.id);
    const bookmarkId = tabElement?.dataset?.bookmarkId || stored?.bookmarkId;
    const pinnedUrl = tabElement?.dataset?.pinnedUrl || stored?.pinnedUrl;

    const resolvedBookmarkId = bookmarkId;

    if (!resolvedBookmarkId) {
        Logger.warn('[Arcify] Cannot replace bookmark URL: missing bookmarkId and unable to resolve.', {
            tabId: tab.id,
            pinnedUrl,
            dataset: tabElement?.dataset
        });
        return;
    }

    let alias;
    try {
        const space = ownerOf(spaces, tab.id);
        alias = await editSpacePin(space, resolvedBookmarkId, (_bookmark, original) => ({
            changes: { url: newUrl, ...(original === null && newTitle && { title: newTitle }) },
            nameDefault: original === null ? null : newTitle || original,
        }));
    } catch (e) {
        Logger.error('[Arcify] chrome.bookmarks.update failed', { bookmarkId: resolvedBookmarkId, newUrl, error: e });
        return;
    }

    await Utils.setPinnedTabState(tab.id, { bookmarkId: resolvedBookmarkId, pinnedUrl: newUrl });
    if (tabElement) {
        tabElement.dataset.pinnedUrl = newUrl;
        tabElement.dataset.url = newUrl;
        tabElement.dataset.pinAlias = alias;
        if (!alias && newTitle) tabElement.dataset.pinTitle = newTitle;
        // Tab is now pinned to current URL; "back to pinned" should no longer be available.
        const favicon = tabElement.querySelector('.tab-favicon') || tabElement.querySelector('img');
        if (favicon) {
            favicon.classList.remove('pinned-back');
            favicon.title = '';
        }
        const slash = tabElement.querySelector('.tab-url-changed-slash');
        if (slash) slash.classList.remove('visible');

        renderLiveTabLabel(tabElement, { url: newUrl, title: newTitle || tab.title });
    }
}

function visibleFavoritesSpaceId() {
    return spaceDragPreview?.element.dataset.spaceId || activeSpaceId;
}

function requestFavorite(action, spaceId, payload = {}) {
    return favoriteRequest(action, { windowId: currentWindow.id, spaceId, ...payload });
}

function favoriteTileIsCurrent(button, spaceId) {
    return button.isConnected && !pinnedFavicons.inert && spaceId === activeSpaceId &&
        spaceId === visibleFavoritesSpaceId() && pinnedFavicons.dataset.favoriteSpaceId === spaceId;
}

async function toggleFavoriteMute(button, tabId) {
    const { favoriteSpaceId, favoriteId } = button.dataset;
    if (favoriteTileIsCurrent(button, favoriteSpaceId) && Number(button.dataset.tabId) === tabId) {
        await requestFavorite('toggleMute', favoriteSpaceId, { favoriteId, tabId });
    }
}

async function runFavoriteAction(action, spaceId, payload) {
    try {
        await requestFavorite(action, spaceId, payload);
        if (action === 'move' && activeSpaceId === spaceId) {
            await setActiveSpace(payload.targetSpaceId, false);
        }
    } catch (error) {
        Logger.warn(`Could not ${action} Favorite:`, error);
        alert(error.message);
    }
    await updatePinnedFavicons();
}

function openFavoriteContextMenu(event, button, spaceId, favoriteId, removeFavorite) {
    event.preventDefault();
    if (isDraggingTab || button.classList.contains('dragging') || !favoriteTileIsCurrent(button, spaceId)) return;
    const session = beginSidebarContextMenu(button);
    const menu = document.createElement('div');
    menu.id = 'favorite-context-menu';
    menu.className = 'context-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Favorite actions');
    menu.style.maxWidth = 'calc(100vw - 10px)';
    menu.style.maxHeight = 'calc(100vh - 10px)';
    menu.style.overflowY = 'auto';
    menu.style.overflowWrap = 'anywhere';
    const rect = button.getBoundingClientRect();
    const x = event.clientX || rect.left;
    const y = event.clientY || rect.bottom;
    const addItem = (label, callback) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'context-menu-item';
        item.setAttribute('role', 'menuitem');
        item.textContent = label;
        item.addEventListener('click', callback);
        menu.append(item);
    };
    const focusFirstItem = () => {
        Utils.adjustMenuPosition(menu, x, y);
        menu.firstElementChild?.focus({ preventScroll: true });
    };
    const destinations = currentWindow.incognito ? [] : spaces.filter(space => space.id !== spaceId);
    for (const [label, action] of [['Copy to Space…', 'copy'], ['Move to Space…', 'move']]) {
        if (!destinations.length) break;
        addItem(label, () => {
            menu.replaceChildren();
            menu.setAttribute('aria-label', label.slice(0, -1));
            for (const space of destinations) {
                addItem(space.name, () => {
                    session.close(true);
                    if (favoriteTileIsCurrent(button, spaceId)) {
                        runFavoriteAction(action, spaceId, { favoriteId, targetSpaceId: space.id });
                    }
                });
            }
            focusFirstItem();
        });
    }
    const tabId = Number(button.dataset.tabId);
    if (tabId) {
        addItem('Close Tab', () => {
            session.close(true);
            if (favoriteTileIsCurrent(button, spaceId) && Number(button.dataset.tabId) === tabId) {
                runFavoriteAction('close', spaceId, { favoriteId, tabId });
            }
        });
    }
    addItem('Remove from Favorites', () => {
        session.close(true);
        removeFavorite();
    });
    menu.addEventListener('keydown', event => {
        const options = [...menu.children];
        const index = options.indexOf(document.activeElement);
        const next = { ArrowDown: (index + 1) % options.length,
            ArrowUp: (index - 1 + options.length) % options.length, Home: 0, End: options.length - 1 }[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        options[next].focus();
    });
    if (session.open(menu)) focusFirstItem();
}

const FAVORITE_REMOVE_HOLD_MS = 450;
let favoriteRemovePress = null;

const isFavoriteRemoveHoldKey = key => key === 'Enter' || key === ' ';

function cancelFavoriteRemoveHold() {
    if (!favoriteRemovePress || favoriteRemovePress.timer === null) return;
    const { control, pointerId } = favoriteRemovePress;
    clearTimeout(favoriteRemovePress.timer);
    favoriteRemovePress.timer = null;
    control.classList.remove('favorite-remove-holding');
    if (pointerId !== null) {
        // A canceled pointer hold needs a fresh tile entry before it becomes a target again.
        control.parentElement?.classList.remove('favorite-pointer-hover');
        if (document.activeElement === control) control.blur();
    }
}

function finishFavoriteRemovePress() {
    if (!favoriteRemovePress) return;
    cancelFavoriteRemoveHold();
    favoriteRemovePress.listeners.abort();
    favoriteRemovePress = null;
}

function suppressFavoriteRemoveClick(pointerId) {
    // The held tile can disappear before release. Consume this click even if Chrome retargets it.
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const reset = () => listeners.abort();
    document.addEventListener('pointerdown', reset, options);
    window.addEventListener('blur', reset, { signal: listeners.signal });
    document.addEventListener('click', event => {
        if (!event.detail || (event.pointerId !== undefined && event.pointerId !== pointerId)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        reset();
    }, options);
}

function beginFavoriteRemoveHold(event, control, canRemove, removeFavorite) {
    if (favoriteRemovePress || !canRemove()) return;
    const pointerId = event.type === 'pointerdown' ? event.pointerId : null;
    const key = pointerId === null ? event.key : null;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const timer = setTimeout(async () => {
        if (!canRemove()) {
            cancelFavoriteRemoveHold();
            return;
        }
        favoriteRemovePress.timer = null;
        control.classList.add('favorite-remove-confirmed');
        try {
            await removeFavorite();
        } finally {
            control.classList.remove('favorite-remove-holding', 'favorite-remove-confirmed');
        }
    }, FAVORITE_REMOVE_HOLD_MS);
    favoriteRemovePress = { control, listeners, pointerId, timer };
    control.classList.add('favorite-remove-holding');
    control.addEventListener('blur', cancelFavoriteRemoveHold, options);
    window.addEventListener('blur', finishFavoriteRemovePress, { signal: listeners.signal });
    window.addEventListener('pagehide', finishFavoriteRemovePress, { signal: listeners.signal });
    document.addEventListener('contextmenu', cancelFavoriteRemoveHold, options);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') cancelFavoriteRemoveHold();
        if (pointerId !== null && favoriteRemovePress.timer === null && isFavoriteRemoveHoldKey(event.key)) {
            finishFavoriteRemovePress();
            suppressFavoriteRemoveClick(pointerId);
            return;
        }
        if (event.key !== key) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, options);

    if (pointerId === null) {
        document.addEventListener('keyup', event => {
            if (event.key !== key) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            finishFavoriteRemovePress();
        }, options);
        return;
    }

    control.addEventListener('pointerleave', event => {
        if (event.pointerId === pointerId) cancelFavoriteRemoveHold();
    }, options);
    document.addEventListener('pointermove', event => {
        if (event.pointerId !== pointerId) return;
        if (!(event.buttons & 1)) {
            finishFavoriteRemovePress();
            return;
        }
        if (favoriteRemovePress.timer === null) return;
        const hit = document.elementFromPoint(event.clientX, event.clientY);
        if (!control.contains(hit)) cancelFavoriteRemoveHold();
    }, options);
    document.addEventListener('pointerup', event => {
        if (event.pointerId !== pointerId || event.button !== 0) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        finishFavoriteRemovePress();
        suppressFavoriteRemoveClick(pointerId);
    }, options);
    document.addEventListener('pointerdown', finishFavoriteRemovePress, options);
    document.addEventListener('pointercancel', event => {
        if (event.pointerId === pointerId) finishFavoriteRemovePress();
    }, options);
}

function createFavoriteTile(spaceId, favoriteId) {
    const tile = document.createElement('div');
    tile.className = 'favorite-tile';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pinned-favicon';
    button.dataset.favoriteId = favoriteId;
    button.dataset.favoriteSpaceId = spaceId;
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    button.appendChild(wrapSidebarFavicon(img));

    const removeFavorite = async () => {
        if (removingFavoriteTiles.has(tile) || !favoriteTileIsCurrent(button, spaceId)) return;
        removingFavoriteTiles.add(tile);
        const epoch = removalMotion.epoch;
        try {
            const tabs = await requestFavorite('remove', spaceId, { favoriteId });
            if (favoriteTileIsCurrent(button, spaceId) && !tabs.some(tab => tab.favoriteId === favoriteId)) {
                confirmedExits.set(tile, epoch);
            }
        } catch (error) {
            Logger.warn('Could not remove Favorite:', error);
            alert(error.message);
        } finally {
            removingFavoriteTiles.delete(tile);
        }
        await updatePinnedFavicons();
    };
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'favorite-remove';
    remove.textContent = '×';
    remove.title = 'Hold to remove from Favorites';
    remove.setAttribute('aria-describedby', 'favoriteRemoveInstructions');
    remove.style.setProperty('--favorite-remove-hold-duration', `${FAVORITE_REMOVE_HOLD_MS}ms`);
    const openMenu = event => openFavoriteContextMenu(event, button, spaceId, favoriteId, removeFavorite);
    const canHold = () => !removingFavoriteTiles.has(tile) && !isDraggingTab && !draggedSpaceSwitcherButton &&
        favoriteTileIsCurrent(button, spaceId);
    remove.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        // Assistive technology can invoke the menu without emulating a sustained key press.
        if (event.detail === 0) openMenu(event);
    });
    remove.addEventListener('contextmenu', openMenu);
    remove.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        remove.focus({ preventScroll: true });
        beginFavoriteRemoveHold(event, remove, canHold, removeFavorite);
    });
    remove.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            openMenu(event);
            return;
        }
        if (!isFavoriteRemoveHoldKey(event.key)) return;
        event.preventDefault();
        if (!event.repeat) beginFavoriteRemoveHold(event, remove, canHold, removeFavorite);
    });
    // A touch tap can leave :hover set without a hovering pointer.
    tile.addEventListener('pointerenter', event => {
        tile.classList.toggle('favorite-pointer-hover', event.pointerType !== 'touch');
    });
    tile.addEventListener('pointerleave', () => tile.classList.remove('favorite-pointer-hover'));

    button.addEventListener('click', () => {
        if (favoriteTileIsCurrent(button, spaceId)) runFavoriteAction('open', spaceId, { favoriteId });
    });
    button.addEventListener('dblclick', () => {
        if (favoriteTileIsCurrent(button, spaceId) && button.dataset.tabId) runFavoriteAction('reset', spaceId, { favoriteId });
    });
    button.addEventListener('contextmenu', openMenu);
    button.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            openMenu(event);
        }
    });
    button.addEventListener('mousedown', event => {
        tabPointerDrag.prepare(event, button, source => favoriteDropPreview.createTile(source, 'favorite-drag-ghost'));
    });
    button.addEventListener('arcify:dragstart', event => {
        if (!favoriteTileIsCurrent(button, spaceId) || pendingMutationCount > 0) {
            event.preventDefault();
            return;
        }
        event.dataTransfer.setData('text/plain', favoriteId);
        event.dataTransfer.effectAllowed = 'move';
        removalMotion.clear();
        isDraggingTab = true;
        button.classList.add('dragging');
        tabDragPreview.start([button]);
    });
    button.addEventListener('arcify:dragend', () => {
        tabDragPreview.end();
        isDraggingTab = false;
        button.classList.remove('dragging');
        if (!favoriteDropCommitting) clearFavoriteDropIndicators({ animate: true });
        hideAllDropIndicators();
        clearFolderOpenTimer();
        if (!tabDropCommitting) restoreDragFolders();
        refreshCoordinator.schedule();
    });

    tile.append(button, remove);
    return tile;
}

const tabAudioEvents = new TabAudioEvents();
const FAVORITE_HINT_DISMISSED = 'sidebarFavoriteHintDismissed';
let favoriteRead = 0;
let favoriteDropCommitting = false;
let favoriteHintDismissed = false;

function refreshFavoriteHint() {
    const hidden = favoriteHintDismissed || !pinnedFavicons.dataset.favoriteSpaceId ||
        !pinnedFavicons.classList.contains('empty') || Boolean(pinnedFavicons.querySelector('.favorite-load-error'));
    const moveFocus = hidden && favoriteHint.contains(document.activeElement);
    favoriteHint.hidden = hidden;
    if (moveFocus) {
        const next = pinnedFavicons.querySelector('.pinned-favicon') || spacesList.querySelector('.space.active .space-toggle-chevron');
        next?.focus({ preventScroll: true });
    }
}

async function setupFavoriteHintDismissal() {
    const dismiss = favoriteHint.querySelector('.placeholder-close-btn');
    dismiss.addEventListener('click', () => {
        favoriteHintDismissed = true;
        refreshFavoriteHint();
        if (!currentWindow.incognito) {
            chrome.storage.local.set({ [FAVORITE_HINT_DISMISSED]: true }).catch(Logger.warn);
        }
    });
    if (currentWindow.incognito) return;

    let receivedChange = false;
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[FAVORITE_HINT_DISMISSED]) return;
        receivedChange = true;
        favoriteHintDismissed = changes[FAVORITE_HINT_DISMISSED].newValue === true;
        refreshFavoriteHint();
    });
    try {
        const settings = await chrome.storage.local.get(FAVORITE_HINT_DISMISSED);
        if (!receivedChange) favoriteHintDismissed = settings[FAVORITE_HINT_DISMISSED] === true;
    } catch (error) {
        Logger.warn('Could not read Favorites hint preference:', error);
    }
}

function showFavoriteLoadError(spaceId) {
    const reloadFocus = pinnedFavicons.contains(document.activeElement);
    removalMotion.clear();
    cancelFavoriteRemoveHold();
    clearFavoriteDropIndicators();
    pinnedFavicons.querySelectorAll('.favorite-tile').forEach(tile => tile.remove());
    favoriteHint.hidden = true;
    pinnedFavicons.classList.add('empty');
    pinnedFavicons.dataset.favoriteSpaceId = spaceId;
    pinnedFavicons.inert = false;
    pinnedFavicons.style.visibility = '';
    if (__PRISMARC_INCLUDE_CALENDAR__) calendarPreview?.close();
    if (pinnedFavicons.querySelector('.favorite-load-error')) return;

    const notice = document.createElement('div');
    notice.className = 'space-store-status favorite-load-error';
    notice.setAttribute('role', 'status');
    notice.textContent = 'Space Favorites could not be loaded. ';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'sidebar-text-action';
    retry.textContent = 'Retry';
    retry.addEventListener('click', async () => {
        if (retry.getAttribute('aria-disabled') === 'true') return;
        retry.setAttribute('aria-disabled', 'true');
        await updatePinnedFavicons();
        retry.removeAttribute('aria-disabled');
    });
    notice.append(retry);
    pinnedFavicons.append(notice);
    if (reloadFocus) retry.focus({ preventScroll: true });
}

async function updatePinnedFavicons() {
    if (favoriteDropCommitting) return;
    const revision = ++favoriteRead;
    const spaceId = visibleFavoritesSpaceId();
    if (!spaceId || !currentWindow) return;
    if (pinnedFavicons.dataset.favoriteSpaceId !== spaceId) {
        removalMotion.clear();
        cancelFavoriteRemoveHold();
        clearFavoriteDropIndicators();
        pinnedFavicons.inert = true;
        pinnedFavicons.style.visibility = 'hidden';
        if (__PRISMARC_INCLUDE_CALENDAR__) calendarPreview?.close();
    }
    let pinnedTabs;
    try {
        pinnedTabs = await tabAudioEvents.read(() => requestFavorite('get', spaceId));
    } catch (error) {
        if (!favoriteDropCommitting && revision === favoriteRead && spaceId === visibleFavoritesSpaceId()) {
            Logger.warn('Could not load Space Favorites:', error);
            showFavoriteLoadError(spaceId);
        }
        return;
    }
    if (favoriteDropCommitting || revision !== favoriteRead || spaceId !== visibleFavoritesSpaceId()) return;
    const existing = new Map([...pinnedFavicons.querySelectorAll('.pinned-favicon')].map(button =>
        [`${button.dataset.favoriteSpaceId}/${button.dataset.favoriteId}`, button.closest('.favorite-tile')]));
    const nextKeys = pinnedTabs.map(tab => `${spaceId}/${tab.favoriteId}`);
    const retained = new Set(nextKeys);
    // Native pin/storage events may read the committed list before the remove
    // reply reaches this panel. Let the local action settle before projecting
    // that one departure; the reply always requests a fresh read.
    if (pinnedFavicons.dataset.favoriteSpaceId === spaceId && [...existing].some(([key, tile]) =>
        !retained.has(key) && removingFavoriteTiles.has(tile))) return;

    pinnedFavicons.dataset.favoriteSpaceId = spaceId;
    pinnedFavicons.inert = false;
    pinnedFavicons.style.visibility = '';
    const errorNotice = pinnedFavicons.querySelector('.favorite-load-error');
    const errorFocus = errorNotice?.contains(document.activeElement);
    errorNotice?.remove();
    const focusedFavorite = pinnedFavicons.contains(document.activeElement) ? document.activeElement : null;

    // Snapshot at the old grid positions, before the first sibling moves.
    for (const [key, tile] of existing) {
        if (!retained.has(key)) playSidebarRemoval(tile, 'tile', pinnedFavicons, confirmedExits.get(tile));
        confirmedExits.delete(tile);
    }
    pinnedFavicons.classList.toggle('empty', pinnedTabs.length === 0);
    if (existing.size !== nextKeys.length || [...existing.keys()].some((key, index) => key !== nextKeys[index])) {
        cancelFavoriteRemoveHold();
        clearFavoriteDropIndicators();
    }
    let previous;
    for (const tab of pinnedTabs) {
        const key = `${spaceId}/${tab.favoriteId}`;
        const tile = existing.get(key) || createFavoriteTile(spaceId, tab.favoriteId);
        existing.delete(key);
        let next = previous ? previous.nextElementSibling : pinnedFavicons.querySelector('.favorite-tile');
        while (next && !next.classList.contains('favorite-tile')) next = next.nextElementSibling;
        if (next !== tile) pinnedFavicons.insertBefore(tile, next);
        previous = tile;
        const existingElement = tile.querySelector('.pinned-favicon');
        const url = tab.baseUrl || tab.url;
        const name = tab.title || url;
        if (!tab.closed && existingElement.dataset.tabId && Number(existingElement.dataset.tabId) !== tab.id) {
            updateTabAudioIndicator(existingElement, tab, { live: false });
        }
        if (tab.closed) delete existingElement.dataset.tabId;
        else existingElement.dataset.tabId = tab.id;
        existingElement.dataset.pinnedUrl = url;
        existingElement.dataset.audioBaseTitle = tab.closed
            ? `${name}\n${url}\nOpen saved Favorite`
            : `${name}\n${url}\nDouble-click to return to saved URL`;
        tile.querySelector('.favorite-remove').setAttribute('aria-label', `Remove ${name} from Favorites`);
        if (__PRISMARC_INCLUDE_CALENDAR__) {
            const calendarUrl = calendarPreview && calendarFavoriteUrl(existingElement.dataset.pinnedUrl);
            if (calendarUrl) {
                existingElement.dataset.calendarFavorite = calendarUrl.href;
                existingElement.setAttribute('aria-haspopup', 'dialog');
                existingElement.setAttribute('aria-keyshortcuts', 'ArrowDown');
                existingElement.setAttribute('aria-controls', 'calendarPreview');
                if (!existingElement.hasAttribute('aria-expanded')) existingElement.setAttribute('aria-expanded', 'false');
            } else if (existingElement.hasAttribute('data-calendar-favorite')) {
                delete existingElement.dataset.calendarFavorite;
                for (const name of ['aria-haspopup', 'aria-keyshortcuts', 'aria-controls', 'aria-expanded']) {
                    existingElement.removeAttribute(name);
                }
            }
        }
        updateTabAudioIndicator(existingElement, tab, { live: !tab.closed, toggleMute: toggleFavoriteMute });
        existingElement.classList.toggle('active', Boolean(tab.active));
        setSidebarFavicon(existingElement.querySelector('img'), url, '96');
    }
    const removedFocus = focusedFavorite && [...existing.values()].some(tile => tile.contains(focusedFavorite));
    for (const tile of existing.values()) tile.remove();
    if (removedFocus || errorFocus) {
        const next = pinnedFavicons.querySelector('.pinned-favicon') || document.getElementById('quickSwitcherBtn');
        next?.focus({ preventScroll: true });
    } else if (focusedFavorite?.isConnected && document.activeElement !== focusedFavorite &&
        focusedFavorite.classList.contains('pinned-favicon')) {
        focusedFavorite.focus({ preventScroll: true });
    }
    if (__PRISMARC_INCLUDE_CALENDAR__) calendarPreview?.position();

    refreshFavoriteHint();
}

function clearFavoriteDropIndicators(options) {
    favoriteDropPreview.clear(options);
}

function favoriteDragSource() {
    const spaceId = visibleFavoritesSpaceId();
    if (favoriteDropCommitting || pinnedFavicons.dataset.favoriteSpaceId !== spaceId || pinnedFavicons.inert ||
        pinnedFavicons.querySelector('.favorite-load-error')) return null;
    const source = document.querySelector('.dragging');
    if (source?.dataset.favoriteId) return source.dataset.favoriteSpaceId === spaceId ? source : null;
    return source?.dataset.tabId ? source : null;
}

function setupFavoriteDrop() {
    addDragListener(pinnedFavicons, 'dragover', event => {
        const source = favoriteDragSource();
        if (!source) return;
        event.preventDefault();
        const rows = tabDragPreview.rows.includes(source) ? tabDragPreview.rows : [source];
        if (!favoriteDropPreview.move(rows, event.clientX, event.clientY) && event.dataTransfer) {
            event.dataTransfer.dropEffect = 'none';
        }
    });
    addDragListener(pinnedFavicons, 'dragleave', event => {
        if (!favoriteDropCommitting && !pinnedFavicons.contains(event.relatedTarget)) {
            clearFavoriteDropIndicators({ animate: true });
        }
    });
    addDragListener(pinnedFavicons, 'drop', async event => {
        const source = favoriteDragSource();
        if (!source) return;
        event.preventDefault();
        const spaceId = visibleFavoritesSpaceId();
        const before = favoriteDropPreview.dropTarget(event.clientX, event.clientY);
        const targetId = before?.firstElementChild.dataset.favoriteId;
        const favoriteId = source.dataset.favoriteId;
        const tabIds = draggingTabIds.length > 1 ? [...draggingTabIds] : [Number(source.dataset.tabId)];
        favoriteDropCommitting = true;
        tabDropCommitting = true;
        pendingMutationCount++;
        try {
            let favoriteIds, moving;
            if (favoriteId) {
                favoriteIds = [...pinnedFavicons.querySelectorAll('.pinned-favicon')].map(button => button.dataset.favoriteId);
                moving = [favoriteId];
            } else {
                const cards = await requestFavorite('pin', spaceId, { tabIds });
                favoriteIds = cards.map(card => card.favoriteId);
                moving = tabIds.map(id => cards.find(card => card.id === id)?.favoriteId).filter(Boolean);
            }
            const order = favoriteIds.filter(id => !moving.includes(id));
            const index = order.indexOf(targetId);
            order.splice(index < 0 ? order.length : index, 0, ...moving);
            if (order.some((id, index) => id !== favoriteIds[index])) {
                await requestFavorite('reorder', spaceId, { favoriteIds: order });
            }
            if (spaceId !== activeSpaceId) await setActiveSpace(spaceId, false, { source: 'drop' });
        } catch (error) {
            Logger.warn('Could not drop into Favorites:', error);
            clearFavoriteDropIndicators();
            alert(error.message);
        } finally {
            favoriteDropCommitting = false;
            tabDropCommitting = false;
            endSpaceDragPreview();
            restoreDragFolders();
            try {
                await updatePinnedFavicons();
            } finally {
                clearFavoriteDropIndicators();
                pendingMutationCount--;
                refreshCoordinator.schedule();
            }
        }
    });
}

// Use an exact bookmark identity; the legacy URL-only message is accepted
// only if it identifies one saved row in the chosen Space.
async function activatePinnedTabByURL(bookmarkUrl, targetSpaceId, spaceName, bookmarkId = null, row = null) {
    pendingPinOpenCount++;
    try {
        if (!bookmarkId) {
            const candidates = [...(getSpaceElement(targetSpaceId)?.querySelectorAll('.bookmark-only') || [])]
                .filter(el => el.dataset.url === bookmarkUrl);
            if (candidates.length !== 1) throw new Error('Favorite activation is ambiguous without a bookmark identity.');
            row = candidates[0];
            bookmarkId = row.dataset.bookmarkId;
        }
        if (!bookmarkId) return;
        const context = {
            spaces, activeSpaceId, currentWindow, saveSpaces, createTabElement, activateTabInDOM,
            Utils, persistSpaceTabOrder, getSpacePinNameDefaults,
            readBookmark: async () => {
                const space = spaces.find(item => item.id === targetSpaceId);
                if (!space) return null;
                const bookmark = await getSpaceBookmarkById(space, bookmarkId);
                return bookmark && { bookmarkId, url: bookmark.url, pinnedUrl: bookmark.url,
                    title: bookmark.title, spaceName: spaceName || space.name };
            },
        };
        await BookmarkUtils.activateSpacePin(bookmarkId, targetSpaceId, row, context);
    } catch (error) {
        Logger.error('[PinnedTabActivator] Error activating pinned tab:', error);
    } finally {
        pendingPinOpenCount--;
        refreshCoordinator.invalidateBookmarks();
    }
}

// Initialize the sidebar when the DOM is loaded
document.addEventListener('DOMContentLoaded', async () => {
    Logger.log('DOM loaded, initializing sidebar...');
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !event.isTrusted || event.repeat || !currentWindow) return;
        chrome.runtime.sendMessage({ action: 'cancelElementCapture', windowId: currentWindow.id }).catch(Logger.error);
    }, { capture: true });
    document.getElementById('quickSwitcherBtn').addEventListener('click', async () => {
        try {
            const invokingWindow = await chrome.windows.getCurrent();
            const response = await chrome.runtime.sendMessage({ action: 'openQuickSwitcher', windowId: invokingWindow.id });
            if (!response?.success) throw new Error(response?.error || 'Could not open search');
        } catch (error) {
            Logger.error('[Quick Switcher] Could not open search:', error);
        }
    });
    const refreshSearchShortcut = async () => {
        try {
            const commands = await chrome.commands.getAll();
            const shortcut = commands.find(command => command.name === 'mockQuickSwitcher')?.shortcut;
            document.getElementById('quickSwitcherTooltip').textContent = shortcut ? `Quick Switcher · ${shortcut}` : 'Quick Switcher';
        } catch (error) {
            Logger.error('[Quick Switcher] Could not read shortcut:', error);
        }
    };
    refreshSearchShortcut();
    window.addEventListener('focus', refreshSearchShortcut);

    // Listen for storage changes to re-apply colors when they're updated
    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && changes.archivedTabs) {
            for (const popup of spacesList.querySelectorAll('.archived-tabs-popup.visible')) {
                showArchivedTabsPopup(popup).catch(Logger.error);
            }
        }
        if (areaName === 'local' && changes.defaultSpaceName) {
            defaultSpaceName = changes.defaultSpaceName.newValue || 'Home';
            updateDeleteSpaceButtons();
        }
        if (areaName === 'local' && changes[SPACE_PIN_NAME_DEFAULTS]) scheduleBookmarkRefresh();
        // Re-render active space when tab order inversion setting changes
        if (areaName === 'local' && changes.invertTabOrder) {
            Logger.log('invertTabOrder changed, refreshing active space UI...');
            if (refreshActiveSpaceUITimeout) clearTimeout(refreshActiveSpaceUITimeout);
            refreshActiveSpaceUITimeout = setTimeout(() => {
                refreshActiveSpaceUITimeout = null;
                refreshActiveSpaceUI();
            }, 50);
        }

        if (areaName === 'local' && changes.showAllOpenTabsInCollapsedFolders) {
            showAllOpenTabsInCollapsedFolders = Boolean(changes.showAllOpenTabsInCollapsedFolders.newValue);
            spacesList.querySelectorAll('.folder').forEach(syncCollapsedFolderTabs);
        }
    });

    try {
        await initSidebar();
    } catch (error) {
        showSpaceStoreError(error);
        Logger.error(Logger.context('Sidebar initialization failed.'), error);
        return;
    }
    if (currentWindow?.type === 'normal' && !currentWindow.incognito) setupInlineOffer();
    setupSidebarPreviewHint(currentWindow).catch(() => {});
    document.addEventListener('click', event => {
        if (event.target.closest('.tab, #tab-context-menu')) return;
        clearTabSelection();
    });
    setupFavoriteDrop();
    initSidebarTour().catch(error => Logger.error("Tour initialization failed:", error));

    // Add Chrome tab event listeners
    chrome.tabs.onCreated.addListener(handleTabCreated);
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        handleTabUpdate(tabId, changeInfo, tab);
        if (tab.windowId === currentWindow.id && (tab.pinned || changeInfo.pinned !== undefined) &&
            !isAudioOnlyTabChange(changeInfo)) updatePinnedFavicons();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        const snapshot = changes.nativeFavoriteSnapshot;
        const closed = records => JSON.stringify((records || []).filter(record => record.closed));
        if (changes.spaceFavorites || (snapshot && closed(snapshot.oldValue) !== closed(snapshot.newValue))) {
            updatePinnedFavicons();
        }
    });
    chrome.tabs.onRemoved.addListener(handleTabRemove);
    const refreshWindowTabs = async (_tabId, info) => {
        if (info.oldWindowId === currentWindow?.id) tabAudioEvents.forget(_tabId);
        if (info.newWindowId === currentWindow?.id || info.oldWindowId === currentWindow?.id) {
            await updatePinnedFavicons();
            await refreshActiveSpaceUI();
        }
    };
    chrome.tabs.onAttached.addListener(refreshWindowTabs);
    chrome.tabs.onDetached.addListener(refreshWindowTabs);
    chrome.tabs.onMoved.addListener((_tabId, info) => {
        if (info.windowId === currentWindow?.id) updatePinnedFavicons();
    });
    // Setup Quick Pin listener
    setupQuickPinListener(moveTabToSpace, moveTabToPinned,
        (space, tab) => unpinSelectedTabs(space.id, [{ tabId: tab.id }]),
        activeSpaceId, setActiveSpace, activatePinnedTabByURL);

    spaceSwitcher.addEventListener('mouseup', async (event) => {
        if (event.button !== MOUSE_BUTTON.BACK && event.button !== MOUSE_BUTTON.FORWARD) {
            return;
        }

        event.preventDefault();
        const space = spaceAtOffset(event.button === MOUSE_BUTTON.BACK ? -1 : 1);
        if (space) await setActiveSpace(space.id);
    });

    spaceSwipe = setupSpaceSwipe(document.getElementById('sidebar-container'), {
        getSpace: spaceAtOffset,
        canSwipe: () => !isDraggingTab && !draggedSpaceSwitcherButton && !spaceDragPreview &&
            pendingMutationCount === 0 && !editorSessions.isActive(),
        activate: spaceId => setActiveSpace(spaceId, true, { source: 'swipe' }),
        onError: error => Logger.warn('Could not switch spaces with a swipe:', error),
    });
});

const spaceSaveQueue = new SpacePatchQueue(
    (before, after, condition) => spaceRequest('patch', { before, after, ...condition }),
    async error => {
        const current = await spaceRequest('get');
        await adoptStoredSpaces(current);
        showSpaceStoreError(error);
        return current;
    }
);
let pendingSpaceSaves = Promise.resolve();
let pendingSaveCount = 0;
let sidebarReady = false;
let editorSessions;
const refreshCoordinator = new RefreshCoordinator({
    readSpaces: async () => {
        await pendingSpaceSaves;
        return spaceRequest('get');
    },
    adoptSpaces: next => adoptStoredSpaces(next, { render: false }),
    render: async () => {
        await activateSpaceInDOM(activeSpaceId, spaces, updateSpaceSwitcher);
        return refreshActiveSpaceUI();
    },
    isBusy: () => !sidebarReady || isDraggingTab || openingBookmark() || pendingSaveCount > 0 || pendingMutationCount > 0 || editorSessions?.isActive(),
    onError: error => Logger.warn('Could not refresh external changes:', error)
});
editorSessions = new EditSessionRegistry(() => refreshCoordinator.schedule());

async function adoptStoredSpaces(next, { render = true } = {}) {
    if (editorSessions.isActive()) {
        refreshCoordinator.invalidateSpaces();
        return { needsRender: false, completed: false };
    }
    if (render && pendingMutationCount > 0) {
        render = false;
        refreshCoordinator.invalidateSpaces();
    }
    const projection = list => JSON.stringify(list.map(({ id, name, color, bookmarkFolderId, spaceBookmarks, temporaryTabs }) =>
        ({ id, name, color, bookmarkFolderId, spaceBookmarks, temporaryTabs })));
    const needsRender = projection(spaces) !== projection(next);
    const old = spaces;
    const previousActiveOwnerId = ownerOf(old, activeChromeTabId)?.id ?? activeOwnerBeforeReplacement;
    const oldMetadata = new Map(old.map(s => [s.id, { name: s.name, color: s.color }]));
    spaces = next.map(space => {
        const existing = old.find(s => s.id === space.id);
        return existing ? Object.assign(existing, structuredClone(space)) : structuredClone(space);
    });
    spaceSaveQueue.reset(next);
    for (const space of old) {
        if (!spaces.some(s => s.id === space.id)) {
            const element = getSpaceElement(space.id);
            if (space.id === activeSpaceId) closeCleanPreview();
            disposeEditorsInElement(element);
            element?.remove();
        }
    }
    for (const space of spaces) {
        // Remove old projections immediately when another panel moves or closes a tab.
        // Newly added rows are rendered when the destination space is shown.
        const owned = new Set([...space.spaceBookmarks, ...space.temporaryTabs]);
        getSpaceElement(space.id)?.querySelectorAll('.tab[data-tab-id]').forEach(element => {
            if (!owned.has(Number(element.dataset.tabId))) {
                disposeEditorsInElement(element);
                element.remove();
            }
        });
        const previous = oldMetadata.get(space.id);
        if (!previous || previous.name !== space.name || previous.color !== space.color) {
            const element = getSpaceElement(space.id);
            if (space.id === activeSpaceId) closeCleanPreview();
            disposeEditorsInElement(element);
            element?.remove();
            createSpaceElement(space);
        }
    }
    updateDeleteSpaceButtons();
    const activeOwner = ownerOf(spaces, activeChromeTabId);
    if (activeOwner) activeOwnerBeforeReplacement = undefined;
    if (!spaces.some(s => s.id === activeSpaceId)) {
        spaceSwipe?.cancel();
        removalMotion.clear();
        activeSpaceId = spaces[0]?.id;
    } else if (!previousActiveOwnerId || previousActiveOwnerId === activeSpaceId) {
        // Follow the foreground tab when its ownership first arrives or changes.
        if (activeOwner && activeOwner.id !== activeSpaceId) {
            spaceSwipe?.cancel();
            closeCleanPreview();
            previousSpaceId = activeSpaceId;
            removalMotion.clear();
            activeSpaceId = activeOwner.id;
            clearTabSelection();
        }
    }
    if (needsRender && render) {
        await activateSpaceInDOM(activeSpaceId, spaces, updateSpaceSwitcher);
        await refreshActiveSpaceUI();
    }
    return { needsRender, completed: true };
}

async function initSidebar() {
    let receivedOverrides = false;
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !(changes.colorOverrides || changes[APPEARANCE_THEME_KEY])) return;
        if (changes.colorOverrides) {
            receivedOverrides = true;
            setSpaceColorOverrides(changes.colorOverrides.newValue);
        }
        if (changes[APPEARANCE_THEME_KEY]) {
            document.documentElement.dataset.appearance = changes[APPEARANCE_THEME_KEY].newValue || 'dark';
        }
        spaceSwipe?.cancel();
        const active = spaces.find(space => space.id === activeSpaceId);
        applySpaceColor(active?.color, { refresh: true });
    });
    const settings = await Utils.getSettings();
    if (!receivedOverrides) setSpaceColorOverrides(settings.colorOverrides);
    defaultSpaceName = settings.defaultSpaceName || 'Home';
    showAllOpenTabsInCollapsedFolders = Boolean(settings.showAllOpenTabsInCollapsedFolders);
    currentWindow = await chrome.windows.getCurrent({ populate: false });
    chrome.tabs.onActivated.addListener(info => {
        if (info.windowId !== currentWindow.id) return;
        activeChromeTabId = info.tabId;
        activeOwnerBeforeReplacement = undefined;
        if (sidebarReady) handleTabActivated(info.tabId).catch(Logger.error);
    });
    chrome.tabs.onReplaced.addListener((added, removed) => {
        if (activeChromeTabId !== removed) return;
        activeOwnerBeforeReplacement ??= ownerOf(spaces, removed)?.id;
        activeChromeTabId = added;
        if (selectedTabIds.delete(removed)) {
            selectedTabIds.add(added);
            selectionRevision++;
        }
        if (selectionAnchorTabId === removed) selectionAnchorTabId = added;
        tabAudioEvents.forget(removed);
        refreshCoordinator.invalidateSpaces();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.spaces) scheduleStoredSpacesRefresh();
    });
    await setupFavoriteHintDismissal();
    try {
        const theme = await getAppearanceTheme(currentWindow.id);
        document.documentElement.dataset.appearance ??= theme;
    } catch (error) {
        Logger.error('Could not load appearance', error);
    }
    if (__PRISMARC_INCLUDE_CALENDAR__ && !currentWindow.incognito) {
        calendarPreview = new CalendarPreview(pinnedFavicons, async (url, reuse = false) => {
            if (reuse) {
                const page = url.split('?')[0];
                const tabs = await chrome.tabs.query({ windowId: currentWindow.id });
                const existing = tabs.find(tab => (tab.pendingUrl || tab.url)?.split('?')[0] === page);
                if (existing) {
                    const update = { active: true };
                    if (url !== page && (existing.pendingUrl || existing.url) !== url) update.url = url;
                    return chrome.tabs.update(existing.id, update);
                }
            }
            return chrome.tabs.create({ windowId: currentWindow.id, url });
        });
    }
    spaces = await spaceRequest('get');
    spaceSaveQueue.reset(spaces);
    const allTabs = await chrome.tabs.query({});
    await Utils.prunePinnedTabStates(allTabs.map(t => t.id));
    // Restore bookmark bindings using only this space's owned tabs.
    for (const space of spaces) {
        try {
            const folder = await getSpaceBookmarkFolder(space);
            const bound = await BookmarkUtils.matchTabsWithBookmarks(folder, space.id,
                null, Utils.setPinnedTabState.bind(Utils), null, Utils.getPinnedUrlKey.bind(Utils), currentWindow.id);
            const previousPins = space.spaceBookmarks;
            const windowTabIds = new Set(allTabs.filter(t => t.windowId === currentWindow.id).map(t => t.id));
            space.spaceBookmarks = [...new Set([...previousPins.filter(id => !windowTabIds.has(id)), ...bound])];
            space.temporaryTabs = [...new Set([...space.temporaryTabs, ...previousPins])].filter(id => !space.spaceBookmarks.includes(id));
            for (const id of previousPins) if (!space.spaceBookmarks.includes(id)) await Utils.removePinnedTabState(id);
        } catch (error) {
            Logger.warn('Space bookmark association needs recovery:', space.id, error);
        }
        createSpaceElement(space);
    }
    await saveSpaces();
    const [activeTab] = await chrome.tabs.query({ active: true, windowId: currentWindow.id });
    activeChromeTabId ??= activeTab?.id;
    const startupTabId = activeChromeTabId;
    const windowId = currentWindow.id;
    const selectedSpace = async () => (await chrome.storage.session.get('activeSpaces')).activeSpaces?.[windowId];
    let spaceId = await selectedSpace();
    if (!spaces.some(space => space.id === spaceId)) {
        const favoriteSpace = activeTab?.pinned && activeTab.id === activeChromeTabId ? await findFavoriteSpace(activeTab.id) : null;
        spaceId = ownerOf(spaces, activeChromeTabId)?.id || favoriteSpace || spaces[0]?.id;
        await spaceRequest('activate', { windowId, spaceId, onlyIfUnset: true });
        spaceId = await selectedSpace();
    }
    await setActiveSpace(spaceId, false, { persistSelection: false });
    previousSpaceId = activeSpaceId;
    setupDOMElements(createNewSpace);
    sidebarReady = true;
    refreshCoordinator.schedule();
    if (activeChromeTabId != null && activeChromeTabId !== startupTabId) {
        handleTabActivated(activeChromeTabId).catch(Logger.error);
    }
    await offerTabGroupImport();
}
function scheduleStoredSpacesRefresh() {
    refreshCoordinator.invalidateSpaces();
}

async function offerTabGroupImport() {
    const { tabGroupImportDismissed } = await chrome.storage.local.get('tabGroupImportDismissed');
    if (tabGroupImportDismissed) return;
    const groups = await chrome.tabGroups.query({ windowId: currentWindow.id });
    if (!groups.length) return;
    const notice = document.createElement('div');
    notice.className = 'tab-group-import';
    const text = document.createElement('p');
    text.textContent = 'Create spaces from your existing Chrome tab groups? Your groups will stay unchanged.';
    const actions = document.createElement('div');
    actions.className = 'tab-group-import-actions';
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = 'sidebar-text-action sidebar-text-action-primary';
    accept.textContent = 'Create spaces';
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'sidebar-text-action';
    dismiss.textContent = 'No thanks';
    accept.onclick = async () => {
        accept.disabled = true;
        try {
            await pendingSpaceSaves;
            await adoptStoredSpaces(await spaceRequest('import', { windowId: currentWindow.id }));
            notice.remove();
        } catch (error) { accept.disabled = false; Logger.error('Import failed', error); }
    };
    dismiss.onclick = async () => {
        await chrome.storage.local.set({ tabGroupImportDismissed: true });
        notice.remove();
    };
    actions.append(accept, dismiss);
    notice.append(text, actions);
    document.getElementById('sidebar-container').prepend(notice);
}

async function getOwnedTabs(spaceId) {
    const space = spaces.find(s => s.id === spaceId);
    return selectWindowSpaceTabs(space, await chrome.tabs.query({ windowId: currentWindow.id }), currentWindow.id);
}

function createSpaceElement(space) {
    Logger.log('Creating space element for:', space.id);
    const spaceElement = spaceTemplate.content.cloneNode(true);
    const spaceContainer = spaceElement.querySelector('.space');
    spaceContainer.dataset.spaceId = space.id;
    spaceContainer.style.display = space.id === activeSpaceId ? 'flex' : 'none';
    spaceContainer.dataset.spaceUuid = space.id;
    const closeOptions = setupSpaceOptions(spaceElement.querySelector('.space-options-container'));

    const colorSelect = spaceElement.getElementById('spaceColorSelect');
    colorSelect.value = paletteName(space.color);
    setupSpaceColorPicker(colorSelect, spaceElement.getElementById('spaceOptionColorSwatch'));
    colorSelect.addEventListener('change', async () => {
        space.color = colorSelect.value;
        if (space.id === activeSpaceId) applySpaceColor(space.color);
        saveSpaces();
        await updateSpaceSwitcher();
    });

    const nameInput = spaceElement.querySelector('.space-name');
    const heading = spaceElement.querySelector('.space-toggle-chevron');
    const title = heading.querySelector('.space-title');
    nameInput.value = space.name;
    title.textContent = space.name;
    let spaceEditSession;
    spaceElement.querySelector('.rename-space-btn').addEventListener('click', () => {
        if (spaceEditSession) return;
        closeOptions();
        spaceEditSession = editorSessions.begin('space', space.id);
        heading.hidden = true;
        nameInput.hidden = false;
        nameInput.focus();
        nameInput.select();
    });
    nameInput.addEventListener('keydown', event => {
        if (event.key !== 'Escape' && event.key !== 'Enter') return;
        event.preventDefault();
        if (event.key === 'Escape') nameInput.value = space.name;
        nameInput.blur();
        heading.focus();
    });
    nameInput.addEventListener('blur', async () => {
        const session = spaceEditSession;
        const name = nameInput.value.trim() || space.name;
        nameInput.hidden = true;
        heading.hidden = false;
        try {
            await editorSessions.complete(session, async () => {
                if (name === space.name) return;
                const folder = await getSpaceBookmarkFolder(space);
                await chrome.bookmarks.update(folder.id, { title: name });
                await LocalStorage.updateSpaceRegistryEntry(folder.id, { name });
                space.name = name;
                await saveSpaces();
                await updateSpaceSwitcher();
            });
        } catch (error) {
            alert(error.message);
        } finally {
            nameInput.value = space.name;
            title.textContent = space.name;
            spaceEditSession = null;
        }
    });

    const pinnedSection = spaceContainer.querySelector('.pinned-tabs');
    pinnedSection.id = `pinned-bookmarks-${space.id}`;
    heading.setAttribute('aria-controls', pinnedSection.id);
    setPinnedSectionCollapsed(spaceContainer, localStorage.getItem(`space-${space.id}-pinned-collapsed`) === 'true', false);
    heading.addEventListener('click', () => setPinnedSectionCollapsed(spaceContainer, !pinnedSection.hidden));

    // Set up containers
    const pinnedContainer = spaceElement.querySelector('[data-tab-type="pinned"]');
    const tempContainer = spaceElement.querySelector('[data-tab-type="temporary"]');
    const placeholderContainer = spaceElement.querySelector('.placeholder-container');

    // Set up drag and drop
    setupDragAndDrop(pinnedContainer, tempContainer);

    // Set up drag and drop for placeholder container to make entire placeholder area droppable
    if (placeholderContainer) {
        setupPlaceholderDragAndDrop(placeholderContainer, pinnedContainer);
    }

    setupCleanPreview(spaceContainer, currentWindow.id);
    setupCleanArchiveControls(spaceContainer);

    // Set up options menu
    const newFolderBtn = spaceElement.querySelector('.new-folder-btn');
    const deleteSpaceBtn = spaceElement.querySelector('.delete-space-btn');
    const settingsBtn = spaceElement.querySelector('.settings-btn');
    const shortcutsBtn = spaceElement.querySelector('.keyboard-shortcuts-btn');

    newFolderBtn.addEventListener('click', () => {
        closeOptions();
        createNewFolder(spaceContainer);
    });

    updateDeleteSpaceButton(deleteSpaceBtn, space.id === resolveDefaultSpace(spaces, defaultSpaceName)?.id);
    deleteSpaceBtn.addEventListener('click', async () => {
        if (space.id === resolveDefaultSpace(spaces, defaultSpaceName)?.id) return;
        closeOptions();
        let message;
        try {
            const folder = await getSpaceBookmarkFolder(space);
            const count = countBookmarks((await chrome.bookmarks.getSubTree(folder.id))[0]);
            message = `Delete "${space.name}"? This deletes its bookmark folder (${count} ${count === 1 ? 'bookmark' : 'bookmarks'}) and closes its tabs.`;
        } catch (error) {
            message = `Delete "${space.name}"? Its bookmark folder could not be read. ${error.message}`;
        }
        if (confirm(message)) {
            try {
                await deleteSpace(space.id);
            } catch (error) {
                alert(error.message);
            }
        }
    });

    settingsBtn.addEventListener('click', () => {
        closeOptions();
        chrome.runtime.openOptionsPage();
    });
    shortcutsBtn.addEventListener('click', async () => {
        closeOptions();
        try {
            await openKeyboardShortcuts(currentWindow.id);
        } catch (error) {
            Logger.warn('Could not open keyboard shortcut settings:', error);
            alert(KEYBOARD_SHORTCUTS_ERROR);
        }
    });

    // Load tabs
    loadTabs(space, pinnedContainer, tempContainer).then(() => {
        // Update placeholders after loading tabs (ensure this happens after all async operations)
        updatePinnedSectionPlaceholders();
    });

    const popup = spaceElement.querySelector('.archived-tabs-popup');
    const archiveButton = spaceElement.getElementById('archive-button');
    const spaceContent = spaceElement.querySelector('.space-content');

    spaceElement.querySelector('.capture-element-button').addEventListener('click', event => {
        // Release pointer focus so Escape cannot leave a focus ring on the button.
        if (event.detail > 0) event.currentTarget.blur();
        chrome.runtime.sendMessage({ action: 'startElementCapture', windowId: currentWindow.id }).catch(Logger.error);
    });
    archiveButton.addEventListener('click', (e) => {
        closeCleanPreview();
        e.stopPropagation(); // Prevent closing immediately if clicking outside logic exists
        removalMotion.clear();
        const open = popup.classList.toggle('visible');
        spaceContent.classList.toggle('hidden', open);
        if (open) showArchivedTabsPopup(popup).catch(Logger.error);
    });

    // Add to DOM
    spacesList.appendChild(spaceElement);

    // Set up settings button to open extension options
    const settingsButton = spaceElement.querySelector('#space-settings');
    if (settingsButton) {
        settingsButton.addEventListener('click', () => {
            if (chrome && chrome.runtime && chrome.runtime.openOptionsPage) {
                chrome.runtime.openOptionsPage();
            }
        });
    }
}

async function moveSpaceFolderBefore(space, nextSpace) {
    try {
        const arcifyFolder = await getSidebarBookmarkRoot();
        const children = await chrome.bookmarks.getChildren(arcifyFolder.id);
        if (!children.some(node => node.id === space.bookmarkFolderId)) return;
        const nextIndex = children.findIndex(node => node.id === nextSpace?.bookmarkFolderId);
        const index = nextIndex < 0 ? children.length : nextIndex;
        await chrome.bookmarks.move(space.bookmarkFolderId, { parentId: arcifyFolder.id, index });
    } catch (error) {
        showSpaceStoreError(error, 'bookmark_folder_unavailable');
        Logger.warn('Could not reorder space folder:', error);
    }
}

function clearSpaceSwitcherDropPlaceholders() {
    const buttons = spaceSwitcher.querySelectorAll('button');
    buttons.forEach(button => {
        button.classList.remove('drag-over-placeholder-before', 'drag-over-placeholder-after');
    });
}

const SPACE_DRAG_DWELL_MS = 450;
let spaceDragHover = null;
let spaceDragPreview = null;

function clearSpaceDragHover() {
    if (!spaceDragHover) return;
    clearTimeout(spaceDragHover.timer);
    spaceDragHover.button.classList.remove('space-drag-hover');
    spaceDragHover = null;
}

function endSpaceDragPreview() {
    clearSpaceDragHover();
    if (!spaceDragPreview) return;
    const { element, origin } = spaceDragPreview;
    element.classList.remove('space-drag-preview');
    element.style.display = element.dataset.spaceId === activeSpaceId ? 'flex' : 'none';
    origin.style.display = origin.dataset.spaceId === activeSpaceId ? 'flex' : 'none';
    spaceSwitcher.querySelector('.space-drag-destination')?.classList.remove('space-drag-destination');
    spaceDragPreview = null;
    const activeSpace = spaces.find(space => space.id === activeSpaceId);
    if (activeSpace) applySpaceColor(activeSpace.color);
    updatePinnedFavicons();
}

async function showSpaceDragPreview(hover) {
    const { button } = hover;
    const spaceId = button.dataset.spaceId;
    if (spaceId === activeSpaceId) {
        endSpaceDragPreview();
        return;
    }
    const space = spaces.find(item => item.id === spaceId);
    const element = getSpaceElement(spaceId);
    const origin = getSpaceElement(activeSpaceId);
    if (!space || !element || !origin) return;
    const { pinned, temp } = getContainers(element);
    if (await loadTabs(space, pinned, temp, { force: true }) === false) return;
    if (spaceDragHover !== hover || !button.isConnected || !element.isConnected || !isDraggingTab) return;
    endSpaceDragPreview();
    updatePinnedSectionPlaceholders(element);
    origin.style.display = 'none';
    element.style.display = 'flex';
    element.classList.add('space-drag-preview');
    button.classList.add('space-drag-destination');
    spaceDragPreview = { element, origin };
    applySpaceColor(space.color);
    await updatePinnedFavicons();
}

function handleSpaceSwitcherDragOver(e) {
    if (!document.querySelector('.dragging-switcher')) {
        const button = e.target.closest('button[data-space-id]');
        if (spaceDragHover?.button !== button) clearSpaceDragHover();
        if (!tabDragPreview.rows[0]?.classList.contains('tab') || tabDragPreview.cancelled || !button ||
            spaceDragHover || button.dataset.spaceId === (spaceDragPreview?.element.dataset.spaceId || activeSpaceId)) return;
        const hover = { button, timer: null };
        spaceDragHover = hover;
        button.classList.add('space-drag-hover');
        hover.timer = setTimeout(() => {
            showSpaceDragPreview(hover).catch(error => Logger.warn('Could not preview drag destination:', error));
        }, SPACE_DRAG_DWELL_MS);
        return;
    }
    e.preventDefault();

    const afterElement = getDragAfterElementSwitcher(spaceSwitcher, e.clientX);
    clearSpaceSwitcherDropPlaceholders();

    if (afterElement) {
        afterElement.classList.add('drag-over-placeholder-before');
    } else {
        const lastElement = spaceSwitcher.querySelector('button:not(.dragging-switcher):last-of-type');
        if (lastElement) {
            lastElement.classList.add('drag-over-placeholder-after');
        }
    }
}

function handleSpaceSwitcherDragLeave(e) {
    if (spaceDragHover && !spaceDragHover.button.contains(e.relatedTarget)) clearSpaceDragHover();
    if (e.target === spaceSwitcher) {
        clearSpaceSwitcherDropPlaceholders();
    }
}

async function handleSpaceSwitcherDrop(e) {
    e.preventDefault();
    const afterElement = getDragAfterElementSwitcher(spaceSwitcher, e.clientX);
    clearSpaceSwitcherDropPlaceholders();

    if (draggedSpaceSwitcherButton) {
        const draggedSpaceId = draggedSpaceSwitcherButton.dataset.spaceId;
        const targetSpaceId = afterElement?.dataset.spaceId;
        const originalIndex = spaces.findIndex(space => space.id === draggedSpaceId);
        if (originalIndex === -1) return;

        const [draggedSpace] = spaces.splice(originalIndex, 1);
        const targetIndex = targetSpaceId
            ? spaces.findIndex(space => space.id === targetSpaceId)
            : -1;
        const newIndex = targetIndex >= 0 ? targetIndex : spaces.length;

        spaces.splice(newIndex, 0, draggedSpace);
        await moveSpaceFolderBefore(draggedSpace, spaces[newIndex + 1]);
        saveSpaces();
        await updateSpaceSwitcher();
    }
    draggedSpaceSwitcherButton = null;
}

addDragListener(spaceSwitcher, 'dragover', handleSpaceSwitcherDragOver);
addDragListener(spaceSwitcher, 'dragleave', handleSpaceSwitcherDragLeave);
addDragListener(spaceSwitcher, 'drop', handleSpaceSwitcherDrop);

function updateDeleteSpaceButton(button, isDefault) {
    button.disabled = isDefault;
    button.title = isDefault ? 'Default Space' : '';
}

function updateDeleteSpaceButtons() {
    const mainId = resolveDefaultSpace(spaces, defaultSpaceName)?.id;
    for (const panel of spacesList.querySelectorAll('.space')) {
        updateDeleteSpaceButton(panel.querySelector('.delete-space-btn'), panel.dataset.spaceId === mainId);
    }
}

async function updateSpaceSwitcher() {
    updateDeleteSpaceButtons();
    Logger.log('Updating space switcher...');
    spaceSwitcher.innerHTML = '';


    spaces.forEach(space => {
        const button = document.createElement('button');
        button.textContent = space.name;
        button.dataset.spaceId = space.id; // Store space ID
        button.classList.toggle('active', space.id === activeSpaceId);
        button.draggable = true; // Make the button draggable

        button.addEventListener('click', async () => {
            if (button.classList.contains('dragging-switcher')) return;

            Logger.log("clicked for active", space);
            await setActiveSpace(space.id);
        });

        // --- Drag Event Listeners for Buttons ---
        addDragListener(button, 'dragstart', (e) => {
            removalMotion.clear();
            draggedSpaceSwitcherButton = button;
            // Use a specific class to avoid conflicts with tab dragging
            setTimeout(() => button.classList.add('dragging-switcher'), 0);
            e.dataTransfer.effectAllowed = 'move';
            // Optional: Set drag data if needed elsewhere, though not strictly necessary for reordering within the same list
            // e.dataTransfer.setData('text/plain', space.id);
        });

        addDragListener(button, 'dragend', () => {
            // Clean up placeholders and dragging class on drag end (cancel/drop outside)
            const buttons = spaceSwitcher.querySelectorAll('button');
            buttons.forEach(btn => {
                btn.classList.remove('drag-over-placeholder-before', 'drag-over-placeholder-after');
            });
            if (draggedSpaceSwitcherButton) {
                draggedSpaceSwitcherButton.classList.remove('dragging-switcher');
            }
            draggedSpaceSwitcherButton = null;
        });

        spaceSwitcher.appendChild(button);
    });

    // Inactive space from bookmarks
    const arcifyFolder = await getSidebarBookmarkRoot();
    const spaceFolders = await chrome.bookmarks.getChildren(arcifyFolder.id);
    spaceFolders.forEach(spaceFolder => {
        if (spaces.find(space => space.name == spaceFolder.title)) {
            return;
        } else {
            const button = document.createElement('button');
            button.textContent = spaceFolder.title;
            button.addEventListener('click', async () => {
                const newTab = await ChromeHelper.createNewTab();
                await createSpaceFromInactive(spaceFolder.title, newTab);
            });
            spaceSwitcher.appendChild(button);
        }
    });

    // const spaceFolder = spaceFolders.find(f => f.title === space.name);

}

// Wrapper functions that use the unified getDragAfterElement from domManager.js
function getDragAfterElementSwitcher(container, x) {
    return getDragAfterElement(container, x, {
        axis: 'x',
        selector: 'button:not(.dragging-switcher)'
    });
}

function getDragAfterElementTabs(container, y) {
    return getDragAfterElement(container, y, {
        axis: 'y',
        selector: ':scope > .tab:not(.dragging):not(.multi-dragging), :scope > .folder:not(.dragging)',
        placeholderSelector: ':scope > .tab-placeholder'
    });
}


// Helper function to set up drag event listeners for tab elements
function setupTabDragHandlers(tabElement) {
    tabElement.addEventListener('mousedown', event => tabPointerDrag.prepare(event, tabElement));
    addDragListener(tabElement, 'dragstart', event => {
        if (pendingMutationCount > 0) {
            event.preventDefault();
            return;
        }
        removalMotion.clear();
        isDraggingTab = true;
        event.dataTransfer.setData('text/plain', tabElement.dataset.tabId || tabElement.dataset.url || '');
        event.dataTransfer.effectAllowed = 'move';
        const tabId = Number(tabElement.dataset.tabId);
        draggingTabIds = tabId
            ? getContextTabIds(getSelectableTabIds(), selectedTabIds, tabId)
            : [];
        const draggingElements = draggingTabIds.length > 1
            ? getOrderedTabElementsById(draggingTabIds)
            : [tabElement];
        draggingTabIds = draggingElements
            .map(element => Number(element.dataset.tabId))
            .filter(Boolean);
        pinnedFavicons.classList.toggle('favorite-drop-available', draggingTabIds.length > 0);
        draggingElements.forEach(element => element.classList.add('multi-dragging'));
        tabElement.classList.add('dragging');
        tabDragPreview.start(draggingElements);
    });

    addDragListener(tabElement, 'dragend', () => {
        tabDragPreview.end();
        pinnedFavicons.classList.remove('favorite-drop-available');
        if (!favoriteDropCommitting) clearFavoriteDropIndicators();
        if (!tabDropCommitting) {
            endSpaceDragPreview();
            restoreDragFolders();
        }
        hideAllDropIndicators();
        clearFolderOpenTimer();
        isDraggingTab = false;
        document.querySelectorAll('.dragging, .multi-dragging').forEach(element => element.classList.remove('dragging', 'multi-dragging'));
        draggingTabIds = [];
        refreshCoordinator.schedule();
    });
}

// Folders drag from their header and move as one bookmark.
function setupFolderDragHandlers(folderElement) {
    const folderHeader = folderElement.querySelector(':scope > .folder-header');
    addDragListener(folderHeader, 'dragstart', event => {
        if (event.target !== folderHeader) return;
        if (folderHeader.querySelector('.folder-name') === document.activeElement) {
            event.preventDefault();
            return;
        }
        removalMotion.clear();
        isDraggingTab = true;
        event.dataTransfer.setData('text/plain', folderElement.dataset.bookmarkId || '');
        event.dataTransfer.effectAllowed = 'move';
        folderElement.classList.add('dragging');
    });

    addDragListener(folderHeader, 'dragend', () => {
        isDraggingTab = false;
        folderElement.classList.remove('dragging');
        refreshCoordinator.schedule();
    });
}

// A tab dropped on a folder header goes inside it. A folder dropped there is placed
// beside it instead, and goes inside only when dropped into an open folder's content.
function getDropTargetFolderContent(target, draggingElement) {
    if (draggingElement.classList.contains('folder')) return target.closest('.folder-content');
    return target.closest('.folder')?.querySelector(':scope > .folder-content');
}

function isInvalidDrop(draggingElement, container, targetContainer) {
    const pinned = container.dataset.tabType === 'pinned';
    if (draggingElement.classList.contains('pinned-favicon') && !draggingElement.dataset.tabId) return true;
    if (draggingElement.classList.contains('folder')) return !pinned || draggingElement.contains(targetContainer);
    return !pinned && draggingElement.classList.contains('bookmark-only');
}

// Variables for folder auto-open functionality
let folderOpenTimer = null;
let currentHoveredFolder = null;
const dragOpenedFolders = new Set();
let folderOpenMotion = null;

function setFolderCollapsed(folderElement, collapsed, persist = true) {
    const content = folderElement.querySelector(':scope > .folder-content');
    folderElement.classList.toggle('collapsed', collapsed);
    content.classList.toggle('collapsed', collapsed);
    if (collapsed && folderOpenMotion && content.contains(folderOpenMotion.effect.target)) {
        folderOpenMotion.cancel();
        folderOpenMotion = null;
    }
    const toggle = folderElement.querySelector('.folder-toggle');
    toggle.classList.toggle('collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    syncCollapsedFolderTabs(folderElement);
    if (persist) {
        saveFolderCollapsed(folderElement.dataset.bookmarkId, collapsed)
            .catch(error => Logger.error('Could not save folder state', error));
    }
    return content;
}

function toggleFolderDisclosure(folderElement) {
    removalMotion.clear();
    const collapsed = !folderElement.classList.contains('collapsed');
    const content = setFolderCollapsed(folderElement, collapsed);
    if (collapsed || !window.matchMedia('(prefers-reduced-motion: no-preference)').matches) return;

    // Only direct disclosure clicks animate. Keep geometry and DOM attributes
    // unchanged by motion, and avoid stacking fades on nested content.
    folderOpenMotion?.cancel();
    const motion = content.animate([{ opacity: 0.76 }, { opacity: 1 }], { duration: 130, easing: 'ease-out' });
    folderOpenMotion = motion;
    motion.onfinish = () => {
        if (folderOpenMotion === motion) folderOpenMotion = null;
    };
}

function openFolder(folderElement) {
    if (folderElement.classList.contains('collapsed')) setFolderCollapsed(folderElement, false);
}

function restoreDragFolders() {
    for (const folder of dragOpenedFolders) {
        if (folder.isConnected) setFolderCollapsed(folder, true, false);
    }
    dragOpenedFolders.clear();
}

// Helper function to start auto-open timer for a folder
function startFolderOpenTimer(folderElement) {
    clearFolderOpenTimer(); // Clear any existing timer

    currentHoveredFolder = folderElement;
    folderOpenTimer = setTimeout(() => {
        if (currentHoveredFolder === folderElement && folderElement.classList.contains('collapsed')) {
            if (tabDragPreview.rows.length) {
                dragOpenedFolders.add(folderElement);
                setFolderCollapsed(folderElement, false, false);
            } else {
                openFolder(folderElement);
            }
        }
        folderOpenTimer = null;
        currentHoveredFolder = null;
    }, 250); // 750ms delay like macOS Finder
}

// Helper function to clear the folder auto-open timer
function clearFolderOpenTimer() {
    if (folderOpenTimer) {
        clearTimeout(folderOpenTimer);
        folderOpenTimer = null;
    }
    currentHoveredFolder = null;
}

async function setActiveSpace(spaceId, updateTab = true, { source, persistSelection = true } = {}) {
    const space = spaces.find(s => s.id === spaceId);
    // The drop owns the visible destination through its asynchronous save.
    if (!space || (tabDropCommitting && source !== 'drop')) return;
    if (source !== 'swipe') spaceSwipe?.cancel();
    const spaceChanged = activeSpaceId !== spaceId;
    if (spaceChanged) {
        removalMotion.clear();
        if (isDraggingTab) tabPointerDrag.cancel();
    }
    if (activeSpaceId && activeSpaceId !== spaceId) {
        previousSpaceId = activeSpaceId;
        const activeEditor = document.activeElement?.closest?.(`[data-space-id="${activeSpaceId}"]`);
        if (activeEditor) document.activeElement.blur();
        editorSessions.dispose('folder-pending', activeSpaceId);
    }
    activeSpaceId = spaceId;
    if (spaceChanged) {
        closeCleanPreview();
        clearTabSelection();
    }
    await pendingSpaceSaves;
    if (activeSpaceId !== spaceId) return;
    if (persistSelection) await spaceRequest('activate', { windowId: currentWindow.id, spaceId });
    if (activeSpaceId !== spaceId) return;
    await activateSpaceInDOM(spaceId, spaces, updateSpaceSwitcher);
    await refreshActiveSpaceUI();
    if (updateTab) {
        const tabs = (await getOwnedTabs(spaceId)).filter(t => t.windowId === currentWindow.id);
        if (activeSpaceId !== spaceId) return;
        const tab = tabs.find(t => t.id === space.lastTab) || tabs[tabs.length - 1];
        if (tab) {
            await chrome.tabs.update(tab.id, { active: true });
            activateTabInDOM(tab.id);
        }
    }
}

function createSpaceFromInactive(spaceName, tabToMove) {
    return withSpacePinMoves(() => createSpaceFromInactiveAndMove(spaceName, tabToMove));
}

async function createSpaceFromInactiveAndMove(spaceName, tabToMove) {
    Logger.log(`Creating inactive space "${spaceName}" with tab:`, tabToMove);
    isCreatingSpace = true;
    try {
        const arcifyFolder = await getSidebarBookmarkRoot();
        const spaceFolders = await chrome.bookmarks.getChildren(arcifyFolder.id);
        const spaceFolder = spaceFolders.find(f => f.title === spaceName);

        if (!spaceFolder) {
            Logger.error(`Bookmark folder for inactive space "${spaceName}" not found.`);
            return;
        }

        const oldSpace = spaces.find(s =>
            s.temporaryTabs.includes(tabToMove.id) || s.spaceBookmarks.includes(tabToMove.id)
        );
        const isPinned = !!oldSpace?.spaceBookmarks.includes(tabToMove.id);
        let movedTabIds = [tabToMove.id];
        if (isPinned) {
            const binding = await Utils.getPinnedTabState(tabToMove.id);
            const bookmark = await getSpaceBookmarkById(oldSpace, binding?.bookmarkId);
            if (!bookmark) throw new Error('The favorite binding is no longer valid for this space.');
            movedTabIds = await getTabsBoundToBookmark(oldSpace, bookmark.id);
            await chrome.bookmarks.move(bookmark.id, { parentId: spaceFolder.id });
        }

        const spaceColor = await Utils.getSpaceColor(spaceName, null);

        const registryEntry = await LocalStorage.getOrCreateSpaceRegistryEntry(spaceFolder.id, {
            name: spaceName,
            color: spaceColor || DEFAULT_SPACE_COLOR,
        });

        const space = {
            id: registryEntry.spaceUuid,
            spaceUuid: registryEntry?.spaceUuid ?? Utils.generateUUID(),
            bookmarkFolderId: spaceFolder.id,
            uuid: registryEntry?.spaceUuid ?? Utils.generateUUID(),
            name: spaceName,
            color: spaceColor || registryEntry.color || DEFAULT_SPACE_COLOR,
            spaceBookmarks: isPinned ? movedTabIds : [],
            temporaryTabs: isPinned ? [] : [tabToMove.id],
            lastTab: tabToMove.id,
        };

        // Remove the moved tab from its old space
        if (oldSpace) {
            oldSpace.temporaryTabs = oldSpace.temporaryTabs.filter(id => !movedTabIds.includes(id));
            oldSpace.spaceBookmarks = oldSpace.spaceBookmarks.filter(id => !movedTabIds.includes(id));
        }

        // Remove the tab's DOM element from the old space's UI
        const tabElementToRemove = document.querySelector(`.tab[data-tab-id="${tabToMove.id}"]`);
        if (tabElementToRemove) {
            tabElementToRemove.remove();
        }

        spaces.push(space);
        await saveSpaces();
        createSpaceElement(space);
        await setActiveSpace(space.id);
        updateSpaceSwitcher();
    } catch (error) {
        showSpaceStoreError(error, 'bookmark_folder_unavailable');
        Logger.error(`Error creating space from inactive bookmark:`, error);
    } finally {
        isCreatingSpace = false;
    }
}

function saveSpaces(condition) {
    pendingSaveCount++;
    const run = spaceSaveQueue.submit(spaces, condition);
    pendingSpaceSaves = run.catch(error => Logger.error('Saving spaces failed', error)).finally(() => {
        pendingSaveCount--;
        refreshCoordinator.schedule();
    });
    return run;
}

async function moveTabToPinned(space, tab, refresh = true) {
    space = spaces.find(s => s.id === space.id);
    if (!space) return;
    const spaceFolder = await getSpaceBookmarkFolder(space);
    const page = bookmarkPageForTab(tab);
    if (!page) throw new Error('The tab has no page to pin.');
    const created = await chrome.bookmarks.create({ parentId: spaceFolder.id, ...page });
    const bookmarkIdToStore = created.id;

    // Track the original pinned URL for Arc-like "Back to Pinned URL" behavior.
    await Utils.setPinnedTabState(tab.id, { pinnedUrl: page.url, bookmarkId: bookmarkIdToStore });

    space.temporaryTabs = space.temporaryTabs.filter(id => id !== tab.id);
    if (!space.spaceBookmarks.includes(tab.id)) {
        space.spaceBookmarks.push(tab.id);
    }

    // Update placeholders after moving tab to pinned
    updatePinnedSectionPlaceholders();

    // Persist extension ordering after membership changes.
    await persistSpaceTabOrder(space.id, { source: 'arcify', movedTabId: tab.id });
    if (refresh) await refreshActiveSpaceUI();
}

async function requestPinRemoval(spaceId, bookmarkId, tabId) {
    const result = await chrome.runtime.sendMessage({ type: 'spaceStore', action: 'removeSavedPin',
        spaceId, bookmarkId, tabId, windowId: currentWindow.id });
    if (!result?.success) throw new Error(result?.error || 'The bookmark could not be removed.');
    return result;
}

function preserveUndoTabOrder(removed, originalPositions) {
    return removed.relatedTabs.map(tab => ({ ...tab, index: originalPositions.get(tab.id) ?? tab.index }));
}

async function moveTabToTemp(space, tab, { temporaryDisplayOrder = null, inverted = false, refresh = true, offerUndo = true } = {}) {
    const binding = await Utils.getPinnedTabState(tab.id);
    if (!binding?.bookmarkId) return;
    await pendingSpaceSaves;
    const { removed, spaces: savedSpaces } = await requestPinRemoval(space.id, binding.bookmarkId, tab.id);
    if (!removed) return;
    if (offerUndo) offerFavoritesUndo([removed]);
    await adoptStoredSpaces(savedSpaces, { render: false });
    const current = spaces.find(item => item.id === space.id);
    if (temporaryDisplayOrder && current?.temporaryTabs.includes(tab.id)) {
        current.temporaryTabs = mergeCapturedTemporaryOrder(current.temporaryTabs, temporaryDisplayOrder, inverted);
        await persistSpaceTabOrder(current.id, { source: 'arcify', movedTabId: tab.id });
    }
    if (refresh) await refreshActiveSpaceUI();
    return removed;
}

function offerFavoritesUndo(removedFavorites) {
    if (removedFavorites.length) {
        showUndoToast(removedFavorites.length === 1 ? 'Favorite removed.' : `${removedFavorites.length} favorites removed.`, async () => {
            removalMotion.clear();
            await restoreSpacePinBatch(removedFavorites, bindings => spaceRequest('restoreFavoriteTabs', { bindings }));
            scheduleBookmarkRefresh();
        });
    }
}

async function getSelectedTabInSpace(tabId, spaceId) {
    const tab = await getLiveTab(tabId);
    if (!tab || tab.windowId !== currentWindow.id || tab.pinned) return null;
    const liveSpaces = await spaceRequest('get', { discoverBookmarks: false });
    return ownerOf(liveSpaces, tabId)?.id === spaceId ? tab : null;
}

async function pinSelectedTabs(tabIds, spaceId) {
    clearTabSelection();
    for (const tabId of tabIds) {
        const space = ownerOf(spaces, tabId);
        if (!space || space.spaceBookmarks.includes(tabId)) continue;
        try {
            const tab = await getSelectedTabInSpace(tabId, spaceId);
            if (tab) await moveTabToPinned(space, tab, false);
        } catch (error) {
            Logger.warn(`Could not pin selected tab ${tabId}`, error);
        }
    }
    await refreshActiveSpaceUI();
}

async function unpinSelectedTabs(spaceId, pins) {
    const epoch = removalMotion.epoch;
    clearTabSelection();
    const marked = [];
    pendingMutationCount++;
    try {
        // Send the entire accepted action before any sidebar await. The worker
        // verifies the Space, window, and current pin bindings before deleting.
        const result = await chrome.runtime.sendMessage({ type: 'spaceStore', action: 'removeSavedPins',
            spaceId, pins, windowId: currentWindow.id });
        if (!result?.success) throw new Error(result?.error || 'The selected tabs could not be unpinned.');
        if (result.removedPins?.length) {
            offerFavoritesUndo(result.removedPins.map(({ removed }) => removed));
            await adoptStoredSpaces(result.spaces, { render: false });
            if (spaceId === activeSpaceId && epoch === removalMotion.epoch) {
                const ids = new Set(result.removedPins.map(({ bookmarkId }) => bookmarkId));
                const rows = getSpaceElement(spaceId)?.querySelectorAll('[data-tab-type="pinned"] .tab[data-bookmark-id]') || [];
                for (const row of rows) {
                    if (ids.has(row.dataset.bookmarkId)) {
                        marked.push(row);
                        confirmedExits.set(row, epoch);
                    }
                }
            }
        }
    } catch (error) {
        Logger.warn('Could not unpin selected tabs:', error);
    } finally {
        pendingMutationCount--;
        refreshCoordinator.schedule();
    }
    try {
        await refreshActiveSpaceUI();
    } finally {
        for (const row of marked) confirmedExits.delete(row);
    }
}

async function moveTabsToSpace(tabIds, spaceId, sourceSpaceId, focusTabId, initialTab = null) {
    clearTabSelection();
    const moved = initialTab ? [initialTab.id] : [];
    for (const tabId of tabIds) {
        const tab = await getSelectedTabInSpace(tabId, sourceSpaceId);
        if (!tab) continue;
        const source = spaces.find(space => space.id === sourceSpaceId);
        if (source?.spaceBookmarks.includes(tabId)) {
            const element = document.querySelector(`.tab[data-tab-id="${tabId}"]`);
            if (!element) continue;
            await moveFavoriteToSpace(tab, element, spaceId);
        } else {
            await moveTabToSpace(tabId, spaceId, false);
        }
        moved.push(tabId);
    }
    if (moved.length) {
        await setActiveSpace(spaceId, false);
        await Utils.focusTab(moved.includes(focusTabId) ? focusTabId : moved.at(-1));
    }
}

async function createInactiveSpaceWithTabs(spaceName, tabIds, sourceSpaceId, focusTabId) {
    for (const [index, tabId] of tabIds.entries()) {
        const tab = await getSelectedTabInSpace(tabId, sourceSpaceId);
        if (!tab) continue;
        clearTabSelection();
        await createSpaceFromInactive(spaceName, tab);
        const targetSpace = spaces.find(space => space.name === spaceName);
        if (targetSpace) await moveTabsToSpace(tabIds.slice(index + 1), targetSpace.id, sourceSpaceId, focusTabId, tab);
        return;
    }
}

let creatingFolderWithItems = false;

// A failed membership write can leave a new bookmark attached to a temporary
// tab. Roll it back only if both the saved state and worker still own that tab
// as temporary, and the bookmark and binding are still ours.
async function rollbackUnfiledTabs(spaceId, folderId, bindings) {
    if (!bindings.length) return;
    const [{ spaces: savedSpaces = [] }, workerSpaces] = await Promise.all([
        chrome.storage.local.get('spaces'),
        spaceRequest('get')
    ]);
    for (const { tabId, bookmarkId, previous } of bindings) {
        if (![savedSpaces, workerSpaces].every(list =>
            list.find(space => space.id === spaceId)?.temporaryTabs.includes(tabId))) continue;
        const current = await Utils.getPinnedTabState(tabId);
        if (current?.bookmarkId !== bookmarkId) continue;
        const [bookmark] = await chrome.bookmarks.get(bookmarkId).catch(() => []);
        if (bookmark?.parentId !== folderId) continue;
        await chrome.bookmarks.remove(bookmarkId);
        if (previous) await Utils.setPinnedTabState(tabId, previous);
        else await Utils.removePinnedTabState(tabId);
    }
    // Chrome refuses this removal if any bookmarks or folders remain inside.
    await chrome.bookmarks.remove(folderId).catch(() => {});
}

async function createFolderWithItems(spaceId, entries, clearMenuSelection) {
    const space = spaces.find(item => item.id === spaceId);
    if (creatingFolderWithItems || !space || space.id !== activeSpaceId) return;
    creatingFolderWithItems = true;
    pendingMutationCount++;
    try {
        const spaceFolder = await getSpaceBookmarkFolder(space);
        const selected = [];
        // Resolve the native identities before creating or moving any bookmarks.
        for (const { tabId, bookmarkId } of entries) {
            const tab = tabId == null ? null : await getSelectedTabInSpace(tabId, spaceId);
            if (tabId != null && !tab) continue;
            const stored = tab && await Utils.getPinnedTabState(tabId);
            const savedId = bookmarkId || stored?.bookmarkId;
            const bookmark = savedId && await getSpaceBookmarkById(space, savedId);
            const page = bookmarkPageForTab(tab);
            if ((savedId && !bookmark) || (!bookmark && (!page || space.spaceBookmarks.includes(tabId)))) {
                throw new Error('The selected item no longer has a valid bookmark or page. Refresh and retry.');
            }
            selected.push({ tab, stored, bookmark, page });
        }

        if (!selected.length) return;
        const itemParent = selected.length === 1 ? selected[0].bookmark?.parentId : undefined;
        const parentId = itemParent && await canCreateFolder(spaceFolder.id, itemParent) ? itemParent : spaceFolder.id;
        if (activeSpaceId !== spaceId) return;
        const folder = await createFolder(spaceFolder.id, parentId, 'New Folder');
        let membershipChanged = false;
        const newBindings = [];
        try {
            // A bookmark can back live tabs in several windows. Moving its native
            // ID within the same space also preserves those existing bindings.
            for (const { tab, stored, bookmark, page } of selected) {
                const saved = bookmark
                    ? await chrome.bookmarks.move(bookmark.id, { parentId: folder.id })
                    : await chrome.bookmarks.create({ parentId: folder.id, ...page });
                if (!tab) continue;
                try {
                    await Utils.setPinnedTabState(tab.id, { bookmarkId: saved.id, pinnedUrl: stored?.pinnedUrl || saved.url });
                } catch (error) {
                    if (!bookmark) await chrome.bookmarks.remove(saved.id).catch(() => {});
                    throw error;
                }
                if (!bookmark) newBindings.push({ tabId: tab.id, bookmarkId: saved.id, previous: stored });
                if (!space.spaceBookmarks.includes(tab.id)) {
                    space.temporaryTabs = space.temporaryTabs.filter(id => id !== tab.id);
                    space.spaceBookmarks.push(tab.id);
                    membershipChanged = true;
                }
            }
        } catch (error) {
            // Chrome refuses to remove a nonempty folder. Keep any completed moves.
            await chrome.bookmarks.remove(folder.id).catch(() => {});
            throw error;
        } finally {
            if (membershipChanged) {
                try {
                    await saveSpaces();
                } catch (error) {
                    await rollbackUnfiledTabs(spaceId, folder.id, newBindings)
                        .catch(rollbackError => Logger.warn('Could not recover unfinished folder items:', rollbackError));
                    throw error;
                }
            }
        }

        if (selected.length > 1) clearMenuSelection();
        await saveFolderCollapsed(folder.id, false);
        if (activeSpaceId !== spaceId) return;
        await refreshActiveSpaceUI({ force: true });
        if (activeSpaceId !== spaceId) return;

        const spaceElement = getSpaceElement(spaceId);
        const folderElement = spaceElement?.querySelector(`.folder[data-bookmark-id="${folder.id}"]`);
        if (!folderElement) return;
        setPinnedSectionCollapsed(spaceElement, false);
        for (let parent = folderElement.parentElement.closest('.folder'); parent; parent = parent.parentElement.closest('.folder')) {
            openFolder(parent);
        }
        folderNameEditors.get(folderElement)?.();
    } finally {
        creatingFolderWithItems = false;
        pendingMutationCount--;
        refreshCoordinator.schedule();
    }
}

async function closeSelectedTabs(tabIds, spaceId) {
    clearTabSelection();
    await Promise.all(tabIds.map(async tabId => {
        const space = ownerOf(spaces, tabId);
        try {
            const tab = await getSelectedTabInSpace(tabId, spaceId);
            if (!tab) return;
            const element = document.querySelector(`.tab[data-tab-id="${tabId}"]`);
            if (element) await closeTab(element, tab, Boolean(space?.spaceBookmarks.includes(tabId)), false);
        } catch (error) {
            Logger.warn(`Could not close selected tab ${tabId}`, error);
        }
    }));
}

function syncCollapsedFolderTabs(folderElement) {
    projectCollapsedFolder(folderElement, showAllOpenTabsInCollapsedFolders);
}

// Update all pinned section placeholders in the current space (folders + main section)
function updatePinnedSectionPlaceholders(currentSpace = getSpaceElement(activeSpaceId)) {
    if (!currentSpace) return;

    // Update folder placeholders
    const folders = currentSpace.querySelectorAll('.folder');
    folders.forEach(folder => {
        updateFolderPlaceholder(folder);
    });

    // Update main space pinned section placeholder
    const pinnedContainer = currentSpace.querySelector('[data-tab-type="pinned"]');
    const placeholderContainer = currentSpace.querySelector('.placeholder-container');

    if (pinnedContainer && placeholderContainer) {
        const placeholder = placeholderContainer.querySelector('.tab-placeholder');
        if (placeholder) {
            // Check if pinned container has any actual content (tabs or folders, not placeholders)
            const hasContent = pinnedContainer.querySelectorAll('.tab:not(.tab-placeholder), .folder').length > 0;

            if (hasContent) {
                placeholder.classList.add('hidden');
            } else {
                placeholder.classList.remove('hidden');
            }
        }
    }
}

const releasingFavoriteTabs = new Set();

async function convertFavoriteToTab(draggingElement, targetIsPinned) {
    const tabId = Number(draggingElement.dataset.tabId);
    const { favoriteSpaceId, favoriteId } = draggingElement.dataset;
    releasingFavoriteTabs.add(tabId);
    try {
        await requestFavorite('remove', favoriteSpaceId, { favoriteId, releaseTab: true });
        const tab = await chrome.tabs.get(tabId);
        const newTabElement = await createTabElement(tab, targetIsPinned);
        draggingElement.replaceWith(newTabElement);
        await updatePinnedFavicons();
        return { tab, newTabElement };
    } finally {
        releasingFavoriteTabs.delete(tabId);
    }
}

function transferDraggedTab(drop, target, tabId, section) {
    const { source } = drop;
    source.temporaryTabs = source.temporaryTabs.filter(id => id !== tabId);
    source.spaceBookmarks = source.spaceBookmarks.filter(id => id !== tabId);
    if (source !== target && source.lastTab === tabId) source.lastTab = null;
    if (!target[section].includes(tabId)) target[section].push(tabId);
    if (tabId === activeChromeTabId) target.lastTab = tabId;
    drop.transfers.set(tabId, { spaceId: target.id, section });
}

function rememberBookmarkRelocation(drop, relocation, bookmarkId, original, sourceRootId) {
    if (!relocation || !bookmarkId) return;
    drop.rollbacks.push(async () => {
        const [current] = await chrome.bookmarks.get(bookmarkId);
        if (current?.parentId !== relocation.parentId) return;
        if (original) {
            if (!await isFolderInBookmarkRoot(original.parentId, sourceRootId)) return;
            const siblings = await chrome.bookmarks.getChildren(original.parentId);
            await chrome.bookmarks.move(bookmarkId, { parentId: original.parentId, index: Math.min(original.index, siblings.length) });
        } else if (current.url === relocation.url && current.title === relocation.title) {
            await chrome.bookmarks.remove(bookmarkId);
        }
    });
}

async function setDropPinBinding(drop, tabId, binding) {
    const same = (left, right) => left?.bookmarkId === right?.bookmarkId && left?.pinnedUrl === right?.pinnedUrl;
    const original = await Utils.getPinnedTabState(tabId);
    if (same(original, binding)) return;
    const write = state => state ? Utils.setPinnedTabState(tabId, state) : Utils.removePinnedTabState(tabId);
    drop.rollbacks.push(async () => {
        if (same(await Utils.getPinnedTabState(tabId), binding)) await write(original);
    });
    await write(binding);
}

// Handle bookmark operations during drop events
async function handleBookmarkOperations(event, draggingElement, container, targetFolder, dropIntent = null) {
    // Validate required elements exist
    if (!draggingElement || !container || !event) {
        Logger.warn('Missing required elements for bookmark operations');
        return;
    }

    if (draggingElement.classList.contains('folder')) {
        const space = spaces.find(s => s.id === container.closest('.space')?.dataset.spaceId);
        const spaceFolder = space && await getSpaceBookmarkFolder(space);
        const folderId = draggingElement.dataset.bookmarkId;
        if (!spaceFolder || !folderId) throw new Error('Folder creation is not complete.');
        const parentId = bookmarkParentIdForContent(dropIntent.bookmarkTargetContent, spaceFolder.id);
        if (!await canMoveFolder(spaceFolder.id, folderId, parentId)) {
            throw new Error('A folder cannot move into itself, and nested folders require tab group sync to be off and support up to four folder levels.');
        }
        const result = await saveBookmarkOperation(makeBookmarkDropOperation({
            sourceContent: dropIntent.bookmarkSourceContent,
            targetContent: dropIntent.bookmarkTargetContent,
            draggingElement,
            rootId: spaceFolder.id,
            inverted: dropIntent.inverted
        }));
        for (const [id, order] of Object.entries(result.orders || {})) bookmarkOrderBaselines.set(String(id), order.map(String));
        return { orderHandled: true };
    }

    // Handle tab being moved to pinned section or folder (both open tabs and bookmark-only tabs)
    if (container.dataset.tabType === 'pinned' && (draggingElement.dataset.tabId || draggingElement.dataset.url)) {
        // Handle favorite tab conversion
        if (draggingElement.classList.contains('pinned-favicon')) {
            const converted = await convertFavoriteToTab(draggingElement, true);
            draggingElement = converted.newTabElement;
        }

        Logger.log("Tab dropped to pinned section or folder");

        // Determine if this is a bookmark-only tab or a regular tab
        const isBookmarkOnly = !draggingElement.dataset.tabId && draggingElement.dataset.url;
        Logger.log("Processing drag drop - isBookmarkOnly:", isBookmarkOnly);

        try {
            let tab;
            let tabId;

            if (isBookmarkOnly) {
                // For bookmark-only tabs, create a synthetic tab object from DOM data
                const titleElement = draggingElement.querySelector('.tab-title-display');
                tab = {
                    id: null,
                    url: draggingElement.dataset.url,
                    title: titleElement ? titleElement.textContent : 'Untitled',
                    favIconUrl: null
                };
                tabId = null;
                Logger.log("Created synthetic tab object for bookmark-only:", tab);
            } else {
                // For regular tabs, fetch the actual tab object
                tabId = parseInt(draggingElement.dataset.tabId);
                tab = await chrome.tabs.get(tabId);
                Logger.log("Fetched real tab object:", tab);
            }
            const spaceElement = container.closest('.space');
            if (!spaceElement) {
                Logger.error('Could not find parent space element');
                return;
            }

            const spaceId = spaceElement.dataset.spaceId;
            const space = spaces.find(s => s.id === spaceId);

            if (!space) {
                Logger.error(`Space not found for ID: ${spaceId}`);
                return;
            }

            if (!tab) {
                Logger.error(`Tab not found for ID: ${tabId}`);
                return;
            }

            // Determine the target folder
            const targetFolderElement = targetFolder ? targetFolder.closest('.folder') : null;

            const spaceFolder = await getSpaceBookmarkFolder(space);
            if (targetFolderElement && !targetFolderElement.dataset.bookmarkId) throw new Error('Folder creation is not complete.');
            let bookmarkId = draggingElement.dataset.bookmarkId;
            const pinnedUrl = draggingElement.dataset.pinnedUrl || tab.url;
            if (!dropIntent?.bookmarkSourceContent || !dropIntent?.bookmarkTargetContent) {
                throw new Error('Bookmark drop context is unavailable. Refresh and retry.');
            }
            const crossSpaceDrop = dropIntent.crossSpaceDrop;
            const source = crossSpaceDrop?.source;
            const sourceRootId = source && bookmarkId ? (await getSpaceBookmarkFolder(source)).id : undefined;
            const original = sourceRootId ? (await chrome.bookmarks.get(bookmarkId))[0] : null;
            const boundIds = sourceRootId ? await getTabsBoundToBookmark(source, bookmarkId) : [];
            const operation = makeBookmarkDropOperation({
                sourceContent: dropIntent.bookmarkSourceContent,
                targetContent: dropIntent.bookmarkTargetContent,
                draggingElement,
                rootId: spaceFolder.id,
                sourceRootId,
                tab
            });
            if (crossSpaceDrop) {
                const folderId = bookmarkParentIdForContent(dropIntent.bookmarkTargetContent, spaceFolder.id);
                operation.bookmarkRoots = [{ folderId, rootId: spaceFolder.id }];
                if (original) operation.bookmarkRoots.push({ folderId: original.parentId, rootId: sourceRootId });
            }
            let result;
            try {
                result = await saveBookmarkOperation(operation);
            } catch (error) {
                if (crossSpaceDrop && error.moved) {
                    rememberBookmarkRelocation(crossSpaceDrop, operation.relocation, error.createdId || bookmarkId, original, sourceRootId);
                }
                throw error;
            }
            bookmarkId = result.createdId || bookmarkId;
            if (crossSpaceDrop) rememberBookmarkRelocation(crossSpaceDrop, operation.relocation, bookmarkId, original, sourceRootId);
            for (const [id, order] of Object.entries(result.orders || {})) bookmarkOrderBaselines.set(String(id), order.map(String));
            draggingElement.dataset.bookmarkId = bookmarkId;
            draggingElement.dataset.pinnedUrl = pinnedUrl;
            if (crossSpaceDrop) {
                if (tabId) await setDropPinBinding(crossSpaceDrop, tabId, { bookmarkId, pinnedUrl });
                for (const id of new Set([...boundIds, ...(tabId ? [tabId] : [])])) {
                    transferDraggedTab(crossSpaceDrop, space, id, 'spaceBookmarks');
                }
            } else if (!isBookmarkOnly && tabId) {
                await Utils.setPinnedTabState(tabId, { bookmarkId, pinnedUrl });
                space.temporaryTabs = space.temporaryTabs.filter(id => id !== tabId);
                if (!space.spaceBookmarks.includes(tabId)) {
                    space.spaceBookmarks.push(tabId);
                }
                Logger.log("Updated space data for regular tab:", tabId);
            } else {
                Logger.log("Skipping space data update for bookmark-only tab");
            }

            // Remove a closed placeholder for the same bookmark after dropping an open tab.
            container.querySelectorAll('.tab.bookmark-only').forEach(el => {
                if (el !== draggingElement && el.dataset.bookmarkId === bookmarkId) el.remove();
            });

            // Update all folder placeholders after bookmark operations
            updatePinnedSectionPlaceholders();
        } catch (error) {
            Logger.error('Error handling pinned tab drop:', error);
            updatePinnedSectionPlaceholders();
            throw error;
        }
    } else if (container.dataset.tabType === 'temporary' && draggingElement.dataset.tabId) {
        // Handle favorite tab conversion
        if (draggingElement.classList.contains('pinned-favicon')) {
            const { tab } = await convertFavoriteToTab(draggingElement, false);
            const space = spaces.find(s => s.id === activeSpaceId);
            if (space) await moveTabToSpace(tab.id, space.id, false);
            return; // Exit early, conversion complete
        }

        Logger.log("Tab dropped to temporary section");
        const tabId = parseInt(draggingElement.dataset.tabId);

        try {
            const tab = await chrome.tabs.get(tabId);
            const space = spaces.find(s => s.id === container.closest('.space')?.dataset.spaceId);
            const crossSpaceDrop = dropIntent?.crossSpaceDrop;

            if (space && tab) {
                if (crossSpaceDrop) {
                    const { source } = crossSpaceDrop;
                    if (source.spaceBookmarks.includes(tab.id)) {
                        const bookmarkId = draggingElement.dataset.bookmarkId;
                        const boundIds = await getTabsBoundToBookmark(source, bookmarkId);
                        const relatedTabs = boundIds.filter(id => id !== tab.id)
                            .map(id => ({ id, index: source.spaceBookmarks.indexOf(id) }));
                        for (const id of new Set([...boundIds, tab.id])) {
                            await setDropPinBinding(crossSpaceDrop, id, null);
                            if (id !== tab.id) transferDraggedTab(crossSpaceDrop, source, id, 'temporaryTabs');
                        }
                        // Keep the bookmark until the new bindings and membership are durable.
                        crossSpaceDrop.unpins.push({ tab: { ...tab, bookmarkId }, relatedTabs });
                    }
                    transferDraggedTab(crossSpaceDrop, space, tab.id, 'temporaryTabs');
                    return { orderHandled: true };
                }
                // Remove tab from bookmarks if it exists
                if (space.spaceBookmarks.includes(tab.id)) {
                    const removed = await moveTabToTemp(space, tab, {
                        temporaryDisplayOrder: dropIntent?.temporaryDisplayOrder,
                        inverted: dropIntent?.inverted,
                        refresh: false,
                        offerUndo: dropIntent?.offerUndo !== false
                    });
                    return { orderHandled: true, removedFavorite: removed };

                }

                // Update all folder placeholders after removing bookmark
                updatePinnedSectionPlaceholders();
            }
        } catch (error) {
            Logger.error('Error handling temporary tab drop:', error);
            updatePinnedSectionPlaceholders();
            throw error;
        }
    }
    return { orderHandled: false };
}

// Order belongs to extension data; Chrome's tab-strip order is irrelevant.
async function persistSpaceTabOrder(spaceId, { dropDestination, dropTransfers, dropParentId } = {}) {
    const space = spaces.find(s => s.id === spaceId);
    if (!space) return;
    space.spaceBookmarks = uniqPreserveOrder(space.spaceBookmarks);
    space.temporaryTabs = uniqPreserveOrder(space.temporaryTabs.filter(id => !space.spaceBookmarks.includes(id)));
    return saveSpaces(dropDestination ? { dropDestination, dropTransfers, dropParentId } : undefined);
}

/**
 * Called after an Arcify drag+drop to update the space model (spaceBookmarks/temporaryTabs)
 * from the DOM and persist the extension order.
 */
async function handleArcifyOrderChangeAfterDrop(container, condition) {
    if (!container) return;
    const spaceElement = container.closest('.space');
    if (!spaceElement) return;
    const spaceId = spaceElement.dataset.spaceId;
    const space = spaces.find(s => s.id === spaceId);
    if (!space) return;

    const tabType = container.dataset.tabType;
    const invertTabOrder = await Utils.getInvertTabOrder();
    if (tabType === 'temporary') {
        // DOM order is display order (top->bottom). Canonical storage is extension order (left->right).
        const tempIdsDisplayOrder = getTempSectionTabIds(spaceElement);
        const tempIdsChromeOrder = invertTabOrder ? [...tempIdsDisplayOrder].reverse() : tempIdsDisplayOrder;
        // Preserve any non-rendered temp ids (should be rare), append to end.
        space.temporaryTabs = mergeVisibleOrder(space.temporaryTabs ?? [], tempIdsChromeOrder);
    } else if (tabType === 'pinned') {
        // DOM order is display order. Canonical storage is extension order.
        const pinnedIdsDisplayOrder = getFlattenedPinnedSectionTabIds(spaceElement);
        // Favorites always render in bookmark order; invertTabOrder applies to temporary tabs only.
        space.spaceBookmarks = mergeVisibleOrder(space.spaceBookmarks ?? [], pinnedIdsDisplayOrder);
    } else {
        return;
    }

    return persistSpaceTabOrder(spaceId, condition);
}

async function setupDragAndDrop(pinnedContainer, tempContainer) {
    Logger.log('Setting up drag and drop handlers...');
    [pinnedContainer, tempContainer].forEach(container => {
        const rootDropLane = container.querySelector(':scope > .space-pin-root-drop');
        addDragListener(container, 'dragover', e => {
            e.preventDefault();
            const draggingElement = document.querySelector('.dragging');
            if (draggingElement) {
                const rootSiblingDrop = rootDropLane?.contains(e.target);
                const targetFolder = getDropTargetFolderContent(e.target, draggingElement);
                const targetContainer = targetFolder || container;
                if (isInvalidDrop(draggingElement, container, targetContainer) ||
                    (rootSiblingDrop && !rootDropLane.checkVisibility())) {
                    tabDragPreview.clear();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                    hideAllDropIndicators();
                    clearFolderOpenTimer();
                    return;
                }

                // Check for collapsed folder auto-open functionality
                const folderElement = e.target.closest('.folder');
                if (folderElement && folderElement.classList.contains('collapsed') && !draggingElement.contains(folderElement)) {
                    // Start timer to auto-open collapsed folder if hovering over it
                    if (currentHoveredFolder !== folderElement) {
                        startFolderOpenTimer(folderElement);
                    }
                } else {
                    // Clear timer if not hovering over a collapsed folder
                    clearFolderOpenTimer();
                }

                // Preview placement in layout without changing any real row's
                // parent/order. Native Favorites and folders retain their indicators.
                const hasPreview = draggingElement.classList.contains('tab') && tabDragPreview.move(targetContainer, e.clientY);
                if (hasPreview || rootSiblingDrop) {
                    hideAllDropIndicators();
                    if (rootSiblingDrop) rootDropLane.classList.add('drag-over');
                    return;
                }

                // Get the element we're dragging over to show drop indicator
                const afterElement = getDragAfterElementTabs(targetContainer, e.clientY);
                if (afterElement && targetContainer.contains(afterElement)) {
                    // Check if this is a placeholder (empty container)
                    if (afterElement.classList.contains('tab-placeholder')) {
                        // Show visual feedback on the placeholder itself
                        afterElement.classList.add('drag-over');
                        hideAllDropIndicators(); // Don't show traditional indicators for placeholders
                    } else {
                        // Show traditional drop indicators for actual tabs/folders
                        const position = getDropPosition(afterElement, e.clientX, e.clientY, false);
                        showDropIndicator(afterElement, position, false);
                        // Remove any placeholder drag-over state in this container
                        const placeholder = targetContainer.querySelector('.tab-placeholder');
                        if (placeholder) placeholder.classList.remove('drag-over');
                    }
                } else {
                    // If no specific element, hide indicators
                    hideAllDropIndicators();
                    // Remove any placeholder drag-over state in this container
                    const placeholder = targetContainer.querySelector('.tab-placeholder');
                    if (placeholder) placeholder.classList.remove('drag-over');
                }

                // Note: Actual bookmark operations moved to drop event for proper architecture
            }
        });

        // Add dragleave handler to hide indicators when leaving container
        addDragListener(container, 'dragleave', e => {
            // Only hide indicators if we're actually leaving the container (not moving to a child)
            if (!container.contains(e.relatedTarget)) {
                hideAllDropIndicators();
                // Remove any placeholder drag-over state in this container
                const placeholder = container.querySelector('.tab-placeholder');
                if (placeholder) placeholder.classList.remove('drag-over');
                // Clear folder auto-open timer when leaving the container
                clearFolderOpenTimer();
            }
        });

        // Add drop handler to position elements and hide indicators
        addDragListener(container, 'drop', async e => {
            e.preventDefault();
            hideAllDropIndicators();
            // Remove any placeholder drag-over state in this container
            const placeholder = container.querySelector('.tab-placeholder');
            if (placeholder) placeholder.classList.remove('drag-over');
            // Clear folder auto-open timer on drop
            clearFolderOpenTimer();

            const draggingElement = document.querySelector('.dragging');
            if (draggingElement) {
                const rootSiblingDrop = rootDropLane?.contains(e.target);
                if (rootSiblingDrop && !rootDropLane.checkVisibility()) return;
                const previewDrop = tabDragPreview.takeDrop(container);
                pendingMutationCount++;
                const removedFavorites = [];
                const spaceElement = container.closest('.space');
                const sourceSpaceId = draggingElement.closest('.space')?.dataset.spaceId;
                const destinationSpaceId = spaceElement?.dataset.spaceId;
                const sourceSpace = sourceSpaceId !== destinationSpaceId
                    ? spaces.find(space => space.id === sourceSpaceId)
                    : null;
                const crossSpaceDrop = sourceSpace ? { source: sourceSpace, rollbacks: [], transfers: new Map(), unpins: [] } : null;
                const draggingElements = draggingTabIds.length > 1 && !draggingElement.classList.contains('folder')
                    ? getOrderedTabElementsById(draggingTabIds) : [draggingElement];
                const guardBookmarkMove = crossSpaceDrop && container.dataset.tabType === 'pinned';
                if (guardBookmarkMove) tabDropCommitting = true;
                const commit = async () => {
                let crossSpaceSaved = false;
                try {
                if (sourceSpace && spaceDragPreview?.element !== spaceElement) return;
                if (container.dataset.tabType === 'pinned' && spaceElement?.dataset.bookmarkTreeUnavailable === 'true') {
                    throw new Error('Favorites are unavailable until this space bookmark folder is restored.');
                }
                // The lane always targets the bookmark root, never the folder.
                const targetFolder = rootSiblingDrop || previewDrop?.container === container
                    ? null
                    : previewDrop?.container || getDropTargetFolderContent(e.target, draggingElement);
                const targetFolderElement = targetFolder?.closest('.folder');
                if (isInvalidDrop(draggingElement, container, targetFolder || container)) return;
                tabDropCommitting = true;
                const targetContainer = targetFolder || container;
                const foldersToOpen = [...dragOpenedFolders].filter(folder => folder.contains(targetContainer));
                if (targetFolderElement && !foldersToOpen.includes(targetFolderElement)) foldersToOpen.push(targetFolderElement);
                const sourceFolders = new Set(draggingElements.map(el => el.classList.contains('folder')
                    ? el.parentElement.closest('.folder') : el.closest('.folder')).filter(Boolean));
                const originalFavorites = new Map();
                const originalPinPositions = new Map((sourceSpace || spaces.find(space => space.id === destinationSpaceId))
                    ?.spaceBookmarks.map((id, index) => [id, index]));
                if ((sourceSpace || draggingElements.length > 1) && container.dataset.tabType === 'temporary') {
                    for (const element of draggingElements) {
                        const tabId = Number(element.dataset.tabId);
                        const source = ownerOf(spaces, tabId);
                        if (!source?.spaceBookmarks.includes(tabId)) continue;
                        const binding = await Utils.getPinnedTabState(tabId);
                        const bookmark = await getSpaceBookmarkById(source, binding?.bookmarkId);
                        if (!bookmark) throw new Error('The selected favorite no longer belongs to this space.');
                        originalFavorites.set(tabId, {
                            index: bookmark.index, favoriteIndex: source.spaceBookmarks.indexOf(tabId), spaceId: source.id,
                            fromSpaceId: destinationSpaceId
                        });
                    }
                }
                const afterElement = previewDrop || rootSiblingDrop ? null : getDragAfterElementTabs(targetContainer, e.clientY);
                let insertBefore = rootSiblingDrop
                    ? container.querySelector(':scope > .folder')
                    : previewDrop?.before || null;
                if (afterElement && targetContainer.contains(afterElement)) {
                    if (afterElement.classList.contains('tab-placeholder')) {
                        afterElement.classList.add('hidden');
                    } else {
                        insertBefore = getDropPosition(afterElement, e.clientX, e.clientY, false) === 'above'
                            ? afterElement : afterElement.nextElementSibling;
                        while (insertBefore && draggingElements.includes(insertBefore)) insertBefore = insertBefore.nextElementSibling;
                    }
                }
                const dropInverted = await Utils.getInvertTabOrder();
                tabDragPreview.finish();
                let orderHandled = false;
                const droppedFolder = draggingElement.classList.contains('folder');
                for (const element of draggingElements) {
                    const originalContent = element.parentElement;
                    const sourceFolder = element.classList.contains('folder')
                        ? element.parentElement.closest('.folder') : element.closest('.folder');
                    const sourceContent = sourceFolder?.querySelector(':scope > .folder-content');
                    removeProjectedAnchor(sourceContent, element);
                    targetContainer.insertBefore(element, insertBefore);
                    if (originalContent.classList.contains('favorite-tile')) originalContent.remove();
                    const dropIntent = container.dataset.tabType === 'temporary'
                        ? { crossSpaceDrop, temporaryDisplayOrder: getTempSectionTabIds(spaceElement), inverted: dropInverted, offerUndo: draggingElements.length === 1 }
                        : {
                            crossSpaceDrop,
                            bookmarkSourceContent: element.dataset.bookmarkId ? (sourceContent || originalContent) : targetContainer,
                            bookmarkTargetContent: targetContainer
                        };
                    const result = await handleBookmarkOperations(e, element, container, targetFolder, dropIntent);
                    const tabId = Number(element.dataset.tabId);
                    if (result?.removedFavorite && originalFavorites.has(tabId)) {
                        const removed = result.removedFavorite;
                        removedFavorites.push({ ...removed, index: originalFavorites.get(tabId).index,
                            relatedTabs: preserveUndoTabOrder(removed, originalPinPositions) });
                    }
                    orderHandled ||= Boolean(result?.orderHandled);
                }
                // Persist ownership before removing bookmarks from cross-space unpins.
                if (crossSpaceDrop) {
                    const dropTransfers = [...crossSpaceDrop.transfers];
                    let saved;
                    let saveError;
                    try {
                        saved = await handleArcifyOrderChangeAfterDrop(container, {
                            dropDestination: destinationSpaceId, dropTransfers,
                            dropParentId: targetFolderElement?.dataset.bookmarkId
                        });
                    } catch (error) {
                        saveError = error;
                        ({ spaces: saved } = await chrome.storage.local.get('spaces'));
                        if (!dropTransfers.length) throw error;
                    }
                    if (!saved?.some(space => space.id === destinationSpaceId)) {
                        throw saveError || new Error('The drop destination is no longer available.');
                    }
                    const unassigned = new Set(dropTransfers.filter(([id, { spaceId, section }]) =>
                        !saved.find(space => space.id === spaceId)?.[section].includes(id)).map(([id]) => id));
                    if (unassigned.size) {
                        const liveTabs = await chrome.tabs.query({}).catch(error => {
                            // The ownership write may already be durable. Do not
                            // reverse it or delete any bookmark on an uncertain read.
                            crossSpaceSaved = true;
                            throw error;
                        });
                        if (liveTabs.some(tab => unassigned.has(tab.id))) {
                            throw saveError || new Error('A tab could not be moved to the destination Space.');
                        }
                    }
                    crossSpaceSaved = true;
                    for (const { tab, relatedTabs } of crossSpaceDrop.unpins) {
                        const live = await chrome.tabs.get(tab.id).catch(error => {
                            if (/No tab with id:/i.test(error.message)) return null;
                            throw error;
                        });
                        if (!live) continue;
                        const removed = await removeSpacePin(sourceSpace, tab);
                        if (!removed) throw new Error('The tabs were moved, but a saved bookmark could not be removed.');
                        removedFavorites.push({ ...removed, ...originalFavorites.get(tab.id), tabId: tab.id,
                            relatedTabs: preserveUndoTabOrder({ relatedTabs }, originalPinPositions) });
                    }
                }
                for (const folder of sourceFolders) syncCollapsedFolderTabs(folder);
                for (const folder of foldersToOpen) {
                    if (dragOpenedFolders.delete(folder)) {
                        await saveFolderCollapsed(folder.dataset.bookmarkId, false)
                            .catch(error => Logger.warn('Could not save opened folder state:', error));
                    } else openFolder(folder);
                }
                if (targetFolderElement && !sourceFolders.has(targetFolderElement)) {
                    syncCollapsedFolderTabs(targetFolderElement);
                }
                // The final DOM order includes all moved rows, including temporary tabs
                // that have no bookmark operation of their own.
                if (!crossSpaceDrop && (droppedFolder || draggingElements.length > 1 || !orderHandled)) {
                    await handleArcifyOrderChangeAfterDrop(container);
                }
                if (sourceSpace) await setActiveSpace(destinationSpaceId, false, { source: 'drop' });
                if (orderHandled) await refreshActiveSpaceUI({ force: true });
                } catch (error) {
                    Logger.warn('Drop could not be completed; restoring saved state.', error);
                    if (crossSpaceDrop && !crossSpaceSaved) {
                        for (const rollback of crossSpaceDrop.rollbacks.reverse()) {
                            await rollback().catch(failure => Logger.warn('Could not restore the previous bookmark or binding:', failure));
                        }
                        await spaceRequest('get', { discoverBookmarks: false })
                            .then(current => adoptStoredSpaces(current, { render: false }))
                            .catch(failure => Logger.warn('Could not reload Space membership:', failure));
                    }
                    if (crossSpaceSaved && activeSpaceId !== destinationSpaceId) {
                        await setActiveSpace(destinationSpaceId, false, { source: 'drop' })
                            .catch(failure => Logger.warn('Could not show the destination Space:', failure));
                    }
                    if (sourceSpace) endSpaceDragPreview();
                    await refreshActiveSpaceUI({ force: true });
                    alert(error.message);
                }
                };
                try {
                    if (guardBookmarkMove) await withSpacePinMoves(commit);
                    else await commit();
                } finally {
                    tabDragPreview.finish();
                    tabDropCommitting = false;
                    endSpaceDragPreview();
                    restoreDragFolders();
                    offerFavoritesUndo(removedFavorites);
                    pendingMutationCount--;
                    refreshCoordinator.schedule();
                }
            }
        });
    });
}

// Function to set up drag and drop for placeholder containers to make entire placeholder area droppable
function setupPlaceholderDragAndDrop(placeholderContainer, pinnedContainer) {
    Logger.log('Setting up placeholder drag and drop handlers...');

    addDragListener(placeholderContainer, 'dragover', e => {
        e.preventDefault();
        const draggingElement = document.querySelector('.dragging');
        if (draggingElement) {
            if (isInvalidDrop(draggingElement, pinnedContainer, pinnedContainer)) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                return;
            }
            // Check if pinned container is empty (no tabs or folders, only placeholder)
            const hasContent = pinnedContainer.querySelectorAll('.tab:not(.tab-placeholder), .folder').length > 0;

            if (!hasContent) {
                if (draggingElement.classList.contains('tab') && tabDragPreview.move(pinnedContainer, e.clientY)) {
                    hideAllDropIndicators();
                    return;
                }
                // Container is empty - show visual feedback on placeholder
                const placeholder = placeholderContainer.querySelector('.tab-placeholder');
                if (placeholder) {
                    placeholder.classList.add('drag-over');
                }
                hideAllDropIndicators();
            }
        }
    });

    addDragListener(placeholderContainer, 'dragleave', e => {
        // Only hide if leaving the placeholder container entirely
        if (!placeholderContainer.contains(e.relatedTarget)) {
            const placeholder = placeholderContainer.querySelector('.tab-placeholder');
            if (placeholder) {
                placeholder.classList.remove('drag-over');
            }
        }
    });

    addDragListener(placeholderContainer, 'drop', async e => {
        e.preventDefault();
        const placeholder = placeholderContainer.querySelector('.tab-placeholder');
        if (placeholder) {
            placeholder.classList.remove('drag-over');
        }
        hideAllDropIndicators();

        const draggingElement = document.querySelector('.dragging');
        if (draggingElement) {
            // Check if pinned container is empty
            const hasContent = pinnedContainer.querySelectorAll('.tab:not(.tab-placeholder), .folder').length > 0;

            if (!hasContent) {
                // Forward the drop to the pinned container by simulating the drop event
                Logger.log('Forwarding placeholder drop to pinned container');

                // Create a synthetic drop event for the pinned container
                dispatchPointerDrag(pinnedContainer, 'drop', {
                    dataTransfer: e.dataTransfer,
                    clientX: e.clientX,
                    clientY: e.clientY
                });
            }
        }
    });
}

const folderNameEditors = new WeakMap();

function setupFolderNameEditor(folderElement, folder, initialSession = null) {
    const header = folderElement.querySelector(':scope > .folder-header');
    const title = header.querySelector('.folder-title');
    const input = header.querySelector('.folder-name');
    const toggle = header.querySelector('.folder-toggle');
    let savedName = folder.title;
    let editSession = initialSession;

    function showSavedName() {
        input.value = savedName;
        input.disabled = true;
        input.readOnly = true;
        input.style.display = 'none';
        title.textContent = savedName;
        toggle.setAttribute('aria-label', savedName);
        title.style.display = 'inline';
    }

    function startEdit({ blank = false } = {}) {
        if (!folderElement.isConnected || editSession?.completion) return;
        if (!editSession) editSession = editorSessions.begin('folder', folder.id);
        if (input.disabled) input.value = blank ? '' : savedName;
        title.style.display = 'none';
        input.style.display = 'inline-block';
        input.disabled = false;
        input.readOnly = false;
        input.focus();
        input.select();
    }

    async function finishEdit(save) {
        const session = editSession;
        if (!session) return;
        const name = input.value.trim();
        try {
            await editorSessions.complete(session, async () => {
                if (save && name && name !== savedName) {
                    await chrome.bookmarks.update(folder.id, { title: name });
                    savedName = name;
                }
                showSavedName();
            });
        } catch (error) {
            showSavedName();
            Logger.error('Error updating folder name:', error);
            alert(error.message);
        } finally {
            if (editSession === session) editSession = null;
        }
    }

    header.addEventListener('click', event => {
        if (event.target !== input) toggleFolderDisclosure(folderElement);
    });
    header.addEventListener('dblclick', event => {
        if (event.target !== toggle && event.target !== input) startEdit();
    });
    input.addEventListener('blur', () => finishEdit(true));
    input.addEventListener('keydown', async event => {
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        await finishEdit(event.key === 'Enter');
        input.blur();
    });
    showSavedName();
    folderNameEditors.set(folderElement, startEdit);
    return startEdit;
}

async function createNewFolder(spaceElement, parentFolderElement = null) {
    const space = spaces.find(s => s.id === spaceElement.dataset.spaceId);
    const spaceFolder = await getSpaceBookmarkFolder(space);
    const parentId = parentFolderElement?.dataset.bookmarkId || spaceFolder.id;
    if (parentFolderElement && !parentFolderElement.dataset.bookmarkId) return;
    if (!await canCreateFolder(spaceFolder.id, parentId)) return;
    const pinnedContainer = parentFolderElement
        ? parentFolderElement.querySelector(':scope > .folder-content')
        : spaceElement.querySelector('[data-tab-type="pinned"]');
    setPinnedSectionCollapsed(spaceElement, false);
    if (parentFolderElement) openFolder(parentFolderElement);
    const folderTemplate = document.getElementById('folderTemplate');
    const newFolder = folderTemplate.content.cloneNode(true);
    const folderElement = newFolder.querySelector('.folder');
    setFolderCollapsed(folderElement, false, false);

    setupFolderDragHandlers(folderElement);

    const pendingEditor = editorSessions.begin('folder-pending', space.id);
    try {
        const folder = await createFolder(spaceFolder.id, parentId, 'Untitled');
        folderElement.dataset.bookmarkId = folder.id;
        await saveFolderCollapsed(folder.id, false);
        if (pendingEditor.disposed || activeSpaceId !== space.id || !spaceElement.isConnected) {
            await editorSessions.complete(pendingEditor);
            return;
        }
        editorSessions.setOwner(pendingEditor, 'folder', folder.id);
        const startEdit = setupFolderNameEditor(folderElement, folder, pendingEditor);
        setupFolderContextMenu(folderElement, space);
        pinnedContainer.appendChild(folderElement);
        if (parentFolderElement) updateFolderPlaceholder(parentFolderElement);
        updateFolderPlaceholder(folderElement);
        startEdit({ blank: true });
    } catch (error) {
        await editorSessions.complete(pendingEditor);
        alert(error.message);
    }
}

const spaceRenderTasks = new Map();
async function loadTabs(space, pinnedContainer, tempContainer, options = {}) {
    const previous = spaceRenderTasks.get(space.id) || Promise.resolve();
    const run = previous.catch(error => Logger.warn('Previous space render failed', error)).then(async () => {
        if (!pinnedContainer.isConnected) return;
        return renderSpaceTabs(space, pinnedContainer, tempContainer, options);
    });
    spaceRenderTasks.set(space.id, run);
    try { return await run; }
    finally { if (spaceRenderTasks.get(space.id) === run) spaceRenderTasks.delete(space.id); }
}

async function renderSpaceTabs(space, pinnedContainer, tempContainer, { force = false } = {}) {
    Logger.log('Loading tabs for space:', space.id);
    Logger.log('Space bookmarks in space:', space.spaceBookmarks);
    const representedPinnedTabIds = new Set();
    const invertTabOrder = await Utils.getInvertTabOrder();
    const tabs = (await getOwnedTabs(space.id)).filter(t => !t.pinned);
    const pinnedStatesById = await Utils.getPinnedTabStates();
    const pinNameDefaults = await getSpacePinNameDefaults();
    const pinnedFragment = document.createDocumentFragment();
    let treeAvailable = true;
    let treeLoaded = false;

    try {
        const spaceFolder = await getSpaceBookmarkTree(space);
        treeLoaded = true;
        if (spaceFolder) {
            // Recursive function to process bookmarks and folders
            async function processBookmarkNode(node, container) {
                const bookmarks = node.children || [];
                bookmarkOrderBaselines.set(String(node.id), bookmarks.map(item => String(item.id)));
                Logger.log('Processing bookmarks:', bookmarks);

                // Favorites follow bookmark order; invertTabOrder applies to temporary tabs only.
                for (const item of bookmarks) {
                    if (!item.url) {
                        // This is a folder
                        const folderTemplate = document.getElementById('folderTemplate');
                        const newFolder = folderTemplate.content.cloneNode(true);
                        const folderElement = newFolder.querySelector('.folder');
                        folderElement.dataset.bookmarkId = item.id;
                        setupFolderNameEditor(folderElement, item);
                        setupFolderContextMenu(folderElement, space);
                        setupFolderDragHandlers(folderElement);

                        container.appendChild(folderElement);

                        // Recursively process the folder's contents
                        await processBookmarkNode(item, folderElement.querySelector('.folder-content'));

                        // Update folder placeholder state after loading contents
                        updateFolderPlaceholder(folderElement);
                        // Restore parent and child states independently after their contents render.
                        setFolderCollapsed(folderElement, await loadFolderCollapsed(item.id), false);
                    } else {
                        // This is a bookmark
                        {
                            const existingTab = tabs.find(t =>
                                !representedPinnedTabIds.has(t.id) &&
                                pinnedStatesById[t.id]?.bookmarkId === item.id);
                            if (existingTab) {
                                Logger.log('Creating UI element for active bookmark:', existingTab);
                                representedPinnedTabIds.add(existingTab.id);
                                existingTab.pinnedUrl = item.url;
                                existingTab.bookmarkId = item.id;
                                existingTab.pinTitle = item.title;
                                existingTab.pinAlias = typeof pinNameDefaults[item.id] === 'string' ? item.title : '';
                                const tabElement = await createTabElement(existingTab, true);
                                Logger.log('Appending tab element to container:', tabElement);
                                container.appendChild(tabElement);
                            } else {
                                // Create UI element for inactive bookmark
                                const bookmarkTab = {
                                    id: null,
                                    title: item.title,
                                    url: item.url,
                                    favIconUrl: null,
                                    spaceName: space.name,
                                    pinnedUrl: item.url,
                                    bookmarkId: item.id
                                };
                                Logger.log('Creating UI element for inactive bookmark:', item);
                                const tabElement = await createTabElement(bookmarkTab, true, true);
                                container.appendChild(tabElement);
                            }
                            // Update placeholder state for folder if this container is inside a folder
                            const parentFolder = container.closest?.('.folder');
                            if (parentFolder) {
                                updateFolderPlaceholder(parentFolder);
                            }
                        }
                    }
                }
                return;
            }

            // Process the space folder and get all bookmarked URLs
            await processBookmarkNode(spaceFolder, pinnedFragment);
        }
    } catch (error) {
        if (treeLoaded) throw error;
        treeAvailable = false;
        Logger.warn('Bookmark tree unavailable; rendering live tabs only:', error);
        const notice = document.createElement('div');
        notice.className = 'bookmark-association-error';
        notice.textContent = 'Favorites are temporarily unavailable. Your bookmarks were not changed. ';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'sidebar-text-action';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => scheduleBookmarkRefresh());
        notice.appendChild(retry);
        pinnedFragment.appendChild(notice);
    }

    const tempFragment = document.createDocumentFragment();
    const unrepresentedBookmarkIds = space.spaceBookmarks.filter(id => !representedPinnedTabIds.has(id));
    const fallbackFavoriteIds = treeAvailable ? [] : unrepresentedBookmarkIds;
    const temporaryTabIds = [...new Set([...space.temporaryTabs, ...unrepresentedBookmarkIds])]
        .filter(id => !fallbackFavoriteIds.includes(id));
    if (invertTabOrder) temporaryTabIds.reverse();
    const tabsToLoad = [...new Set([...fallbackFavoriteIds, ...temporaryTabIds])];
    for (const tabId of tabsToLoad) {
        const tab = tabs.find(t => t.id === tabId);
        if (!tab || representedPinnedTabIds.has(tabId)) continue;
        const isFavoriteFallback = !treeAvailable && space.spaceBookmarks.includes(tabId);
        if (isFavoriteFallback) {
            tab.bookmarkId = pinnedStatesById[tabId]?.bookmarkId;
            tab.pinnedUrl = pinnedStatesById[tabId]?.pinnedUrl;
        }
        const tabElement = await createTabElement(tab, isFavoriteFallback);
        if (isFavoriteFallback) {
            tabElement.classList.add('favorite-fallback');
            tabElement.draggable = false;
            tabElement.title = 'Favorite controls are unavailable until the bookmark folder is restored.';
            const blockUnavailableMutation = event => {
                event.preventDefault();
                event.stopImmediatePropagation();
            };
            tabElement.addEventListener('contextmenu', blockUnavailableMutation, { capture: true });
            tabElement.addEventListener('dblclick', blockUnavailableMutation, { capture: true });
        }
        tempFragment.appendChild(tabElement);
    }

    // Earlier rows were built before later asynchronous bookmark/title work.
    // Reconcile the completed fragments together immediately before committing,
    // so a native audio event cannot be lost when an old projection is replaced.
    const audioTabs = new Map((await tabAudioEvents.read(
        () => chrome.tabs.query({ windowId: currentWindow.id }), true)).map(tab => [tab.id, tab]));
    for (const fragment of [pinnedFragment, tempFragment]) {
        for (const element of fragment.querySelectorAll('.tab[data-tab-id]')) {
            const tab = audioTabs.get(Number(element.dataset.tabId));
            if (tab) updateTabAudioIndicator(element, tab);
            else element.remove();
        }
    }

    if (editorSessions.isActive() || (!force && (isDraggingTab || pendingMutationCount > 0))) {
        refreshCoordinator.invalidateSpaces();
        return false;
    }

    const pinned = [...pinnedContainer.children].filter(node => node.matches('.tab, .folder, .bookmark-association-error'));
    if (force || !samePinnedProjection(pinned, [...pinnedFragment.children])) {
        const marked = [...pinnedContainer.querySelectorAll('.tab[data-bookmark-id]')].filter(row => confirmedExits.has(row));
        if (marked.length) {
            const retained = new Set([...pinnedFragment.querySelectorAll('.tab[data-bookmark-id]')].map(row => row.dataset.bookmarkId));
            const clip = pinnedContainer.closest('.space-content');
            for (const row of marked) {
                if (activeSpaceId === space.id && !retained.has(row.dataset.bookmarkId)) {
                    playSidebarRemoval(row, 'row', clip, confirmedExits.get(row));
                }
                confirmedExits.delete(row);
            }
        }
        pinned.forEach(node => {
            disposeEditorsInElement(node);
            node.remove();
        });
        pinnedContainer.appendChild(pinnedFragment);
    }
    tempContainer.querySelectorAll('.tab').forEach(el => {
        disposeEditorsInElement(el);
        el.remove();
    });
    tempContainer.appendChild(tempFragment);
    // A click can change the selection while the replacement rows are being built.
    syncTabSelectionUI();
    const spaceElement = pinnedContainer.closest('.space');
    if (spaceElement) {
        spaceElement.dataset.bookmarkTreeUnavailable = treeAvailable ? 'false' : 'true';
        reconcileCleanPreview(spaceElement);
    }
    return true;
}

// Debounced UI refresh when settings change (e.g., invertTabOrder)
let refreshActiveSpaceUITimeout = null;

async function refreshActiveSpaceUI({ force = false } = {}) {
    if (!force && (editorSessions.isActive() || isDraggingTab || pendingMutationCount > 0)) {
        refreshCoordinator.invalidateSpaces();
        return false;
    }
    try {
        if (!activeSpaceId) return true;
        const space = spaces.find(s => s.id === activeSpaceId);
        if (!space) return true;
        if (pinnedFavicons.dataset.favoriteSpaceId !== space.id) await updatePinnedFavicons();
        if (space.id !== activeSpaceId) return false;

        const spaceElement = getSpaceElement(space.id);
        if (!spaceElement) return true;

        const pinnedContainer = spaceElement.querySelector('[data-tab-type="pinned"]');
        const tempContainer = spaceElement.querySelector('[data-tab-type="temporary"]');
        if (!pinnedContainer || !tempContainer) return true;

        if (await loadTabs(space, pinnedContainer, tempContainer, { force }) === false) return false;
        updatePinnedSectionPlaceholders();

        // Restore active highlight if possible
        const activeTabs = await chrome.tabs.query({ active: true, windowId: currentWindow.id });
        if (activeTabs?.length) {
            activateTabInDOM(activeTabs[0].id);
        }
        return true;
    } catch (e) {
        Logger.warn('[UIRefresh] Error refreshing active space UI:', e);
        throw e;
    }
}

function setPinnedSectionCollapsed(spaceElement, collapsed, persist = true) {
    const pinnedSection = spaceElement.querySelector('.pinned-tabs');
    const heading = spaceElement.querySelector('.space-toggle-chevron');
    if (persist && pinnedSection.hidden !== collapsed) removalMotion.clear();
    pinnedSection.hidden = collapsed;
    pinnedSection.classList.toggle('collapsed', collapsed);
    heading.classList.toggle('collapsed', collapsed);
    heading.setAttribute('aria-expanded', String(!collapsed));
    if (persist) localStorage.setItem(`space-${spaceElement.dataset.spaceId}-pinned-collapsed`, String(collapsed));
}

async function closeTab(tabElement, tab, isPinned = false, isBookmarkOnly = false) {
    Logger.log('Closing tab:', tab, tabElement, isPinned, isBookmarkOnly);

    if (isBookmarkOnly) {
        const space = spaces.find(s => s.id === tabElement.closest('.space')?.dataset.spaceId);
        if (!space) return;
        const epoch = removalMotion.epoch;
        pendingMutationCount++;
        try {
            const { removed } = await requestPinRemoval(space.id, tabElement.dataset.bookmarkId);
            if (!removed) return;
            if (space.id === activeSpaceId) playSidebarRemoval(tabElement, 'row', tabElement.closest('.space-content'), epoch);
            tabElement.remove();
            updatePinnedSectionPlaceholders();
            offerFavoritesUndo([removed]);
        } catch (error) {
            Logger.warn('Could not remove the saved Space pin:', error);
        } finally {
            pendingMutationCount--;
            refreshCoordinator.invalidateBookmarks();
        }
        return;
    }

    // Closing a live tab never deletes its durable favorite. The removal listener
    // reconstructs the closed row from its exact bookmark identity.
    pendingMutationCount++;
    try {
        const space = ownerOf(spaces, tab.id);
        const persistentRow = Boolean(tabElement.dataset.bookmarkId || space?.spaceBookmarks.includes(tab.id));
        await withTabCloseMotion(tabElement, () => chrome.tabs.remove(tab.id), { collapse: !persistentRow });
    } catch (error) {
        Logger.warn('Could not close tab:', error);
    } finally {
        pendingMutationCount--;
        refreshCoordinator.schedule();
    }
}


function isAwayFromPin(url, pinnedUrl) {
    return Boolean(pinnedUrl && url && Utils.getPinnedUrlKey(url) !== Utils.getPinnedUrlKey(pinnedUrl));
}

function renderLiveTabLabel(row, tab, override, pinnedUrl = row.dataset.pinnedUrl) {
    const titleDisplay = row.querySelector('.tab-title-display');
    const titleInput = row.querySelector('.tab-title-input');
    const domainDisplay = row.querySelector('.tab-domain-display');
    const alias = row.dataset.pinAlias;
    const away = isAwayFromPin(tab.url, pinnedUrl);
    const liveTitle = tab.title || 'New Tab';
    const title = alias || (!away && (row.dataset.pinTitle ?? override?.name)) || liveTitle;
    titleDisplay.textContent = title;
    titleDisplay.title = alias && away && liveTitle !== alias ? liveTitle : '';
    titleInput.value = title;

    let domain = '';
    if (away) {
        try {
            const home = new URL(pinnedUrl).hostname;
            const current = new URL(tab.url).hostname;
            if (home && current !== home) domain = current;
        } catch { /* A tab may not have a normal site URL. */ }
    }
    domainDisplay.textContent = domain;
    domainDisplay.classList.remove('back-to-pinned');
    domainDisplay.style.display = domain ? 'block' : 'none';
}

async function createTabElement(tab, isPinned = false, isBookmarkOnly = false) {
    Logger.log('Creating tab element:', tab.id, 'IsBookmarkOnly:', isBookmarkOnly);

    // Get the template and clone it
    const template = document.getElementById('tabTemplate');
    const tabElement = template.content.cloneNode(true).querySelector('.tab');

    // Set up the tab element properties
    tabElement.draggable = true; // Enable dragging for all tabs (regular and bookmark-only)

    if (isBookmarkOnly) {
        tabElement.classList.add('inactive', 'bookmark-only');
        tabElement.dataset.url = tab.url;
        if (tab.pinnedUrl) tabElement.dataset.pinnedUrl = tab.pinnedUrl;
        if (tab.bookmarkId) tabElement.dataset.bookmarkId = tab.bookmarkId;
    } else {
        tabElement.dataset.tabId = tab.id;
        tabElement.dataset.url = tab.url;
        if (selectedTabIds.has(tab.id)) {
            tabElement.classList.add('multi-selected');
            tabElement.setAttribute('aria-selected', 'true');
        }
        if (tab.active) {
            tabElement.classList.add('active');
        }
    }

    // Get references to template elements
    const favicon = tabElement.querySelector('.tab-favicon');
    const tabDetails = tabElement.querySelector('.tab-details');
    const titleDisplay = tabElement.querySelector('.tab-title-display');
    const domainDisplay = tabElement.querySelector('.tab-domain-display');
    const titleInput = tabElement.querySelector('.tab-title-input');
    const actionButton = tabElement.querySelector('.tab-close');

    // Arc-like visual indicator: "/" shown next to favicon when pinned URL has changed.
    let urlChangedSlash = tabElement.querySelector('.tab-url-changed-slash');
    if (!urlChangedSlash) {
        urlChangedSlash = document.createElement('span');
        urlChangedSlash.className = 'tab-url-changed-slash';
        urlChangedSlash.textContent = '/';
        favicon.parentElement.insertAdjacentElement('afterend', urlChangedSlash);
    }

    // Track pinned URL + bookmarkId for Arc-like behavior (only for space-pinned, active tabs).
    let pinnedUrlForTab = null;
    if (isPinned && !isBookmarkOnly && tab?.id) {
        const stored = await Utils.getPinnedTabState(tab.id);
        pinnedUrlForTab = tab.pinnedUrl || stored?.pinnedUrl || tab.url;
        const bookmarkIdForTab = tab.bookmarkId || stored?.bookmarkId || null;
        tabElement.dataset.pinnedUrl = pinnedUrlForTab;
        if (bookmarkIdForTab) {
            tabElement.dataset.bookmarkId = bookmarkIdForTab;
            if (typeof tab.pinTitle === 'string') tabElement.dataset.pinTitle = tab.pinTitle;
            if (tab.pinAlias !== undefined) {
                tabElement.dataset.pinAlias = tab.pinAlias;
            } else {
                const defaults = await getSpacePinNameDefaults();
                if (typeof defaults[bookmarkIdForTab] === 'string') {
                    const [bookmark] = await chrome.bookmarks.get(bookmarkIdForTab).catch(() => []);
                    if (bookmark?.url && !isAwayFromPin(bookmark.url, pinnedUrlForTab)) tabElement.dataset.pinAlias = bookmark.title || '';
                }
            }
        }
    }

    // Set up favicon
    setSidebarFavicon(favicon, tab.url);
    favicon.draggable = false; // Drag the tab, never the favicon image URL.

    // Arc-like: clicking the favicon takes you back to the pinned URL (if navigated away).
    if (isPinned && !isBookmarkOnly) {
        const computePinnedUrl = async () => {
            const stored = tab?.id ? await Utils.getPinnedTabState(tab.id) : null;
            return tabElement.dataset.pinnedUrl || tab.pinnedUrl || stored?.pinnedUrl || tab.url || null;
        };

        // IMPORTANT: always prefer the dataset URL (kept fresh by handleTabUpdate) over the captured `tab.url`
        // to avoid stale comparisons after navigation.
        const computeCurrentUrl = () => tabElement.dataset.url || tab.url || null;

        const canBackToPinned = async () => {
            const pinnedUrl = await computePinnedUrl();
            return isAwayFromPin(computeCurrentUrl(), pinnedUrl);
        };

        const setBackButtonState = async () => {
            const enabled = await canBackToPinned();
            favicon.classList.toggle('pinned-back', enabled);
            favicon.title = enabled ? 'Back to Pinned URL' : '';
            urlChangedSlash.classList.toggle('visible', enabled);
        };

        await setBackButtonState();

        favicon.addEventListener('click', async (e) => {
            if (isTabSelectionClick(e)) return;
            e.stopPropagation();
            if (!tab?.id) return;
            try {
                const pinnedUrl = await computePinnedUrl();
                if (!pinnedUrl) return;
                const current = await chrome.tabs.get(tab.id);
                if (!current?.url || current.url === pinnedUrl) return;
                await chrome.tabs.update(tab.id, { url: pinnedUrl, active: true });
            } catch (err) {
                Logger.warn('[PinnedTab] Failed to navigate back to pinned URL:', err);
            }
        });
    }

    // Set up action button
    actionButton.classList.remove('tab-close');
    actionButton.classList.add(isBookmarkOnly ? 'tab-remove' : 'tab-close');
    actionButton.innerHTML = isBookmarkOnly ? '−' : '×';
    actionButton.title = isBookmarkOnly ? 'Remove Bookmark' : 'Close Tab';
    actionButton.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (e.button !== MOUSE_BUTTON.LEFT) return;
        const activeSpace = spaces.find(s => s.id === activeSpaceId);
        Logger.log("activeSpace", activeSpace);
        const isCurrentlyPinned = activeSpace?.spaceBookmarks.includes(tab.id);
        await closeTab(tabElement, tab, isCurrentlyPinned, isBookmarkOnly);
    });

    // --- Function to update display based on overrides ---
    const updateDisplay = async () => {
        // For bookmark-only elements, just display the stored title
        if (isBookmarkOnly) {
            titleDisplay.textContent = tab.title || 'Bookmark'; // Use stored title
            titleDisplay.style.display = 'inline';
            titleInput.style.display = 'none';
            domainDisplay.style.display = 'none';
            return;
        }

        const overrides = await Utils.getTabNameOverrides();
        renderLiveTabLabel(tabElement, tab, overrides[tab.id]);

        // Ensure correct elements are visible
        titleDisplay.style.display = 'inline'; // Or 'block' if needed
        titleInput.style.display = 'none';
    };

    // --- Event Listeners for Editing (Only for actual tabs) ---
    if (!isBookmarkOnly) {
        let tabEditSession = null;
        let initialName = '';
        tabDetails.addEventListener('dblclick', (e) => {
            // Prevent dblclick on favicon or close button from triggering rename
            if (e.target === favicon || e.target === actionButton || isTabSelectionClick(e)) return;

            titleDisplay.style.display = 'none';
            domainDisplay.style.display = 'none'; // Hide domain while editing
            titleInput.style.display = 'inline-block'; // Or 'block'
            if (!tabEditSession) {
                tabEditSession = editorSessions.begin('tab', tab.id);
                initialName = titleInput.value.trim();
            }
            titleInput.select(); // Select text for easy replacement
            titleInput.focus(); // Focus the input
        });

        const saveOrCancelEdit = async (save, explicitlyConfirmed = false) => {
            const session = tabEditSession;
            if (!session) return;
            const newName = titleInput.value.trim();
            try {
                await editorSessions.complete(session, async () => {
                    if (save) {
                        const currentTab = await chrome.tabs.get(tab.id);
                        if (isPinned) {
                            if (explicitlyConfirmed || newName !== initialName) await savePinAlias(currentTab, tabElement, newName);
                        } else if (newName && newName !== currentTab.title) {
                            await Utils.setTabNameOverride(tab.id, tab.url, newName);
                        } else {
                            await Utils.removeTabNameOverride(tab.id);
                        }
                    }
                    const potentiallyUpdatedTab = await chrome.tabs.get(tab.id);
                    tab.title = potentiallyUpdatedTab.title;
                    tab.url = potentiallyUpdatedTab.url;
                    await updateDisplay();
                });
            } catch (error) {
                Logger.error("Error getting tab info or saving override:", error);
                alert(error.message);
            } finally {
                if (tabEditSession === session) tabEditSession = null;
            }
        };

        titleInput.addEventListener('blur', () => saveOrCancelEdit(true));
        titleInput.addEventListener('keydown', async (e) => {
            if (e.key === 'Enter') {
                e.preventDefault(); // Prevent potential form submission if wrapped
                await saveOrCancelEdit(true, true);
                titleInput.blur(); // Explicitly blur to hide input
            } else if (e.key === 'Escape') {
                await saveOrCancelEdit(false); // Cancel reverts input visually via updateDisplay
                titleInput.blur(); // Explicitly blur to hide input
            }
        });
    }

    // --- Initial Display ---
    await updateDisplay(); // Call initially to set the correct title/domain
    // Rendering can await bookmark/title metadata. Read the live state at the
    // end so an audio event during that work cannot leave a newly added row stale.
    let audioTab = tab;
    if (!isBookmarkOnly) {
        try { audioTab = await tabAudioEvents.read(() => chrome.tabs.get(tab.id)); } catch { audioTab = null; }
    }
    updateTabAudioIndicator(tabElement, audioTab, { live: !isBookmarkOnly });


    // Handle mousedown events (left-click to open, middle-click to close)
    // Middle-click never deletes a favorite that has no live tab.
    tabElement.addEventListener('auxclick', event => {
        if (event.button === MOUSE_BUTTON.MIDDLE) {
            event.preventDefault();
            if (isBookmarkOnly) return;
            closeTab(tabElement, tab, isPinned, isBookmarkOnly);
        }
    });
    // Activate after mouse-up so dragging an inactive tab does not rebuild its source.
    tabElement.addEventListener('click', async (event) => {
        if (event.button === MOUSE_BUTTON.MIDDLE) {
            event.preventDefault(); // Prevent default middle-click actions (like autoscroll)
            if (isBookmarkOnly) return;
            closeTab(tabElement, tab, isPinned, isBookmarkOnly);
        } else if (event.button === MOUSE_BUTTON.LEFT) {
            if (event.target === actionButton || event.target === titleInput) return;

            if (isTabSelectionClick(event)) {
                event.preventDefault();
                if (!isBookmarkOnly) extendTabSelection(tab.id, event);
                return;
            }

            if (!isBookmarkOnly) {
                selectOnlyTab(tab.id);
            }

            // Remove active class from all tabs and favicons
            clearAllActiveStates();

            const pinSpaceId = isPinned && tabElement.dataset.bookmarkId && tabElement.closest('.space')?.dataset.spaceId;
            const openPin = () => activatePinnedTabByURL(tab.url, pinSpaceId, tab.spaceName, tabElement.dataset.bookmarkId, tabElement);
            if (pinSpaceId && isBookmarkOnly) return openPin();

            let chromeTab = null;
            try {
                chromeTab = await chrome.tabs.get(tab.id);
            } catch (e) {
                Logger.log("Tab likely closed during archival.", e, tab);
            }

            if (pinSpaceId && !chromeTab) return openPin();

            if (isBookmarkOnly || !chromeTab) {
                Logger.log('Opening bookmark:', tab);
                isOpeningBookmark = true; // Set flag
                try {
                    // Get URL from dataset if tab object doesn't have it (archived tab case)
                    const tabUrl = tab.url || tabElement.dataset.url;
                    if (!tabUrl) {
                        Logger.error("Cannot open bookmark: No URL found for archived tab.");
                        isOpeningBookmark = false;
                        return;
                    }

                    // Check if tab is in archive and restore it
                    const archivedTabs = await Utils.getArchivedTabs();
                    const archivedTab = !isPinned && archivedTabs.find(t => t.url === tabUrl);

                    let targetSpaceId = activeSpaceId;
                    let bookmarkTitle = tab.title || tabElement.querySelector('.tab-title-display')?.textContent || 'Bookmark';

                    if (archivedTab) {
                        Logger.log('Found archived tab, restoring from archive:', archivedTab);
                        targetSpaceId = archivedTab.spaceId || activeSpaceId;
                        bookmarkTitle = archivedTab.name || bookmarkTitle;

                        // Restore the archived tab
                        const restoredTab = await Utils.restoreArchivedTab(archivedTab);

                        if (restoredTab) {
                            // Pin the restored tab if it was originally pinned
                            if (isPinned) {
                                await chrome.tabs.update(restoredTab.id, { pinned: true });
                            }

                            // Tab is already active from restore, but ensure it's activated
                            chrome.tabs.update(restoredTab.id, { active: true });
                            activateTabInDOM(restoredTab.id);

                            // Update space data
                            const space = spaces.find(s => s.id === targetSpaceId);
                            if (space) {
                                space.lastTab = restoredTab.id;
                                // If this was a pinned tab, ensure it's in spaceBookmarks
                                if (isPinned) {
                                    // Remove any stale tabId references (in case old tabId was still in array)
                                    if (tab.id) {
                                        space.spaceBookmarks = space.spaceBookmarks.filter(id => id !== tab.id);
                                    }
                                    // Add the new restored tabId
                                    if (!space.spaceBookmarks.includes(restoredTab.id)) {
                                        space.spaceBookmarks.push(restoredTab.id);
                                    }
                                }
                                saveSpaces();
                            }

                            // Ensure restored tab lands in correct Chrome position for this space.
                            await persistSpaceTabOrder(targetSpaceId, { source: 'arcify', movedTabId: restoredTab.id });

                            // Replace the element with the active tab element
                            if (isPinned) {
                                const pinnedUrl = tabElement.dataset.pinnedUrl || tabUrl;
                                const bookmarkId = tabElement.dataset.bookmarkId || null;
                                restoredTab.pinnedUrl = pinnedUrl;
                                restoredTab.bookmarkId = bookmarkId;
                                await Utils.setPinnedTabState(restoredTab.id, { pinnedUrl: pinnedUrl, bookmarkId: bookmarkId });
                            }
                            const updatedTabElement = await createTabElement(restoredTab, isPinned, false);
                            tabElement.replaceWith(updatedTabElement);
                            isOpeningBookmark = false;
                            return;
                        }
                        // The other sidebar completed this restore while we were opening the row.
                        isOpeningBookmark = false;
                        await refreshActiveSpaceUI();
                        return;
                    }

                    // Tab not found and not in archive, open as new bookmark
                    const space = spaces.find(s => s.id === targetSpaceId);
                    if (!space) {
                        Logger.error("Cannot open bookmark: Active space not found.");
                        isOpeningBookmark = false;
                        return;
                    }

                    // Get bookmark title from Chrome bookmarks if available
                    if (!tab.spaceName) {
                        // Try to find space name from targetSpaceId
                        const spaceWithTab = spaces.find(s => s.id === targetSpaceId);
                        if (spaceWithTab) {
                            tab.spaceName = spaceWithTab.name;
                        }
                    }

                    // Prepare bookmark data for opening
                    const bookmarkData = {
                        url: tabUrl,
                        title: bookmarkTitle,
                        spaceName: tab.spaceName || space.name,
                        pinnedUrl: tabElement.dataset.pinnedUrl || tabUrl,
                        bookmarkId: tabElement.dataset.bookmarkId || null
                    };

                    // Prepare context for BookmarkUtils
                    const context = {
                        spaces,
                        activeSpaceId: targetSpaceId,
                        currentWindow,
                        saveSpaces,
                        createTabElement,
                        activateTabInDOM,
                        Utils,
                        persistSpaceTabOrder,
                        getSpacePinNameDefaults
                    };

                    // Use shared bookmark opening logic
                    await BookmarkUtils.openBookmarkAsTab(bookmarkData, targetSpaceId, tabElement, context, isPinned);

                } catch (error) {
                    Logger.error("Error opening bookmark:", error);
                } finally {
                    isOpeningBookmark = false;
                    await pendingSpaceSaves;
                    await refreshActiveSpaceUI();
                    refreshCoordinator.schedule();
                }
            } else {
                // It's a regular tab, just activate it
                tabElement.classList.add('active');
                await Utils.focusTab(tab.id);
                // Store last active tab for the space
                const space = ownerOf(spaces, tab.id);
                if (space) {
                    space.lastTab = tab.id;
                    saveSpaces();
                }
            }
        }
    });

    // Set up drag handlers for all tabs (regular and bookmark-only)
    setupTabDragHandlers(tabElement);

    // --- Context Menu ---
    tabElement.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isBookmarkOnly && !selectedTabIds.has(tab.id)) {
            clearTabSelection();
        }
        const tabIds = isBookmarkOnly
            ? []
            : getContextTabIds(getSelectableTabIds(), selectedTabIds, tab.id);
        const currentSpace = isBookmarkOnly
            ? spaces.find(space => space.id === tabElement.closest('.space')?.dataset.spaceId)
            : ownerOf(spaces, tab.id);
        const entries = tabIds.length > 1
            ? tabIds.map(tabId => ({
                tabId, bookmarkId: document.querySelector(`.tab[data-tab-id="${tabId}"]`)?.dataset.bookmarkId
            }))
            : [{ tabId: isBookmarkOnly ? null : tab.id, bookmarkId: tabElement.dataset.bookmarkId }];
        // A bookmark or native tab change can outlast the selection that requested it.
        const menuRevision = selectionRevision;
        const clearMenuSelection = () => {
            if (selectionRevision === menuRevision) clearTabSelection();
        };
        const createFolder = currentSpace && (!isBookmarkOnly || entries[0].bookmarkId)
            ? () => createFolderWithItems(currentSpace.id, entries, clearMenuSelection)
            : null;
        const currentlyPinned = !isBookmarkOnly && currentSpace
            ? currentSpace.spaceBookmarks.includes(tab.id)
            : isPinned;
        const session = beginSidebarContextMenu(tabElement);
        try {
            const arcifyFolder = await getSidebarBookmarkRoot();
            const allBookmarkSpaceFolders = await chrome.bookmarks.getChildren(arcifyFolder.id);
            showTabContextMenu(
                session,
                e.pageX,
                e.pageY,
                tab,
                currentlyPinned,
                isBookmarkOnly,
                tabElement,
                closeTab,
                spaces,
                moveTabToSpace,
                setActiveSpace,
                allBookmarkSpaceFolders,
                createSpaceFromInactive,
                replaceBookmarkUrlWithCurrentUrl,
                moveFavoriteToSpace,
                tabIds.length > 1 ? {
                    tabIds,
                    pinnedCount: tabIds.filter(id => currentSpace.spaceBookmarks.includes(id)).length,
                    pin: ids => pinSelectedTabs(ids, currentSpace.id),
                    moveToSpace: (ids, spaceId) => moveTabsToSpace(ids, spaceId, currentSpace.id, tab.id),
                    createInactiveSpace: (name, ids) => createInactiveSpaceWithTabs(name, ids, currentSpace.id, tab.id),
                    archive: async ids => {
                        clearTabSelection();
                        for (const id of ids) await Utils.archiveTab(id, currentWindow.id, currentSpace?.id);
                    },
                    close: ids => closeSelectedTabs(ids, currentSpace.id),
                    clearSelection: clearMenuSelection
                } : null,
                createFolder,
                currentSpace ? async ids => {
                    const selected = await Promise.all(ids.map(id => getSelectedTabInSpace(id, currentSpace.id)));
                    const tabIds = selected.filter(Boolean).map(tab => tab.id);
                    if (!tabIds.length) return;
                    await requestFavorite('pin', currentSpace.id, { tabIds });
                    await updatePinnedFavicons();
                } : null,
                currentSpace ? () => unpinSelectedTabs(currentSpace.id, entries) : null
            );
        } catch (error) {
            session.close();
            Logger.warn('Could not open tab actions:', error);
        }
    });

    return tabElement;
}

async function createNewTab(callback = () => {}) {
    const spaceId = activeSpaceId;
    const tab = await chrome.tabs.create({ active: true, windowId: currentWindow.id });
    await spaceRequest('assign', { tabId: tab.id, spaceId });
    await adoptStoredSpaces(await spaceRequest('get'));
    if (typeof callback === 'function') callback();
    return tab;
}

async function createNewSpace() {
    Logger.log('Creating new space... Button clicked');
    isCreatingSpace = true;
    try {
        const spaceNameInput = document.getElementById('newSpaceName');
        const spaceColorSelect = document.getElementById('spaceColor');
        const spaceName = spaceNameInput.value.trim();
        const spaceColor = spaceColorSelect.value;

        if (!spaceName || spaces.some(space => space.name.toLowerCase() === spaceName.toLowerCase())) {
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


        // Create bookmark folder for new space, then anchor durable identity to it.
        const newSpaceFolder = await LocalStorage.getOrCreateSpaceFolder(spaceName);
        const registryEntry = await LocalStorage.getOrCreateSpaceRegistryEntry(newSpaceFolder.id, {
            name: spaceName,
            color: spaceColor,
        });

        const space = {
            id: registryEntry.spaceUuid,
            spaceUuid: registryEntry?.spaceUuid ?? Utils.generateUUID(),
            bookmarkFolderId: newSpaceFolder.id,
            uuid: registryEntry?.spaceUuid ?? Utils.generateUUID(),
            name: spaceName,
            color: spaceColor,
            spaceBookmarks: [],
            temporaryTabs: []
        };

        spaces.push(space);
        Logger.log('New space created:', { spaceId: space.id, spaceName: space.name, spaceColor: space.color });

        createSpaceElement(space);
        await updateSpaceSwitcher();
        await saveSpaces();
        await setActiveSpace(space.id);

        isCreatingSpace = false;
        // Reset the space creation UI and show space switcher
        const addSpaceBtn = document.getElementById('addSpaceBtn');
        const inputContainer = document.getElementById('addSpaceInputContainer');
        const spaceSwitcher = document.getElementById('spaceSwitcher');
        addSpaceBtn.classList.remove('active');
        inputContainer.classList.remove('visible');
        spaceSwitcher.style.opacity = '1';
        spaceSwitcher.style.visibility = 'visible';
    } catch (error) {
        showSpaceStoreError(error, 'bookmark_folder_unavailable');
        Logger.error('Error creating new space:', error);
    } finally {
        isCreatingSpace = false;
    }
}

function handleTabCreated(tab) {
    if (!isCreatingSpace && !tab.pinned && tab.windowId === currentWindow?.id) refreshCoordinator.invalidateSpaces();
}


function handleTabUpdate(tabId, changeInfo, tab) {
    if (changeInfo.audible !== undefined || changeInfo.mutedInfo !== undefined) {
        tabAudioEvents.record(tab, currentWindow?.id);
        updateWindowTabAudio(document, tab, currentWindow?.id, toggleFavoriteMute);
    }
    if (isAudioOnlyTabChange(changeInfo)) return;
    if (changeInfo.pinned === false && releasingFavoriteTabs.has(tabId)) return;
    const faviconChanged = changeInfo.favIconUrl !== undefined;
    if (faviconChanged) invalidateSidebarFavicons(tab.url);
    if (openingBookmark()) {
        return;
    }
    chrome.windows.getCurrent({ populate: false }, async (currentWindow) => {
        if (tab.windowId !== currentWindow.id) return;
        Logger.log('Tab updated:', tabId, changeInfo, spaces);

        // Update tab element if it exists
        const tabElement = document.querySelector(`[data-tab-id="${tabId}"]`);
        if (tabElement) {
            // Update Favicon if URL changed
            if (changeInfo.url || faviconChanged) {
                const img = tabElement.querySelector('img');
                if (img) {
                    const favorite = tabElement.classList.contains('pinned-favicon');
                    const url = favorite ? tabElement.dataset.pinnedUrl || tab.url : tab.url;
                    setSidebarFavicon(img, url, favorite ? '96' : '16');
                }
            }

            const titleDisplay = tabElement.querySelector('.tab-title-display');
            const domainDisplay = tabElement.querySelector('.tab-domain-display');
            const titleInput = tabElement.querySelector('.tab-title-input'); // Get input element
            if (changeInfo.pinned !== undefined) {
                if (changeInfo.pinned) {
                    // Chrome-native-pinning a favorite must NOT delete its bookmark — the
                    // bookmark is the only durable record of the favorite. We only detach the
                    // runtime binding (remove the tab-id from the space arrays + pinned state)
                    // so the favorite persists as an unrealized bookmark and re-binds on unpin.

                    const spaceRowSelector = `.tab[data-tab-id="${tabId}"]`;
                    const wasSpacePin = Boolean(document.querySelector(spaceRowSelector)?.dataset.bookmarkId) ||
                        spaces.some(space => space.spaceBookmarks.includes(tabId));
                    // Remove tab from all spaces data when it becomes pinned
                    spaces.forEach(space => {
                        space.spaceBookmarks = space.spaceBookmarks.filter(id => id !== tabId);
                        space.temporaryTabs = space.temporaryTabs.filter(id => id !== tabId);
                    });
                    await Utils.removePinnedTabState(tabId);
                    saveSpaces();
                    editorSessions.dispose('tab', tabId);
                    const spaceRow = document.querySelector(spaceRowSelector);
                    if (spaceRow) {
                        disposeEditorsInElement(spaceRow);
                        spaceRow.remove();
                    }
                    // Membership already reflects the native pin in this sidebar,
                    // so adopting its storage write may skip rendering. Rebuild
                    // the bookmark projection to reveal the saved-only row.
                    if (wasSpacePin) scheduleBookmarkRefresh();
                } else {
                    try {
                        await moveTabToSpace(tabId, activeSpaceId, false /* pinned */);
                    } catch (error) {
                        Logger.warn('Could not restore unpinned tab to its space:', error);
                        refreshCoordinator.invalidateSpaces();
                    }
                }
                // Update pinned favicons for both pinning and unpinning
                updatePinnedFavicons();
            } else if (titleDisplay && domainDisplay && titleInput) { // Check if elements exist
                // Don't update if the input field is currently focused
                if (document.activeElement !== titleInput) {
                    const overrides = await Utils.getTabNameOverrides();
                    const pinnedUrl = tabElement.dataset.pinnedUrl || (await Utils.getPinnedTabState(tabId))?.pinnedUrl;
                    renderLiveTabLabel(tabElement, tab, overrides[tabId], pinnedUrl);
                }
            }
            let faviconElement = tabElement.querySelector('.tab-favicon');
            if (!faviconElement) {
                // fallback to img element
                faviconElement = tabElement.querySelector('img');
            }
            if (changeInfo.url && faviconElement) {
                // Do NOT auto-overwrite the pinned bookmark URL on navigation.
                // Instead, make favicon look actionable and show the Arc-like label only on favicon hover.
                tabElement.dataset.url = tab.url;
                if (tabElement.closest('[data-tab-type="pinned"]')) {
                    const pinnedUrl = tabElement.dataset.pinnedUrl || (await Utils.getPinnedTabState(tabId))?.pinnedUrl;
                    const shouldEnableBack = isAwayFromPin(tab.url, pinnedUrl);
                    faviconElement.classList.toggle('pinned-back', shouldEnableBack);
                    faviconElement.title = shouldEnableBack ? 'Back to Pinned URL' : '';
                    const slash = tabElement.querySelector('.tab-url-changed-slash');
                    if (slash) slash.classList.toggle('visible', shouldEnableBack);
                }
            } else if (!faviconElement) {
                Logger.log('No favicon element found', faviconElement, tabElement);
            }
            // Update active state when tab's active state changes
            if (changeInfo.active !== undefined && changeInfo.active) {
                activateTabInDOM(tabId);
            }
            if (changeInfo.status == 'complete' || changeInfo.status == 'loading') {
                // Scroll to the newly created tab
                scrollToTab(tabId, 100);
            }
        }
    });
}

const removingTabIds = new Set();
async function handleTabRemove(tabId) {
    removeCleanCandidate(tabId);
    tabAudioEvents.forget(tabId);
    if (removingTabIds.has(tabId)) return;
    removingTabIds.add(tabId);
    const tabElement = document.querySelector(`[data-tab-id="${tabId}"]`);
    // Capture the durable row before an authoritative storage refresh removes
    // the tab's live membership. Native removal has already happened; only the
    // sidebar projection waits for motion.
    const persistentRow = Boolean(tabElement?.dataset.bookmarkId ||
        ownerOf(spaces, tabId)?.spaceBookmarks.includes(tabId));
    pendingMutationCount++;
    try {
        const reconcile = () => reconcileRemovedTab(tabId, tabElement, persistentRow);
        await withRemovedTabMotion(tabElement?.classList.contains('tab') ? tabElement : null,
            reconcile, { collapse: !persistentRow });
    } catch (error) {
        Logger.warn('Could not reconcile closed tab:', error);
        refreshCoordinator.invalidateSpaces();
    } finally {
        removingTabIds.delete(tabId);
        pendingMutationCount--;
        refreshCoordinator.schedule();
    }
}

async function reconcileRemovedTab(tabId, tabElement, isPinned) {
    Logger.log('Tab removed:', tabId);
    editorSessions.dispose('tab', tabId);
    if (selectedTabIds.delete(tabId)) selectionRevision++;
    if (selectionAnchorTabId === tabId) selectionAnchorTabId = null;
    syncTabSelectionUI();
    await Utils.removePinnedTabState(tabId);
    if (tabElement?.classList.contains('pinned-favicon')) {
        await updatePinnedFavicons();
        return;
    }
    if (!tabElement) return;
    Logger.log("tabElement", tabElement);

    if (isPinned && tabElement.dataset.bookmarkId) {
        try {
            const [bookmark] = await chrome.bookmarks.get(tabElement.dataset.bookmarkId);
            if (bookmark?.url) {
                const row = await createTabElement({ id: null, title: bookmark.title,
                    url: bookmark.url, pinnedUrl: bookmark.url, bookmarkId: bookmark.id }, true, true);
                tabElement.replaceWith(row);
            } else tabElement.remove();
        } catch { tabElement.remove(); }
    } else tabElement.remove();

    // Remove tab from spaces
    spaces.forEach(space => {
        space.spaceBookmarks = space.spaceBookmarks.filter(id => id !== tabId);
        space.temporaryTabs = space.temporaryTabs.filter(id => id !== tabId);
    });

    saveSpaces();

    // Update pinned favicons to show/hide placeholder when last pinned tab is removed
    updatePinnedFavicons();
}

// Prevent overlapping membership changes for the same tab.
const processingTabMoves = new Set();

async function findFavoriteSpace(tabId) {
    try {
        const [owner] = await requestFavorite('owner', activeSpaceId, { tabId });
        return owner?.spaceId;
    } catch (error) {
        Logger.warn('Could not read the active Favorite’s Space:', error);
        return null;
    }
}

async function handleTabActivated(tabId) {
    if (isCreatingSpace) {
        Logger.log('Skipping tab creation handler - space is being created');
        return;
    }
    Logger.log('Tab activated:', tabId);
    if (isDraggingTab) tabPointerDrag.cancel();
    selectOnlyTab(tabId);
    const spaceWithTab = ownerOf(spaces, tabId);
    if (!spaceWithTab) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const favoriteSpaceId = tab?.pinned ? await findFavoriteSpace(tab.id) : null;
        if (activeChromeTabId !== tabId) return;
        if (favoriteSpaceId && favoriteSpaceId !== activeSpaceId) await setActiveSpace(favoriteSpaceId, false);
    } else {
        spaceWithTab.lastTab = tabId;
        saveSpaces();
        if (spaceWithTab.id !== activeSpaceId) {
            spaceSwipe?.cancel();
            closeCleanPreview();
            removalMotion.clear();
            activeSpaceId = spaceWithTab.id;
            await activateSpaceInDOM(spaceWithTab.id, spaces, updateSpaceSwitcher);
            await refreshActiveSpaceUI();
        }
    }

    if (activeChromeTabId !== tabId) return;
    activateTabInDOM(tabId);
    scrollToTab(tabId, 0);
}

function countBookmarks(node) {
    if (node.url) return 1;
    return (node.children || []).reduce((sum, child) => sum + countBookmarks(child), 0);
}

async function deleteSpace(spaceId) {
    Logger.log('Deleting space:', spaceId);
    const space = spaces.find(s => s.id === spaceId);
    if (space) {
        const folderToDelete = await getSpaceBookmarkFolder(space);
        // Another sidebar or Settings can change the default while confirmation is open.
        const saved = await chrome.storage.local.get(['spaces', 'defaultSpaceName']);
        const current = saved.spaces?.find(item => item.id === spaceId);
        if (!current || current.bookmarkFolderId !== folderToDelete.id) {
            throw new Error('The space bookmark folder has changed. Reopen its menu to try again.');
        }
        if (resolveDefaultSpace(saved.spaces, saved.defaultSpaceName || 'Home')?.id === spaceId) {
            throw new Error('The default space cannot be deleted.');
        }
        editorSessions.dispose('folder-pending', spaceId);
        editorSessions.dispose('space', spaceId);
        await chrome.bookmarks.removeTree(folderToDelete.id);
        await LocalStorage.removeSpaceRegistryEntry(folderToDelete.id);
        // Close live tabs owned by the deleted space.
        const ownedTabs = (await chrome.tabs.query({})).filter(t => ownerOf(spaces, t.id)?.id === spaceId);

        // Remove space from array
        spaces = spaces.filter(s => s.id !== spaceId);
        await saveSpaces();
        if (ownedTabs.length) await chrome.tabs.remove(ownedTabs.map(t => t.id));

        // Remove space element from DOM
        const spaceElement = document.querySelector(`[data-space-id="${spaceId}"]`);
        if (spaceElement) {
            disposeEditorsInElement(spaceElement);
            spaceElement.remove();
        }

        // If this was the active space, switch to another space
        if (activeSpaceId === spaceId && spaces.length > 0) {
            await setActiveSpace(spaces[0].id);
        }

        // Save changes
        saveSpaces();
        await updateSpaceSwitcher();
    }
}

////////////////////////////////////////////////////////////////
// -- Helper Functions
////////////////////////////////////////////////////////////////

/**
 * Scrolls to make a tab visible in the sidebar
 * @param {number} tabId - The ID of the tab to scroll to
 * @param {number} timeout - Timeout in milliseconds to wait before scrolling
 */
function scrollToTab(tabId, timeout = 0) {
    setTimeout(() => {
        const tabElement = document.querySelector(`[data-tab-id="${tabId}"]`);
        if (tabElement) {
            const spaceElement = tabElement.closest('[data-space-id]');
            if (spaceElement) {
                const spaceContent = spaceElement.querySelector('.space-content');
                if (spaceContent) {
                    const tabRect = tabElement.getBoundingClientRect();
                    const spaceContentRect = spaceContent.getBoundingClientRect();

                    // Check if the tab is visible in the space content
                    const isTabVisible = tabRect.top >= spaceContentRect.top && tabRect.bottom <= spaceContentRect.bottom;

                    if (!isTabVisible) {
                        Logger.log('[ScrollDebug] Scrolling to show tab');
                        // Scroll to make the tab visible
                        const scrollTop = spaceContent.scrollTop + (tabRect.top - spaceContentRect.top);
                        spaceContent.scrollTop = scrollTop;
                    } else {
                        Logger.log('[ScrollDebug] Tab is already visible, no scroll needed');
                    }
                } else {
                    Logger.log('[ScrollDebug] Space content not found, no scroll needed');
                }
            } else {
                Logger.log('[ScrollDebug] Space not found, no scroll needed');
            }
        } else {
            Logger.log('[ScrollDebug] Tab not found, no scroll needed');
        }
    }, timeout);
}

async function moveTabToSpace(tabId, spaceId, pinned = false, openerTabId = null) {
    if (!spaces.some(s => s.id === spaceId)) return;
    processingTabMoves.add(tabId);
    try {
    // Native pin teardown can emit an unpin update after the tab has closed.
    // Validate before changing membership or removing its old projection.
    let chromeTab;
    try {
        chromeTab = await chrome.tabs.get(tabId);
    } catch (error) {
        if (/No tab with id:/i.test(error?.message || String(error))) return;
        throw error;
    }
    // The destination may have disappeared while the native lookup was pending.
    const space = spaces.find(s => s.id === spaceId);
    if (!space) {
        Logger.warn(`Space with ID ${spaceId} not found.`);
        return;
    }
    // Remove tab from its original space data first
    const sourceSpace = spaces.find(s =>
        s.temporaryTabs.includes(tabId) || s.spaceBookmarks.includes(tabId)
    );
    if (sourceSpace && sourceSpace.id !== spaceId) {
        sourceSpace.temporaryTabs = sourceSpace.temporaryTabs.filter(id => id !== tabId);
        sourceSpace.spaceBookmarks = sourceSpace.spaceBookmarks.filter(id => id !== tabId);
        sourceSpace.lastTab = null;
    }

    // 3. Update local space data
    // Remove tab from both arrays just in case
    space.spaceBookmarks = space.spaceBookmarks.filter(id => id !== tabId);
    space.temporaryTabs = space.temporaryTabs.filter(id => id !== tabId);
    space.lastTab = tabId;

    if (pinned) {
        space.spaceBookmarks.push(tabId);
    } else {
        const openerIndex = space.temporaryTabs.indexOf(openerTabId);
        if (openerIndex >= 0) space.temporaryTabs.splice(openerIndex + 1, 0, tabId);
        else space.temporaryTabs.push(tabId);
    }

    // 4. Update the UI (remove tab element from old section, create it in new section)
    // The Favorites grid owns its tile and button, even during native unpin.
    const oldTabElement = document.querySelector(`.tab[data-tab-id="${tabId}"]`);
    oldTabElement?.remove();

    // Add a fresh tab element if needed
    const spaceElement = document.querySelector(`[data-space-id="${spaceId}"]`);
    if (spaceElement) {
        const containerSelector = pinned ? '[data-tab-type="pinned"]' : '[data-tab-type="temporary"]';
        const container = spaceElement.querySelector(containerSelector);

        if (chromeTab.windowId !== currentWindow.id) { await saveSpaces(); return; }
        const tabElement = await createTabElement(chromeTab, pinned);
        if (container.children.length > 1) {
            if (openerTabId) {
                let tabs = container.querySelectorAll(`.tab`);
                const openerTabIndex = Array.from(tabs).findIndex(tab => tab.dataset.tabId == openerTabId);
                if (openerTabIndex + 1 < tabs.length) {
                    const tabToInsertBefore = tabs[openerTabIndex + 1];
                    container.insertBefore(tabElement, tabToInsertBefore);
                } else {
                    container.appendChild(tabElement);
                }
            } else {
                if (pinned) {
                    // Add to the bottom after all existing elements
                    container.appendChild(tabElement);
                } else {
                    // Render temporary tabs in extension order
                    const ownedTabs = await getOwnedTabs(spaceId);
                    const currentTabIndex = ownedTabs.findIndex(t => t.id === tabId);

                    if (currentTabIndex !== -1 && ownedTabs.length > 1) {
                        // First, add the new tab element to the container so it can be found in the filter
                        container.appendChild(tabElement);

                        // Filter to only include tabs in the temporary container (including the new one)
                        const tabsInContainer = ownedTabs.filter(t => {
                            return container.querySelector(`.tab[data-tab-id="${t.id}"]:not(.favorite-fallback)`);
                        });

                        // Apply invert order if enabled
                        const invertTabOrder = await Utils.getInvertTabOrder();
                        if (invertTabOrder) {
                            tabsInContainer.reverse();
                        }

                        // Re-append all tabs in correct order (including the new one)
                        tabsInContainer.forEach(t => {
                            const el = container.querySelector(`.tab[data-tab-id="${t.id}"]`);
                            if (el) {
                                container.appendChild(el);
                            }
                        });
                    } else {
                        // Fallback: use simple insert logic
                        const invertTabOrder = await Utils.getInvertTabOrder();
                        if (invertTabOrder) {
                            container.insertBefore(tabElement, container.firstChild);
                        } else {
                            container.appendChild(tabElement);
                        }
                    }
                }
            }
        } else {
            container.appendChild(tabElement);
        }
    }

    // 5. Save the updated spaces to storage
    saveSpaces();
    } finally {
        // Always release the processing lock, even on the early `space not found`
        // return or any throw above — otherwise future moves for this tab are ignored.
        processingTabMoves.delete(tabId);
    }
}

// The bookmark is the durable favorite, so move it before reassigning any live tab that uses it.
function moveFavoriteToSpace(tab, tabElement, spaceId) {
    return withSpacePinMoves(() => moveFavoriteBookmarkAndTabs(tab, tabElement, spaceId));
}

async function moveFavoriteBookmarkAndTabs(tab, tabElement, spaceId) {
    const target = spaces.find(s => s.id === spaceId);
    const source = tab.id
        ? ownerOf(spaces, tab.id)
        : spaces.find(s => s.id === tabElement.closest('.space')?.dataset.spaceId);
    if (!target || !source || source.id === target.id) return;
    const binding = tab.id ? await Utils.getPinnedTabState(tab.id) : null;
    const bookmark = await getSpaceBookmarkById(source, tabElement.dataset.bookmarkId || binding?.bookmarkId);
    if (!bookmark) throw new Error('The favorite binding is no longer valid for this space.');
    const targetFolder = await getSpaceBookmarkFolder(target);
    const boundTabIds = (await getTabsBoundToBookmark(source, bookmark.id)).filter(id => id !== tab.id);
    await chrome.bookmarks.move(bookmark.id, { parentId: targetFolder.id });
    if (tab.id) {
        await moveTabToSpace(tab.id, target.id, true);
    } else {
        disposeEditorsInElement(tabElement);
        tabElement.remove();
    }
    for (const id of boundTabIds) await moveTabToSpace(id, target.id, true);
    await pendingSpaceSaves;
}

// A favorite can be open in several windows, and each of those tabs follows its bookmark.
async function getTabsBoundToBookmark(space, bookmarkId) {
    const bindings = await Utils.getPinnedTabStates();
    const liveTabIds = new Set((await chrome.tabs.query({})).map(t => t.id));
    return space.spaceBookmarks.filter(id => liveTabIds.has(id) && String(bindings[id]?.bookmarkId) === String(bookmarkId));
}

// Reusable function to set up folder context menu
function setupFolderContextMenu(folderElement, space) {
    folderElement.addEventListener('contextmenu', async (e) => {
        if (e.target.closest('.tab')) return;
        e.preventDefault();
        e.stopPropagation();

        const session = beginSidebarContextMenu(folderElement.querySelector('.folder-header') || folderElement);
        try {
            const contextMenu = document.createElement('div');
            contextMenu.classList.add('context-menu', 'folder-context-menu');
            contextMenu.setAttribute('role', 'menu');
            contextMenu.setAttribute('aria-label', 'Folder actions');
            contextMenu.style.position = 'fixed';
            contextMenu.style.left = `${e.clientX}px`;
            contextMenu.style.top = `${e.clientY}px`;

            const spaceElement = folderElement.closest('.space');
            const spaceFolder = await getSpaceBookmarkFolder(space);
            const folderId = folderElement.dataset.bookmarkId;
            if (folderId && await canCreateFolder(spaceFolder.id, folderId)) {
                const newFolderOption = document.createElement('button');
                newFolderOption.type = 'button';
                newFolderOption.classList.add('context-menu-item');
                newFolderOption.setAttribute('role', 'menuitem');
                newFolderOption.textContent = 'New Folder';
                newFolderOption.addEventListener('click', async () => {
                    session.close();
                    await createNewFolder(spaceElement, folderElement);
                });
                contextMenu.appendChild(newFolderOption);
            }

            const renameOption = document.createElement('button');
            renameOption.type = 'button';
            renameOption.classList.add('context-menu-item');
            renameOption.setAttribute('role', 'menuitem');
            renameOption.textContent = 'Rename';
            renameOption.addEventListener('click', () => {
                session.close();
                folderNameEditors.get(folderElement)?.();
            });
            contextMenu.appendChild(renameOption);

            const parentId = String(folderElement.parentElement.closest('.folder')?.dataset.bookmarkId || spaceFolder.id);
            // Chrome reads a same-parent move index before removing the node, so moving to
            // index + 1 is a no-op; swap by moving the later sibling to the earlier index.
            const findSwap = (siblings, offset) => {
                const folderIndex = siblings.findIndex(sibling => String(sibling.id) === String(folderId));
                const neighborIndex = folderIndex + offset;
                if (folderIndex === -1 || neighborIndex < 0 || neighborIndex >= siblings.length) return null;
                return { id: siblings[Math.max(folderIndex, neighborIndex)].id, index: Math.min(folderIndex, neighborIndex) };
            };
            const siblings = await chrome.bookmarks.getChildren(parentId);
            for (const [label, offset] of [['Move Up', -1], ['Move Down', 1]]) {
                if (!findSwap(siblings, offset)) continue;

                const moveOption = document.createElement('button');
                moveOption.type = 'button';
                moveOption.setAttribute('role', 'menuitem');
                moveOption.classList.add('context-menu-item');
                moveOption.textContent = label;
                moveOption.addEventListener('click', async () => {
                    session.close();
                    try {
                        const swap = findSwap(await chrome.bookmarks.getChildren(parentId), offset);
                        if (swap) await chrome.bookmarks.move(swap.id, { parentId, index: swap.index });
                    } catch (error) {
                        Logger.error('Error moving folder:', error);
                    }
                });
                contextMenu.appendChild(moveOption);
            }

            const deleteOption = document.createElement('button');
            deleteOption.type = 'button';
            deleteOption.classList.add('context-menu-item');
            deleteOption.setAttribute('role', 'menuitem');
            deleteOption.textContent = 'Delete Folder';
            deleteOption.addEventListener('click', async () => {
                session.close();
                if (confirm('Are you sure you want to delete this folder and all its contents?')) {
                    if (folderId) await chrome.bookmarks.removeTree(folderId);
                    editorSessions.dispose('folder', folderId);
                    const parentFolder = folderElement.parentElement.closest('.folder');
                    disposeEditorsInElement(folderElement);
                    folderElement.remove();
                    if (parentFolder) updateFolderPlaceholder(parentFolder);
                    updatePinnedSectionPlaceholders();
                }
            });

            contextMenu.appendChild(deleteOption);
            if (!session.open(contextMenu)) return;

            const menuRect = contextMenu.getBoundingClientRect();
            const gutter = 8;
            contextMenu.style.left = `${Math.max(gutter, Math.min(e.clientX, window.innerWidth - menuRect.width - gutter))}px`;
            contextMenu.style.top = `${Math.max(gutter, Math.min(e.clientY, window.innerHeight - menuRect.height - gutter))}px`;
            contextMenu.querySelector('.context-menu-item')?.focus();
        } catch (error) {
            session.close();
            Logger.warn('Could not open folder actions:', error);
        }
    });
}
