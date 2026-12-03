/** 上线记录与点卡口径一起读写；计时状态落盘，重启后继续计算。 */
import { readonly, ref, shallowRef } from 'vue';
import { readLocalData, writeLocalData, parseLocalList } from '../../services/local-data';
import { loadData } from '../../services/load-data';
import { onlineLoad, onlineSave } from '../../services/storage';
import { dateText, fromWan } from '../../services/format';
import { createPersist } from '../../services/persist';
import { onLocalDataSync } from '../../services/storage-sync';
import { makeId } from '../../services/shape';
import {
    DEFAULT_CARD_PRICE,
    ownersOf,
    parseSessions,
    normalizeSettings,
    type OnlineSession,
    type ReadonlyOnlineSession,
    type OnlineSettings,
} from './online';

/** 浏览器预览（探针 / `npm run dev`）那一版存在这里；桌面版走 SQLite，两者各自独立。 */
const STORAGE_KEY = 'mh-online';

/** 全部上线记录。顺序由 `parseSessions` 排成「新的在上」。 */
const sessions = ref<OnlineSession[]>([]);
const lastManualStop = shallowRef<string[]>([]);

/** 点卡口径。改它会影响之后算出来的成本，不改已经写进账号的那几笔。 */
const settings = ref<OnlineSettings>({ cardPrice: DEFAULT_CARD_PRICE, cardCost: true });

/** 最近一次落盘失败的原因。 */
const writeError = ref('');

/** 读档失败的原因。空串 = 读到了（含「库里本来就没有」）。 */
const loadError = ref('');

/** 当前数据已成功加载；读取中或失败时保持不可写。 */
const loaded = ref(false);

/** 一次写入的结果。 */
export type OnlineWrite =
    { ok: true; sessions: readonly ReadonlyOnlineSession[] } | { ok: false; error: string };

interface StoredShape {
    sessions: unknown;
    settings: unknown;
}

/** 内存 → 落库形状。与 `OnlinePayload` 同形。 */
function payloadOf(): { sessions: OnlineSession[]; settings: OnlineSettings } {
    return { sessions: sessions.value, settings: settings.value };
}

const persist = createPersist({
    label: '上线记录',
    loadError,
    loaded,
    writeError,
    writeLocal: () => writeLocalData(STORAGE_KEY, payloadOf()),
    writeRemote: () => onlineSave(payloadOf()),
});

function parseStoredOnline(raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new TypeError('数据不是对象');
    }
    const payload = raw as StoredShape;
    const settings = payload.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new TypeError('点卡设置损坏');
    }
    const { cardPrice, cardCost } = settings as Record<string, unknown>;
    if (
        typeof cardPrice !== 'number' ||
        !Number.isFinite(cardPrice) ||
        cardPrice <= 0 ||
        typeof cardCost !== 'boolean'
    ) {
        throw new TypeError('点卡设置无效');
    }
    return {
        sessions: parseLocalList(payload.sessions, parseSessions),
        settings: normalizeSettings(payload.settings),
    };
}

function applyLocal(stored: ReturnType<typeof parseStoredOnline> | null) {
    sessions.value = stored?.sessions ?? [];
    settings.value = stored?.settings ?? normalizeSettings(undefined);
}

/** 启动阶段读取，完成前由写队列阻止保存；旧版转换统一在启动导入入口处理。 */
export async function loadOnline(): Promise<void> {
    await loadData({
        loaded,
        loadError,
        error: '读不出上线记录，已暂停写入以免覆盖原有数据',
        readLocal: () => readLocalData(STORAGE_KEY, parseStoredOnline),
        readRemote: onlineLoad,
        applyLocal,
        applyRemote: (stored) => {
            const next = {
                sessions: parseSessions(stored.sessions),
                settings: normalizeSettings(stored.settings),
            };
            sessions.value = next.sessions;
            settings.value = next.settings;
        },
    });
}

