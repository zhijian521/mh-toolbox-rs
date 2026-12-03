<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import AppNotice from '../../components/AppNotice.vue';
import FormActions from '../../components/FormActions.vue';
import PaperCard from '../../components/PaperCard.vue';
import { GlassCard } from '../../components/liquid-glass';
import GlassSmallSwitch from '../../components/liquid-glass/GlassSmallSwitch.vue';
import CostSwitch from '../../components/CostSwitch.vue';
import PressButton from '../../components/PressButton.vue';
import SettingsRow from './SettingsRow.vue';
import SyncInput from './SyncInput.vue';
import { askConfirm } from '../../composables/use-confirm';
import { useDraftGuard } from '../../composables/use-draft-guard';
import {
    autoSyncEnabled,
    autoSyncMessage,
    clearAutoSync,
    localReplacementNotice,
    markManualSyncComplete,
    pauseAutoSync,
    resumeAutoSyncAfterLogin,
    setAutoSync,
    waitForAutoSync,
} from '../../services/auto-sync';
import {
    syncAccountAction,
    syncConnection,
    syncCreateInvite,
    syncDownload,
    syncLogin,
    syncRestore,
    syncRevokeInvite,
    syncState,
    syncUpload,
    type SyncConnection,
    type SyncCounts,
    type SyncState,
    type SyncVersion,
} from '../../services/cloud-sync';
import { reloadWithDataNotice, truncationNote } from './data-notice';

const props = defineProps<{ glass?: boolean }>();
const busy = defineModel<boolean>('busy', { required: true });
const form = ref<HTMLFormElement | null>(null);
const configured = ref(false);
const summaryCard = computed(() => (props.glass ? GlassCard : PaperCard));
const connection = ref<SyncConnection | null>(null);
const state = ref<SyncState | null>(null);
const loadingConnection = ref(true);
const needsReset = ref(false);
const message = ref('');
const error = ref('');
const registering = ref(false);
const recoveryUsername = ref('');
const username = ref('');
const canReplaceOldDevices = computed(
    () =>
        !registering.value &&
        !!recoveryUsername.value &&
        recoveryUsername.value === username.value.trim(),
);
const loginLabel = computed(() => {
    if (registering.value) return '注册并登录';
    return canReplaceOldDevices.value ? '替换旧登录并登录' : '登录';
});
const password = ref('');
const invite = ref('');
const issuedCode = ref('');
const issuedId = ref('');
const automatic = computed(() => !!connection.value && autoSyncEnabled(connection.value.username));
const headVersion = computed(() => state.value?.remote.versions[0]);
const relationText: Record<SyncState['relation'], string> = {
    aligned: '本机和云端账本已同步',
    local: '本机有新改动',
    cloud: '云端有新版本',
    conflict: '本机和云端都有改动，请选择保留的一份账本',
    empty: '云端还没有账本，可以从这台电脑上传',
    unlinked: '首次在本机对比，请确认要保留哪份账本',
};

useDraftGuard(
    () => false,
    () => busy.value,
    () => {},
);
onScopeDispose(pauseAutoSync());

function describe(counts: SyncCounts) {
    return `${counts.characters} 个角色 · ${counts.warehouse} 件库存 · ${counts.goals} 个目标 · ${counts.prices} 项物价 · ${counts.accounts} 笔账目 · ${counts.income} 条收益 · ${counts.online} 条上线记录`;
}

function time(value: number) {
    return new Date(value).toLocaleString('zh-CN');
}

async function run(action: () => Promise<void>) {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    message.value = '';
    try {
        await action();
    } catch (failure) {
        error.value = failure instanceof Error ? failure.message : String(failure);
    } finally {
        busy.value = false;
    }
}

async function readState() {
    try {
        const next = await syncState();
        state.value = next;
        if (issuedId.value && !next.remote.invites.some((item) => item.id === issuedId.value)) {
            issuedCode.value = '';
            issuedId.value = '';
        }
    } catch (failure) {
        state.value = null;
        throw failure;
    }
}

async function readConnection() {
    loadingConnection.value = true;
    try {
        const access = await syncConnection();
        configured.value = access.configured;
        connection.value = access.connection;
        needsReset.value = false;
    } catch (failure) {
        needsReset.value = true;
        throw failure;
    } finally {
        loadingConnection.value = false;
    }
}

onMounted(() =>
    run(async () => {
        await waitForAutoSync();
        await readConnection();
        if (connection.value) await readState();
    }),
);

function changeMode() {
    registering.value = !registering.value;
    recoveryUsername.value = '';
    password.value = '';
    invite.value = '';
    error.value = '';
}

