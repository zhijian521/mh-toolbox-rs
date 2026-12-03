<script setup lang="ts">
import { nextTick, ref, watch, watchPostEffect } from 'vue';
import { GlassSheet } from './index';

const props = defineProps<{
    open: boolean;
    bottom?: boolean;
    centered?: boolean;
    noDismiss?: boolean;
    /** 遮罩、Esc 和下拉都交给调用方处理，可以退回上一级或确认草稿。 */
    guardDismiss?: boolean;
    fallbackFocus?: () => HTMLElement | null | undefined;
    lazy?: boolean;
    detents?: string;
    label: string;
}>();
const emit = defineEmits<{ 'update:open': [value: boolean] }>();
const panel = ref<HTMLDialogElement | null>(null);
const desktop = ref(false);
const sheet = ref<{ el: HTMLElement | null } | null>(null);
const leavingContent = ref(false);
const backdropPress = ref(false);
let returnFocus: HTMLElement | undefined;
let restoringSheet = false;

// 每次打开时选取呈现方式，调整窗口大小不会卸载正在编辑的表单。
watch(
    () => props.open,
    (open, wasOpen) => {
        if (open) {
            desktop.value = window.matchMedia('(min-width: 640px)').matches;
            const active = document.activeElement;
            returnFocus =
                active instanceof HTMLElement && active !== document.body ? active : undefined;
        } else if (wasOpen && props.fallbackFocus) {
            void nextTick(() => {
                if (props.open || document.activeElement !== document.body) return;
                if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
                if (document.activeElement === document.body) {
                    props.fallbackFocus?.()?.focus({ preventScroll: true });
                }
            });
        }
    },
    { immediate: true },
);
watchPostEffect((onCleanup) => {
    const dialog = panel.value;
    if (dialog && props.open && !dialog.open) dialog.showModal();
    if (dialog && !props.open && dialog.open) dialog.close();
    if (!props.lazy) return;
    if (props.open) {
        leavingContent.value = true;
        return;
    }
    if (!leavingContent.value) return;

    // 原生 dialog 等实际过渡；sheet 在弹簧归位后才撤下 data-visible。
    if (dialog) {
        let canceled = false;
        onCleanup(() => {
            canceled = true;
        });
        void Promise.allSettled(dialog.getAnimations().map((motion) => motion.finished)).then(
            () => {
                if (!canceled && !props.open) leavingContent.value = false;
            },
        );
        return;
    }
    const host = sheet.value?.el;
    if (!host?.hasAttribute('data-visible')) {
        leavingContent.value = false;
        return;
    }
    const observer = new MutationObserver(() => {
        if (!props.open && !host.hasAttribute('data-visible')) leavingContent.value = false;
    });
    observer.observe(host, { attributes: true, attributeFilter: ['data-visible'] });
    onCleanup(() => observer.disconnect());
});

function dismiss() {
    if (!props.noDismiss) emit('update:open', false);
}

async function onSheetOpenChange(open: boolean) {
    if (!props.open || restoringSheet) return;
    const host = sheet.value?.el;
    // 内层浮层也会冒泡 toggle，只有 sheet 自身改变时才响应。
    if (!host || host.hasAttribute('open') !== open) return;
    if (open) {
        emit('update:open', true);
        return;
    }
    if (props.guardDismiss) {
        // 下拉已触发组件关闭。在交给调用方前恢复打开态，以便后续切页或弹出确认框时正确聚焦。
        restoringSheet = true;
        host.setAttribute('open', '');
        restoringSheet = false;
    }
    dismiss();
    await nextTick();
    if (props.open && host.isConnected && host === sheet.value?.el && !host.hasAttribute('open')) {
        host.setAttribute('open', '');
    }
}

function onSheetScrim(event: MouseEvent) {
    if (!props.guardDismiss) return;
    const scrim = sheet.value?.el?.shadowRoot?.querySelector('[part~="scrim"]');
    if (!scrim || !event.composedPath().includes(scrim)) return;
    event.stopPropagation();
    dismiss();
}

function onSheetKeydown(event: KeyboardEvent) {
    if (!props.guardDismiss || event.key !== 'Escape') return;
    // 保留内部菜单和输入法已处理的 Escape，同时挡住组件自己的关闭监听。
    event.stopImmediatePropagation();
    if (event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    dismiss();
}
</script>

<template>
    <dialog
        v-if="centered || (desktop && !bottom)"
        ref="panel"
        class="glass-dialog"
        :aria-label="label"
        @cancel.prevent="dismiss"
        @pointerdown="backdropPress = $event.target === panel"
        @click.self="backdropPress && dismiss()"
    >
        <div class="glass-dialog-body"><slot v-if="!lazy || open || leavingContent" /></div>
    </dialog>
    <GlassSheet
        v-else
        ref="sheet"
        :open="open"
        :detents="detents"
        :no-dismiss="noDismiss"
        :aria-label="label"
        modal
        @click.capture="onSheetScrim"
        @keydown="onSheetKeydown"
        @update:open="onSheetOpenChange"
    >
        <slot v-if="!lazy || open || leavingContent" />
    </GlassSheet>
</template>

<style scoped>
.glass-dialog {
    width: min(var(--glass-dialog-width, 460px), calc(100% - 32px));
    max-height: calc(100dvh - 48px);
    margin: auto;
    padding: 0;
    overflow: auto;
    overscroll-behavior: contain;
    border: 1px solid light-dark(#ffffffbb, #d6d6d649);
    border-radius: 20px;
    color: var(--liquid-ink);
    background: var(--lg-dialog-fill);
    box-shadow: var(--lg-dialog-shadow);
    backdrop-filter: blur(var(--lg-dialog-blur));
    font: inherit;
}
.glass-dialog::backdrop {
    background: rgb(20 20 20 / 0.22);
    backdrop-filter: blur(3px);
}
.glass-dialog-body {
    padding: 18px 20px;
}
@media (prefers-reduced-motion: no-preference) {
    /* display 和 overlay 延后切换，原生 close() 归还焦点时玻璃仍能完成淡出。 */
    .glass-dialog,
    .glass-dialog::backdrop {
        opacity: 0;
        transition:
            opacity 160ms ease-in,
            transform 160ms ease-in,
            display 160ms allow-discrete,
            overlay 160ms allow-discrete;
    }
    .glass-dialog {
        transform: scale(0.975);
    }
    .glass-dialog[open],
    .glass-dialog[open]::backdrop {
        opacity: 1;
        transition-duration: 220ms;
        transition-timing-function: cubic-bezier(0.2, 0.8, 0.25, 1);
    }
    .glass-dialog[open] {
        transform: none;
    }
    @starting-style {
        .glass-dialog[open],
        .glass-dialog[open]::backdrop {
            opacity: 0;
        }
        .glass-dialog[open] {
            transform: scale(0.965);
        }
    }
    .glass-dialog:not([open]),
    .glass-dialog:not([open])::backdrop {
        pointer-events: none;
    }
}
@media (prefers-reduced-transparency: reduce) {
    .glass-dialog {
        background: var(--lg-popup-solid);
        backdrop-filter: none;
    }
}
</style>
