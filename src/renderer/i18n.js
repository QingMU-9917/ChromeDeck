(() => {
  const EXACT_ZH_TO_EN = {
    // Brand & Window
    "Chrome 账号工作台": "ChromeDeck Workspace",
    "账号工作台": "ChromeDeck",
    "Chrome · 本地隔离工作区": "Chrome · Isolated Profiles",
    "左侧分类": "Sidebar",
    "顶部筛选": "Top Filters",

    // Sidebar navigation
    "总览": "Overview",
    "全部账号": "All Accounts",
    "已验证账号": "Verified",
    "RT 已授权": "RT Authorized",
    "已打开": "Running",
    "已封号": "Banned",
    "验证方式": "Verification",
    "未验证接码": "SMS Ready",
    "未验证人脸": "Face Check",
    "仅扫码验证": "QR Only",
    "待核对": "Needs Review",
    "付款与会员": "Billing & Tier",
    "已有付款资料": "Has Payments",
    "无付款资料": "No Payments",
    "家庭组母号": "Family Manager",
    "家庭组子号": "Family Member",
    "普通账号": "Standard",
    "账号分组": "Account Groups",
    "＋ 新建": "+ New",
    "标签": "Tags",
    "未分组": "Ungrouped",
    "未分组账号": "Ungrouped Accounts",

    // Theme & Sidebar Footer
    "主题配色": "Theme",
    "青瓷翠玉": "Jade",
    "钴蓝工坊": "Cobalt",
    "琥珀暖纸": "Amber",
    "鸢尾紫霞": "Iris",
    "绯樱珊瑚": "Rose",
    "午夜曜石": "Obsidian",
    "极光炭黑": "Aurora",
    "极夜松青": "Nordic",
    "代理池": "Proxies",
    "全局设置": "Settings",
    "数据目录": "Data Dir",

    // Toolbar & Menus
    "批量工具": "Batch Tools",
    "后台自动授权": "Background Auto OAuth",
    "屏外自动登录 + 2FA + 换取 RT": "Offscreen login + 2FA + OAuth RT",
    "后台自动登录浏览器（自带 RT 号）": "Offscreen Auto Browser Login (RT Accounts)",
    "屏外自动登录 Google 留存浏览器登录态，不改动已有 RT": "Persist browser cookies offscreen without touching RT",
    "批量测 RT / 额度": "Batch Check RT / Quota",
    "检测验证状态、会员等级与实时额度": "Probe verification state, tier & live quota",
    "批量测地区 / 付款 / 家庭": "Batch Probe Region / Payments / Family",
    "屏外读取关联国家、付款资料与家庭组": "Read country, payments profile & family offscreen",
    "批量自动关闭付款资料": "Batch Auto-Close Payments Profile",
    "自动过 2FA/密码重验并批量关闭 Google 付款资料": "Auto reauth and close Google Payments profiles",
    "探测验证方式并分类": "Probe Verification Method",
    "极速直连识别接码 / 人脸 / 仅扫码": "Fast detect SMS / Face / QR & Console 1st-verify",
    "离线扫描卡点": "Offline Blocker Scan",
    "零网络扫描本地历史标记卡点": "Zero-network local Chrome history scan",
    "批量自动补填生日": "Batch Auto-Fill Birthday",
    "为「缺生日」账号自动填成年日期并清标": "Auto-fill adult birthday and clear tag",
    "验证队列": "Verify Queue",
    "导入 / 数据": "Import / Data",
    "批量导入": "Batch Import",
    "批量导入账号": "Batch Import Accounts",
    "支持卡片文本 / CSV 导入": "Cards text (---- / :), CSV & JSON",
    "RT / CPA 凭据管理": "RT / CPA Vault",
    "批量导入 RT、导出 CPA 压缩包": "Import RTs & export CLIProxyAPI ZIP",
    "导出账号 / AGY": "Export Accounts / AGY",
    "导出卡片 TXT、CSV 或 AGY JSON": "Export TXT, CSV or AGY JSON",
    "跨机加密备份 / 还原 (.cdeck)": "Encrypted Backup / Restore (.cdeck)",
    "AES-256-GCM 口令加密整库，换电脑无损迁移": "AES-256-GCM passphrase vault for cross-PC migration",
    "导入用量 CSV": "Import Usage CSV",
    "从 CSV 文件同步历史额度记录": "Sync quota snapshots from CSV",
    "最近删除 / 撤销恢复": "Trash / Undo Delete",
    "保留 7 天删除快照，支持原 ID 还原": "7-day snapshots with original UUID restore",
    "下载账号 CSV 模板": "Download Account CSV Template",
    "下载用量 CSV 模板": "Download Usage CSV Template",
    "新增账号": "Add Account",
    "单个新增": "Single Account",
    "批量卡密导入 (----)": "Batch Import (----)",

    // KPI Cards
    "全部账号资产": "Total Accounts",
    "RT 授权与可用率": "RT Auth & Health",
    "独立 Chrome 运行中": "Active Isolated Browsers",
    "待核对与付款资料": "Review & Payments",
    "隔离 Profile": "Isolated Profiles",
    "独立 Profile + 代理，互不串号": "Isolated profiles & proxies, zero cross-talk",

    // Filter bar & table tools
    "家庭组视图": "Family View",
    "仅有备注": "Notes Only",
    "全部到期": "All Expiry",
    "有效期内": "Active",
    "已到期": "Expired",
    "未填到期日": "No Expiry",
    "排序：最近导入优先（新→旧）": "Sort: Newest Imported",
    "排序：邮箱 A→Z": "Sort: Email A→Z",
    "排序：最近打开优先": "Sort: Recently Opened",
    "排序：订阅最早到期": "Sort: Expiry Soonest",
    "排序：反重力额度从低到高": "Sort: Quota Low→High",
    "排序：反重力额度从高到低": "Sort: Quota High→Low",
    "全部状态 / 验证方式": "All Status / Verification",
    "已验证可用": "Verified Available",
    "仅基础 Gemini（未确认一验）": "Basic Gemini Only (Unconfirmed)",
    "待一验（未过一验）": "1st Verify Pending",
    "待二验 / 三验+（Console 已过）": "2nd / 3rd+ Verify (Console OK)",
    "未验证接码（排除人脸/无法降级）": "SMS Ready (Excl. Face/QR)",
    "未验证人脸": "Face Required",
    "仅扫码验证（无法降级）": "QR Only (Locked)",
    "待验证（全部）": "Needs Verification (All)",
    "卡点：缺生日": "Blocker: Missing Birthday",
    "已封号/停用": "Banned / Disabled",
    "资格/地区不符": "Ineligible / Region",
    "未核对": "Unchecked",
    "全部付款资料": "All Payments",
    "付款资料未检测": "Payments Unknown",
    "全部订阅": "All Tiers",
    "全部家庭组角色": "All Family Roles",
    "未入家庭组": "No Family Group",
    "全部账号分组": "All Groups",
    "全部标签": "All Tags",
    "重置筛选": "Reset Filters",
    "弹小浮窗": "Auto Float",
    "授权自动填登录": "Auto-Fill Login",
    "紧凑视图": "Compact View",
    "舒适视图": "Comfort View",
    "列显示 ▾": "Columns ▾",
    "Shift 连选 · 右键菜单": "Shift Range · Right-Click",

    // Table headers
    "账号 / 快捷凭证": "Account / Quick Copy",
    "状态 · 权益 · 付款与分组": "Status · Tier · Billing & Group",
    "代理出口": "Proxy Exit",
    "浏览器": "Browser",
    "反重力额度 / 订阅": "Quota / Subscription",
    "操作": "Actions",

    // Row chips & buttons
    "复制": "Copy",
    "密码": "Pwd",
    "辅邮": "Rec",
    "全套": "All",
    "+ 备注": "+ Note",
    "测 RT": "Check",
    "检测中…": "Checking…",
    "读资料": "Profile",
    "读取中…": "Reading…",
    "查家庭": "Family",
    "探测中…": "Probing…",
    "打开": "Open",
    "启动中": "Opening",
    "关闭": "Close",
    "关闭中": "Closing",
    "授权": "Auth",
    "授权中…": "Auth…",
    "切号": "Switch",
    "验证": "Verify",
    "开启中": "Starting",
    "浮窗": "Float",
    "详情": "Edit",
    "用量": "Usage",
    "暂无额度": "No Quota",
    "旧记录": "Stale",
    "○ 未打开": "○ Idle",
    "● 运行中": "● Running",
    "从未打开": "Never opened",
    "指纹 158": "FP 158",
    "跟随本机代理": "System Proxy",
    "跟随系统网络": "System Network",
    "强制直连": "Direct",
    "未绑定独立代理": "No Dedicated Proxy",
    "独立代理": "Proxy",
    "独立代理（未填）": "Proxy (Empty)",
    "● 实测可用": "● Verified OK",
    "● 实测可对话": "● Live Chat OK",
    "● 反重力可用": "● AG Available",
    "● 反重力·限流": "● AG Rate-Limited",
    "● 仅基础 Gemini": "● Basic Gemini",
    "● 基础对话 · 未验一验": "● Basic Chat · Unverified",
    "✓ 正常": "✓ OK",
    "RT 未存": "No RT",
    "RT 已存": "RT Saved",
    "反重力未测": "AG Unchecked",
    "待一验": "1st Verify",
    "待二验": "2nd Verify",
    "待三验": "3rd Verify",
    "Console 已过": "Console OK",
    "Console 未过": "Console Blocked",
    "一验未测": "1st Unchecked",
    "✕ 已封号": "✕ Banned",
    "✕ 已受限": "✕ Restricted",
    "✕ 已封号/停用": "✕ Banned/Disabled",
    "✕ RT 失效": "✕ RT Invalid",
    "✕ 地区不符": "✕ Region Blocked",
    "✕ 地区不支持": "✕ Unsupported Region",
    "✕ 资格不符": "✕ Ineligible",
    "仅扫码": "QR Only",
    "需人脸": "Face Req",
    "缺生日": "No Birthday",
    "已建付款": "Has Payments",
    "无付款资料": "No Payments",
    "★ 默认 Chrome": "★ Default Chrome",
    "● 当前 AG": "● Active AG",

    // Context menu items
    "打开独立浏览器": "Open Isolated Browser",
    "关闭该账号浏览器": "Close Account Browser",
    "弹出置顶小浮窗": "Open Floating Panel",
    "⚡ 后台自动登录浏览器（不改 RT）": "⚡ Auto Login Browser (Keep RT)",
    "⚡ 后台自动登录浏览器（需先存密码）": "⚡ Auto Login Browser (Need Password)",
    "网页授权拿 RT": "Web OAuth for RT",
    "★ 设为默认 Chrome 数据": "★ Set as Default Chrome Data",
    "↩ 恢复原默认 Chrome 数据": "↩ Restore Original Default Chrome",
    "▶ 切号启动 Antigravity": "▶ Switch & Launch Antigravity",
    "▶ 仅切号 Antigravity（不启动）": "▶ Switch Antigravity Only (No Launch)",
    "⚡ 无感热切 Antigravity（不关主窗口）": "⚡ Hot-Switch Antigravity (Keep Window)",
    "▶ 切号并启动 Antigravity": "▶ Switch & Launch Antigravity",
    "⚙ 切号策略 / 独立多开…": "⚙ Switch Strategy / Multi-Instance…",
    "▶ 切换 / 启动 Antigravity": "▶ Switch / Launch Antigravity",
    "仅切换（不启动）": "Switch Only",
    "⚡ 无感热切": "⚡ Hot-Switch",
    "切换并启动": "Switch & Launch",
    "打开 Chrome 验证": "Open Chrome to Verify",
    "设为系统默认应用": "Set Default Apps",
    "▶ 独立多开 Antigravity 实例": "▶ Launch Isolated Antigravity Instance",
    "复制邮箱": "Copy Email",
    "复制登录密码": "Copy Password",
    "复制实时 2FA 动态码": "Copy Live 2FA Code",
    "复制完整 RT 令牌": "Copy Full RT",
    "复制全套凭据": "Copy Full Credentials",
    "快速编辑备注…": "Quick Edit Note…",
    "移入自定义分组…": "Move to Group…",
    "一键测 RT / 查额度": "Check RT & Quota",
    "后台读资料（地区/付款/年龄）": "Probe Profile (Region/Payments/Age)",
    "自动关闭付款资料…": "Auto-Close Payments Profile…",
    "编辑完整详情": "Edit Full Details",
    "删除该账号…": "Delete Account…",

    // Settings dialog & new Wave 1-4 controls
    "全局统一设置与防关联配置": "Global Settings & Anti-Correlation",
    "界面语言与工作区模式": "Language & Workspace Mode",
    "界面语言": "UI Language",
    "极简通用模式（隐藏 Antigravity / 5sim / 验证队列，专注多开 Chrome 与代理管理）": "Minimal Generic Mode (Hide Antigravity / 5sim / Queue for pure Chrome multi-profile)",
    "自动检查 GitHub Release 新版本提醒": "Check GitHub Releases for updates automatically",
    "立即检查更新": "Check for Updates",
    "界面主题配色与自定义主色调": "Theme Palette & Custom Accent",
    "恢复主题默认色": "Reset Accent",
    "保存全局设置": "Save Settings",
    "导入 OAuth JSON": "Import OAuth JSON",
    "测试 OAuth 连通与凭据": "Test OAuth Config",
    "显示": "Show",
    "隐藏": "Hide",
    "清除本地保存的 OAuth 凭据（回退环境变量）": "Clear Saved OAuth Credentials",
    "5. 外部扩展一键挂载器与 Antigravity 路径": "5. External Extension Manager & Antigravity Path",
    "从文件夹挂载扩展": "Mount Extension Folder",
    "从 ZIP 导入扩展": "Import Extension ZIP",
    "选择 Antigravity.exe": "Browse Antigravity.exe",
    "6. 跨机加密备份 (.cdeck) 与本地隐私审计": "6. Cross-PC Encrypted Backup (.cdeck) & Privacy Audit",
    "导出加密备份 (.cdeck)": "Export Encrypted Backup (.cdeck)",
    "还原加密备份 (.cdeck)": "Restore Encrypted Backup (.cdeck)",
    "从本机 Antigravity 导入当前账号 RT": "Import Current Antigravity RT",
    "恢复原默认 Chrome": "Restore Default Chrome",
    "写回并恢复原默认 Chrome": "Write Back & Restore Chrome",
    "立即下载": "Download",
    "取消": "Cancel",
    "确定": "Confirm",
    "保存": "Save",
    "清空勾选": "Clear Selection",
    "全选当前列表": "Select All Visible",
    "开始导入": "Start Import",
    "查看版本": "View Release",
  };

  const PATTERN_ZH_TO_EN = [
    [/^(\d+)\s*个账号(.*)$/, (_, n, rest) => `${n} accounts${rest.replace(/窗口活跃/g, "active").replace(/家庭组视图/g, "Family View")}`],
    [/^清理封号\s*\((\d+)\)$/, (_, n) => `Clean Banned (${n})`],
    [/^回收站\s*\((\d+)\)$/, (_, n) => `Trash (${n})`],
    [/^已选\s*(\d+)\s*个账号$/, (_, n) => `${n} selected`],
    [/^待(\d+)验$/, (_, n) => `Verify #${n}`],
    [/^今天\s+(\d{2}:\d{2})$/, (_, t) => `Today ${t}`],
    [/^昨天\s+(\d{2}:\d{2})$/, (_, t) => `Yesterday ${t}`],
    [/^(\d+)天未开$/, (_, d) => `${d}d idle`],
    [/^生效\s+(.+)$/, (_, d) => `ToS ${d}`],
    [/^核对\s+(.+)$/, (_, d) => `Checked ${d}`],
    [/^到期\s+(.+)$/, (_, d) => `Exp ${d}`],
    [/^已到期\s+(.+)$/, (_, d) => `Expired ${d}`],
    [/^今日\s+(.+)$/, (_, n) => `Today ${n}`],
    [/^另\s+(\d+)\s+组$/, (_, n) => `+${n} more`],
    [/^全部地区\s*\((\d+)\)$/, (_, n) => `All Regions (${n})`],
    [/^⟳\s*自动刷额\s*(\d+)m(.*)$/, (_, m, rest) => `⟳ Auto Quota ${m}m${rest.replace(/下次/g, "Next").replace(/刷额中/g, "Refreshing").replace(/已暂停/g, "Paused")}`],
    [/^★\s*默认 Chrome 已接管：(.+)$/, (_, email) => `★ Default Chrome Active: ${email}`],
    [/^发现新版本\s*v?([^\s]+)$/, (_, ver) => `New version v${ver} available`],
  ];

  let currentLang = "zh-CN";
  const textOriginals = new WeakMap();
  const attrOriginals = new WeakMap();
  let observer = null;
  let pendingRaf = 0;

  function translateText(raw, lang = currentLang) {
    const str = String(raw ?? "");
    if (!str || lang !== "en-US") return str;
    const trimmed = str.trim();
    if (!trimmed) return str;
    const lead = str.slice(0, str.indexOf(trimmed));
    const tail = str.slice(str.indexOf(trimmed) + trimmed.length);
    if (Object.prototype.hasOwnProperty.call(EXACT_ZH_TO_EN, trimmed)) {
      return lead + EXACT_ZH_TO_EN[trimmed] + tail;
    }
    for (const [re, repl] of PATTERN_ZH_TO_EN) {
      if (re.test(trimmed)) {
        return lead + trimmed.replace(re, repl) + tail;
      }
    }
    return str;
  }

  function processElement(el, lang) {
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "CODE") return;
    // Preserve editable user inputs
    const attrs = ["placeholder", "title", "aria-label"];
    let savedAttrs = attrOriginals.get(el);
    for (const attr of attrs) {
      if (!el.hasAttribute(attr)) continue;
      const val = el.getAttribute(attr);
      if (lang === "en-US") {
        if (!savedAttrs) {
          savedAttrs = {};
          attrOriginals.set(el, savedAttrs);
        }
        if (savedAttrs[attr] === undefined) {
          savedAttrs[attr] = val;
        }
        const translated = translateText(savedAttrs[attr], "en-US");
        if (translated !== val) el.setAttribute(attr, translated);
      } else if (savedAttrs && savedAttrs[attr] !== undefined) {
        if (val !== savedAttrs[attr]) el.setAttribute(attr, savedAttrs[attr]);
      }
    }

    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        const cur = child.nodeValue || "";
        if (!cur.trim()) continue;
        if (lang === "en-US") {
          let orig = textOriginals.get(child);
          if (orig === undefined) {
            orig = cur;
            textOriginals.set(child, orig);
          } else {
            // If app code dynamically replaced text with a fresh Chinese string, capture the new original
            const expectedEn = translateText(orig, "en-US");
            if (cur !== expectedEn && /[\u4e00-\u9fff]/.test(cur)) {
              orig = cur;
              textOriginals.set(child, orig);
            }
          }
          const next = translateText(orig, "en-US");
          if (next !== cur) child.nodeValue = next;
        } else {
          const orig = textOriginals.get(child);
          if (orig !== undefined && cur !== orig) {
            const expectedEn = translateText(orig, "en-US");
            if (cur === expectedEn) {
              child.nodeValue = orig;
            } else {
              textOriginals.set(child, cur);
            }
          }
        }
      } else if (child.nodeType === 1) {
        processElement(child, lang);
      }
    }
  }

  function applyTree(root, lang = currentLang) {
    if (typeof document === "undefined") return;
    const target = root || document.body;
    if (!target) return;
    if (observer) observer.disconnect();
    try {
      processElement(target, lang);
      if (document.title) {
        document.title = lang === "en-US" ? "ChromeDeck Workspace" : "Chrome 账号工作台";
      }
      document.documentElement.lang = lang === "en-US" ? "en" : "zh-CN";
    } finally {
      startObserver();
    }
  }

  function startObserver() {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined" || !document.body) return;
    if (!observer) {
      observer = new MutationObserver(() => {
        if (currentLang !== "en-US") return;
        if (pendingRaf) return;
        pendingRaf = requestAnimationFrame(() => {
          pendingRaf = 0;
          applyTree(document.body, currentLang);
        });
      });
    }
    if (currentLang === "en-US") {
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  }

  function setLanguage(lang) {
    const next = lang === "en-US" ? "en-US" : "zh-CN";
    currentLang = next;
    try { localStorage.setItem("caw.uiLanguage", next); } catch { /* ignore */ }
    if (typeof document !== "undefined" && document.body) {
      applyTree(document.body, next);
    }
    return next;
  }

  function getLanguage() {
    return currentLang;
  }

  function t(zhText) {
    return translateText(zhText, currentLang);
  }

  const api = {
    setLanguage,
    getLanguage,
    translateText,
    t,
    applyTree,
    EXACT_ZH_TO_EN,
  };

  if (typeof window !== "undefined") {
    window.cdeckI18n = api;
    try {
      const saved = localStorage.getItem("caw.uiLanguage");
      if (saved === "en-US") currentLang = "en-US";
    } catch { /* ignore */ }
    if (typeof document !== "undefined") {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => {
          if (currentLang === "en-US") applyTree(document.body, "en-US");
        });
      } else if (currentLang === "en-US") {
        applyTree(document.body, "en-US");
      }
    }
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
