import { ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { matchGameOnline } from './game-online-watch';

const first = { region: '陕西区', server: '大雁塔', gameId: '12345678' };
const second = { ...first, gameId: '87654321' };
const role = { id: 'ledger-a', server: '陕西区 · 大雁塔', gameId: first.gameId };

describe('游戏在线状态匹配', () => {
    it('按 ID 同时匹配多个角色，不依赖名称或窗口顺序', () => {
        expect(
            matchGameOnline(
                [role, { id: 'ledger-b', server: '大雁塔', gameId: second.gameId }],
                [second, first],
            ),
        ).toEqual(new Set(['ledger-a', 'ledger-b']));
    });

    it('缺 ID 或区服不一致时不匹配', () => {
        expect(matchGameOnline([{ ...role, gameId: undefined }], [first]).size).toBe(0);
        expect(matchGameOnline([{ ...role, server: '紫禁城' }], [first]).size).toBe(0);
    });

    it('同一窗口匹配多条绑定或未填区服遇到重复 ID 时不标记在线', () => {
        expect(matchGameOnline([role, { ...role, id: 'ledger-b' }], [first]).size).toBe(0);
        const otherServer = { ...first, server: '紫禁城' };
        expect(matchGameOnline([{ ...role, server: '' }], [first, otherServer]).size).toBe(0);
    });
});

describe('游戏窗口自动计时', () => {
    it('故障不算离线，按最后确认时间结算，并尊重手动结束', async () => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 11, 3, 12));
        const desktop = {
            hasDesktop: () => true,
            onlineLoad: async () => ({ sessions: [], settings: {} }),
            onlineSave: async () => true,
        };
        let windows = [first];
        let lastSeen = 0;
        const scan = vi.fn(async () => {
            if (windows.length) lastSeen = Date.now();
            return windows;
        });
        vi.doMock('../../services/desktop', () => desktop);
        vi.doMock('../../services/storage', () => desktop);
        vi.doMock('../../services/game-online', () => ({
            gameOnlineEnabled: () => false,
            listGameOnlineRoles: scan,
            loadGameTimers: () => new Map(),
            saveGameOnlineEnabled: () => true,
            saveGameTimers: () => true,
        }));
        vi.doMock('../characters/roster', () => ({
            useRoster: () => ({ roster: ref([role]), loaded: ref(true), loadError: ref('') }),
        }));
        try {
            const store = await import('./online-store');
            await store.loadOnline();
            const { useGameOnlineWatch } = await import('./game-online-watch');
            useGameOnlineWatch().setEnabled(true);
            await vi.advanceTimersByTimeAsync(61_000);
            expect(store.runningSessions().map((row) => row.characterId)).toEqual([role.id]);

            windows = [];
            await vi.advanceTimersByTimeAsync(3000);
            scan.mockRejectedValueOnce(new Error('无法读取窗口'));
            await vi.advanceTimersByTimeAsync(3000);
            await vi.advanceTimersByTimeAsync(3000);
            expect(store.runningSessions()).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(3000);
            expect(store.runningSessions()).toEqual([]);
            expect(store.useOnline().sessions.value[0]?.endAt).toBe(lastSeen);

            // 手动开始并结束发生在两次扫描之间，且首次扫描漏掉窗口。
            expect(store.startOnline({ characterIds: [role.id] }).ok).toBe(true);
            expect(store.stopOnline([role.id]).ok).toBe(true);
            await store.useOnline().flush();
            await vi.advanceTimersByTimeAsync(3000);
            windows = [first];
            await vi.advanceTimersByTimeAsync(3000);
            expect(store.runningSessions()).toEqual([]);

            windows = [];
            await vi.advanceTimersByTimeAsync(6000);
            windows = [first];
            await vi.advanceTimersByTimeAsync(3000);
            expect(store.runningSessions().map((row) => row.characterId)).toEqual([role.id]);
        } finally {
            vi.clearAllTimers();
            vi.useRealTimers();
            vi.doUnmock('../../services/desktop');
            vi.doUnmock('../../services/storage');
            vi.doUnmock('../../services/game-online');
            vi.doUnmock('../characters/roster');
        }
    });
});
