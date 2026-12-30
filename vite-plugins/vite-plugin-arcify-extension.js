import { resolve } from 'path';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import fs from 'fs-extra';
import { isCalendarClientId } from '../calendar-config.js';
import { developerDiagnosticsEnabled, localManifest } from '../scripts/fork/developer-build.js';
import { calendarCandidate, storeBuild, storeCalendarConfig, storeIcon, storeManifest } from '../scripts/fork/chrome-web-store-build.js';

function calendarBuildClientId() {
  const file = resolve(process.cwd(), 'calendar-oauth-client.local');
  const value = process.env.PRISMARC_CALENDAR_CLIENT_ID ?? (fs.existsSync(file) ? readFileSync(file, 'utf8') : '');
  const clientId = value.trim();
  if (clientId && !isCalendarClientId(clientId)) throw new Error('PrismArc Calendar builds require a public Google OAuth client ID.');
  return clientId;
}

function calendarMissingRoomDomainHash() {
  const file = resolve(process.cwd(), 'scripts/fork/calendar-missing-room-domain.sha256');
  const value = process.env.PRISMARC_CALENDAR_MISSING_ROOM_DOMAIN_SHA256 ??
    (fs.existsSync(file) ? readFileSync(file, 'utf8') : '');
  const hash = value.trim().toLowerCase();
  if (hash && !/^[0-9a-f]{64}$/.test(hash)) throw new Error('PrismArc room warnings require a SHA-256 domain digest.');
  return hash;
}

function calendarRoomFinderEmail(diagnostics) {
  // The MacBook package is built from a clean clone. Keep its recipient
  // outside source control and out of ordinary, Store and fixture builds.
  const file = resolve(homedir(), 'Library', 'Application Support', 'PrismArc', 'calendar-room-finder.local');
  const useLocal = diagnostics && process.env.PRISMARC_CALENDAR_MISSING_ROOM_DOMAIN_SHA256 === undefined;
  const value = process.env.PRISMARC_CALENDAR_ROOM_FINDER_EMAIL ??
    (useLocal && fs.existsSync(file) ? readFileSync(file, 'utf8') : '');
  const email = value.trim().toLowerCase();
  if (email && !/^[a-z0-9._+-]{1,200}@resource\.calendar\.google\.com$/.test(email)) {
    throw new Error('Room Finder requires a Google Calendar resource address.');
  }
  return email;
}

/**
 * Get shared input configuration for PrismArc
 */
function getExtensionInputs(includeCalendar) {
  return {
    sidebar: resolve(process.cwd(), 'sidebar.html'),
    'tutorial-practice': resolve(process.cwd(), 'tutorial-practice.html'),
    options: resolve(process.cwd(), 'options.html'),
    ...(includeCalendar && { 'calendar-settings': resolve(process.cwd(), 'calendar-settings.html') }),
    'installation-onboarding': resolve(process.cwd(), 'installation-onboarding.html'),
    background: resolve(process.cwd(), 'background.js'),
    'sidebar-script': resolve(process.cwd(), 'sidebar.js'),
    'options-script': resolve(process.cwd(), 'options.js'),
    'installation-onboarding-script': resolve(process.cwd(), 'installation-onboarding.js'),
    offscreen: resolve(process.cwd(), 'offscreen.html'),
    'capture-unavailable': resolve(process.cwd(), 'capture-unavailable.html'),
    'quick-switcher': resolve(process.cwd(), 'quick-switcher.html'),
    'tab-switcher': resolve(process.cwd(), 'tab-switcher.html'),
  };
}

/**
 * Get shared output configuration for PrismArc
 */
function getExtensionOutput(isDev = false) {
  return {
    entryFileNames: (chunkInfo) => {
      const mainScripts = ['background', 'sidebar-script', 'options-script', 'installation-onboarding-script'];
      if (mainScripts.includes(chunkInfo.name)) {
        if (chunkInfo.name === 'sidebar-script') return 'sidebar.js';
        if (chunkInfo.name === 'options-script') return 'options.js';
        if (chunkInfo.name === 'installation-onboarding-script') return 'installation-onboarding.js';
        return `${chunkInfo.name}.js`;
      }
      return isDev ? '[name].js' : 'assets/[name]-[hash].js';
    },
    chunkFileNames: isDev ? '[name].js' : 'assets/[name]-[hash].js',
    assetFileNames: (assetInfo) => {
      // Share the HTML/CSS assets with the manifest and keep their stable URLs.
      if (assetInfo.name === 'icon.png' || assetInfo.name === 'varela-round.ttf') {
        return 'assets/[name][extname]';
      }
      if (assetInfo.name?.endsWith('.css')) {
        return '[name][extname]';
      }
      if (assetInfo.name?.endsWith('.html')) {
        return '[name][extname]';
      }
      return isDev ? '[name][extname]' : 'assets/[name]-[hash][extname]';
    }
  };
}

