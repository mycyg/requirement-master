# 需求管理大师 · 部署 & 运维手册

## 一、目录布局

```
D:\需求管理大师\               # 本地工作目录
├── app/                       # FastAPI 主应用源码
├── asr_service/               # Qwen3-ASR 独立服务源码
├── tts_service/               # CosyVoice 独立服务源码
├── client/                    # 一行安装脚本（Rust/Tauri 客户端；旧 Python 托盘已迁移）
├── web/                       # Vite + React 前端
├── systemd/                   # 三个 systemd unit 文件
├── scripts/                   # 部署/运维脚本（paramiko 操作 192.168.5.53）
│   ├── server_creds.py        # SSH 密码 (gitignored)
│   ├── provision.py           # 一次性引导服务器
│   ├── provision_asr.py       # 装/重装 ASR 服务
│   ├── provision_tts.py       # 装/重装 TTS 服务
│   ├── deploy.py              # 推 app/client/downloads + 备份数据 + 重启 web
│   ├── deploy_web.py          # 安全发布 web/dist 静态资源（无需重启 web）
│   ├── restart_all.py         # 重启三服务并 health 检查
│   ├── verify_systemd.py      # 查三个 unit 的 enable/active 状态
│   └── smoke_m*.py            # 各里程碑的 e2e 烟雾测试
└── DEPLOY.md
```

服务器上：
```
/srv/yqgl/
├── app/        ← scripts/deploy.py 推上来的代码
├── venv/       ← Python 3.12 venv (主 app 用)
├── asr_service/        ← asr_service 代码
├── tts_service/        ← tts_service 代码
├── web/
│   ├── dist -> releases/dist-...  ← 当前线上前端构建产物 symlink
│   └── releases/                  ← deploy_web.py 保留最近发布版本
├── downloads/  ← Windows Tauri/NSIS 安装包（/downloads/yqgl-client-setup.exe）
└── data/
    ├── yqgl.db          # SQLite
    ├── uploads/         # 提需求方上传的附件
    ├── voice/           # 临时语音转写文件
    ├── outputs/         # markitdown 解析全文落盘
    ├── auto/            # AI 自动处理的工作目录
    └── deliveries/      # 交付包 zip
```

ASR / TTS 服务用的是 **uv 装的 Python 3.13** (`~/.local/share/uv/python/cpython-3.13-.../bin/python3.13`)，通过 `PYTHONUSERBASE=/home/mycyg/.local` 复用 user-site 的 torch / qwen_asr / cosyvoice 依赖（详见 memory）。

---

## 二、首次部署（已完成，备查）

```bash
# 1. 引导服务器：装 uv + Python 3.12 + 建 /srv/yqgl + 装主 app 依赖 + 装 systemd web unit
python scripts/provision.py

# 2. 准备 Python 3.13 + 验证 user-site 包齐
python scripts/setup_py313.py

# 3. 准备 ASR/TTS 共用依赖（torch/qwen-asr/CosyVoice 运行时）
python scripts/install_cosy_deps.py

# 4. ASR/TTS 服务
python scripts/provision_asr.py
python scripts/provision_tts.py

# 5. 主 app 代码 + 前端构建
npm ci
npm run build                   # shared + 浏览器 Web
npm run build --workspace=client-tauri  # 客户端 webview
# scripts/deploy.py 的强制前置条件：先在 Windows + ASCII 路径构建 fresh NSIS 安装包和 sidecar
npm run tauri:build --workspace=client-tauri
python scripts/deploy.py --env  # 首次部署必须同步 app/.env；会备份 data、同步 app/client/downloads 并重启后端
python scripts/deploy_web.py    # 安全发布 web/dist

# 6. 校验
python scripts/verify_systemd.py
```

启用 systemd 自启已在每个 provision 脚本里调过 `systemctl enable`，重启服务器后会自动跑起来。

---

## 三、常规迭代