function login() {
    return run(async () => {
        const details = {
            username: username.value.trim(),
            password: password.value,
            invite: registering.value ? invite.value.trim() : null,
            replaceOldDevices: canReplaceOldDevices.value,
        };
        if (registering.value && !details.invite) {
            error.value = '请填写注册所需的邀请码';
            return;
        }
        if (
            details.replaceOldDevices &&
            !(await askConfirm({
                title: '替换旧电脑的同步登录？',
                note: '将释放登录最早的旧设备名额。受影响的旧电脑需重新登录，云端账本和各电脑的本机账本都会保留。',
                confirmText: '替换并登录',
            }))
        )
            return;
        password.value = '';
        const outcome = await syncLogin(details);
        if (outcome.status === 'deviceLimit') {
            recoveryUsername.value = details.username;
            return;
        }
        recoveryUsername.value = '';
        connection.value = outcome.connection;
        resumeAutoSyncAfterLogin(outcome.connection.username);
        invite.value = '';
        await readState();
    });
}

function submitLogin() {
    form.value?.requestSubmit();
}

function toggleAutomatic(enabled: boolean) {
    return run(async () => {
        if (!connection.value) return;
        setAutoSync(enabled ? connection.value.username : null);
        if (enabled && !state.value?.automaticPaused)
            message.value = '自动同步已开启，关闭弹窗后开始。';
    });
}

function disconnect(action: 'logout' | 'forget') {
    return run(async () => {
        if (
            action === 'forget' &&
            !(await askConfirm({
                title: '清除这台电脑的同步登录？',
                note: '此操作仅清除本机登录，云端登录会在到期后失效。',
                confirmText: '清除本机登录',
            }))
        )
            return;
        await syncAccountAction(action);
        if (automatic.value || action === 'forget') clearAutoSync();
        if (connection.value) {
            username.value = connection.value.username;
        }
        connection.value = null;
        state.value = null;
        issuedCode.value = '';
        issuedId.value = '';
        registering.value = false;
        await readConnection();
    });
}

function transfer(direction: 'upload' | 'download') {
    const review = state.value;
    if (!review || review.local.active || (direction === 'download' && !headVersion.value)) return;
    const cloud = headVersion.value;
    const upload = direction === 'upload';
    const note = [
        `本机有 ${describe(review.local.counts)}。`,
        cloud ? `云端版本 ${cloud.number} 有 ${describe(cloud.counts)}。` : '云端尚无账本。',
        upload
            ? '上传后，本机账本会成为云端最新版本。'
            : '拉取后，云端账本会整份替换本机账本。替换前会自动备份本机账本。',
    ].join(' ');
    return run(async () => {
        if (
            !(await askConfirm({
                title: upload ? '上传本机账本到云端？' : '用云端账本替换本机账本？',
                note,
                danger: !upload || !!cloud,
                confirmText: upload ? '上传' : '拉取并替换',
            }))
        )
            return;
        const preview = { local: review.local.digest, head: review.head };
        try {
            if (upload) {
                const receipt = await syncUpload(preview);
                markManualSyncComplete(receipt.warning, receipt.revision);
                message.value = `已上传，云端版本 ${receipt.version.number}。${receipt.warning ?? ''}`;
            } else {
                const { result, version, warning } = await syncDownload(preview);
                reloadWithDataNotice(
                    `已拉取云端版本 ${version.number}。替换前已备份到 ${result.backupPath}`,
                    [
                        warning,
                        truncationNote({ points: result.truncated, items: result.truncatedItems }),
                    ]
                        .filter(Boolean)
                        .join(' '),
                );
                return;
            }
        } catch (failure) {
            state.value = null;
            throw failure;
        }
        await readState();
    });
}

function restore(version: SyncVersion) {
    const review = state.value;
    if (!review) return;
    return run(async () => {
        if (
            !(await askConfirm({
                title: `将版本 ${version.number} 恢复到云端？`,
                note: '云端会生成一个新的最新版本。需要将它用在这台电脑上时，再点「拉取到账本」。',
                confirmText: '恢复到云端',
                danger: true,
            }))
        )
            return;
        try {
            const result = await syncRestore(review.head, version.number);
            message.value = `已恢复到云端，生成版本 ${result.number}。`;
        } catch (failure) {
            state.value = null;
            throw failure;
        }
        await readState();
    });
}

function createInvite() {
    return run(async () => {
        const issued = await syncCreateInvite();
        issuedCode.value = issued.code;
        issuedId.value = issued.id;
        await readState();
    });
}

function revokeInvite(id: string) {
    return run(async () => {
        if (
            !(await askConfirm({
                title: '撤销这个邀请码？',
                note: '尚未注册的用户将无法再用此邀请码。',
                confirmText: '撤销邀请码',
                danger: true,
            }))
        )
            return;
        await syncRevokeInvite(id);
        if (id === issuedId.value) {
            issuedCode.value = '';
            issuedId.value = '';
        }
        await readState();
    });
}
</script>

