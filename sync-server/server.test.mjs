import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createSyncServer } from './server.mjs';
import { createAdmin, digest, openDatabase, resetAdmin, transaction } from './storage.mjs';

test('snapshot quota backfills a legacy database and rolls back version deletions', async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'mh-sync-quota-test-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const legacy = new DatabaseSync(join(directory, 'sync.sqlite3'));
    try {
        legacy.exec(
            `CREATE TABLE snapshots (
                account TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
                created INTEGER NOT NULL, counts TEXT NOT NULL, payload BLOB NOT NULL,
                PRIMARY KEY (account, version)
            );
            INSERT INTO snapshots VALUES ('old', 1, 'digest', 0, '{}', x'01020304');`,
        );
    } finally {
        legacy.close();
    }
    const db = openDatabase(directory);
    try {
        const bytes = () => db.prepare('SELECT bytes FROM snapshot_usage WHERE id = 1').get().bytes;
        assert.equal(bytes(), 4);
        assert.throws(
            () => transaction(db, true, () => {
                db.exec("DELETE FROM snapshots WHERE account = 'old'");
                assert.equal(bytes(), 0);
                throw new Error('容量校验失败');
            }),
            /容量校验失败/u,
        );
        assert.equal(bytes(), 4);
        transaction(db, true, () => {
            db.exec("INSERT INTO snapshots VALUES ('other', 1, 'digest', 0, '{}', x'010203');");
            assert.equal(bytes(), 7);
            db.exec("UPDATE snapshots SET payload = x'0102' WHERE account = 'old'");
            assert.equal(bytes(), 5);
            db.exec("DELETE FROM snapshots WHERE account = 'old'");
        });
        assert.equal(bytes(), 3);
    } finally {
        db.close();
    }
});

const password = 'fixture-password';

async function fixture(context, env = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'mh-sync-test-'));
    let server;
    context.after(async () => {
        if (server?.listening) await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
    });
    const db = openDatabase(directory);
    try {
        await createAdmin(db, 'admin', password);
    } finally {
        db.close();
    }
    server = createSyncServer({ directory, env });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    async function request(method, path, { token, base, body, clientIp } = {}) {
        const headers = {};
        if (clientIp) headers['X-Sync-Client-IP'] = clientIp;
        if (token) headers.Authorization = `Bearer ${token}`;
        if (base) headers['X-Sync-Base'] = base;
        if (body !== undefined) {
            const gzip = Buffer.isBuffer(body);
            headers['Content-Type'] = gzip ? 'application/gzip' : 'application/json';
            if (!gzip) body = JSON.stringify(body);
        }
        const response = await fetch(`${origin}${path}`, { method, headers, body });
        const data =
            response.headers.get('content-type') === 'application/gzip'
                ? Buffer.from(await response.arrayBuffer())
                : await response.json();
        return { status: response.status, data };
    }

    const login = await request('POST', '/v1/login', {
        body: { username: 'admin', password, device: '管理电脑' },
    });
    assert.equal(login.status, 200);
    const admin = login.data.token;
    async function invite() {
        const result = await request('POST', '/v1/invites', { token: admin });
        assert.equal(result.status, 200);
        return result.data.code;
    }
    async function register(code, username = 'member') {
        return request('POST', '/v1/register', {
            body: { username, password, device: '新电脑', invite: code },
        });
    }
    async function member() {
        const registration = await register(await invite());
        assert.equal(registration.status, 200);
        return registration.data.token;
    }
    return { request, admin, invite, register, member, origin, directory };
}

function snapshot(name, changes = {}) {
    return gzipSync(
        JSON.stringify({
            app: 'mh-toolbox-rs',
            format: 2,
            exportedAt: 0,
            cardSettings: { cardPrice: 15000, cardCost: true },
            characters: [{ id: 'character', name }],
            prices: [],
            income: [],
            quickPrices: [],
            accounts: [],
            goals: [],
            warehouse: [],
            online: [],
            ...changes,
        }),
    );
}

