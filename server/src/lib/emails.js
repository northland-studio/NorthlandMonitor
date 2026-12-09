/**
 * 邮箱地址解析与校验
 *
 * 历史坑：前端曾把正则写成 /[,;\\s]+/（字符类里是「反斜杠」和字母 s），
 * 于是 "studio@x.com" 被切成 ["", "tudio@x.com"]，收件人静默损坏。
 * 这里统一用正确写法 /[,;\s]+/，并对每个地址做二次校验。
 */
'use strict';

const EMAIL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** 规范化：去空白、小写 */
function normalizeEmail(raw) {
    return String(raw ?? '').trim().toLowerCase();
}

function isValidEmail(raw) {
    const v = normalizeEmail(raw);
    if (!v || v.length > 254) return false;
    if (v.includes('..')) return false;
    return EMAIL_RE.test(v);
}

/**
 * 解析收件人列表（逗号 / 分号 / 空白分隔）
 * @returns {{valid: string[], invalid: string[]}}
 */
function parseEmailsDetailed(raw) {
    const parts = String(raw ?? '')
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    const valid = [];
    const invalid = [];
    for (const p of parts) {
        if (isValidEmail(p)) {
            if (!valid.includes(normalizeEmail(p))) valid.push(normalizeEmail(p));
        } else {
            invalid.push(p);
        }
    }
    return { valid, invalid };
}

/** 只要合法地址 */
function parseEmails(raw) {
    return parseEmailsDetailed(raw).valid;
}

/** 洗一遍用户输入：保留合法地址并用 ", " 连接 */
function cleanEmailList(raw) {
    return parseEmails(raw).join(', ');
}

module.exports = { normalizeEmail, isValidEmail, parseEmails, parseEmailsDetailed, cleanEmailList, EMAIL_RE };
