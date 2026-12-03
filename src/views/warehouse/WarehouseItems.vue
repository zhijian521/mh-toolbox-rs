<script setup lang="ts">
/** 仓库与交易共用图标、选中态和只读属性浮层。 */
import { onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import PressTile from '../../components/PressTile.vue';
import NumTag from '../../components/NumTag.vue';
import GearTip from '../characters/GearTip.vue';
import IconTile from '../characters/IconTile.vue';
import PetImage from '../characters/PetImage.vue';
import PetTip from '../characters/PetTip.vue';
import { useGearIcon } from '../characters/use-gear-icon';
import { warehouseName, type ReadonlyWarehouseItem } from './warehouse';

const props = withDefaults(
    defineProps<{
        items: readonly ReadonlyWarehouseItem[];
        labelPrefix?: string;
        disabled?: boolean;
        selectable?: boolean;
        allowWornSelection?: boolean;
        selectedIds?: ReadonlySet<string>;
        inspectOnly?: boolean;
        status?: 'stock' | 'sold';
        soldIds?: ReadonlySet<string>;
        owners?: ReadonlyMap<string, string>;
    }>(),
    { labelPrefix: '查看并修改' },
);
const emit = defineEmits<{ itemclick: [item: ReadonlyWarehouseItem] }>();
const { icon } = useGearIcon();
const stateLabels = { sold: '已售出', worn: '已穿戴', stock: '未穿戴' };
function itemState(item: ReadonlyWarehouseItem): keyof typeof stateLabels {
    if (props.status === 'sold' || props.soldIds?.has(item.id)) return 'sold';
    return props.owners?.has(item.id) ? 'worn' : 'stock';
}
function itemLabel(item: ReadonlyWarehouseItem) {
    const state = itemState(item);
    const prefix =
        state === 'sold'
            ? '查看已售出'
            : state === 'worn' && !props.allowWornSelection
              ? '查看已穿戴'
              : props.labelPrefix;
    return `${prefix} ${warehouseName(item)}`;
}
const tipId = useId();
const hovered = ref<ReadonlyWarehouseItem | null>(null);
const anchor = ref<DOMRect | null>(null);
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function keepTip() {
    clearTimeout(hideTimer);
}
function hideTip() {
    keepTip();
    hovered.value = null;
    anchor.value = null;
}
function scheduleHide() {
    keepTip();
    // 图标与浮层之间留出鼠标通过的时间，长详情可在浮层内滚动。
    hideTimer = setTimeout(hideTip, 160);
}
function showTip(item: ReadonlyWarehouseItem, event: Event) {
    if (props.disabled) return;
    keepTip();
    anchor.value = (event.currentTarget as HTMLElement).getBoundingClientRect();
    hovered.value = item;
}
function dismissTip(event: KeyboardEvent) {
    if (!hovered.value) return;
    event.stopPropagation();
    hideTip();
}
function activate(item: ReadonlyWarehouseItem, event: MouseEvent) {
    if (props.disabled) return;
    const state = itemState(item);
    if (props.inspectOnly || state === 'sold' || (state === 'worn' && !props.allowWornSelection))
        showTip(item, event);
    else {
        hideTip();
        emit('itemclick', item);
    }
}
function scroll(event: Event) {
    if (event.target instanceof Element && event.target.closest('.detail-tip')) return;
    hideTip();
}
watch([() => props.items, () => props.disabled], hideTip);
onMounted(() => {
    window.addEventListener('resize', hideTip);
    window.addEventListener('scroll', scroll, true);
});
onBeforeUnmount(() => {
    hideTip();
    window.removeEventListener('resize', hideTip);
    window.removeEventListener('scroll', scroll, true);
});
defineExpose({ hideTip });
</script>

<template>
    <div class="warehouse-grid character-theme">
        <button
            v-for="item in items"
            :key="item.id"
            :data-asset-id="item.id"
            type="button"
            class="character-choice warehouse-item"
            :class="{
                'warehouse-item-selected': selectable && selectedIds?.has(item.id),
                'warehouse-item-worn': itemState(item) === 'worn',
                'warehouse-item-sold': itemState(item) === 'sold',
            }"
            :aria-label="itemLabel(item)"
            :title="warehouseName(item)"
            :aria-pressed="selectable ? selectedIds?.has(item.id) === true : undefined"
            :aria-describedby="hovered?.id === item.id ? `${tipId}-${item.kind}` : undefined"
            :disabled="disabled"
            @mouseenter="showTip(item, $event)"
            @mouseleave="scheduleHide"
            @focus="showTip(item, $event)"
            @blur="hideTip"
            @keydown.esc="dismissTip"
            @click="activate(item, $event)"
        >
            <template v-if="item.kind === 'gear'">
                <IconTile
                    v-if="icon(item.gear)"
                    class="warehouse-gear-icon"
                    :src="icon(item.gear)"
                    aria-hidden="true"
                />
                <PressTile v-else still class="warehouse-gear-icon" aria-hidden="true">
                    <span class="warehouse-icon-fallback">{{ item.gear.slot.slice(0, 1) }}</span>
                </PressTile>
            </template>
            <PressTile v-else still class="warehouse-pet-icon" aria-hidden="true">
                <PetImage :name="item.pet.portrait || ''" kind="portrait" title="" />
            </PressTile>
            <NumTag
                v-if="status"
                class="warehouse-item-state"
                :data-state="itemState(item)"
                :title="owners?.get(item.id)"
                >{{ stateLabels[itemState(item)] }}</NumTag
            >
            <span
                v-if="selectable && selectedIds?.has(item.id)"
                class="warehouse-item-check"
                aria-hidden="true"
                ><AppIcon name="check"
            /></span>
        </button>
        <GearTip
            :tooltip-id="`${tipId}-gear`"
            :anchor="anchor"
            :detail="hovered?.kind === 'gear' ? hovered.gear.detail : null"
            :slot-name="hovered?.kind === 'gear' ? hovered.gear.slot : undefined"
            :layer="90"
            :interactive="!selectable"
            @mouseenter="keepTip"
            @mouseleave="scheduleHide"
        >
            <template v-if="hovered?.kind === 'gear'">
                <div v-if="owners?.get(hovered.id)" class="meta warehouse-tip-owner">
                    已穿戴 · {{ owners?.get(hovered.id) }}
                </div>
                <div v-if="hovered.soul?.length" class="warehouse-soul">
                    <span class="meta">命魂之玉</span>
                    <div v-for="(row, i) in hovered.soul" :key="i" class="meta">
                        {{ row.label }} {{ row.value }}
                    </div>
                </div>
                <div v-if="hovered.server" class="meta warehouse-tip-server">
                    {{ hovered.server }}
                </div>
            </template>
        </GearTip>
        <PetTip
            :tooltip-id="`${tipId}-pet`"
            :anchor="anchor"
            :pet="hovered?.kind === 'pet' ? hovered.pet : null"
            :layer="90"
            :interactive="!selectable"
            @mouseenter="keepTip"
            @mouseleave="scheduleHide"
        >
            <div v-if="hovered && owners?.get(hovered.id)" class="meta warehouse-tip-owner">
                已携带 · {{ owners?.get(hovered.id) }}
            </div>
            <div v-if="hovered?.server" class="meta warehouse-tip-server">{{ hovered.server }}</div>
        </PetTip>
    </div>