test('only an admin can issue invitations and one registration claims each code', async (context) => {
    const { request, invite, register, admin } = await fixture(context);
    assert.deepEqual(await request('GET', '/health'), { status: 200, data: { ok: true } });
    const code = await invite();
    const results = await Promise.all([register(code, 'member_a'), register(code, 'member_b')]);
    const winners = results.filter(({ status }) => status === 200);
    assert.equal(winners.length, 1);
    assert.ok(results.some(({ status }) => status === 400 || status === 429));
    assert.equal((await register(code, 'member_c')).status, 400);
    const token = winners[0].data.token;
    assert.equal((await request('POST', '/v1/invites', { token })).status, 403);
    assert.deepEqual((await request('GET', '/v1/state', { token: admin })).data.invites, []);
});

test('untrusted forwarding headers do not change the login and registration budget', async (context) => {
    const { request } = await fixture(context);
    for (let index = 1; index <= 9; index += 1) {
        const path = index % 2 === 0 ? '/v1/login' : '/v1/register';
        assert.equal(
            (await request('POST', path, { body: {}, clientIp: `192.0.2.${index}` })).status,
            400,
        );
    }
    assert.equal(
        (await request('POST', '/v1/login', { body: {}, clientIp: '198.51.100.1' })).status,
        429,
    );
});

test('trusted proxy sources have separate budgets and share the global cap', async (context) => {
    const { request } = await fixture(context, { MH_SYNC_TRUST_LOCAL_PROXY: '1' });
    const attempt = (clientIp) => request('POST', '/v1/register', { body: {}, clientIp });
    for (let index = 0; index < 10; index += 1) {
        assert.equal((await attempt('192.0.2.1')).status, 400);
    }
    for (let index = 0; index < 20; index += 1) {
        assert.equal((await attempt('192.0.2.1')).status, 429);
    }
    for (const [clientIp, count] of [
        ['192.0.2.2', 10],
        ['192.0.2.3', 9],
    ]) {
        for (let index = 0; index < count; index += 1) {
            assert.equal((await attempt(clientIp)).status, 400);
        }
    }
    assert.equal((await attempt('192.0.2.4')).status, 429);
});

test('snapshots and device access belong to one account', async (context) => {
    const { request, admin, member } = await fixture(context);
    const token = await member();
    const upload = await request('PUT', '/v1/snapshot', {
        token,
        base: 'empty',
        body: snapshot('member'),
    });
    assert.equal(upload.status, 200);
    assert.equal((await request('GET', '/v1/snapshot/1', { token: admin })).status, 404);
    const { data: state } = await request('GET', '/v1/state', { token });
    assert.equal(
        (await request('DELETE', `/v1/devices/${state.device}`, { token: admin })).status,
        200,
    );
    assert.equal((await request('GET', '/v1/state', { token })).status, 200);
    assert.equal((await request('POST', '/v1/logout', { token })).status, 200);
    assert.equal((await request('GET', '/v1/state', { token })).status, 401);
});

test('device recovery requires the password and preserves the ledger and other sessions', async (context) => {
    const { request, admin, member } = await fixture(context, { MH_SYNC_DEVICES: '2' });
    const oldest = await member();
    const original = snapshot('member');
    assert.equal(
        (await request('PUT', '/v1/snapshot', { token: oldest, base: 'empty', body: original }))
            .status,
        200,
    );
    const login = (path, device, secret = password) =>
        request('POST', path, {
            body: { username: 'member', password: secret, device },
        });
    const second = await login('/v1/login', 'second');
    assert.equal(second.status, 200);
    assert.equal((await login('/v1/login', 'replacement')).status, 409);
    const recover = '/v1/login/replace-old-devices';
    assert.equal((await login(recover, 'replacement', 'incorrect-password')).status, 401);
    assert.equal((await request('GET', '/v1/state', { token: oldest })).status, 200);

    const replacement = await login(recover, 'replacement');
    assert.equal(replacement.status, 200);
    assert.equal((await request('GET', '/v1/state', { token: oldest })).status, 401);
    assert.equal((await request('GET', '/v1/state', { token: second.data.token })).status, 200);
    assert.equal((await request('GET', '/v1/state', { token: admin })).status, 200);
    assert.deepEqual(await request('GET', '/v1/snapshot/1', { token: replacement.data.token }), {
        status: 200,
        data: original,
    });
});

