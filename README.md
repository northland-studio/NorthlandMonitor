# 北域工作室 · 服务器统一监控面板

Northland Studio 的多服务器监控与运维面板。采用「主控 + Agent」架构，Agent 只主动出站上报，主控统一聚合指标、告警、日志与远程操作，支持 PWA 安装到桌面与手机。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.x-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-7-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![PWA](https://img.shields.io/badge/PWA-Service%20Worker-5A0FC8?logo=pwa&logoColor=white)](https://web.dev/progressive-web-apps/)
[![Platform](https://img.shields.io/badge/Platform-Linux-FCC624?logo=linux&logoColor=black)](https://www.linux.org/)
[![License](https://img.shields.io/badge/License-MIT-2F7CE0)](LICENSE)

- 线上入口：<https://monitor.xuanjian.top>
- 主控部署：Linux 服务器，Node.js + Express + SQLite，nginx 反向代理
- 接入节点：HK 主控机、115 Web 服务器、群机器人服务器
- 当前版本：**v2.2.0**（2026-12-10，节点终端 + SSH 管理 + 设置页保存修复）

## 功能

| 模块 | 说明 |
| --- | --- |
| 节点总览 | CPU / 内存 / 磁盘 / 网络 / 负载 / PM2 / systemd 实时状态，10 秒刷新 |
| 单机详情 | 1 小时至 30 天趋势曲线、进程 Top、systemd 服务列表、fail2ban 状态 |
| 日志查看 | 自动枚举各节点系统日志、PM2 日志、站点日志，支持查看末尾 100 / 200 / 500 行 |
| 文件管理 | 只读浏览白名单目录，查看文本与分块下载大文件（256 KB 分片，单文件上限 2 GB） |
| 对象存储 | 七牛云子账号接入，桶由账号实时列举（不写死桶名），前缀过滤、批量软删除到 `_trash/`、CDN 刷新 |
| 节点终端 | 浏览器里直接对节点执行命令（走 Agent 长轮询，节点不需要开放任何入站端口），↑↓ 历史命令、常用命令一键执行，每条命令进审计 |
| SSH 管理 | 查看 `sshd -T` 生效配置、改端口 / Root 登录 / 密码登录 / MaxAuthTries 等（写托管配置块 + `sshd -t` 校验 + 10 分钟未确认自动回滚）、authorized_keys 增删（按指纹） |
| 节点管理 | 重命名 / 分组 / 标签 / 备注、凭证轮换、软删除，7 秒长轮询命令通道下发动作 |
| Fail2ban | 封禁统计与封禁 IP 列表，点击 IP 发起解封；手动封禁 / 解封需审批 |
| 远程操作 | 重启 systemd 服务、重启 PM2 进程、清理旧文件、查看系统概览 |
| 告警 | CPU / 内存 / 磁盘 / 负载 / 服务失败 / 节点离线阈值，邮件通知与冷却去重 |
| 定时报告 | 每日或每周发送品牌化 HTML 报告，收件人可按运维名单勾选，支持立即发送与预览 |
| 审计 | 登录、配置变更、动作申请 / 审批 / 执行、Agent 注册全部留痕 |
| PWA | 支持添加到主屏幕，作为独立应用运行 |

## 架构

```
                    ┌──────────── 主控（monitor-v2）────────────┐
                    │  Web 面板（React + Vite，PWA）            │
                    │  主控服务（Express，监听 127.0.0.1:3004） │
                    │  SQLite 存储（WAL 模式）                  │
                    │  SMTP 邮件（告警 + 定时报告）             │
                    └───┬──────────────┬──────────────┬───────┘
                        │ Agent 主动上报（HTTPS + 独立 Token）
          ┌─────────────┴──┐   ┌───────┴────────┐   ┌─┴──────────────┐
          │ 节点 A（Agent）│   │ 节点 B（Agent）│   │ 节点 C（Agent）│
          └────────────────┘   └────────────────┘   └────────────────┘
```

设计要点：

- Agent 不监听任何端口，只主动出站上报，主控不需要保存任何服务器的密码或私钥
- 注册使用一次性 Token（默认 10 分钟有效，用过即失效），每台节点持有独立 Token（哈希存储）
- 远程操作需主控审批，Agent 侧再次校验动作白名单、参数格式与时效（防重放）
- 只读动作（日志、文件、系统概览）免审批直接执行，但同样写入审计

## 快速开始

### 环境要求

- Node.js >= 18
- npm >= 9
- Linux（Agent 依赖 systemd；主控在 macOS / Windows 也可运行，但远程操作需目标机为 systemd）

### 启动主控

```bash
git clone https://github.com/northland-studio/NorthlandMonitor.git
cd NorthlandMonitor

# 1. 构建前端
cd web
npm install
npm run build

# 2. 安装主控依赖
cd ../server
npm install --omit=dev

# 3. 配置环境变量
cp .env.example .env
# 编辑 .env：PORT / DB_FILE / SEED_OPERATORS / SEED_ADMIN_EMAIL / SMTP_*

# 4. 启动
npm start
# 或使用 pm2
pm2 start src/index.js --name monitor-v2
```

首次启动会按 `SEED_OPERATORS` 初始化运维账号，`SEED_ADMIN_EMAIL` 指定管理员邮箱。

### 自检（部署后先跑这三条）

```bash
cd server
npm run test:guard     # Agent 白名单 / 命令注入回归（61 项）
npm run test:smoke     # 主控 API 冒烟（57 项，使用临时库，不碰生产数据）
npm run mail:diagnose  # 邮件链路体检：配置完整性 + 最近发信记录
```

`mail:diagnose` 支持 `--verify`（做一次 SMTP 握手）与 `--send a@b.com`（实发一封）。
邮件发不出去时优先看它输出的「缺少：……」与 `mail_log` 表记录——每条发信（成功与失败）都会落库。

### 接入新节点

1. 登录面板，进入「添加节点」，点击「生成安装命令」
2. 在目标服务器以 root 执行面板给出的命令：

```bash
curl -fsSL https://<主控域名>/install/agent.sh | sudo bash -s -- \
  --master https://<主控域名> --token <一次性Token>
```

3. 约 10 秒后面板自动出现该节点，可重命名、查看趋势、配置告警

Agent 安装位置与运行信息：

| 项目 | 路径 |
| --- | --- |
| 程序 | `/opt/xuanjian-agent/agent.js` |
| 配置 | `/etc/xuanjian-agent/config.json` |
| 状态 | `/etc/xuanjian-agent/state.json` |
| 日志 | `/var/log/xuanjian-agent.log` |
| 服务 | `systemctl status xuanjian-agent` |

## 配置项

主控所有可调参数存于 `settings` 表，可在面板「设置」页修改。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `alert.cpuPct` | 85 | CPU 使用率告警阈值（百分比） |
| `alert.memPct` | 90 | 内存使用率告警阈值 |
| `alert.diskPct` | 85 | 磁盘使用率告警阈值 |
| `alert.loadPerCore` | 2.5 | 每核负载告警阈值 |
| `alert.offlineSeconds` | 90 | 无心跳判定离线的秒数 |
| `alert.cooldownSeconds` | 600 | 同类告警冷却时间 |
| `metric.reportIntervalMs` | 10000 | Agent 采集与上报间隔 |
| `metric.retentionDays` | 30 | 指标保留天数 |
| `smtp.host` / `smtp.port` | `smtp.exmail.qq.com` / 465 | SMTP 服务器与端口（SSL） |
| `smtp.user` / `smtp.pass` | - | SMTP 账号与授权码（密码加密落库） |
| `smtp.from` | 空 | 发件人显示名，留空用账号本身 |
| `notify.emails` | 空 | 告警收件人（逗号 / 分号 / 空白分隔均可） |
| `report.enabled` | 1 | 是否启用定时报告 |
| `report.frequency` | daily | `daily` 日报 / `weekly` 周报 |
| `report.weekday` | 1 | 周报发送日，1 为周一 |
| `report.hour` | 9 | 发送时间（0-23 点） |
| `report.recipients` | 空 | 报告收件人，留空回退 `notify.emails` |
| `qiniu.ak` / `qiniu.sk` | 空 | 七牛子账号密钥（AES-256-GCM 加密落库，接口只回显 `******`） |
| `qiniu.domain` | 空 | 七牛加速域名，用于生成下载 URL 与 CDN 刷新 |
| `qiniu.bucketPrefix` | `northland-` | 桶名前缀过滤，留空则列出账号全部桶 |
| `security.sshRollbackMinutes` | 10 | SSH 加固后的自动回滚倒计时（分钟） |
| `security.requireApproval` | 1 | 破坏性动作是否需要审批（1 需要 / 0 直通，直通同样写审计） |

环境变量（`server/.env`）：

| 变量 | 说明 |
| --- | --- |
| `PORT` / `HOST` | 监听端口与地址，默认 `3004` / `127.0.0.1` |
| `DB_FILE` | SQLite 文件路径 |
| `SEED_OPERATORS` | 首次启动初始化的运维邮箱，逗号分隔 |
| `SEED_ADMIN_EMAIL` | 管理员邮箱（level 2） |
| `SMTP_*` / `NOTIFY_EMAILS` | 邮件通道首次播种值 |
| `REPORT_RECIPIENTS` | 报告收件人首次播种值 |
| `SECRET_KEY` / `SECRET_KEY_FILE` | 落库敏感字段的加密主密钥（缺省自动生成 `server/data/.secret`） |
| `QINIU_AK` / `QINIU_SK` / `QINIU_DOMAIN` / `QINIU_BUCKET_PREFIX` | 七牛首次播种值 |
| `COOKIE_SECURE` | 生产为 1；本地 http 调试可设为 0 |

> 迁移服务器时务必一并迁移 `SECRET_KEY`（或 `data/.secret`），否则库里的 SMTP 密码与七牛密钥无法解密。

## 目录结构

```
NorthlandMonitor/
├── agent/
│   └── agent.js                # 单文件 Agent（零第三方依赖）
├── server/
│   ├── src/
│   │   ├── index.js            # Express 主控入口、安全头、静态资源与定时任务
│   │   ├── db.js               # 连接、默认配置、敏感字段加解密
│   │   ├── migrations.js       # 基于 PRAGMA user_version 的迁移（v1→v4）
│   │   ├── auth.js             # 邮箱验证码登录、会话、权限实时校验
│   │   ├── lib/                # emails / secret(AES-GCM) / ratelimit
│   │   ├── routes/agent.js     # Agent 注册 / 上报 / 长轮询命令 / 动作结果
│   │   ├── routes/api.js       # 面板 API
│   │   └── services/
│   │       ├── mailer.js       # 统一发信（逐收件人单发 + mail_log）
│   │       ├── alerter.js      # 阈值告警与邮件通知
│   │       ├── reporter.js     # 定时报告（日报 / 周报）
│   │       └── qiniu.js        # 七牛列举 / 软删除 / 签名下载 / CDN 刷新
│   ├── test/                   # agent-guard.cjs（注入回归）、smoke.cjs（API 冒烟）；routes/terminal.js（终端）、routes/sshmanage.js（SSH）
│   ├── scripts/mail-diagnose.cjs
│   ├── install/agent.sh        # 一键安装脚本
│   └── install/agent.js        # 下发的 Agent 副本
├── web/
│   ├── src/
│   │   ├── App.jsx             # 路由与布局
│   │   ├── pages/              # 总览、详情、告警、添加节点、对象存储、设置
│   │   ├── components/         # 图表、图标、Toast
│   │   ├── lib/api.js          # 请求封装与格式化
│   │   └── styles/             # 基础、品牌、精修、侧栏、文件页样式
│   └── public/                 # manifest、Service Worker、品牌图片
├── scripts/                    # 部署、验证、运维脚本
├── docs/DEPLOY.md              # 部署与回滚说明
└── README.md
```

## API 概览

### Agent 接入

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/agent/register` | 注册节点（一次性 Token），回传 `commandPoll` 能力位 |
| POST | `/api/agent/report` | 上报指标（兼容旧版：同时返回待执行动作） |
| POST | `/api/agent/heartbeat` | 轻量心跳 |
| GET | `/api/agent/commands?wait=25` | 长轮询领取动作（原子领取，3 分钟未回传自动置失败） |
| POST | `/api/agent/action-result` | 回传动作执行结果（幂等） |

### 面板

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/send-code` | 发送登录验证码（邮件带姓名） |
| POST | `/api/auth/login` | 验证码登录 |
| GET | `/api/auth/me` | 当前登录信息（姓名、邮箱、权限） |
| GET | `/api/servers` | 节点列表与最新指标 |
| GET | `/api/servers/:id/metrics` | 指标趋势（按小时区间） |
| GET | `/api/servers/:id/detail` | 节点详情（含进程、服务、fail2ban） |
| PATCH | `/api/servers/:id` | 改名称 / 分组 / 标签 / 备注 / 启用状态 |
| POST | `/api/servers/:id/rotate-token` | 轮换节点凭证（旧凭证立即失效） |
| DELETE | `/api/servers/:id` | 软删除节点（历史指标保留） |
| POST | `/api/servers/batch` | 批量改分组 / 标签 / 启用状态 |
| POST | `/api/terminals` | 在节点上打开终端会话（需管理员，节点必须在线） |
| POST | `/api/terminals/:id/input` | 执行一行命令（≤8 KB） |
| GET | `/api/terminals/:id/output?cursor=&pull=1` | 拉取增量输出（7 天保留，空闲 30 分钟自动关闭） |
| POST | `/api/terminals/:id/close` | 关闭会话 |
| GET | `/api/servers/:id/ssh` | 读取 `sshd -T` 生效配置与托管文件 |
| PUT | `/api/servers/:id/ssh` | 修改 sshd 配置（校验 + 自动回滚定时器） |
| POST | `/api/servers/:id/ssh/confirm` | 确认生效，取消回滚 |
| GET / POST / DELETE | `/api/servers/:id/ssh/keys` | authorized_keys 列表 / 添加 / 按指纹删除 |
| GET | `/api/mail/status` / `POST /api/mail/test` | 邮件通道状态 / 发送测试邮件 |
| GET | `/api/storage/buckets` / `/objects` | 七牛桶列表 / 对象列表（前缀 + marker 分页） |
| POST | `/api/storage/delete` / `purge-cdn` | 软删除到 `_trash/` / 刷新 CDN |
| POST | `/api/install-tokens` | 生成一次性安装命令 |
| GET / POST | `/api/actions` | 动作列表 / 提交动作 |
| POST | `/api/actions/:id/approve` / `reject` | 审批动作 |
| GET | `/api/alerts` | 告警列表 |
| GET | `/api/report/preview-html` | 预览报告邮件 HTML |
| POST | `/api/report/send` | 立即发送报告 |
| GET / PUT | `/api/settings` | 读取 / 修改配置 |
| GET | `/api/audit` | 审计日志 |
| GET | `/api/health` | 健康检查 |

## 远程操作白名单

| 动作 | 允许对象 |
| --- | --- |
| `service.restart` / `start` / `stop` | `xuanjian-group-bot`、`napcat`、`nginx`、`mysql`、`redis`、`docker`、`fail2ban`、`xuanjian-*` |
| `pm2.restart` | `xuanjian-guild`、`monitor`、`zhuopu`、`beiyu`、`nork`、`northbooker`、`xuanjian-notice`、`napcat` |
| `fail2ban.ban` / `unban` | jail 名与 IP 需通过正则校验（精确白名单） |
| `fail2ban.jail` | 写 `jail.d/northland-<jail>.local` 的 `BEGIN/END northland-managed` 标记块并 reload |
| `ssh.harden` | 写 `sshd_config.d/99-northland.conf`，`sshd -t` 校验失败立即回滚；成功后 10 分钟自动回滚，需在面板「确认」取消 |
| `ssh.confirm` | 取消 SSH 自动回滚（确认新配置可用） |
| `log.list` / `log.tail` | `/var/log/`、`/var/www/`、`/opt/`、`/root/.pm2/logs/` |
| `file.list` / `file.read` / `file.download` | `/var/www/`、`/var/log/`、`/opt/`、`/root/`、`/etc/nginx/`、`/srv/`、`/home/`、`/tmp/`、`/var/lib/`；下载按 256 KB 分块，单文件上限 2 GB |
| `disk.cleanup` | `/var/beifen/`、`/opt/minecraft-backups/`、`/tmp/` |
| `system.info` | 任意节点 |

审批规则：只读动作免审批；破坏性动作需审批，且运维人数大于 1 时申请人不能审批自己提交的动作。

## 安全设计

- Agent 不开放入站端口，仅主动出站 HTTPS
- 注册 Token 一次性、限时、用过即废；每节点独立 Token，主控只存哈希，支持轮换与吊销
- **Agent 侧所有外部命令走 `execFile(file, args[])`，绝不经过 shell**；服务名、PM2 进程名、fail2ban jail、IP 均为精确白名单集合匹配；日志与文件读取改为纯 `fs` 实现
- 动作带时间戳新鲜度校验（防重放），长轮询领取用 `UPDATE ... WHERE status='approved'` 原子领取，3 分钟未回传自动置失败
- 文件与日志访问使用 `realpath` 解析后校验前缀，拒绝 `..` 与空字节
- 登录仅限运维名单内邮箱；**名单内外响应完全一致**（防账号枚举）；验证码 10 分钟有效、最多 5 次尝试，发送侧同 IP / 同邮箱双维度限流
- SMTP 密码与七牛 AK/SK 以 AES-256-GCM 加密落库，接口只回显 `******`；主密钥不落库
- 审批 / 驳回 / 删除等管理动作一律 `requireAdmin`，且校验动作当前状态（不能改写已完成动作）；系统始终要求至少一名管理员
- 指标趋势查询走 SQL 分桶聚合，永不把全量行读进内存
- 主控默认仅监听 `127.0.0.1`，对外由 nginx 提供 HTTPS；`trust proxy` 只信任回环地址；健康检查不泄露内部路径

## 运维命令

```bash
# 主控
pm2 status monitor-v2
pm2 logs monitor-v2 --lines 100
curl -s https://<主控域名>/api/health

# 邮件发不出去时先跑这个（配置完整性 + 最近发信记录）
cd /var/www/monitor-v2/server && npm run mail:diagnose -- --verify

# 自检
npm run test:guard && npm run test:smoke

# 任一节点
systemctl status xuanjian-agent
tail -f /var/log/xuanjian-agent.log

# 数据库备份（WAL 模式需连 -wal / -shm 一起备份）
sqlite3 server/data/monitor.db ".backup '/backup/monitor-$(date +%F).db'"
```

数据保留策略：指标 30 天、已处理告警 30 天、审计 90 天、会话 24 小时、安装令牌一次性加 10 分钟过期。

## 开发

```bash
# 前端开发模式（Vite，代理到本地主控）
cd web
npm run dev

# 主控开发模式
cd server
npm run dev
```

代码风格：服务端使用 CommonJS，前端使用 ES Module，两空格缩进，中文注释，提交信息使用中文 Conventional Commits。

## 变更记录

### 2026-12-10 · v2.2.0 — 节点终端 / SSH 管理 / 设置页保存修复

**节点终端（新增）**
- 面板里直接对节点执行命令，走 Agent 长轮询下发，节点**不需要开放任何入站端口**
- Agent 侧 `spawn(shell, ['-i'])` 起无 PTY 交互 shell：`PS1` 打哨兵标记切分提示符、`HISTFILE=/dev/null` 不留历史、最多 5 个会话、30 分钟空闲自动回收、单会话输出缓冲 128 KB 环形
- 输出落库分片（`terminals` / `terminal_chunks`），前端每 1.2 秒拉增量，7 天自动清理
- 命令历史存浏览器 localStorage，↑↓ 翻历史，Ctrl+L 清屏；常用命令一键执行
- 只对管理员开放；每条命令写审计 `terminal.exec`

**SSH 管理（新增）**
- 读取节点 `sshd -T` 的**生效**配置（不只是配置文件字面值），展示端口、Root 登录、密码登录、公钥登录、MaxAuthTries、保活间隔等
- 修改配置写 `/etc/ssh/sshd_config.d/99-northland.conf` 的 `# BEGIN northland-managed` 托管块：先 `sshd -t` 校验，失败立刻回滚；成功后挂 `systemd-run --on-active=Nmin` 回滚定时器，面板 10 分钟内点「我已确认生效」才取消
- authorized_keys 管理：按用户列出（类型 / 注释 / SHA256 指纹）、追加（去重同指纹，写 0700 目录 + 0600 文件）、按指纹删除；公钥格式严格白名单，带 `command=` 前缀的 options 一律拒绝
- 用户名走 `^[a-z_][a-z0-9_-]{0,31}# 北域工作室 · 服务器统一监控面板

Northland Studio 的多服务器监控与运维面板。采用「主控 + Agent」架构，Agent 只主动出站上报，主控统一聚合指标、告警、日志与远程操作，支持 PWA 安装到桌面与手机。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.x-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-7-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![PWA](https://img.shields.io/badge/PWA-Service%20Worker-5A0FC8?logo=pwa&logoColor=white)](https://web.dev/progressive-web-apps/)
[![Platform](https://img.shields.io/badge/Platform-Linux-FCC624?logo=linux&logoColor=black)](https://www.linux.org/)
[![License](https://img.shields.io/badge/License-MIT-2F7CE0)](LICENSE)

- 线上入口：<https://monitor.xuanjian.top>
- 主控部署：Linux 服务器，Node.js + Express + SQLite，nginx 反向代理
- 接入节点：HK 主控机、115 Web 服务器、群机器人服务器
- 当前版本：**v2.2.0**（2026-12-10，节点终端 + SSH 管理 + 设置页保存修复）

## 功能

| 模块 | 说明 |
| --- | --- |
| 节点总览 | CPU / 内存 / 磁盘 / 网络 / 负载 / PM2 / systemd 实时状态，10 秒刷新 |
| 单机详情 | 1 小时至 30 天趋势曲线、进程 Top、systemd 服务列表、fail2ban 状态 |
| 日志查看 | 自动枚举各节点系统日志、PM2 日志、站点日志，支持查看末尾 100 / 200 / 500 行 |
| 文件管理 | 只读浏览白名单目录，查看文本与分块下载大文件（256 KB 分片，单文件上限 2 GB） |
| 对象存储 | 七牛云子账号接入，桶由账号实时列举（不写死桶名），前缀过滤、批量软删除到 `_trash/`、CDN 刷新 |
| 节点终端 | 浏览器里直接对节点执行命令（走 Agent 长轮询，节点不需要开放任何入站端口），↑↓ 历史命令、常用命令一键执行，每条命令进审计 |
| SSH 管理 | 查看 `sshd -T` 生效配置、改端口 / Root 登录 / 密码登录 / MaxAuthTries 等（写托管配置块 + `sshd -t` 校验 + 10 分钟未确认自动回滚）、authorized_keys 增删（按指纹） |
| 节点管理 | 重命名 / 分组 / 标签 / 备注、凭证轮换、软删除，7 秒长轮询命令通道下发动作 |
| Fail2ban | 封禁统计与封禁 IP 列表，点击 IP 发起解封；手动封禁 / 解封需审批 |
| 远程操作 | 重启 systemd 服务、重启 PM2 进程、清理旧文件、查看系统概览 |
| 告警 | CPU / 内存 / 磁盘 / 负载 / 服务失败 / 节点离线阈值，邮件通知与冷却去重 |
| 定时报告 | 每日或每周发送品牌化 HTML 报告，收件人可按运维名单勾选，支持立即发送与预览 |
| 审计 | 登录、配置变更、动作申请 / 审批 / 执行、Agent 注册全部留痕 |
| PWA | 支持添加到主屏幕，作为独立应用运行 |

## 架构

```
                    ┌──────────── 主控（monitor-v2）────────────┐
                    │  Web 面板（React + Vite，PWA）            │
                    │  主控服务（Express，监听 127.0.0.1:3004） │
                    │  SQLite 存储（WAL 模式）                  │
                    │  SMTP 邮件（告警 + 定时报告）             │
                    └───┬──────────────┬──────────────┬───────┘
                        │ Agent 主动上报（HTTPS + 独立 Token）
          ┌─────────────┴──┐   ┌───────┴────────┐   ┌─┴──────────────┐
          │ 节点 A（Agent）│   │ 节点 B（Agent）│   │ 节点 C（Agent）│
          └────────────────┘   └────────────────┘   └────────────────┘
```

设计要点：

- Agent 不监听任何端口，只主动出站上报，主控不需要保存任何服务器的密码或私钥
- 注册使用一次性 Token（默认 10 分钟有效，用过即失效），每台节点持有独立 Token（哈希存储）
- 远程操作需主控审批，Agent 侧再次校验动作白名单、参数格式与时效（防重放）
- 只读动作（日志、文件、系统概览）免审批直接执行，但同样写入审计

## 快速开始

### 环境要求

- Node.js >= 18
- npm >= 9
- Linux（Agent 依赖 systemd；主控在 macOS / Windows 也可运行，但远程操作需目标机为 systemd）

### 启动主控

```bash
git clone https://github.com/northland-studio/NorthlandMonitor.git
cd NorthlandMonitor

# 1. 构建前端
cd web
npm install
npm run build

# 2. 安装主控依赖
cd ../server
npm install --omit=dev

# 3. 配置环境变量
cp .env.example .env
# 编辑 .env：PORT / DB_FILE / SEED_OPERATORS / SEED_ADMIN_EMAIL / SMTP_*

# 4. 启动
npm start
# 或使用 pm2
pm2 start src/index.js --name monitor-v2
```

首次启动会按 `SEED_OPERATORS` 初始化运维账号，`SEED_ADMIN_EMAIL` 指定管理员邮箱。

### 自检（部署后先跑这三条）

```bash
cd server
npm run test:guard     # Agent 白名单 / 命令注入回归（39 项）
npm run test:smoke     # 主控 API 冒烟（57 项，使用临时库，不碰生产数据）
npm run mail:diagnose  # 邮件链路体检：配置完整性 + 最近发信记录
```

`mail:diagnose` 支持 `--verify`（做一次 SMTP 握手）与 `--send a@b.com`（实发一封）。
邮件发不出去时优先看它输出的「缺少：……」与 `mail_log` 表记录——每条发信（成功与失败）都会落库。

### 接入新节点

1. 登录面板，进入「添加节点」，点击「生成安装命令」
2. 在目标服务器以 root 执行面板给出的命令：

```bash
curl -fsSL https://<主控域名>/install/agent.sh | sudo bash -s -- \
  --master https://<主控域名> --token <一次性Token>
```

3. 约 10 秒后面板自动出现该节点，可重命名、查看趋势、配置告警

Agent 安装位置与运行信息：

| 项目 | 路径 |
| --- | --- |
| 程序 | `/opt/xuanjian-agent/agent.js` |
| 配置 | `/etc/xuanjian-agent/config.json` |
| 状态 | `/etc/xuanjian-agent/state.json` |
| 日志 | `/var/log/xuanjian-agent.log` |
| 服务 | `systemctl status xuanjian-agent` |

## 配置项

主控所有可调参数存于 `settings` 表，可在面板「设置」页修改。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `alert.cpuPct` | 85 | CPU 使用率告警阈值（百分比） |
| `alert.memPct` | 90 | 内存使用率告警阈值 |
| `alert.diskPct` | 85 | 磁盘使用率告警阈值 |
| `alert.loadPerCore` | 2.5 | 每核负载告警阈值 |
| `alert.offlineSeconds` | 90 | 无心跳判定离线的秒数 |
| `alert.cooldownSeconds` | 600 | 同类告警冷却时间 |
| `metric.reportIntervalMs` | 10000 | Agent 采集与上报间隔 |
| `metric.retentionDays` | 30 | 指标保留天数 |
| `smtp.host` / `smtp.port` | `smtp.exmail.qq.com` / 465 | SMTP 服务器与端口（SSL） |
| `smtp.user` / `smtp.pass` | - | SMTP 账号与授权码（密码加密落库） |
| `smtp.from` | 空 | 发件人显示名，留空用账号本身 |
| `notify.emails` | 空 | 告警收件人（逗号 / 分号 / 空白分隔均可） |
| `report.enabled` | 1 | 是否启用定时报告 |
| `report.frequency` | daily | `daily` 日报 / `weekly` 周报 |
| `report.weekday` | 1 | 周报发送日，1 为周一 |
| `report.hour` | 9 | 发送时间（0-23 点） |
| `report.recipients` | 空 | 报告收件人，留空回退 `notify.emails` |
| `qiniu.ak` / `qiniu.sk` | 空 | 七牛子账号密钥（AES-256-GCM 加密落库，接口只回显 `******`） |
| `qiniu.domain` | 空 | 七牛加速域名，用于生成下载 URL 与 CDN 刷新 |
| `qiniu.bucketPrefix` | `northland-` | 桶名前缀过滤，留空则列出账号全部桶 |
| `security.sshRollbackMinutes` | 10 | SSH 加固后的自动回滚倒计时（分钟） |
| `security.requireApproval` | 1 | 破坏性动作是否需要审批（1 需要 / 0 直通，直通同样写审计） |

环境变量（`server/.env`）：

| 变量 | 说明 |
| --- | --- |
| `PORT` / `HOST` | 监听端口与地址，默认 `3004` / `127.0.0.1` |
| `DB_FILE` | SQLite 文件路径 |
| `SEED_OPERATORS` | 首次启动初始化的运维邮箱，逗号分隔 |
| `SEED_ADMIN_EMAIL` | 管理员邮箱（level 2） |
| `SMTP_*` / `NOTIFY_EMAILS` | 邮件通道首次播种值 |
| `REPORT_RECIPIENTS` | 报告收件人首次播种值 |
| `SECRET_KEY` / `SECRET_KEY_FILE` | 落库敏感字段的加密主密钥（缺省自动生成 `server/data/.secret`） |
| `QINIU_AK` / `QINIU_SK` / `QINIU_DOMAIN` / `QINIU_BUCKET_PREFIX` | 七牛首次播种值 |
| `COOKIE_SECURE` | 生产为 1；本地 http 调试可设为 0 |

> 迁移服务器时务必一并迁移 `SECRET_KEY`（或 `data/.secret`），否则库里的 SMTP 密码与七牛密钥无法解密。

## 目录结构

```
NorthlandMonitor/
├── agent/
│   └── agent.js                # 单文件 Agent（零第三方依赖）
├── server/
│   ├── src/
│   │   ├── index.js            # Express 主控入口、安全头、静态资源与定时任务
│   │   ├── db.js               # 连接、默认配置、敏感字段加解密
│   │   ├── migrations.js       # 基于 PRAGMA user_version 的迁移（v1→v4）
│   │   ├── auth.js             # 邮箱验证码登录、会话、权限实时校验
│   │   ├── lib/                # emails / secret(AES-GCM) / ratelimit
│   │   ├── routes/agent.js     # Agent 注册 / 上报 / 长轮询命令 / 动作结果
│   │   ├── routes/api.js       # 面板 API
│   │   └── services/
│   │       ├── mailer.js       # 统一发信（逐收件人单发 + mail_log）
│   │       ├── alerter.js      # 阈值告警与邮件通知
│   │       ├── reporter.js     # 定时报告（日报 / 周报）
│   │       └── qiniu.js        # 七牛列举 / 软删除 / 签名下载 / CDN 刷新
│   ├── test/                   # agent-guard.cjs（注入回归）、smoke.cjs（API 冒烟）；routes/terminal.js（终端）、routes/sshmanage.js（SSH）
│   ├── scripts/mail-diagnose.cjs
│   ├── install/agent.sh        # 一键安装脚本
│   └── install/agent.js        # 下发的 Agent 副本
├── web/
│   ├── src/
│   │   ├── App.jsx             # 路由与布局
│   │   ├── pages/              # 总览、详情、告警、添加节点、对象存储、设置
│   │   ├── components/         # 图表、图标、Toast
│   │   ├── lib/api.js          # 请求封装与格式化
│   │   └── styles/             # 基础、品牌、精修、侧栏、文件页样式
│   └── public/                 # manifest、Service Worker、品牌图片
├── scripts/                    # 部署、验证、运维脚本
├── docs/DEPLOY.md              # 部署与回滚说明
└── README.md
```

## API 概览

### Agent 接入

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/agent/register` | 注册节点（一次性 Token），回传 `commandPoll` 能力位 |
| POST | `/api/agent/report` | 上报指标（兼容旧版：同时返回待执行动作） |
| POST | `/api/agent/heartbeat` | 轻量心跳 |
| GET | `/api/agent/commands?wait=25` | 长轮询领取动作（原子领取，3 分钟未回传自动置失败） |
| POST | `/api/agent/action-result` | 回传动作执行结果（幂等） |

### 面板

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/send-code` | 发送登录验证码（邮件带姓名） |
| POST | `/api/auth/login` | 验证码登录 |
| GET | `/api/auth/me` | 当前登录信息（姓名、邮箱、权限） |
| GET | `/api/servers` | 节点列表与最新指标 |
| GET | `/api/servers/:id/metrics` | 指标趋势（按小时区间） |
| GET | `/api/servers/:id/detail` | 节点详情（含进程、服务、fail2ban） |
| PATCH | `/api/servers/:id` | 改名称 / 分组 / 标签 / 备注 / 启用状态 |
| POST | `/api/servers/:id/rotate-token` | 轮换节点凭证（旧凭证立即失效） |
| DELETE | `/api/servers/:id` | 软删除节点（历史指标保留） |
| POST | `/api/servers/batch` | 批量改分组 / 标签 / 启用状态 |
| POST | `/api/terminals` | 在节点上打开终端会话（需管理员，节点必须在线） |
| POST | `/api/terminals/:id/input` | 执行一行命令（≤8 KB） |
| GET | `/api/terminals/:id/output?cursor=&pull=1` | 拉取增量输出（7 天保留，空闲 30 分钟自动关闭） |
| POST | `/api/terminals/:id/close` | 关闭会话 |
| GET | `/api/servers/:id/ssh` | 读取 `sshd -T` 生效配置与托管文件 |
| PUT | `/api/servers/:id/ssh` | 修改 sshd 配置（校验 + 自动回滚定时器） |
| POST | `/api/servers/:id/ssh/confirm` | 确认生效，取消回滚 |
| GET / POST / DELETE | `/api/servers/:id/ssh/keys` | authorized_keys 列表 / 添加 / 按指纹删除 |
| GET | `/api/mail/status` / `POST /api/mail/test` | 邮件通道状态 / 发送测试邮件 |
| GET | `/api/storage/buckets` / `/objects` | 七牛桶列表 / 对象列表（前缀 + marker 分页） |
| POST | `/api/storage/delete` / `purge-cdn` | 软删除到 `_trash/` / 刷新 CDN |
| POST | `/api/install-tokens` | 生成一次性安装命令 |
| GET / POST | `/api/actions` | 动作列表 / 提交动作 |
| POST | `/api/actions/:id/approve` / `reject` | 审批动作 |
| GET | `/api/alerts` | 告警列表 |
| GET | `/api/report/preview-html` | 预览报告邮件 HTML |
| POST | `/api/report/send` | 立即发送报告 |
| GET / PUT | `/api/settings` | 读取 / 修改配置 |
| GET | `/api/audit` | 审计日志 |
| GET | `/api/health` | 健康检查 |

## 远程操作白名单

| 动作 | 允许对象 |
| --- | --- |
| `service.restart` / `start` / `stop` | `xuanjian-group-bot`、`napcat`、`nginx`、`mysql`、`redis`、`docker`、`fail2ban`、`xuanjian-*` |
| `pm2.restart` | `xuanjian-guild`、`monitor`、`zhuopu`、`beiyu`、`nork`、`northbooker`、`xuanjian-notice`、`napcat` |
| `fail2ban.ban` / `unban` | jail 名与 IP 需通过正则校验（精确白名单） |
| `fail2ban.jail` | 写 `jail.d/northland-<jail>.local` 的 `BEGIN/END northland-managed` 标记块并 reload |
| `ssh.harden` | 写 `sshd_config.d/99-northland.conf`，`sshd -t` 校验失败立即回滚；成功后 10 分钟自动回滚，需在面板「确认」取消 |
| `ssh.confirm` | 取消 SSH 自动回滚（确认新配置可用） |
| `log.list` / `log.tail` | `/var/log/`、`/var/www/`、`/opt/`、`/root/.pm2/logs/` |
| `file.list` / `file.read` / `file.download` | `/var/www/`、`/var/log/`、`/opt/`、`/root/`、`/etc/nginx/`、`/srv/`、`/home/`、`/tmp/`、`/var/lib/`；下载按 256 KB 分块，单文件上限 2 GB |
| `disk.cleanup` | `/var/beifen/`、`/opt/minecraft-backups/`、`/tmp/` |
| `system.info` | 任意节点 |

审批规则：只读动作免审批；破坏性动作需审批，且运维人数大于 1 时申请人不能审批自己提交的动作。

## 安全设计

- Agent 不开放入站端口，仅主动出站 HTTPS
- 注册 Token 一次性、限时、用过即废；每节点独立 Token，主控只存哈希，支持轮换与吊销
- **Agent 侧所有外部命令走 `execFile(file, args[])`，绝不经过 shell**；服务名、PM2 进程名、fail2ban jail、IP 均为精确白名单集合匹配；日志与文件读取改为纯 `fs` 实现
- 动作带时间戳新鲜度校验（防重放），长轮询领取用 `UPDATE ... WHERE status='approved'` 原子领取，3 分钟未回传自动置失败
- 文件与日志访问使用 `realpath` 解析后校验前缀，拒绝 `..` 与空字节
- 登录仅限运维名单内邮箱；**名单内外响应完全一致**（防账号枚举）；验证码 10 分钟有效、最多 5 次尝试，发送侧同 IP / 同邮箱双维度限流
- SMTP 密码与七牛 AK/SK 以 AES-256-GCM 加密落库，接口只回显 `******`；主密钥不落库
- 审批 / 驳回 / 删除等管理动作一律 `requireAdmin`，且校验动作当前状态（不能改写已完成动作）；系统始终要求至少一名管理员
- 指标趋势查询走 SQL 分桶聚合，永不把全量行读进内存
- 主控默认仅监听 `127.0.0.1`，对外由 nginx 提供 HTTPS；`trust proxy` 只信任回环地址；健康检查不泄露内部路径

## 运维命令

```bash
# 主控
pm2 status monitor-v2
pm2 logs monitor-v2 --lines 100
curl -s https://<主控域名>/api/health

# 邮件发不出去时先跑这个（配置完整性 + 最近发信记录）
cd /var/www/monitor-v2/server && npm run mail:diagnose -- --verify

# 自检
npm run test:guard && npm run test:smoke

# 任一节点
systemctl status xuanjian-agent
tail -f /var/log/xuanjian-agent.log

# 数据库备份（WAL 模式需连 -wal / -shm 一起备份）
sqlite3 server/data/monitor.db ".backup '/backup/monitor-$(date +%F).db'"
```

数据保留策略：指标 30 天、已处理告警 30 天、审计 90 天、会话 24 小时、安装令牌一次性加 10 分钟过期。

## 开发

```bash
# 前端开发模式（Vite，代理到本地主控）
cd web
npm run dev

# 主控开发模式
cd server
npm run dev
```

代码风格：服务端使用 CommonJS，前端使用 ES Module，两空格缩进，中文注释，提交信息使用中文 Conventional Commits。

，路径由 Agent 从 `/etc/passwd` 解析 home，不接受面板传路径

**设置页「改了又变回默认值」修复**
- 根因：每个 tab 的「保存」只提交本 tab 的键，保存后 `await load()` 整体重取覆盖 state，别的 tab 里未保存的改动被静默丢弃
- 现在：`dirty` 逐字段追踪，保存只提交 dirty 键、写回后只合并写回的键；页面顶部出现「有 N 项改动还没保存」提示条，可一键「保存全部改动」或「还原」
- 定时日报的保存按钮同样改为不整体重取（原来它会冲掉告警阈值 tab 的编辑）

**其他**
- Agent 动作白名单从 16 个扩到 25 个（新增 `term.*` 4 个、`ssh.config.*` / `ssh.keys.*` 5 个）
- `agent-guard.cjs` 注入回归扩到 61 项（含终端会话 ID / shell 白名单、SSH 枚举与端口、公钥格式与 options 前缀注入）；`smoke.cjs` 扩到 57 项（新增终端与 SSH 的权限、参数校验用例）
- 数据库 schema v4 → **v5**（新增 `terminals` / `terminal_chunks` 两表，自动迁移）
- `server/install/agent.js` 同步到 v2.2.0（SHA256 `8bb7b844…`），**升级主控后必须把每个节点的 Agent 一同升级**，否则终端与 SSH 页面会报「节点不支持该动作」


### 2026-12-10 · v2.1.0

安全与正确性（P0/P1 全修）：

- 修复 Agent 命令注入（P0）：`service.restart` / `pm2.restart` / `log.tail` / `disk.cleanup` 曾把参数拼进 `sh -c`，低权账号可借只读动作直接 root RCE。现全部 `execFile` + 精确白名单 + 纯 `fs` 读写
- 修复邮件告警全静默的四条根因：①前端正则写成 `/[,;\\s]+/` 会把含字母 `s` 的地址切坏；②默认 SMTP host 未落库且配置"只播种一次"；③收件人合并成一条 `to` 导致整批失败；④发信失败只打日志、无记录。现在有 `mailer.js` 统一发信、逐收件人单发、`mail_log` 表落库、面板测试按钮与 `scripts/mail-diagnose.cjs`
- 修复日报时区错位导致的每分钟重复发送、周报"24 小时"文案恒真、`server.offline` 告警永不恢复、动作 `running` 永不回收
- 审批 / 驳回改为管理员权限并校验动作状态；删除运维时保证至少保留一名管理员
- 指标趋势改为 SQL 分桶聚合（2880 行不再全量进内存）；`GROUP BY CAST(ts/? AS INTEGER)` 修正 REAL 绑定导致的逐行分组
- 登录接口消除账号枚举（名单内外响应一致）；验证码发送加双维度限流；畸形 Cookie 不再 500
- 数据库引入 `PRAGMA user_version` 迁移框架（v1 基线 → v4 对象存储），启动不再依赖 `CREATE TABLE IF NOT EXISTS` 的隐式升级

功能：

- 节点管理：分组 / 标签 / 备注 / 启用、凭证轮换、软删除、批量操作
- 命令通道改长轮询（`GET /api/agent/commands?wait=25`），动作秒级下发，不再等 10 秒上报周期
- 文件下载支持 256 KB 分块（上限 2 GB），日志与目录读取改纯 `fs`，不再调用 shell
- 新增 SSH 加固（写 `sshd_config.d/99-northland.conf` + `sshd -t` 校验 + 10 分钟 `systemd-run` 自动回滚 + 面板确认）与 fail2ban jail 管理
- 新增对象存储页（七牛）：桶实时列举、前缀检索、批量软删除到 `_trash/`、签名下载、CDN 刷新
- 新增 `server/test/agent-guard.cjs`（39 项注入回归）与 `server/test/smoke.cjs`（43 项 API 冒烟）

### 2026-10-30

- 首个版本：主控 + Agent 架构、节点总览与详情、告警邮件、审计
- 补齐日志查看、Fail2ban 管理、定时报告、PWA、文件管理
- 定时报告支持每日 / 每周频率、收件人勾选与品牌化 HTML 模板
- 修复缓存策略导致发版后浏览器读到旧前端的问题（HTML 不缓存、Service Worker 带版本号）
- 权限改为实时校验，运维名单调整即时生效

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
