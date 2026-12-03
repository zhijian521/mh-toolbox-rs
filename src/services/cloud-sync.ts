import { commands } from './bindings';
import { ledgerWriteRevision, prepareLedgerSnapshot, withLedgerReplacement } from './persist';

export type SyncConnection = { username: string };
type SyncAccess = { configured: boolean; connection: SyncConnection | null };
export type SyncCounts = {
    characters: number;
    accounts: number;
    income: number;
    warehouse: number;
    prices: number;
    goals: number;
    online: number;
};
export type SyncVersion = {
    number: number;
    digest: string;
    createdAt: number;
    counts: SyncCounts;
};
export type SyncState = {
    head: string;
    automaticPaused: boolean;
    relation: 'aligned' | 'local' | 'cloud' | 'conflict' | 'empty' | 'unlinked';
    local: { digest: string; counts: SyncCounts; active: boolean };
    remote: {
        admin: boolean;
        versions: SyncVersion[];
        invites: { id: string; expiresAt: number }[];
    };
};

type Preview = { local: string; head: string };
type Login = SyncConnection & {
    password: string;
    invite: string | null;
    replaceOldDevices: boolean;
};
type LoginResult = { status: 'connected'; connection: SyncConnection } | { status: 'deviceLimit' };
type SyncReceipt = { version: SyncVersion; warning: string | null };
type DownloadReceipt = SyncReceipt & {
    result: { backupPath: string; truncated: number; truncatedItems: number };
};

type IdleStatus = SyncState['relation'] | 'active' | 'paused' | 'sessionExpired' | 'blocked';
export type AutomaticSyncResult =
    | { status: IdleStatus; warning: string | null }
    | { status: 'uploaded'; receipt: SyncReceipt }
    | { status: 'downloaded'; receipt: DownloadReceipt };

export const syncAutomatically = (username: string, startup: boolean, quick = false) =>
    commands.cloudSync({
        action: 'automatic',
        username,
        startup,
        quick,
    }) as Promise<AutomaticSyncResult>;

export const syncConnection = () =>
    commands.cloudSync({ action: 'connection' }) as Promise<SyncAccess>;

export const syncLogin = (login: Login) =>
    commands.cloudSync({
        action: 'login',
        ...login,
        device: 'Windows 电脑',
    }) as Promise<LoginResult>;

async function prepareSyncSnapshot() {
    if (!(await prepareLedgerSnapshot())) throw new Error('仍有数据未保存，请先重试保存');
    return ledgerWriteRevision.value;
}

export async function syncState() {
    await prepareSyncSnapshot();
    return commands.cloudSync({ action: 'state' }) as Promise<SyncState>;
}

export async function syncUpload(preview: Preview) {
    const revision = await prepareSyncSnapshot();
    const receipt = (await commands.cloudSync({ action: 'upload', ...preview })) as SyncReceipt;
    return { ...receipt, revision };
}

export const syncDownload = (preview: Preview) =>
    withLedgerReplacement(
        () => commands.cloudSync({ action: 'download', ...preview }) as Promise<DownloadReceipt>,
        () => true,
    );

export const syncRestore = (head: string, version: number) =>
    commands.cloudSync({ action: 'restore', head, version }) as Promise<SyncVersion>;

export const syncCreateInvite = () =>
    commands.cloudSync({ action: 'createInvite' }) as Promise<{ code: string; id: string }>;

export const syncAccountAction = (action: 'logout' | 'forget') => commands.cloudSync({ action });

export const syncRevokeInvite = (id: string) => commands.cloudSync({ action: 'revokeInvite', id });
