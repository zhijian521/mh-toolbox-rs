<script setup lang="ts">
import { nextTick, ref } from 'vue';
import AppIcon from '../AppIcon.vue';
import { GlassButton } from './index';

const props = defineProps<{ pages: number; label: string }>();
const page = defineModel<number>('page', { required: true });
const previous = ref<{ el: HTMLElement | null } | null>(null);
const next = ref<{ el: HTMLElement | null } | null>(null);

async function turn(direction: -1 | 1, event: MouseEvent) {
    const button = event.currentTarget;
    const wasFocused = document.activeElement === button;
    const target = page.value + direction;
    page.value = target;
    if (!wasFocused || target !== (direction === -1 ? 1 : props.pages)) return;

    // 到达首尾页时，当前按钮会禁用；把焦点留在分页内，让 Esc 仍能关弹窗。
    await nextTick();
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    const available = direction === -1 ? next.value : previous.value;
    available?.el?.focus({ preventScroll: true });
}
</script>

<template>
    <nav v-if="pages > 1" class="glass-compact-pager" :aria-label="label">
        <GlassButton
            ref="previous"
            class="lg-inline-action"
            size="small"
            shape="circle"
            aria-label="上一页"
            :disabled="page <= 1"
            @click="turn(-1, $event)"
        >
            <AppIcon name="chevron-left" />
        </GlassButton>
        <span aria-live="polite">{{ page }} / {{ pages }}</span>
        <GlassButton
            ref="next"
            class="lg-inline-action"
            size="small"
            shape="circle"
            aria-label="下一页"
            :disabled="page >= pages"
            @click="turn(1, $event)"
        >
            <AppIcon name="chevron-right" />
        </GlassButton>
    </nav>
</template>

<style scoped>
.glass-compact-pager {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 12px;
    font-size: var(--fs-sm);
    font-variant-numeric: tabular-nums;
}
.glass-compact-pager glass-button {
    --icon-size: 14px;
}
</style>
