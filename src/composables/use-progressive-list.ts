import { computed, ref, watch, watchEffect, type Ref } from 'vue';

/** 先挂载首批卡片，其余分帧补齐。快捷直达时可以一次挂载完整列表。 */
export function useProgressiveList<T>(
    items: Readonly<Ref<readonly T[]>>,
    batchSize: number,
    showAll: () => boolean,
    options?: { initialCount?: number; resetKey: () => string },
) {
    const limit = ref(Math.max(batchSize, options?.initialCount ?? 0));
    if (options) {
        watch(options.resetKey, () => {
            limit.value = batchSize;
        });
    }
    watchEffect(
        (onCleanup) => {
            if (showAll()) {
                limit.value = Number.POSITIVE_INFINITY;
                return;
            }
            if (items.value.length <= limit.value) return;
            let task: number | undefined;
            const frame = requestAnimationFrame(() => {
                task = window.setTimeout(() => {
                    limit.value += batchSize;
                }, 0);
            });
            onCleanup(() => {
                cancelAnimationFrame(frame);
                window.clearTimeout(task);
            });
        },
        { flush: 'post' },
    );
    return computed(() =>
        showAll() || items.value.length <= limit.value
            ? items.value
            : items.value.slice(0, limit.value),
    );
}
