import { nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    readPreference: vi.fn(),
    writePreference: vi.fn(),
    syncConnection: vi.fn(),
    syncAutomatically: vi.fn(),
    prepareLedgerSnapshot: vi.fn(),
}));
const revision = ref(0);

vi.mock('./desktop', () => ({ hasDesktop: () => true }));
vi.mock('./local-data', () => ({
    readPreference: mocks.readPreference,
    writePreference: mocks.writePreference,
}));
vi.mock('./cloud-sync', () => ({
    syncConnection: mocks.syncConnection,
    syncAutomatically: mocks.syncAutomatically,
}));
vi.mock('./persist', () => ({
    get ledgerWriteRevision() {
        return revision;
    },
    prepareLedgerSnapshot: mocks.prepareLedgerSnapshot,
}));

describe('自动同步调度', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.resetAllMocks();
        vi.useFakeTimers();
        revision.value = 0;
        mocks.readPreference.mockReturnValue(null);
        mocks.writePreference.mockReturnValue(true);
        mocks.prepareLedgerSnapshot.mockResolvedValue(true);
        mocks.syncAutomatically.mockResolvedValue({ status: 'aligned', warning: null });
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('仅让开启自动同步的登录账号在启动时尝试拉取', async () => {
        mocks.readPreference.mockReturnValue('tester');
        mocks.syncConnection.mockResolvedValueOnce({ connection: { username: 'another' } });
        mocks.syncConnection.mockResolvedValueOnce({ connection: { username: 'tester' } });
        const { restoreCloudAtStartup } = await import('./auto-sync');

        await restoreCloudAtStartup();
        expect(mocks.syncAutomatically).not.toHaveBeenCalled();
        await restoreCloudAtStartup();
        expect(mocks.syncAutomatically).toHaveBeenCalledExactlyOnceWith('tester', true);
    });

    it('默认关闭，弹窗关闭后等账本落盘再上传，并重试失败的同步', async () => {
        const { clearAutoSync, pauseAutoSync, setAutoSync, startAutoSync } =
            await import('./auto-sync');
        startAutoSync();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.prepareLedgerSnapshot).not.toHaveBeenCalled();

        const resume = pauseAutoSync();
        setAutoSync('tester');
        await nextTick();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.prepareLedgerSnapshot).not.toHaveBeenCalled();

        mocks.prepareLedgerSnapshot.mockResolvedValueOnce(false);
        mocks.syncAutomatically.mockRejectedValueOnce(new Error('网络不可达'));
        resume();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.prepareLedgerSnapshot).toHaveBeenCalledTimes(1);
        expect(mocks.syncAutomatically).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledExactlyOnceWith('tester', false);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(2);

        revision.value += 1;
        await nextTick();
        await vi.advanceTimersByTimeAsync(3_000);
        revision.value += 1;
        await nextTick();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(3);
        clearAutoSync();
    });

    it('保存后立即离开会跳过五秒防抖，等待一次快速上传', async () => {
        const { finishAutoSync, hasPendingAutoSync, setAutoSync, startAutoSync } =
            await import('./auto-sync');
        startAutoSync();
        setAutoSync('tester');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(hasPendingAutoSync()).toBe(false);
        mocks.syncAutomatically.mockClear();

        revision.value += 1;
        expect(hasPendingAutoSync()).toBe(true);
        await expect(finishAutoSync()).resolves.toBe(true);
        expect(mocks.syncAutomatically).toHaveBeenCalledExactlyOnceWith('tester', false, true);
        expect(hasPendingAutoSync()).toBe(false);
        setAutoSync(null);
    });

    it('离开时网络卡住，最多等待三秒并保留云端待同步状态', async () => {
        mocks.syncAutomatically.mockReturnValue(new Promise(() => {}));
        const { finishAutoSync, hasPendingAutoSync, setAutoSync, startAutoSync } =
            await import('./auto-sync');
        startAutoSync();
        setAutoSync('tester');
        const leaving = finishAutoSync();
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(leaving).resolves.toBe(false);
        expect(hasPendingAutoSync()).toBe(true);
        setAutoSync(null);
    });
});
