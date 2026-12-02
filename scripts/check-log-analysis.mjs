/** 在测试专用的桌面实例中录制一包，连同已知样本验证真实 IPC 和日志分析界面。 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtemp, copyFile, writeFile, readFile, open, unlink, rm } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright";

const dir = await mkdtemp(join(tmpdir(), "replay-analysis-test-"));
const exe = join(dir,"analysis-test.exe");
await copyFile(resolve(process.argv[2]),exe);
const portProbe = createServer();
await new Promise(resolve => portProbe.listen(0,"127.0.0.1",resolve));
const cdp = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const app = spawn(exe,[],{cwd:dir,windowsHide:true,env:{...process.env,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-address=127.0.0.1 --remote-debugging-port="+cdp}});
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
  await button("接收监测").click();
  async function assertAligned(controls) {
    const centers=await Promise.all(controls.map(async c=>{const b=await c.boundingBox();return b.y+b.height/2;}));
    assert.ok(Math.max(...centers)-Math.min(...centers)<=1,"控件中心线应一致："+centers);
  }
  await assertAligned([button("开始监听"),button("分析日志"),page.getByText("实时预览",{exact:true}),page.getByText("保存文件",{exact:true})]);

  const path=join(dir,"sample.log");
  const sec=Math.floor(Date.now()/1000)-4;
  const ip="127.0.0.1:5555";
  const rows=[100,102,101,102,104].map((n,i)=>[(sec+(i?2:0))*1000,i+1,ip,2,n.toString(16).padStart(4,"0")].join("\t"));
  await writeFile(path,rows.join("\n")+"\ninvalid\n");
  const receiverPort=createSocket("udp4");
  await new Promise(resolve=>receiverPort.bind(0,"127.0.0.1",resolve));
  const port=receiverPort.address().port;
  await new Promise(resolve=>receiverPort.close(resolve));
  await ipc("start_receiver",{ip:"127.0.0.1",port,logPath:path,preview:false});
  await new Promise((resolve,reject)=>udp.send(Buffer.from([1,2,3]),port,"127.0.0.1",e=>e?reject(e):resolve()));
  for(let i=0;i<100;i++){if((await ipc("receiver_status",{})).logged)break; await wait(50);}
  await ipc("stop_receiver",{});
  assert.match(await readFile(path,"utf8"),/010203/);
  await button("分析本次日志").click();
  const dialog=page.getByRole("dialog",{name:"接收日志分析"});
  await dialog.getByText("扫描完成",{exact:true}).waitFor();
  await dialog.getByText("跳过 1 条无效记录").waitFor();
  await dialog.locator("summary").click();
  await assertAligned([dialog.locator("details input"),...await dialog.locator("details select").all(),button("应用规则",dialog)]);
  await button("应用规则",dialog).click();
  await dialog.getByText("缺号 1",{exact:true}).waitFor();
  await dialog.getByLabel("来源",{exact:true}).selectOption(ip);
  await dialog.getByText("5 包 · 10 B",{exact:true}).waitFor();
  await dialog.getByText("乱序 1",{exact:true}).waitFor();
  await dialog.getByText("重复 1",{exact:true}).waitFor();
  await button("包速",dialog).click();
  const slider=dialog.getByRole("slider");
  const initial=await slider.getAttribute("aria-valuenow");
  const area=await slider.boundingBox();
  const end=Number(await slider.getAttribute("aria-valuemax"));
  await slider.hover({position:{x:area.width*2.5/(end-sec+1),y:10}});
  const readout=dialog.getByLabel("时刻速率");
  await readout.getByText("4 包/秒",{exact:true}).waitFor();
  assert.equal(await readout.locator("strong").innerText(),"0.000064 Mbps");
  assert.ok((await readout.boundingBox()).y >= area.y+area.height);
  assert.equal(await slider.getAttribute("aria-valuenow"),initial);
  await dialog.locator("summary").hover();
  await readout.getByText("1 包/秒",{exact:true}).waitFor();
  await slider.press("Home");await slider.press("ArrowRight");
  await dialog.getByText("该秒没有符合条件的数据包。").waitFor();
  await button("定位下一异常秒",dialog).click();
  await button("#2",dialog).click();
  const packet=page.getByRole("dialog",{name:"数据包详情"});
  await packet.getByText("数据包 #2 · 2 B").waitFor();
  await button("关闭",packet).click();
  await button("关闭",dialog).click();
  console.log("真实桌面测试通过：日志追加、双来源筛选、空闲秒、缺号、乱序、重复、异常原包及详情。");
  if (process.argv.includes("--large")) {
    const largePath=join(dir,"large.log");
    const file=await open(largePath,"wx");
    const payloadSize=512*1024;
    const record=Buffer.from([sec*1000,1,ip,payloadSize,"AB".repeat(payloadSize)].join("\t")+"\n");
    try {
      for(let i=0;i<2048;i++) await file.writeFile(record);
      await file.writeFile([(sec+700)*1000,2049,ip,2,"CAFE"].join("\t")+"\n");
    } finally { await file.close(); }
    const handle=await ipc("analysis_open",{path:largePath,rule:null});
    try {
      let partial=false, summary;
      for(let i=0;i<600;i++){
        summary=await ipc("analysis_view",{id:handle,source:null});
        if(summary.done)break;
        if(summary.total.packets>0)partial=true;
        await wait(100);
      }
      assert.ok(summary.done && partial);
      assert.equal(summary.total.packets,2049);
      assert.equal(summary.total.bytes,2048*payloadSize+2);
      assert.ok(summary.bins.length<=480);
      assert.deepEqual(await ipc("analysis_second",{id:handle,source:ip,time:sec+699}),[0,0]);
      assert.deepEqual(await ipc("analysis_second",{id:handle,source:ip,time:sec+700}),[2,1]);
      const tail=await ipc("analysis_page",{id:handle,source:ip,time:sec+700,cursor:0});
      assert.ok(tail.rows[0].pos>2**31);
      assert.deepEqual(await ipc("analysis_packet",{id:handle,pos:tail.rows[0].pos}),[202,254]);
      console.log("2 GiB 日志通过：扫描中可读已有统计，整场曲线聚合正确，按偏移读出末包 CA FE。");
    } finally {await ipc("analysis_close",{id:handle});await unlink(largePath);}
  }
} finally {
  udp.close();
  await browser?.close();
  app.kill();
  if (dirname(resolve(dir)) === resolve(tmpdir()) && basename(dir).startsWith("replay-analysis-test-")) {
    await rm(dir,{recursive:true,force:true,maxRetries:12,retryDelay:200});
  }
}
