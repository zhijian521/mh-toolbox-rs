import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { ApiError, createAdmin, openDatabase, resetAdmin } from './storage.mjs';

async function run() {
    if (!process.stdin.isTTY) throw new ApiError(400, '请在服务器的交互终端管理管理员凭据');
    const resetting = process.argv.includes('--reset');
    process.umask(0o077);
    let hidden = false;
    const output = new Writable({
        write(chunk, encoding, callback) {
            if (!hidden) process.stdout.write(chunk, encoding);
            callback();
        },
    });
    const terminal = createInterface({
        input: process.stdin,
        output,
        terminal: true,
        historySize: 0,
    });
    async function askPassword(prompt) {
        process.stdout.write(prompt);
        hidden = true;
        try {
            return await terminal.question('');
        } finally {
            hidden = false;
            process.stdout.write('\n');
        }
    }

    try {
        const username = (
            await terminal.question(resetting ? '新的管理员用户名：' : '管理员用户名：')
        ).trim();
        const password = await askPassword(resetting ? '新的管理员密码：' : '管理员密码：');
        if (password !== (await askPassword('再次输入密码：')))
            throw new ApiError(400, '两次密码不一致');
        const db = openDatabase();
        try {
            const save = resetting ? resetAdmin : createAdmin;
            await save(db, username, password);
            console.log(resetting ? '管理员凭据已重置，请用新凭据重新登录' : '管理员已创建');
        } finally {
            db.close();
        }
    } finally {
        terminal.close();
    }
}

try {
    await run();
} catch (error) {
    console.error(
        error instanceof ApiError ? error.message : '无法更新管理员凭据，请检查数据目录权限',
    );
    process.exitCode = 1;
}
