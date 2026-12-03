import { isObject, parseJson } from './ledger.mjs';
import { requireCondition } from './storage.mjs';

export async function readBody(request, maximum) {
    const length = Number(request.headers['content-length']);
    requireCondition(
        Number.isSafeInteger(length) && length > 0 && length <= maximum,
        413,
        '请求内容超过上限或为空',
    );
    const body = Buffer.allocUnsafe(length);
    let size = 0;
    for await (const chunk of request) {
        requireCondition(size + chunk.length <= length, 400, '请求内容长度不符');
        chunk.copy(body, size);
        size += chunk.length;
    }
    requireCondition(size === length, 400, '请求内容不完整');
    return body;
}

export async function readJson(request) {
    const body = parseJson(await readBody(request, 4096));
    requireCondition(isObject(body), 400, '请求格式错误');
    return body;
}
