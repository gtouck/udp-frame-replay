/** 先启动 Vite，再执行 node scripts/check-themes.mjs [预览地址]。 */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const preview = process.argv[2] ?? "http://127.0.0.1:1420/dev-preview.html";
const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
  await page.goto(preview);
  const picker = page.getByRole("button", { name: /^界面主题/ });
  const menu = page.getByRole("menu", { name: "界面主题" });
  const labels = { light: "亮色", dark: "暗色", scope: "台式示波器", win98: "Windows 98", ledger: "工程记录纸", proof: "套色校样", glass: "液态玻璃" };
  const panelColors = new Set();
  async function selectTheme(id) {
    await picker.click();
    panelColors.add(await menu.evaluate((el) => getComputedStyle(el).backgroundColor));
    await menu.getByRole("menuitemradio", { name: labels[id], exact: true }).click();
    await menu.waitFor({ state: "hidden" });
  }
  await picker.focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await menu.getByRole("menuitemradio").count(), Object.keys(labels).length);
  assert.equal(await page.locator(":focus").textContent(), "亮色✓");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  assert.equal(await picker.getAttribute("aria-label"), "界面主题，当前为液态玻璃");
  await picker.click();
  await page.keyboard.press("Escape");
  assert.ok(await picker.evaluate((el) => el === document.activeElement));
  await picker.click();
  await page.locator(".bar-title").click();
  await menu.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "打开文件", exact: true }).click();
  await page.getByRole("button", { name: "开始发送", exact: true }).click();
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  const colors = new Set();
  for (const id of Object.keys(labels)) {
    await selectTheme(id);
    await page.getByRole("button", { name: "继续", exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), id);
    colors.add(await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor));
    const controls = page.locator(".window-controls");
    const box = await controls.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 1000);
  }
  assert.equal(colors.size, Object.keys(labels).length);
  assert.equal(panelColors.size, Object.keys(labels).length);
  for (const id of Object.keys(labels).reverse()) {
    await selectTheme(id);
    await page.reload();
    assert.equal(await picker.getAttribute("aria-label"), "界面主题，当前为" + labels[id]);
    assert.equal(await page.locator("html").getAttribute("data-theme"), id);
  }
  await page.goto(preview + "?skin=win98");
  assert.equal(await picker.getAttribute("aria-label"), "界面主题，当前为Windows 98");
  await page.goto(preview);
  assert.equal(await picker.getAttribute("aria-label"), "界面主题，当前为亮色");
  await selectTheme("glass");
  await picker.click();
  const tints = menu.getByRole("group", { name: "玻璃色调" });
  const materials = new Set();
  for (const name of ["清透", "暖砂", "鼠尾草"]) {
    const option = tints.getByRole("menuitemradio", { name, exact: true });
    await option.click();
    assert.equal(await option.getAttribute("aria-checked"), "true");
    materials.add(await menu.evaluate((el) => getComputedStyle(el).backgroundColor));
  }
  assert.equal(materials.size, 3);
  await page.reload();
  await picker.click();
  assert.equal(await tints.getByRole("menuitemradio", { name: "鼠尾草" }).getAttribute("aria-checked"), "true");
  console.log("通过：主题切换、布局、暂停状态保留、刷新恢复及旧预览链接。");
} finally {
  await browser.close();
}