/* 仅同步浏览器同源 localStorage，桌面数据不走此通道。 */
onLocalDataSync(STORAGE_KEY, { parse: parseStoredOnline, apply: applyLocal, loadError });

/* ---------- 读数 ---------- */

/** 还在计时的几条。界面据此把按钮从「上线」换成「结束」。 */
export function runningSessions(): readonly ReadonlyOnlineSession[] {
    return readonly(sessions.value.filter((one) => one.endAt === null));
}

/** 这些号里有没有正在计时的。判断「能不能开始」用它。 */
function busyOf(ids: readonly string[]): string[] {
    const busy = new Set<string>();
    for (const session of runningSessions()) {
        for (const id of ownersOf(session)) {
            if (ids.includes(id)) busy.add(id);
        }
    }
    return [...busy];
}

function timeError(startAt: number, endAt: number | null): string {
    const now = Date.now();
    if (!Number.isFinite(startAt) || startAt <= 0 || startAt > now) return '开始时间不能晚于现在';
    if (endAt === null) return '';
    if (!Number.isFinite(endAt) || endAt > now) return '结束时间不能晚于现在';
    if (endAt <= startAt) return '结束时间要晚于开始时间';
    return endAt - startAt < 60_000 ? '时长至少要 1 分钟' : '';
}

/** 相邻时段允许衔接；同角色的重叠时段会重复计算时长与点卡。 */
function overlaps(ids: readonly string[], startAt: number, endAt: number | null, except = '') {
    return sessions.value.some(
        (one) =>
            one.id !== except &&
            ownersOf(one).some((id) => ids.includes(id)) &&
            startAt < (one.endAt ?? Infinity) &&
            one.startAt < (endAt ?? Infinity),
    );
}

/* ---------- 改 ---------- */

/**
 * 开始计时。
 *
 * **每个号各记一条**（2026-11-11 用户改成「随时可以单独上下某一个号」）：
 * 以前一次上线是「一组人共用一段」，于是想加第三个号只能把整组停掉重开；
 * 现在号与号之间互不相干，谁先上谁先计、谁先下谁先停，账也各自算各自的那份。
 *
 * 传入两个号就是同时开始两条。已经在计时的号**不覆盖**，整批拒掉并报出是谁——
 * 静默跳过会让用户以为两个都开了。
 */
export function startOnline(
    input: {
        characterIds: string[];
        /** 补记时用；不传 = 现在。 */
        startAt?: number;
        note?: string;
    },
    beforeStart?: (sessions: readonly ReadonlyOnlineSession[]) => boolean,
): OnlineWrite {
    if (!persist.canWrite()) return { ok: false, error: '上线记录读取失败，先修好再来记' };

    const ids = Array.from(new Set(input.characterIds.filter(Boolean)));
    if (ids.length === 0) return { ok: false, error: '先选一个号' };

    /* 同一个号不许两条并行计时：否则「今天在线多久」会把重叠的那段算两遍，
     * 而点卡也跟着翻倍。 */
    const busy = busyOf(ids);
    if (busy.length > 0) return { ok: false, error: '这个号还在计时，先结束再开始' };

    const startAt = input.startAt ?? Date.now();
    const error = timeError(startAt, null);
    if (error) return { ok: false, error };
    if (overlaps(ids, startAt, null)) return { ok: false, error: '这个号已有重叠的上线时段' };
    const note = (input.note ?? '').trim();
    const fresh: OnlineSession[] = ids.map((id) => ({
        id: makeId('onl'),
        date: dateText(startAt),
        startAt,
        endAt: null,
        characterId: id,
        /* 一个号一条：名单留空（`ownersOf` 的回落就是主体角色）。
         * 老数据里那种「一组人共用一段」照样读得懂、也算得对，只是不再新写。 */
        roster: [],
        /* 单价快照：改了单价不回头重算历史。 */
        cardPrice: settings.value.cardPrice,
        cardCost: settings.value.cardCost,
        note,
        createdAt: Date.now(),
    }));
    // 自动计时先在本机登记所有权，避免退出后留下一条无法自动收尾的记录。
    if (beforeStart && !beforeStart(fresh)) return { ok: false, error: '无法保存自动计时状态' };
    sessions.value = [...fresh, ...sessions.value];
    persist();
    return { ok: true, sessions: readonly(sessions.value) };
}

