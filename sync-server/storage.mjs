import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const defaultData = fileURLToPath(new URL('./data/', import.meta.url));
const schema = `
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    password BLOB NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0,
    head INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS sole_admin ON accounts(admin) WHERE admin = 1;
CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    code BLOB NOT NULL UNIQUE,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL REFERENCES accounts(id),
    name TEXT NOT NULL,
    token BLOB NOT NULL UNIQUE,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
    account TEXT NOT NULL REFERENCES accounts(id),
    version INTEGER NOT NULL,
    digest TEXT NOT NULL,
    created INTEGER NOT NULL,
    counts TEXT NOT NULL,
    payload BLOB NOT NULL,
    PRIMARY KEY (account, version)
);
CREATE TABLE IF NOT EXISTS snapshot_usage (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bytes INTEGER NOT NULL CHECK (bytes >= 0)
);
CREATE TRIGGER IF NOT EXISTS snapshot_usage_insert AFTER INSERT ON snapshots BEGIN
    UPDATE snapshot_usage SET bytes = bytes + length(NEW.payload) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS snapshot_usage_delete AFTER DELETE ON snapshots BEGIN
    UPDATE snapshot_usage SET bytes = bytes - length(OLD.payload) WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS snapshot_usage_update AFTER UPDATE OF payload ON snapshots BEGIN
    UPDATE snapshot_usage SET bytes = bytes + length(NEW.payload) - length(OLD.payload) WHERE id = 1;
END;

`;

export class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function requireCondition(condition, status, message) {
    if (!condition) throw new ApiError(status, message);
}

export function openDatabase(directory = process.env.MH_SYNC_DATA || defaultData) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, 'sync.sqlite3'), { timeout: 5000 });
    try {
        db.exec('PRAGMA journal_mode = WAL;');
        transaction(db, true, () => {
            db.exec(schema);
            if (!db.prepare('SELECT 1 FROM snapshot_usage WHERE id = 1').get()) {
                db.exec(
                    'INSERT INTO snapshot_usage SELECT 1, coalesce(sum(length(payload)), 0) FROM snapshots',
                );
            }
        });
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

// The callback is synchronous so a shared SQLite connection cannot interleave transactions.
export function transaction(db, write, operation) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
        const result = operation();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

export function nowSeconds() {
    return Math.floor(Date.now() / 1000);
}

export function digest(value) {
    return createHash('sha256').update(value).digest();
}

export function identifier() {
    return randomBytes(16).toString('hex');
}

export async function passwordHash(password, salt = randomBytes(16)) {
    const key = await deriveKey(password, salt, 64, {
        N: 2 ** 15,
        r: 8,
        p: 3,
        maxmem: 48 * 1024 ** 2,
    });
    return Buffer.concat([salt, key]);
}

export function validateCredentials(username, password) {
    requireCondition(
        typeof username === 'string' &&
            username.length >= 3 &&
            username.length <= 32 &&
            !/[^a-z0-9_]/u.test(username),
        400,
        '用户名须为 3–32 位小写字母、数字或下划线',
    );
    const length = typeof password === 'string' ? [...password].length : 0;
    requireCondition(length >= 12 && length <= 128, 400, '密码长度须为 12–128 个字符');
}

export async function createAdmin(db, username, password) {
    validateCredentials(username, password);
    const hash = await passwordHash(password);
    transaction(db, true, () => {
        const admin = db.prepare('SELECT 1 FROM accounts WHERE admin = 1').get();
        requireCondition(!admin, 409, '管理员已存在');
        const existing = db.prepare('SELECT 1 FROM accounts WHERE name = ?').get(username);
        requireCondition(!existing, 409, '用户名已被使用');
        db.prepare('INSERT INTO accounts (id, name, password, admin) VALUES (?, ?, ?, 1)').run(
            identifier(),
            username,
            hash,
        );
    });
}

// The caller holds an immediate transaction through the credential change and device revocation.
export function replaceCredentials(db, accountId, username, hash) {
    db.prepare('UPDATE accounts SET name = ?, password = ? WHERE id = ?').run(
        username,
        hash,
        accountId,
    );
    db.prepare('DELETE FROM devices WHERE account = ?').run(accountId);
}

export async function resetAdmin(db, username, password) {
    validateCredentials(username, password);
    const hash = await passwordHash(password);
    transaction(db, true, () => {
        const admin = db.prepare('SELECT id FROM accounts WHERE admin = 1').get();
        requireCondition(admin, 404, '管理员尚未创建，请先运行 npm run admin');
        const conflict = db
            .prepare('SELECT 1 FROM accounts WHERE name = ? AND id <> ?')
            .get(username, admin.id);
        requireCondition(!conflict, 409, '用户名已被使用');
        replaceCredentials(db, admin.id, username, hash);
    });
}

export function passwordMatches(account, hash) {
    return Boolean(
        account &&
        account.password.length === hash.length &&
        timingSafeEqual(hash, account.password),
    );
}

// Both callers hold an immediate write transaction through allocation and insertion.
export function issueInvites(db, limit, count) {
    const now = nowSeconds();
    db.prepare('DELETE FROM invites WHERE expires <= ?').run(now);
    const { total } = db
        .prepare(
            `
        SELECT (SELECT count(*) FROM accounts WHERE admin = 0) + (SELECT count(*) FROM invites) AS total
    `,
        )
        .get();
    requireCondition(
        total + count <= limit,
        409,
        `受邀名额不足，当前剩余 ${Math.max(0, limit - total)} 个`,
    );
    const expiresAt = now + 7 * 86400;
    const insert = db.prepare('INSERT INTO invites VALUES (?, ?, ?)');
    return Array.from({ length: count }, () => {
        const code = randomBytes(24).toString('base64url');
        const id = identifier();
        insert.run(id, digest(code), expiresAt);
        return { code, id };
    });
}