| 改动类型 | 命令 |
|---|---|
| 改了 `app/` 后端 / `client/` 安装脚本 / 本地 installer | `python scripts/deploy.py`（会先备份 `/srv/yqgl/data`；找不到 fresh installer 会硬失败，避免发布 stale 客户端） |
| 改了 `web/` 前端 | `npm run build && python scripts/deploy_web.py` |
| 改了 `client-tauri/**` 或 `shared/src/**`（客户端 WebView/共享 UI） | `npm run build --workspace=client-tauri`；发布 `/downloads/yqgl-client-setup.exe` 前必须继续跑 `npm run tauri:build --workspace=client-tauri` 生成 fresh installer，再跑 `python scripts/deploy.py` |
| 改了 `asr_service/` | `python scripts/provision_asr.py` |
| 改了 `tts_service/` | `python scripts/provision_tts.py` |
| 改了 `.env` | `python scripts/deploy.py --env` |
| 改了 systemd unit | 跑对应 provision 脚本做 `daemon-reload`/`enable`，再跑 `python scripts/restart_all.py` 重启并检查 |

每次部署前，`deploy.py` 会把远端 `/srv/yqgl/data` 打成 `/srv/yqgl/backups/data-<timestamp>.tgz`；部署完脚本末尾会用 `curl -f` 打 `/api/health` 自检。`deploy_web.py` 只换静态文件，不重启 web。

> ⚠️ **`yqgl-web` 必须单 worker（`--workers 1`）**。SSE 推送总线、在线状态表、AI 澄清并发槽、后台任务去重都是**进程内单例**；开第二个 worker 会脑裂——worker A 发的 SSE 事件到不了连在 worker B 的客户端（静默，无报错），在线/去重也各算各的。要横向扩容必须先上共享 broker（Redis pub/sub）再加 worker。

---

## 四、客户端

团队成员推荐使用一行安装命令。Windows 版本会下载 `/downloads/yqgl-client-setup.exe` 并运行 Tauri/NSIS 安装器；这个文件由 `scripts/deploy.py` 优先从本地 `client-tauri/src-tauri/target/release/bundle/nsis/` 的 fresh installer 镜像到 `/srv/yqgl/downloads/`。Linux/macOS 脚本保留为轻量辅助启动方式。

注意：`npm run build --workspace=client-tauri` 只更新 WebView 静态资源，不会生成新的 Windows 安装包；`client-tauri/**` 或 `shared/src/**` 变更后，发布给团队安装前必须跑 Tauri 打包。`npm run tauri:build --workspace=client-tauri` 会在安装包旁写入 source hash sidecar，`scripts/deploy.py` 只会上传 sidecar 与当前源码匹配的 fresh installer。

部署后可以跑下载链路 smoke：

```powershell
$env:YQGL_SMOKE_CLIENT_BASE="http://192.168.5.53:8080"; powershell -ExecutionPolicy Bypass -File scripts\smoke_client_install.ps1
```

```powershell
powershell -ExecutionPolicy Bypass -c "iwr -UseBasicParsing http://192.168.5.53:8080/client/install.ps1 | iex"
```

```bash
curl -fsSL http://192.168.5.53:8080/client/install.sh | bash
```

开发本地端前端：

```bash
npm run dev --workspace=client-tauri -- --host 127.0.0.1 --port 5174
```

一行 PowerShell 安装会预写 `%APPDATA%\yqgl\config.json`：`server_url=http://192.168.5.53:8080`，并把工作目录设为 `D:\工作需求`。如果是从网页横幅直接下载 `.exe` 双击安装，安装器只负责装程序，不写团队服务端；首次启动时按弹窗填写：
- 服务端 IP：`192.168.5.53`
- 端口：`8080`
- 请求地址：由 IP + 端口自动生成；团队内网统一使用 `192.168.5.53:8080`
- 昵称：你自己
- 项目保存位置：默认 `D:\工作需求`；需求文件会落到 `项目保存位置\<project>\<code>\`

确认后开始托盘运行：右下角托盘图标常驻。右键菜单：
- 打开主窗口 / 需求大厅 / 待办收件箱
- 立即拉新需求
- 打开项目网盘后按项目同步
- 完成并交付…（从需求详情页进入）
- 接单状态：空闲 / 忙碌 / 自定义
- 网盘同步：关 / 仅下载
- 暂停/恢复同步
- 设置…
- 退出

Tauri 打包需要 Rust/Cargo；中文路径下 cargo 可能失败，建议在 ASCII 路径构建。

### 开机自启
安装脚本已自动创建启动项；手工排障时检查：
`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\`

---

## 五、用户日常流程

### 提需求方
1. 浏览器开 `http://192.168.5.53:8080`（或你的 `192.168.5.x` 服务地址）
2. 填昵称 → cookie 持久化
3. 新建项目（slug 用 ASCII）→ +提一个需求
4. 写描述 + 上传附件（语音输入可用）
5. 跟 AI 对话澄清，每条 AI 消息可 🔊 听
6. 总结出来后：
   - **如果 AI 判定 ai_doable=true** → 默认勾选"让 AI 试一下"→ 点投递 → 后台 AI 跑，详情页可看实时 thinking + tool_call
   - **如果勾掉** → 投递给人工，托盘客户端收到通知
