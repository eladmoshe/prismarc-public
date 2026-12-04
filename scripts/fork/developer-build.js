import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function developerDiagnosticsEnabled() {
    if (process.env.PRISMARC_DEVELOPER_DIAGNOSTICS !== undefined) {
        return process.env.PRISMARC_DEVELOPER_DIAGNOSTICS === '1';
    }
    return process.platform === 'darwin' && existsSync(join(homedir(), 'Library', 'Application Support',
        'Google', 'Chrome', 'NativeMessagingHosts', 'org.prismarc.developer_diagnostics.json'));
}

export function localManifest(source, diagnostics) {
    if (!diagnostics) return source;
    return { ...source, permissions: [...source.permissions, 'nativeMessaging'] };
}
