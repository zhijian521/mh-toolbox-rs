import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';
import { ApiError, digest, nowSeconds, requireCondition } from './storage.mjs';

const inflate = promisify(inflateRaw);
export const maxJson = 32 * 1024 ** 2;
const ledgerArrays = [
    'characters',
    'prices',
    'income',
    'quickPrices',
    'accounts',
    'goals',
    'warehouse',
    'online',
];
const ledgerKeys = new Set(['app', 'format', 'exportedAt', 'cardSettings', ...ledgerArrays]);
const gzipError = '账本压缩数据无效';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkJsonStructure(text) {
    // JSON.parse keeps the last duplicate key, while Rust rejects duplicates in typed records.
    // Track keys per object and stay within serde_json's default nesting limit.
    const tokens = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|[{}[\]]/gu;
    const colon = /[\t\n\r ]*:/y;
    const scopes = [];
    for (const { 0: token, index } of text.matchAll(tokens)) {
        if (token === '{' || token === '[') {
            requireCondition(scopes.length < 127, 400, '请求 JSON 嵌套过深');
            scopes.push(token === '{' ? new Set() : null);
        } else if (token === '}' || token === ']') {
            scopes.pop();
        } else if (scopes.at(-1)) {
            colon.lastIndex = index + token.length;
            if (!colon.test(text)) continue;
            const encoded = token.slice(1, -1);
            const key = encoded.includes('\\') ? JSON.parse(token) : encoded;
            const keys = scopes.at(-1);
            requireCondition(
                key.isWellFormed() && !keys.has(key),
                400,
                '请求 JSON 含有重复或无效字段',
            );
            keys.add(key);
        }
    }
}

export function parseJson(bytes, reviver) {
    try {
        const text = utf8.decode(bytes);
        const value = JSON.parse(text, reviver);
        checkJsonStructure(text);
        return value;
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(400, '请求 JSON 内容不合法');
    }
}

function gzipDataOffset(payload, footer) {
    const flags = payload[3];
    let offset = 10;
    requireCondition(
        footer > offset &&
            payload[0] === 0x1f &&
            payload[1] === 0x8b &&
            payload[2] === 8 &&
            (flags & 0xe0) === 0,
        400,
        gzipError,
    );
    if (flags & 4) {
        requireCondition(offset + 2 <= footer, 400, gzipError);
        offset += 2 + payload.readUInt16LE(offset);
    }
    for (const flag of [8, 16]) {
        if (flags & flag) {
            const end = payload.indexOf(0, offset);
            requireCondition(end >= offset && end < footer, 400, gzipError);
            offset = end + 1;
        }
    }
    if (flags & 2) {
        requireCondition(offset + 2 <= footer, 400, gzipError);
        requireCondition(
            (crc32(payload.subarray(0, offset)) & 0xffff) === payload.readUInt16LE(offset),
            400,
            gzipError,
        );
        offset += 2;
    }
    requireCondition(offset < footer, 400, gzipError);
    return offset;
}

export async function unpackSnapshot(payload) {
    // Check where the deflate stream ends so extra gzip members or trailing data are rejected.
    const footer = payload.length - 8;
    const compressed = payload.subarray(gzipDataOffset(payload, footer), footer);
    let result;
    try {
        result = await inflate(compressed, { info: true, maxOutputLength: maxJson });
    } catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE')
            throw new ApiError(413, '解压后账本超过大小上限');
        throw new ApiError(400, gzipError);
    }
    const { buffer: raw, engine } = result;
    requireCondition(
        engine.bytesWritten === compressed.length &&
            crc32(raw) === payload.readUInt32LE(footer) &&
            raw.length === payload.readUInt32LE(footer + 4),
        400,
        gzipError,
    );
    return raw;
}

export async function validateSnapshot(payload) {
    return { ...validateRawSnapshot(await unpackSnapshot(payload)), payload };
}

// Keep the v2 record requirements aligned with BackupFile and validate_backup in Rust.
const goalKinds = new Set(['growth', 'money', 'gear', 'manual', 'combo']);
const trackingCategories = new Set(['level', 'skill', 'assist', 'training', 'attr']);
const edgeSpace = /^\p{White_Space}+|\p{White_Space}+$/gu;
const trimSpace = (value) => value.replace(edgeSpace, '');
const asText = (value) => typeof value === 'string' && value.isWellFormed();
const positive = (value) => Number.isFinite(value) && value > 0;
const textFields = (row, ...keys) => keys.every((key) => asText(row[key]));
const stableId = (id) => asText(id) && id.length > 0 && trimSpace(id) === id;
const priceId = (id) => asText(id) && id.length > 0;

