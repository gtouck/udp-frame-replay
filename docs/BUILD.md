# 构建与打包

## 依赖

| 工具 | 版本 |
|---|---|
| Rust | 使用可构建当前 Cargo.lock 的工具链 |
| Node.js | 20 以上 |

各平台还需要 Tauri 的系统依赖，见 <https://tauri.app/start/prerequisites/>。
Linux 上通常是 `webkit2gtk-4.1`、`librsvg2-dev`、`build-essential`；
Windows 上是 WebView2 运行时（Win11 自带）与 MSVC 生成工具。

当前锁文件中的 time 0.3.55 需要 Rust 1.88 以上。Windows 开发验收使用 Rust 1.96.1。

串口调试锁定 serialport 4.10.1。Linux 通过 libudev 元数据枚举串口，Debian/Ubuntu 构建需安装
`pkg-config` 和 `libudev-dev`，运行环境需 `libudev1`。Windows 使用系统 COM 驱动，macOS 使用 IOKit 和系统串口驱动。

## 开发

```bash
npm install
npm run tauri dev
```

界面改动也可以不启动 Rust 端单独调：

```bash
npm run dev
# 浏览器打开 http://localhost:1420/dev-preview.html
```

`dev-preview.html` 里装了一套 Tauri IPC 桩件，跑的是 `src/` 下的真实前端代码。
应用代码不为此改动任何一行。

## 测试

```bash
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run build                     # 前端类型检查 + 构建
npm run test:build                # 前端产物同步与缓存保护测试
```

端到端测试会绑定本机 UDP 端口并真实收发，其中组播回环一项依赖本机允许组播回环。

### 串口调试验收

前端合同测试使用 Node.js 22.18。启动 Vite 后，在另一个终端运行浏览器验收。

```bash
node --test scripts/serial-debug.test.mjs
node scripts/check-serial-debug.mjs
node scripts/check-themes.mjs
```

Windows 浏览器验收使用 Microsoft Edge。Linux 和 macOS 可通过 `npx playwright install chromium`
安装串口页面脚本所用的测试浏览器。原有主题回归脚本使用 Microsoft Edge。
两个浏览器脚本都接受预览地址作为可选参数。
预览使用共享的串口合同样本，模拟线路、定时回环和驱动报告的断开。串口页面脚本还检查七主题、
窄窗活动标签、清屏时丢弃晚到页、虚拟列表，以及关闭串口后继续使用已打开的网络调试会话。

Windows 驱动独占验证需要明确指定一只可用于测试的系统串口。在 PowerShell 设置实际端口名后运行以下测试。

```powershell
$env:SERIAL_DEBUG_TEST_PORT = "COM12"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib serial_debug::tests::platform::windows_native_exclusive_lifecycle -- --exact --ignored
```

双向字节验证需要另指定电平相容的配对端口或系统可枚举的虚拟端口对。以下示例使用 COM12 和 COM11。

```powershell
$env:SERIAL_DEBUG_TEST_PORT = "COM12"
$env:SERIAL_DEBUG_TEST_PEER = "COM11"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib serial_debug::tests::platform::windows_com_pair_roundtrip -- --exact --ignored
```

Linux 和 macOS 使用以下 PTY 用例验证双向字节。macOS 用例注入已打开的 PTY，实际线路波特率仍由实物对端核对。

```bash
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib serial_debug::tests::platform::posix_pty_roundtrip -- --exact
```

实物验收还需核对线路参数、流控及拔插。Windows 的硬件流控由 CTS 控制发送，RTS 常有效。
拔插告警依据驱动报错时刻，端口列表变化仅用于提示。验收时分别记录枚举与独占开关、真实双向字节、
流控及释放时延。

## 打包

```bash
npm run tauri build
```

产物在 Cargo target 目录的 `release/bundle/` 下。默认是 `src-tauri/target/`，
设置了 `CARGO_TARGET_DIR` 或 `.cargo/config.toml` 时，以 `cargo metadata --no-deps --format-version 1`
返回的 `target_directory` 为准：

| 平台 | 产物 |
|---|---|
| macOS | `macos/*.app`、`dmg/*.dmg` |
| Windows | `msi/*.msi`、`nsis/*-setup.exe` |
| Linux | `deb/*.deb`、`appimage/*.AppImage`、`rpm/*.rpm` |

## 免安装压缩包

```bash
npm run package:portable
```

产物在 `release/`：一个 `产品名-v版本-平台-架构.zip`，外加解压后的同名目录（方便直接跑一下看看）。
里面是 exe、`使用说明.md`、`示例数据/` —— 解压即用，不需要安装程序。

常用参数：

