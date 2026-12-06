const DURATION = 225;
const TUCK = {
    tile: ['translate(0, -2px) scale(.95, .92)', 'translate(5px, -9px) scale(.64, .62)'],
    row: ['translate(0, -1px) scale(.985, .92)', 'translate(10px, -6px) scale(.89, .68)']
};

// Keep projection classes/identities out of the visual copy. Reuse the drag
// preview's row layout, but snapshot paint that depends on hover, theme or state.
function copyPaint(view, source, target, properties) {
    const style = view.getComputedStyle(source);
    for (const property of properties) target.style[property] = style[property];
}

function makeVisual(source, kind, view) {
    const copy = source.cloneNode(true);
    copy.className = `sidebar-removal-visual ${kind === 'row' ? 'tab-drag-preview-row' : 'sidebar-removal-tile'}`;
    const paint = ['backgroundColor', 'border', 'borderRadius', 'boxShadow', 'color'];
    if (kind === 'tile') {
        const face = copy.querySelector('.pinned-favicon');
        copyPaint(view, source.querySelector('.pinned-favicon'), face, paint);
        if (!face.dataset.tabId) face.querySelector('.sidebar-favicon').style.opacity = '.72';
        face.className = 'sidebar-removal-tile-face';
        // The hold indicator confirms the action on the real tile, not on the copy.
        copy.querySelector('.favorite-remove').remove();
    } else {
        copyPaint(view, source, copy, paint);
        if (copy.style.backgroundColor === 'rgba(0, 0, 0, 0)') copy.style.backgroundColor = 'var(--space-control-bg)';
        for (const selector of ['.tab-title-display', '.tab-domain-display', '.tab-favicon', '.tab-audio-indicator', '.tab-close, .tab-remove']) {
            const part = copy.querySelector(selector);
            if (part) copyPaint(view, source.querySelector(selector), part, ['color', 'opacity', 'marginInlineStart']);
        }
    }
    for (const part of [copy, ...copy.querySelectorAll('*')]) {
        for (const { name } of [...part.attributes]) {
            if (name === 'id' || name === 'draggable' || name === 'tabindex' || name.startsWith('data-')) part.removeAttribute(name);
        }
    }
    return copy;
}

// The model commits first. At projection removal, paint an inert copy over the
// departing item once; the live DOM can reflow or be replaced without waiting.
export class SidebarRemovalMotion {
    #exits = new Set();
    #epoch = 0;

    constructor(root) {
        this.root = root;
        const document = root.ownerDocument;
        const view = document.defaultView;
        this.reduced = view.matchMedia('(prefers-reduced-motion: reduce)');
        const clear = () => this.clear();
        this.reduced.addEventListener('change', clear);
        view.addEventListener('pagehide', clear);
        view.addEventListener('resize', clear);
        document.addEventListener('visibilitychange', clear);
        document.addEventListener('wheel', clear, { capture: true, passive: true });
        document.addEventListener('scroll', clear, { capture: true, passive: true });
    }

    get epoch() { return this.#epoch; }

    clear() {
        this.#epoch++;
        for (const finish of this.#exits) finish();
    }

    play(source, kind, clip, epoch) {
        const document = this.root.ownerDocument;
        const view = document.defaultView;
        if (epoch !== this.epoch || this.reduced.matches || document.hidden || !clip ||
            !source.isConnected || source.closest('[inert], [hidden], .space-content.hidden') ||
            !source.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;

        const rect = source.getBoundingClientRect();
        const bounds = clip.getBoundingClientRect();
        const left = Math.max(0, bounds.left), top = Math.max(0, bounds.top);
        const right = Math.min(view.innerWidth, bounds.right), bottom = Math.min(view.innerHeight, bounds.bottom);
        if (!rect.width || !rect.height || rect.right <= left || rect.left >= right ||
            rect.bottom <= top || rect.top >= bottom || right <= left || bottom <= top) return;

        const viewport = document.createElement('div');
        viewport.className = 'sidebar-removal-viewport';
        viewport.inert = true;
        viewport.setAttribute('aria-hidden', 'true');
        Object.assign(viewport.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
        const visual = makeVisual(source, kind, view);
        Object.assign(visual.style, { left: `${rect.left - left}px`, top: `${rect.top - top}px`,
            width: `${rect.width}px`, height: `${rect.height}px` });
        viewport.append(visual);
        this.root.append(viewport);

        let animation, timer;
        const finish = () => {
            this.#exits.delete(finish);
            clearTimeout(timer);
            viewport.remove();
            if (animation) {
                animation.onfinish = animation.oncancel = null;
                animation.cancel();
            }
        };
        try {
            const [lift, recede] = TUCK[kind];
            animation = visual.animate([
                { opacity: 1, transform: 'translate(0, 0) scale(1, 1)', easing: 'ease-out' },
                { offset: .22, opacity: .94, transform: lift, easing: 'cubic-bezier(.33, 0, .5, 1)' },
                { opacity: 0, transform: recede }
            ], { duration: DURATION, fill: 'forwards' });
            this.#exits.add(finish);
            animation.onfinish = animation.oncancel = finish;
            timer = setTimeout(finish, DURATION + 60);
        } catch {
            // Rendering (including environments without Web Animations) must never hold up removal.
            finish();
        }
    }
}
