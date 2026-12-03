import { nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    readPreference: vi.fn(),
    writePreference: vi.fn(),
    syncConnection: vi.fn(),
    syncAutomatically: vi.fn(),
    prepareLedgerSnapshot: vi.fn(),
}));
let revision = ref(0);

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
        revision = ref(0);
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

    it('启动拉取后回传备份位置，有新写入才再次请求服务器', async () => {
        mocks.readPreference.mockReturnValue('tester');
        mocks.syncConnection.mockResolvedValue({ connection: { username: 'tester' } });
        mocks.syncAutomatically.mockResolvedValueOnce({
            status: 'downloaded',
            receipt: {
                version: { number: 3 },
                result: { backupPath: 'before-sync.json', truncated: 2, truncatedItems: 1 },
                warning: null,
            },
        });
        const { clearAutoSync, pauseAutoSync, restoreCloudAtStartup, startAutoSync } =
            await import('./auto-sync');

        const notice = await restoreCloudAtStartup();
        expect(notice).toContain('before-sync.json');
        expect(notice).toContain('2 条物价记录');
        startAutoSync();
        await vi.advanceTimersByTimeAsync(5_000);
        pauseAutoSync()();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledExactlyOnceWith('tester', true);
        expect(mocks.prepareLedgerSnapshot).not.toHaveBeenCalled();

        revision.value += 1;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.syncAutomatically).toHaveBeenLastCalledWith('tester', false);
        clearAutoSync();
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

    it.each(['conflict', 'unlinked', 'sessionExpired', 'paused', 'blocked'])(
        '状态 %s 只提示，后续保存和退出都不会重试',
        async (status) => {
            mocks.syncAutomatically.mockResolvedValueOnce({ status, warning: null });
            const sync = await import('./auto-sync');
            sync.startAutoSync();
            sync.setAutoSync('tester');
            await vi.advanceTimersByTimeAsync(5_000);
            revision.value += 1;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await sync.finishAutoSync()).toBe(false);
            expect(mocks.syncAutomatically).toHaveBeenCalledTimes(1);
            expect(sync.autoSyncMessage.value).toBeTruthy();
        },
    );

    it('原账号重新登录后恢复调度，无需重写自动同步设置', async () => {
        mocks.readPreference.mockReturnValue('tester');
        mocks.syncAutomatically.mockResolvedValueOnce({ status: 'sessionExpired', warning: null });
        const sync = await import('./auto-sync');
        sync.startAutoSync();
        await vi.advanceTimersByTimeAsync(5_000);

        sync.resumeAutoSyncAfterLogin('another');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(1);
        sync.resumeAutoSyncAfterLogin('tester');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(2);
        expect(mocks.writePreference).not.toHaveBeenCalled();
    });

    it('计时中等下一次保存再尝试自动同步', async () => {
        mocks.syncAutomatically.mockResolvedValueOnce({ status: 'active', warning: null });
        const sync = await import('./auto-sync');
        sync.startAutoSync();
        sync.setAutoSync('tester');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await sync.finishAutoSync()).toBe(true);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(1);
        revision.value += 1;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(2);
    });

    it('手动上传完成时保留网络请求期间落盘的改动', async () => {
        const sync = await import('./auto-sync');
        sync.startAutoSync();
        sync.setAutoSync('tester');
        const resume = sync.pauseAutoSync();
        const sentRevision = revision.value;
        revision.value += 1;
        sync.markManualSyncComplete(null, sentRevision);
        resume();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.syncAutomatically).toHaveBeenCalledTimes(1);
    });
});