```bash
npm run package:portable -- --skip-build                         # 复用已有的 release 产物，只重新打包
npm run package:portable -- -- --target x86_64-pc-windows-msvc     # 第二个 -- 之后原样转给 tauri build
```

脚本做的事：`tauri build --no-bundle`（只编译，不生成 MSI/NSIS）→ 摆好目录 → 压缩。
target 目录问 `cargo metadata` 要，不写死 `src-tauri/target`（`CARGO_TARGET_DIR` 可能把它挪走）。

### 保留前端产物缓存

`npm run build` 每次仍执行 TypeScript 检查和 Vite 构建。Vite 先写入
`src-tauri/target/frontend-build/` 的独立暂存目录，成功后按内容同步到 `dist/`：

- 内容相同的文件保留原有时间戳，避免 Tauri 嵌入相同资源时仍触发 Rust 重编译。
- 新增、变化或损坏的文件会更新，旧哈希资源会清理。
- 类型检查或 Vite 构建失败时，不覆盖上一次成功的 `dist/`。
- 同步仅允许生成目录，拒绝目录链接；开发态 `npm run dev` 的行为不变。

直接运行 `npm run tauri build` 与便携打包都会通过原有 `beforeBuildCommand` 使用这条流程，
前端构建不会重复执行。图标没有重复生成步骤，因此无需额外图标缓存。

查看 Rust 阶段的 timing 报告：

```bash
npm run tauri -- build --no-bundle -- --timings
```

报告在 Cargo target 目录的 `cargo-timings/` 下；它不包含前端构建、复制和 ZIP 压缩。

### 2026-10-27 打包耗时实测

Windows x64，24 个逻辑 CPU，rustc 1.96.1、Tauri CLI 2.11.4、Node 22.18.0。
沿用 `package:portable` 的完整路径：类型检查、Vite、Tauri release `--no-bundle`、复制及 ZIP。
测试制品放在独立目录，没有覆盖 `release/` 中已有的包，也没有清理共享 Cargo 缓存。
使用默认主机 target、jobs=24，没有额外 RUSTFLAGS；测试时禁止联网下载依赖。

最终配置只生成桌面程序需要的 `rlib`，保留 `opt-level=3`、`panic=abort` 和 `strip=true`，
改用 ThinLTO、16 个代码生成单元。依赖预热后的结果如下：

| 测量范围 | 优化前 | 优化后 | 耗时减少 |
| --- | ---: | ---: | ---: |
| 完整打包，需重编译应用库及 EXE | 125.6s | 31.3s | 约 75% |
| 完整打包，完全无改动 | 125.6s | 5.3s | 约 96% |
| Rust 阶段，需重编译应用库及 EXE | 120.8s | 26.4s | 约 78% |

- 优化前完整打包两次为 126.3s、124.8s。即使没有改动，也因前端文件 mtime 变化而重编译两个单元。
- 优化后重编译三次为 33.4s、29.9s、31.3s，中位数 31.3s；通过仅触碰 `src-tauri/src/lib.rs` 的 mtime
  触发重编译，源文件内容不变。三次均为 453 个 Fresh、2 个 Dirty。
- 优化后无改动两次为 5.31s、5.36s，455 个单元全部 Fresh；Cargo `Finished` 耗时为 0.33～0.37s。
- 库类型切换首轮约 150.4s，包含依赖重建，并受另一轮试验触碰时间戳干扰；另一次锁等待试验已取消。
  ThinLTO/代码生成配置切换首轮约 84.9s，也包含依赖重建。这些记录不计入热构建统计，后续有效样本均串行采集。
- 仅保留 `rlib`、仍用 Fat LTO/单个代码生成单元时，一次热构建为 105.2s，仅作中间对照。

EXE 从 5.33 MiB 增至 5.91 MiB，约增加 11%；ZIP 从 2.91 MiB 增至 2.99 MiB，约增加 3%。
已逐文件核对 ZIP 内容、中文 UTF-8 文件名和内嵌图标；优化前后 DLL 导入一致，
没有新增需要单独分发的 `vcruntime`/`msvcp` DLL，Windows 系统 UCRT 依赖仍然存在。

验收通过 `npm run test:build` 的 4 项构建测试，以及
`cargo test --manifest-path src-tauri/Cargo.toml --release --offline --quiet` 的 203 项测试
（3 项大文件测试按原配置忽略）。还验证了真实 TypeScript 检查失败时，`dist` 内容及时间戳均不变。

这些数字包含前端构建及 ZIP，不包含依赖安装和测试；不能当作空缓存首次构建的耗时。
尚未测量 MSI/NSIS 安装包、打包后 GUI，以及现场数据的吞吐和微秒级抖动对照。

