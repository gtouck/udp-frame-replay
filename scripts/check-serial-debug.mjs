/** 先启动 Vite，再执行 node scripts/check-serial-debug.mjs [预览地址]。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const contract = JSON.parse(readFileSync(new URL("../testdata/serial-debug-contract.json", import.meta.url), "utf8"));
const preview = new URL(process.argv[2] ?? "http://127.0.0.1:1420/dev-preview.html");
preview.searchParams.set("serial-test", "1");
const browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge" } : {});
const themes = {
  light: "亮色", dark: "暗色", win98: "Windows 98", scope: "台式示波器",
  ledger: "工程记录纸", proof: "套色校样", glass: "液态玻璃",
};
const toolNames = { send: "回放发送", receive: "接收监测", debug: "网络调试", serial: "串口调试" };

try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(preview.href);

  const serial = page.getByRole("region", { name: "串口调试", exact: true });
  const navigation = page.getByRole("navigation", { name: "工具" });
  const compact = navigation.getByRole("combobox", { name: "切换模块" });
  const activity = navigation.locator(".tool-background");
  const lineState = serial.locator(".serial-session-state");
  const port = serial.getByRole("combobox", { name: "串口端口" });
  const draft = serial.getByRole("textbox", { name: "发送内容" });
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const serialButton = name => button(name, serial);
  const metrics = () => page.evaluate(() => window.__serialPreview.metrics());
  const status = () => page.evaluate(() => window.__serialPreview.status());
  const calls = async command => (await metrics()).calls[command] ?? 0;
  const waitCalls = (command, count) => page.waitForFunction(
    ([cmd, minimum]) => (window.__serialPreview.metrics().calls[cmd] ?? 0) >= minimum,
    [command, count],
  );
  const selectTheme = async theme => {
    await page.getByRole("button", { name: /^界面主题/ }).click();
    await page.getByRole("menuitemradio", { name: theme, exact: true }).click();
    await page.getByRole("menu", { name: "界面主题" }).waitFor({ state: "hidden" });
  };

  async function go(key) {
    if (await compact.isVisible()) await compact.selectOption(key);
    else await button(toolNames[key], navigation).click();
    await page.locator('.workspace-app[data-tool="' + key + '"]').waitFor();
  }
  async function keyboard(locator) {
    await locator.focus();
    assert.equal(await locator.evaluate(element => document.activeElement === element), true);
    await page.keyboard.press("Enter");
  }
  async function refreshPorts() {
    const next = await calls("serial_list_ports") + 1;
    await keyboard(serialButton("刷新"));
    await waitCalls("serial_list_ports", next);
    await page.waitForFunction(() => !document.querySelector(".serial-line-panel .serial-section-head button").disabled);
  }
  async function assertToolbar(width, theme) {
    const result = await page.evaluate(() => {
      const bar = document.querySelector(".bar");
      const visible = selector => [...bar.querySelectorAll(selector)].filter(node => node.getClientRects().length);
      const nodes = visible(".window-control, .bar-group > button, .recent > button");
      const buttons = nodes.map(node => {
        const { x, right, top, bottom, width, height } = node.getBoundingClientRect();
        return { x, right, top, bottom, name: node.getAttribute("aria-label") ?? node.textContent,
          reachable: node.contains(document.elementFromPoint(x + width / 2, top + height / 2)) };
      });
      return { buttons, navRight: bar.querySelector(".tool-nav").getBoundingClientRect().right,
        pageWidth: document.documentElement.scrollWidth, barWidth: bar.scrollWidth };
    });
    assert.ok(result.pageWidth <= width && result.barWidth <= width, theme + " 顶栏或页面溢出 " + JSON.stringify(result));
    assert.ok(result.buttons.every(({ x, right, reachable }) => x >= 0 && right <= width && reachable),
      theme + " 控件遮挡 " + JSON.stringify(result));
    assert.ok(result.navRight <= width, theme + " 导航溢出");
  }

  await compact.waitFor();
  assert.equal(await compact.getByRole("option").count(), 5);
  await go("serial");
  const baudInput = serial.getByRole("textbox", { name: "波特率", exact: true });
  const presets = serial.getByRole("combobox", { name: "常用波特率" });
  await baudInput.fill("115123123");
  const baudBox = await presets.boundingBox();
  await presets.click({ position: { x: baudBox.width - 12, y: baudBox.height / 2 } });
  await presets.getByRole("option", { name: "9600", exact: true }).click();
  assert.equal(await baudInput.inputValue(), "9600");
  await baudInput.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await baudInput.inputValue(), "19200");
  await baudInput.fill("115200");
  await port.locator('option[value="COM12"]').waitFor({ state: "attached" });
  assert.equal(await calls("serial_open"), 0);
  assert.equal(await port.inputValue(), "");
  assert.ok(await serialButton("打开").isDisabled());
  assert.deepEqual(await status(), contract.initialStatus);
  assert.equal(await serial.getByRole("combobox", { name: "流控", exact: true })
    .locator('option[value="hardware"]').textContent(), "硬件（CTS 控制发送，RTS 常有效）");

  await page.evaluate(() => window.__serialPreview.setPorts([]));
  await refreshPorts();
  await serial.getByText("未发现串口", { exact: true }).waitFor();
  await page.evaluate(ports => window.__serialPreview.setPorts(ports), contract.ports);
  await refreshPorts();
  await port.selectOption("COM12");
  const replaced = contract.ports.map(entry => entry.portName === "COM12" ? { ...entry, serialNumber: "B" } : entry);
  await page.evaluate(ports => window.__serialPreview.setPorts(ports), replaced);
  await refreshPorts();
  await serial.getByText(/设备标识已更改/).waitFor();
  assert.equal(await port.inputValue(), "");
  await port.selectOption("COM12");
  await page.evaluate(() => window.__serialPreview.failList("枚举失败"));
  await refreshPorts();
  await serial.getByRole("alert").getByText(/端口列表已过期.*枚举失败/).waitFor();
  assert.equal(await port.inputValue(), "COM12");
  assert.ok(await serialButton("打开").isDisabled());
  await page.evaluate(() => window.__serialPreview.failList(null));
  await refreshPorts();
  assert.ok(await serialButton("打开").isEnabled());

  const longName = "/dev/cu.usbserial-" + "实验室双机测试端口".repeat(12);
  await page.evaluate(ports => window.__serialPreview.setPorts(ports), [
    ...replaced, { ...contract.ports[1], portName: longName },
  ]);
  await refreshPorts();
  await port.selectOption(longName);
  assert.equal(await serial.locator(".serial-port-meta dd").first().getAttribute("title"), longName);
  await keyboard(serialButton("打开"));
  await keyboard(serialButton("取消打开"));
  await lineState.filter({ hasText: "未打开" }).waitFor();
  await keyboard(serialButton("打开"));
  await serialButton("关闭").waitFor();

  // 合同错误由桩件返回，与客户端对输入的提前检查独立。
  const invalidSend = await page.evaluate(async request => {
    request.request.sessionId = window.__serialPreview.status().sessionId;
    try { await window.__TAURI_INTERNALS__.invoke("serial_send", request); }
    catch (error) { return error; }
  }, contract.invalidSend);
  assert.equal(invalidSend?.code, "invalidArgument");
  assert.equal(invalidSend?.written, null);
  await draft.fill("中A");
  await serial.getByRole("combobox", { name: "行尾", exact: true }).selectOption({ label: "CRLF" });
  await serial.getByRole("region", { name: "发送预览" }).getByText("E4 B8 AD 41 0D 0A", { exact: true }).waitFor();
  await serialButton("发送").click();
  await serial.getByText("驱动已确认 6 字节", { exact: true }).waitFor();
  await serial.locator('.serial-record-row[data-direction="TX"]').getByText("E4 B8 AD 41 0D 0A", { exact: true }).waitFor();
  await serial.getByRole("combobox", { name: "记录显示格式" }).selectOption("text");
  await serial.locator('.serial-record-row[data-direction="RX"]').getByText("中A␍␊", { exact: true }).waitFor();
  await serial.getByRole("combobox", { name: "记录显示格式" }).selectOption("hex");

  await serial.getByRole("textbox", { name: /定时间隔/ }).fill("100");
  await serialButton("启动定时").click();
  await serial.getByText(/定时发送中.*字节/).waitFor();
  await go("debug");
  await serial.waitFor({ state: "hidden" });
  const hiddenViews = await calls("serial_view");
  const hiddenStatus = await calls("serial_status");
  const hiddenPorts = await calls("serial_list_ports");
  await button("打开会话").click();
  await page.getByText("会话已打开", { exact: true }).waitFor();
  await waitCalls("serial_status", hiddenStatus + 2);
  assert.equal(await calls("serial_view"), hiddenViews);
  assert.equal(await calls("serial_list_ports"), hiddenPorts);

  await go("receive");
  await button("开始监听").click();
  await compact.getByRole("option", { name: "接收监测 · 监听中", exact: true }).waitFor({ state: "attached" });
  await go("send");
  await button("打开文件").click();
  await button("开始发送").click();
  await compact.getByRole("option", { name: "回放发送 · 回放中", exact: true }).waitFor({ state: "attached" });
  await compact.getByRole("option", { name: "网络调试 · 会话中", exact: true }).waitFor({ state: "attached" });
  await compact.getByRole("option", { name: "串口调试 · 定时发送中", exact: true }).waitFor({ state: "attached" });
  assert.equal(await activity.locator(".tool-background-label").textContent(), "定时发送中");
  assert.equal(await activity.locator(".tool-background-count").textContent(), "+2");

  for (const width of [1199, 1200]) {
    await page.setViewportSize({ width, height: 640 });
    assert.equal(await compact.isVisible(), width === 1199);
    assert.equal(await button("串口调试", navigation).isVisible(), width === 1200);
    await assertToolbar(width, "导航断点");
  }
  for (const [width, height] of [[1000, 640], [1400, 900]]) {
    await page.setViewportSize({ width, height });
    for (const [id, theme] of Object.entries(themes)) {
      await go("send");
      await selectTheme(theme);
      assert.equal(await page.locator("html").getAttribute("data-theme"), id);
      assert.ok(await button("暂停").isVisible());
      await assertToolbar(width, theme);
      if (width === 1000) {
        assert.equal(await activity.locator(".tool-background-label").getAttribute("title"), "串口调试 · 定时发送中");
        assert.equal(await activity.locator(".tool-background-count").textContent(), "+2");
      } else {
        assert.equal(await button("串口调试", navigation).locator("small").textContent(), "定时发送中");
      }
      await go("serial");
      const arrowCenters = await serial.locator(".serial-line-panel select").evaluateAll(selects =>
        selects.map(select => {
          const icon = getComputedStyle(select, "::picker-icon");
          return select.getBoundingClientRect().right - select.clientLeft - parseFloat(icon.right) - parseFloat(icon.width) / 2;
        }));
      assert.ok(Math.max(...arrowCenters) - Math.min(...arrowCenters) <= 1, theme + " 串口下拉箭头未对齐");
      const display = serial.getByRole("combobox", { name: "记录显示格式" });
      await display.click();
      assert.ok(await display.evaluate(el => el.matches(":open") && getComputedStyle(el, "::picker-icon").transform !== "none"));
      await page.keyboard.press("Escape");
      assert.equal(await serial.locator(".serial-port-meta dd").first().getAttribute("title"), longName);
      assert.equal(await draft.inputValue(), "中A");
      const { x, y, width: w, height: h } = await serial.boundingBox();
      assert.ok(x >= 0 && y >= 0 && x + w <= width && y + h <= height, theme + " 页面溢出");
      assert.ok(await serial.evaluate(el => el.scrollWidth <= el.clientWidth), theme + " 串口面板溢出");
      await assertToolbar(width, theme);
    }
  }

  await page.setViewportSize({ width: 1000, height: 640 });
  await serialButton("暂停记录").click();
  const pausedViews = await calls("serial_view");
  const pausedStatus = await calls("serial_status");
  await page.evaluate(() => window.__serialPreview.inject("RX", "AB".repeat(4096), 540));
  await waitCalls("serial_status", pausedStatus + 2);
  assert.equal(await calls("serial_view"), pausedViews);
  await keyboard(serialButton("停止定时"));
  await serialButton("启动定时").waitFor();
  const ended = await status();
  assert.equal(ended.repeat, null);
  await serialButton("恢复记录").click();
  await serial.getByText(/记录覆盖缺口/).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".serial-record-row").length >= 5);
  const list = await page.evaluate(() => {
    const viewport = document.querySelector(".serial-record-scroll .overlay-scroll-viewport");
    const visible = Math.ceil((viewport.scrollTop + viewport.clientHeight) / 26) - Math.floor(viewport.scrollTop / 26);
    return { visible, rows: document.querySelectorAll(".serial-record-row").length,
      cached: Number(document.querySelector(".serial-table").getAttribute("aria-rowcount")) - 1 };
  });
  assert.ok(list.rows <= list.visible + 12);
  assert.ok(list.cached <= contract.limits.maxRecords);
  const bounded = await metrics();
  assert.ok(bounded.viewPeak.records <= contract.limits.pageRecords);
  assert.equal(bounded.viewPeak.bytes, contract.limits.pageBytes);
  assert.ok(bounded.bytes <= contract.limits.maxBytes);
  assert.ok(bounded.records <= contract.limits.maxRecords);
  const payloadRow = serial.locator('.serial-record-row[data-direction="RX"]').getByText(/^AB AB/).last();
  await payloadRow.waitFor();
  assert.equal((await payloadRow.textContent()).trim().split(" ").filter(byte => byte === "AB").length, 64);
  await payloadRow.click();
  const detail = page.getByRole("dialog", { name: "串口记录详情" });
  await detail.getByText("RX · 4096 B", { exact: true }).waitFor();
  assert.equal(await detail.count(), 1);
  await button("关闭", detail).click();

  await serialButton("暂停记录").click();
  await page.evaluate(() => {
    window.__serialPreview.inject("TX", "DEAD");
    window.__serialPreview.holdView();
  });
  await serialButton("恢复记录").click();
  await page.waitForFunction(() => window.__serialPreview.metrics().held);
  const beforeClearStatus = await calls("serial_status");
  await serialButton("清屏").click();
  await serialButton("正在清屏").waitFor();
  assert.equal(await calls("serial_status"), beforeClearStatus);
  await page.evaluate(() => window.__serialPreview.releaseView());
  await serial.getByText("暂无串口记录", { exact: true }).waitFor();
  assert.equal(await serial.getByText("DE AD", { exact: true }).count(), 0);
  assert.equal(await serial.getByText(/记录覆盖缺口/).count(), 0);
  const counts = serial.locator(".serial-counts");
  const afterClear = await status();
  assert.match(await counts.textContent(), new RegExp("TX " + afterClear.txCount + " 条"));
  assert.match(await counts.textContent(), new RegExp("RX " + afterClear.rxCount + " 条"));

  await page.evaluate(() => window.__serialPreview.disconnect());
  await serial.getByRole("alert").getByText(/驱动报告设备断开/).waitFor();
  await lineState.filter({ hasText: "串口故障" }).waitFor();
  assert.equal(await port.inputValue(), "");
  assert.ok(await serialButton("打开").isDisabled());
  await go("send");
  await page.waitForFunction(() => document.querySelector(".tool-background-label")?.textContent.trim() === "串口故障");
  assert.equal(await activity.locator(".tool-background-count").textContent(), "+2");
  await page.setViewportSize({ width: 1200, height: 640 });
  assert.equal(await button("串口调试", navigation).locator("small").textContent(), "串口故障");
  await assertToolbar(1200, "串口故障");
  await page.setViewportSize({ width: 1000, height: 640 });

  await go("serial");
  await port.selectOption("COM12");
  await keyboard(serialButton("打开"));
  await serialButton("关闭").waitFor();
  await keyboard(serialButton("关闭"));
  await lineState.filter({ hasText: "未打开" }).waitFor();
  await go("debug");
  await page.getByText("会话已打开", { exact: true }).waitFor();
  await page.getByRole("textbox", { name: "待发送内容" }).fill("NET");
  await button("发送一次").click();
  await page.locator(".debug-line").getByText("4E 45 54", { exact: true }).waitFor();

  await go("serial");
  await port.selectOption("COM12");
  await keyboard(serialButton("打开"));
  await serialButton("关闭").waitFor();
  const openId = (await status()).sessionId;
  await page.reload();
  await go("serial");
  await serialButton("关闭").waitFor();
  assert.equal((await status()).sessionId, openId);
  assert.equal(await calls("serial_open"), 0);
  assert.equal(await port.inputValue(), "COM12");
  await keyboard(serialButton("关闭"));
  await lineState.filter({ hasText: "未打开" }).waitFor();
  assert.deepEqual(pageErrors, []);
  console.log("通过串口导航与预览联调，包括七主题双尺寸、1199/1200 px 断点、后台并行、覆盖分页、清屏、重载和驱动故障模拟。");
} finally {
  await browser.close();
}
