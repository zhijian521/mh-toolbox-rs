import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { createAdminRouter } from './admin.mjs';
import { readBody, readJson } from './http.mjs';
import { validateSnapshot, versionData, writeSnapshot } from './ledger.mjs';
import {
    ApiError,
    digest,
    identifier,
    issueInvites,
    nowSeconds,
    openDatabase,
    passwordHash,
    passwordMatches,
    requireCondition,
    transaction,
    validateCredentials,
} from './storage.mjs';

const mib = 1024 ** 2;
const deviceTtl = 90 * 86400;
const authWindowMs = 60_000;
const authSourceLimit = 10;
const authGlobalLimit = 30;

function setting(env, key, fallback, maximum) {
    const value = Number(env[key] || fallback);
    if (!Number.isInteger(value) || value < 1 || value > maximum) {
        throw new Error(`${key} 必须是 1–${maximum} 的整数`);
    }
    return value;
}

function authSource(request, trustLocalProxy) {
    const peer = request.socket.remoteAddress;
    const forwarded = request.headers['x-sync-client-ip'];
    if (
        trustLocalProxy &&
        peer === '127.0.0.1' &&
        typeof forwarded === 'string' &&
        isIP(forwarded)
    ) {
        return forwarded;
    }
    return peer;
}

function deviceTokenHash(request) {
    const header = request.headers.authorization ?? '';
    requireCondition(/^Bearer [A-Za-z0-9_-]{43}$/u.test(header), 401, '请先登录');
    return digest(header.slice(7));
}

function authenticate(db, request) {
    const account = db
        .prepare(
            `
        SELECT devices.id AS device, accounts.* FROM devices
        JOIN accounts ON accounts.id = devices.account WHERE token = ? AND expires > ?
    `,
        )
        .get(deviceTokenHash(request), nowSeconds());
    requireCondition(account, 401, '设备登录已失效，请重新登录');
    return account;
}

function state(db, account) {
    const now = nowSeconds();
    return {
        username: account.name,
        admin: Boolean(account.admin),
        device: account.device,
        versions: db
            .prepare(
                `
            SELECT version, digest, created, counts FROM snapshots WHERE account = ? ORDER BY version DESC
        `,
            )
            .all(account.id)
            .map(versionData),
        devices: db
            .prepare('SELECT id, name FROM devices WHERE account = ? AND expires > ? ORDER BY name')
            .all(account.id, now),
        invites: account.admin
            ? db
                  .prepare(
                      'SELECT id, expires * 1000 AS expiresAt FROM invites WHERE expires > ? ORDER BY expires',
                  )
                  .all(now)
            : [],
    };
}

function registerAccount(db, limits, name, hash, invite) {
    const { total } = db.prepare('SELECT count(*) AS total FROM accounts WHERE admin = 0').get();
    requireCondition(total < limits.accounts, 409, '受邀账号名额已满');
    requireCondition(
        !db.prepare('SELECT 1 FROM accounts WHERE name = ?').get(name),
        409,
        '用户名已被使用',
    );
    const claimed = db
        .prepare('DELETE FROM invites WHERE code = ? AND expires > ?')
        .run(invite, nowSeconds());
    requireCondition(claimed.changes === 1, 400, '邀请码无效、已过期或已使用');
    const id = identifier();
    db.prepare('INSERT INTO accounts (id, name, password) VALUES (?, ?, ?)').run(id, name, hash);
    return id;
}

function issueDevice(db, account, device, limit, replaceOldDevices = false) {
    const now = nowSeconds();
    db.prepare('DELETE FROM devices WHERE account = ? AND expires <= ?').run(account, now);
    const { total } = db
        .prepare('SELECT count(*) AS total FROM devices WHERE account = ?')
        .get(account);
    if (total >= limit) {
        requireCondition(replaceOldDevices, 409, '设备名额已满，请退出旧电脑或确认替换旧登录');
        db.prepare(
            `DELETE FROM devices WHERE account = ? AND id IN (
            SELECT id FROM devices WHERE account = ? ORDER BY expires, rowid LIMIT ?
        )`,
        ).run(account, account, total - limit + 1);
    }
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO devices VALUES (?, ?, ?, ?, ?)').run(
        identifier(),
        account,
        device,
        digest(token),
        now + deviceTtl,
    );
    return { token, account };
}