</template>

<style scoped>
.warehouse-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, var(--warehouse-cell-size, 60px));
    gap: 4px;
    align-content: start;
}
.warehouse-item {
    position: relative;
    justify-content: center;
    min-height: var(--warehouse-cell-size, 60px);
    gap: 0;
    padding: 3px;
    transition:
        border-color var(--t-mid) var(--ease-soft),
        background var(--t-mid) var(--ease-soft),
        box-shadow var(--t-mid) var(--ease-soft);
}
.warehouse-item:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--accent) 40%, var(--rule-2));
    background: color-mix(in srgb, var(--accent) 6%, var(--paper));
    box-shadow: 0 2px 5px var(--shadow);
}
.warehouse-item-selected {
    outline: 1px solid var(--accent);
    outline-offset: -2px;
    background: color-mix(in srgb, var(--accent) 8%, var(--paper));
}
.warehouse-item-selected:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 12%, var(--paper));
}
.warehouse-item-state {
    --tag-h: calc(15px * var(--fs-scale));

    min-width: 44px;
    margin-top: 3px;
    color: var(--muted);
    font-size: var(--fs-mini);
    line-height: 1.2;
    white-space: nowrap;
}
.warehouse-item .warehouse-item-state {
    font-weight: 400;
}
.warehouse-item-state[data-state='worn'],
.warehouse-tip-owner {
    color: var(--moss);
}
.warehouse-item-state[data-state='sold'] {
    color: var(--ochre);
}
.warehouse-item-check {
    position: absolute;
    right: 2px;
    bottom: 2px;
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border-radius: var(--r-pill);
    background: var(--accent);
    color: var(--on-seal);
    --icon-size: 12px;
}
.warehouse-gear-icon,
.warehouse-pet-icon {
    --tile-w: var(--warehouse-tile-size, 52px);
    --tile-h: var(--warehouse-tile-size, 52px);
    --tile-r: var(--r-3);
}
.warehouse-gear-icon {
    --shot: var(--warehouse-gear-size, 44px);
    --tile-drop: 0.6;
    --tile-face: light-dark(var(--paper), color-mix(in srgb, var(--paper-2) 84%, var(--ink)));
}
.warehouse-icon-fallback {
    color: color-mix(in srgb, var(--ink-2) 78%, transparent);
    font-size: calc(20px * var(--fs-scale));
    line-height: 1;
}
.warehouse-pet-icon {
    --tile-drop: 0.75;
    --tile-face: color-mix(in srgb, var(--well) 55%, var(--paper-2));
}
.warehouse-pet-icon :deep(.pet-image.portrait) {
    --pet-icon-size: var(--warehouse-pet-size, 46px);
    background: transparent;
}
.warehouse-soul,
.warehouse-tip-server {
    margin-top: 8px;
    padding-top: 6px;
    border-top: var(--w-hair) dotted var(--rule-2);
    overflow-wrap: anywhere;
}
</style>
