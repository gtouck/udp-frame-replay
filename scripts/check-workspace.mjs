/** 先运行 Vite，再执行 node scripts/check-workspace.mjs [预览地址]。 */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const preview = process.argv[2] ?? "http://127.0.0.1:1420/dev-preview.html";
const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  // 让真实轮询先收到空结果，再按需从预览后端返回错误。
  await page.addInitScript(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      set(api) {
        const invoke = api.invoke.bind(api);
        api.invoke = (cmd, args) => cmd === "error_groups" && !window.showGroups
          ? Promise.resolve([]) : invoke(cmd, args);
        Object.defineProperty(window, "__TAURI_INTERNALS__", { value: api, configurable: true });
      },
    });
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(preview);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const sep = (name) => page.getByRole("separator", { name, exact: true });
  const dimensions = () => page.evaluate(() => [
    ".workspace-config", "#workspace-source", "#workspace-send", ".workspace-log",
  ].map((selector, i) => {
    const rect = document.querySelector(selector).getBoundingClientRect();
    return i === 0 ? rect.width : rect.height;
  }));
  const key = "udp-frame-replay.workspace.v1";
  await button("展开日志").waitFor();
  await page.evaluate((key) => localStorage.setItem(key, "bad json"), key);
  await page.reload();
  await button("展开日志").waitFor();
  const initial = await dimensions();
  assert.equal(initial[0], 330);
  assert.equal(initial[3], 34);

  async function drag(divider, dx, dy) {
    const { x, y, width, height } = await divider.boundingBox();
    const cx = x + width / 2, cy = y + height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + dx, cy + dy, { steps: 8 });
    await page.mouse.up();
  }
  await drag(sep("配置栏宽度"), 90, 0);
  assert.equal((await dimensions())[0], 420);
  await page.getByRole("button", { name: /节奏控制/ }).click();
  await button("折叠配置栏").click();
  await button("展开配置栏").click();
  assert.equal(await page.getByRole("button", { name: /节奏控制/ }).getAttribute("aria-expanded"), "false");
  assert.equal((await dimensions())[0], 420);

  await drag(sep("源帧高度"), 0, -50);
  const upper = await dimensions();
  assert.equal(upper[1], initial[1] - 50);
  assert.equal(upper[2], initial[2] + 50);
  assert.equal(upper[3], initial[3]);
  await drag(sep("发送结果高度"), 0, -96);
  const lower = await dimensions();
  assert.equal(lower[1], upper[1]);
  assert.equal(lower[2], upper[2] - 96);
  assert.equal(lower[3], upper[3] + 96);
  await button("折叠配置栏").click();
  await page.reload();
  await button("展开配置栏").click();
  assert.deepEqual(await dimensions(), lower);

  await sep("配置栏宽度").press("End");
  await page.setViewportSize({ width: 1000, height: 640 });
  await page.waitForFunction(() => document.querySelector(".workspace-screens").clientWidth >= 480);
  const small = await dimensions();
  assert.ok(small[0] <= 512 && small[1] >= 100 && small[2] >= 100);
  assert.equal(await page.locator(".status").evaluate((e) => e.getBoundingClientRect().bottom), 640);
  await sep("源帧高度").press("Home");
  assert.equal((await dimensions())[1], 100);
  await sep("发送结果高度").press("End");
  await button("展开日志").waitFor();
  await sep("发送结果高度").press("ArrowUp");
  await button("折叠日志").click();

  for (const mode of ["groups", "log"]) {
    await page.reload();
    await button("展开日志").waitFor();
    if (mode === "groups") {
      await page.evaluate(() => { window.showGroups = true; });
    } else {
      await page.evaluate(async () => {
        const { useStore } = await import("/src/store.ts");
        useStore.getState().setLogs(() => [{ level: "error", text: "测试", at: Date.now(), seq: 99 }]);
      });
    }
    await button("折叠日志").click();
    await page.waitForTimeout(700);
    await button("展开日志").waitFor();
  }

  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await sep("配置栏宽度").press("ArrowLeft");
  assert.equal(await sep("配置栏宽度").evaluate((e) => getComputedStyle(e).outlineStyle), "solid");
  await button("打开文件").click();
  await page.locator(".seg-data").first().waitFor();
  await page.locator("#workspace-source .overlay-scroll-viewport").evaluate((e) => { e.scrollTop = 22000; });
  await page.waitForFunction(() => Number(document.querySelector(".row-no")?.textContent) > 900);
  assert.ok(await page.locator(".row-no").count() < 100);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ initial, upper, lower, small, pageErrors: errors }));
} finally {
  await browser.close();
}
