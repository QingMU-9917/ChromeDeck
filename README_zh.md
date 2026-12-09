<div align="center">
  <img src="assets/logo-256.png" width="88" height="88" alt="ChromeDeck Logo" />
  <h1>ChromeDeck</h1>
  <p><b>开源免费的 Windows 本地多 Chrome Profile 隔离与加密凭据工作台</b></p>
  <p>
    <a href="README.md">English</a> · <b>简体中文</b>
  </p>
  <p>
    <a href="https://github.com/QingMU-9917/ChromeDeck/releases/latest"><img src="https://img.shields.io/github/v/release/QingMU-9917/ChromeDeck?style=flat-square&color=10b981" alt="Latest Release" /></a>
    <a href="https://github.com/QingMU-9917/ChromeDeck/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/QingMU-9917/ChromeDeck/ci.yml?style=flat-square&label=CI" alt="CI Status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/QingMU-9917/ChromeDeck?style=flat-square&color=3b82f6" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20x64-0078d4?style=flat-square" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Electron-45%20%2B%20Node%20SQLite-334155?style=flat-square" alt="Electron 45" />
  </p>
  <p>
    <a href="#-快速开始">快速开始</a> ·
    <a href="#-为什么选择-chromedeck">核心对比</a> ·
    <a href="#-界面预览">界面预览</a> ·
    <a href="#-架构与安全设计">架构与安全</a> ·
    <a href="#-路线图">路线图</a>
  </p>
</div>

<p align="center">
  <img src="docs/screenshots/hero-workspace.png" alt="ChromeDeck 主工作台" width="960" />
</p>

> **ChromeDeck** 是一款 100% 本地优先的 Windows 多 Chrome 账号隔离桌面工作台。每个账号拥有完全独立的 UUID 浏览器 Profile、自带认证透传的独立 HTTP/SOCKS5 代理桥、Windows DPAPI 本地加密密码/2FA 凭据库、置顶快切小浮窗与零自动化参数原生填表，并可选支持 OAuth/RT 核验与额度巡检——**完全 MIT 开源、零云端上传、零遥测、零按窗口数收费**。

---

## ✨ 为什么选择 ChromeDeck？

| 核心能力 | ChromeDeck (MIT 开源) | Chrome 原生多 Profile | 商业多开 / 指纹浏览器 |
| :--- | :---: | :---: | :---: |
| **完全免费开源、不限窗口数** | ✅ | ✅ | ❌ 按窗口数 / 席位订阅收费 |
| **100% 本地存储、零云端同步** | ✅ SQLite + Windows DPAPI | ✅ | ❌ 多需联网登录与云端同步 |
| **每号独立带账密代理（HTTP / SOCKS5）** | ✅ 内置本机代理认证桥（免装插件、无认证弹窗） | ❌ 仅全局代理或手动装插件 | ✅ |
| **加密密码 + 实时 2FA 动态码库** | ✅ RFC 6238 实时倒计时 + 一键复制 | ❌ | ⚠️ 功能简陋 |
| **零风控参数原生自动填表** | ✅ Windows UI Automation（无 `--enable-automation`） | ❌ | ⚠️ 常见 CDP/插件注入痕迹 |
| **安全改邮箱 & 冒号/RT 批量导入核验** | ✅ 保留原 Profile，入库前自动核验 RT 归属防串号 | ❌ | ⚠️ 支持有限 |
| **可选硬件指纹内核隔离** | ✅ 与正版 Chrome 硬隔离双目录（`--shardx`） | ❌ | ✅ |

---

## 🖼️ 界面预览

<table>
  <tr>
    <td width="50%">
      <b>午夜曜石暗黑主题 &amp; 8 套配色</b><br/>
      <sub>内置 8 套主题与自定义主色调，支持紧凑行密度与自定义显隐列。</sub>
      <br/><br/>
      <img src="docs/screenshots/theme-obsidian.png" alt="午夜曜石暗黑主题" />
    </td>
    <td width="50%">
      <b>全局命令面板（<code>Ctrl+K</code>）</b><br/>
      <sub>键盘直达任意账号，回车打开浏览器、Shift+回车弹小浮窗、Alt+回车进详情。</sub>
      <br/><br/>
      <img src="docs/screenshots/command-palette.png" alt="Ctrl+K 命令面板" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <b>全格式导入实时预览 &amp; RT 归属核验</b><br/>
      <sub>兼容 <code>----</code>、<code>:</code>、<code>：</code>、Tab、CSV 与 JSON，自动保护含冒号密码并拦截串号 RT。</sub>
      <br/><br/>
      <img src="docs/screenshots/import-verify.png" alt="批量导入与归属核验" />
    </td>
    <td width="50%">
      <b>DPAPI 加密代理池与测速分配</b><br/>
      <sub>支持导入 HTTP/SOCKS5 与本机 Clash 节点，自动测速识别出口地区并均衡分配。</sub>
      <br/><br/>
      <img src="docs/screenshots/proxy-pool.png" alt="加密代理池" />
    </td>
  </tr>
