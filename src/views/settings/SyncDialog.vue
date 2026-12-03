<script setup lang="ts">
import { provide, ref } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import ModalShell from '../../components/ModalShell.vue';
import { glassLedger } from '../../components/glass-ledger';
import GlassDialog from '../../components/liquid-glass/GlassDialog.vue';
import { GlassButton, GlassCard } from '../../components/liquid-glass';
import SyncPanel from './SyncPanel.vue';

const props = defineProps<{ glass?: boolean }>();
const open = defineModel<boolean>('open', { required: true });
const busy = ref(false);

if (props.glass) {
    provide(glassLedger, { card: GlassCard, button: GlassButton, overlayClass: 'sync-dialog' });
}

function close() {
    if (!busy.value) open.value = false;
}
</script>

<template>
    <GlassDialog
        v-if="glass"
        v-model:open="open"
        lazy
        label="在线同步"
        detents="82% large"
        :no-dismiss="busy"
        class="sync-dialog"
    >
        <section class="sync-dialog-content">
            <header class="sync-dialog-heading">
                <h2>在线同步</h2>
                <GlassButton
                    size="small"
                    shape="circle"
                    title="关闭在线同步"
                    aria-label="关闭在线同步"
                    :disabled="busy"
                    @click="close"
                >
                    <AppIcon name="close" />
                </GlassButton>
            </header>
            <SyncPanel v-model:busy="busy" glass />
        </section>
    </GlassDialog>
    <ModalShell v-else-if="open" title="在线同步" :width="460" :no-dismiss="busy" @close="close">
        <SyncPanel v-model:busy="busy" />
    </ModalShell>
</template>

<style scoped>
.sync-dialog {
    --glass-dialog-width: 460px;
}
.sync-dialog-content {
    --glass-foreground: var(--liquid-ink);
    --glass-accent-text: var(--liquid-ink);
    display: grid;
    gap: 14px;
    min-width: 0;
}
.sync-dialog-content :deep(glass-button) {
    letter-spacing: normal;
}
.sync-dialog-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}
.sync-dialog-heading h2 {
    margin: 0;
    font-size: var(--fs-lg);
}
.sync-dialog-heading :deep(svg) {
    width: 15px;
    height: 15px;
}
@media (max-width: 639px) {
    .sync-dialog-content {
        padding: 10px 16px 16px;
    }
}
</style>
