export class RefreshCoordinator {
    constructor({ readSpaces, adoptSpaces, render, isBusy = () => false, onError = () => {}, delay = 100, maxRetries = 3,
        schedule = (callback, timeout) => globalThis.setTimeout(callback, timeout),
        cancel = timer => globalThis.clearTimeout(timer) }) {
        this.readSpaces = readSpaces;
        this.adoptSpaces = adoptSpaces;
        this.render = render;
        this.isBusy = isBusy;
        this.onError = onError;
        this.delay = delay;
        this.maxRetries = maxRetries;
        this.scheduleFn = schedule;
        this.cancelFn = cancel;
        this.bookmarkGeneration = 0;
        this.handledBookmarkGeneration = 0;
        this.spacesGeneration = 0;
        this.handledSpacesGeneration = 0;
        this.renderPending = false;
        this.running = false;
        this.timer = null;
        this.retryCount = 0;
    }

    invalidateBookmarks() {
        this.bookmarkGeneration++;
        this.retryCount = 0;
        this.schedule();
    }

    invalidateSpaces() {
        this.spacesGeneration++;
        this.retryCount = 0;
        this.schedule();
    }

    schedule(delay = this.delay) {
        if (this.timer !== null) this.cancelFn(this.timer);
        this.timer = this.scheduleFn(() => {
            this.timer = null;
            return this.drain().catch(this.onError);
        }, delay);
    }

    retry() {
        this.retryCount = 0;
        this.schedule();
    }

    async drain() {
        if (this.running) return;
        const hasBookmarkWork = this.bookmarkGeneration > this.handledBookmarkGeneration;
        if (!hasBookmarkWork && this.spacesGeneration === this.handledSpacesGeneration) return;
        if (this.isBusy()) return;

        this.running = true;
        const generation = this.bookmarkGeneration;
        const spacesGeneration = this.spacesGeneration;
        let failed = false;
        try {
            const next = await this.readSpaces();
            if (this.isBusy()) return;
            const adoption = await this.adoptSpaces(next);
            const metadataNeedsRender = typeof adoption === 'object' ? adoption.needsRender : adoption;
            this.renderPending ||= Boolean(metadataNeedsRender);
            if (this.isBusy() || adoption?.completed === false) return;
            if (this.renderPending || hasBookmarkWork) {
                const renderCompleted = await this.render();
                if (renderCompleted === false || this.isBusy()) return;
                this.renderPending = false;
            }
            this.handledSpacesGeneration = spacesGeneration;
            this.handledBookmarkGeneration = generation;
            this.retryCount = 0;
        } catch (error) {
            failed = true;
            this.onError(error);
            if (this.retryCount < this.maxRetries) {
                const retryDelay = this.delay * (2 ** this.retryCount);
                this.retryCount++;
                this.schedule(retryDelay);
            }
        } finally {
            this.running = false;
            if (!failed && (this.spacesGeneration > spacesGeneration || this.bookmarkGeneration > generation)) {
                this.schedule();
            }
        }
    }
}