test('conditional uploads, retry and restore produce consistent history', async (context) => {
    const { request, member } = await fixture(context, { MH_SYNC_VERSIONS: '2' });
    const token = await member();
    const upload = (body, base) => request('PUT', '/v1/snapshot', { token, base, body });
    const restore = (base) => request('POST', '/v1/restore', { token, base, body: { version: 1 } });
    const original = snapshot('first');
    const first = await upload(original, 'empty');
    assert.equal(first.status, 200);
    assert.deepEqual(await upload(original, 'empty'), first);
    assert.equal((await upload(snapshot('stale'), 'empty')).status, 409);
    const second = await upload(snapshot('second'), first.data.tag);
    assert.equal(second.status, 200);
    assert.equal((await restore(first.data.tag)).status, 409);
    const restored = await restore(second.data.tag);
    assert.equal(restored.status, 200);
    assert.equal(restored.data.number, 3);
    assert.equal(restored.data.digest, first.data.digest);
    assert.deepEqual(await request('GET', '/v1/snapshot/3', { token }), {
        status: 200,
        data: original,
    });
    assert.equal((await request('GET', '/v1/snapshot/1', { token })).status, 404);
});

test('an invalid retained snapshot cannot be restored as a new head', async (context) => {
    const { directory, request, invite, register } = await fixture(context);
    const registration = await register(await invite());
    assert.equal(registration.status, 200);
    const { account, token } = registration.data;
    const first = await request('PUT', '/v1/snapshot', {
        token,
        base: 'empty',
        body: snapshot('first'),
    });
    assert.equal(first.status, 200);
    const second = await request('PUT', '/v1/snapshot', {
        token,
        base: first.data.tag,
        body: snapshot('current'),
    });
    assert.equal(second.status, 200);
    const db = openDatabase(directory);
    try {
        const invalid = snapshot('legacy', { cardSettings: {} });
        db.prepare(
            'UPDATE snapshots SET payload = ?, digest = ? WHERE account = ? AND version = 1',
        ).run(invalid, digest(gunzipSync(invalid)).toString('hex'), account);
    } finally {
        db.close();
    }

    const result = await request('POST', '/v1/restore', {
        token,
        base: second.data.tag,
        body: { version: 1 },
    });
    assert.equal(result.status, 400);
    const { data: state } = await request('GET', '/v1/state', { token });
    assert.equal(state.versions.length, 2);
    assert.deepEqual(state.versions[0], second.data);
});

test('incomplete sessions, extra fields and concatenated gzip streams are rejected', async (context) => {
    const { request, member } = await fixture(context);
    const token = await member();
    const invalidSnapshots = [
        snapshot('first', { online: [{ endAt: null }] }),
        snapshot('first', {
            quickPrices: [
                { itemId: 7, price: 1 },
                { itemId: 7, price: 2 },
            ],
        }),
        snapshot('first', { cardSettings: { cardPrice: '15000', cardCost: true } }),
        snapshot('first', { token: 'fixture-token' }),
        Buffer.concat([snapshot('first'), gzipSync('{}')]),
    ];
    for (const body of invalidSnapshots) {
        assert.equal(
            (await request('PUT', '/v1/snapshot', { token, base: 'empty', body })).status,
            400,
        );
    }
    assert.deepEqual((await request('GET', '/v1/state', { token })).data.versions, []);
});

