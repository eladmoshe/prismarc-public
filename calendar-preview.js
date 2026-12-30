import {
    BUNDLED_CALENDAR_CLIENT_ID, CALENDAR_ACCOUNT_KEY, CALENDAR_CLIENT_KEY, CALENDAR_DEFAULT_COLOR_KEY, CALENDAR_HIDE_TITLES_KEY,
    CALENDAR_MISSING_ROOM_DOMAIN_SHA256, CALENDAR_PREVIEW_CACHE_KEY, CALENDAR_ROOM_WARNINGS_DISCLOSURE, CALENDAR_SESSION_KEY,
    CALENDAR_SHOW_DECLINED_KEY, CALENDAR_STATE_LOCK, ROOM_RESOURCE_HASH, getCalendarDefaultColor, newCalendarCacheRevision, recordCalendarOpen,
    startCalendarOpenTrace
} from './calendar-config.js';
import { addCalendarRoomFinder, connectCalendar, restoreCalendar, expireCalendarSession, getCalendarClient, handleCalendarPermissionRemoval,
    CalendarRenewalUnavailable, readCalendarPreviewScope, respondToCalendarInvitation, sameCalendarConnection } from './calendar-auth.js';
import { CALENDAR_DAY_LIMIT, getCurrentWorkingLocation, getDayWorkingLocation, getLocalCalendarDay, HOUR, listCalendarEvents, placeCalendarEvents } from './calendar-events.js';

const HALF_HOUR = HOUR / 2;
const NOW_VIEWPORT_FRACTION = 0.2;
const MIN_EVENT_BLOCK_HEIGHT = 4;
const PREVIEW_SELECTOR = '.pinned-favicon[data-calendar-favorite]';
const HOVER_DELAY = 380;
const WARM_HOVER_DELAY = 120;
const LEAVE_DELAY = 200;
const SCOPE_NOTICE_DELAY = 140;
const RENEWAL_FAILED = 'Google could not restore this account. Reopen the preview to retry, or reconnect.';
const CARD_MOTION_MS = 150;
const CARD_EXIT_DEADLINE_MS = CARD_MOTION_MS + 40;
const CARD_MOTION_EASING = 'cubic-bezier(0.22, 0.78, 0.26, 1)';
const TOOLTIP_HOVER_DELAY = 180;
const TOOLTIP_GAP = 15;
const TOOLTIP_POINT_INSET = 24;
const TOOLTIP_MARGIN = 8;
const TOOLTIP_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown']);
const TOOLTIP_SCROLL_STEP = 24;
const RSVP_LABELS = new Map([
    ['needsAction', 'Awaiting your reply'], ['tentative', 'Maybe'], ['declined', 'Declined'], ['accepted', 'Accepted']
]);
const RSVP_NOTICE = 'Your response applies to this occurrence only. Google may ask for permission to edit events on calendars you own.';
const MISSING_ROOM_LABEL = 'No room assigned';
const ROOM_FINDER_LABEL = 'Room Finder added. No room has accepted yet.';
const ROOM_FINDER_NOTICE = 'Invite Room Finder even if it’s busy. It joins the guest list and receives this meeting’s details. Google may ask for edit access.';
const CONSENT_NOTICE = 'Google’s read-only permission covers events on calendars you own. PrismArc reads today and tomorrow together on your primary calendar. You can browse dates within three days of today. The account you choose may differ from the pinned tab’s account. PrismArc remembers your choice on this device until you disconnect.'

function calendarScopeKey(day, { clientId, session, preferences }) {
    // A remembered connection gets a fresh random ID on every explicit sign-in.
    // Only silent token rotation can reuse it. Legacy grants stay token-bound.
    const connection = session.accountId ? [session.accountId] : [session.id, session.expiresAt];
    return JSON.stringify([day.key, clientId, connection,
        preferences.missingRoomEligible, preferences.roomResource ? ROOM_RESOURCE_HASH : null,
        preferences.hideTitles, preferences.showDeclined]);
}

function withinSnapshotLifetime(snapshot, now = Date.now()) {
    return Number.isFinite(snapshot?.startedAt) && snapshot.startedAt <= now && now < snapshot.validUntil;
}

function matchingSnapshot(snapshot, key) {
    return snapshot?.key === key && withinSnapshotLifetime(snapshot) &&
        Array.isArray(snapshot.events) && Array.isArray(snapshot.workingLocations) ? snapshot : null;
}

function sharedSchedule(scope, day) {
    if (!scope.session || scope.session.needsReconnect) return null;
    const key = calendarScopeKey(day, scope);
    return matchingSnapshot(scope.cache?.snapshot, key) || matchingSnapshot(scope.cache?.tomorrow, key);
}

async function saveSchedules(revision, snapshot, tomorrow, selectedTomorrow) {
    const save = days => chrome.storage.session.set({
        [CALENDAR_PREVIEW_CACHE_KEY]: { ...(revision && { revision }), ...days }
    });
    // The session quota is shared with the rest of the extension. Try the
    // selected date alone before retiring an obsolete schedule.
    const selected = selectedTomorrow ? { tomorrow } : { snapshot };
    if (snapshot && tomorrow) {
        try {
            await save({ snapshot, tomorrow });
            return;
        } catch { /* Try the smaller projection. */ }
    }
    await save(selected).catch(() => save({})).catch(() => {});
}

