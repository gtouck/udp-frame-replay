/** 先运行 Vite，再执行 node scripts/check-mode-memory.mjs。 */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage();
  await page.goto(process.argv[2] ?? "http://127.0.0.1:1420/dev-preview.html");
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const label = name => page.getByLabel(name, { exact: true });
  const value = async (name, expected) => assert.equal(await label(name).inputValue(), expected, name);
  await click("TCP");
  await label("目标 IP").fill("192.0.2.10");
  await click("服务端");
  await label("监听端口").fill("54321");
  for (const mode of ["单播", "组播"]) {
    await click(mode);
    await click("TCP");
    await value("监听端口", "54321");
  }
  await click("客户端");
  await value("目标 IP", "192.0.2.10");
  await click("组播");
  await page.reload();
  await click("TCP");
  await value("目标 IP", "192.0.2.10");
  await click("服务端");
  await value("监听端口", "54321");
  await click("单播");
  await page.reload();
  await click("TCP");
  await value("监听端口", "54321");

  await label("分隔符").selectOption("custom");
  await label("分隔字符").fill("~");
  await label("分隔符").selectOption("comma");
  await label("丢弃").fill("3");
  await click("按字符跳过");
  await label("跳过").fill("12");
  await click("按字段丢弃");
  await value("丢弃", "3");
  await label("分隔符").selectOption("custom");
  await value("分隔字符", "~");
  await click("按字符跳过");
  await value("跳过", "12");
  await label("间隔单位").selectOption("us");
  const pacing = page.getByRole("button", { name: /节奏控制/ });
  await pacing.click();
  await pacing.click();
  await value("间隔单位", "us");

  await click("接收监测");
  const rx = page.locator(".receiver");
  const choice = name => rx.getByRole("combobox", {name: new RegExp("^" + name)});
  const port = rx.getByRole("spinbutton", { name: "端口", exact: true });
  await port.fill("11111");
  await choice("协议").selectOption("tcp");
  await port.fill("22222");
  await label("帧长（字节）").fill("87");
  await choice("拆帧方式").selectOption("sync");
  await label("同步头（HEX）").fill("CA FE");
  await choice("拆帧方式").selectOption("length");
  await choice("字段宽度").selectOption("4");
  await choice("TCP 角色").selectOption("client");
  await label("服务端端口").fill("33333");
  await choice("协议").selectOption("udp");
  assert.equal(await port.inputValue(), "11111");
  await label("搜索最近数据包").fill("CA FE");
  await click("回放发送");
  await click("接收监测");
  await value("搜索最近数据包", "CA FE");
  await choice("协议").selectOption("tcp");
  await value("服务端端口", "33333");
  await choice("TCP 角色").selectOption("server");
  assert.equal(await port.inputValue(), "22222");
  assert.equal(await choice("字段宽度").inputValue(), "4");
  await choice("拆帧方式").selectOption("sync");
  await value("同步头（HEX）", "CA FE");
  await choice("拆帧方式").selectOption("fixed");
  await value("帧长（字节）", "87");
  console.log("协议、角色、解析、拆帧、折叠和页面切换状态检查通过");
} finally {
  await browser.close();
}
