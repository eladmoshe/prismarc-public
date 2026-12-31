<p align="center">
  <img src="assets/prismarc-store-icon.png" alt="" width="88" height="88">
</p>

<h1 align="center">PrismArc</h1>

<p align="center"><strong>A vertical tab sidebar for Chrome</strong></p>

<p align="center">
  Give each project a Space, keep important pages pinned, and find tabs, bookmarks, and history from one search box.
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/prismarc/gapafhckgjeacifegngkfooeflfogbbh"><strong>Add to Chrome</strong></a>
</p>

<p align="center">
  <a href="#build-from-source">Build from source</a> ·
  <a href="#first-steps">First steps</a> ·
  <a href="#privacy">Privacy</a>
</p>

![PrismArc beside a project brief, with Favorites, pinned reference pages, and temporary tabs in the Studio Space](assets/readme-spaces.png)

## Make the sidebar your own

- **Organize with Spaces.** Give work, personal browsing, or a project its own list of tabs. Drag tabs between Spaces and give each Space a color.
- **Route tabs with Air Traffic.** In **Settings → Air Traffic**, add a URL pattern, choose a destination Space, and save. Use `example.com/*` for the whole site or `example.com/projects` for an exact path. PrismArc checks rules from top to bottom when a temporary tab opens, navigates, or reloads.
- **Keep useful pages within reach.** Drag a tab to the four-column Favorites grid at the top of a Space. A small green dot in the lower-left corner means the Favorite has an open tab. Drag a tile to reorder it. Hover over a tile for 600 ms to reveal **×**. Hold **×** until its ring fills to remove the Favorite from this Space. Releasing the mouse early hides the × and keeps the Favorite. With the keyboard, focus **×** and hold Space or Enter. Removing a Favorite keeps its open tab available. Closing a tab keeps its Favorite ready to reopen. Space pins are saved as Chrome bookmarks and can be grouped into folders. A green dot beside a Space pin’s icon means its tab is open. Closed pins keep their full-color icons and have slightly dimmer titles. Click a closed pin to reopen it.
- **Pin beside a folder.** If the top level of your Space pins contains only folders, drag a tab onto **Pin outside folder** above the first folder. To put it inside a folder instead, drop it on that folder.
- **Clear out old tabs.** Use **Clean** to preview which temporary tabs will close and undo a cleanup if needed. Turn on **Auto-archive** to close idle tabs and restore them later from **Archived Tabs**. The archive holds 100 entries. If one selection exceeds that limit, the extra tabs stay open. Incognito tabs cannot be archived.

### Preview your Google Calendar (local build)

Pin Google Calendar in Favorites, then hover over its tile or focus it with the keyboard. Choose **Sign in with Google** to preview the selected account’s primary calendar. PrismArc remembers your chosen account on this device and reconnects silently after reloads while Google still permits access. Use **Disconnect** in Calendar settings to forget it. The preview opens on today. Use the arrows to browse up to three days back or ahead. The **Today** button between them returns to the current time, even after you’ve scrolled away on today’s timeline. The timeline uses Google’s standard event colors, lets you match your primary calendar’s default color, and lightly dims finished timed events. The **Working location** row shows your current Google Calendar work location separately from all-day events. Hover over an event or focus it with the keyboard to see its full title, time, and location when available. If its video conference or location contains a direct Zoom meeting link, a blue camera button appears at the upper-right. It shows **Join** when a timed event has room. Click it, or Tab to it and press Enter, to open the meeting in a new tab. Turn off **Show declined events** in Calendar settings to hide invitations you declined. **Hide event titles** shows busy times in a single theme color without titles, locations, or meeting buttons. It also hides your working location.

Some local builds support room warnings for a configured email domain. When your working location is **Office**, a crossed-out door marks a meeting without a confirmed room. In builds configured for **Room Finder**, click the door to invite the automation to that occurrence, even if it looks busy. Google may ask for edit access. A magnifying glass means Room Finder is on the meeting, even if it declined or someone added it elsewhere. When a physical room accepts, the icon disappears on refresh or reopen. Meetings where you can’t invite a resource show a status icon only. Meetings you declined and titles containing the word “launch” are excluded. **Hide event titles** also hides room warnings.

