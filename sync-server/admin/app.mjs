const $ = (id) => document.getElementById(id);
const api = '/admin/api';
const maxFile = 32 * 1024 ** 2;
let overview;
let ledger;
let pendingImport;
let issued = [];
let busy = false;

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function action(text, handler, className) {
    const node = element('button', text, className);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
}

function notice(text, error = false) {
    $('notice').textContent = text;
    $('notice').classList.toggle('error', error);
    $('notice').hidden = !text;
}

async function request(path, options = {}) {
    const response = await fetch(`${api}${path}`, { cache: 'no-store', ...options });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.status = response.status;
    throw error;
}

function post(path, body) {
    return request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

function renderIssued() {
    $('issued').hidden = issued.length === 0;
    $('codes').value = issued.map(({ code }) => code).join('\n');
}

function loggedOut() {
    overview = undefined;
    ledger = undefined;
    pendingImport = undefined;
    issued = [];
    $('admin-name').textContent = '';
    $('login-form').reset();
    $('filter').value = '';
    $('accounts').replaceChildren();
    $('invites').replaceChildren();
    renderIssued();
    renderLedger();
    if ($('confirm').open) $('confirm').close();
    if ($('password-reset').open) $('password-reset').close();
    $('password-reset-value').value = '';
    $('session').hidden = true;
    $('dashboard').hidden = true;
    $('login').hidden = false;
}

async function run(operation) {
    if (busy) return;
    busy = true;
    document.querySelector('main').setAttribute('aria-busy', 'true');
    notice('');
    try {
        await operation();
    } catch (error) {
        if (error.status === 401 && overview) loggedOut();
        notice(error.message, true);
    } finally {
        busy = false;
        document.querySelector('main').removeAttribute('aria-busy');
    }
}

const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const size = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

function renderAccounts() {
    const filter = $('filter').value.trim().toLowerCase();
    const rows = overview.accounts
        .filter((account) => account.name.includes(filter))
        .map((account) => {
            const row = element('tr');
            const selected = ledger?.account.id === account.id;
            row.classList.toggle('selected', selected);
            const label = element('td');
            const select = action(
                account.name,
                (event) => {
                    const preserveFocus = event.detail === 0;
                    void run(async () => {
                        await openAccount(account.id);
                        if (preserveFocus)
                            $('accounts').querySelector('button[aria-pressed="true"]')?.focus();
                    });
                },
                'quiet',
            );
            select.setAttribute('aria-pressed', String(selected));
            label.append(select);
            if (account.admin) label.append(element('small', '管理员'));
            row.append(
                label,
                element('td', account.devices),
                element('td', account.head || '—'),
                element('td', account.updatedAt === null ? '—' : date.format(account.updatedAt)),
            );
            return row;
        });
    if (!rows.length) {
        const row = element('tr');
        const empty = element('td', '没有匹配的用户', 'muted');
        empty.colSpan = 4;
        row.append(empty);
        rows.push(row);
    }
    $('accounts').replaceChildren(...rows);
}

function renderLedger() {
    const list = $('versions');
    $('ledger').hidden = !ledger;
    list.replaceChildren();
    $('ledger-title').textContent = ledger ? `${ledger.account.name} 的账本` : '';
    if (!ledger) return;
    $('reset-user-password').hidden = Boolean(ledger.account.admin);
    $('ledger-empty').hidden = ledger.versions.length > 0;
    for (const version of ledger.versions) {
        const row = element('li');
        const info = element('div');
        const { characters, accounts, income, goals, warehouse } = version.counts;
        const current = version.number === ledger.account.head ? ' · 当前' : '';
        info.append(
            element('strong', `版本 ${version.number}${current}`),
            element('small', date.format(version.createdAt), 'muted'),
            element(
                'small',
                `${characters} 个角色 · ${accounts} 笔账目 · ${income} 条收益 · ${goals} 个目标 · ${warehouse} 件库存`,
                'muted',
            ),
        );
        const buttons = element('div', undefined, 'actions');
        const base = `${api}/users/${ledger.account.id}/snapshots/${version.number}`;
        const view = element('a', '查看', 'link');
        view.href = `${base}/view`;
        view.target = '_blank';
        view.rel = 'noopener';
        const download = element('a', '导出 JSON', 'link');
        download.href = `${base}/export`;
        download.download = `${ledger.account.name}-v${version.number}.json`;
        buttons.append(view, download);
        row.append(info, buttons);
        list.append(row);
    }
}

async function openAccount(id) {
    ledger = await request(`/users/${id}`);
    renderAccounts();
    renderLedger();
}

async function refresh() {
    overview = await request('/overview');
    $('admin-name').textContent = overview.admin;
    $('account-count').textContent = overview.accounts.length;
    $('version-count').textContent = overview.storage.versions;
    $('storage').textContent = `${size.format(overview.storage.bytes / 1024 ** 2)} MiB`;
    $('available').textContent = overview.available;
    $('invite-count').max = Math.max(1, Math.min(50, overview.available));
    $('invite-form').querySelector('button').disabled = overview.available === 0;
    const active = new Set(overview.invites.map(({ id }) => id));
    issued = issued.filter(({ id }) => active.has(id));
    renderIssued();
    const invites = overview.invites.map((item) => {
        const row = element('li');
        const info = element('div');
        info.append(
            element('code', item.id.slice(0, 8)),
            element('small', `有效至 ${date.format(item.expiresAt)}`, 'muted'),
        );
        row.append(
            info,
            action(
                '撤销',
                () =>
                    void run(async () => {
                        await request(`/invites/${item.id}`, { method: 'DELETE' });
                        await refresh();
                        notice('邀请码已撤销。');
                    }),
            ),
        );
        return row;
    });
    $('invites').replaceChildren(
        ...(invites.length ? invites : [element('li', '暂时没有未使用的邀请码。', 'muted')]),
    );
    if (ledger && overview.accounts.some(({ id }) => id === ledger.account.id))
        await openAccount(ledger.account.id);
    else {
        ledger = undefined;
        renderAccounts();
        renderLedger();
    }
    $('login').hidden = true;
    $('session').hidden = false;
    $('dashboard').hidden = false;
}

$('login-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
        const form = event.currentTarget;
        const values = new FormData(form);
        form.elements.password.value = '';
        await post('/login', {
            username: values.get('username').trim(),
            password: values.get('password'),
        });
        await refresh();
    });
});
$('logout').addEventListener(
    'click',
    () =>
        void run(async () => {
            await post('/logout');
            loggedOut();
        }),
);
$('refresh').addEventListener('click', () => void run(refresh));
$('filter').addEventListener('input', () => {
    if (overview) renderAccounts();
});
$('invite-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
        ({ issued } = await post('/invites', { count: $('invite-count').valueAsNumber }));
        renderIssued();
        await refresh();
        notice('邀请码已生成，请复制并妥善发送。');
    });
});
$('copy').addEventListener(
    'click',
    () =>
        void run(async () => {
            if (!issued.length) return;
            await navigator.clipboard.writeText($('codes').value);
            notice('已复制本批邀请码。');
        }),
);
$('clear-codes').addEventListener('click', () => {
    issued = [];
    renderIssued();
});