/**
 * 补记一段已经过去的时长。
 *
 * 与「开始计时」的差别只有一处：终点当场给定，于是它立刻就能算进当天的账。
 * 校验放在这里而不是界面里：界面上的四个输入框互相约束（终点晚于起点、时长至少一分钟），
 * 只写在模板里等于没有约束——备份导回来、或者别的入口调进来，就绕过去了。
 */
export function backfillOnline(input: {
    characterIds: string[];
    startAt: number;
    endAt: number;
    note?: string;
}): OnlineWrite {
    if (!persist.canWrite()) return { ok: false, error: '上线记录读取失败，先修好再来记' };

    const ids = Array.from(new Set(input.characterIds.filter(Boolean)));
    if (ids.length === 0) return { ok: false, error: '先选一个号' };
    const error = timeError(input.startAt, input.endAt);
    if (error) return { ok: false, error };
    if (overlaps(ids, input.startAt, input.endAt)) {
        return { ok: false, error: '这个号已有重叠的上线时段' };
    }

    const session: OnlineSession = {
        id: makeId('onl'),
        date: dateText(input.startAt),
        startAt: input.startAt,
        endAt: input.endAt,
        characterId: ids[0],
        roster: ids.length > 1 ? ids : [],
        cardPrice: settings.value.cardPrice,
        cardCost: settings.value.cardCost,
        note: (input.note ?? '').trim(),
        createdAt: Date.now(),
    };
    sessions.value = [session, ...sessions.value].sort(
        (left, right) => right.startAt - left.startAt,
    );
    persist();
    return { ok: true, sessions: readonly(sessions.value) };
}

/**
 * 结束计时。
 *
 * 传 `characterIds` 只停这几个号（「随时单独下一个号」）；不传就是全部停掉
 * （页头那枚「结束」按钮）。
 *
 * **不足一分钟的段直接丢掉**：误点「上线」再误点「结束」会留下一条 0 分钟记录，
 * 它在列表里显示「—」、在当天统计里什么都不加，却要用户点两次撤回。
 * 丢掉更好——它本来就没产生任何可记的账。
 */
export function stopOnline(characterIds?: string[], now: number = Date.now()): OnlineWrite {
    if (!persist.canWrite()) return { ok: false, error: '上线记录读取失败，先修好再来停' };
    const wanted = characterIds && characterIds.length ? new Set(characterIds) : null;
    const running = runningSessions().filter(
        (one) => !wanted || ownersOf(one).some((id) => wanted.has(id)),
    );
    if (running.length === 0) return { ok: false, error: '没有正在计时的号' };

    const hits = (one: OnlineSession) => !wanted || ownersOf(one).some((id) => wanted.has(id));

    lastManualStop.value = running.flatMap(ownersOf);
    finishOnline((session) => (hits(session) ? now : undefined));
    return { ok: true, sessions: readonly(sessions.value) };
}

/** 监听只能结算自己记下的那条记录，不能按角色结束其他入口的计时。 */
export function finishDetectedOnline(endedAt: ReadonlyMap<string, number>): boolean {
    if (!persist.canWrite()) return false;
    finishOnline((session) => endedAt.get(session.id));
    return true;
}

function finishOnline(endOf: (session: OnlineSession) => number | undefined) {
    const kept: OnlineSession[] = [];
    let changed = false;
    for (const session of sessions.value) {
        const endAt = session.endAt === null ? endOf(session) : undefined;
        if (endAt === undefined) kept.push(session);
        // 沿用手动规则：不足一分钟的计时不生成记录，也不扣点卡。
        else if (endAt - session.startAt >= 60_000) kept.push({ ...session, endAt });
        changed ||= endAt !== undefined;
    }
    if (changed) {
        sessions.value = kept;
        void persist();
    }
}

