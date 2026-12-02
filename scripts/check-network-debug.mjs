/** 在独立桌面实例中用真实回环连接验证 UDP、TCP 客户端和多客户端服务端。 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtemp, copyFile, rm, readFile } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { createServer, createConnection } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright";

const dir = await mkdtemp(join(tmpdir(), "replay-debug-test-"));
const exe = join(dir,"debug-test.exe");
await copyFile(resolve(process.argv[2]),exe);
const portProbe = createServer();
await new Promise(resolve => portProbe.listen(0,"127.0.0.1",resolve));
const cdp = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const app = spawn(exe,[],{cwd:dir,windowsHide:true,env:{...process.env,
  WEBVIEW2_USER_DATA_FOLDER:join(dir,"webview"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-address=127.0.0.1 --remote-debugging-port="+cdp}});

// Playwright 只能操作 WebView。用系统自动化接口填写本测试进程自己的文件选择框。
async function chooseNativePath(title, path) {
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public static class FileDialog {
        public delegate bool EnumWindow(IntPtr win, IntPtr data);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr win, EnumWindow callback, IntPtr data);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr win, System.Text.StringBuilder name, int max);
        [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr win);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        public static IntPtr FindControl(IntPtr dialog, int id, string cls) {
          IntPtr found = IntPtr.Zero;
          EnumChildWindows(dialog, delegate(IntPtr win, IntPtr unused) {
            if (GetDlgCtrlID(win) != id) return true;
            var name = new System.Text.StringBuilder(100);
            GetClassName(win,name,100);
            if (name.ToString() != cls) return true;
            found = win;
            return false;
          }, IntPtr.Zero);
          return found;
        }
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wp, string lp, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wp, IntPtr lp);
      }
"@
    $zero = [IntPtr]::Zero
    $clicked = $false
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
      $dialog = $zero
      $found = $false
      do {
        $dialog = [FileDialog]::FindWindowEx($zero,$dialog,'#32770',$env:DEBUG_TEST_DIALOG)
        if ($dialog -eq $zero) { break }
        [uint32]$ownerPid = 0
        [void][FileDialog]::GetWindowThreadProcessId($dialog,[ref]$ownerPid)
        if ($ownerPid -ne [uint32]$env:DEBUG_TEST_PID) { continue }
        $found = $true
        # 保存与打开对话框的文件名控件 ID 分别为 1001 和 1148。
        $edit = [FileDialog]::FindControl($dialog,1001,'Edit')
        if ($edit -eq $zero) { $edit = [FileDialog]::FindControl($dialog,1148,'Edit') }
        $ok = [FileDialog]::FindControl($dialog,1,'Button')
        if ($edit -ne $zero -and $ok -ne $zero) {
          $result = $zero
          $sent = [FileDialog]::SendMessageTimeout($edit,12,$zero,$env:DEBUG_TEST_PATH,2,2000,[ref]$result)
          if ($sent -ne $zero -and [FileDialog]::PostMessage($ok,245,$zero,$zero)) {
            $clicked = $true
            Start-Sleep -Milliseconds 400
            break
          }
        }
      } while ($dialog -ne $zero)
      if ($clicked -and !$found) { return }
      Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "File dialog not ready: $env:DEBUG_TEST_DIALOG"
  `;
  await promisify(execFile)("powershell.exe",["-NoProfile","-NonInteractive","-EncodedCommand",
    Buffer.from(script,"utf16le").toString("base64")],{windowsHide:true,timeout:18000,
    env:{...process.env,DEBUG_TEST_PID:String(app.pid),DEBUG_TEST_DIALOG:title,DEBUG_TEST_PATH:path}})
    .catch(error=>{throw new Error(title+" 文件选择框未完成操作，PowerShell 退出码 "+error.code);});
}
const udp = createSocket("udp4");
let browser;
try {
  const url="http://127.0.0.1:"+cdp;
  for (let i=0;i<120;i++){try{if ((await fetch(url+"/json/version")).ok)break;}catch{} await wait(250);}
  browser=await chromium.connectOverCDP(url);
  const context=browser.contexts()[0];
  const page=context.pages()[0] ?? await context.waitForEvent("page");
  page.setDefaultTimeout(12000);
  const button=(name,root=page)=>root.getByRole("button",{name,exact:true});
  const ipc=(cmd,args)=>page.evaluate(([cmd,args])=>window.__TAURI_INTERNALS__.invoke(cmd,args),[cmd,args]);
  const panel=page.locator(".debug-view");
  const click=name=>button(name,panel).click();
  const label=name=>panel.getByLabel(name,{exact:true});
  const snapshot=()=>ipc("debug_view",{generation:0,after:0});
  async function until(test) {
    for(let i=0;i<100;i++){if(await test())return;await wait(75);}
    throw Error("调试会话未达到预期状态");
  }
  await button("网络调试").click();
  await page.evaluate(()=>{document.documentElement.dataset.theme="glass";});
  for(const area of [".debug-config",".debug-log",".debug-composer"]){
    assert.match(await panel.locator(area).evaluate(el=>getComputedStyle(el).backdropFilter),/blur/);
  }
  await new Promise(resolve=>udp.bind(0,"127.0.0.1",resolve));
  const received=[];
  udp.on("message",(data,remote)=>{received.push(data);udp.send(data,remote.port,remote.address);});
  await label("本地 IP").selectOption("127.0.0.1");
  await label("远端端口").fill(String(udp.address().port));
  await click("打开会话");
  await label("待发送内容").fill("你好");
  await label("追加行尾").selectOption("\r\n");
  const preview = panel.getByRole("region",{name:"发送预览"});
  await preview.getByText("8 字节",{exact:true}).waitFor();
  await preview.getByText("E4 BD A0 E5 A5 BD",{exact:true}).waitFor();
  await preview.getByText("0D 0A",{exact:true}).waitFor();
  await click("发送一次");
  await until(async()=> (await snapshot()).rx>=8);
  assert.equal(received[0].toString(),"你好\r\n");
  await click("清空输入");await label("发送历史").selectOption("0");
  assert.equal(await label("待发送内容").inputValue(),"你好");
  await label("自动换行").uncheck();await label("显示时间、方向和对端").uncheck();
  assert.equal(await panel.locator(".debug-line time").first().isVisible(),false);
  await label("显示时间、方向和对端").check();
  await click("HEX 字节");
  assert.equal(await label("待发送内容").inputValue(),"E4 BD A0 E5 A5 BD 0D 0A");
  await label("待发送内容").fill("00 7F FF");
  await click("记住指令");await click("定时发送");
  await until(()=>received.length>=3);
  await click("停止定时");
  await until(async()=>!(await snapshot()).repeat);
  const sent=(await snapshot()).tx;
  await wait(1100);assert.equal((await snapshot()).tx,sent);
  assert.deepEqual([...received.at(-1)],[0,127,255]);
  const message = "回环复制".repeat(32) + "\r\n";
  const hex = Buffer.from(message).toString("hex").match(/../g).join(" ").toUpperCase();
  await label("待发送内容").fill(hex);
  await click("发送一次");
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, "writeText", {
    configurable: true, value: async text => { window.copiedRecord = text; },
  }));
  for (const [mode, expected] of [["HEX 显示", hex], ["文本显示", message]]) {
    await click(mode);
    for (const direction of ["TX", "RX"]) {
      const row = panel.locator(".debug-line").filter({has: page.locator('b[data-kind="'+direction+'"]')})
        .filter({hasText:expected.trimEnd()}).last();
      const body = row.locator(".transcript-content");
      await body.click();
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.equal(await body.evaluate(el=>getComputedStyle(el).userSelect), "text");
      await page.evaluate(() => { window.copiedRecord = null; });
      await button("复制",row).click();
      await until(async()=>await page.evaluate(()=>window.copiedRecord)===expected);
    }
  }
  await click("HEX 显示");
  const capture=join(dir,"received.log");
  await ipc("debug_capture",{path:capture});
  await click("清空输入");await click("UTF-8 文本");await label("追加行尾").selectOption("");
  await label("解析转义字符").check();
  await label("追加校验").selectOption("crc16Modbus");
  await label("待发送内容").fill(String.raw`12345678\x39`);
  await preview.getByText("11 字节",{exact:true}).waitFor();
  await preview.getByText("37 4B",{exact:true}).waitFor();
  await click("发送一次");
  await until(()=>received.at(-1).equals(Buffer.from("313233343536373839374B","hex")));
  await until(async()=>(await readFile(capture,"utf8")).includes("313233343536373839374B"));
  await ipc("debug_capture",{path:null});
  await label("追加校验").selectOption("");
  await label("待发送内容").fill("ONE\nTWO");
  await label("周期（ms）").fill("60");await click("逐行批量发送");
  await until(()=>received.at(-1).toString()==="TWO");
  assert.equal(received.at(-2).toString(),"ONE");
  await panel.getByText("文件发送",{exact:true}).click();
  const viewport=panel.getByRole("region",{name:"调试设置"});
  assert.equal(await viewport.evaluate(el=>getComputedStyle(el).scrollbarWidth),"none");
  await button("选择发送文件",panel).scrollIntoViewIfNeeded();
  assert.equal(await panel.locator('input[type="file"]').isVisible(),false);
  const fileBytes=Buffer.from([0,255,32,10,0]);
  const chooser=page.waitForEvent("filechooser");
  await click("选择发送文件");
  await (await chooser).setFiles({name:"binary.bin",mimeType:"application/octet-stream",buffer:fileBytes});
  await panel.getByText("binary.bin",{exact:true}).waitFor();
  await label("分块字节").fill("2");const beforeFile=received.length;
  await click("发送原始文件");await until(()=>received.length>=beforeFile+3);
  assert.deepEqual(Buffer.concat(received.slice(beforeFile)),fileBytes);
  await panel.getByText("自动应答",{exact:true}).click();
  await label("触发 HEX").fill("50 49 4E 47");await label("应答 HEX").fill("50 4F 4E 47");await click("启用应答");
  const udpLocal=Number((await snapshot()).local.split(":").at(-1));
  udp.send(Buffer.from("PING"),udpLocal,"127.0.0.1");
  await until(()=>received.at(-1).toString()==="PONG");
  await click("关闭应答");
  await click("清空输入");await click("HEX 字节");await label("待发送内容").fill("00 7F FF");
  await click("关闭会话");
  const echo=createServer(s=>s.pipe(s));
  const echoSockets=new Set();
  echo.on("connection",socket=>{echoSockets.add(socket);socket.on("close",()=>echoSockets.delete(socket));});
  await new Promise(resolve=>echo.listen(0,"127.0.0.1",resolve));
  try{
    await click("TCP 客户端");await label("远端端口").fill(String(echo.address().port));
    await click("连接服务端");await click("发送一次");
    await until(async()=> (await snapshot()).rx===3);
    await click("关闭会话");
  }finally{for(const socket of echoSockets)socket.destroy();await new Promise(resolve=>echo.close(resolve));}
  await click("TCP 服务端");
  await label("本地 IP").selectOption("127.0.0.1");await label("本地端口").fill("0");
  await label("按业务帧查看").check();
  await panel.getByRole("combobox",{name:/^拆帧方式/}).selectOption("fixed");
  await label("帧长（字节）").fill("4");
  await click("打开会话");
  const port=Number((await snapshot()).local.split(":").at(-1));
  const clients=[];
  try {
    const archive=join(dir,"session.ndjson");
    await click("记录完整会话");await chooseNativePath("新建会话档案",archive);
    await button("停止记录会话",panel).waitFor();
    await panel.locator(".debug-composer header").getByRole("combobox",{name:"客户端",exact:true}).waitFor();
    for(let i=0;i<2;i++){
      const s=createConnection(port,"127.0.0.1");clients.push(s);
      await new Promise((resolve,reject)=>{s.once("connect",resolve);s.once("error",reject);});
      await until(async()=>await label("客户端").locator("option").count()===i+2);
      assert.equal(await label("客户端").inputValue(),"");
      assert.ok(await button("发送一次",panel).isDisabled());
      await preview.getByText("发送目标 未选择",{exact:true}).waitFor();
    }
    const [a,b]=clients;let fromA=0;const out=[];a.on("data",d=>{fromA+=d.length});b.on("data",d=>out.push(...d));
    const address="127.0.0.1:"+b.localPort;
    const connectionId=await label("客户端").getByRole("option",{name:new RegExp("^127\\.0\\.0\\.1:"+b.localPort+" · #")}).getAttribute("value");
    await label("客户端").selectOption(connectionId);
    await preview.getByText("发送目标 "+address,{exact:true}).waitFor();
    await click("发送一次");await until(()=>out.length===3);
    assert.equal(fromA,0);assert.deepEqual(out,[0,127,255]);b.write(Buffer.from([99]));
    await button("网络诊断").click();await button("网络调试").click();
    await until(async()=> (await snapshot()).rx===1);
    await click("启用应答");
    b.write("PI");await until(async()=> (await snapshot()).rx===3);
    b.write("NGPING");await until(()=>out.length===11);
    assert.equal(Buffer.from(out.slice(3)).toString(),"PONGPONG");assert.equal(fromA,0);
    // 另一条连接单独拆出 ABCD、EFGH 两帧，断开时留下单字节残帧。
    a.write("AB");await until(async()=> (await snapshot()).rx===11);
    a.write("CDEFGHI");await until(async()=> (await snapshot()).rx===18);
    const addressA="127.0.0.1:"+a.localPort;
    a.end();
    const filter=label("按连接筛选");
    await filter.selectOption(await filter.getByRole("option",{name:new RegExp("^127\\.0\\.0\\.1:"+addressA.split(":").at(-1)+" ·")}).getAttribute("value"));
    await label("按方向筛选").selectOption("RX");await label("搜索通信记录").fill("41 42 43 44");
    const rows=panel.getByRole("region",{name:"通信记录列表"}).locator(".debug-line");
    await rows.getByText("完整帧",{exact:true}).waitFor();assert.equal(await rows.count(),1);
    await label("搜索格式").selectOption("text");await label("搜索通信记录").fill("EFGH");
    await rows.getByText("完整帧",{exact:true}).waitFor();
    await label("搜索通信记录").fill("I");await rows.getByText(/残帧/).waitFor();
    assert.equal(await label("客户端").inputValue(),connectionId);
    await click("停止记录会话");await button("记录完整会话",panel).waitFor();
    await click("关闭会话");
    await click("打开会话档案");await chooseNativePath("打开会话档案",archive);
    const viewer=page.getByRole("dialog",{name:"会话档案",exact:true});
    await viewer.getByText("会话归档已启用",{exact:true}).waitFor().catch(async error => {
      const status=await panel.locator('[role="alert"]').allTextContents();
      const contents=await page.getByRole("dialog").allTextContents();
      throw new Error("读取档案失败 "+JSON.stringify({status,contents}),{cause:error});
    });
    await viewer.getByText("会话归档已停止",{exact:true}).waitFor();
    await viewer.getByLabel("对端",{exact:true}).fill(address);
    await viewer.getByLabel("连接",{exact:true}).fill(connectionId);
    await viewer.getByRole("combobox",{name:/^方向/}).selectOption("TX");
    const archived=viewer.getByRole("region",{name:"档案记录"}).getByRole("button");
    await archived.filter({hasText:"3 B"}).click();
    const detail=page.getByRole("dialog",{name:"档案记录详情"});
    const byteGrid=detail.getByRole("region",{name:"完整字节视图"});
    await byteGrid.getByText("FF",{exact:true}).waitFor();
    assert.equal((await byteGrid.locator(".dump-hex").textContent()).trim(),"00 7F FF");
    await button("关闭",detail).click();
    await viewer.getByRole("combobox",{name:/^方向/}).selectOption("RX");
    await archived.filter({hasText:"2 B"}).waitFor();
    assert.equal(await viewer.locator(".archive-warning").count(),0);
    await button("关闭",viewer).click();
  }finally{clients.forEach(s=>s.destroy());}
  for (const scenario of [
    {mode:"sync",prefix:"AA",rest:"5501AA5502",frames:["AA5501","AA5502"]},
    {mode:"length",prefix:"02",rest:"41420143",frames:["024142","0143"]},
  ]) {
    await panel.getByRole("combobox",{name:/^拆帧方式/}).selectOption(scenario.mode);
    if (scenario.mode==="sync") await label("同步头（HEX）").fill("AA 55");
    else await panel.getByRole("combobox",{name:/^字段宽度/}).selectOption("1");
    await click("打开会话");
    await button("关闭会话",panel).waitFor();
    const listener=(await snapshot()).local;
    const client=createConnection(Number(listener.split(":").at(-1)),"127.0.0.1");
    try {
      await new Promise((resolve,reject)=>{client.once("connect",resolve);client.once("error",reject);});
      client.write(Buffer.from(scenario.prefix,"hex"));
      await until(async()=> (await snapshot()).rx===1);
      client.end(Buffer.from(scenario.rest,"hex"));
      await until(async()=> (await snapshot()).lines.filter(line=>line.kind==="FRAME").length===2);
      const records=(await snapshot()).lines;
      assert.deepEqual(records.filter(line=>line.kind==="FRAME").map(line=>line.hex),scenario.frames);
      assert.equal(records.some(line=>line.kind==="PARTIAL"||line.kind==="FRAME_ERROR"),false);
      await click("关闭会话");
    } finally {client.destroy();}
  }
  console.log("通过：UDP 文本和行尾、HEX 定时收发、CRC 预览、接收保存、文件和批量发送、自动应答、TCP 双向收发、手动选目标、按连接拆帧与筛选、切页保持连接、会话档案起停和重开读取。");
} finally {
  udp.close();
  await browser?.close();
  app.kill();
  if (dirname(resolve(dir)) === resolve(tmpdir()) && basename(dir).startsWith("replay-debug-test-")) {
    await rm(dir,{recursive:true,force:true,maxRetries:12,retryDelay:200});
  }
}