function validDay(value) {
    if (
        typeof value !== 'string' ||
        value.length !== 10 ||
        !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)
    )
        return false;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function uniqueIds(rows, accepts = stableId, seen = new Set()) {
    return (
        Array.isArray(rows) &&
        rows.every((row) => {
            if (!isObject(row) || !accepts(row.id) || seen.has(row.id)) return false;
            seen.add(row.id);
            return true;
        })
    );
}

function validTracking(tracking) {
    return (
        isObject(tracking) &&
        trackingCategories.has(tracking.category) &&
        asText(tracking.key) &&
        trimSpace(tracking.key).length > 0
    );
}

function validGoal(goal) {
    if (!goalKinds.has(goal.kind) || !uniqueIds(goal.members) || goal.members.length === 0)
        return false;
    const composite =
        goal.kind === 'combo' ||
        (goal.kind === 'growth' && Object.hasOwn(goal, 'items') && goal.tracking == null);
    if (composite) {
        const members = new Set(goal.members.map(({ id }) => id));
        const covered = new Set();
        const keys = new Set();
        if (
            !Array.isArray(goal.items) ||
            !goal.items.every((item) => {
                if (
                    !isObject(item) ||
                    !members.has(item.characterId) ||
                    !validTracking(item.tracking) ||
                    !Number.isSafeInteger(item.target) ||
                    item.target <= 0
                )
                    return false;
                const key = JSON.stringify([
                    item.characterId,
                    item.tracking.category,
                    trimSpace(item.tracking.key),
                ]);
                if (keys.has(key)) return false;
                keys.add(key);
                covered.add(item.characterId);
                return true;
            }) ||
            covered.size !== members.size
        )
            return false;
    } else if (
        !positive(goal.target) ||
        (goal.kind === 'growth' && !validTracking(goal.tracking))
    ) {
        return false;
    }
    if (Object.hasOwn(goal, 'deadline') && goal.deadline !== '' && !validDay(goal.deadline))
        return false;
    return (
        !Object.hasOwn(goal, 'logs') ||
        (uniqueIds(goal.logs) &&
            goal.logs.every(
                (log) => validDay(log.date) && Number.isFinite(log.delta) && log.delta !== 0,
            ))
    );
}

function validateRecords(ledger, integer) {
    const {
        characters,
        prices,
        income,
        quickPrices,
        accounts,
        goals,
        warehouse,
        online,
        cardSettings,
    } = ledger;
    requireCondition(uniqueIds(characters), 400, '角色编号缺失或重复');
    requireCondition(uniqueIds(warehouse), 400, '仓库物品编号缺失或重复');
    const pointIds = new Set();
    requireCondition(
        uniqueIds(prices, priceId) &&
            prices.every(
                (item) =>
                    textFields(item, 'name', 'category', 'sub', 'unit', 'note') &&
                    integer(item, 'createdAt', 'updatedAt') &&
                    uniqueIds(item.points, priceId, pointIds) &&
                    item.points.every(
                        (point) =>
                            validDay(point.date) &&
                            positive(point.price) &&
                            asText(point.note) &&
                            integer(point, 'createdAt'),
                    ),
            ),
        400,
        '物价记录无效或编号重复',
    );

    const validEntry = (row) =>
        textFields(row, 'characterId', 'kind', 'note') &&
        validDay(row.date) &&
        positive(row.amount) &&
        integer(row, 'createdAt');
    requireCondition(
        uniqueIds(income) && income.every((row) => validEntry(row) && asText(row.item)),
        400,
        '收益流水无效或编号重复',
    );
    requireCondition(
        uniqueIds(accounts) &&
            accounts.every(
                (row) =>
                    validEntry(row) &&
                    textFields(row, 'currency', 'category', 'channel') &&
                    (!Object.hasOwn(row, 'source') || asText(row.source)) &&
                    (!Object.hasOwn(row, 'assets') || Array.isArray(row.assets)),
            ),
        400,
        '账号收支无效或编号重复',
    );
    const quickIds = new Set();
    requireCondition(
        quickPrices.every((row) => {
            if (
                !integer(row, 'itemId') ||
                row.itemId <= 0 ||
                !Number.isFinite(row.price) ||
                quickIds.has(row.itemId)
            )
                return false;
            quickIds.add(row.itemId);
            return true;
        }),
        400,
        '速记单价无效或编号重复',
    );

    requireCondition(uniqueIds(goals) && goals.every(validGoal), 400, '目标或目标流水无效');
    requireCondition(
        online.every((entry) => entry.endAt != null),
        400,
        '请先结束上线计时',
    );
    requireCondition(
        uniqueIds(online) &&
            online.every(
                (row) =>
                    validDay(row.date) &&
                    integer(row, 'startAt', 'endAt', 'createdAt') &&
                    textFields(row, 'characterId', 'note') &&
                    Array.isArray(row.roster) &&
                    row.roster.every(asText) &&
                    Number.isFinite(row.cardPrice) &&
                    (!Object.hasOwn(row, 'cardCost') || typeof row.cardCost === 'boolean'),
            ),
        400,
        '上线记录无效或编号重复',
    );
    requireCondition(
        Number.isFinite(cardSettings.cardPrice) && typeof cardSettings.cardCost === 'boolean',
        400,
        '点卡设置无效',
    );
}

