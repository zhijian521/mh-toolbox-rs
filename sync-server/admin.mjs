import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { readBody, readJson } from './http.mjs';
import {
    maxJson,
    unpackSnapshot,
    validateRawSnapshot,
    versionData,
    writeSnapshot,
} from './ledger.mjs';
import {
    ApiError,
    digest,
    issueInvites,
    nowSeconds,
    passwordMatches,
    replaceCredentials,
    requireCondition,
    transaction,
} from './storage.mjs';

const compress = promisify(gzip);
const cookie = '__Host-mh-sync-admin';
const idleSeconds = 30 * 60;
const sessionSeconds = 8 * 60 * 60;
const files = new Map([
    ['/admin', ['index.html', 'text/html; charset=utf-8']],
    ['/admin/', ['index.html', 'text/html; charset=utf-8']],
    ['/admin/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
    ['/admin/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function adminOrigin(value) {
    if (!value?.trim()) return null;
    const url = URL.parse(value.trim());
    if (
        !url ||
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
    ) {
        throw new Error('MH_SYNC_ADMIN_ORIGIN 必须是后台的 HTTPS 源地址');
    }
    return url;
}

function headers(response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

function setCookie(response, value, age) {
    response.setHeader(
        'Set-Cookie',
        `${cookie}=${value}; Max-Age=${age}; Path=/; HttpOnly; Secure; SameSite=Strict`,
    );
}

function requestToken(request) {
    return (request.headers.cookie ?? '')
        .split(/;\s*/u)
        .find((entry) => entry.startsWith(`${cookie}=`))
        ?.slice(cookie.length + 1);
}

function getAccount(db, id) {
    const account = db.prepare('SELECT id, name, admin, head FROM accounts WHERE id = ?').get(id);
    requireCondition(account, 404, '账号不存在');
    return account;
}

function summary(db, limit, admin) {
    const now = nowSeconds();
    const accounts = db
        .prepare(
            `
        SELECT a.id, a.name, a.admin, a.head, s.created * 1000 AS updatedAt,
            (SELECT count(*) FROM devices WHERE account = a.id AND expires > ?) AS devices
        FROM accounts a LEFT JOIN snapshots s ON s.account = a.id AND s.version = a.head
        ORDER BY a.admin DESC, a.name
    `,
        )
        .all(now);
    const invites = db
        .prepare(
            'SELECT id, expires * 1000 AS expiresAt FROM invites WHERE expires > ? ORDER BY expires DESC, id',
        )
        .all(now);
    return {
        admin: admin.name,
        accounts,
        invites,
        available: Math.max(0, limit - accounts.length + 1 - invites.length),
        storage: db
            .prepare(
                'SELECT coalesce(sum(length(payload)), 0) AS bytes, count(*) AS versions FROM snapshots',
            )
            .get(),
    };
}

export function createAdminRouter({
    db,
    limits,
    origin: configured,
    hashPassword,
    withSnapshotWork,
}) {
    const origin = adminOrigin(configured);
    const loginAttempts = [];
    const adminByName = db.prepare(
        'SELECT id, password FROM accounts WHERE name = ? AND admin = 1',
    );
    const adminById = db.prepare(
        'SELECT id, name, password FROM accounts WHERE id = ? AND admin = 1',
    );
    let session;

    function authorize(request) {
        const token = requestToken(request);
        const now = nowSeconds();
        requireCondition(
            session &&
                session.expires > now &&
                session.idle > now &&
                token &&
                /^[A-Za-z0-9_-]{43}$/u.test(token) &&
                timingSafeEqual(digest(token), session.hash),
            401,
            '管理员会话已失效，请重新登录',
        );
        const admin = adminById.get(session.account);
        requireCondition(
            passwordMatches(admin, session.credentials),
            401,
            '管理员会话已失效，请重新登录',
        );
        session.idle = now + idleSeconds;
        return { id: admin.id, name: admin.name };
    }

    function authorizedWrite(request, operation) {
        return transaction(db, true, () => {
            authorize(request);
            return operation();
        });
    }

    async function login(request, response) {
        const time = performance.now();
        while (loginAttempts.length && time - loginAttempts[0] >= 60_000) loginAttempts.shift();
        requireCondition(loginAttempts.length < 6, 429, '登录尝试过多，请稍后重试');
        loginAttempts.push(time);
        const { username, password } = await readJson(request);
        requireCondition(
            typeof username === 'string' &&
                username.length <= 32 &&
                typeof password === 'string' &&
                password.length <= 256,
            401,
            '管理员账号或密码错误',
        );
        const previous = adminByName.get(username);
        const hash = await hashPassword(
            password,
            previous?.password.subarray(0, 16) ?? Buffer.alloc(16),
        );
        const admin = adminByName.get(username);
        requireCondition(passwordMatches(admin, hash), 401, '管理员账号或密码错误');
        const token = randomBytes(32).toString('base64url');
        const now = nowSeconds();
        session = {
            account: admin.id,
            hash: digest(token),
            credentials: hash,
            expires: now + sessionSeconds,
            idle: now + idleSeconds,
        };
        setCookie(response, token, sessionSeconds);
        return {};
    }

    return async (request, path, response) => {
        headers(response);
        requireCondition(
            origin && request.headers.host?.toLowerCase() === origin.host,
            404,
            '后台未在此域名启用',
        );
        const { method } = request;
        const asset = method === 'GET' && files.get(path);
        if (asset) {
            const [name, type] = asset;
            const body = await readFile(new URL(`./admin/${name}`, import.meta.url));
            response.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
            response.end(body);
            return;
        }
        if (method !== 'GET') {
            requireCondition(
                request.headers.origin === origin.origin,
                403,
                '请求来源与后台配置不一致',
            );
        }
        const fetchSite = request.headers['sec-fetch-site'];
        requireCondition(
            !fetchSite || fetchSite === 'same-origin' || fetchSite === 'none',
            403,
            '请求来源与后台配置不一致',
        );
        if (method === 'POST' && path === '/admin/api/login') return login(request, response);
        const admin = authorize(request);
        if (method === 'POST' && path === '/admin/api/logout') {
            session = undefined;
            setCookie(response, '', 0);
            return {};
        }
        if (method === 'GET' && path === '/admin/api/overview')
            return summary(db, limits.accounts, admin);
        if (method === 'POST' && path === '/admin/api/invites') {
            const { count } = await readJson(request);
            requireCondition(
                Number.isInteger(count) && count >= 1 && count <= 50,
                400,
                '每批可生成 1–50 个邀请码',
            );
            return {
                issued: authorizedWrite(request, () => issueInvites(db, limits.accounts, count)),
            };
        }
        const invite = /^\/admin\/api\/invites\/([a-f0-9]{32})$/u.exec(path);
        if (method === 'DELETE' && invite) {
            authorizedWrite(request, () =>
                db.prepare('DELETE FROM invites WHERE id = ?').run(invite[1]),
            );
            return {};
        }
        const reset = /^\/admin\/api\/users\/([a-f0-9]{32})\/password$/u.exec(path);
        if (method === 'POST' && reset) {
            const account = getAccount(db, reset[1]);
            requireCondition(!account.admin, 403, '请在服务器终端重置管理员密码');
            const password = randomBytes(18).toString('base64url');
            const hash = await hashPassword(password);
            authorizedWrite(request, () => replaceCredentials(db, account.id, account.name, hash));
            return { password };
        }
        const target =
            /^\/admin\/api\/users\/([a-f0-9]{32})(?:\/snapshots(?:\/([1-9][0-9]{0,14})(?:\/(export|view))?)?)?$/u.exec(
                path,
            );
        requireCondition(target, 404, '后台接口不存在');
        const [, accountId, version, output] = target;
        const account = getAccount(db, accountId);
        if (method === 'GET' && output) {
            const snapshot = db
                .prepare('SELECT payload FROM snapshots WHERE account = ? AND version = ?')
                .get(accountId, Number(version));
            requireCondition(snapshot, 404, '该账本版本已清理');
            const raw = await withSnapshotWork(() => unpackSnapshot(Buffer.from(snapshot.payload)));
            authorize(request);
            if (output === 'export')
                response.setHeader(
                    'Content-Disposition',
                    `attachment; filename="${account.name}-v${version}.json"`,
                );
            response.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': raw.length,
            });
            response.end(raw);
            return;
        }
        if (method === 'GET' && path === `/admin/api/users/${accountId}`) {
            const versions = db
                .prepare(
                    'SELECT version, digest, created, counts FROM snapshots WHERE account = ? ORDER BY version DESC',
                )
                .all(accountId)
                .map(versionData);
            return { account, versions };
        }
        if (method === 'PUT' && path === `/admin/api/users/${accountId}/snapshots`) {
            return withSnapshotWork(async () => {
                requireCondition(
                    request.headers['content-type'] === 'application/json',
                    400,
                    '请选择后台导出的 JSON 账本',
                );
                const expected = request.headers['x-sync-base'];
                requireCondition(typeof expected === 'string', 400, '请先刷新用户的当前版本');
                const raw = await readBody(request, maxJson);
                const snapshot = validateRawSnapshot(raw);
                const payload = await compress(raw);
                requireCondition(
                    payload.length <= limits.maxBytes,
                    413,
                    '压缩账本超过服务器大小上限',
                );
                const version = authorizedWrite(request, () =>
                    writeSnapshot(
                        db,
                        getAccount(db, accountId),
                        expected,
                        { ...snapshot, payload },
                        limits,
                        { allowStaleRetry: false },
                    ),
                );
                return { version };
            });
        }
        throw new ApiError(404, '后台接口不存在');
    };
}
