<div align="center">
  <img src="assets/logo-256.png" width="84" height="84" alt="ChromeDeck Logo" />
  <h1>ChromeDeck</h1>
  <p><b>Windows 本地多 Chrome Profile 账号隔离与加密凭据工作台</b></p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20x64-0078d4?style=flat-square" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Electron-45-47848f?style=flat-square" alt="Electron 45" />
    <img src="https://img.shields.io/badge/Storage-SQLite%20%2B%20Windows%20DPAPI-334155?style=flat-square" alt="SQLite + DPAPI" />
  </p>
</div>

面向 Windows 的本地多 Chrome Profile 账号管理桌面应用（Electron 45 + 原生 `node:sqlite` + Windows DPAPI）。每个账号拥有完全独立的浏览器 Profile 目录、区分色、独立代理出口与加密凭证库，所有数据仅保存在本机，无云端上传或遥测。

## 核心特性

### 1. 多账号隔离与本地安全存储
- **独立 Profile 目录**：按账号 UUID 隔离 `data/profiles/<uuid>`，支持在标准 Google Chrome 与可选的 ShardX C++ 指纹内核之间按账号独立隔离（`profiles/<uuid>--shardx`），互不覆盖 Cookie。
- **Windows DPAPI 加密**：账号密码、2FA TOTP 密钥、恢复码、代理账密、代理池、OAuth 客户端凭据、Google Refresh Token（RT）与 7 天删除回收站快照全部走 Electron `safeStorage`（Windows DPAPI）加密落盘。
- **防泄露配置**：内置 WebRTC 防泄露（`disable_non_proxied_udp`）、按账号固定差异化窗口尺寸、可选按地区匹配 `--lang`。
- **便携数据目录**：默认使用程序同目录 `data/`，亦支持通过程序同级 `data-dir.txt` 或环境变量 `CHROME_ACCOUNT_WORKSPACE_DATA_DIR` 指定独立路径（不占 C 盘）。

### 2. 导入、安全改邮与 RT 归属核验
- **全格式批量导入**：支持 `----`、`--`、Tab、`|`、`;`、`,`、英文冒号 `:`、中文全角冒号 `：` 分隔的 2–5 列文本（自动保护 `otpauth://` / 代理 URL、含冒号密码及含 `--` 的 RT），同时支持标准 CSV（含可选 `RT` / `refresh_token` 列）与 AGY JSON 粘贴，实时展示解析数量预览。
- **导入前自动核验 RT 真实归属邮箱**：批量导入、CSV 导入、RT 弹窗与单号编辑均默认联网核验 RT 实际归属的 Google 邮箱，自动拦截串号/失效 RT，并提供一键「归位到真实邮箱」或「更正原号邮箱并绑定」纠错按钮。
- **安全修改邮箱**：账号详情弹窗支持解锁修改输错的邮箱，保存后完整保留原 UUID 绑定的浏览器 Profile、密码、2FA、额度历史，并同步检查 RT 归属一致性。

### 3. 桌面工作台交互体验
- **现代高密度列表**：支持表头排序、紧凑/舒适行密度切换、自定义显隐列、Shift 连选、右键 16 项快捷菜单、双击备注原地快改、8 套主题配色与自定义主色调。
- **非阻塞后台与快捷键**：`Ctrl+K` 全局命令面板、顶部浮层 Toast、批量任务可收起为非阻塞后台胶囊并发送系统桌面通知、系统托盘常驻、7 天 DPAPI 加密回收站撤销恢复。
- **置顶小浮窗 & 原生自动填表**：置顶小浮窗支持搜索快切账号、「仅已开」筛选、一键复制密码 / 实时 2FA / RT / 全套凭证、基于 Windows UI Automation 的原生自动填表（零 `--enable-automation` 参数）。

### 4. OAuth 授权、RT 巡检、代理池与可选扩展工作流
- **DPAPI 加密代理池**：支持多格式批量导入、读取本机代理/Clash 节点、测速与出口地区识别、均衡分配及导出 CPA（CLIProxyAPI）认证包 / AGY JSON。
- **OAuth / RT 额度与活性巡检**：支持本机环回 PKCE OAuth 授权、后台批量自动 OAuth、定时 0-Token 额度刷新、账号地区/年龄/付款资料/家庭组探测、以及人工手动启动的短信验证队列（可选接入 5sim）。

