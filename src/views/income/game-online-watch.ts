import { computed, ref, shallowRef, watch } from 'vue';
import { notify } from '../../composables/use-notify';
import { hasDesktop } from '../../services/desktop';
import { ledgerWritesBlocked } from '../../services/persist';
import {
    gameOnlineEnabled,
    listGameOnlineRoles,
    loadGameTimers,
    saveGameOnlineEnabled,
    saveGameTimers,
    type GameOnlineRole,
} from '../../services/game-online';
import type { ReadonlyCharacter } from '../characters/character';
import { useRoster } from '../characters/roster';
import { ownersOf } from './online';
import { finishDetectedOnline, runningSessions, startOnline, useOnline } from './online-store';

const intervalMs = 3000;
const checkpointMs = 15_000;
const missedScans = 2;
const bindHint = '请先到角色页填写游戏角色 ID。';
const { roster, loaded, loadError } = useRoster();
const enabled = ref(gameOnlineEnabled());
const windows = shallowRef<GameOnlineRole[] | null>(null);
const scanFailed = ref(false);
const timingError = ref('');
const online = useOnline();
const tracked = loadGameTimers();
// 重启之后不能证明中间持续在线：先按上次确认时间收尾，再按现在的检测开始新段。
const recovering = new Set(tracked.keys());
const trackedCount = ref(tracked.size);
const misses = new Map<string, number>();
const manualOverride = new Map<string, number>();
let checkpointAt = 0;

function checkpoint(force = false): boolean {
    const now = Date.now();
    if (!force && now - checkpointAt < checkpointMs) return true;
    if (!saveGameTimers(tracked)) return false;
    checkpointAt = now;
    trackedCount.value = tracked.size;
    return true;
}
const bound = computed(() => roster.value.filter((role) => role.gameId));
const onlineIds = computed(() => matchGameOnline(bound.value, windows.value ?? []));

const serverKey = (server: string) => server.normalize('NFKC').replace(/[\s[\]·・]/gu, '');

export function matchGameOnline(
    roster: readonly Pick<ReadonlyCharacter, 'id' | 'gameId' | 'server'>[],
    windows: readonly GameOnlineRole[],
): Set<string> {
    const matched = new Set<string>();
    const ambiguous = new Set<string>();
    for (const { gameId, region, server } of windows) {
        const shortKey = serverKey(server);
        const fullKey = serverKey(region) + shortKey;
        const candidates = roster.filter((role) => {
            if (role.gameId !== gameId) return false;
            const key = serverKey(role.server);
            return !key || key === shortKey || key === fullKey;
        });
        for (const { id } of candidates) {
            if (candidates.length !== 1 || matched.has(id)) ambiguous.add(id);
            else matched.add(id);
        }
    }
    for (const id of ambiguous) matched.delete(id);
    return matched;
}

/** 只结束自动创建且仍在计时的记录；确认落库后才清除本机登记。 */
async function settle(ids: string[]): Promise<boolean> {
    if (!ids.length) return true;
    const now = Date.now();
    const ends = new Map<string, number>();
    for (const id of ids) {
        const lastSeen = tracked.get(id);
        if (lastSeen !== undefined) ends.set(id, Math.min(lastSeen, now));
    }
    if (!finishDetectedOnline(ends) || !(await online.flush())) return false;
    const remaining = new Map(tracked);
    for (const id of ids) remaining.delete(id);
    if (!saveGameTimers(remaining)) return false;
    for (const id of ids) {
        tracked.delete(id);
        recovering.delete(id);
        misses.delete(id);
    }
    trackedCount.value = tracked.size;
    checkpointAt = now;
    return true;
}

function endsAfterScan(seen: ReadonlySet<string>, now: number): string[] {
    const active = new Map(runningSessions().map((session) => [session.id, session.characterId]));
    const ends: string[] = [];
    for (const [id, lastSeen] of tracked) {
        const roleId = active.get(id);
        if (!roleId || now - lastSeen > checkpointMs || now < lastSeen) {
            ends.push(id);
        } else if (seen.has(roleId)) {
            tracked.set(id, now);
            misses.delete(id);
        } else {
            const count = (misses.get(id) ?? 0) + 1;
            misses.set(id, count);
            if (count >= missedScans) ends.push(id);
        }
    }
    return ends;
}

function beginDetected(seen: ReadonlySet<string>, now: number) {
    const active = new Set(runningSessions().flatMap(ownersOf));
    for (const [roleId, missed] of manualOverride) {
        if (seen.has(roleId)) manualOverride.set(roleId, 0);
        else if (missed + 1 >= missedScans) manualOverride.delete(roleId);
        else manualOverride.set(roleId, missed + 1);
    }
    const characterIds = [...seen].filter((id) => !active.has(id) && !manualOverride.has(id));
    if (!characterIds.length) return;
    const result = startOnline({ characterIds, startAt: now }, (sessions) => {
        for (const { id } of sessions) tracked.set(id, now);
        if (checkpoint(true)) return true;
        for (const { id } of sessions) tracked.delete(id);
        return false;
    });
    timingError.value = result.ok ? '' : result.error;
}