/** 改起止时间、名单与备注；不传结束时间时保留原终点及计时状态。 */
export function updateOnline(
    id: string,
    patch: { startAt?: number; endAt?: number; characterIds?: string[]; note?: string },
): OnlineWrite {
    if (!persist.canWrite()) return { ok: false, error: '上线记录读取失败，先修好再来改' };
    const before = sessions.value.find((one) => one.id === id);
    if (!before) return { ok: false, error: '这条记录已经不在了' };

    const startAt = patch.startAt ?? before.startAt;
    const endAt = patch.endAt === undefined ? before.endAt : patch.endAt;
    const error = timeError(startAt, endAt);
    if (error) return { ok: false, error };

    const ids = patch.characterIds ? Array.from(new Set(patch.characterIds.filter(Boolean))) : null;
    if (ids && ids.length === 0) return { ok: false, error: '至少要留一个号' };
    if (overlaps(ids ?? ownersOf(before), startAt, endAt, id)) {
        return { ok: false, error: '这个号已有重叠的上线时段' };
    }

    const next: OnlineSession = {
        ...before,
        startAt,
        endAt,
        date: dateText(startAt),
        characterId: ids ? ids[0] : before.characterId,
        roster: ids ? (ids.length > 1 ? ids : []) : before.roster,
        note: patch.note === undefined ? before.note : patch.note.trim(),
    };
    sessions.value = sessions.value.map((one) => (one.id === id ? next : one));
    persist();
    return { ok: true, sessions: readonly(sessions.value) };
}

/** 删一条。撤回是真删——账本里没有「隐藏」。 */
export function removeOnline(id: string): boolean {
    if (!persist.canWrite()) return false;
    const target = sessions.value.find((one) => one.id === id);
    if (!target) return false;
    if (target.endAt === null) lastManualStop.value = ownersOf(target);
    sessions.value = sessions.value.filter((one) => one.id !== id);
    persist();
    return true;
}

/**
 * 改点卡单价。输入是「万/点」（`1.5`），落库是原值（`15000`）。
 *
 * **正在计时的那几条也跟着换快照**：它们还没有被结算，成本是「到现在为止」现算的；
 * 留着旧价会让「改了单价但今天的成本没变」看起来像没生效。已结束的不动——
 * 那些成本已经定型，也已经写进过账号。
 */
export function setCardPrice(wan: number): OnlineWrite {
    if (!persist.canWrite()) return { ok: false, error: '上线记录读取失败，先修好再来改' };
    const price = Math.round(fromWan(wan));
    if (!Number.isFinite(price) || price <= 0) return { ok: false, error: '点卡单价要大于 0' };

    settings.value = { ...settings.value, cardPrice: price };
    sessions.value = sessions.value.map((one) =>
        one.endAt === null ? { ...one, cardPrice: price } : one,
    );
    persist();
    return { ok: true, sessions: readonly(sessions.value) };
}

/**
 * 开关「点卡计入账号成本」。
 *
 * 关掉只是**口径开关**：卡片上的成本照旧显示，已经写进账号的那几笔也不删。
 * 用户的意思是「以后不这么记了」，不是「以前那些账都不算」。
 */
export function setCardCost(on: boolean): OnlineWrite {
    if (!persist.canWrite()) return { ok: false, error: '上线记录读取失败，先修好再来改' };
    settings.value = { ...settings.value, cardCost: on };
    persist();
    return { ok: true, sessions: readonly(sessions.value) };
}

/* ---------- 给页面 ---------- */
export function useOnline() {
    return {
        pending: persist.pending,
        flush: persist.flush,
        retry: persist,
        sessions: readonly(sessions),
        lastManualStop: readonly(lastManualStop),
        settings: readonly(settings),
        loaded: readonly(loaded),
        loadError,
        writeError,
        startOnline,
        backfillOnline,
        stopOnline,
        updateOnline,
        removeOnline,
        setCardPrice,
        setCardCost,
    };
}