test('desktop snapshots can omit legacy optional record fields', async (context) => {
    const { request, member } = await fixture(context);
    const token = await member();
    const date = '2024-02-29';
    const body = snapshot('member', {
        accounts: [
            {
                id: 'expense',
                date,
                characterId: 'character',
                kind: 'expense',
                currency: 'rmb',
                category: '装备交易',
                channel: '游戏内',
                amount: 10.5,
                note: '',
                createdAt: 1,
            },
        ],
        online: [
            {
                id: 'online',
                date,
                startAt: 1,
                endAt: 2,
                createdAt: 1,
                characterId: 'character',
                roster: [],
                cardPrice: 15000,
                note: '',
            },
        ],
    });
    const upload = await request('PUT', '/v1/snapshot', { token, base: 'empty', body });
    assert.equal(upload.status, 200);
    assert.deepEqual((await request('GET', '/v1/snapshot/1', { token })).data, body);
});

const adminOrigin = 'https://sync.example.test';

function viaProxy(origin, path, { method = 'GET', cookie, source, body, base, host, bearer } = {}) {
    const headers = { Host: host ?? new URL(adminOrigin).host };
    if (source) headers.Origin = source;
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (base) headers['X-Sync-Base'] = base;
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        if (!Buffer.isBuffer(body)) body = Buffer.from(JSON.stringify(body));
        headers['Content-Length'] = body.length;
    }
    return new Promise((resolve, reject) => {
        const request = httpRequest(`${origin}${path}`, { method, headers }, async (response) => {
            try {
                const chunks = [];
                for await (const chunk of response) chunks.push(chunk);
                resolve(
                    new Response(Buffer.concat(chunks), {
                        status: response.statusCode,
                        headers: response.headers,
                    }),
                );
            } catch (error) {
                reject(error);
            }
        });
        request.on('error', reject);
        request.end(body);
    });
}

function adminRequest(origin, path, options) {
    return viaProxy(origin, `/admin/api${path}`, { source: adminOrigin, ...options });
}

