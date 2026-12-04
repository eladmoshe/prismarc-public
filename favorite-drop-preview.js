import { MAX_FAVORITES, getFavoriteDropTarget } from './native-favorites.js';
import { wrapSidebarFavicon } from './sidebar-favicon.js';

const isTile = element => element?.classList.contains('favorite-tile');
const isAvailableTile = element => isTile(element) && !element.hidden &&
    !element.firstElementChild.classList.contains('dragging');

function nextTile(tile) {
    let next = tile.nextElementSibling;
    while (next && !isAvailableTile(next)) next = next.nextElementSibling;
    return next;
}

export class FavoriteDropPreview {
    constructor(grid) {
        this.grid = grid;
        this.slots = [];
        this.hiddenTiles = [];
        this.animations = [];
        this.reducedMotion = grid.ownerDocument.defaultView.matchMedia('(prefers-reduced-motion: reduce)');
    }

    insertionTarget(x, y) {
        const gridRect = this.grid.getBoundingClientRect();
        // Offset geometry stays anchored to the grid while neighboring tiles animate.
        const bounds = tile => {
            const left = gridRect.left + tile.offsetLeft - this.grid.scrollLeft;
            const top = gridRect.top + tile.offsetTop - this.grid.scrollTop;
            return { left, top, right: left + tile.offsetWidth, bottom: top + tile.offsetHeight };
        };
        const snap = this.reorderSnap || 0;
        if (this.slots.some(slot => {
            if (!slot.isConnected) return false;
            const rect = bounds(slot);
            return x >= rect.left - snap && x <= rect.right + snap && y >= rect.top - snap && y <= rect.bottom + snap;
        })) return this.before;

        const target = getFavoriteDropTarget(this.grid, x, y, button => bounds(button.parentElement));
        if (!target?.classList.contains('pinned-favicon')) return null;
        const tile = target.parentElement;
        if (this.reorderingTile) {
            // Passing into a neighbor's cell swaps positions in either direction.
            return this.slots[0].compareDocumentPosition(tile) & Node.DOCUMENT_POSITION_FOLLOWING ? nextTile(tile) : tile;
        }
        const { left, right } = bounds(tile);
        return x < (left + right) / 2 ? tile : nextTile(tile);
    }

    dropTarget(x, y) {
        return this.slots[0]?.isConnected ? this.before : this.insertionTarget(x, y);
    }

    createTile(row, className) {
        const tile = this.grid.ownerDocument.createElement('div');
        tile.className = className;
        tile.inert = true;
        tile.setAttribute('aria-hidden', 'true');
        const icon = row.querySelector('.sidebar-favicon > img');
        if (icon) tile.append(wrapSidebarFavicon(icon.cloneNode()));
        return tile;
    }

    move(rows, x, y) {
        const reorder = rows[0].dataset.favoriteId;
        const tabIds = new Set(rows.map(row => row.dataset.tabId));
        const tiles = [...this.grid.querySelectorAll('.favorite-tile')];
        const moving = reorder ? [] : tiles.filter(tile => tabIds.has(tile.firstElementChild.dataset.tabId));
        const full = !reorder && tabIds.size > moving.length && tiles.length + tabIds.size - moving.length > MAX_FAVORITES;
        this.grid.classList.add('drag-over');
        this.grid.classList.toggle('favorite-drop-full', full);
        if (full) {
            this.resetSlots();
            this.grid.style.setProperty('--favorite-full-message-top', `${this.grid.scrollTop + this.grid.clientHeight / 2}px`);
            return false;
        }
        if (!this.slots.length) {
            this.slots = rows.map(row => this.createTile(row, 'favorite-drop-slot'));
            if (reorder) {
                this.slots[0].classList.add('favorite-reorder-slot');
                this.reorderingTile = rows[0].parentElement;
                this.reorderSnap = parseFloat(this.grid.ownerDocument.defaultView.getComputedStyle(this.grid).columnGap) / 2 || 0;
                this.before = nextTile(this.reorderingTile);
                this.reorderingTile.classList.add('favorite-reordering-source');
                this.grid.insertBefore(this.slots[0], this.before);
            } else {
                this.grid.style.setProperty('--favorite-empty-drop-height', `${this.grid.clientHeight}px`);
                this.hiddenTiles = moving;
                moving.forEach(tile => { tile.hidden = true; });
            }
        }
        const before = this.insertionTarget(x, y);
        if (this.before === before && this.slots[0].isConnected) return true;
        const previous = this.tilePositions();
        this.stopAnimations();
        const fragment = this.grid.ownerDocument.createDocumentFragment();
        fragment.append(...this.slots);
        this.grid.insertBefore(fragment, before);
        this.before = before;
        this.animateTiles(previous);
        return true;
    }

    tilePositions() {
        if (this.reducedMotion.matches) return [];
        const tiles = [...this.grid.querySelectorAll('.favorite-tile:not([hidden], .favorite-reordering-source)')];
        if (this.reorderingTile && this.slots[0].isConnected) tiles.push(this.slots[0]);
        return tiles.map(tile => [tile, tile.getBoundingClientRect()]);
    }

    animateTiles(previous) {
        for (const [tile, from] of previous) {
            if (!tile.isConnected) continue;
            const to = tile.getBoundingClientRect();
            const x = from.left - to.left;
            const y = from.top - to.top;
            if (Math.abs(x) + Math.abs(y) > 0.5) this.animations.push(tile.animate([
                { transform: `translate(${x}px, ${y}px)` }, { transform: 'translate(0, 0)' }
            ], { duration: 140, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }));
        }
    }

    stopAnimations() {
        this.animations.forEach(animation => animation.cancel());
        this.animations = [];
    }

    resetSlots() {
        this.stopAnimations();
        this.slots.forEach(slot => slot.remove());
        this.hiddenTiles.forEach(tile => { tile.hidden = false; });
        this.reorderingTile?.classList.remove('favorite-reordering-source');
        this.slots = [];
        this.hiddenTiles = [];
        this.before = null;
        this.reorderingTile = null;
        this.reorderSnap = 0;
        this.grid.style.removeProperty('--favorite-empty-drop-height');
    }

    clear({ animate = false } = {}) {
        const previous = animate && this.slots.length ? this.tilePositions() : [];
        this.resetSlots();
        this.grid.classList.remove('drag-over', 'favorite-drop-full');
        this.grid.style.removeProperty('--favorite-full-message-top');
        this.animateTiles(previous);
    }
}