$('choose-file').addEventListener('click', () => {
    if (!busy && ledger) $('file').click();
});
$('file').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!ledger || !file || busy) return;
    if (!file.size || file.size > maxFile) {
        notice('请选择非空、大小不超过 32 MiB 的 JSON 账本。', true);
        return;
    }
    const { id, name, head } = ledger.account;
    const base = ledger.versions[0]?.tag ?? 'empty';
    pendingImport = { id, file, base };
    const current = head ? `当前版本 ${head}` : '当前没有云端账本';
    $('confirm-text').textContent =
        `把「${file.name}」写入 ${name} 的云端账本？${current}。导入会更新云端，用户可在客户端手动拉取。`;
    $('confirm').showModal();
});
$('cancel-import').addEventListener('click', () => $('confirm').close());
$('confirm').addEventListener('close', () => {
    pendingImport = undefined;
});
$('confirm-import').addEventListener('click', () => {
    if (!pendingImport) return;
    const { id, file, base } = pendingImport;
    $('confirm').close();
    void run(async () => {
        const { version } = await request(`/users/${id}/snapshots`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-Sync-Base': base },
            body: file,
        });
        await refresh();
        notice(`导入完成，当前为云端版本 ${version.number}。`);
    });
});

const passwordReset = $('password-reset');
const resetValue = $('password-reset-value');
const cancelReset = $('cancel-password-reset');
const confirmReset = $('confirm-password-reset');
const copyReset = $('copy-reset-password');

$('reset-user-password').addEventListener('click', () => {
    if (busy || !ledger || ledger.account.admin) return;
    $('password-reset-message').textContent =
        `为「${ledger.account.name}」生成新密码？该用户的所有同步设备都会退出登录。`;
    $('password-reset-result').hidden = true;
    resetValue.value = '';
    cancelReset.textContent = '取消';
    confirmReset.hidden = false;
    copyReset.hidden = true;
    passwordReset.showModal();
});
cancelReset.addEventListener('click', () => passwordReset.close());
passwordReset.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
});
passwordReset.addEventListener('close', () => {
    resetValue.value = '';
});
confirmReset.addEventListener('click', () => {
    if (!ledger || busy) return;
    const { id, name } = ledger.account;
    void run(async () => {
        cancelReset.disabled = true;
        confirmReset.disabled = true;
        try {
            const { password } = await request(`/users/${id}/password`, { method: 'POST' });
            $('password-reset-message').textContent = `「${name}」的密码已重置。`;
            $('password-reset-status').textContent =
                '关闭后将无法再次查看，请复制后私下发给该用户。';
            resetValue.value = password;
            $('password-reset-result').hidden = false;
            cancelReset.textContent = '完成';
            confirmReset.hidden = true;
            copyReset.hidden = false;
            copyReset.focus();
            const account = overview?.accounts.find((entry) => entry.id === id);
            if (account) {
                account.devices = 0;
                renderAccounts();
            }
        } catch (error) {
            passwordReset.close();
            throw error;
        } finally {
            confirmReset.disabled = false;
            cancelReset.disabled = false;
        }
    });
});
copyReset.addEventListener('click', async () => {
    if (!resetValue.value) return;
    try {
        await navigator.clipboard.writeText(resetValue.value);
        $('password-reset-status').textContent = '已复制，请私下发给该用户。';
    } catch {
        resetValue.focus();
        resetValue.select();
        $('password-reset-status').textContent = '已选中新密码，请手动复制。';
    }
});

void run(async () => {
    try {
        await refresh();
    } catch (error) {
        if (error.status !== 401) throw error;
        loggedOut();
    }
});
