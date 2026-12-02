#!/usr/bin/env node
/**
 * 打免安装压缩包。
 *
 * Windows 放入独立 exe，macOS 放入 Tauri 生成的 .app。压缩包内同时包含说明和示例数据。
 *
 * 用法：
 *   node scripts/build-portable.mjs               # 编译并打包
 *   node scripts/build-portable.mjs --skip-build  # 复用已有的 release 产物
 *   node scripts/build-portable.mjs -- --target x86_64-pc-windows-msvc
 *   node scripts/build-portable.mjs -- --target universal-apple-darwin
 *                                                 # `--` 之后的参数原样转给 tauri build
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const isMacOS = process.platform === "darwin";

// ── 参数 ────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const skipBuild = argv.includes("--skip-build");
const separator = argv.indexOf("--");
// Bun 会吞掉 npm 脚本名之后的第一个 --，macOS 也接受直接传入的 Tauri 参数。
const passthrough = separator >= 0
  ? argv.slice(separator + 1)
  : isMacOS ? argv.filter((arg) => arg !== "--skip-build") : [];
const targetIndex = passthrough.findIndex((arg) => arg === "--target" || (isMacOS && arg === "-t"));
const inlineTarget = isMacOS ? passthrough.find((arg) => arg.startsWith("--target=")) : undefined;
const triple = targetIndex >= 0 ? passthrough[targetIndex + 1] : inlineTarget?.slice("--target=".length);

// ── 工具 ────────────────────────────────────────────────────

const log = (msg) => console.log(`\x1b[36m▸\x1b[0m ${msg}`);

/** 跑一条命令，失败就带着退出码停下 —— 半成品压缩包比没有压缩包更坑人。 */
function run(cmd, args, { cwd = root, shell = isWindows } = {}) {
  log(`${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell });
  if (r.status !== 0) {
    console.error(`\n\x1b[31m✗\x1b[0m 命令失败（退出码 ${r.status ?? "信号 " + r.signal}）：${cmd}`);
    process.exit(r.status || 1);
  }
}

/**
 * cargo 的产物目录。
 *
 * 不能假定是 `src-tauri/target` —— `CARGO_TARGET_DIR` 或 `.cargo/config.toml`
 * 都可能把它挪到别处（本机就挪了），写死路径的结果是编译成功却找不到 exe。
 */
function targetDir() {
  const r = spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
    cwd: join(root, "src-tauri"),
    encoding: "utf8",
    shell: isWindows,
  });
  if (r.status === 0) {
    try {
      return JSON.parse(r.stdout).target_directory;
    } catch {
      /* 落到下面的默认值 */
    }
  }
  return join(root, "src-tauri/target");
}

const humanSize = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * 递归拷贝目录。
 *
 * 不用 `fs.cpSync` 是因为它在 Node 22 的 Windows 上会崩：目标路径里带中文
 * 且长到一定程度时直接 access violation（退出码 0xC0000005），
 * 而这个压缩包的目录名恰好就是「产品名（中文）+ 版本 + 平台」。
 * copyFileSync 没这个毛病。
 */
function copyDir(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else copyFileSync(from, to);
  }
}

// ── 读配置 ──────────────────────────────────────────────────

const tauriConf = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
const cargoName = /^name\s*=\s*"(.+)"/m.exec(
  readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8"),
)?.[1];

const productName = tauriConf.productName;
const version = tauriConf.version;
/** Tauri 构建完会把 cargo 产物改名成 productName，改名前的名字留作后备。 */
const binaryNames = [tauriConf.mainBinaryName, productName, cargoName].filter(Boolean);

/** 压缩包名里的平台标识，让人一眼看出这包该给谁 */
const platform = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform] ?? process.platform;
const macArch = {
  "universal-apple-darwin": "universal",
  "aarch64-apple-darwin": "arm64",
  "x86_64-apple-darwin": "x64",
};
const arch = (isMacOS ? macArch[triple] : undefined) ?? process.arch;

const stageName = `${productName}-v${version}-${platform}-${arch}${isMacOS ? "-app" : ""}`;
const outDir = join(root, "release");
const stageDir = join(outDir, stageName);
const zipPath = join(outDir, `${stageName}.zip`);

// ── 编译 ────────────────────────────────────────────────────

if (skipBuild) {
  log("跳过编译，复用已有的 release 产物");
} else {
  // macOS 由 Tauri 打包 .app，Windows 只取 exe，避免生成 MSI / NSIS。
  // 前端构建由 tauri.conf.json 的 beforeBuildCommand 带起来，这里不必重复。
  const bundleArgs = isMacOS ? ["--bundles", "app"] : ["--no-bundle"];
  run("npm", ["run", "tauri", "build", "--", ...bundleArgs, ...passthrough]);
}

// ── 找程序产物 ──────────────────────────────────────────────

const ext = isWindows ? ".exe" : "";
// --target 会让产物多一层目录，这里跟着找
const releaseDir = join(targetDir(), triple ?? "", "release");
const appName = `${productName}.app`;
const candidates = isMacOS
  ? [join(releaseDir, "bundle", "macos", appName)]
  : binaryNames.map((name) => join(releaseDir, name + ext));

const artifact = candidates.find(existsSync);
if (!artifact) {
  console.error(
    `\x1b[31m✗\x1b[0m 没找到程序产物，试过：\n` +
      candidates.map((path) => `    ${path}`).join("\n") +
      (skipBuild ? "\n  用了 --skip-build —— 先跑一次完整构建试试。" : ""),
  );
  process.exit(1);
}

// ── 摆文件 ──────────────────────────────────────────────────

log(`整理 ${relative(root, stageDir)}`);
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

if (isMacOS) {
  // 保留应用包权限、符号链接和签名相关的元数据。
  const stagedApp = join(stageDir, appName);
  run("/usr/bin/ditto", [artifact, stagedApp]);
  if (!existsSync(join(stagedApp, "Contents", "_CodeSignature", "CodeResources"))) {
    // 无签名身份时，链接器的临时签名只覆盖可执行文件。补签整个应用包。
    run("/usr/bin/codesign", ["--force", "--sign", "-", stagedApp]);
  }
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp]);
} else {
  copyFileSync(artifact, join(stageDir, `${productName}${ext}`));
}
copyFileSync(join(root, "docs/USER_MANUAL.md"), join(stageDir, "使用说明.md"));
copyDir(join(root, "testdata"), join(stageDir, "示例数据"));

// ── 压缩 ────────────────────────────────────────────────────

rmSync(zipPath, { force: true });
log(`压缩 ${relative(root, zipPath)}`);

if (isWindows) {
  // 走 .NET 的 ZipFile，不用自带的 tar：bsdtar 写 zip 时不置 UTF-8 标志位，
  // 文件名的中文到了资源管理器里就是一片乱码（这包里从 exe 到说明全是中文名）。
  // ZipFile 遇到非 ASCII 名字会置上那个标志位。
  const script =
    "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${stageDir}','${zipPath}','Optimal',$true)`;
  // 优先 pwsh（.NET Core）：它写的目录分隔符是 zip 规范要求的 `/`，
  // Windows PowerShell 5.1 那套 .NET Framework 写的是 `\`，非 Windows 的解压工具会当成文件名的一部分。
  const shellExe = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { shell: true }).status === 0
    ? "pwsh"
    : "powershell";
  run(shellExe, ["-NoProfile", "-NonInteractive", "-Command", script], { shell: false });
} else if (isMacOS) {
  run("/usr/bin/ditto", ["-c", "-k", "--keepParent", stageDir, zipPath]);
} else {
  run("zip", ["-r", "-q", `${stageName}.zip`, stageName], { cwd: outDir });
}

// ── 收尾 ────────────────────────────────────────────────────

console.log(
  `\n\x1b[32m✓\x1b[0m ${relative(root, zipPath)}  ${humanSize(statSync(zipPath).size)}\n` +
    `  解压后的目录也留着了：${relative(root, stageDir)}\n`,
);