</table>

<p align="center">
  <b>置顶小浮窗 &amp; 搜索快切面板</b><br/>
  <sub>无需切回主窗口即可搜索切号、筛选「仅已开」窗口、一键复制/自动填入实时 2FA 与账密。</sub><br/><br/>
  <img src="docs/screenshots/floating-switcher.png" alt="置顶小浮窗与快切" width="380" />
</p>

---

## 🚀 核心功能

### 1. 严格多账号隔离与防泄露配置
- **按 UUID 硬隔离浏览器目录**：每个账号独占 `data/profiles/<uuid>`（切换可选 ShardX 指纹内核时自动使用独立 `data/profiles/<uuid>--shardx`），彻底杜绝跨账号或跨内核掉 Cookie。
- **内置本机代理认证桥**：`desktop/proxy-bridge.cjs` 自动为每个带账密的 HTTP/SOCKS5 代理在 `127.0.0.1` 建轻量隧道，Chrome 直接通过 `--proxy-server` 启动，**无需安装代理插件，永不弹出代理账密弹窗**。
- **防关联默认值**：默认开启 WebRTC 防泄露（`disable_non_proxied_udp`）、按账号固定差异化窗口分辨率、可选按出口地区自动匹配 `--lang`。
- **便携不占 C 盘**：数据默认落在程序同级 `data/`，也可通过 `data-dir.txt` 或环境变量 `CHROME_ACCOUNT_WORKSPACE_DATA_DIR` 指向任意盘符。

### 2. Windows DPAPI 本地加密与数据防误删
- **全量敏感信息 DPAPI 加密**：密码、2FA 密钥、恢复码、代理账密、OAuth 客户端密钥、Google Refresh Token（RT）与 7 天回收站快照全部走 Electron `safeStorage`（绑定当前 Windows 用户加密落盘）。
- **安全修改邮箱**：传错/打错邮箱无需删号重来，在详情弹窗点「修改邮箱」即可修正，完整保留原 UUID 绑定的浏览器 Profile、密码、2FA 与历史额度。
- **7 天加密回收站**：误删单个或批量账号后，7 天内随时按条或按批一键无损撤销恢复。

### 3. 桌面级高频交互体验
- **现代高密度工作台**：表头点击排序、自定义账号分组、Shift 连选、右键 16 项快捷菜单、双击备注原地编辑、紧凑/舒适视图切换、列显隐自定义。
- **非阻塞后台胶囊**：耗时批量任务可一键收起到右上角后台继续执行，完成后发系统桌面通知。
- **置顶小浮窗 & 零风控原生填表**：基于 Windows UI Automation 直接填表（不传 `--enable-automation`），小浮窗内置搜索快切、实时 6 位 2FA 倒计时、一键复制全套凭证与系统托盘常驻。

### 4. 智能导入、RT 归属核验与可选进阶模块
- **全格式解析引擎**：支持 `----`、`--`、Tab、`|`、`;`、`,`、英文冒号 `:`、中文全角冒号 `：`、标准 CSV（含可选 `RT` 列）与 AGY JSON 粘贴，自动保护 `otpauth://` URL、含冒号/逗号的复杂密码以及含 `--` 的 RT。
- **入库前自动联网核验 RT 归属**：批量导入、CSV 导入、RT 弹窗与单号编辑均默认核验 RT 实际对应的 Google 邮箱，遇到串号/失效立即拦截，并提供一键 **「归位到真实邮箱」** 或 **「更正原号邮箱并绑定」**。
- **可选 OAuth / 额度 / 巡检模块**：本机环回 PKCE OAuth 授权、定时 0-Token 额度刷新、账号地区/年龄/付款资料/家庭组探测、CPA/AGY 导出与人工手动触发的短信验证队列。

---

## 🔒 架构与安全设计

```mermaid
flowchart LR
    UI["渲染层 UI (Sandbox + 严格 CSP)"] -->|Preload IPC| Main["Electron 主进程"]
    Main --> DB["SQLite 数据库 (元数据与额度)"]
    Main --> Vault["DPAPI 加密库 (密码 / 2FA / 代理 / RT / 回收站)"]
    Main --> Bridge["本机代理认证桥 (HTTP / SOCKS5)"]
    Main --> UIA["Windows UI Automation (零参数原生填表)"]
    Bridge --> Chrome["独立隔离 Chrome / 可选 ShardX Profile"]
    UIA -.-> Chrome
```

