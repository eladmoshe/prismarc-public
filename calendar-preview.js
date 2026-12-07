import {
    BUNDLED_CALENDAR_CLIENT_ID, CALENDAR_CLIENT_KEY, CALENDAR_DEFAULT_COLOR_KEY, CALENDAR_HIDE_TITLES_KEY,
    CALENDAR_SESSION_KEY, getCalendarDefaultColor, getCalendarHideTitles
} from './calendar-config.js';
import { connectCalendar, expireCalendarSession, getCalendarClient, getCalendarSession, handleCalendarPermissionRemoval } from './calendar-auth.js';
import { getLocalCalendarDay, HOUR, listCalendarEvents, placeCalendarEvents } from './calendar-events.js';

const PREVIEW_SELECTOR = '.pinned-favicon[data-calendar-favorite]';
const HOVER_DELAY = 380;
const LEAVE_DELAY = 200;
const CACHE_DURATION = 60_000;
const CONSENT_NOTICE = 'Google’s read-only permission covers events on all calendars you own. PrismArc reads only today’s events on the primary calendar of the Google account you choose. That account may differ from the one in the pinned tab.';

function applyEventColor(element, color) {
    if (!color) {
        element.style.removeProperty('--calendar-event-fill');
        element.style.removeProperty('--calendar-event-ink');
        return;
    }

    const toLinear = part => {
        const channel = parseInt(part, 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * toLinear(color.slice(1, 3)) +
        0.7152 * toLinear(color.slice(3, 5)) + 0.0722 * toLinear(color.slice(5, 7));
    // Choose the higher WCAG contrast ratio, which keeps text above 4.5:1 on any palette fill.
    const blackContrast = (luminance + 0.05) / 0.05;
    const whiteContrast = 1.05 / (luminance + 0.05);
    element.style.setProperty('--calendar-event-fill', color);
    element.style.setProperty('--calendar-event-ink', blackContrast >= whiteContrast ? '#000' : '#fff');
}

export class CalendarPreview {
    constructor(favorites, openTab) {
        this.favorites = favorites;
        this.openTab = openTab;
        this.card = document.createElement('section');
        this.card.id = 'calendarPreview';
        this.card.className = 'calendar-preview';
        this.card.setAttribute('role', 'dialog');
        this.card.setAttribute('aria-label', 'Google Calendar preview');
        this.card.tabIndex = -1;
        this.card.hidden = true;
        this.card.innerHTML = `
            <header class="calendar-preview-header">
                <div>
                    <h2>Google Calendar</h2>
                    <time class="calendar-preview-date" hidden></time>
                    <p class="calendar-preview-source" hidden>Primary Google Calendar</p>
                </div>
                <div class="calendar-preview-actions">
                    <button type="button" class="calendar-preview-refresh" title="Refresh" aria-label="Refresh" hidden>
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
                            stroke-linecap="round" stroke-linejoin="round">
                            <path d="M20.7 4v5.5h-5.5M3.3 20v-5.5h5.5M5 9.2a7.5 7.5 0 0 1 12.4-2.8l3.3 3.1M3.3 14.5l3.3 3.1A7.5 7.5 0 0 0 19 14.8"/>
                        </svg>
                    </button>
                    <button type="button" class="calendar-preview-settings" title="Calendar settings" aria-label="Calendar settings" hidden>
                        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
                            stroke-linecap="round" stroke-linejoin="round">
                            <path d="M10.1 3h3.8l.5 2.2 1.6.9 2.2-.7 1.9 3.3-1.7 1.6v1.9l1.7 1.5-1.9 3.3-2.2-.6-1.6.9-.5 2.2h-3.8l-.5-2.2-1.6-.9-2.2.6-1.9-3.3 1.7-1.5v-1.9L3.9 8.7l1.9-3.3 2.2.7 1.6-.9z" transform="translate(0 1)"/>
                            <circle cx="12" cy="12.3" r="2.8"/>
                        </svg>
                    </button>
                </div>
            </header>
            <div class="calendar-preview-status" role="status">
                <h3 hidden></h3>
                <p id="calendarPreviewDescription"></p>
                <p class="calendar-preview-settings-error" hidden></p>
            </div>
            <div class="calendar-preview-all-day-row" hidden>
                <span class="calendar-preview-all-day-label" aria-hidden="true">All day</span>
                <ul class="calendar-preview-all-day" aria-label="All-day events"></ul>
            </div>
            <div class="calendar-preview-schedule" tabindex="0" role="region" aria-label="Today's schedule, local time" hidden>
                <div class="calendar-preview-hours">
                    <div class="calendar-preview-events" role="list" aria-label="Timed events"></div>
                </div>
            </div>
            <footer class="calendar-preview-footer" hidden>
                <button type="button" class="calendar-preview-sign-in" aria-describedby="calendarPreviewDescription" hidden>Sign in with Google</button>
            </footer>`;
        favorites.after(this.card);

        const find = selector => this.card.querySelector(selector);
        this.headerTitle = find('h2');
        this.date = find('.calendar-preview-date');
        this.source = find('.calendar-preview-source');
        this.statusTitle = find('.calendar-preview-status h3');
        this.status = find('#calendarPreviewDescription');
        this.settingsError = find('.calendar-preview-settings-error');
        this.schedule = find('.calendar-preview-schedule');
        this.hours = find('.calendar-preview-hours');
        this.events = find('.calendar-preview-events');
        this.allDayRow = find('.calendar-preview-all-day-row');
        this.allDay = find('.calendar-preview-all-day');
        this.footer = find('.calendar-preview-footer');
        this.signIn = find('.calendar-preview-sign-in');
        this.refresh = find('.calendar-preview-refresh');
        this.settings = find('.calendar-preview-settings');
        this.nowMarker = document.createElement('div');
        this.nowMarker.className = 'calendar-preview-now';
        this.nowMarker.setAttribute('aria-hidden', 'true');

        this.settings.addEventListener('click', () => this.openSettings());
        this.signIn.addEventListener('click', () => this.connect());
        this.refresh.addEventListener('click', () => this.load({ force: true }));

        favorites.addEventListener('pointerover', event => this.hover(event));
        favorites.addEventListener('pointerout', event => {
            const anchor = event.target.closest(PREVIEW_SELECTOR);
            if (anchor && !anchor.contains(event.relatedTarget)) this.leave();
        });
        favorites.addEventListener('focusin', event => {
            const anchor = event.target.closest(PREVIEW_SELECTOR);
            if (!anchor || anchor === this.anchor || this.returningFocus || !anchor.matches(':focus-visible') ||
                document.querySelector('.dragging')) return;
            this.open(anchor);
        });
        favorites.addEventListener('focusout', event => {
            if (event.target === this.anchor) this.leave();
        });
        favorites.addEventListener('scroll', () => this.position());
        favorites.addEventListener('click', event => {
            if (event.target.closest(PREVIEW_SELECTOR)) this.close();
        }, true);
        this.card.addEventListener('pointerenter', () => clearTimeout(this.leaveTimer));
        this.card.addEventListener('pointerleave', event => {
            if (!this.anchor?.contains(event.relatedTarget)) this.leave();
        });
        this.card.addEventListener('focusout', () => this.leave());
        this.card.addEventListener('click', event => event.stopPropagation());
        document.addEventListener('pointerdown', event => {
            clearTimeout(this.hoverTimer);
            if (!this.card.contains(event.target)) this.close();
        }, true);
        document.addEventListener('keydown', event => this.keydown(event), true);
        for (const type of ['dragstart', 'arcify:dragstart']) {
            document.addEventListener(type, () => this.close(), true);
        }
        document.addEventListener('contextmenu', event => {
            if (!this.card.contains(event.target)) this.close();
        }, true);
        window.addEventListener('resize', () => this.position());
        document.addEventListener('visibilitychange', () => {
            // The browser-owned consent popup can hide the side panel temporarily.
            if (document.hidden && !this.connecting) this.close();
        });
        chrome.storage.onChanged.addListener((changes, area) => {
            const titles = area === 'local' && changes[CALENDAR_HIDE_TITLES_KEY];
            const privacyChanged = titles && (titles.oldValue === true) !== (titles.newValue === true);
            if (privacyChanged || (area === 'local' && changes[CALENDAR_CLIENT_KEY]) ||
                (area === 'session' && changes[CALENDAR_SESSION_KEY])) {
                this.clearCache();
                this.loadAbort?.abort();
                this.renderEvents();
                if (this.anchor && !this.connecting) {
                    this.setLoadState('checking');
                    // A preference change clears the old projection but is not a request for more events.
                    this.load({ allowFetch: !privacyChanged });
                }
            } else if (area === 'local' && changes[CALENDAR_DEFAULT_COLOR_KEY] && this.showEventColors) {
                this.updateDefaultColor();
            }
        });
        chrome.permissions.onRemoved.addListener(({ permissions }) => {
            if (permissions?.includes('identity')) handleCalendarPermissionRemoval().catch(() => {});
        });
    }

    hover(event) {
        const anchor = event.target.closest(PREVIEW_SELECTOR);
        if (!anchor || event.pointerType !== 'mouse' || event.buttons || anchor.contains(event.relatedTarget)) return;
        clearTimeout(this.leaveTimer);
        if (this.anchor === anchor) return;
        if (this.anchor && this.card.contains(document.activeElement)) return;
        this.close();
        this.hoverTimer = setTimeout(() => {
            if (anchor.matches(':hover') && !document.querySelector('.dragging')) this.open(anchor);
        }, HOVER_DELAY);
    }

    leave() {
        clearTimeout(this.hoverTimer);
        clearTimeout(this.leaveTimer);
        this.leaveTimer = setTimeout(() => {
            if (!this.anchor?.matches(':hover') && !this.card.matches(':hover') &&
                !this.anchor?.matches(':focus-visible') && !this.card.contains(document.activeElement)) this.close();
        }, LEAVE_DELAY);
    }

    keydown(event) {
        const anchor = event.target.closest(PREVIEW_SELECTOR);
        if (event.key === 'ArrowDown' && anchor) {
            event.preventDefault();
            event.stopPropagation();
            if (this.anchor !== anchor) this.open(anchor);
            this.card.focus();
        } else if (event.key === 'Escape') {
            clearTimeout(this.hoverTimer);
            if (!this.anchor) return;
            const active = document.activeElement;
            const hasFocus = this.card.contains(active);
            const returnTarget = this.anchor;
            // Dismiss a hover preview without stealing Escape from the focused control.
            if (hasFocus || anchor === returnTarget) {
                event.preventDefault();
                event.stopPropagation();
            }
            this.close();
            if (hasFocus) {
                // Returning focus must not count as opening the preview again.
                this.returningFocus = true;
                try {
                    returnTarget.focus({ preventScroll: true });
                } finally {
                    this.returningFocus = false;
                }
            }
        }
    }

    open(anchor) {
        if (!anchor.isConnected || !anchor.matches(PREVIEW_SELECTOR)) return;
        this.close();
        this.anchor = anchor;
        anchor.setAttribute('aria-expanded', 'true');
        this.card.hidden = false;
        this.position();
        if (!this.anchor) return;
        this.renderDay();
        this.setLoadState(this.connecting ? 'connecting' : 'checking');
        this.load();
        this.clock = setInterval(() => {
            const now = Date.now();
            if (this.expiresAt && this.expiresAt <= now) this.showExpiredSession(this.sessionId);
            const today = getLocalCalendarDay(new Date(now));
            if (this.day.key !== today.key) {
                this.rollDay(today);
                if (this.expiresAt) {
                    this.loadAbort?.abort();
                    this.setLoadState('stale');
                }
            } else {
                this.updateNow();
            }
        }, 15_000);
    }

    close() {
        clearTimeout(this.hoverTimer);
        clearTimeout(this.leaveTimer);
        clearInterval(this.clock);
        this.loadAbort?.abort();
        this.anchor?.setAttribute('aria-expanded', 'false');
        this.anchor = null;
        this.expiresAt = null;
        this.card.hidden = true;
        this.settingsError.hidden = true;
        this.showEventColors = false;
        this.updateDefaultColor();
        this.events.replaceChildren();
        this.allDay.replaceChildren();
    }

    clearCache() {
        clearTimeout(this.cacheTimer);
        this.cache = null;
    }

    position() {
        if (!this.anchor) return;
        if (!this.anchor.matches(PREVIEW_SELECTOR) || !this.anchor.isConnected) {
            this.close();
            return;
        }
        const anchor = this.anchor.getBoundingClientRect();
        const area = this.favorites.getBoundingClientRect();
        if (anchor.bottom <= area.top || anchor.top >= area.bottom) {
            this.close();
            return;
        }
        const width = this.card.offsetWidth;
        const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.left + (anchor.width - width) / 2));
        const below = window.innerHeight - anchor.bottom - 13;
        const above = anchor.top - 13;
        const placeBelow = below >= 300 || below >= above;
        this.card.style.left = `${left}px`;
        this.card.style.top = placeBelow ? `${anchor.bottom + 5}px` : 'auto';
        this.card.style.bottom = placeBelow ? 'auto' : `${window.innerHeight - anchor.top + 5}px`;
        this.card.style.maxHeight = `${Math.max(0, placeBelow ? below : above)}px`;
    }

    renderDay(day = getLocalCalendarDay()) {
        this.day = day;
        this.date.dateTime = this.day.date;
        this.date.textContent = this.day.start.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
        const rows = [];
        for (let time = +this.day.start; time < +this.day.end; time += HOUR) {
            const hour = document.createElement('time');
            hour.className = 'calendar-preview-hour';
            hour.dateTime = new Date(time).toISOString();
            hour.textContent = new Date(time).toLocaleTimeString(undefined, { hour: 'numeric' });
            rows.push(hour);
        }
        this.hours.replaceChildren(...rows, this.events);
        this.renderEvents();
        this.updateNow();
        this.schedulePositioned = false;
    }

    updateNow() {
        const now = Date.now();
        this.nowMarker.title = `Now · ${new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
        this.nowMarker.style.top = `calc(var(--calendar-hour) * ${(now - this.day.start) / HOUR})`;
    }

    async updateDefaultColor() {
        // The local preference can change while the preview is open. Ignore reads from earlier renders.
        const request = this.defaultColorRequest = {};
        const color = this.showEventColors ? await getCalendarDefaultColor().catch(() => null) : null;
        if (request === this.defaultColorRequest) applyEventColor(this.card, color);
    }

    renderEvents(events = [], hideTitles = true) {
        this.showEventColors = events.length > 0 && !hideTitles;
        this.updateDefaultColor();

        const allDay = [];
        for (const event of events.filter(item => item.allDay)) {
            const item = document.createElement('li');
            item.textContent = event.title;
            item.title = event.title;
            if (this.showEventColors && event.color) applyEventColor(item, event.color);
            allDay.push(item);
        }
        this.allDay.replaceChildren(...allDay);

        const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
        const timed = placeCalendarEvents(events, this.day).map(event => {
            const block = document.createElement('div');
            block.className = 'calendar-preview-event';
            block.setAttribute('role', 'listitem');
            const title = document.createElement('span');
            title.className = 'calendar-preview-event-title';
            title.textContent = event.title;
            const range = document.createElement('span');
            range.className = 'calendar-preview-event-time';
            range.textContent = time.formatRange(event.start, event.end);
            block.append(title, range);
            block.title = `${event.title} · ${range.textContent}`;
            block.style.top = `calc(var(--calendar-hour) * ${event.top} + 1px)`;
            block.style.height = `max(0px, calc(var(--calendar-hour) * ${event.height} - 2px))`;
            block.style.left = `${100 * event.column / event.columns}%`;
            block.style.width = `max(0px, calc(${100 / event.columns}% - 3px))`;
            block.setAttribute('aria-label', block.title);
            if (this.showEventColors && event.color) applyEventColor(block, event.color);
            return block;
        });
        this.events.replaceChildren(...timed, this.nowMarker);
    }

    setLoadState(state, message = '') {
        const active = document.activeElement;
        const [title, description] = ({
            checking: ['', 'Checking Google Calendar…'],
            setup: ['Calendar setup needed', 'Open Calendar settings to get started.'],
            disconnected: ['Connect your calendar', ''],
            connecting: ['', 'Waiting for Google sign-in…'],
            'sign-in-error': ['Sign-in did not complete', 'Try again to connect your calendar.'],
            loading: ['', 'Loading today’s events…'],
            expired: ['Reconnect your calendar', 'Calendar access expired. Sign in again to see your events.'],
            empty: ['No events today', ''],
            partial: ['Some events may be unavailable', 'Refresh to try loading your calendar again.'],
            'privacy-changed': ['Event title setting updated', 'Refresh to see today’s events with this setting.'],
            stale: ['', 'It’s a new day. Refresh to see events.'],
            error: ['Calendar is unavailable', 'Refresh to try again.']
        })[state] || [];
        const hasResults = ['connected', 'empty', 'partial'].includes(state);
        const showTimeline = state === 'connected';
        const canSignIn = ['disconnected', 'sign-in-error', 'expired'].includes(state);

        this.card.classList.toggle('calendar-preview-timeline', showTimeline);
        this.headerTitle.textContent = hasResults ? 'Today' : 'Google Calendar';
        this.date.hidden = !hasResults;
        this.source.hidden = !hasResults;
        this.statusTitle.textContent = title || '';
        this.statusTitle.hidden = !title;
        this.status.textContent = [message || description, canSignIn && CONSENT_NOTICE].filter(Boolean).join(' ');
        this.canChangeSetup = !BUNDLED_CALENDAR_CLIENT_ID && ['disconnected', 'sign-in-error'].includes(state);
        this.settings.hidden = !hasResults && !canSignIn && !['setup', 'error', 'stale', 'privacy-changed'].includes(state);
        this.schedule.hidden = !showTimeline;
        this.allDayRow.hidden = !showTimeline || !this.allDay.childElementCount;
        this.signIn.hidden = !canSignIn;
        this.signIn.textContent = state === 'expired' ? 'Reconnect' : 'Sign in with Google';
        this.refresh.hidden = !hasResults && !['stale', 'error', 'privacy-changed'].includes(state);
        this.footer.hidden = !canSignIn;
        if (active !== this.card && this.card.contains(active) && active.closest('[hidden]')) this.card.focus();
    }

    rollDay(today) {
        this.clearCache();
        this.renderDay(today);
    }

    showExpiredSession(id) {
        this.expiresAt = null;
        this.loadAbort?.abort();
        this.clearCache();
        this.renderEvents();
        this.setLoadState('expired');
        expireCalendarSession(id).catch(() => {});
    }

    canUseEvents(day, session) {
        const now = Date.now();
        if (!session.token || session.expiresAt <= now) {
            this.showExpiredSession(session.id);
            return false;
        }
        const today = getLocalCalendarDay(new Date(now));
        if (day === this.day && day.key === today.key) return true;
        if (this.day.key !== today.key) this.rollDay(today);
        this.setLoadState('stale');
        return false;
    }

    async load({ force = false, allowFetch = true } = {}) {
        if (!this.anchor || this.connecting) return;
        this.loadAbort?.abort();
        const abort = this.loadAbort = new AbortController();
        if (force) {
            const today = getLocalCalendarDay();
            if (this.day.key !== today.key) this.rollDay(today);
        }
        const day = this.day;
        let session;
        this.expiresAt = null;
        try {
            const client = await getCalendarClient();
            if (abort.signal.aborted) return;
            this.clientId = client;
            if (!client) {
                this.setLoadState('setup');
                return;
            }
            session = await getCalendarSession(client);
            if (abort.signal.aborted) return;
            if (!session?.token) {
                this.setLoadState(session ? 'expired' : 'disconnected');
                return;
            }
            this.expiresAt = session.expiresAt;
            this.sessionId = session.id;
            if (!this.canUseEvents(day, session)) return;
            if (!allowFetch) {
                this.setLoadState('privacy-changed');
                return;
            }
            const hideTitles = await getCalendarHideTitles();
            if (abort.signal.aborted || !this.canUseEvents(day, session)) return;
            if (!force && this.cache?.day === day.key && this.cache.sessionId === session.id &&
                this.cache.hideTitles === hideTitles && Date.now() - this.cache.fetchedAt < CACHE_DURATION) {
                this.showResults(this.cache);
                return;
            }
            this.setLoadState('loading');
            const result = await listCalendarEvents(session.token, day, abort.signal, { hideTitles });
            if (abort.signal.aborted) return;
            const currentSession = await getCalendarSession(client);
            if (abort.signal.aborted) return;
            const currentHideTitles = await getCalendarHideTitles();
            if (abort.signal.aborted || currentHideTitles !== hideTitles || !currentSession ||
                currentSession.id !== session.id || !this.canUseEvents(day, currentSession)) return;
            this.clearCache();
            this.cache = { ...result, day: day.key, sessionId: session.id, hideTitles, fetchedAt: Date.now() };
            this.cacheTimer = setTimeout(() => this.clearCache(), CACHE_DURATION);
            this.showResults(this.cache);
        } catch (error) {
            if (abort.signal.aborted) return;
            if (error.code === 'expired' && session) {
                this.showExpiredSession(session.id);
                return;
            }
            if (session?.token && !this.canUseEvents(day, session)) return;
            this.clearCache();
            this.renderEvents();
            this.setLoadState('error', error.code === 'forbidden'
                ? 'Google denied access. Check your account and try again.'
                : '');
        }
    }

    showResults({ events, partial, hideTitles }) {
        this.renderEvents(events, hideTitles);
        if (!events.length) {
            this.setLoadState(partial ? 'partial' : 'empty');
            return;
        }

        this.setLoadState('connected', partial ? 'More events may be available.' : '');
        if (!this.schedulePositioned) {
            const hour = Math.floor((Date.now() - this.day.start) / HOUR);
            this.schedule.scrollTop = Math.max(0, (hour - 1) * this.hours.firstElementChild.offsetHeight);
            this.schedulePositioned = true;
        }
    }

    async connect() {
        if (this.connecting || !this.clientId) return;
        const clientId = this.clientId;
        this.connecting = true;
        this.setLoadState('connecting');
        try {
            await connectCalendar(clientId);
        } catch {
            if (await getCalendarClient().catch(() => null) === clientId && this.anchor) {
                this.setLoadState('sign-in-error');
                return;
            }
        } finally {
            this.connecting = false;
        }
        this.load();
    }

    async openSettings() {
        if (this.settings.disabled) return;
        const anchor = this.anchor;
        const url = new URL(chrome.runtime.getURL('calendar-settings.html'));
        if (this.canChangeSetup) url.searchParams.set('repair', '1');
        this.settings.disabled = true;
        this.settingsError.hidden = true;
        this.settingsError.textContent = '';
        try {
            await this.openTab(url.href, true);
            if (this.anchor === anchor) this.close();
        } catch {
            if (this.anchor === anchor) {
                this.settingsError.hidden = false;
                this.settingsError.textContent = 'Could not open Calendar settings. Try again.';
            }
        } finally {
            this.settings.disabled = false;
        }
    }
}
