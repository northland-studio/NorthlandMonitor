/**
 * 同步式动作执行：把「审批通过的动作」塞进队列，等 Agent 长轮询取走并回传结果。
 *
 * 用途：面板的同步操作（终端、SSH 配置、公钥管理）需要立刻拿到结果，
 * 而不是像「动作」页那样先提交再等人去看列表。
 *
 * 安全边界不变：
 *  - 仍然走 actions 表 + 审批字段（approved_by 记操作人与 :auto 后缀）
 *  - Agent 侧依旧只执行本地白名单动作，参数二次校验
 *  - 调用方必须是管理员（路由层 requireAdmin）
 */
'use strict';

const { db } = require('../db');

const DEFAULT_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 250;

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

/**
 * 入队并等待结果
 * @param {{serverId:number, type:string, params?:object, by?:string, reason?:string, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, output:string, error:string|null, status:string, actionId:number|null}>}
 */
async function runAction({ serverId, type, params = {}, by = 'system', reason = '', timeoutMs = DEFAULT_TIMEOUT_MS }) {
    const server = db.prepare('SELECT id, status FROM servers WHERE id = ? AND deleted_at IS NULL').get(Number(serverId));
    if (!server) return { ok: false, output: '', error: '节点不存在或已删除', status: 'missing', actionId: null };
    if (server.status !== 'online') return { ok: false, output: '', error: '节点当前离线，无法执行远程操作', status: 'offline', actionId: null };

    const now = Date.now();
    const info = db
        .prepare(
            `INSERT INTO actions (server_id, type, params, status, reason, requested_by, approved_by, created_at, approved_at)
             VALUES (?, ?, ?, 'approved', ?, ?, ?, ?, ?)`
        )
        .run(serverId, type, JSON.stringify(params || {}), String(reason || '').slice(0, 200), by, `${by}:auto`, now, now);

    const actionId = Number(info.lastInsertRowid);
    const deadline = Date.now() + Math.max(3000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);

    for (;;) {
        const row = db.prepare('SELECT status, output, error FROM actions WHERE id = ?').get(actionId);
        if (!row) return { ok: false, output: '', error: '动作记录丢失', status: 'missing', actionId };
        if (row.status === 'done' || row.status === 'failed') {
            return {
                ok: row.status === 'done',
                output: String(row.output || ''),
                error: row.error || null,
                status: row.status,
                actionId
            };
        }
        if (Date.now() >= deadline) {
            db.prepare("UPDATE actions SET status = 'failed', finished_at = ?, error = ? WHERE id = ? AND status IN ('approved','running')").run(
                Date.now(),
                '面板等待超时（Agent 未在限定时间内回传结果）',
                actionId
            );
            return { ok: false, output: '', error: '等待节点响应超时，请稍后重试', status: 'timeout', actionId };
        }
        await sleep(POLL_INTERVAL_MS);
    }
}

/** 解析动作输出的 JSON（终端/SSH 类动作统一返回 JSON 字符串） */
function parseOutput(result, fallback = {}) {
    if (!result || !result.output) return fallback;
    try {
        const v = JSON.parse(result.output);
        return v && typeof v === 'object' ? v : fallback;
    } catch {
        return fallback;
    }
}

module.exports = { runAction, parseOutput };
