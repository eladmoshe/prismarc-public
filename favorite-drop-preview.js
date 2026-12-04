import { MAX_FAVORITES, getFavoriteDropTarget } from './native-favorites.js';
import { wrapSidebarFavicon } from './sidebar-favicon.js';

const isTile = element => element?.classList.contains('favorite-tile');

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
        if (this.slots.some(slot => {
            if (!slot.isConnected) return false;
            const rect = bounds(slot);
            return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        })) return this.before;

        const target = getFavoriteDropTarget(this.grid, x, y, button => bounds(button.parentElement));
        if (!target?.classList.contains('pinned-favicon')) return null;
        const tile = target.parentElement;
        const { left, right } = bounds(tile);
        if (x < (left + right) / 2) return tile;
        let next = tile.nextElementSibling;
        while (next && (!isTile(next) || next.hidden || next.firstElementChild.classList.contains('dragging'))) {
            next = next.nextElementSibling;
        }
        return next;
    }

    move(rows, x, y) {
        const tabIds = new Set(rows.map(row => row.dataset.tabId));
        const tiles = [...this.grid.querySelectorAll('.favorite-tile')];
        const moving = tiles.filter(tile => tabIds.has(tile.firstElementChild.dataset.tabId));
        const full = tabIds.size > moving.length && tiles.length + tabIds.size - moving.length > MAX_FAVORITES;
        this.grid.classList.add('drag-over');
        this.grid.classList.toggle('favorite-drop-full', full);
        if (full) {
            this.resetSlots();
            this.grid.style.setProperty('--favorite-full-message-top', `${this.grid.scrollTop + this.grid.clientHeight / 2}px`);
            return false;
        }
        if (!this.slots.length) {
            this.grid.style.setProperty('--favorite-empty-drop-height', `${this.grid.clientHeight}px`);
            this.hiddenTiles = moving;
            moving.forEach(tile => { tile.hidden = true; });
            this.slots = rows.map(row => {
                const slot = this.grid.ownerDocument.createElement('div');
                slot.className = 'favorite-drop-slot';
                slot.inert = true;
                slot.setAttribute('aria-hidden', 'true');
                const icon = row.querySelector('.sidebar-favicon > img');
                if (icon) slot.append(wrapSidebarFavicon(icon.cloneNode()));
                return slot;
            });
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
        return [...this.grid.querySelectorAll('.favorite-tile:not([hidden])')].map(tile =>
            [tile, tile.getBoundingClientRect()]);
    }

    animateTiles(previous) {
        for (const [tile, from] of previous) {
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
        this.slots = [];
        this.hiddenTiles = [];
        this.before = null;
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