7. 收到 delivered 通知 → 详情页"交付物" tab 看 LLM 写的交付文档 + 下载 zip / 单文件
8. 接受 / 申请返工

### 接单方（你）
1. 托盘弹"有新需求待接单"通知
2. 项目保存位置里出现 `D:\工作需求\<project>\<code>\` 含 `requirement.md` / `metadata.json` / `attachments/`
3. 你在该目录下随便写代码 / 文档
4. 写完点托盘"完成任务并上传…"→ 选这条需求 → 自动 zip + 分片上传
5. 服务端 LLM 写交付文档，状态变 delivered
6. 提需求方接受或申请返工

---

## 六、维护命令速查

```bash
# SSH 登录
ssh your-ssh-user@your.server.ip

# 三服务状态
systemctl status yqgl-web yqgl-asr yqgl-tts

# 看日志
tail -f /srv/yqgl/data/web.log
tail -f /srv/yqgl/data/asr.log
tail -f /srv/yqgl/data/tts.log

# 看数据库
sqlite3 /srv/yqgl/data/yqgl.db
# .tables / .schema requirements / select code, status from requirements;

# 重启所有
sudo systemctl restart yqgl-web yqgl-asr yqgl-tts

# 清缓存（小心，会删全部 AI 自动处理工作目录与未交付包）
# rm -rf /srv/yqgl/data/auto/*  /srv/yqgl/data/deliveries/_partial/*

# 客户端 log
type %APPDATA%\yqgl\client.log
```

---

## 七、配置 / 凭据

- 服务端 `.env`：`/srv/yqgl/app/.env`（含 LLM API key、cookie secret 等）
- `ADMIN_CLAIM_SECRET`：管理员账号在**新设备**登录所需的口令（内网昵称模型下，不设此口令任何人输入管理员昵称即可越权）。仅告知管理员本人；已登记的管理员设备凭 client token 继续可用，留空则禁止新设备登录管理员账号
- 客户端配置：`%APPDATA%\yqgl\config.json`（含 `server_ip / server_port / server_url / sync_root / drive_sync_root / client_token`；删了就重新走首次配置）
- LLM 接口：DeepSeek Anthropic 兼容 `https://api.deepseek.com/anthropic`，model `deepseek-v4-pro` (主) / `deepseek-v4-flash` (快)
- ASR：Qwen3-ASR-1.7B，常驻显存 ~5GB
- TTS：Fun-CosyVoice3-0.5B，常驻显存 ~3GB（3 音色 male/yujie/xiaoguang）
- 总显存预算：≤24GB（RTX 3090），主 LLM 走外网 API 不占本地

---

## 八、风险 & 已知限制

- ASR/TTS 第一次启动时模型加载需要 2~10s，期间 `/health` 返回 `ready:false`，前端调用会拿到 503/502。日常重启间隔够长基本不踩。
- 客户端 cookie 不持久（与浏览器 cookie 独立），删 `config.json` 后要重新填昵称。
- 安全：cookie 只签名不加密；适合内网。要上公网前必须加密 + HTTPS。
- LLM 失败/速率限制：聊天和 auto-process 都有 retry，但极端情况下用户会看到错误信息；重试一下即可。