async function adminCookie(origin, username = 'admin', secret = password) {
    const login = await adminRequest(origin, '/login', {
        method: 'POST',
        body: { username, password: secret },
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /__Host-mh-sync-admin=[A-Za-z0-9_-]{43};/u);
    for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict'])
        assert.ok(cookie.includes(flag));
    return cookie.split(';', 1)[0];
}

test('admin access is disabled unless configured', async (context) => {
    const { origin } = await fixture(context);
    assert.equal((await fetch(`${origin}/admin`)).status, 404);
    assert.equal((await adminRequest(origin, '/overview')).status, 404);
});

test('admin data requires a separate administrator session and same-origin writes', async (context) => {
    const { origin, admin, member } = await fixture(context, { MH_SYNC_ADMIN_ORIGIN: adminOrigin });
    await member();
    const page = await viaProxy(origin, '/admin');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/u);
    assert.equal((await adminRequest(origin, '/overview')).status, 401);
    const desktop = await viaProxy(origin, '/admin/api/overview', { bearer: admin });
    assert.equal(desktop.status, 401);
    assert.equal(
        (
            await adminRequest(origin, '/login', {
                method: 'POST',
                body: { username: 'member', password },
            })
        ).status,
        401,
    );
    const cookie = await adminCookie(origin);
    const response = await adminRequest(origin, '/overview', { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(
        (await adminRequest(origin, '/overview', { cookie, host: 'public.example.test' })).status,
        404,
    );
    const { accounts } = await response.json();
    assert.deepEqual(
        accounts.map(({ name }) => name),
        ['admin', 'member'],
    );
    assert.ok(accounts.every((account) => !('password' in account) && !('token' in account)));
    const foreign = await adminRequest(origin, '/invites', {
        method: 'POST',
        cookie,
        source: 'https://foreign.example.test',
        body: { count: 1 },
    });
    assert.equal(foreign.status, 403);
    const missingOrigin = await viaProxy(origin, '/admin/api/invites', { method: 'POST', cookie });
    assert.equal(missingOrigin.status, 403);
    assert.equal((await adminRequest(origin, '/logout', { method: 'POST', cookie })).status, 200);
    assert.equal((await adminRequest(origin, '/overview', { cookie })).status, 401);
});

test('admin batch codes honor quota and account imports preserve version history', async (context) => {
    const { origin, request, register } = await fixture(context, {
        MH_SYNC_ADMIN_ORIGIN: adminOrigin,
        MH_SYNC_ACCOUNTS: '2',
    });
    const cookie = await adminCookie(origin);
    const postInvites = (count) =>
        adminRequest(origin, '/invites', { method: 'POST', cookie, body: { count } });
    assert.equal((await postInvites(3)).status, 409);
    const { issued } = await (await postInvites(2)).json();
    assert.equal(issued.length, 2);
    assert.equal((await postInvites(1)).status, 409);
    const registration = await register(issued[0].code);
    assert.equal(registration.status, 200);
    assert.equal((await register(issued[0].code, 'second')).status, 400);
    const { account: id, token } = registration.data;
    assert.equal((await adminRequest(origin, `/users/${id}`, { cookie })).status, 200);

    const raw = gunzipSync(snapshot('imported'));
    const importLedger = (body, base) =>
        adminRequest(origin, `/users/${id}/snapshots`, { method: 'PUT', cookie, body, base });
    const first = await importLedger(raw, 'empty');
    assert.equal(first.status, 200);
    const { version } = await first.json();
    assert.equal(version.number, 1);
    assert.equal((await importLedger(gunzipSync(snapshot('other')), 'empty')).status, 409);
    assert.equal(
        (await importLedger(gunzipSync(snapshot('bad', { token: 'fixture-token' })), version.tag))
            .status,
        400,
    );
    const updated = await importLedger(gunzipSync(snapshot('new version')), version.tag);
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).version.number, 2);
    const path = `/users/${id}/snapshots/1/export`;
    assert.equal((await adminRequest(origin, path)).status, 401);
    const exported = await adminRequest(origin, path, { cookie });
    assert.equal(exported.status, 200);
    assert.match(
        exported.headers.get('content-disposition'),
        /attachment; filename="member-v1\.json"/u,
    );
    assert.deepEqual(Buffer.from(await exported.arrayBuffer()), raw);
    assert.deepEqual(gunzipSync((await request('GET', '/v1/snapshot/1', { token })).data), raw);
});

test('an invalid admin import leaves the only retained ledger intact', async (context) => {
    const { origin, request, invite, register } = await fixture(context, {
        MH_SYNC_ADMIN_ORIGIN: adminOrigin,
        MH_SYNC_VERSIONS: '1',
    });
    const registration = await register(await invite());
    assert.equal(registration.status, 200);
    const { account: id, token } = registration.data;
    const original = snapshot('existing');
    const uploaded = await request('PUT', '/v1/snapshot', { token, base: 'empty', body: original });
    assert.equal(uploaded.status, 200);
    const cookie = await adminCookie(origin);
    const raw = gunzipSync(snapshot('replacement')).toString('utf8');
    const invalidImports = [
        gunzipSync(snapshot('replacement', { characters: [{ name: '缺少编号' }] })),
        Buffer.from(raw.replace('"exportedAt":0', '"exportedAt":0.0')),
        Buffer.from(raw.replace('"cardPrice":15000', '"cardPrice":null,"cardPr\\u0069ce":15000')),
    ];
    for (const body of invalidImports) {
        const response = await adminRequest(origin, `/users/${id}/snapshots`, {
            method: 'PUT',
            cookie,
            base: uploaded.data.tag,
            body,
        });
        assert.equal(response.status, 400);
    }
    assert.deepEqual((await request('GET', '/v1/state', { token })).data.versions, [uploaded.data]);
    assert.deepEqual((await request('GET', '/v1/snapshot/1', { token })).data, original);
});