function canAnimate(element) {
    return typeof element.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function applyEventColor(element, color) {
    element.style.setProperty('--calendar-event-color', color ?? '');
    if (!color) {
        element.style.removeProperty('--calendar-event-light-tone');
        element.style.removeProperty('--calendar-event-dark-tone');
        return;
    }
    // Preserve the exact accent. Limit the tint's brightness range so even a custom black
    // or white keeps the secondary text legible at the strongest point in the hover gradient.
    const rgb = [1, 3, 5].map(start => parseInt(color.slice(start, start + 2), 16));
    const lightScale = Math.min(1, 140 / (255 - Math.min(...rgb)));
    const darkScale = Math.min(1, 148 / Math.max(...rgb));
    const light = rgb.map(channel => Math.round(255 - (255 - channel) * lightScale));
    const dark = rgb.map(channel => Math.round(channel * darkScale));
    element.style.setProperty('--calendar-event-light-tone', `rgb(${light.join(' ')})`);
    element.style.setProperty('--calendar-event-dark-tone', `rgb(${dark.join(' ')})`);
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
                <div class="calendar-preview-heading">
                    <h2>Google Calendar</h2>
                    <time class="calendar-preview-date" aria-live="polite" aria-atomic="true" hidden></time>
                    <p class="calendar-preview-source" hidden>Primary Google Calendar</p>
                </div>
                <div class="calendar-preview-day-navigation" role="group" aria-label="Calendar date" hidden>
                    <button type="button" class="calendar-preview-previous-day calendar-preview-day-arrow"
                        title="Previous day" aria-label="Previous day" aria-keyshortcuts="ArrowLeft">
                        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"
                            stroke-linecap="round" stroke-linejoin="round"><path d="m9.5 4.25-3.75 3.75 3.75 3.75"/></svg>
                    </button>
                    <button type="button" class="calendar-preview-today" title="Go to today and scroll to the current time">Today</button>
                    <button type="button" class="calendar-preview-next-day calendar-preview-day-arrow"
                        title="Next day" aria-label="Next day" aria-keyshortcuts="ArrowRight">
                        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"
                            stroke-linecap="round" stroke-linejoin="round"><path d="m6.5 4.25 3.75 3.75-3.75 3.75"/></svg>
                    </button>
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
            <p class="calendar-preview-refresh-status" role="status"></p>
            <div class="calendar-preview-status" role="group" aria-label="Calendar status" tabindex="-1">
                <div role="status">
                    <h3 hidden></h3>
                    <p class="calendar-preview-settings-error" hidden></p>
                    <p id="calendarPreviewDescription"></p>
                </div>
            </div>
            <div class="calendar-preview-working-location" hidden>
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"
                    stroke-linecap="round" stroke-linejoin="round">
                    <path data-location-icon="homeOffice" d="M2 7.3 8 2l6 5.3M3.5 6v7.5h9V6M6.5 13.5V9h3v4.5"/>
                    <path data-location-icon="officeLocation" d="M4 14V2h8v12M2 14h12M6.5 5h3M6.5 8h3M6.5 11h3"/>
                    <g data-location-icon="customLocation">
                        <path d="M12.5 6.5c0 3.2-4.5 7.5-4.5 7.5S3.5 9.7 3.5 6.5a4.5 4.5 0 1 1 9 0Z"/>
                        <circle cx="8" cy="6.5" r="1.4"/>
                    </g>
                </svg>
                <span>Working location</span>
                <strong dir="auto"></strong>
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
            <div class="calendar-preview-tooltip" aria-hidden="true" hidden>
                <div class="calendar-preview-tooltip-body">
                    <strong class="calendar-preview-tooltip-title" dir="auto"></strong>
                    <div class="calendar-preview-tooltip-detail">
                        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"
                            stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="8" cy="8" r="7"/>
                            <path d="M8 4.5v3.75l2.5 1.55"/>
                        </svg>
                        <span class="calendar-preview-tooltip-time"></span>
                    </div>
                    <div class="calendar-preview-tooltip-detail" hidden>
                        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"
                            stroke-linecap="round" stroke-linejoin="round">
                            <path d="M13.5 6.35C13.5 9.4 8 15 8 15S2.5 9.4 2.5 6.35a5.5 5.5 0 1 1 11 0Z"/>
                            <circle cx="8" cy="6.35" r="1.55"/>
                        </svg>
                        <span class="calendar-preview-tooltip-location" dir="auto"></span>
                    </div>
                    <div class="calendar-preview-tooltip-detail calendar-preview-tooltip-missing-room" hidden>
                        <svg class="calendar-preview-room-icon" aria-hidden="true" viewBox="0 0 16 16">
                            <path d="M5.5 1.75h6A1.5 1.5 0 0 1 13 3.25v6M3 6.5v7.75M1.5 14.25H11M1.5 1.5l13 13"/>
                            <path d="M10.25 6.75V7"/>
                        </svg>
                        <span></span>
                    </div>
                    <div class="calendar-preview-tooltip-detail calendar-preview-tooltip-room-finder" hidden>
                        <svg class="calendar-preview-room-icon" aria-hidden="true" viewBox="0 0 16 16">
                            <circle cx="6.5" cy="6.5" r="5"/><path d="m10 10 4.5 4.5"/>
                        </svg>
                        <span>${ROOM_FINDER_LABEL}</span>
                    </div>
                    <div class="calendar-preview-tooltip-detail calendar-preview-tooltip-rsvp" hidden>${RSVP_NOTICE}</div>
                </div>
            </div>
            <footer class="calendar-preview-footer" hidden>
                <button type="button" class="calendar-preview-sign-in" aria-describedby="calendarPreviewDescription" hidden>Sign in with Google</button>
            </footer>`;
        favorites.after(this.card);

        const find = selector => this.card.querySelector(selector);
        this.headerTitle = find('h2');
        this.date = find('.calendar-preview-date');
        this.dayNavigation = find('.calendar-preview-day-navigation');
        this.previousDay = find('.calendar-preview-previous-day');
        this.nextDay = find('.calendar-preview-next-day');
        this.source = find('.calendar-preview-source');
        this.statusRegion = find('.calendar-preview-status');
        this.statusTitle = this.statusRegion.querySelector('h3');
        this.status = find('#calendarPreviewDescription');
        this.settingsError = find('.calendar-preview-settings-error');
        this.workingLocationRow = find('.calendar-preview-working-location');
        this.workingLocationValue = this.workingLocationRow.querySelector('strong');
        this.schedule = find('.calendar-preview-schedule');
        this.hours = find('.calendar-preview-hours');
        this.events = find('.calendar-preview-events');
        this.allDayRow = find('.calendar-preview-all-day-row');
        this.allDay = find('.calendar-preview-all-day');
        this.footer = find('.calendar-preview-footer');
        this.signIn = find('.calendar-preview-sign-in');
        this.refresh = find('.calendar-preview-refresh');
        this.settings = find('.calendar-preview-settings');
        this.refreshStatus = find('.calendar-preview-refresh-status');
        this.tooltip = find('.calendar-preview-tooltip');
        this.tooltipBody = find('.calendar-preview-tooltip-body');
        this.tooltipTitle = find('.calendar-preview-tooltip-title');
        this.tooltipTime = find('.calendar-preview-tooltip-time');
        this.tooltipLocation = find('.calendar-preview-tooltip-location');
        this.tooltipRsvp = find('.calendar-preview-tooltip-rsvp');
        this.tooltipMissingRoom = find('.calendar-preview-tooltip-missing-room');
        this.tooltipRoomFinder = find('.calendar-preview-tooltip-room-finder');
        this.eventDetails = new WeakMap();
        this.timedBlocks = [];
        this.nowMarker = document.createElement('div');
        this.nowMarker.className = 'calendar-preview-now';
        this.nowMarker.setAttribute('aria-hidden', 'true');

        this.settings.addEventListener('click', () => this.openSettings());
        this.signIn.addEventListener('click', () => this.connect());
        this.refresh.addEventListener('click', () => {
            if (this.editingEvent) return;
            if (this.refresh.hasAttribute('data-quiet')) this.setFetching(true, true);
            else if (!this.refresh.hasAttribute('data-fetching')) this.load();
        });
        this.previousDay.addEventListener('click', () => this.selectCalendarDay(this.dayOffset - 1));
        this.nextDay.addEventListener('click', () => this.selectCalendarDay(this.dayOffset + 1));
        find('.calendar-preview-today').addEventListener('click', () => this.selectCalendarDay(0, { jumpToNow: true }));
        this.card.addEventListener('keydown', event => this.navigateDateByKey(event));
        this.card.addEventListener('scroll', event => {
            if (!this.tooltip.contains(event.target)) this.queueEventTooltipPosition();
        }, true);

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
            if (event.target === this.anchor) {
                this.focusOnReveal = false;
                this.leave();
            }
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
            if (!this.card.contains(event.target)) this.close({ animate: true });
        }, true);
        document.addEventListener('keydown', event => this.keydown(event), true);
        for (const type of ['dragstart', 'arcify:dragstart']) {
            document.addEventListener(type, () => this.close(), true);
        }
        document.addEventListener('contextmenu', event => {
            if (!this.card.contains(event.target)) this.close();
        }, true);
        window.addEventListener('resize', () => {
            this.heightMotion?.cancel();
            if (this.isClosing()) this.hideCard();
            this.position();
        });
        // A page click blurs the native side panel without hiding it. Google's
        // consent window can do either; keep the preview during that handoff.
        window.addEventListener('blur', () => {
            if (!this.connecting && !this.editingEvent) this.close({ animate: true });
        });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && ((!this.connecting && !this.editingEvent) || this.isClosing())) this.close();
        });
        this.observeAccessChanges();
    }

    observeAccessChanges() {
        chrome.storage.onChanged.addListener((changes, area) => {
            const titles = area === 'local' && changes[CALENDAR_HIDE_TITLES_KEY];
            const declined = area === 'local' && changes[CALENDAR_SHOW_DECLINED_KEY];
            const account = area === 'local' && changes[CALENDAR_ACCOUNT_KEY];
            const session = area === 'session' && changes[CALENDAR_SESSION_KEY];
            const sharedCache = area === 'session' && changes[CALENDAR_PREVIEW_CACHE_KEY];
            const denied = sharedCache?.newValue?.denied && sharedCache.newValue.revision !== sharedCache.oldValue?.revision;
            const removed = !sharedCache?.newValue && (sharedCache?.oldValue?.snapshot || sharedCache?.oldValue?.tomorrow);
            const ownDenial = denied && sharedCache.newValue.revision === this.deniedCacheRevision;
            const ownRemoval = removed && removed.startedAt === this.deniedRemovedSnapshot;
            if (ownDenial) this.deniedCacheRevision = null;
            if (ownRemoval) this.deniedRemovedSnapshot = null;
            // Sign-in and renewal already load the exact session they just established.
            const ownSignIn = session?.newValue?.token && session.newValue.id === this.justConnectedId;
            if (ownSignIn) this.justConnectedId = null;
            const ownRestore = session?.newValue?.token && session.newValue.accountId && session.newValue.accountId === this.restoringAccount;
            if (ownRestore) this.restoringAccount = null;
            const expired = session?.newValue?.needsReconnect && session.newValue.accountId;
            const renewed = session && !sharedCache && sameCalendarConnection(session.oldValue, session.newValue);
            if (renewed && this.sessionId === session.oldValue.id) {
                this.sessionId = session.newValue.id;
                this.expiresAt = session.newValue.expiresAt;
            }
            const privacyChanged = titles && (titles.oldValue === true) !== (titles.newValue === true);
            const declinedChanged = declined && (declined.oldValue === false) !== (declined.newValue === false);
            const accountChanged = account && account.oldValue?.id !== account.newValue?.id;
            if (privacyChanged || declinedChanged || (area === 'local' && changes[CALENDAR_CLIENT_KEY]) ||
                (accountChanged && !this.connecting) || (session && !ownSignIn && !ownRestore && !renewed) ||
                (denied && !ownDenial) || (removed && !ownRemoval)) {
                this.invalidate(privacyChanged ? 'privacy-changed' : declinedChanged ? 'declined-changed' : expired ? 'expired' : 'access-changed');
            }
            if (area === 'local' && changes[CALENDAR_DEFAULT_COLOR_KEY] && this.showEventColors) this.updateDefaultColor();
        });
        chrome.permissions.onRemoved.addListener(({ permissions }) => {
            if (!permissions?.includes('identity')) return;
            this.invalidate('access-changed');
            handleCalendarPermissionRemoval().catch(() => {});
        });
    }

    invalidate(changedState) {
        this.cancelLoad(changedState);
        this.clearCache();
        this.expiresAt = null;
        if (this.anchor) {
            this.renderEvents();
            if (!this.connecting) {
                // Invalidate immediately, but only an open, sign-in or Refresh requests events.
                this.setLoadState(changedState, changedState === 'expired' ? RENEWAL_FAILED : '');
                return this.load({ allowFetch: false, changedState });
            }
        } else if (this.isClosing()) {
            this.hideCard();
        }
    }

    hover(event) {
        const anchor = event.target.closest(PREVIEW_SELECTOR);
        if (!anchor || event.pointerType !== 'mouse' || event.buttons || anchor.contains(event.relatedTarget)) return;
        clearTimeout(this.leaveTimer);
        if (this.anchor === anchor) return;
        if (this.anchor && this.card.contains(document.activeElement)) return;
        const start = performance.now();
        this.close();
        const delayMs = withinSnapshotLifetime(this.cache) ? WARM_HOVER_DELAY : HOVER_DELAY;
        this.hoverTimer = setTimeout(() => {
            if (anchor.matches(':hover') && !document.querySelector('.dragging')) this.open(anchor, { start, delayMs });
        }, delayMs);
    }

    leave() {
        clearTimeout(this.hoverTimer);
        clearTimeout(this.leaveTimer);
        this.leaveTimer = setTimeout(() => {
            if (this.connecting || this.editingEvent) return;
            const focusKeepsOpen = document.hasFocus() &&
                (this.anchor?.matches(':focus-visible') || this.card.contains(document.activeElement));
            if (!this.anchor?.matches(':hover') && !this.card.matches(':hover') && !focusKeepsOpen) this.close({ animate: true });
        }, LEAVE_DELAY);
    }

    keydown(event) {
        const anchor = event.target.closest(PREVIEW_SELECTOR);
        if (event.key === 'ArrowDown' && anchor) {
            event.preventDefault();
            event.stopPropagation();
            if (this.anchor !== anchor) this.open(anchor);
            if (this.anchor !== anchor) return;
            if (this.card.hidden) this.focusOnReveal = true;
            else this.card.focus({ preventScroll: true });
        } else if (event.key === 'Escape') {
            clearTimeout(this.hoverTimer);
            if (!this.anchor) return;
            const active = document.activeElement;
            const hasFocus = this.card.contains(active);
            const returnTarget = this.anchor;
            if (this.tooltipTarget && !this.tooltip.hidden) {
                this.clearEventTooltip();
                if (hasFocus || anchor === returnTarget) {
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                }
                if (this.card.matches(':hover')) return;
            }
            // Dismiss a hover preview without stealing Escape from the focused control.
            if (hasFocus || anchor === returnTarget) {
                event.preventDefault();
                event.stopPropagation();
            }
            this.close({ animate: true });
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

    navigateDateByKey(event) {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            this.dayNavigation.hidden || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
        const target = event.target;
        if (target !== this.card && target !== this.schedule && !this.dayNavigation.contains(target) &&
            !target.matches('.calendar-preview-event, .calendar-preview-all-day li')) return;
        if (window.getSelection()?.type === 'Range') return;
        event.preventDefault();
        event.stopPropagation();
        this.selectCalendarDay(this.dayOffset + (event.key === 'ArrowLeft' ? -1 : 1));
    }

    open(anchor, gesture) {
        if (!anchor.isConnected || !anchor.matches(PREVIEW_SELECTOR)) return;
        this.close();
        const trace = startCalendarOpenTrace(gesture);
        this.anchor = anchor;
        this.position();
        if (!this.anchor) return trace?.finish('closed');
        this.today = getLocalCalendarDay(new Date(Date.now()));
        this.jumpToNow = false;
        this.renderDay(this.today);
        if (this.connecting) {
            this.setLoadState('connecting');
            trace?.mark('revealMs');
            trace?.finish('connecting');
        } else {
            // Most local scope checks finish before the first frame. Keep the status available
            // if they take longer, without exposing any cached events before verification.
            this.scopeNoticeTimer = setTimeout(() => this.setLoadState('checking'), SCOPE_NOTICE_DELAY);
            this.load({ opening: true, trace });
        }
        this.clock = setInterval(() => this.tick(), 15_000);
    }

    tick() {
        const now = Date.now();
        if (this.syncToday(now)) {
            const hadAccess = this.expiresAt || this.loadAbort || this.canRenew;
            this.cancelLoad('stale');
            // A visible card can roll over from memory, even before access
            // renews. Only an open, navigation or Refresh may contact Google.
            if (hadAccess) return this.load({ allowFetch: false, changedState: 'stale' });
            return;
        }
        // Expiring a read token does not revoke the remembered connection or
        // erase an already visible schedule. The next open/Refresh renews it.
        const keepingSchedule = this.canRenew && (!this.dayOffset ? this.cache :
            this.dayOffset === 1 && ['connected', 'empty', 'partial'].includes(this.loadState));
        if (this.expiresAt && this.expiresAt <= now && !keepingSchedule && !this.restoringAccount) {
            this.showExpiredSession(this.sessionId);
        }
        this.updateNow(now);
    }

    close({ animate = false } = {}) {
        clearTimeout(this.hoverTimer);
        clearTimeout(this.leaveTimer);
        clearTimeout(this.scopeNoticeTimer);
        clearInterval(this.clock);
        if (!this.anchor) {
            if (!animate && this.isClosing()) this.hideCard();
            return;
        }
        this.focusOnReveal = false;
        this.rememberTodayScroll();
        const animateExit = animate && !this.card.hidden && !document.hidden && canAnimate(this.card) &&
            Date.now() + CARD_EXIT_DEADLINE_MS < Math.min(this.today ? +this.today.end : Infinity, this.expiresAt ?? Infinity);
        this.cancelLoad('closed');
        this.anchor.setAttribute('aria-expanded', 'false');
        this.anchor = null;
        this.expiresAt = null;
        this.card.inert = true;
        if (animateExit) {
            this.clearEventTooltip();
            const motion = this.animateCard(false);
            const finish = () => {
                if (this.cardMotion === motion && this.isClosing()) this.hideCard();
            };
            motion.onfinish = finish;
            this.closeTimer = setTimeout(finish, CARD_EXIT_DEADLINE_MS);
        } else this.hideCard();
    }

    isClosing() {
        return !this.anchor && !this.card.hidden && this.card.inert;
    }

    hideCard() {
        clearTimeout(this.closeTimer);
        this.card.hidden = true;
        this.card.style.height = '';
        this.cardMotion?.cancel();
        this.cardMotion = null;
        this.heightMotion?.cancel();
        this.settingsError.hidden = true;
        this.renderEvents();
        this.day = this.today;
        this.dayOffset = 0;
        this.jumpToNow = false;
    }

    revealCard() {
        if (!this.anchor || !this.card.hidden) return;
        this.card.hidden = false;
        this.card.inert = false;
        this.position();
        if (!this.anchor) return;
        this.anchor.setAttribute('aria-expanded', 'true');
        this.openTrace?.mark('revealMs');
        if (canAnimate(this.card)) this.animateCard(true);
        const focus = this.focusOnReveal && document.activeElement === this.anchor;
        this.focusOnReveal = false;
        if (focus) this.card.focus({ preventScroll: true });
    }

    animateCard(opening) {
        const margin = this.card.style.top === 'auto' ? 'marginBottom' : 'marginTop';
        const faded = { opacity: 0, [margin]: '-3px' };
        const visible = { opacity: 1, [margin]: '0px' };
        let frames = [faded, visible];
        if (!opening) {
            const style = getComputedStyle(this.card);
            const start = { opacity: Number(style.opacity), [margin]: style[margin] };
            if (this.heightMotion?.playState === 'running') start.height = faded.height = style.height;
            frames = [start, faded];
        }
        this.cardMotion?.cancel();
        this.heightMotion?.cancel();
        this.cardMotion = this.card.animate(frames,
            { duration: CARD_MOTION_MS, easing: CARD_MOTION_EASING, fill: opening ? 'none' : 'forwards' });
        return this.cardMotion;
    }

    cancelLoad(outcome = 'superseded') {
        if (!this.loadAbort) return;
        this.openTrace?.finish(outcome);
        this.openTrace = null;
        this.restoringAccount = null;
        this.loadAbort.abort();
        this.loadAbort = null;
        this.setFetching(false);
    }

    setFetching(fetching, cached = false, opening = false) {
        const quiet = opening && cached;
        this.refresh.toggleAttribute('data-quiet', fetching && quiet);
        this.refresh.toggleAttribute('data-fetching', fetching);
        this.refresh.setAttribute('aria-disabled', String(fetching && !quiet));
        this.schedule.setAttribute('aria-busy', String(fetching && !quiet));
        this.refreshStatus.textContent = fetching && cached && !quiet ? 'Refreshing events…' : '';
    }

    clearCache() {
        clearTimeout(this.cacheTimer);
        this.cache = null;
    }

    keepTodayCache(snapshot, revision) {
        if (this.cache === snapshot) return;
        const scrollTop = this.cache?.scrollTop;
        this.clearCache();
        this.cache = { ...snapshot, revision, scrollTop };
        this.cacheTimer = setTimeout(() => {
            this.clearCache();
            if (this.anchor) this.tick();
            else if (this.isClosing()) this.hideCard();
        }, Math.max(0, snapshot.validUntil - Date.now()));
    }

    cachedToday(scope) {
        const key = calendarScopeKey(this.today, scope);
        const revision = scope.cache?.revision;
        const local = this.cache?.revision === revision && matchingSnapshot(this.cache, key);
        if (!local) this.clearCache();
        const shared = sharedSchedule(scope, this.today);
        if (shared && (!local || shared.startedAt > local.startedAt)) this.keepTodayCache(shared, revision);
        return this.cache;
    }

    cachedSelection(scope) {
        if (!this.dayOffset) return this.cachedToday(scope);
        return this.dayOffset === 1 ? sharedSchedule(scope, this.day) : null;
    }

    rememberTodayScroll() {
        if (!this.dayOffset && this.cache && this.schedulePositioned && !this.schedule.hidden) {
            this.cache.scrollTop = this.schedule.scrollTop;
        }
    }

    selectCalendarDay(offset, { jumpToNow = false } = {}) {
        if (!this.anchor || this.connecting || this.editingEvent || !Number.isInteger(offset) || Math.abs(offset) > CALENDAR_DAY_LIMIT) return;
        const rolled = this.syncToday();
        if (offset === this.dayOffset && !rolled) {
            if (jumpToNow && offset === 0) {
                this.jumpToNow = true;
                this.clearEventTooltip();
                if (this.schedule.hidden && !this.loadAbort && this.loadState !== 'empty') return this.load();
                this.positionSchedule();
            }
            return;
        }
        this.cancelLoad();
        this.rememberTodayScroll();
        this.jumpToNow = jumpToNow && offset === 0;
        // Keep the header in place while a preview above its Favorite loads another date.
        if (this.card.style.top === 'auto') this.card.style.height = `${this.card.offsetHeight}px`;
        this.renderDay(offset === 0 ? this.today : getLocalCalendarDay(this.today.start, offset), offset);
        this.setLoadState('loading');
        return this.load();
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
        if (this.card.hidden) return;
        const width = this.card.offsetWidth;
        const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.left + (anchor.width - width) / 2));
        const below = window.innerHeight - anchor.bottom - 13;
        const above = anchor.top - 13;
        const placeBelow = below >= 300 || below >= above;
        this.card.style.left = `${left}px`;
        this.card.style.top = placeBelow ? `${anchor.bottom + 5}px` : 'auto';
        this.card.style.bottom = placeBelow ? 'auto' : `${window.innerHeight - anchor.top + 5}px`;
        this.card.style.maxHeight = `${Math.max(0, placeBelow ? below : above)}px`;
        this.positionEventTooltip();
    }

    renderDay(day = getLocalCalendarDay(), offset = 0) {
        this.day = day;
        this.dayOffset = offset;
        this.renderDayLabel();
        const rows = [];
        const formatTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
        // Step through actual local-day instants so DST gaps and repeated times stay aligned with events.
        for (let time = +this.day.start; time < +this.day.end; time += HALF_HOUR) {
            const slot = document.createElement('time');
            slot.className = 'calendar-preview-hour';
            slot.dateTime = new Date(time).toISOString();
            const label = document.createElement('span');
            label.textContent = formatTime.format(time);
            slot.append(label);
            rows.push(slot);
        }
        // Move focus off a departing meeting before replacing the hour grid.
        this.renderEvents();
        this.hours.replaceChildren(...rows, this.events);
        this.updateNow();
        this.schedulePositioned = false;
    }

    updateNow(now = Date.now()) {
        this.nowMarker.hidden = Boolean(this.dayOffset);
        if (!this.dayOffset) {
            this.nowMarker.title = `Now · ${new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
            this.nowMarker.style.top = `calc(var(--calendar-hour) * ${(now - this.day.start) / HOUR})`;
            this.updateWorkingLocation(now);
        }
        this.updateFinishedEvents(now);
    }

    updateWorkingLocation(now = Date.now()) {
        const location = this.dayOffset ? getDayWorkingLocation(this.workingLocations ?? [], this.day)
            : getCurrentWorkingLocation(this.workingLocations, now);
        if (location?.type === this.currentWorkingLocation?.type && location?.label === this.currentWorkingLocation?.label) return;
        this.currentWorkingLocation = location;
        this.workingLocationRow.hidden = !location;
        this.workingLocationValue.textContent = location?.label ?? '';
        if (location) this.workingLocationRow.dataset.locationType = location.type;
        else delete this.workingLocationRow.dataset.locationType;
        this.queueEventTooltipPosition();
    }

    updateFinishedEvents(now = Date.now()) {
        for (const { block, end } of this.timedBlocks) block.classList.toggle('calendar-preview-event-finished', end <= now);
    }

    async updateDefaultColor() {
        // The local preference can change while the preview is open. Ignore reads from earlier renders.
        const request = this.defaultColorRequest = {};
        const color = this.showEventColors ? await getCalendarDefaultColor().catch(() => null) : null;
        if (request === this.defaultColorRequest) applyEventColor(this.card, color);
    }

    animateContent(item) {
        if (canAnimate(item)) item.animate([
            { opacity: .65, transform: 'translateY(3px)' },
            { transform: 'translateY(0)' }
        ], { duration: 160, easing: CARD_MOTION_EASING });
    }

    // Match displayed content and the exact occurrence bound to each action.
    // A list per key keeps identical meetings distinct, including hidden titles.
    reconcileEvents(parent, events, create, hideTitles, animate) {
        const available = new Map();
        for (const item of parent.children) {
            if (item === this.nowMarker) continue;
            const { key } = this.eventDetails.get(item);
            if (!available.has(key)) available.set(key, []);
            available.get(key).push(item);
        }
        const items = events.map(event => {
            const key = JSON.stringify([hideTitles, event.title, event.start, event.end, event.color,
                event.location, event.zoomUrl, event.missingRoom, event.roomFinder, event.canAddRoomFinder,
                event.rsvp, event.id, event.etag, this.connectionId]);
            const existing = available.get(key)?.shift();
            if (existing) return existing;
            const item = create(event);
            this.eventDetails.get(item).key = key;
            if (this.showEventColors && event.color) applyEventColor(item, event.color);
            return item;
        });
        for (const unused of available.values()) {
            for (const item of unused) {
                if (item === this.hoveredEvent || item === this.tooltipTarget) this.clearEventTooltip();
                item.remove();
            }
        }
        items.forEach((item, index) => {
            const before = parent.children[index] ?? null;
            if (before === item) return;
            const added = !item.parentNode;
            if (!added && parent.moveBefore) parent.moveBefore(item, before);
            else parent.insertBefore(item, before);
            if (added && animate) this.animateContent(item);
        });
        return items;
    }

    renderEvents(events = [], hideTitles = true, animate = false) {
        const active = document.activeElement;
        const eventHadFocus = this.allDay.contains(active) || this.events.contains(active);
        if (!animate) {
            this.workingLocations = [];
            this.updateWorkingLocation();
        }
        this.displayedEvents = events;
        this.displayedConnectionId = this.connectionId;
        this.showEventColors = events.length > 0 && !hideTitles;
        this.updateDefaultColor();

        this.reconcileEvents(this.allDay, events.filter(item => item.allDay), event => {
            const item = document.createElement('li');
            const title = document.createElement('span');
            title.textContent = event.title;
            item.append(title);
            this.bindEventTooltip(item, event, 'All day', hideTitles);
            return item;
        }, hideTitles, animate);

        const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
        const placed = placeCalendarEvents(events, this.day);
        const blocks = this.reconcileEvents(this.events, placed, event => {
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
            this.bindEventTooltip(block, event, range.textContent, hideTitles);
            return block;
        }, hideTitles, animate);
        this.timedBlocks = placed.map((event, index) => {
            const block = blocks[index];
            const laneWidth = 100 / event.columns;
            const laneInset = `min(5px, ${laneWidth * .14}%)`;
            // Day-end clipping can leave less time than the visual spacing around a block.
            block.style.top = `min(calc(var(--calendar-hour) * ${event.top} + 2px), calc(100% - ${MIN_EVENT_BLOCK_HEIGHT}px))`;
            block.style.height = `max(${MIN_EVENT_BLOCK_HEIGHT}px, calc(var(--calendar-hour) * ${event.height} - 5px))`;
            block.style.left = `calc(${laneWidth * event.column}% + ${laneInset})`;
            block.style.width = `calc(${laneWidth}% - ${laneInset})`;
            return { block, end: event.end };
        });
        if (!this.nowMarker.parentNode) this.events.append(this.nowMarker);
        this.updateFinishedEvents();
        if (eventHadFocus && document.activeElement !== active && !this.card.hidden) {
            // insertBefore can blur a moved item on browsers without moveBefore.
            const fallback = this.schedule.hidden ? this.card : this.schedule;
            (active.isConnected ? active : fallback).focus({ preventScroll: true });
        }
    }

    bindEventTooltip(item, event, time, hideTitles) {
        const { title } = event;
        const location = hideTitles ? null : event.location;
        const zoomUrl = hideTitles ? null : event.zoomUrl;
        const roomFinder = !hideTitles && event.roomFinder === true;
        const missingRoom = !hideTitles && !roomFinder && event.missingRoom === true;
        const canAddRoomFinder = missingRoom && event.canAddRoomFinder === true && event.id && event.etag && this.canRenew;
        const rsvp = !hideTitles && RSVP_LABELS.get(event.rsvp);
        const canRespond = rsvp && event.id && event.etag && this.canRenew;
        if (rsvp) item.dataset.rsvp = event.rsvp;
        const detail = rsvp ? `${time} · ${rsvp}` : time;
        this.eventDetails.set(item, { title, time: detail, location, missingRoom, roomFinder, canAddRoomFinder, canRespond });
        if (missingRoom || roomFinder) {
            const badge = document.createElement(canAddRoomFinder ? 'button' : 'span');
            const detailRow = roomFinder ? this.tooltipRoomFinder : this.tooltipMissingRoom;
            badge.classList.add('calendar-preview-room', roomFinder ? 'calendar-preview-room-finder' : 'calendar-preview-missing-room');
            badge.append(detailRow.querySelector('svg').cloneNode(true));
            if (canAddRoomFinder) {
                badge.type = 'button';
                badge.title = ROOM_FINDER_NOTICE;
                badge.setAttribute('aria-label', `Add Room Finder to ${title}`);
                badge.setAttribute('aria-description', ROOM_FINDER_NOTICE);
                this.bindEventEdit(badge, event, {
                    edit: addCalendarRoomFinder, pending: 'Adding Room Finder…',
                    failure: 'Could not confirm Room Finder. Refresh to check the meeting.'
                });
            } else badge.setAttribute('aria-hidden', 'true');
            item.append(badge);
        }
        if (canRespond || zoomUrl) {
            const actions = document.createElement('span');
            actions.className = 'calendar-preview-event-actions';
            if (canRespond && event.rsvp !== 'accepted') this.addResponseButton(actions, event, 'accepted');
            if (canRespond && event.rsvp !== 'declined') this.addResponseButton(actions, event, 'declined');
            if (zoomUrl) this.addZoomButton(actions, event);
            item.append(actions);
        }
        item.tabIndex = 0;
        // Provide the same details to assistive technology without reading the floating copy twice.
        item.setAttribute('aria-label', `${title} · ${time}`);
        const description = [location && `Location: ${location}`, missingRoom && MISSING_ROOM_LABEL, roomFinder && ROOM_FINDER_LABEL, rsvp].filter(Boolean);
        if (description.length) item.setAttribute('aria-description', description.join(' · '));
        item.addEventListener('pointerenter', event => {
            if (event.pointerType === 'touch' || event.buttons) return;
            this.hoveredEvent = item;
            clearTimeout(this.tooltipTimer);
            if (this.tooltipTarget === item) return;
            this.tooltipTimer = setTimeout(() => {
                if (item.matches(':hover')) this.showEventTooltip(item);
            }, TOOLTIP_HOVER_DELAY);
        });
        item.addEventListener('pointerleave', event => {
            if (event.pointerType === 'touch') return;
            if (this.hoveredEvent === item) {
                this.hoveredEvent = null;
                clearTimeout(this.tooltipTimer);
            }
            if (this.tooltipTarget === item) this.showEventTooltip(null);
        });
        item.addEventListener('focus', () => this.showEventTooltip(item));
        item.addEventListener('keydown', event => {
            if (!TOOLTIP_SCROLL_KEYS.has(event.key) || event.defaultPrevented || event.altKey || event.ctrlKey ||
                event.metaKey || event.shiftKey || document.activeElement !== item || this.tooltipTarget !== item || this.tooltip.hidden) return;
            const body = this.tooltipBody;
            if (body.scrollHeight <= body.clientHeight) return;
            const step = event.key.startsWith('Page') ? Math.max(TOOLTIP_SCROLL_STEP, body.clientHeight - TOOLTIP_SCROLL_STEP) : TOOLTIP_SCROLL_STEP;
            event.preventDefault();
            event.stopPropagation();
            body.scrollTop += event.key.endsWith('Down') ? step : -step;
        });
        item.addEventListener('blur', () => {
            if (this.tooltipTarget === item && this.hoveredEvent !== item) this.showEventTooltip(null);
        });
    }

    addResponseButton(actions, event, responseStatus) {
        const accepting = responseStatus === 'accepted';
        const label = accepting ? 'Accept' : 'Decline';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = accepting ? 'calendar-preview-accept' : 'calendar-preview-decline';
        button.title = `${label} this occurrence`;
        button.setAttribute('aria-label', `${label} ${event.title}`);
        button.setAttribute('aria-description', RSVP_NOTICE);
        button.innerHTML = `
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round">
                <path d="${accepting ? 'M2.5 8.5 6 12l7.5-8' : 'M3.5 3.5l9 9m0-9-9 9'}"/>
            </svg>
            <span>${label}</span>`;
        this.bindEventEdit(button, event, {
            edit: (invitation, sessionId) => respondToCalendarInvitation(invitation, sessionId, responseStatus),
            pending: accepting ? 'Accepting invitation…' : 'Declining invitation…',
            failure: 'Could not confirm your response. Refresh to check the invitation.'
        });
        actions.append(button);
    }

    bindEventEdit(button, event, { edit, pending, failure }) {
        const connectionId = this.displayedConnectionId;
        button.addEventListener('click', async click => {
            if (!click.isTrusted || !this.anchor || !button.isConnected || this.connecting || this.editingEvent ||
                this.connectionId !== connectionId) return;
            if (!this.expiresAt || this.expiresAt <= Date.now()) {
                if (!this.loadAbort) this.load();
                this.status.textContent = 'Refreshing Calendar. Try the action again when access is ready.';
                return;
            }
            // An unchanged row can outlive the old token. Pin the current
            // session at the click and still recheck it before every write.
            const sessionId = this.sessionId;
            this.editingEvent = true;
            this.cancelLoad();
            this.clearEventTooltip();
            button.setAttribute('aria-disabled', 'true');
            this.status.textContent = pending;
            try {
                await edit(event, sessionId);
                // Reopening during consent may have replaced the original button.
                if (this.sessionId === sessionId) this.renderEvents();
            } catch (error) {
                if (this.anchor && this.sessionId === sessionId && this.loadState === 'connected') {
                    this.status.textContent = error?.code === 'changed' ? 'This meeting changed. Refresh before trying again.' : failure;
                }
                return;
            } finally {
                this.editingEvent = false;
                if (this.sessionId === sessionId) this.clearCache();
                if (button.isConnected) button.removeAttribute('aria-disabled');
                if (this.anchor && (document.hidden || !document.hasFocus())) this.close();
            }
            if (this.anchor && this.sessionId === sessionId) await this.load();
        });
    }

    addZoomButton(actions, { title, zoomUrl, allDay }) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'calendar-preview-zoom';
        button.title = 'Join on Zoom';
        button.setAttribute('aria-label', `Join ${title} on Zoom`);
        if (!allDay) {
            const label = document.createElement('span');
            label.className = 'calendar-preview-zoom-label';
            label.textContent = 'Join';
            label.setAttribute('aria-hidden', 'true');
            button.append(label);
        }
        button.addEventListener('click', async () => {
            if (!this.anchor || !button.isConnected || button.disabled) return;
            button.disabled = true;
            try {
                await this.openTab(zoomUrl);
                if (button.isConnected && this.anchor) this.close();
            } catch {
                button.title = 'Could not open Zoom. Try again.';
                button.setAttribute('aria-label', `Retry joining ${title} on Zoom`);
            } finally {
                button.disabled = false;
            }
        });
        actions.append(button);
    }

    clearEventTooltip() {
        this.hoveredEvent = null;
        this.showEventTooltip(null);
    }

    showEventTooltip(item) {
        clearTimeout(this.tooltipTimer);
        const details = this.eventDetails.get(item);
        const target = details ? item : null;
        if (this.tooltipTarget !== target) this.tooltipBody.scrollTop = 0;
        this.tooltipTarget = target;
        this.tooltipTitle.textContent = details?.title ?? '';
        this.tooltipTime.textContent = details?.time ?? '';
        this.tooltipLocation.textContent = details?.location ?? '';
        this.tooltipLocation.parentElement.hidden = !details?.location;
        this.tooltipMissingRoom.querySelector('span').textContent = details?.canAddRoomFinder ? `${MISSING_ROOM_LABEL}. ${ROOM_FINDER_NOTICE}` :
            details?.missingRoom ? MISSING_ROOM_LABEL : '';
        this.tooltipMissingRoom.hidden = !details?.missingRoom;
        this.tooltipRoomFinder.hidden = !details?.roomFinder;
        this.tooltipRsvp.hidden = !details?.canRespond;
        const color = this.tooltipTarget?.style.getPropertyValue('--calendar-event-color');
        this.tooltip.style.setProperty('--calendar-tooltip-event-color', color || '');
        this.positionEventTooltip();
    }

    queueEventTooltipPosition() {
        if (this.tooltipFrame || !this.tooltipTarget) return;
        this.tooltipFrame = requestAnimationFrame(() => {
            this.tooltipFrame = 0;
            this.positionEventTooltip();
        });
    }

    positionEventTooltip() {
        const item = this.tooltipTarget;
        if (!item?.isConnected || this.card.hidden) {
            this.tooltip.hidden = true;
            return;
        }
        if (this.cardMotion?.playState === 'running' || this.heightMotion?.playState === 'running') {
            this.queueEventTooltipPosition();
        }
        const bounds = item.getBoundingClientRect();
        const card = this.card.getBoundingClientRect();
        const clip = item.closest('.calendar-preview-schedule, .calendar-preview-all-day').getBoundingClientRect();
        const top = Math.max(bounds.top, clip.top, card.top, 0);
        const bottom = Math.min(bounds.bottom, clip.bottom, card.bottom, window.innerHeight);
        const above = top - TOOLTIP_GAP - TOOLTIP_MARGIN;
        const below = window.innerHeight - bottom - TOOLTIP_GAP - TOOLTIP_MARGIN;
        this.tooltip.hidden = top >= bottom || Math.max(above, below) <= 2;
        if (this.tooltip.hidden) return;

        // Measure the whole card even when a previous placement made its body scrollable.
        const borderHeight = this.tooltip.offsetHeight - this.tooltipBody.offsetHeight;
        const height = this.tooltipBody.scrollHeight + borderHeight;
        const placeAbove = above >= height || above >= below;
        this.tooltipBody.style.maxHeight = `${(placeAbove ? above : below) - borderHeight}px`;
        const center = bounds.left + bounds.width / 2;
        const width = this.tooltip.offsetWidth;
        const left = Math.max(card.left + 6, Math.min(center - width / 2, card.right - width - 6));
        this.tooltip.style.left = `${left}px`;
        this.tooltip.style.top = `${placeAbove ? top - TOOLTIP_GAP - this.tooltip.offsetHeight : bottom + TOOLTIP_GAP}px`;
        const point = Math.max(TOOLTIP_POINT_INSET, Math.min(center - left, width - TOOLTIP_POINT_INSET));
        this.tooltip.style.setProperty('--calendar-tooltip-tip-x', `${point}px`);
        this.tooltip.classList.toggle('calendar-preview-tooltip-below', !placeAbove);
    }

    renderDayLabel() {
        this.date.dateTime = this.day.date;
        const label = this.day.start.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
        this.date.textContent = label;
        this.schedule.setAttribute('aria-label', this.dayOffset === 0 ? 'Today’s schedule, local time' : `Schedule for ${label}, local time`);
        this.previousDay.setAttribute('aria-disabled', String(this.dayOffset === -CALENDAR_DAY_LIMIT));
        this.nextDay.setAttribute('aria-disabled', String(this.dayOffset === CALENDAR_DAY_LIMIT));
    }

    setLoadState(state, message = '') {
        clearTimeout(this.scopeNoticeTimer);
        if (this.loadState !== state) {
            this.heightMotion?.cancel();
            this.statusRegion.scrollTop = 0;
        }
        if (state !== 'loading' && this.card.style.height) this.card.style.height = '';
        this.loadState = state;
        const active = document.activeElement;
        const [title, description] = ({
            checking: ['', 'Checking Google Calendar…'],
            setup: ['Calendar setup needed', 'Open Calendar settings to get started.'],
            disconnected: ['Connect your calendar', ''],
            connecting: ['', 'Waiting for Google sign-in…'],
            'sign-in-error': ['Sign-in did not complete', 'Try again to connect your calendar.'],
            loading: ['', 'Loading events…'],
            renewable: ['Refresh your calendar', 'Refresh to renew access to your saved calendar.'],
            expired: ['Reconnect your calendar', 'Calendar access expired. Sign in again to see your events.'],
            empty: [this.dayOffset === 0 ? 'No events today' : 'No events this day', ''],
            partial: ['Some events may be unavailable', 'Refresh to try loading your calendar again.'],
            'declined-changed': ['Declined event setting updated', 'Refresh to see events with this setting.'],
            'access-changed': ['', 'Calendar access changed. Refresh to see events.'],
            'privacy-changed': ['Event title setting updated', 'Refresh to see events with this setting.'],
            stale: ['', 'It’s a new day. Refresh to see events.'],
            error: ['Calendar is unavailable', 'Refresh to try again.']
        })[state] || [];
        const hasResults = ['connected', 'empty', 'partial'].includes(state);
        const showTimeline = state === 'connected';
        const canSignIn = ['disconnected', 'sign-in-error', 'expired'].includes(state);
        const canRefresh = hasResults || ['loading', 'renewable', 'stale', 'error', 'privacy-changed', 'declined-changed', 'access-changed'].includes(state);
        const canNavigate = canRefresh && state !== 'renewable';

        this.card.classList.toggle('calendar-preview-timeline', showTimeline);
        this.headerTitle.textContent = canNavigate && this.dayOffset === 0 ? 'Today' : 'Google Calendar';
        this.date.hidden = !canNavigate;
        this.source.hidden = !canNavigate;
        this.dayNavigation.hidden = !canNavigate;
        this.statusRegion.tabIndex = canSignIn ? 0 : -1;
        this.statusTitle.textContent = title || '';
        this.statusTitle.hidden = !title;
        this.status.textContent = [message || description, canSignIn && CONSENT_NOTICE,
            canSignIn && CALENDAR_MISSING_ROOM_DOMAIN_SHA256 && CALENDAR_ROOM_WARNINGS_DISCLOSURE].filter(Boolean).join(' ');
        this.canChangeSetup = !BUNDLED_CALENDAR_CLIENT_ID && ['disconnected', 'sign-in-error'].includes(state);
        this.settings.hidden = !canRefresh && !canSignIn && state !== 'setup';
        this.schedule.hidden = !showTimeline;
        this.allDayRow.hidden = !showTimeline || !this.allDay.childElementCount;
        this.signIn.hidden = !canSignIn;
        this.signIn.textContent = state === 'expired' ? 'Reconnect' : 'Sign in with Google';
        this.refresh.hidden = !canRefresh;
        this.footer.hidden = !canSignIn;
        this.revealCard();
        if (active !== this.card && this.card.contains(active) && active.closest('[hidden]')) this.card.focus();
        if (this.tooltipTarget) this.positionEventTooltip();
    }

    rollDay(today) {
        this.clearCache();
        this.today = today;
        this.jumpToNow = false;
        this.renderDay(today);
    }

    syncToday(now = Date.now()) {
        const today = getLocalCalendarDay(new Date(now));
        if (today.key === (this.today ??= this.day)?.key) return false;
        this.rollDay(today);
        return true;
    }

    showExpiredSession(id, canRenew = this.canRenew) {
        this.expiresAt = null;
        this.cancelLoad(canRenew ? 'renewable' : 'expired');
        // Expiring a different selected day must leave today's matching snapshot intact.
        if (!canRenew || !this.dayOffset) this.clearCache();
        this.renderEvents();
        this.setLoadState(canRenew ? 'renewable' : 'expired');
        if (!canRenew) expireCalendarSession(id).catch(() => {});
    }

    canUseScope(day, scope, { allowCached, rollover, trace, now = Date.now() }) {
        const { clientId, session } = scope;
        // Storage, renewal or a list response can cross midnight before
        // the clock callback runs. Never finish the previous day's load.
        const rolled = this.syncToday(now) || rollover;
        this.clientId = clientId;
        this.canRenew = Boolean(session?.accountId);
        const newDayCache = rolled && session && !session.needsReconnect && this.cachedToday(scope);
        const cacheOnly = (rolled ? newDayCache : allowCached) && this.canRenew && !session.needsReconnect;
        if (!session?.token && !cacheOnly) {
            this.expiresAt = null;
            this.clearCache();
            this.renderEvents();
            const state = !clientId ? 'setup' : this.canRenew && !session.needsReconnect ? 'renewable' : session ? 'expired' : 'disconnected';
            this.setLoadState(state, this.canRenew && session.needsReconnect ? RENEWAL_FAILED : '');
            return false;
        }
        this.expiresAt = session.expiresAt;
        this.sessionId = session.id;
        this.connectionId = session.accountId ?? session.id;
        if (session.expiresAt <= now && !cacheOnly) {
            this.showExpiredSession(session.id);
            return false;
        }
        if (rolled) {
            if (newDayCache) {
                trace?.cache('session');
                this.showResults({ ...newDayCache, hideTitles: scope.preferences.hideTitles });
                trace?.mark('firstMs');
                trace?.finish('ready');
            } else this.setLoadState('stale');
            return false;
        }
        return day === this.day;
    }

    async load({ opening = false, allowFetch = true, changedState = 'access-changed', rejectedId, trace } = {}) {
        if (!this.anchor || this.connecting) return;
        this.cancelLoad();
        this.openTrace = trace;
        this.syncToday();
        const day = this.day;
        const abort = this.loadAbort = new AbortController();
        const isCurrent = () => this.loadAbort === abort;
        let shownBeforeRenewal = false;
        const prepare = (restoredAccount, unavailable = false) => {
            trace?.step('wait');
            return navigator.locks.request(CALENDAR_STATE_LOCK, { signal: abort.signal }, () => {
                trace?.step('scope');
                return this.prepareLoad({ day, abort, isCurrent, opening, allowFetch, changedState, rejectedId, restoredAccount,
                    shownBeforeRenewal, unavailable, trace });
            });
        };
        try {
            let prepared = await prepare();
            if (!prepared || !isCurrent()) return;
            const restored = Boolean(prepared.restore);
            if (restored) {
                const { clientId, session } = prepared.scope;
                const { accountId } = session;
                shownBeforeRenewal = Boolean(prepared.shown);
                if (!shownBeforeRenewal) {
                    this.renderEvents();
                    this.setLoadState('checking');
                    if (!isCurrent()) return;
                }
                this.restoringAccount = accountId;
                trace?.renew(rejectedId ? 'rejected' : session.token ? 'expired' : 'missing');
                try {
                    const id = await restoreCalendar(clientId, accountId, abort.signal, {
                        rejectedId, reconnectId: session.needsReconnect ? session.id : undefined
                    });
                    // Chrome may deliver onChanged after storage.set resolves.
                    // Match this exact grant even when a different sidebar committed it.
                    if (id && isCurrent()) this.justConnectedId = id;
                } catch (error) {
                    if (!isCurrent()) return;
                    if (!rejectedId && error instanceof CalendarRenewalUnavailable) {
                        // Recheck visibility under the state lock before keeping any data.
                        await prepare(accountId, true);
                        return;
                    }
                    this.clearCache();
                    this.renderEvents();
                    this.clientId = clientId;
                    this.expiresAt = null;
                    this.setLoadState('expired', RENEWAL_FAILED);
                    return;
                } finally {
                    if (isCurrent()) this.restoringAccount = null;
                }
                if (!isCurrent()) return;
                prepared = await prepare(accountId);
            }
            if (!prepared || !isCurrent()) return;
            const { scope, key, startedAt, request } = prepared;
            const { result, error } = await request;
            const denied = error?.code === 'expired' || error?.code === 'forbidden';
            if (!isCurrent() && !denied) return;

            trace?.step('wait');
            const retryId = await navigator.locks.request(CALENDAR_STATE_LOCK, denied ? {} : { signal: abort.signal }, () => {
                trace?.step('recheck');
                return this.finishLoad({ scope, day, key, startedAt, result, error, denied, canRetry: !restored && !rejectedId, isCurrent, trace });
            });
            if (retryId && isCurrent()) {
                // A rejected token retries within this same open. Detach before
                // the replacement load cancels the old controller.
                this.openTrace = null;
                return this.load({ rejectedId: retryId, trace });
            }
        } catch {
            if (isCurrent()) this.showLoadError();
        } finally {
            if (isCurrent()) {
                trace?.finish(this.loadState);
                this.openTrace = null;
                this.loadAbort = null;
                this.setFetching(false);
            }
        }
    }

    async prepareLoad({ day, abort, isCurrent, opening, allowFetch, changedState, rejectedId, restoredAccount,
        shownBeforeRenewal, unavailable, trace }) {
        let scope = await readCalendarPreviewScope();
        if (!isCurrent()) return;
        const { snapshot, tomorrow, revision } = scope.cache ?? {};
        const now = Date.now();
        const localDay = getLocalCalendarDay(new Date(now));
        if ((snapshot && !withinSnapshotLifetime(snapshot, now)) || (tomorrow && !withinSnapshotLifetime(tomorrow, now)) ||
            (!snapshot && tomorrow && sharedSchedule(scope, localDay))) {
            // Retire yesterday on the next read. A matching second day can
            // stand alone, including an empty calendar and an expired token.
            const today = sharedSchedule(scope, localDay);
            if (!today) trace?.cache('expired');
            const cache = today ? { revision, snapshot: today } : newCalendarCacheRevision();
            await chrome.storage.session.set({ [CALENDAR_PREVIEW_CACHE_KEY]: cache }).catch(() => {});
            scope = await readCalendarPreviewScope();
        }
        if (!isCurrent()) return;
        const { session, preferences } = scope;
        const restore = !restoredAccount && allowFetch && session?.accountId &&
            (!session.token || session.expiresAt <= Date.now() || session.id === rejectedId);
        if (restore && (rejectedId || session.needsReconnect)) {
            this.clearCache();
            return { scope, restore };
        }
        const rollover = !allowFetch && changedState === 'stale';
        if (!this.canUseScope(day, scope, { allowCached: restore || unavailable, rollover, trace })) return;
        if (restoredAccount && restoredAccount !== session.accountId) {
            this.clearCache();
            this.renderEvents();
            this.setLoadState('access-changed');
            return;
        }
        if (!allowFetch) {
            this.setLoadState(changedState);
            return;
        }

        const local = this.cache;
        const cached = this.cachedSelection(scope);
        if (restore && !cached) return { scope, restore };
        trace?.step('render');
        if (unavailable) {
            if (cached) this.showResults({ ...cached, hideTitles: preferences.hideTitles }, 'Could not refresh. Showing the last loaded schedule.');
            else this.showLoadError(undefined, { keepTodayCache: Boolean(this.dayOffset) });
            trace?.finish('unavailable');
            return;
        }
        if (cached) {
            if (!shownBeforeRenewal) trace?.cache(local === cached ? 'sidebar' : 'session');
            this.showResults({ ...cached, hideTitles: preferences.hideTitles });
            trace?.mark('firstMs');
        } else {
            if (local && !withinSnapshotLifetime(local)) trace?.cache('expired');
            trace?.cache(restoredAccount ? 'renewal' : local || scope.cache?.snapshot ? 'mismatch' : 'missing');
            this.renderEvents();
            this.setLoadState('loading');
            trace?.mark('loadingMs');
        }
        if (!isCurrent()) return;

        // Cache availability controls the first paint, never whether to check Google.
        if (opening && !shownBeforeRenewal) recordCalendarOpen(cached ? 'hit' : restoredAccount ? 'renewed' : 'cold').catch(() => {});
        if (!shownBeforeRenewal || !cached) this.setFetching(true, !!cached, opening);
        if (restore) return { scope, restore, shown: true };
        const startedAt = Date.now();
        trace?.step('request');
        // The response settles outside the lock. Only the decision to disclose
        // fields and start the request needs to be ordered with Settings writes.
        const request = listCalendarEvents(session.token, day, abort.signal, { ...preferences, includeTomorrow: !this.dayOffset })
            .then(result => ({ result }), error => ({ error }));
        return { scope, key: calendarScopeKey(day, scope), startedAt, request };
    }

    async finishLoad({ scope, day, key, startedAt, result, error, denied, canRetry, isCurrent, trace }) {
        // Check state and publish under the same lock used for access and
        // preference changes. A late response cannot undo an invalidation.
        const current = await readCalendarPreviewScope();
        const revision = current.cache?.revision;
        const { hideTitles, showDeclined } = current.preferences;
        const sameSession = current.session?.id === scope.session.id && current.session.token === scope.session.token &&
            current.session.expiresAt === scope.session.expiresAt;
        const sameScope = Boolean(current.session) && calendarScopeKey(day, current) === key;
        const sameRevision = revision === scope.cache?.revision && (!scope.cache || Boolean(current.cache));
        // A token rotation alone does not prove Calendar access. An older
        // 403 still revokes the view until a new session has read the events.
        const rotated = !sameSession && sameScope && sameRevision && sameCalendarConnection(scope.session, current.session);
        const readAfterRotation = rotated && [current.cache?.snapshot, current.cache?.tomorrow]
            .some(schedule => schedule?.sessionId === current.session.id);
        if (denied && sameScope && sameRevision && (sameSession || (rotated && !readAfterRotation && error.code === 'forbidden'))) {
            if (isCurrent()) {
                this.clearCache();
                this.renderEvents();
            }
            const invalidated = newCalendarCacheRevision({ denied: true });
            if (isCurrent()) this.deniedCacheRevision = invalidated.revision;
            const change = { [CALENDAR_PREVIEW_CACHE_KEY]: invalidated };
            try {
                await chrome.storage.session.set(change);
            } catch {
                if (isCurrent()) this.deniedRemovedSnapshot = (current.cache?.snapshot || current.cache?.tomorrow)?.startedAt;
                await chrome.storage.session.remove(CALENDAR_PREVIEW_CACHE_KEY).catch(() => {});
                await chrome.storage.session.set(change).catch(() => {});
            }
            if (!isCurrent()) return;
            if (error.code === 'forbidden') {
                this.showLoadError('Google denied access. Check your account and try again.');
                trace?.finish('forbidden');
            } else if (scope.session.accountId && canRetry) return scope.session.id;
            else this.showExpiredSession(scope.session.id, false);
            return;
        }

        if (!isCurrent()) return;
        const cached = current.session?.token && this.cachedSelection(current);
        const finishedAt = Date.now();
        if (!this.canUseScope(day, current, { allowCached: cached, trace, now: finishedAt })) return;
        if (rotated && cached) {
            // Never publish data or a token-specific 401 from the old grant.
            this.showResults({ ...cached, hideTitles }, readAfterRotation ? '' : 'Showing the last loaded schedule.');
            trace?.mark('firstMs');
            trace?.finish('superseded');
            return;
        }
        if (!sameScope || !sameSession || !sameRevision) {
            this.clearCache();
            this.renderEvents();
            if (sameScope && sameSession) {
                this.setLoadState('access-changed', 'Calendar updated elsewhere. Refresh to see the latest events.');
            } else {
                this.setLoadState(hideTitles !== scope.preferences.hideTitles ? 'privacy-changed'
                    : showDeclined !== scope.preferences.showDeclined ? 'declined-changed' : 'access-changed');
            }
            return;
        }

        this.rememberTodayScroll();
        trace?.step('render');
        if (!result || current.session.expiresAt <= finishedAt) {
            if (cached) {
                this.showResults({ ...cached, hideTitles }, 'Could not refresh. Showing the last loaded schedule.');
                trace?.mark('firstMs');
            } else this.showLoadError(undefined, { keepTodayCache: Boolean(this.dayOffset) });
            trace?.finish(error?.name === 'TimeoutError' ? 'timeout' : 'unavailable');
            return;
        }

        const { tomorrow, ...selected } = result;
        let display = selected;
        let saving;
        if (!this.dayOffset || this.dayOffset === 1) {
            // Compare each date independently. A newer Tomorrow selection
            // may have completed while another sidebar was refreshing Today.
            const latest = (date, projection) => {
                const saved = sharedSchedule(current, date);
                if (!projection) return saved;
                const publishedDuringFetch = saved && saved.startedAt !== sharedSchedule(scope, date)?.startedAt;
                if (publishedDuringFetch && (saved.startedAt >= startedAt || finishedAt < startedAt)) return saved;
                return { ...projection, key: calendarScopeKey(date, current), sessionId: current.session.id,
                    startedAt: Math.min(startedAt, finishedAt),
                    validUntil: current.session.accountId ? +date.end : Math.min(+date.end, current.session.expiresAt) };
            };
            const today = latest(this.today, this.dayOffset ? null : selected);
            const next = latest(getLocalCalendarDay(this.today.end), this.dayOffset ? selected : tomorrow);
            // A storage failure must not prevent the current view from rendering.
            saving = saveSchedules(revision, today, next, this.dayOffset === 1);
            if (!this.dayOffset) {
                this.keepTodayCache(today, revision);
                display = this.cache;
            } else {
                display = next;
            }
        }
        this.showResults({ ...display, hideTitles });
        trace?.mark('firstMs');
        trace?.finish('ready');
        // Keep the commit ordered with other writers while allowing this frame to paint.
        await saving;
    }

    showLoadError(message, { keepTodayCache = false } = {}) {
        if (!keepTodayCache) this.clearCache();
        this.renderEvents();
        this.setLoadState('error', message);
    }

    positionSchedule(scrollTop) {
        if (this.schedule.hidden || (this.schedulePositioned && !this.jumpToNow)) return;
        if (scrollTop != null && !this.jumpToNow) {
            this.schedule.scrollTop = scrollTop;
        } else if (!this.dayOffset) {
            const markerTop = this.events.offsetTop + this.nowMarker.offsetTop;
            this.schedule.scrollTop = markerTop - this.schedule.clientHeight * NOW_VIEWPORT_FRACTION;
        } else {
            const firstStart = Math.min(...this.displayedEvents.map(event => event.start ?? Infinity));
            const hour = Number.isFinite(firstStart) ? (firstStart - this.day.start) / HOUR : 0;
            const hourHeight = 2 * this.hours.firstElementChild.offsetHeight;
            this.schedule.scrollTop = Math.max(0, (Math.floor(hour) - 1) * hourHeight);
        }
        this.schedulePositioned = true;
        this.jumpToNow = false;
    }

    showResults({ events, workingLocations = [], partial, hideTitles, scrollTop }, message = '') {
        const resizing = this.heightMotion?.playState === 'running';
        const expanding = resizing || this.loadState === 'loading' || this.loadState === 'checking';
        const previousHeight = expanding && !this.card.hidden && canAnimate(this.card) ?
            this.card.offsetHeight : 0;
        const previousWorkingLocationHeight = resizing ? this.workingLocationRow.offsetHeight : 0;
        const previousAllDayHeight = resizing ? this.allDayRow.offsetHeight : 0;
        const previousStatusHeight = resizing ? this.status.offsetHeight : 0;
        const updating = !this.card.hidden && ['connected', 'empty', 'partial'].includes(this.loadState);
        const oldLocation = this.currentWorkingLocation;
        // An unchanged refresh should not remove a focused event or dismiss its tooltip.
        const displayed = this.displayedEvents;
        if (this.displayedConnectionId !== this.connectionId || displayed?.length !== events.length || !events.every((event, index) => {
            const old = displayed[index];
            return old.title === event.title && old.allDay === event.allDay && old.color === event.color &&
                old.start === event.start && old.end === event.end && old.location === event.location &&
                old.rsvp === event.rsvp && old.id === event.id && old.etag === event.etag &&
                old.zoomUrl === event.zoomUrl && old.missingRoom === event.missingRoom &&
                old.roomFinder === event.roomFinder && old.canAddRoomFinder === event.canAddRoomFinder;
        }) || this.showEventColors !== (events.length > 0 && !hideTitles)) this.renderEvents(events, hideTitles, updating);
        this.workingLocations = hideTitles || (this.dayOffset && partial) ? [] : workingLocations;
        this.updateWorkingLocation();
        if (updating && this.currentWorkingLocation && oldLocation !== this.currentWorkingLocation) {
            this.animateContent(this.workingLocationValue);
        }
        if (!events.length) {
            if (updating && displayed?.length) this.animateContent(this.statusRegion);
            this.setLoadState(partial ? 'partial' : 'empty', message);
            return;
        }

        this.setLoadState('connected', message || (partial ? 'More events may be available.' : ''));
        this.positionSchedule(scrollTop);
        if (resizing) {
            if (previousWorkingLocationHeight === this.workingLocationRow.offsetHeight &&
                previousAllDayHeight === this.allDayRow.offsetHeight && previousStatusHeight === this.status.offsetHeight) return;
            this.heightMotion.cancel();
        }
        // Compute the initial scroll offset with the final layout, before shrinking the viewport
        // for the animation. It remains in range as the timeline grows back to its full height.
        const height = this.card.offsetHeight;
        if (previousHeight && !this.card.hidden && height !== previousHeight) {
            this.heightMotion = this.card.animate([
                { height: `${previousHeight}px` }, { height: `${height}px` }
            ], { duration: CARD_MOTION_MS, easing: CARD_MOTION_EASING });
        }
    }

    async connect() {
        if (this.connecting || this.editingEvent || !this.clientId) return;
        const clientId = this.clientId;
        this.connecting = true;
        this.setLoadState('connecting');
        try {
            this.justConnectedId = await connectCalendar(clientId);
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
                this.statusRegion.scrollTop = 0;
            }
        } finally {
            this.settings.disabled = false;
        }
    }
}