const canScan = computed(
    () => enabled.value && loaded.value && !loadError.value && bound.value.length > 0,
);
// 名册读取失败不等于解绑；只收尾明确已停用、解绑或中断的会话。
const shouldStopAll = computed(
    () => !enabled.value || (loaded.value && !loadError.value && !bound.value.length),
);
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let scanVersion = 0;

function canTime(): boolean {
    return (
        online.loaded.value &&
        !online.loadError.value &&
        !online.writeError.value &&
        !online.pending.value &&
        !ledgerWritesBlocked.value
    );
}

function schedule(delay: number) {
    clearTimeout(timer);
    const hasCleanup = recovering.size > 0 || (shouldStopAll.value && trackedCount.value > 0);
    if (running || !online.loaded.value || (!canScan.value && !hasCleanup)) return;
    timer = setTimeout(poll, delay);
}

async function poll() {
    running = true;
    try {
        if (!canTime()) return;
        const version = scanVersion;
        const cleanup = [...(shouldStopAll.value ? tracked.keys() : recovering)];
        if (cleanup.length && !(await settle(cleanup))) {
            timingError.value = '自动计时未能结算，请重试保存';
            return;
        }
        if (version !== scanVersion || !canScan.value || !canTime()) return;
        let roles: GameOnlineRole[];
        try {
            roles = await listGameOnlineRoles();
        } catch {
            if (version === scanVersion && canScan.value) {
                misses.clear();
                for (const id of manualOverride.keys()) manualOverride.set(id, 0);
                windows.value = null;
                scanFailed.value = true;
            }
            return;
        }
        if (version !== scanVersion || !canScan.value || !canTime()) return;
        windows.value = roles;
        scanFailed.value = false;
        timingError.value = '';
        const now = Date.now();
        const seen = onlineIds.value;
        const ends = endsAfterScan(seen, now);
        if (!(await settle(ends)) || (tracked.size && !checkpoint())) {
            timingError.value = '自动计时未能保存，请重试';
            return;
        }
        if (version === scanVersion && canScan.value && canTime()) {
            beginDetected(onlineIds.value, now);
        }
    } finally {
        running = false;
        schedule(intervalMs);
    }
}

watch(
    [canScan, shouldStopAll, trackedCount, online.loaded, ledgerWritesBlocked],
    () => schedule(0),
    { immediate: true },
);

// 手动结束可能发生在两次扫描之间，不能从下一帧是否还有窗口来推断用户意图。
watch(
    online.lastManualStop,
    (ids) => {
        if (!enabled.value) return;
        for (const id of ids) manualOverride.set(id, 0);
    },
    { flush: 'sync' },
);

const status = computed(() => {
    if (!enabled.value) {
        if (!trackedCount.value) return '';
        if (online.writeError.value || online.loadError.value) return '自动计时待结算，请重试保存。';
        return timingError.value || '正在结算自动计时…';
    }
    if (loadError.value) return '角色名册读取失败，暂无法检测。';
    if (!loaded.value) return '正在读取角色名册…';
    if (!bound.value.length) return bindHint;
    if (online.loadError.value || online.writeError.value) return '上线记录有读写错误，自动计时已暂停。';
    if (timingError.value) return timingError.value;
    if (scanFailed.value) return '暂时无法检测游戏窗口，将自动重试。';
    if (!windows.value) return '正在检测游戏窗口…';
    if (!windows.value.length) return '未检测到已登录角色，等待游戏上线。';
    const count = onlineIds.value.size;
    if (!count) return '未匹配到角色，请到角色页绑定或核对游戏角色 ID 和区服。';
    if (count < windows.value.length) return `检测在线 ${count} 位；其余角色请核对 ID 和区服。`;
    return `检测在线 ${count} 位`;
});

function setEnabled(on: boolean) {
    if (!hasDesktop() || enabled.value === on) return;
    scanVersion += 1;
    enabled.value = on;
    if (!on) {
        for (const id of tracked.keys()) recovering.add(id);
        windows.value = null;
        scanFailed.value = false;
        timingError.value = '';
        manualOverride.clear();
        misses.clear();
    }
    schedule(0);
    if (on && loaded.value && !bound.value.length) notify.info(bindHint);
    if (!saveGameOnlineEnabled(on)) notify.error('本次设置已生效，未能记住');
}

export function useGameOnlineWatch() {
    return {
        enabled,
        setEnabled,
        status,
        onlineIds,
        isAutomatic: (id: string) => trackedCount.value > 0 && tracked.has(id),
    };
}
