import { commands, type GameOnlineRole } from './bindings';
import { hasDesktop } from './desktop';
import { readPreference, writePreference } from './local-data';

const preferenceKey = 'mh-game-online-watch';
const timersKey = 'mh-game-online-timers';

export function needsGameOnlineWatch(): boolean {
    return gameOnlineEnabled() || (hasDesktop() && !!readPreference(timersKey));
}

/** 仅本机记录自动会话的账本主键和最后确认在线的时间，不同步窗口状态。 */
export function loadGameTimers(): Map<string, number> {
    if (!hasDesktop()) return new Map();
    try {
        const raw: unknown = JSON.parse(readPreference(timersKey) || '[]');
        if (!Array.isArray(raw)) return new Map();
        return new Map(
            raw.filter(
                (row): row is [string, number] =>
                    Array.isArray(row) &&
                    typeof row[0] === 'string' &&
                    Number.isSafeInteger(row[1]) &&
                    row[1] > 0,
            ),
        );
    } catch {
        return new Map();
    }
}

export function saveGameTimers(timers: ReadonlyMap<string, number>): boolean {
    return writePreference(timersKey, timers.size ? JSON.stringify([...timers]) : '');
}

export function gameOnlineEnabled(): boolean {
    return readPreference(preferenceKey) === 'true' && hasDesktop();
}

export function saveGameOnlineEnabled(enabled: boolean): boolean {
    return writePreference(preferenceKey, String(enabled));
}

export function listGameOnlineRoles(): Promise<GameOnlineRole[]> {
    return commands.gameOnlineRoles();
}

export type { GameOnlineRole };
