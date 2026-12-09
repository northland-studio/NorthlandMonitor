/**
 * 敏感配置加密（AES-256-GCM）
 *
 * 用途：SMTP 密码、七牛 AK/SK 落库前加密，避免 .db 泄漏即拿到凭据。
 * 密钥来源优先级：SECRET_KEY(hex64 或任意长口令) > SECRET_KEY_FILE > 自动生成 data/.secret
 * 密文格式：enc:v1:<iv_b64>:<tag_b64>:<ct_b64>
 * 兼容：不带 enc:v1: 前缀的值按明文原样返回（历史数据无需迁移即可读）。
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PREFIX = 'enc:v1:';
let cachedKey = null;

function dataDir() {
    const dbFile = process.env.DB_FILE || path.join(__dirname, '..', '..', 'data', 'monitor.db');
    return path.dirname(dbFile);
}

function keyFile() {
    return process.env.SECRET_KEY_FILE || path.join(dataDir(), '.secret');
}

function loadKey() {
    if (cachedKey) return cachedKey;

    const envKey = String(process.env.SECRET_KEY || '').trim();
    if (envKey) {
        cachedKey = /^[0-9a-f]{64}$/i.test(envKey) ? Buffer.from(envKey, 'hex') : crypto.createHash('sha256').update(envKey).digest();
        return cachedKey;
    }

    const file = keyFile();
    try {
        const hex = fs.readFileSync(file, 'utf8').trim();
        if (/^[0-9a-f]{64}$/i.test(hex)) {
            cachedKey = Buffer.from(hex, 'hex');
            return cachedKey;
        }
    } catch {
        /* 不存在则创建 */
    }

    const key = crypto.randomBytes(32);
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, key.toString('hex') + '\n', { mode: 0o600 });
        console.log(`[secret] 已生成新的加密密钥：${file}（请备份，丢失后需重新录入 SMTP/七牛凭据）`);
    } catch (e) {
        console.error('[secret] 写入密钥文件失败，本次使用临时密钥（重启后密文不可解）：', e.message);
    }
    cachedKey = key;
    return cachedKey;
}

function encrypt(plain) {
    const value = String(plain ?? '');
    if (!value) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
    const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return PREFIX + [iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

function decrypt(stored) {
    const value = String(stored ?? '');
    if (!value) return '';
    if (!value.startsWith(PREFIX)) return value;
    try {
        const [ivB64, tagB64, ctB64] = value.slice(PREFIX.length).split(':');
        const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
    } catch (e) {
        console.error('[secret] 解密失败（密钥可能已更换）：', e.message);
        return '';
    }
}

function isEncrypted(v) {
    return String(v ?? '').startsWith(PREFIX);
}

/** 便于展示：保留首尾各 2 个字符 */
function maskSecret(v) {
    const s = String(v ?? '');
    if (!s) return '';
    if (s.length <= 6) return '******';
    return s.slice(0, 2) + '******' + s.slice(-2);
}

module.exports = { encrypt, decrypt, isEncrypted, maskSecret, keyFile };