### 配置为什么不会跑到用户目录去

免安装的前提是「删掉文件夹就等于卸载干净」，这不是打包脚本能保证的，靠的是 `src-tauri/src/portable.rs`：

- Tauri 在 Windows/Linux 上默认把 webview 数据目录指向 `%LOCALAPPDATA%\<identifier>`，
  自动记忆的配置存在 localStorage 里，也就一并落到了用户目录。
- 所以窗口改成在 `lib.rs` 的 `setup` 里建（`tauri.conf.json` 里那个窗口配了 `"create": false`），
  建的时候把 `data_directory` 指到 `<程序目录>/data`。
- 程序目录不可写时（装进了 `Program Files`、或从只读介质运行）退回系统目录：
  便携性没了，但配置还记得住，比启动直接失败强。
- 手动存的配置档，存取对话框的默认位置也是程序所在目录（`app_dir` 命令）。

### 打包脚本里两个 Windows 的坑

改这个脚本时别踩回去：

- **不能用 `fs.cpSync` 拷目录**。Node 22 在 Windows 上，目标路径带中文且长到一定程度时它会直接
  access violation（退出码 `0xC0000005`），而压缩包的目录名恰好是「中文产品名 + 版本 + 平台」。
  脚本里用 `copyFileSync` 自己递归。
- **不能用自带的 `tar` 压 zip**。bsdtar 不置 UTF-8 标志位，中文文件名到资源管理器里就是乱码。
  脚本走 .NET 的 `ZipFile`，并且优先用 `pwsh` —— Windows PowerShell 5.1 那套 .NET Framework
  写出来的目录分隔符是 `\`，不合 zip 规范。

### macOS 上的 DMG 打包

`.app` 在任何环境下都能打出来。`.dmg` 那一步会调 `bundle_dmg.sh`，
它用 AppleScript 让 Finder 设置磁盘映像的窗口外观 —— 在没有图形会话
或未授予自动化权限的环境（CI、SSH、容器）里会失败，报：

```
failed to bundle project: error running bundle_dmg.sh
```

这时 `.app` 已经在 `bundle/macos/` 里了，可以直接用或自行压缩分发。
要出 `.dmg` 就在有图形会话的机器上跑，并在
系统设置 → 隐私与安全性 → 自动化 里允许终端控制 Finder。

只要 `.app` 的话可以跳过 DMG：

```bash
npm run tauri build -- --bundles app
```

### macOS 的本地网络权限

macOS 15 起有「本地网络隐私」：未授权的 App 发往同一局域网的流量**全部**被拦，
组播、广播、局域网单播一律返回 `EHOSTUNREACH`（errno 65）。能上公网却发不到
网关，就是这个原因 —— 不是路由问题，也不是代码问题。

`src-tauri/Info.plist` 声明了 `NSLocalNetworkUsageDescription`，Tauri 打包时会
自动发现 `tauri.conf.json` 同目录下的这个文件并合并（不需要在 `tauri.conf.json`
里配置）。有了它，系统才会弹授权框，App 才会出现在
系统设置 → 隐私与安全性 → 本地网络 的列表里。

验证是否合并成功：

```bash
plutil -p "src-tauri/target/release/bundle/macos/运控测试助手.app/Contents/Info.plist" \
  | grep NSLocalNetwork
```

两个坑：

- **`tauri dev` 下拿不到这个权限**。dev 模式跑的是裸二进制，没有 app bundle
  也就没有 Info.plist。要验证组播必须 `tauri build` 后运行 `.app`。
- **ad-hoc 签名的 App 权限不持久**。默认构建出来是 `Signature=adhoc`
  （`codesign -dvvv` 可查），系统按 cdhash 认 App，每次重新构建都会变，
  已授予的权限随之失效。要权限稳定就得用 Developer ID 证书签名，见下面「签名」。

### 跨平台构建

Tauri 不支持跨平台交叉编译 —— 每个平台的包都要在对应系统上构建。
可行的做法：

- 在三台机器（或虚拟机）上分别执行 `npm run tauri build`
- 用 CI 的多平台矩阵，例如 GitHub Actions 的
  `runs-on: [macos-latest, windows-latest, ubuntu-22.04]`

Apple Silicon 与 Intel 的 macOS 包需要分别构建，或用
`npm run tauri build -- --target universal-apple-darwin` 出通用包。

## 签名

发布给别人用时需要签名，否则 macOS 会拦下来、Windows 会弹 SmartScreen 警告：

- macOS：需要 Apple Developer ID 证书与公证（notarization）
- Windows：需要代码签名证书

配置方式见 <https://tauri.app/distribute/>。自用或内网分发可以跳过。