export function validateRawSnapshot(raw) {
    // A JSON float such as 1.0 is integral in JavaScript, but Rust's i64 fields require an integer token.
    const integerKeys = new Set([
        'format',
        'exportedAt',
        'createdAt',
        'updatedAt',
        'itemId',
        'startAt',
        'endAt',
    ]);
    const nonIntegerFields = new WeakMap();
    const ledger = parseJson(raw, function (key, value, context) {
        if (
            (typeof value === 'string' && !value.isWellFormed()) ||
            (typeof value === 'number' && !Number.isFinite(value))
        ) {
            throw new ApiError(400, '账本包含无效的字符串或数字');
        }
        if (
            typeof value === 'number' &&
            integerKeys.has(key) &&
            !/^(?:0|-?[1-9]\d*)$/u.test(context.source)
        ) {
            const fields = nonIntegerFields.get(this) ?? new Set();
            fields.add(key);
            nonIntegerFields.set(this, fields);
        }
        return value;
    });
    const integer = (row, ...keys) =>
        keys.every((key) => Number.isSafeInteger(row[key]) && !nonIntegerFields.get(row)?.has(key));
    requireCondition(
        isObject(ledger) &&
            Object.keys(ledger).length === ledgerKeys.size &&
            Object.keys(ledger).every((key) => ledgerKeys.has(key)) &&
            ledger.app === 'mh-toolbox-rs' &&
            ledger.format === 2 &&
            ledger.exportedAt === 0 &&
            integer(ledger, 'format', 'exportedAt') &&
            isObject(ledger.cardSettings) &&
            ledgerArrays.every((key) => Array.isArray(ledger[key]) && ledger[key].every(isObject)),
        400,
        '账本格式不受支持',
    );
    validateRecords(ledger, integer);
    return {
        digest: digest(raw).toString('hex'),
        counts: JSON.stringify(
            Object.fromEntries(ledgerArrays.map((key) => [key, ledger[key].length])),
        ),
    };
}

export function versionData(row) {
    return {
        number: row.version,
        tag: `${row.version}:${row.digest}`,
        digest: row.digest,
        createdAt: row.created * 1000,
        counts: JSON.parse(row.counts),
    };
}

// Called in a write transaction with the account read in that same transaction.
export function writeSnapshot(
    db,
    account,
    expected,
    snapshot,
    limits,
    { restore = false, allowStaleRetry = true } = {},
) {
    const head = db
        .prepare(
            'SELECT version, digest, created, counts FROM snapshots WHERE account = ? AND version = ?',
        )
        .get(account.id, account.head);
    const tag = head ? `${head.version}:${head.digest}` : 'empty';
    const unchanged = !restore && head?.digest === snapshot.digest;
    requireCondition(
        tag === expected || (allowStaleRetry && unchanged),
        409,
        '云端版本已更新，请刷新对比后再操作',
    );
    if (unchanged) return versionData(head);

    const version = account.head + 1;
    db.prepare('DELETE FROM snapshots WHERE account = ? AND version <= ?').run(
        account.id,
        version - limits.versions,
    );
    const { bytes } = db
        .prepare('SELECT coalesce(sum(length(payload)), 0) AS bytes FROM snapshots')
        .get();
    requireCondition(bytes + snapshot.payload.length <= limits.quota, 507, '服务器账本容量已满');
    const created = nowSeconds();
    db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, ?)').run(
        account.id,
        version,
        snapshot.digest,
        created,
        snapshot.counts,
        snapshot.payload,
    );
    db.prepare('UPDATE accounts SET head = ? WHERE id = ?').run(version, account.id);
    return versionData({ version, digest: snapshot.digest, created, counts: snapshot.counts });
}
