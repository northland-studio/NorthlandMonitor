# 部署与迁移说明（Northland Monitor v2）

## 0. v2.1 首次部署清单（先读这段）

v2.1 相对 v2.0 有**数据库迁移**（`PRAGMA user_version` v1→v4）与**新的加密主密钥**，按顺序做：

```bash
# 1) 备份（WAL 模式必须连 -wal/-shm 一起备份）
sqlite3 /var/www/monitor-v2/server/data/monitor.db ".backup '/root/monitor-$(date +%F).db'"

# 2) 生成/确认加密主密钥（加密 SMTP 密码与七牛 AK/SK）
#    已有 SECRET_KEY 就沿用；没有的话首次启动会生成 server/data/.secret（0600）
#    迁移服务器时必须把这个值一起搬走，否则历史密文解不开
echo "SECRET_KEY=$(openssl rand -hex 32)" >> /var/www/monitor-v2/server/.env

# 3) 换代码
rsync -a --delete /root/stage/web/dist/  /var/www/monitor-v2/web/dist/
rsync -a /root/stage/server/src/         /var/www/monitor-v2/server/src/
cp /root/stage/server/install/agent.js   /var/www/monitor-v2/server/install/agent.js
cp /root/stage/server/scripts/mail-diagnose.cjs /var/www/monitor-v2/server/scripts/

# 4) 装依赖（v2.1 新增 nodemailer 之外的 lib 均无新依赖，但仍建议 npm ci）
cd /var/www/monitor-v2/server && npm install --omit=dev

# 5) 自检 → 重启 → 验证
npm run test:guard && npm run test:smoke
node --check src/index.js
pm2 restart monitor-v2 --update-env
curl -s https://monitor.xuanjian.top/api/health

# 6) 邮件链路体检（这一步能直接告出「为什么发不出去」）
npm run mail:diagnose -- --verify
```

**上线后必做的一件事**：打开面板「设置 → 邮件通知」，确认「通道状态」是「配置完整」，
用「发送测试邮件」实发一封验证。v2.0 的邮件是静默失败的，v2.1 每条发信都会落 `mail_log`，
发不出去会在页面上直接显示错误原因。

Agent 升级（所有节点都要做，v2.0 的 Agent 有命令注入）：

```bash
curl -fsSL https://<主控域名>/install/agent.sh | sudo bash -s -- --master https://<主控域名> --token <一次性Token>
# 或就地替换
scp agent/agent.js root@<host>:/opt/xuanjian-agent/agent.js && ssh root@<host> systemctl restart xuanjian-agent
```

## 1. 环境事实

| 角色 | 主机 | 路径 / 服务 |
| --- | --- | --- |
| 主控（面板 + API） | HK `64.90.13.2`（Ubuntu 24.04，2C/2G） | `/var/www/monitor-v2`，pm2 `monitor-v2`，监听 `127.0.0.1:3004`，nginx `monitor.xuanjian.top` |
| 节点 | HK 本机 | systemd `xuanjian-agent` |
| 节点 | 115 `115.190.153.44`（Ubuntu 24.04.4） | systemd `xuanjian-agent` |
| 节点 | 群机器人 `43.248.3.161:20043`（Ubuntu 22.04） | systemd `xuanjian-agent` |
| 旧面板（保留回滚） | HK | `/var/www/monitor`，pm2 `monitor`，`:3002` |

## 2. 发布流程

```powershell
# 本地：构建前端
cd H:\chengxuyuanma\monitor-v2\web
npm install
npm run build

# 打包 server + web/dist 上传（示例）
# 然后到 HK 解包、rsync 到 /var/www/monitor-v2、重启 pm2
```

HK 上关键步骤：

```bash
rsync -a --delete /root/stage/web/dist/ /var/www/monitor-v2/web/dist/
rsync -a /root/stage/server/src/ /var/www/monitor-v2/server/src/
cp /root/stage/server/install/agent.js /var/www/monitor-v2/server/install/agent.js
cd /var/www/monitor-v2/server && node --check src/index.js
pm2 restart monitor-v2 --update-env
curl -s https://monitor.xuanjian.top/api/health
```

## 3. Agent 升级

```bash
# 单台
scp agent.js root@<host>:/opt/xuanjian-agent/agent.js
ssh root@<host> 'node --check /opt/xuanjian-agent/agent.js && systemctl restart xuanjian-agent'

# 群机器人服务器（HK 无密钥，需从本机用密码 SSH，或手动执行）
```

## 4. 新增节点

1. 面板「添加节点」→ 生成命令
2. 目标机执行 `curl -fsSL https://monitor.xuanjian.top/install/agent.sh | sudo bash -s -- --master ... --token ...`
3. 面板重命名节点，按需在「设置」调整告警阈值

## 5. 回滚

```bash
# 面板回滚到旧版（3002）
sed -i 's|proxy_pass http://127.0.0.1:3004|proxy_pass http://127.0.0.1:3002|' /etc/nginx/sites-enabled/monitor
nginx -t && systemctl reload nginx

# 停用新面板
pm2 stop monitor-v2

# 停用某节点 Agent
systemctl disable --now xuanjian-agent
```

## 6. 备份

需要备份的文件：

- `/var/www/monitor-v2/server/data/monitor.db`（SQLite，WAL 模式，需连同 `-wal`/`-shm`）
- `/var/www/monitor-v2/server/.env`

