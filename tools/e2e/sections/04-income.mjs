import { importLoaded } from '../cdp.mjs';
import { createIncomeTools } from './income/shared.mjs';
import runQuick from './income/quick.mjs';
import runHistory from './income/history.mjs';
import runOnline from './income/online.mjs';
import runDates from './income/dates.mjs';

export default async function run(ctx) {
    if (!ctx.want('收益')) return;
    ctx.t.section('4 收益 · 速记、连点、重载后仍在');
    const tools = createIncomeTools(ctx);
    const quick = await runQuick(ctx, tools);
    await runHistory(ctx, tools, quick);
    const { cdp, ui } = ctx;
    const rosterModule = importLoaded('/src/views/characters/roster.ts');
    await ui.gotoReady('收益');
    const fixtureId = await cdp.evaluate(`(async () => {
        const { loadRoster, useRoster, emptyCharacter } = await ${rosterModule};
        await loadRoster();
        const state = useRoster();
        if (state.loadError.value) throw new Error(state.loadError.value);
        if (state.roster.value.length) return null;
        const character = { ...emptyCharacter(), name: 'E2E在线时长' };
        state.add(character);
        if (!state.roster.value.some(({ id }) => id === character.id) || !await state.flush()) {
            throw new Error('在线时长烟测角色未写入');
        }
        return character.id;
    })()`);
    try {
        await runOnline(ctx);
    } finally {
        if (fixtureId) {
            await cdp.evaluate(`(async () => {
                const { useRoster } = await ${rosterModule};
                const state = useRoster();
                if (!state.remove(${JSON.stringify(fixtureId)}) || !await state.flush()) {
                    throw new Error('在线时长烟测角色未删除');
                }
            })()`);
        }
    }
    await runDates(ctx);
}
