import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({channel: "msedge"});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(process.argv[2] ?? "http://127.0.0.1:1420/dev-preview.html");
  const click = name => page.getByRole("button", {name, exact: true}).click();
  for (const [title, start, stop, unit] of [
    ["发送速率曲线", "开始发送", "停止", "帧/秒"],
    ["接收速率曲线", "开始监听", "停止监听", "包/秒"],
  ]) {
    if (start === "开始监听") await click("接收监测");
    await click(title);
    const dialog = page.getByRole("dialog", {name:title});
    await dialog.getByText("尚无记录", {exact:false}).waitFor();
    const empty = await dialog.boundingBox();
    assert.ok(empty.height < 160, "无记录时弹窗应随提示文字收起");
    await dialog.getByRole("button", {name:"关闭", exact:true}).click();
    if (start === "开始发送") await click("打开文件");
    await click(start);
    await click(title);
    await dialog.getByRole("slider").waitFor();
    const chart = await dialog.boundingBox();
    assert.ok(chart.height < 320, "完整曲线应保持紧凑");
    console.log(title, "无记录高度", empty.height, "绘图高度", chart.height);
    await click(unit);
    await dialog.getByRole("slider").press("Home");
    await dialog.getByRole("button", {name:"关闭", exact:true}).click();
    await click(stop);
    await click(title);
    await dialog.getByText("已结束", {exact:false}).waitFor();
    const frozen = await dialog.locator("output").innerText();
    await dialog.getByRole("button", {name:"关闭", exact:true}).click();
    await click(title);
    await dialog.locator("output").waitFor();
    assert.equal(await dialog.locator("output").innerText(), frozen);
    await dialog.getByRole("button", {name:"关闭", exact:true}).click();
  }
  console.log("发送和接收曲线均可实时查看、切换单位及停止后回看");
} finally {
  await browser.close();
}