建议加入官网每日备份脚本（`/var/www/xuanjian-guild/scripts/backup-to-qiniu.js` 同类逻辑）。

## 7. 旧版面板（legacy）

旧面板 `/var/www/monitor`（pm2 `monitor`，:3002）保留，用于 PostgreSQL 管理 / AI 日志分析 / 文件管理 / Superskin 等功能：

- 入口：`https://monitor.xuanjian.top/legacy/`（nginx 反代到 3002，包含 WebSocket 升级头，支持旧版实时日志流）
- 下线：删除 nginx `monitor` 站点里的 `location /legacy/` 段 → `nginx -t && systemctl reload nginx` → `pm2 delete monitor`

## 8. 安全边界

- Agent 不监听端口，只出站 HTTPS
- 注册使用一次性 Token（10 分钟，用过即废）
- 每台节点持有独立 Token，哈希存储于主控
- 远程操作：主控审批 + Agent 侧白名单/参数/时效三重校验，动作记录写入审计
- 面板登录：邮箱验证码（仅名单内运维），会话 24 小时 HttpOnly Cookie
- nginx 侧仅暴露 443，3004 只监听 127.0.0.1

## 9. 运维名单迁移

旧版名单在 `/var/www/monitor/operators.json`，已导入新版 `operators` 表：

```bash
# 重新导入（幂等，已存在的邮箱跳过）
bash scripts/import-operators.sh
```

导入后默认均为只读运维；管理员仅 `northland@xuanjian.top`。

## 10. v2.1.0 线上实例（2026-12-10 部署记录）

| 项 | 值 |
| --- | --- |
| 主机 | `143.20.156.16`（4 核 / 8G，Ubuntu 26.04 LTS，内网名 ZT1356437450） |
| 代码路径 | `/opt/northland-monitor`（`server/` 主控、`web/dist` 前端、`agent/agent.js`） |
| 数据库 | `/opt/northland-monitor/server/data/monitor.db`（schema v4，WAL） |
| 加密密钥 | `/opt/northland-monitor/server/.env` 内 `SECRET_KEY`（**必须备份，丢失后 SMTP/七牛凭据需重新录入**） |
| 进程守护 | systemd `northland-monitor.service`（`Restart=always`，日志 `/var/log/northland-monitor.log`） |
| 监听 | `127.0.0.1:3004` |
| 反代 | nginx `monitor.xuanjian.top`（80）→ 3004；另开 `:8080 default_server` 供 IP 直连 |
| 访问 | `http://143.20.156.16:8080/`（已验证）；`https://monitor.xuanjian.top` 需把 Cloudflare 源站指向本机 80 |
| 运维名单 | 初始 `morzane_work@foxmail.com`、`wzhuser2021@163.com`（level 1）、`northland@xuanjian.top`（level 2 管理员） |
| 邮件 | 已实测：`mail:diagnose --verify` 握手通过，测试邮件与登录验证码均投递成功（mail_log 有记录） |

常用命令：

```bash
systemctl status northland-monitor
systemctl restart northland-monitor
tail -f /var/log/northland-monitor.log
cd /opt/northland-monitor/server && npm run mail:diagnose -- --verify
```

重新部署（本地打包 → 上传 → 解包 → 重启）：

```bash
# 本地产物：server/src、server/scripts、server/test、server/install、server/package.json、web/dist、agent/agent.js
tar -czf northland-v2.tgz -C stage .
scp northland-v2.tgz root@143.20.156.16:/tmp/
tar -xzf /tmp/northland-v2.tgz -C /opt/northland-monitor
cd /opt/northland-monitor/server && npm install --omit=dev && npm test
systemctl restart northland-monitor
```

## 11. v2.2.0 升级清单（节点终端 + SSH 管理）

主控与 Agent 必须**一起升级**：新的终端/SSH 页面依赖 Agent 2.2.0 才有的 9 个动作，老 Agent 会报「节点不支持该动作 / 执行失败」。

```bash
# 1) 主控：备份数据库（schema 会从 v4 升到 v5，新增 terminals / terminal_chunks 两表）
cd /opt/northland-monitor/server
sqlite3 data/monitor.db ".backup 'data/backup-$(date +%F-%H%M).db'"

# 2) 主控：更新代码 + 前端产物 + 依赖，跑自检（61 项注入回归 + 57 项 API 冒烟）
npm install --omit=dev
npm test
node --check src/index.js
systemctl restart northland-monitor
curl -s http://127.0.0.1:3004/api/health

# 3) 每个节点：覆盖 Agent 后重启（新 Agent 会重新注册一次，节点 ID 与历史指标保留）
curl -fsSL http://143.20.156.16:8080/install/agent.js -o /opt/xuanjian-agent/agent.js.new
node --check /opt/xuanjian-agent/agent.js.new && mv /opt/xuanjian-agent/agent.js.new /opt/xuanjian-agent/agent.js
systemctl restart xuanjian-agent
sleep 3 && tail -n 3 /var/log/xuanjian-agent.log
```

升级后抽查：

```bash
grep -c 'VERSION = .2.2.0.' /opt/xuanjian-agent/agent.js   # → 1
# 面板「节点终端」连上去执行 uptime；「SSH 管理」读取 sshd -T 生效配置
```

注意：SSH 相关动作要求 **Agent 以 root 运行**（`systemctl show xuanjian-agent -p User` 为空即 root）；
非 root 时 `ssh.config.apply` / `ssh.keys.*` 会直接被 Agent 拒绝，终端不受影响。