<template>
    <div class="sync-panel" :aria-busy="busy">
        <AppNotice v-if="error" tone="error" role="alert">{{ error }}</AppNotice>
        <AppNotice v-if="message" tone="success" role="status">{{ message }}</AppNotice>
        <AppNotice v-if="loadingConnection" role="status">正在读取同步登录…</AppNotice>
        <AppNotice v-else-if="needsReset" tone="warning">
            <template #action>
                <PressButton
                    text="清除本机登录"
                    label="清除本机登录"
                    :disabled="busy"
                    @click="disconnect('forget')"
                />
            </template>
            请清除本机登录后重试。
        </AppNotice>
        <AppNotice v-else-if="!configured" tone="warning">
            当前安装包尚未配置在线同步服务。
        </AppNotice>
        <form v-else-if="!connection" ref="form" class="sync-form" @submit.prevent="login">
            <button type="submit" hidden :disabled="busy">{{ loginLabel }}</button>
            <AppNotice v-if="canReplaceOldDevices" tone="warning" role="status">
                设备名额已满。可在旧电脑退出登录，或重新输入密码替换旧登录。
            </AppNotice>
            <label class="sync-field">
                <span class="field-label">用户名</span>
                <SyncInput
                    v-model="username"
                    :glass="glass"
                    autocomplete="username"
                    :maxlength="32"
                    required
                    :disabled="busy"
                />
            </label>
            <label class="sync-field">
                <span class="field-label">密码</span>
                <SyncInput
                    v-model="password"
                    :glass="glass"
                    type="password"
                    :autocomplete="registering ? 'new-password' : 'current-password'"
                    :minlength="12"
                    :maxlength="256"
                    required
                    :disabled="busy"
                />
            </label>
            <label v-if="registering" class="sync-field">
                <span class="field-label">邀请码</span>
                <SyncInput
                    v-model="invite"
                    :glass="glass"
                    autocomplete="off"
                    :maxlength="32"
                    required
                    :disabled="busy"
                />
            </label>
            <div class="sync-actions sync-form-actions">
                <FormActions
                    :cancel-text="registering ? '返回登录' : '邀请码注册'"
                    :cancel-label="registering ? '返回登录' : '邀请码注册'"
                    :submit-text="loginLabel"
                    :submit-label="loginLabel"
                    submit-icon=""
                    :submit-disabled="busy"
                    :cancel-disabled="busy"
                    @cancel="changeMode"
                    @submit="submitLogin"
                />
            </div>
        </form>
        <template v-else>
            <div class="sync-account">
                <span class="sync-info">
                    <span>{{ connection.username }}</span>
                    <small v-if="state?.remote.admin" class="field-label">管理员</small>
                </span>
                <div class="sync-actions">
                    <PressButton
                        text="刷新"
                        label="刷新同步状态"
                        :disabled="busy"
                        @click="run(readState)"
                    />
                    <PressButton
                        text="退出登录"
                        label="退出登录"
                        :disabled="busy"
                        @click="disconnect('logout')"
                    />
                    <PressButton
                        v-if="error"
                        text="清除本机登录"
                        label="清除本机登录"
                        :disabled="busy"
                        @click="disconnect('forget')"
                    />
                </div>
            </div>
            <AppNotice v-if="busy && !state" role="status">正在读取云端账本…</AppNotice>
            <SettingsRow
                class="sync-automatic"
                label="自动同步"
                :layout="glass ? 'glass' : undefined"
            >
                <GlassSmallSwitch
                    v-if="glass"
                    aria-label="自动同步"
                    :checked="automatic"
                    :disabled="busy"
                    @update:checked="toggleAutomatic"
                />
                <CostSwitch
                    v-else
                    label="自动同步"
                    off-label="关闭"
                    on-label="开启"
                    :model-value="automatic"
                    :disabled="busy"
                    @update:model-value="toggleAutomatic"
                />
                <template #detail>
                    <p class="sync-automatic-detail">
                        本机保存后自动上传，启动时自动拉取云端更新。
                    </p>
                    <p
                        v-if="automatic && autoSyncMessage && !state?.automaticPaused"
                        class="sync-automatic-detail"
                        role="status"
                    >
                        {{ autoSyncMessage }}
                    </p>
                </template>
            </SettingsRow>
            <label v-if="issuedCode" class="sync-field">
                <span class="field-label">一次性邀请码 {{ issuedId.slice(0, 8) }}</span>
                <SyncInput v-model="issuedCode" :glass="glass" readonly autocomplete="off" />
            </label>
            <template v-if="state">
                <AppNotice v-if="automatic && state.automaticPaused" tone="warning" role="status">
                    {{ localReplacementNotice }}
                </AppNotice>
                <AppNotice :tone="state.relation === 'conflict' ? 'warning' : 'info'" role="status">
                    {{ relationText[state.relation] }}
                </AppNotice>
                <div class="sync-comparison">
                    <component :is="summaryCard" class="sync-summary">
                        <span>本机账本</span>
                        <small class="field-label">{{ describe(state.local.counts) }}</small>
                    </component>
                    <component :is="summaryCard" class="sync-summary">
                        <span>{{
                            headVersion ? `云端版本 ${headVersion.number}` : '云端账本'
                        }}</span>
                        <small class="field-label">{{
                            headVersion ? describe(headVersion.counts) : '尚未上传'
                        }}</small>
                    </component>
                </div>
                <AppNotice v-if="state.local.active" tone="warning">
                    请先到收益页结束本机上线计时，再上传或拉取。
                </AppNotice>
                <div class="sync-actions sync-form-actions">
                    <PressButton
                        icon="upload"
                        text="上传本机账本"
                        label="上传本机账本"
                        :disabled="busy || state.local.active"
                        @click="transfer('upload')"
                    />
                    <PressButton
                        icon="download"
                        text="拉取到账本"
                        label="拉取到账本"
                        :disabled="busy || state.local.active || !headVersion"
                        @click="transfer('download')"
                    />
                </div>
                <details v-if="state.remote.versions.length" class="sync-details">
                    <summary>云端版本</summary>
                    <SettingsRow
                        v-for="version in state.remote.versions"
                        :key="version.number"
                        :label="`版本 ${version.number}`"
                        :layout="glass ? 'glass' : undefined"
                    >
                        <small v-if="version.number === headVersion?.number" class="field-label"
                            >最新</small
                        >
                        <PressButton
                            v-else
                            text="恢复到云端"
                            :label="`将版本 ${version.number} 恢复到云端`"
                            :disabled="busy"
                            @click="restore(version)"
                        />
                        <template #detail>
                            <small class="field-label"
                                >{{ time(version.createdAt) }} ·
                                {{ describe(version.counts) }}</small
                            >
                        </template>
                    </SettingsRow>
                </details>
                <details v-if="state.remote.admin" class="sync-details">
                    <summary>邀请码</summary>
                    <div class="sync-actions sync-form-actions">
                        <PressButton
                            text="生成一次性邀请码"
                            label="生成一次性邀请码"
                            :disabled="busy"
                            @click="createInvite"
                        />
                    </div>
                    <SettingsRow
                        v-for="item in state.remote.invites"
                        :key="item.id"
                        :label="`编号 ${item.id.slice(0, 8)}`"
                        :layout="glass ? 'glass' : undefined"
                    >
                        <PressButton
                            text="撤销"
                            :label="`撤销邀请码 ${item.id.slice(0, 8)}`"
                            :disabled="busy"
                            @click="revokeInvite(item.id)"
                        />
                        <template #detail
                            ><small class="field-label"
                                >有效至 {{ time(item.expiresAt) }}</small
                            ></template
                        >
                    </SettingsRow>
                </details>
            </template>
        </template>
    </div>