Opening **Today** checks today and tomorrow together and keeps both schedules in browser-session memory. After local midnight, your first open can show the new day immediately while PrismArc checks Google for changes. When a connected account’s access token expires, the full schedule stays visible during silent renewal, including locations, Zoom links and invitation responses. Edits require current access. Changes appear as they arrive. Use **Refresh** for another check. The first open after a browser restart, extension reload or a day without a saved schedule requires a fresh load. Disconnecting, losing access or changing visibility settings clears the previous view.

Unanswered invitations have an empty center and a colored outline. Accepted meetings stay filled. Diagonal stripes mean Maybe, and a crossed-out title means Declined. Hover over an invitation or focus it and press Tab to reach **✓ Accept** or **× Decline**. Only the choices that would change your RSVP appear. Your response applies to this occurrence only. Google may ask for permission to edit events on calendars you own. **Hide event titles** hides both your response and the buttons. Clicking the tile still opens the pinned page. The Chrome Web Store package does not include this integration.

### Update a saved address

Navigate in an open tile or saved row, then right-click that item and choose **Update to Current URL**. PrismArc saves that tab’s exact address, including the query and fragment, and keeps any custom row name. To return to the updated address later, double-click the tile, click the row’s favicon, or reopen the closed item. Browsing alone leaves the saved address unchanged.

### Reopen a Favorite

To reopen the same saved Favorite after closing its tab, click its original tile in the sidebar. This opens the saved address without restoring the tab’s back and forward history.

Chrome’s **Recently Closed** list or reopen shortcut (**Command+Shift+T** on macOS, **Ctrl+Shift+T** on Windows and Linux) can restore a pinned Chrome tab with its history. PrismArc may add it as another Favorite in the active Space. If that happens, the original Favorite stays closed, and clicking its tile can open a second tab. PrismArc can’t reliably identify the original Favorite from the restored tab, so it doesn’t match by address or offer a way to reconnect the tab to the original tile.

## Get back to the right page

| Quick Switcher | Recent Tabs on macOS |
| --- | --- |
| [![Quick Switcher results from open tabs, bookmarks, and history](assets/readme-quick-switcher.png)](assets/readme-quick-switcher.png) | [![Recent Tabs picker with preview cards for five open tabs](assets/readme-recent-tabs.png)](assets/readme-recent-tabs.png) |
| Type a title or address, including numbers. Press Enter to open the selected result, or Option+1–9 (Alt+1–9 outside macOS) to open a numbered result. | Return to your previous tab or choose from recently used tabs. Optional thumbnails help you recognize a page. |

<sub>The screenshots show a sample workspace with the optional webpage overlay enabled for both switchers.</sub>

Try `gcal` for Google Calendar, `dshbrd` for Dashboard, or `desgin` for Design. Quick Switcher highlights the matching letters in page titles and site names. It checks open tabs and can recover typos in recent bookmarks and history. Direct matches come first. Search stays on your device until you choose a destination or Google search.

In full screen, **Search anything**, the Quick Switcher shortcut, and the Recent Tabs shortcut all open their pickers in the current Chrome window. You can search or cycle through tabs from a protected page such as Chrome Settings even with the webpage overlay turned off. Selecting a tab in another window takes you to that window.

## Copy part of a page

Select **Capture element** beside **Archived Tabs** in the sidebar. If PrismArc needs temporary access to the page, right-click the webpage and choose **Capture element** or press your assigned shortcut.

Hover to highlight an element, then click to copy its visible portion as a PNG. Drag to select a rectangle. Use **↑** for the parent, **↓** to return to the child, **Enter** to copy, or **Esc** to cancel. When **Copied** appears, paste the image wherever you need it. On protected pages such as the Chrome Web Store, PrismArc explains how to take a screenshot with your device instead.

