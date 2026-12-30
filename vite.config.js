import { defineConfig } from 'vite';
import { createArcifyConfig } from './vite-plugins/vite-plugin-arcify-extension.js';

import { calendarCandidate, storeBuild } from './scripts/fork/chrome-web-store-build.js';

export default defineConfig(({ mode }) => createArcifyConfig({
  isDev: false,
  isStore: mode === storeBuild.mode,
  isCalendarCandidate: mode === calendarCandidate.mode,
}));