</template>

<style scoped>
.sync-panel,
.sync-form {
    display: grid;
    gap: 14px;
    min-width: 0;
}
.sync-automatic:not(.settings-row--glass) {
    grid-template-columns: max-content minmax(0, 1fr);
}
.sync-automatic-detail {
    margin: 6px 0 0;
    color: var(--muted);
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
}
.sync-form {
    max-width: 340px;
    margin-inline: auto;
    width: 100%;
}
.sync-field,
.sync-info,
.sync-summary {
    display: grid;
    align-content: start;
    gap: 5px;
    min-width: 0;
    overflow-wrap: anywhere;
}
.sync-actions,
.sync-account {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.sync-account {
    justify-content: space-between;
}
.sync-form-actions {
    justify-content: flex-end;
}
.sync-comparison {
    display: grid;
    gap: 8px;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
}
.sync-summary {
    padding: 10px 12px;
}
.sync-details {
    border-top: var(--w-hair) solid var(--rule);
    padding-top: 10px;
}
.sync-details :deep(.settings-row:not(.settings-row--glass)) {
    grid-template-columns: minmax(0, 30%) minmax(0, 1fr);
}
.sync-details :deep(.settings-row > span) {
    white-space: normal;
    overflow-wrap: anywhere;
}
.sync-details summary {
    width: fit-content;
    cursor: pointer;
}
.sync-details[open] > :not(summary) {
    margin-top: 8px;
}
</style>