For keyboard access, open **Settings → Element capture** and assign **⌘⇧2** on Mac or **Ctrl+Shift+2** on Windows and Linux. Capture is based on [DivPic by Matan Orland](https://github.com/rainDelay9/divpic).

## Install PrismArc

[Add to Chrome](https://chromewebstore.google.com/detail/prismarc/gapafhckgjeacifegngkfooeflfogbbh) from the Chrome Web Store.

### Build from source

To load PrismArc as an unpacked extension, build it from source. You’ll need **desktop Chrome 116 or newer**, Git, and Node.js **22.13+ on the 22.x line or 24+** with npm.

```sh
git clone https://github.com/eladmoshe/prismarc-public.git
cd prismarc-public
PUPPETEER_SKIP_DOWNLOAD=true npm ci
npm run build:local
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `dist` folder inside `prismarc-public`.
3. Open Chrome’s **Extensions** menu and pin **PrismArc** to the toolbar. Click its icon to open the sidebar.

To update, pull the latest source, run the install and build commands again, then click **Reload** on the PrismArc card in `chrome://extensions`.

In an unpacked diagnostics build, open **Calendar settings → Calendar diagnostics** to see how often cached results appeared first and how long the first schedule took. **Copy opening diagnostics** copies timings and outcomes for up to 100 recent opens across seven UTC dates, including interrupted loads. Manual Refresh and date navigation do not start new samples. Reload settings for the latest results.

On macOS, developers can record why Recent Tabs or Quick Switcher opened a separate window. After building, run `python3 scripts/fork/install-developer-diagnostics.py dist`, rebuild with `npm run build:local`, then reload the unpacked extension. The helper registers only that unpacked directory. Read recent events with `tail -n 60 ~/Library/Logs/PrismArc/developer-diagnostics.jsonl`. Events from one invocation share a trace ID. A regular local build on an unconfigured machine and every Chrome Web Store build omit the log writer. To build without it on a configured Mac, run `PRISMARC_DEVELOPER_DIAGNOSTICS=0 npm run build:local` and reload.

## First steps

1. Select **+** beside the Space chips to create a Space. Drag tabs into it and right-click a tab to pin it.
2. Click **Search anything** in the sidebar to try Quick Switcher. Its default shortcut is **Control+T** on macOS and **Ctrl+Shift+K** on Windows and Linux. Open **Settings → Getting started** to see your assigned shortcuts and practice using them.
3. On macOS, try **Option+A** for **Cycle through open tabs**, or keep **Option+Tab** if it already works. Tap the shortcut to return to your previous tab. Hold **Option** and repeat the shortcut to choose another, then release **Option** to switch.

If a shortcut is missing or conflicts with Chrome, choose **Keyboard shortcuts…** from the active Space’s three-dot menu or **Settings → Recent Tabs & Quick Switcher**. Chrome opens its shortcut editor, where you can assign PrismArc commands. The getting-started guide is available anytime from PrismArc Settings.

To give the webpage more room, drag the divider between the sidebar and the page toward the edge of the Chrome window. Chrome sets the minimum width of the sidebar. [Chrome side panel help](https://support.google.com/chrome/answer/13156494)

## Privacy

PrismArc processes tab, bookmark, history, and thumbnail data on your device. The maintainer receives no browsing data or usage analytics. Chrome can sync native bookmarks and history according to your profile settings.

PrismArc uses webpage popups by default when Chrome has already granted scripting and access to all sites. Otherwise, choose **Allow popups** in the setup guide or sidebar to approve access, or **Keep off** to use the Chrome-hosted pickers. Your existing choice is preserved. Automatic capture of page previews is separate. Manage both and exclude sites from previews in **Settings → Recent Tabs & Quick Switcher**.

[Local build privacy policy](PRIVACY.md) · [Chrome Web Store build privacy policy](PRIVACY-CHROME-WEB-STORE.md)

## Source and license

PrismArc is an independent fork of [Arcify](https://github.com/nisargkolhe/arcify), created by Nisarg Kolhe and maintained by the Arcify contributors. It is distributed under the [GNU GPL v3.0](LICENSE). See the [modification notice](NOTICE) for PrismArc’s changes.

<details>
<summary>Builds and source review</summary>

For a source review, use a link to a specific commit in the [public snapshot repository](https://github.com/eladmoshe/prismarc-public). Run `npm run lint` and `npm run test:unit` after installing dependencies. See the [manifest](manifest.json) for Chrome permissions.

`npm run build:local` also produces `prismarc-extension.zip`. The optional Google Calendar preview is available in the local build. `npm run build:chrome-web-store` builds the Calendar-free package in `dist-store/` and creates `prismarc-chrome-web-store.zip`.

</details>