- **严格沙箱隔离**：主窗与浮窗均启用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false` 与严格 CSP（`default-src 'self'; script-src 'self'; style-src 'self'`），零内联脚本与样式。
- **零硬编码密钥**：开源仓不包含任何 OAuth `client_secret`，完全由用户通过界面 DPAPI 加密配置或环境变量自行提供。
- 详细安全模型与漏洞反馈方式见 [SECURITY.md](SECURITY.md)。

---

## ⚡ 快速开始

### 方式一：下载 Windows 便携包（推荐）
1. 前往 **[GitHub Releases](https://github.com/QingMU-9917/ChromeDeck/releases/latest)** 下载最新的 `ChromeDeck-<version>-win-x64.zip`。
2. 解压到任意文件夹，双击 **`ChromeDeck.exe`** 即可启动（需本机安装 Google Chrome）。

> **关于 Windows SmartScreen 提示**：由于开源个人项目暂未购买商业代码签名证书，首次双击运行 Windows 可能弹出「Windows 已保护你的电脑」，点击 **「更多信息 → 仍要运行」** 即可，或直接按方式二从源码自行构建。

### 方式二：从源码运行与打包
环境要求：**Windows 10/11 (x64)** + **Node.js >= 22**。

```bash
git clone https://github.com/QingMU-9917/ChromeDeck.git
cd ChromeDeck
npm install
npm test             # 运行全部 76 条单元测试
npm start            # 自动检测/补全 Electron 二进制并启动
npm run package:win  # 打包 Windows 便携目录与 release/ChromeDeck-*.zip
```

> **国内网络加速提示**：如果下载 Electron 较慢，可先设置国内镜像：
> ```powershell
> $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
> npm install --registry=https://registry.npmmirror.com
> ```

---

## ⚙️ 可选配置说明

### 1. OAuth 客户端凭据（仅 OAuth / RT 功能需要）
如果你只使用 ChromeDeck 管理多 Chrome Profile、独立代理和密码/2FA，**无需任何 OAuth 配置**。

如需使用网页 OAuth 授权、RT 刷新、归属核验或额度巡检，可通过以下任一方式配置自己的 Google OAuth Desktop Client：
- **界面加密配置（推荐）**：打开左下角 **「全局设置」 → 「4. OAuth 客户端凭据」** 填写保存（经 Windows DPAPI 加密存至 `<dataDir>/credentials/oauth-client.json`）。
- **环境变量注入**：
  ```powershell
  $env:CAW_OAUTH_CLIENT_ID="your-client-id.apps.googleusercontent.com"
  $env:CAW_OAUTH_CLIENT_SECRET="your-client-secret"
  ```

### 2. 可选外部扩展：`google-qr-sms-helper`（按需外部加载）
本仓库**不内置、不分发**第三方浏览器扩展。如需在验证流程中按需加载外部 MIT 扩展 `google-qr-sms-helper`，请自行下载解压到以下任一目录（按优先级自动探测）：
1. 环境变量指定：`CAW_QR_SMS_HELPER_DIR=<你的扩展目录>`
2. 工作台数据目录：`<dataDir>\extensions\google-qr-sms-helper\manifest.json`
3. 用户目录：`%USERPROFILE%\chrome-ext\google-qr-sms-helper\manifest.json`

### 3. 可选硬件指纹内核（ShardX Chromium）
将自行获取的内核放到程序同级 `runtime/shardx-chromium/ShardX-Windows/chrome.exe`，或在「全局设置」手动指定路径即可按账号独立切换。

---

## 🗺️ 路线图

- [x] UUID 硬隔离多 Chrome Profile 与本机 HTTP/SOCKS5 认证代理桥
- [x] Windows DPAPI 全量加密库（密码 / 2FA / 代理池 / RT / 7 天回收站）
- [x] 8 套主题、`Ctrl+K` 命令面板、系统托盘、非阻塞后台胶囊与置顶快切浮窗
- [x] 安全改邮箱、冒号/RT 全格式导入与入库前自动核验 RT 归属
- [x] GitHub Actions 自动单测与 Windows 便携包自动发版
- [ ] **应用内中/英文双语界面切换（i18n）**
- [ ] **自定义口令整库加密迁移包（AES-256-GCM 跨机无损搬家）**
- [ ] **轻量版本更新提醒（对接 GitHub Releases）**
- [ ] **功能模块开关**（面向纯多开+代理用户的极简模式）

欢迎在 [GitHub Discussions](https://github.com/QingMU-9917/ChromeDeck/discussions) 提想法，或阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 一起参与共建！

---

## ⭐ Star History

<a href="https://star-history.com/#QingMU-9917/ChromeDeck&Date">
  <img src="https://api.star-history.com/svg?repos=QingMU-9917/ChromeDeck&type=Date" alt="Star History Chart" width="680" />
</a>

---

## ⚠️ 免责声明与开源许可

- **免责声明**：本项目仅用于个人多账号浏览器环境隔离、本地工作区管理与开发测试学习。请严格遵守当地法律法规及所访问第三方平台的服务条款，使用本项目产生的任何后果由使用者自行承担。
- **开源协议**：基于 [MIT License](LICENSE) 开源。
- **致谢**：Windows Chrome 路径探测与独立 Profile 启动思路延续自 [gorkys/chromeProfileManage](https://github.com/gorkys/chromeProfileManage)（MIT）。完整第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
