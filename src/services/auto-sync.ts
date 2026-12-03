import { readonly, ref, watch } from 'vue';
import { syncAutomatically, syncConnection, type AutomaticSyncResult } from './cloud-sync';
import { hasDesktop } from './desktop';
import { readPreference, writePreference } from './local-data';
import { ledgerWriteRevision, prepareLedgerSnapshot } from './persist';

const preferenceKey = 'mh-auto-sync-account';
const saveDelay = 5_000;
const retryDelay = 60_000;
const leaveWait = 3_000;
const account = ref(readPreference(preferenceKey) || null);
const message = ref('');
export const autoSyncMessage = readonly(message);
let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
let panelsOpen = 0;
let running: Promise<void> | undefined;
let pendingUpload = !!account.value;
let needsManualSync = false;
let comparedRevision = ledgerWriteRevision.value;
let leaving = false;

export const localReplacementNotice = '本机账本已整份替换，自动同步已暂停。请先手动上传或拉取。';

export function autoSyncEnabled(username: string) {
    return account.value === username;
}

function resetAutoSync() {
    pendingUpload = !!account.value;
    needsManualSync = false;
    message.value = '';
    schedule(saveDelay);
}

export function setAutoSync(enabledFor: string | null) {
    if (!writePreference(preferenceKey, enabledFor ?? '')) throw new Error('自动同步设置未能保存');
    account.value = enabledFor;
    resetAutoSync();
}

export function resumeAutoSyncAfterLogin(username: string) {
    if (autoSyncEnabled(username)) resetAutoSync();
}

export function clearAutoSync() {
    account.value = null;
    resetAutoSync();
    writePreference(preferenceKey, '');
}

export function markManualSyncComplete(warning: string | null, revision: number) {
    needsManualSync = false;
    comparedRevision = revision;
    pendingUpload = !!warning || ledgerWriteRevision.value !== revision;
    message.value = warning ?? '';
    schedule(saveDelay);
}

function setResult(result: AutomaticSyncResult, revision: number) {
    needsManualSync =
        result.status === 'paused' ||
        result.status === 'conflict' ||
        result.status === 'unlinked' ||
        result.status === 'sessionExpired' ||
        result.status === 'blocked';
    if (ledgerWriteRevision.value === revision) {
        comparedRevision = revision;
        pendingUpload =
            (needsManualSync && result.status !== 'paused') ||
            result.status === 'local' ||
            result.status === 'empty';
    }
    if (result.status === 'uploaded' || result.status === 'downloaded') {
        const { receipt } = result;
        const text = result.status === 'uploaded' ? '已自动上传云端' : '启动时已自动拉取云端';
        const backup =
            result.status === 'downloaded'
                ? `，替换前已备份到 ${result.receipt.result.backupPath}`
                : '';
        const truncated = result.status === 'downloaded' && result.receipt.result.truncated;
        message.value = [
            `${text}版本 ${receipt.version.number}${backup}。`,
            truncated ? `有 ${truncated} 条物价记录超出保留上限。` : '',
            receipt.warning ?? '',
        ]
            .filter(Boolean)
            .join(' ');
        return;
    }
    const statusText = {
        aligned: '本机和云端账本已同步',
        cloud: '云端有新版本，可以手动拉取，或在下次启动时自动拉取',
        conflict: '本机和云端都有改动，请手动选择保留哪份账本',
        unlinked: '请先手动上传或拉取一次，确认要保留哪份账本',
        active: '结束本机上线计时后会继续自动同步',
        paused: localReplacementNotice,
        sessionExpired: '在线同步登录已失效，请重新登录',
        blocked: '自动同步已暂停，请在设置中查看或重试',
        empty: '',
        local: '',
    };
    message.value = [statusText[result.status], result.warning ?? ''].filter(Boolean).join('。');
}

function setFailure(error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    message.value = `自动同步未完成：${reason}`;
}

/** 启动时在业务页面和写入队列初始化之前拉取，避免替换用户正在编辑的账本。 */
export async function restoreCloudAtStartup() {
    const username = account.value;
    if (!username || !hasDesktop()) return;
    try {
        const access = await syncConnection();
        if (access.connection?.username === username) {
            const revision = ledgerWriteRevision.value;
            const result = await syncAutomatically(username, true);
            setResult(result, revision);
            if (result.status === 'downloaded') return message.value;
        } else {
            pendingUpload = false;
            needsManualSync = true;
            message.value = '请登录已开启自动同步的账号，或重新设置自动同步';
        }
    } catch (error) {
        setFailure(error);
    }
}

function schedule(delay: number) {
    clearTimeout(timer);
    timer = undefined;
    if (hasPendingAutoSync() && !needsManualSync && !panelsOpen && !leaving) {
        timer = setTimeout(() => {
            timer = undefined;
            runBackground();
        }, delay);
    }
}

function runBackground(prepared = false) {
    const username = account.value;
    if (!username || !hasPendingAutoSync() || needsManualSync || panelsOpen) return;
    if (running) {
        schedule(saveDelay);
        return running;
    }
    running = Promise.resolve().then(async () => {
        let retry = false;
        try {
            const ready = prepared || (await prepareLedgerSnapshot());
            if (account.value !== username || panelsOpen) return;
            if (!ready) {
                retry = true;
                message.value = '本机账本尚未保存，自动同步稍后重试';
                return;
            }
            const revision = ledgerWriteRevision.value;
            const result = prepared
                ? await syncAutomatically(username, false, true)
                : await syncAutomatically(username, false);
            if (account.value === username) setResult(result, revision);
        } catch (error) {
            retry = true;
            if (account.value === username) setFailure(error);
        } finally {
            running = undefined;
            if (retry && !timer) schedule(retryDelay);
        }
    });
    return running;
}

export function hasPendingAutoSync() {
    return started && !!account.value && pendingUpload;
}

/** 调用方已收齐写入并锁住账本，离开前最多多等三秒。 */
export async function finishAutoSync() {
    if (!hasPendingAutoSync()) return true;
    if (needsManualSync) return false;
    leaving = true;
    schedule(saveDelay);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    try {
        await Promise.race([
            (async () => {
                await running;
                if (!expired && hasPendingAutoSync()) await runBackground(true);
            })(),
            new Promise<void>((resolve) => {
                deadline = setTimeout(() => {
                    expired = true;
                    resolve();
                }, leaveWait);
            }),
        ]);
        return !hasPendingAutoSync();
    } finally {
        clearTimeout(deadline);
        leaving = false;
        if (hasPendingAutoSync()) schedule(saveDelay);
    }
}

/** 手动确认可能停留一段时间，管理窗口打开期间暂停后台传输。 */
export function pauseAutoSync() {
    panelsOpen += 1;
    schedule(saveDelay);
    return () => {
        panelsOpen -= 1;
        schedule(saveDelay);
    };
}

export async function waitForAutoSync() {
    await running;
}

export function startAutoSync() {
    if (started || !hasDesktop()) return;
    started = true;
    if (account.value && ledgerWriteRevision.value !== comparedRevision) pendingUpload = true;
    watch(
        ledgerWriteRevision,
        () => {
            if (account.value) pendingUpload = true;
            schedule(saveDelay);
        },
        { flush: 'sync' },
    );
    schedule(saveDelay);
}