test('an admin can reset a user password and revoke the devices without changing the ledger', async (context) => {
    const { origin, request, invite, register } = await fixture(context, {
        MH_SYNC_ADMIN_ORIGIN: adminOrigin,
    });
    const registration = await register(await invite());
    assert.equal(registration.status, 200);
    const { account: id, token } = registration.data;
    const login = (secret) =>
        request('POST', '/v1/login', {
            body: { username: 'member', password: secret, device: '另一台电脑' },
        });
    const second = await login(password);
    assert.equal(second.status, 200);
    const upload = await request('PUT', '/v1/snapshot', {
        token,
        base: 'empty',
        body: snapshot('member'),
    });
    assert.equal(upload.status, 200);

    const path = `/users/${id}/password`;
    assert.equal((await adminRequest(origin, path, { method: 'POST', bearer: token })).status, 401);
    const cookie = await adminCookie(origin);
    assert.equal(
        (await viaProxy(origin, `/admin/api${path}`, { method: 'POST', cookie })).status,
        403,
    );
    const overview = await (await adminRequest(origin, '/overview', { cookie })).json();
    const admin = overview.accounts.find((account) => account.admin);
    assert.equal(
        (await adminRequest(origin, `/users/${admin.id}/password`, { method: 'POST', cookie }))
            .status,
        403,
    );
    const result = await adminRequest(origin, path, { method: 'POST', cookie });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    const { password: generated } = await result.json();
    assert.match(generated, /^[A-Za-z0-9_-]{24}$/u);
    for (const oldToken of [token, second.data.token]) {
        assert.equal((await request('GET', '/v1/state', { token: oldToken })).status, 401);
    }
    assert.equal((await request('POST', '/v1/logout', { token })).status, 200);
    assert.equal((await login(password)).status, 401);
    const next = await login(generated);
    assert.equal(next.status, 200);
    assert.equal(next.data.account, id);
    const { data: state } = await request('GET', '/v1/state', { token: next.data.token });
    assert.deepEqual(state.versions, [upload.data]);
    assert.equal(state.devices.length, 1);
});

test('console recovery retains the administrator account and invalidates old browser and desktop sessions', async (context) => {
    const { directory, origin, request, admin, member } = await fixture(context, {
        MH_SYNC_ADMIN_ORIGIN: adminOrigin,
    });
    const memberToken = await member();
    const cookie = await adminCookie(origin);
    const upload = await request('PUT', '/v1/snapshot', {
        token: admin,
        base: 'empty',
        body: snapshot('admin'),
    });
    assert.equal(upload.status, 200);
    const before = await (await adminRequest(origin, '/overview', { cookie })).json();
    const adminId = before.accounts.find((account) => account.admin).id;
    const newPassword = 'new-fixture-admin-password';
    const db = openDatabase(directory);
    try {
        await assert.rejects(resetAdmin(db, 'member', newPassword), { status: 409 });
        assert.equal((await adminRequest(origin, '/overview', { cookie })).status, 200);
        assert.equal((await request('GET', '/v1/state', { token: admin })).status, 200);
        await resetAdmin(db, 'new_admin', newPassword);
    } finally {
        db.close();
    }
    assert.equal((await adminRequest(origin, '/overview', { cookie })).status, 401);
    assert.equal((await request('GET', '/v1/state', { token: admin })).status, 401);
    assert.equal((await request('GET', '/v1/state', { token: memberToken })).status, 200);
    const browserLogin = (username, secret) =>
        adminRequest(origin, '/login', { method: 'POST', body: { username, password: secret } });
    assert.equal((await browserLogin('admin', password)).status, 401);
    assert.equal((await browserLogin('new_admin', password)).status, 401);
    const nextCookie = await adminCookie(origin, 'new_admin', newPassword);
    const after = await (
        await adminRequest(origin, `/users/${adminId}`, { cookie: nextCookie })
    ).json();
    assert.equal(after.account.name, 'new_admin');
    assert.equal(after.account.admin, 1);
    assert.deepEqual(after.versions, [upload.data]);
});
