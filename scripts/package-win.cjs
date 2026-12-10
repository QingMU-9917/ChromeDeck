"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const metadata = require("../package.json");

const root = path.resolve(__dirname, "..");

function resolveRuntimeDir() {
  const defaultDist = path.join(root, "node_modules", "electron", "dist");
  const installScript = path.join(root, "node_modules", "electron", "install.js");
  if (
    !process.env.ELECTRON_DIST_DIR &&
    !fs.existsSync(path.join(defaultDist, "electron.exe")) &&
    fs.existsSync(installScript)
  ) {
    console.log("未检测到 Electron 运行时二进制，正在自动执行 install-electron 下载…");
    execFileSync(process.execPath, [installScript], { cwd: root, stdio: "inherit" });
  }

  const candidates = [
    process.env.ELECTRON_DIST_DIR,
    defaultDist,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "electron.exe")) || fs.existsSync(path.join(dir, "ChromeDeck.exe"))) {
      return dir;
    }
  }
  throw new Error("未找到 Windows Electron 运行时目录，请先运行 npm install && npx install-electron 或设置 ELECTRON_DIST_DIR。");
}

const runtime = resolveRuntimeDir();
const baseName = "ChromeDeck-" + metadata.version + "-win-x64";
const output = path.join(root, "release", baseName);
const zipPath = path.join(root, "release", baseName + ".zip");

// 仅保留中英文语言包，节省约 45MB 便携包体积
const KEEP_LOCALES = new Set(["zh-CN.pak", "zh-TW.pak", "en-US.pak"]);
const SKIP_TOP_ENTRIES = new Set(["resources", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "LICENSE-gorkys.txt"]);

if (fs.existsSync(output)) {
  fs.rmSync(output, { recursive: true, force: true });
}
fs.mkdirSync(output, { recursive: true });

for (const entry of fs.readdirSync(runtime)) {
  if (SKIP_TOP_ENTRIES.has(entry)) continue;
  const src = path.join(runtime, entry);
  if (entry === "locales") {
    const dstLocales = path.join(output, "locales");
    fs.mkdirSync(dstLocales, { recursive: true });
    for (const loc of fs.readdirSync(src)) {
      if (KEEP_LOCALES.has(loc)) {
        fs.copyFileSync(path.join(src, loc), path.join(dstLocales, loc));
      }
    }
    continue;
  }
  const target = entry === "electron.exe" ? "ChromeDeck.exe" : entry;
  fs.cpSync(src, path.join(output, target), {
    recursive: true,
    filter: (source) => path.basename(source) !== "default_app.asar",
  });
}

const resources = path.join(output, "resources");
const appDir = path.join(resources, "app");
fs.mkdirSync(appDir, { recursive: true });

fs.writeFileSync(
  path.join(appDir, "package.json"),
  JSON.stringify({ name: metadata.name, version: metadata.version, main: metadata.main }, null, 2) + "\n",
  "utf8",
);

// 排除单元测试文件 (*.test.cjs / *.test.js)，不打进生产发布包
fs.cpSync(path.join(root, "desktop"), path.join(appDir, "desktop"), {
  recursive: true,
  filter: (source) => !source.endsWith(".test.cjs"),
});
if (fs.existsSync(path.join(root, "lib"))) {
  fs.cpSync(path.join(root, "lib"), path.join(appDir, "lib"), {
    recursive: true,
    filter: (source) => !source.endsWith(".test.js"),
  });
}
fs.cpSync(path.join(root, "src", "renderer"), path.join(appDir, "src", "renderer"), { recursive: true });
// 注意：开源版发布包绝不内嵌任何第三方 extensions/（用户按需通过「设置 → 扩展管理」外部安装到 data/extensions/）
fs.copyFileSync(path.join(root, "LICENSE"), path.join(output, "LICENSE"));
if (fs.existsSync(path.join(root, "THIRD_PARTY_NOTICES.md"))) {
  fs.copyFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), path.join(output, "THIRD_PARTY_NOTICES.md"));
}
fs.copyFileSync(path.join(root, "README.md"), path.join(output, "README.md"));
if (fs.existsSync(path.join(root, "README_zh.md"))) {
  fs.copyFileSync(path.join(root, "README_zh.md"), path.join(output, "README_zh.md"));
}
if (fs.existsSync(path.join(root, "assets", "app.ico"))) {
  fs.copyFileSync(path.join(root, "assets", "app.ico"), path.join(output, "app.ico"));
}

// 自动打 release zip（使用 Windows 内置 tar -a -c -f，不含前导 ./，Windows 资源管理器解压最干净）
if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
const topEntries = fs.readdirSync(output);
execFileSync("tar.exe", ["-a", "-c", "-f", zipPath, "-C", output, ...topEntries], { stdio: "inherit" });

const zipSizeMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(1);
console.log(`Built folder: ${output}`);
console.log(`Built zip:    ${zipPath} (${zipSizeMb} MB)`);
