import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { createServer } from "vite";

test("切页后按摘要 ID 取详情，等待读取期间仍可复制原始短帧", async (t) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "msedge" });
  t.after(() => browser.close());
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/dev-preview.html`);
  const navigate = (name) => page.getByRole("button", { name, exact: true }).click();
  await navigate("网络诊断");
  await page.evaluate(async () => {
    const ipc = window.__TAURI_INTERNALS__;
    const original = ipc.invoke.bind(ipc);
    const { configOf, useStore } = await import("/src/store.ts");
    await original("start_send", { config: configOf(useStore.getState()) });
    const full = {
      id: 7345, lineNo: 17, at: 0, len: 256, bytes: Array.from({ length: 256 }, (_, i) => i),
      spans: [{ start: 255, len: 1, kind: "computed" }],
    };
    const short = { ...full, id: 7346, lineNo: 18, len: 33, bytes: full.bytes.slice(0, 33), spans: [] };
    window.polls = [];
    ipc.invoke = async (cmd, args) => {
      if (cmd === "recent_frames") {
        window.polls.push(args);
        return [full, short].map(frame => ({ ...frame, bytes: frame.bytes.slice(0, args.previewBytes) }));
      }
      if (cmd === "sent_frame") {
        const frame = [full, short].find(f => f.id === args.id);
        if (!frame) throw new Error("详情 ID 与所选帧不同");
        if (window.delaySelection) await new Promise(resolve => { window.finishRead = resolve; });
        return frame;
      }
      return original(cmd, args);
    };
  });
  await navigate("回放发送");
  const row = page.locator(".dump-row").first();
  await row.waitFor();
  assert.equal(await row.locator(".dump-len").innerText(), "256 B");
  assert.match(await row.locator(".dump-hex").innerText(), /1E 1F/);
  await navigate("网络诊断");
  await navigate("回放发送");
  await page.waitForFunction(() => window.polls.some(p => p.displayedIds.includes(7345)));
  assert.ok(await page.evaluate(() => window.polls.every(p => p.limit === 60 && p.previewBytes === 32)));

  await page.evaluate(() => { window.delaySelection = true; });
  await row.click({ button: "right" });
  await page.waitForFunction(() => !!window.finishRead);
  await page.getByRole("menuitem", { name: "复制选中行" }).click();
  const before = await page.evaluate(() => window.polls.length);
  await navigate("网络诊断");
  await navigate("回放发送");
  // 跨过两个 200 ms 刷新周期，在途详情仍持有原列表。
  await page.waitForTimeout(450);
  assert.equal(await page.evaluate(() => window.polls.length), before);
  await page.evaluate(() => { window.delaySelection = false; window.finishRead(); });
  const expected = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  await page.waitForFunction(async value => await navigator.clipboard.readText() === value, expected);
  await page.waitForFunction(n => window.polls.length > n, before);
  await row.dblclick();
  const detail = page.getByRole("dialog", { name: /发送数据/ });
  await detail.getByText("完整显示 256 字节", { exact: false }).waitFor();
  const viewport = detail.locator(".overlay-scroll-viewport");
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.equal(await detail.locator('.dump-hex [data-mark="computed"]').innerText(), "FF");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.delaySelection = true; window.finishRead = null; });
  await row.dblclick();
  await page.waitForFunction(() => !!window.finishRead);
  await page.evaluate(() => { window.delaySelection = false; });
  await page.locator(".dump-row").nth(1).dblclick();
  await detail.getByText("完整显示 33 字节", { exact: false }).waitFor();
  await page.evaluate(async () => {
    window.finishRead();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.match(await detail.innerText(), /完整显示 33 字节/);
});
