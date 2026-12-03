import { createApp, nextTick } from 'vue';
import { createRouter, createWebHashHistory } from 'vue-router';
import type { RouteComponent } from 'vue-router';
import LiquidApp from './LiquidApp.vue';
import { afterPaint } from './after-paint';
import { startLiquidTiming } from './liquid-timing';
import { DEFAULT_PATH, NAV_ITEMS } from './navigation';
import { TOOLS, type ToolPage } from './tools';
import { askConfirm } from './composables/use-confirm';
import { confirmAutoSyncBeforeLeaving } from './composables/use-auto-sync-leave';
import { prepareLedgerStartup } from './services/ledger-startup';
import { startAutoSync } from './services/auto-sync';
import { needsGameOnlineWatch } from './services/game-online';
import { confirmDiscardDrafts } from './composables/use-draft-guard';
import { guardWindowClose, notifyAppReady } from './services/desktop';
import { loadGameData } from './services/game-data';
import { flushPendingWrites } from './services/persist';
import './styles/rounded-font.css';
import './styles/token-typography.css';
import './styles/blocks.css';
import './styles/character-fields.css';
import './styles/reduced-motion.css';
import './components/liquid-glass/style.css';
import './components/liquid-glass/ledger.css';

const items = NAV_ITEMS.map(({ key, path, label, icon }) => ({ key, path, label, icon }));

const blankPage = { render: () => null };
const views = new Map<string, () => Promise<RouteComponent>>([
    [
        'accounts',
        () => import('./views/accounts/LiquidAccountsView.vue').then((page) => page.default),
    ],
    [
        'characters',
        () => import('./views/characters/LiquidCharactersView.vue').then((page) => page.default),
    ],
    ['goals', () => import('./views/goals/LiquidGoalsView.vue').then((page) => page.default)],
    ['income', () => import('./views/income/LiquidIncomeView.vue').then((page) => page.default)],
    [
        'overview',
        () => import('./views/overview/LiquidOverviewView.vue').then((page) => page.default),
    ],
    ['prices', () => import('./views/prices/LiquidPricesView.vue').then((page) => page.default)],
    ['components', () => import('./views/LiquidComponentsView.vue').then((page) => page.default)],
    ['settings', () => import('./views/LiquidSettingsView.vue').then((page) => page.default)],
]);
function timedRoute(name: string, load: () => Promise<RouteComponent>) {
    if (!import.meta.env.DEV) return load;
    return async () => {
        const endTiming = startLiquidTiming('路由模块', name);
        try {
            return await load();
        } finally {
            endTiming?.();
        }
    };
}

function resolveView(name: string) {
    const load = views.get(name);
    return load ? timedRoute(name, load) : blankPage;
}

const router = createRouter({
    history: createWebHashHistory(),
    routes: [
        { path: '/', redirect: DEFAULT_PATH },
        ...items
            .filter(({ key }) => key !== 'tools')
            .map(({ key, path, label }) => ({
                path,
                name: key,
                component: resolveView(key),
                meta: { title: label, hideScrollbar: key !== 'settings' },
            })),
        {
            path: '/tools',
            component: timedRoute('tool-shell', () =>
                import('./views/tools/LiquidToolsView.vue').then((page) => page.default),
            ),
            children: [
                {
                    path: '',
                    name: 'tools',
                    meta: { title: '工具', hideScrollbar: true },
                    component: timedRoute('tools', () =>
                        import('./views/ToolsView.vue').then((page) => page.default),
                    ),
                },
                ...TOOLS.filter((tool): tool is ToolPage => tool.kind === 'page').map((tool) => ({
                    path: tool.path,
                    name: `tool-${tool.key}`,
                    component: timedRoute('tool-' + tool.key, tool.view),
                    meta: { title: tool.name, nav: 'tools', dock: 'tools', hideScrollbar: true },
                })),
            ],
        },
        // 组件目录是开发用隐藏页：不进 Dock、不进 NAV_ITEMS，只留一条地址给设置项的彩蛋跳转。
        {
            path: '/components',
            name: 'components',
            meta: { title: '组件展示', dock: 'settings', hideScrollbar: true },
            component: resolveView('components'),
        },
        { path: '/:pathMatch(.*)*', redirect: DEFAULT_PATH },
    ],
});

// 业务页等账本和游戏规则，独立工具可以先进入。
const startup = prepareLedgerStartup().then((notice) => {
    startAutoSync();
    return notice;
});
const standaloneRoutes = new Set(['tools', 'tool-fengyao', 'tool-ghost', 'tool-assets']);
router.beforeEach(async (to) => {
    if (typeof to?.name === 'string' && standaloneRoutes.has(to.name)) return;
    await Promise.all([startup, loadGameData()]);
});
router.beforeEach((to, from) => to.path === from.path || confirmDiscardDrafts());
createApp(LiquidApp, { items }).use(router).mount('#app');
void router.isReady().then(
    async () => {
        await nextTick();
        await afterPaint();
        void notifyAppReady();
        if (needsGameOnlineWatch()) {
            void startup
                .then(async () => {
                    const { loadLiquidLedger } = await import('./liquid-ledger-data');
                    await loadLiquidLedger();
                    await import('./views/income/game-online-watch');
                })
                .catch((error) => console.error('启动在线状态监听失败', error));
        }
    },
    (error: unknown) => console.error('页面加载失败', error),
);
void startup.then(async (notice) => {
    if (!notice) return;
    await router.isReady();
    void askConfirm({ ...notice, confirmText: '知道了', cancelText: '' });
});
void guardWindowClose(async () => {
    if (!(await confirmDiscardDrafts())) return false;
    await startup;
    const { flushLiquidDailySync } = await import('./liquid-ledger-data');
    const synced = await flushLiquidDailySync();
    const saved = await flushPendingWrites();
    if (synced && saved) return confirmAutoSyncBeforeLeaving('退出');
    return window.confirm('仍有改动未保存，确定退出吗？');
});