---

## 快速开始

### 方式一：下载便携包（Windows x64）
1. 从 [GitHub Releases](https://github.com/QingMU-9917/ChromeDeck/releases) 下载 `ChromeDeck-<version>-win-x64.zip` 并解压到任意目录。
2. 双击 `ChromeDeck.exe` 启动（需本机安装 Google Chrome）。

### 方式二：从源码运行与打包

环境要求：Windows 10/11 + Node.js >= 22。

```bash
git clone https://github.com/QingMU-9917/ChromeDeck.git
cd ChromeDeck
npm install
npm test             # 运行全部单元测试
npm start            # 启动开发预览
npm run package:win  # 打包 Windows 便携目录与 release/ChromeDeck-*.zip
```

> 国内网络环境如遇 Electron 下载较慢，可临时指定镜像：
> ```powershell
> $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
> npm install --registry=https://registry.npmmirror.com
> ```

---

## 配置说明

### 1. OAuth 客户端凭据（环境变量或界面加密配置）
开源版本**不内置任何硬编码 OAuth `client_id` / `client_secret`**。如果你仅使用多 Chrome Profile 隔离、密码/2FA 管理与代理池功能，无需配置。

如需使用网页 OAuth 授权、RT 刷新、归属核验或额度巡检，可通过以下任一方式提供你自己的 Google OAuth Desktop Client 凭据：

- **方式 A（推荐，界面配置）**：打开工作台左下角 **「全局设置」 → 「4. OAuth 客户端凭据」** 填入 `Client ID` 与 `Client Secret`，应用会通过 Windows DPAPI 加密保存至 `<dataDir>/credentials/oauth-client.json`。
- **方式 B（环境变量）**：启动前设置环境变量：
  ```powershell
  $env:CAW_OAUTH_CLIENT_ID="your-client-id.apps.googleusercontent.com"
  $env:CAW_OAUTH_CLIENT_SECRET="your-client-secret"
  ```
  （界面配置优先级高于环境变量；清除本地配置后自动回退环境变量。）

### 2. 可选外部扩展：`google-qr-sms-helper`（按需自行加载）
本仓库**不包含也不分发**任何第三方浏览器扩展。如需在「验证」功能中按需加载外部的 `google-qr-sms-helper`（MIT，上游仓库：`havenicec/google-qr-sms-helper`），请自行下载并解压到以下任意位置之一（按查找优先级排序）：

1. 通过环境变量显式指定目录：`CAW_QR_SMS_HELPER_DIR=<你的扩展目录>`
2. 放在工作台数据目录：`<dataDir>\extensions\google-qr-sms-helper\manifest.json`
3. 放在用户目录：`%USERPROFILE%\chrome-ext\google-qr-sms-helper\manifest.json`
4. 放在程序目录同级：`extensions\google-qr-sms-helper\manifest.json`

未安装该外部扩展不影响工作台其他任何功能。

### 3. 可选硬件指纹内核（ShardX Chromium）
若需为部分账号启用独立指纹内核，请将自行获取的内核放入程序同级 `runtime/shardx-chromium/ShardX-Windows/chrome.exe`，或在「全局设置」中手动指定路径。

---

## 安全与架构

- **Electron 沙箱隔离**：主窗口与置顶浮窗均启用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，并执行严格 CSP（`default-src 'self'; script-src 'self'; style-src 'self'`）。
- **DPAPI 本机绑定**：敏感凭据与 Windows 当前登录用户绑定加密；如需跨机器迁移，请在界面主动导出后再导入。
- 详细安全模型与漏洞反馈流程见 [SECURITY.md](SECURITY.md)。

## 免责声明

本项目仅供个人多账号环境隔离、本地浏览器 Profile 管理与开发测试学习使用。请严格遵守所在地区法律法规及各服务提供商的服务条款，使用本项目产生的任何后果由使用者自行承担。

## 致谢与许可

- 基于 [MIT License](LICENSE) 开源。
- Windows Chrome 探测与独立 Profile 启动思路延续自 [gorkys/chromeProfileManage](https://github.com/gorkys/chromeProfileManage)（MIT）。完整第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
