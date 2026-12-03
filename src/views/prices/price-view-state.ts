import { reactive, toRefs } from 'vue';

/** 只记本次打开应用的浏览位置，不混入账本或导出文件。 */
const state = reactive({
    keyword: '',
    category: '',
    sub: '',
    scroll: { top: 0, restoreCount: 0 },
});

export function usePriceViewState() {
    return toRefs(state);
}