function accountRoute(db, request, path, limits) {
    const { method } = request;
    // A client can clear its local login even after a password reset revoked its token.
    if (method === 'POST' && path === '/v1/logout') {
        db.prepare('DELETE FROM devices WHERE token = ?').run(deviceTokenHash(request));
        return {};
    }
    const account = authenticate(db, request);
    if (method === 'GET' && path === '/v1/state') return state(db, account);
    if (method === 'POST' && path === '/v1/invites') {
        requireCondition(account.admin, 403, '只有管理员可以创建邀请码');
        return issueInvites(db, limits.accounts, 1)[0];
    }

    const invite = /^\/v1\/invites\/([a-f0-9]{32})$/u.exec(path);
    if (method === 'DELETE' && invite) {
        requireCondition(account.admin, 403, '只有管理员可以撤销邀请码');
        db.prepare('DELETE FROM invites WHERE id = ?').run(invite[1]);
        return {};
    }
    const device = /^\/v1\/devices\/([a-f0-9]{32})$/u.exec(path);
    if (method === 'DELETE' && device) {
        db.prepare('DELETE FROM devices WHERE id = ? AND account = ?').run(device[1], account.id);
        return {};
    }
    const download = /^\/v1\/snapshot\/([1-9][0-9]{0,14})$/u.exec(path);
    if (method === 'GET' && download) {
        const row = db
            .prepare('SELECT payload FROM snapshots WHERE account = ? AND version = ?')
            .get(account.id, Number(download[1]));
        requireCondition(row, 404, '该版本已清理，请刷新版本列表');
        return row.payload;
    }
    throw new ApiError(404, '同步接口不存在');
}

function send(response, status, value) {
    const binary = value instanceof Uint8Array;
    const body = binary ? value : Buffer.from(JSON.stringify(value));
    response.writeHead(status, {
        'Cache-Control': 'no-store',
        'Content-Type': binary ? 'application/gzip' : 'application/json; charset=utf-8',
        'Content-Length': body.length,
    });
    response.end(body);
}

