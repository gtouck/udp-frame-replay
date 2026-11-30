/** 先运行 Vite，再执行 node scripts/check-status-readouts.mjs [预览地址]。 */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage();
  await page.goto(process.argv[2] ?? "http://127.0.0.1:1420/dev-preview.html");
  await page.getByRole("button", { name: "打开文件", exact: true }).click();
  await page.getByRole("button", { name: "开始发送", exact: true }).click();
  await page.locator(".tape").waitFor();
  await page.evaluate(() => {
    const api = window.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (cmd, args) => {
      const result = await invoke(cmd, args);
      return cmd === "engine_status" ? { ...result, ...window.statusSample } : result;
    };
  });
  for (const width of [1000, 1200, 1400]) {
    await page.setViewportSize({ width, height: 640 });
    let initial;
    for (const large of [false, true, false]) {
      await page.evaluate(async (large) => {
        const { useStore } = await import("/src/store.ts");
        window.statusSample = {
          sentFrames: large ? 1000001 : 999, filteredOut: large ? 999999 : 0,
          jitterP50Us: large ? 11000 : 9, jitterP99Us: large ? 2000000 : 522,
          ioErrors: Number(large), skippedLines: 0, droppedBufferFull: 0,
        };
        useStore.getState().setRate(large ? 123456 : 0);
      }, large);
      const summary = page.locator(".status-summary");
      await summary.filter({ hasText: large ? "异常 1 类" : "无异常" }).waitFor();
      const boxes = await page.locator(".status .readout:visible, .jitter-value:visible, .tape, .status-summary").evaluateAll(
        (els) => els.map((el) => {
          const { x, width } = el.getBoundingClientRect();
          return [x, width];
        }),
      );
      if (initial) assert.deepEqual(boxes, initial);
      initial = boxes;
      assert.ok(boxes.at(-1)[0] + boxes.at(-1)[1] <= width);
      await summary.click();
      const panel = page.getByRole("region", { name: "回放统计" });
      await panel.waitFor();
      assert.equal(await panel.getByText("发送错误", { exact: true }).count(), Number(large));
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
    }
  }
  console.log("通过：计数跨位、抖动跨单位及异常切换时底栏位置稳定，统计弹层可开合。");
} finally {
  await browser.close();
}