/**
 * Get PrismArc build plugins
 */
function getExtensionPlugins({ isStore = false, calendar, diagnostics = false, outDir }) {
  // Manifest and runtime code load these by their original URLs.
  const staticFiles = [
    'LICENSE',
    'NOTICE',
    'capture-picker.js',
    'assets/default_icon.png',
    ...(isStore ? [storeIcon] : []),
    'assets/icon-16.png',
    'assets/icon-24.png',
    'assets/icon-32.png',
    'assets/icon-48.png',
    'assets/varela-round-LICENSE.txt',
  ];

  return [
    // Main extension build plugin
    {
      name: 'prismarc-extension-main',
      enforce: 'pre',
      transformIndexHtml: {
        order: 'pre',
        handler(html) {
          return isStore && !calendar ? html.replace(/^\s*<link rel="stylesheet" href="calendar-preview\.css">$/m, '') : html;
        },
      },
      writeBundle: async () => {
        const manifestPath = resolve(outDir, 'manifest.json');
        const source = await fs.readJson('manifest.json');
        const manifest = fs.writeJson(manifestPath, isStore ? storeManifest(source, calendar) : localManifest(source, diagnostics), { spaces: 2 });
        await Promise.all([manifest, ...staticFiles.map(file => fs.copy(file, resolve(outDir, file)))]);
        console.log(`✅ PrismArc extension built to ${outDir}/`);
      }
    }
  ];
}

/**
 * Create complete Vite configuration for PrismArc
 */
export function createArcifyConfig(options = {}) {
  const { isDev = false, isCalendarCandidate = false } = options;
  const isStore = isCalendarCandidate || options.isStore === true;
  const includeCalendar = !isStore || isCalendarCandidate;
  const calendar = isCalendarCandidate ? storeCalendarConfig() : null;
  const diagnostics = !isStore && developerDiagnosticsEnabled();
  const roomDomain = isStore ? calendar?.domainDigest ?? '' : calendarMissingRoomDomainHash();
  const outDir = isCalendarCandidate ? calendarCandidate.directory : isStore ? storeBuild.directory : isDev ? 'dist-dev' : 'dist';

  const config = {
    define: {
      __PRISMARC_DEVELOPER_DIAGNOSTICS__: diagnostics,
      __PRISMARC_INCLUDE_CALENDAR__: includeCalendar,
      __PRISMARC_CALENDAR_CLIENT_ID__: JSON.stringify(isStore ? calendar?.clientId ?? '' : calendarBuildClientId()),
      __PRISMARC_CALENDAR_MISSING_ROOM_DOMAIN_SHA256__: JSON.stringify(roomDomain),
      __PRISMARC_CALENDAR_ROOM_FINDER_EMAIL__: JSON.stringify(!isStore && roomDomain ? calendarRoomFinderEmail(diagnostics) : ''),
      __PRISMARC_ROOM_ENDPOINT__: JSON.stringify(calendar?.endpoint ?? ''),
      __PRISMARC_ROOM_RESOURCE_SHA256__: JSON.stringify(calendar?.resourceDigest ?? ''),
    },
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: getExtensionInputs(includeCalendar),
        output: getExtensionOutput(isDev)
      },
      target: 'es2020',
      // All supported Chrome versions preload modules natively.
      modulePreload: { polyfill: false },
      minify: !isDev,
      sourcemap: isDev
    },
    plugins: getExtensionPlugins({ isStore, calendar, diagnostics, outDir }),
    server: {
      port: 3000,
      open: false,
      ...(isDev && { hmr: false }) // Disable HMR for Chrome extension in dev mode
    },
    resolve: {
      alias: {
        '@': resolve(process.cwd(), './'),
      }
    }
  };

  // Add dev-specific options
  if (isDev) {
    config.mode = 'development';
    config.build.watch = {
      include: ['**/*.js', '**/*.html', '**/*.css', 'manifest.json']
    };
  }

  return config;
}

/**
 * Legacy function for backward compatibility
 * @deprecated Use createArcifyConfig instead
 */
export function arcifyExtensionPlugin(options = {}) {
  return getExtensionPlugins({ outDir: options.isDev ? 'dist-dev' : 'dist' });
}