export function createSyncServer({
    env = process.env,
    directory = env.MH_SYNC_DATA || undefined,
} = {}) {
    const limits = {
        accounts: setting(env, 'MH_SYNC_ACCOUNTS', 10, 1000),
        devices: setting(env, 'MH_SYNC_DEVICES', 3, 20),
        versions: setting(env, 'MH_SYNC_VERSIONS', 5, 20),
        maxBytes: setting(env, 'MH_SYNC_MAX_MIB', 8, 32) * mib,
        quota: setting(env, 'MH_SYNC_QUOTA_MIB', 256, 4096) * mib,
    };
    const db = openDatabase(directory);
    const authAttempts = [];
    const trustLocalProxy = env.MH_SYNC_TRUST_LOCAL_PROXY === '1';
    let hashing = false;
    let uploading = false;

    async function hashPassword(password, salt) {
        requireCondition(!hashing, 429, '正在处理其他登录，请稍后重试');
        hashing = true;
        try {
            return await passwordHash(password, salt);
        } finally {
            hashing = false;
        }
    }

    async function withSnapshotWork(operation) {
        requireCondition(!uploading, 429, '服务器正在处理账本，请稍后重试');
        uploading = true;
        try {
            return await operation();
        } finally {
            uploading = false;
        }
    }

    const admin = createAdminRouter({
        db,
        limits,
        origin: env.MH_SYNC_ADMIN_ORIGIN,
        hashPassword,
        withSnapshotWork,
    });
    const accountByName = db.prepare('SELECT id, password FROM accounts WHERE name = ?');

    async function login(request, registering, replaceOldDevices) {
        const time = performance.now();
        const source = authSource(request, trustLocalProxy);
        while (authAttempts.length && time - authAttempts[0].time >= authWindowMs)
            authAttempts.shift();
        const sourceAttempts = authAttempts.filter((attempt) => attempt.source === source).length;
        requireCondition(
            sourceAttempts < authSourceLimit && authAttempts.length < authGlobalLimit,
            429,
            '登录或注册尝试过多，请稍后重试',
        );
        authAttempts.push({ source, time });
        const { username, password, device, invite } = await readJson(request);
        validateCredentials(username, password);
        const deviceLength = typeof device === 'string' ? [...device].length : 0;
        requireCondition(deviceLength >= 1 && deviceLength <= 64, 400, '设备名称无效');
        let inviteHash;
        let account;
        if (registering) {
            requireCondition(
                typeof invite === 'string' &&
                    invite.length === 32 &&
                    !/[^A-Za-z0-9_-]/u.test(invite),
                400,
                '邀请码无效或已使用',
            );
            inviteHash = digest(invite);
            const exists = db
                .prepare('SELECT 1 FROM invites WHERE code = ? AND expires > ?')
                .get(inviteHash, nowSeconds());
            requireCondition(exists, 400, '邀请码无效、已过期或已使用');
        } else {
            account = accountByName.get(username);
        }

        const salt = registering
            ? undefined
            : (account?.password.subarray(0, 16) ?? Buffer.alloc(16));
        const hash = await hashPassword(password, salt);
        return transaction(db, true, () => {
            if (registering)
                return issueDevice(
                    db,
                    registerAccount(db, limits, username, hash, inviteHash),
                    device,
                    limits.devices,
                );
            // A console recovery can change the credentials while the password is being hashed.
            const current = accountByName.get(username);
            requireCondition(passwordMatches(current, hash), 401, '用户名或密码不正确');
            return issueDevice(db, current.id, device, limits.devices, replaceOldDevices);
        });
    }

    async function upload(request) {
        authenticate(db, request);
        return withSnapshotWork(async () => {
            const snapshot = await validateSnapshot(await readBody(request, limits.maxBytes));
            return transaction(db, true, () => {
                const account = authenticate(db, request);
                return writeSnapshot(db, account, request.headers['x-sync-base'], snapshot, limits);
            });
        });
    }

    async function restore(request) {
        authenticate(db, request);
        const { version } = await readJson(request);
        return withSnapshotWork(async () => {
            const account = authenticate(db, request);
            requireCondition(
                Number.isSafeInteger(version) && version > 0 && version < account.head,
                400,
                '请选择历史版本',
            );
            const row = db
                .prepare('SELECT payload, digest FROM snapshots WHERE account = ? AND version = ?')
                .get(account.id, version);
            requireCondition(row, 404, '该版本已清理，请刷新版本列表');
            const snapshot = await validateSnapshot(Buffer.from(row.payload));
            requireCondition(snapshot.digest === row.digest, 400, '历史版本账本校验失败');
            return transaction(db, true, () => {
                const current = authenticate(db, request);
                return writeSnapshot(
                    db,
                    current,
                    request.headers['x-sync-base'],
                    snapshot,
                    limits,
                    { restore: true },
                );
            });
        });
    }

    async function route(request) {
        const path = request.url.split('?', 1)[0];
        if (request.method === 'GET' && path === '/health') {
            db.prepare('SELECT 1 FROM accounts LIMIT 1').get();
            return { ok: true };
        }
        if (request.method === 'POST') {
            if (path === '/v1/register') return login(request, true, false);
            if (path === '/v1/login' || path === '/v1/login/replace-old-devices') {
                return login(request, false, path !== '/v1/login');
            }
        }
        if (request.method === 'PUT' && path === '/v1/snapshot') return upload(request);
        if (request.method === 'POST' && path === '/v1/restore') return restore(request);
        return transaction(db, request.method !== 'GET', () =>
            accountRoute(db, request, path, limits),
        );
    }

    const server = createServer(
        { headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1000 },
        async (request, response) => {
            try {
                const path = request.url.split('?', 1)[0];
                if (path === '/admin' || path.startsWith('/admin/')) {
                    const result = await admin(request, path, response);
                    if (!response.writableEnded) send(response, 200, result);
                } else {
                    send(response, 200, await route(request));
                }
            } catch (error) {
                if (response.destroyed) return;
                if (!request.readableEnded) response.setHeader('Connection', 'close');
                if (error instanceof ApiError) {
                    send(response, error.status, { error: error.message });
                } else {
                    // Log the runtime error code without logging request or database contents.
                    console.error('同步请求处理失败', error?.code ?? 'UNEXPECTED');
                    send(response, 503, { error: '同步服务存储暂不可用' });
                }
            }
        },
    );
    server.maxConnections = 32;
    server.on('close', () => db.close());
    return server;
}

if (import.meta.main) {
    process.umask(0o077);
    const port = setting(process.env, 'PORT', 8080, 65535);
    const server = createSyncServer();
    server.listen(port, '127.0.0.1', () => console.log(`同步服务监听 127.0.0.1:${port}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}
