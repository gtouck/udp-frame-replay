/** 单独运行 node scripts/check-debug-transcript.mjs，使用生产 React 和真实浏览器布局。 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { build } from "vite";

const entry = resolve("transcript-benchmark-entry.js");
const harness = `
import React from "react";
import { createRoot } from "react-dom/client";
import DebugTranscript from "./src/components/DebugTranscript";
import "./src/styles.css";
import "./src/components/debug-view.css";
import.meta.glob("./src/themes/*.css",{eager:true});
const root = createRoot(document.querySelector("#root"));
let lines = [], next = 0, generation = 0;
let props = { onLoad() {}, onClear() {lines = []; render();} };
function render() {root.render(React.createElement(DebugTranscript, {...props, lines, generation, gap: 0}));}
function packet(bytes) {
  const id = ++next;
  return { id, at: 1700000000000 + id, peer: "localhost", note: "packet-" + id,
    kind: id % 2 ? "RX" : "TX", hex: id.toString(16).padStart(8, "0") + "41".repeat(bytes - 4) };
}
window.reset = (count, bytes) => {generation++; next = 0; lines = Array.from({length:count}, () => packet(bytes)); render();};
window.append = (count, bytes) => {lines = [...lines.slice(count), ...Array.from({length:count}, () => packet(bytes))]; render();};
window.configure = options => {props = {...props, ...options}; render();};
window.reset(1,16);`;
const result = await build({configFile:false, logLevel:"silent", esbuild:{jsx:"automatic"},
  plugins:[{name:"transcript-harness",resolveId(id){if(id === entry) return entry;},
    load(id){
      if(id === entry) return harness;
      if(process.env.TRANSCRIPT_SOURCE && id.endsWith("/DebugTranscript.tsx")) return readFileSync(process.env.TRANSCRIPT_SOURCE,"utf8");
    }}],
  build:{write:false, rollupOptions:{input:entry,output:{entryFileNames:"test.js",assetFileNames:"[name][extname]"}}}});
const files = new Map(result.output.map(item => ["/"+item.fileName,item.type === "chunk" ? item.code : item.source]));
const server = createServer((req,res) => {
  const path = req.url.split("?")[0];
  if(path === "/") res.setHeader("Content-Type","text/html;charset=utf-8");
  if(path === "/") return res.end('<meta charset="utf-8"><link rel="stylesheet" href="'+[...files.keys()].find(x=>x.endsWith(".css"))+'"><style>.debug-transcript{width:800px;height:510px}</style><div id="root"></div><script type="module" src="/test.js"></script>');
  res.setHeader("Content-Type",path.endsWith(".js")?"text/javascript":path.endsWith(".css")?"text/css":"font/woff2");
  res.end(files.get(path));
});
await new Promise(done=>server.listen(0,"127.0.0.1",done));
let browser;
try {
  browser = await chromium.launch({channel:process.env.TRANSCRIPT_BROWSER || "msedge"});
  const page = await browser.newPage({viewport:{width:1024,height:720},permissions:["clipboard-read","clipboard-write"]});
  const pageErrors = [];
  page.on("pageerror",error=>pageErrors.push(error.message));
  page.on("console",msg=>{if(msg.type()==="error") console.error(msg.text());});
  await page.goto("http://127.0.0.1:"+server.address().port);
  await page.waitForSelector(".debug-line");
  await page.evaluate(()=>document.fonts.ready);
  console.log("浏览器",browser.version());
  for (const [count,bytes] of [[2048,1024],[1497,1400]]) {
    const metrics = await page.evaluate(async ([count,bytes]) => {
      const frames = () => new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      const now = performance.now();
      window.reset(count,bytes);
      await frames();
      while (!document.querySelector(".transcript-rows > :last-child .transcript-annotation")?.textContent.endsWith("packet-"+count)) {
        if (performance.now()-now > 5000) throw Error("首次跟随超时");
        await frames();
      }
      const mount = performance.now()-now;
      const view = document.querySelector(".transcript-list .overlay-scroll-viewport");
      const scroll = [], update = [];
      let peakRows = 0;
      for (let i=0;i<10;i++) {
        await new Promise(done=>setTimeout(done,180));
        let t = performance.now();
        view.scrollTop = view.scrollHeight*(i%2?1:0.35);
        await frames();
        scroll.push(performance.now()-t);
        if (i%2===0 && view.scrollTop>0.85*view.scrollHeight) throw Error("未能滚动至历史");
        const box = view.getBoundingClientRect();
        if (!document.elementFromPoint(box.x+40,box.y+box.height/2)?.closest(".debug-line")) throw Error("视口中央无记录");
        peakRows = Math.max(peakRows,view.querySelectorAll(".debug-line").length);
        t = performance.now();
        window.append(16,bytes);
        await frames();
        update.push(performance.now()-t);
      }
      return {count,bytes,mount,peakRows,elements:view.querySelectorAll("*").length,scroll,update};
    },[count,bytes]);
    const median = a => a.toSorted((x,y)=>x-y)[Math.floor(a.length/2)].toFixed(1);
    console.log({...metrics,mount:metrics.mount.toFixed(1),scroll:median(metrics.scroll),update:median(metrics.update)});
  }
  if (!process.argv.includes("--measure-only")) {
    const viewport = page.getByRole("region",{name:"通信记录列表"});
    const jump = position => viewport.evaluate((el,position)=>{el.scrollTop=position==="end"?el.scrollHeight:0;},position);
    const tail = id => page.waitForFunction(id=>{
      const view = document.querySelector(".overlay-scroll-viewport");
      return view.scrollHeight-view.clientHeight-view.scrollTop < 3 &&
        [...view.querySelectorAll(".transcript-annotation")].at(-1)?.textContent.endsWith("packet-"+id);
    },id,{timeout:5000});
    await page.evaluate(()=>window.reset(2048,32));
    await tail(2048);
    await page.evaluate(()=>window.append(16,32));
    await tail(2064);
    await jump("start");
    const body = viewport.locator(".transcript-content > span:first-child");
    const selectRows = async () => {
      const a = await body.nth(0).boundingBox(), b = await body.nth(2).boundingBox();
      await page.mouse.move(a.x+2,a.y+4);
      await page.mouse.down();
      await page.mouse.move(b.x+50,b.y+4,{steps:12});
      await page.mouse.up();
      const text = await page.evaluate(()=>getSelection().toString());
      assert.match(text,/packet-/);
      return text;
    };
    await page.waitForFunction(()=>document.querySelector(".transcript-annotation")?.textContent.includes("packet-17"));
    const start = await body.first().boundingBox();
    const box = await viewport.boundingBox();
    await page.mouse.move(start.x+2,start.y+4);
    await page.mouse.down();
    await page.mouse.move(start.x+20,start.y+4);
    await page.mouse.wheel(0,1600);
    await page.waitForFunction(()=>document.querySelector(".overlay-scroll-viewport").scrollTop>900);
    await page.mouse.move(box.x+50,box.y+box.height-30,{steps:10});
    await page.mouse.up();
    const ids = await page.evaluate(()=>Array.from(getSelection().toString().matchAll(/packet-(\d+)/g),m=>+m[1]));
    assert.ok(ids.length>12);
    assert.deepEqual(ids,Array.from({length:ids.length},(_,i)=>17+i));
    await page.evaluate(()=>getSelection().removeAllRanges());
    await jump("start");
    await page.waitForFunction(()=>{
      const view = document.querySelector(".overlay-scroll-viewport");
      const rows = view.querySelectorAll(".transcript-content");
      return view.scrollTop===0 && rows[0]?.textContent.includes("packet-17") &&
        rows[2]?.getBoundingClientRect().bottom<=view.getBoundingClientRect().bottom;
    });
    const selected = await selectRows();
    await page.evaluate(()=>window.append(128,32));
    await jump("end");
    await tail(2192);
    assert.equal(await page.evaluate(()=>getSelection().toString()),selected);
    assert.ok(await body.count()<40);
    await page.evaluate(()=>getSelection().removeAllRanges());
    await page.getByRole("button",{name:"暂停显示"}).click();
    await jump("start");
    await page.waitForFunction(()=>document.querySelector(".transcript-annotation")?.textContent.includes("packet-145"));
    const frozen = await selectRows();
    await page.evaluate(()=>window.append(128,32));
    await page.getByText("已暂停 · 新增 128 条").waitFor();
    assert.equal(await page.evaluate(()=>getSelection().toString()),frozen);
    await page.getByRole("button",{name:"恢复显示"}).click();
    await tail(2320);
    const search = page.getByRole("searchbox");
    await search.fill("00000910");
    await page.waitForFunction(()=>document.querySelectorAll(".debug-line").length===1);
    const copy = async title => {
      await page.getByTitle(title).click();
      return page.evaluate(()=>navigator.clipboard.readText());
    };
    assert.equal(await copy("复制完整 HEX"),"00 00 09 10"+" 41".repeat(28));
    await page.evaluate(()=>window.configure({display:"text",wrap:false}));
    assert.equal(await copy("复制完整文本"),"\x00\x00\x09\x10"+"A".repeat(28));
    await page.getByLabel("按方向筛选").selectOption("RX");
    await page.getByText("没有符合筛选条件的记录。").waitFor();
    await page.evaluate(()=>{window.configure({wrap:true,display:"hex"});window.reset(1497,1400);});
    await tail(1497);
    await search.fill("00000001");
    const longHex = "00 00 00 01"+" 41".repeat(1396);
    assert.equal(await copy("复制完整 HEX"),longHex);
    for(const theme of ["dark","light","win98","scope","ledger","proof","glass"]) {
      await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
      assert.equal(await body.first().textContent(),longHex);
      assert.equal(await body.first().evaluate(el=>getComputedStyle(el).userSelect),"text");
    }
    const wrappedHeight = (await body.first().boundingBox()).height;
    await page.evaluate(()=>window.configure({wrap:false}));
    await page.waitForFunction(()=>document.querySelector(".transcript-rows").dataset.wrap==="false");
    assert.ok((await body.first().boundingBox()).height < wrappedHeight / 2);
    assert.ok(await viewport.evaluate(el=>el.scrollWidth>el.clientWidth));
    await page.evaluate(()=>window.configure({display:"text"}));
    assert.equal(await copy("复制完整文本"),"\x00\x00\x00\x01"+"A".repeat(1396));
    await page.evaluate(()=>window.reset(128,64));
    await tail(128);
    await page.evaluate(()=>{
      document.querySelector("#root").hidden=true;
      window.configure({visible:false});
    });
    await page.waitForSelector(".transcript-list",{state:"hidden"});
    await page.evaluate(()=>window.append(16,64));
    await page.evaluate(()=>{
      document.querySelector("#root").hidden=false;
      window.configure({visible:true});
    });
    await tail(144);
    console.log("通过跟随、滚动覆盖、实时及暂停跨行拖选、七套主题、换行、筛选、搜索和整包复制检查。");
  }
  assert.deepEqual(pageErrors, []);
} finally {
  await browser?.close();
  server.close();
}
