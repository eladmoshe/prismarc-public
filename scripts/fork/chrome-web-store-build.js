import { isCalendarClientId } from '../../calendar-config.js';

export const storeBuild = { mode: 'chrome-web-store', directory: 'dist-store', archive: 'prismarc-chrome-web-store.zip' };
export const calendarCandidate = { mode: 'calendar-candidate', directory: 'dist-store-calendar', archive: 'prismarc-calendar-candidate.zip' };
export const storeIcon = 'assets/prismarc-store-icon.png';

export function storeBuildFromArgs(args) {
  const targets = [storeBuild, calendarCandidate].filter(target => args.includes('--' + target.mode));
  if (targets.length > 1) throw new Error('Choose one Store build.');
  return targets[0];
}

// These four public values are the only Calendar inputs for the candidate.
// No lookup of local client configuration, diagnostics or private recipients.
export function storeCalendarConfig(env = process.env) {
  const clientId = env.PRISMARC_STORE_CALENDAR_CLIENT_ID;
  const endpoint = env.PRISMARC_STORE_ROOM_ENDPOINT;
  const domainDigest = env.PRISMARC_STORE_ROOM_DOMAIN_SHA256;
  const resourceDigest = env.PRISMARC_STORE_ROOM_RESOURCE_SHA256;
  if (!isCalendarClientId(clientId)) throw new Error('A public Store Calendar OAuth client ID is required.');
  // This value is also a CSP source. Require one canonical DNS name and one exact path.
  if (!/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/v1\/room-finder$/.test(endpoint)
      || new URL(endpoint).hostname.length > 253) {
    throw new Error('Expected the Store room service HTTPS URL ending in /v1/room-finder.');
  }
  if (![domainDigest, resourceDigest].every(value => /^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Store room domain and resource SHA-256 digests are required.');
  }
  return { clientId, endpoint, domainDigest, resourceDigest };
}

export function storeManifest(source, calendar) {
  const manifest = structuredClone(source);
  manifest.name = 'PrismArc – Arc-style sidebar for Chrome';
  manifest.short_name = source.name;
  manifest.description = 'Organize vertical tabs into Spaces, pin your favorite pages, and search tabs, bookmarks, and history from one sidebar.';
  const revision = process.env.PRISMARC_STORE_BUILD_REVISION;
  if (revision !== undefined) {
    const baseParts = manifest.version.split('.');
    if (baseParts.length !== 3
      || baseParts.some(part => !/^(?:0|[1-9]\d{0,4})$/.test(part) || Number(part) > 65535)
      || !/^[1-9]\d{0,4}$/.test(revision)
      || Number(revision) > 65535) {
      throw new Error('Store CD requires a three-part Chrome version and a revision from 1 to 65535.');
    }
    manifest.version = `${manifest.version}.${revision}`;
  }
  manifest.icons[128] = storeIcon;
  const connections = /\bconnect-src\s+[^;]+/;
  if (!connections.test(manifest.content_security_policy.extension_pages)) {
    throw new Error('Missing extension connect-src policy.');
  }
  if (calendar) {
    manifest.content_security_policy.extension_pages =
      manifest.content_security_policy.extension_pages.replace(connections, match => match + ' ' + calendar.endpoint);
    return manifest;
  }
  const optionalPermissions = manifest.optional_permissions?.filter(permission => permission !== 'identity');
  if (optionalPermissions?.length) {
    manifest.optional_permissions = optionalPermissions;
  } else {
    delete manifest.optional_permissions;
  }
  manifest.content_security_policy.extension_pages =
    manifest.content_security_policy.extension_pages.replace(connections, "connect-src 'none'");
  return manifest;
}
