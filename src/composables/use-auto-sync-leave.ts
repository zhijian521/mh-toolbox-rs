import { finishAutoSync, hasPendingAutoSync } from '../services/auto-sync';
import { withLedgerReplacement } from '../services/persist';
import { askConfirm } from './use-confirm';

export async function confirmAutoSyncBeforeLeaving(action: '退出' | '切换') {
    if (!hasPendingAutoSync()) return true;
    try {
        return await withLedgerReplacement(
            async () => {
                if (await finishAutoSync()) return true;
                return askConfirm({
                    title: `本机已保存，云端待同步，仍要${action}吗？`,
                    note: '可返回应用继续同步，也可以从「设置 → 数据 → 在线同步」查看状态。',
                    confirmText: `直接${action}`,
                    cancelText: '返回',
                });
            },
            () => false,
        );
    } catch {
        void askConfirm({
            title: '本机账本仍有改动未保存',
            note: '请回到应用重试保存。',
            confirmText: '返回',
            cancelText: '',
        });
        return false;
    }
}
