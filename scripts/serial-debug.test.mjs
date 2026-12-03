import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MAX_DRAFT_UNITS, MAX_PAYLOAD_BYTES, SERIAL_LIMITS, SerialIpcError,
  createSerialApi, createSerialMonitor, createSerialTranscript, flowControlLabel,
  isSerialError, isSerialStatus, isU64, parseInteger, previewSerialPayload, serialActivity,
} from "../src/serialApi.ts";

const shared = JSON.parse(readFileSync(new URL("../testdata/serial-debug-contract.json", import.meta.url), "utf8"));
const initial = shared.initialStatus;
const invalidView = shared.invalidArgument;

const port = (portName = "COM12", identity = {}) => ({
  portName, vid: null, pid: null, serialNumber: null, kind: "unknown",
  manufacturer: null, product: null, ...identity,
});
const config = {
  port: { portName: "COM12", vid: null, pid: null, serialNumber: null },
  baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none",
};
const status = (latestSeq, extra = {}) => ({
  ...initial, latestSeq: String(latestSeq), phase: "open", sessionId: "1", config, ...extra,
});
const line = (seq, direction, hex, extra = {}) => ({
  seq: String(seq), sessionId: "1", portName: "COM12", atMs: 1_800_000_000_000,
  direction, hex, byteLength: hex.length / 2, event: null, note: null,
  origin: direction === "TX" ? "manual" : null, ...extra,
});
const sys = (seq, event, extra = {}) => line(seq, "SYS", "", { event, ...extra });
const page = (after, records, snapshot = initial, extra = {}) => ({
  status: snapshot, firstSeq: records[0]?.seq ?? "0",
  nextAfter: records.at(-1)?.seq ?? after, gap: "0", hasMore: false, records, ...extra,
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fakeClock() {
  let time = 0;
  let id = 0;
  const timers = new Map();
  const clock = {
    setTimeout(run, delay) {
      timers.set(++id, { run, at: time + delay });
      return id;
    },
    clearTimeout(key) { timers.delete(key); },
  };
  async function advance(delta = 0) {
    const until = time + delta;
    for (let turns = 0; turns < 1000; turns++) {
      await new Promise(setImmediate);
      const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > until) {
        time = until;
        return;
      }
      timers.delete(next[0]);
      time = next[1].at;
      next[1].run();
    }
    assert.fail("轮询未回到等待状态");
  }
  return { clock, advance };
}

function monitorFixture(handlers = {}) {
  const calls = [];
  const api = {
    async status() {
      calls.push(["status"]);
      return handlers.status ? handlers.status() : initial;
    },
    async view(after) {
      calls.push(["view", after]);
      return handlers.view ? handlers.view(after) : page(after, []);
    },
    async listPorts() {
      calls.push(["list"]);
      return handlers.list ? handlers.list() : [port()];
    },
  };
  const { clock, advance } = fakeClock();
  const monitor = createSerialMonitor(api, clock);
  return {
    api, monitor, clock, advance,
    callsOf: name => calls.filter(([type]) => type === name),
  };
}

test("共享合同保留 U64 原值、可空字段与请求封装", async () => {
  const calls = [];
  const id = shared.validCursors[2];
  const repeatId = shared.validCursors[3];
  const running = { repeatId, state: "running", intervalMs: 50, byteLength: 3 };
  const api = createSerialApi(async (command, args) => {
    calls.push([command, args]);
    const response = {
      serial_list_ports: [port()],
      serial_status: initial,
      serial_view: page(args.request?.afterSeq, [], status(args.request?.afterSeq ?? "0")),
      serial_open: status("1", { sessionId: id, phase: "opening" }),
      serial_close: status("5", { sessionId: id, phase: "closing" }),
      serial_send: { sessionId: id, written: 3 },
      serial_start_repeat: status("3", { sessionId: id, repeat: running }),
      serial_stop_repeat: status("4", { sessionId: id }),
    };
    return response[command];
  });
  assert.equal(isSerialStatus(initial), true);
  assert.equal(isSerialStatus({ ...initial, lastError: undefined }), false);
  assert.equal(isSerialError(invalidView), true);
  assert.equal(isSerialError({ ...invalidView, written: undefined }), false);
  assert.deepEqual(SERIAL_LIMITS, shared.limits);
  assert.deepEqual(await api.status(), initial);
  assert.deepEqual(await api.listPorts(), [port()]);
  for (const cursor of shared.validCursors) {
    assert.equal(isU64(cursor), true);
    assert.equal((await api.view(cursor)).nextAfter, cursor);
  }
  for (const cursor of [...shared.invalidCursors, "1\n", "１２"]) {
    assert.equal(isU64(cursor), false);
    await assert.rejects(api.view(cursor), error => {
      assert.deepEqual(error, invalidView);
      return true;
    });
  }
  const data = [65, 13, 10];
  await api.open(null, config);
  await api.send({ sessionId: id, data });
  await api.startRepeat({ sessionId: id, data, intervalMs: 50 });
  await api.stopRepeat(id, repeatId);
  await api.close(id);
  await assert.rejects(api.send(shared.invalidSend.request), { code: "invalidArgument", stage: "write" });
  await assert.rejects(api.send({ sessionId: id, data: Array(1) }), { code: "invalidArgument", stage: "write" });
  await assert.rejects(api.close("0"), { code: "invalidArgument", stage: "close" });
  await assert.rejects(api.stopRepeat("1", "0"), { code: "invalidArgument", stage: "repeat" });
  for (const intervalMs of [49, 3_600_001]) {
    await assert.rejects(api.startRepeat({ sessionId: id, data, intervalMs }), { code: "invalidArgument", stage: "repeat" });
  }
  assert.deepEqual(calls, [
    ["serial_status", {}],
    ["serial_list_ports", {}],
    ...shared.validCursors.map(afterSeq => ["serial_view", { request: { afterSeq } }]),
    ["serial_open", { request: { expectedSessionId: null, config } }],
    ["serial_send", { request: { sessionId: id, data } }],
    ["serial_start_repeat", { request: { sessionId: id, data, intervalMs: 50 } }],
    ["serial_stop_repeat", { request: { sessionId: id, repeatId } }],
    ["serial_close", { request: { sessionId: id } }],
  ]);
});

test("领域异常保留详情，桥接失败与畸形响应提示操作结果未知", async () => {
  const error = { ...invalidView, stage: "write", code: "io", written: 2, transferUnknown: true };
  const api = createSerialApi(async () => { throw error; });
  await assert.rejects(api.send({ sessionId: "1", data: [1, 2, 3] }), value => value === error);
  const bridge = createSerialApi(async () => { throw "连接已断开"; });
  await assert.rejects(bridge.status(), SerialIpcError);
  const invalid = createSerialApi(async () => ({ ...initial, latestSeq: 1 }));
  await assert.rejects(invalid.status(), { message: "未取得操作结果" });
  const unknownRecord = createSerialApi(async () =>
    page("0", [sys(1, "constructor")], status(1)));
  await assert.rejects(unknownRecord.view("0"), SerialIpcError);
});

test("IPC 页在进入缓存前核对 128 条和 64 KiB 两条边界", async () => {
  for (const [length, count] of [[0, shared.limits.pageRecords], [MAX_PAYLOAD_BYTES, shared.limits.pageBytes / MAX_PAYLOAD_BYTES]]) {
    const data = "01".repeat(length);
    const records = Array.from({ length: count + 1 }, (_, index) =>
      length ? line(index + 1, "RX", data) : sys(index + 1, "opened"));
    const reply = depth => page("0", records.slice(0, depth), status(depth));
    const valid = createSerialApi(async () => reply(count));
    assert.equal((await valid.view("0")).records.length, count);
    const invalid = createSerialApi(async () => reply(count + 1));
    await assert.rejects(invalid.view("0"), SerialIpcError);
  }
});

test("发送预览复用 UTF-8 和 HEX 表示，行尾与位宽只约束实际发出的字节", () => {
  const text = previewSerialPayload("中A", "text", "\r\n", 8);
  assert.deepEqual(text.data, [0xe4, 0xb8, 0xad, 0x41, 0x0d, 0x0a]);
  assert.equal(text.hex, "E4 B8 AD 41 0D 0A");
  assert.deepEqual(previewSerialPayload("", "text", "\r\n", 8).data, [13, 10]);
  assert.deepEqual(previewSerialPayload("\\r", "text", "", 8).data, [92, 114]);
  const hex = previewSerialPayload("00\t0a\n FF", "hex", "\r\n", 8);
  assert.equal(hex.ending, "");
  assert.deepEqual(hex.data, [0, 10, 255]);
  assert.match(previewSerialPayload("11\r\n  G1", "hex", "", 8).error, /第 2 行第 3 列/);
  assert.match(previewSerialPayload("A", "hex", "", 8).error, /缺少第二位/);
  assert.match(previewSerialPayload("0G", "hex", "", 8).error, /第 1 行第 2 列/);
  for (const bits of [5, 6, 7, 8]) {
    const max = (1 << bits) - 1;
    assert.equal(previewSerialPayload(max.toString(16).padStart(2, "0"), "hex", "", bits).error, null);
    if (bits < 8) assert.match(previewSerialPayload((max + 1).toString(16), "hex", "", bits).error, /最大字节/);
  }
  assert.equal(previewSerialPayload("a".repeat(4096), "text", "", 8).error, null);
  assert.match(previewSerialPayload("a".repeat(4096), "text", "\n", 8).error, /4096/);
  assert.match(previewSerialPayload("🍎".repeat(MAX_DRAFT_UNITS / 2 + 1), "text", "", 8).error, /UTF-16/);
  const wide = previewSerialPayload("A".repeat(34), "text", "", 8);
  assert.equal(wide.omitted, 2);
  assert.equal(wide.hex.split(" ").length, 32);
  assert.equal(parseInteger("4294967295", 1, 4294967295), 4294967295);
  for (const input of ["", "0", "1e3", "4294967296", "7.5", "1\n"]) {
    assert.equal(parseInteger(input, 1, 4294967295), null);
  }
  assert.equal(flowControlLabel("hardware", "windows"), "硬件（CTS 控制发送，RTS 常有效）");
  assert.equal(flowControlLabel("hardware", "linux"), "硬件（RTS/CTS）");
});

test("分页只在接纳游标后推进，状态水位和大序号独立", () => {
  const transcript = createSerialTranscript();
  const start = "9007199254740993";
  transcript.reset(start);
  const after = "9007199254740994";
  const incoming = page(start, [line(after, "RX", "FF")], status("9007199254741000"));
  assert.equal(transcript.merge(start, incoming).after, after);
  assert.equal(transcript.merge(start, incoming).rows.length, 1);
  assert.deepEqual(transcript.snapshot().rows[0].bytes, new Uint8Array([255]));
  assert.equal(Object.hasOwn(transcript.snapshot().rows[0], "hex"), false);
  assert.equal(transcript.snapshot().rows[0].preview.text, "�");
  transcript.reset("18446744073709551615");
  const end = transcript.snapshot().after;
  assert.equal(transcript.merge(end, page(end, [], status(end))).after, end);
});

test("RX 和 TX 独立流式解码，字符归到最后补齐它的记录", () => {
  const transcript = createSerialTranscript();
  transcript.merge("0", page("0", [line(1, "RX", "E4"), line(2, "TX", "F09F")], status(10, { sessionId: "2" })));
  const rows = transcript.merge("2", page("2", [
    line(3, "RX", "B8AD0D0A00"), line(4, "TX", "988041"),
  ], status(10, { sessionId: "2" }))).rows;
  assert.deepEqual(rows.map(row => row.preview.text), ["", "", "中␍␊␀", "😀A"]);
  assert.deepEqual(rows.map(row => row.byteLength), [1, 2, 5, 3]);
});

test("覆盖、关闭和换会话补齐旧残片，主动清屏丢弃旧流", () => {
  const transcript = createSerialTranscript();
  transcript.merge("0", page("0", [line(1, "RX", "E4")], status(1)));
  const gap = page("1", [line(5, "RX", "B8AD")], status(8), { firstSeq: "5", gap: "3" });
  assert.deepEqual(transcript.merge("1", gap).rows.map(row => row.preview.text), ["�", "��"]);
  assert.equal(transcript.merge("1", gap).gap, "3");
  const closed = transcript.merge("5", page("5", [
    line(6, "TX", "41F09F"), sys(7, "closed"), line(8, "RX", "E4"),
    sys(9, "opening", { sessionId: "2" }),
  ], status(9))).rows;
  assert.equal(closed[2].preview.text, "A�");
  assert.equal(closed[4].preview.text, "�");
  transcript.merge("9", page("9", [line(10, "RX", "E4", { sessionId: "2" })], status(10)));
  transcript.reset("10");
  const cleared = transcript.merge("10", page("10", [line(11, "RX", "B8AD", { sessionId: "2" })], status(11)));
  assert.equal(cleared.gap, "0");
  assert.deepEqual(cleared.rows.map(row => row.preview.text), ["��"]);
});

test("文字摘要最多 64 个码点并保留截断标记", () => {
  const transcript = createSerialTranscript();
  const long = line(1, "RX", "F09F9880".repeat(65));
  const snapshot = transcript.merge("0", page("0", [long], status(1)));
  assert.equal(snapshot.rows[0].preview.text, "😀".repeat(64));
  assert.equal(snapshot.rows[0].preview.clipped, true);
  assert.equal(snapshot.rows[0].bytes.length, 65 * 4);
});

test("缓存按原始字节和条数整条淘汰", () => {
  for (const [length, capacity] of [[1, shared.limits.maxRecords], [4096, shared.limits.maxBytes / 4096]]) {
    const transcript = createSerialTranscript();
    const hex = "FF".repeat(length);
    const records = Array.from({ length: capacity + 1 }, (_, index) => line(index + 1, "RX", hex));
    const perPage = Math.min(shared.limits.pageRecords, shared.limits.pageBytes / length);
    for (let offset = 0; offset < records.length; offset += perPage) {
      const after = transcript.snapshot().after;
      transcript.merge(after, page(after, records.slice(offset, offset + perPage), status(records.length)));
    }
    const snapshot = transcript.snapshot();
    assert.equal(snapshot.rows.length, capacity);
    assert.equal(snapshot.rows[0].seq, "2");
    assert.equal(snapshot.byteCount, length * capacity);
    assert.equal(snapshot.rows[0].preview.text.length, Math.min(length, 64));
  }
});

test("积压时一轮最多补四页，分别推进状态水位与记录游标", async () => {
  const h = monitorFixture({
    view: after => {
      const next = Number(after) + 1;
      return page(after, [line(next, "RX", "00")], status(10, { rxCount: "10", rxBytes: "10" }), { hasMore: next < 10 });
    },
  });
  h.monitor.setEnvironment(true, true);
  await h.advance();
  assert.deepEqual(h.callsOf("view"), [["view", "0"], ["view", "1"], ["view", "2"], ["view", "3"]]);
  assert.equal(h.monitor.snapshot().status.latestSeq, "10");
  assert.equal(h.monitor.snapshot().transcript.after, "4");
  assert.equal(h.monitor.snapshot().status.rxCount, "10");
  await h.advance(249);
  assert.equal(h.callsOf("view").length, 4);
  await h.advance(1);
  assert.equal(h.callsOf("view").length, 8);
  await h.advance(250);
  assert.equal(h.monitor.snapshot().transcript.after, "10");
  assert.equal(h.monitor.snapshot().transcript.rows.length, 10);
});

test("暂停及切页丢弃在途页，后台只轮询摘要且文档隐藏后静止", async () => {
  const old = deferred();
  const h = monitorFixture({ view: () => old.promise, status: () => status(3) });
  h.monitor.setEnvironment(true, true);
  await h.advance();
  assert.equal(h.callsOf("view").length, 1);
  h.monitor.setPaused(true);
  await h.advance(900);
  assert.equal(h.callsOf("status").length, 0);
  old.resolve(page("0", [line(1, "RX", "41")], status(1)));
  await h.advance();
  assert.equal(h.monitor.snapshot().transcript.after, "0");
  assert.equal(h.monitor.snapshot().status.latestSeq, "3");
  assert.equal(h.callsOf("status").length, 1);
  h.monitor.setEnvironment(false, true);
  h.monitor.setPaused(false);
  await h.advance(900);
  assert.equal(h.callsOf("view").length, 1);
  assert.equal(h.callsOf("list").length, 1);
  assert.equal(h.callsOf("status").length, 3);
  h.monitor.setEnvironment(false, false);
  await h.advance(10000);
  assert.equal(h.callsOf("status").length, 3);
  h.monitor.setEnvironment(false, true);
  await h.advance();
  assert.equal(h.callsOf("status").length, 4);
});

test("重挂载共用读请求通道，直到旧调用结算才发起新调用", async () => {
  const old = deferred();
  let request = 0;
  const h = monitorFixture({ view: after => ++request === 1 ? old.promise : page(after, [], status(2)) });
  const second = createSerialMonitor(h.api, h.clock);
  h.monitor.setEnvironment(true, true);
  await h.advance();
  h.monitor.setEnvironment(false, false);
  second.setEnvironment(true, true);
  await h.advance(1000);
  assert.equal(h.callsOf("view").length, 1);
  old.resolve(page("0", [line(1, "RX", "41")], status(1)));
  await h.advance();
  assert.equal(h.callsOf("view").length, 2);
  assert.equal(h.monitor.snapshot().status, null);
  assert.equal(second.snapshot().status.latestSeq, "2");
});

test("清屏等待旧页后取边界，晚到页面不能回填", async () => {
  const old = deferred();
  const h = monitorFixture({
    status: () => status(7),
    view: after => after === "0" ? page(after, [line(1, "RX", "E4")], status(1))
      : after === "1" ? old.promise : page(after, [line(8, "RX", "B8AD")], status(8)),
  });
  h.monitor.setEnvironment(true, true);
  await h.advance(250);
  const clear = h.monitor.clear();
  assert.equal(h.monitor.snapshot().clearing, true);
  await h.advance();
  assert.equal(h.callsOf("status").length, 0);
  old.resolve(page("1", [line(2, "RX", "B8AD")], status(2)));
  await clear;
  assert.equal(h.monitor.snapshot().transcript.after, "7");
  assert.equal(h.monitor.snapshot().transcript.rows.length, 0);
  await h.advance();
  assert.deepEqual(h.monitor.snapshot().transcript.rows.map(row => [row.seq, row.preview.text]), [["8", "��"]]);
  assert.equal(h.callsOf("status").length, 1);
});

test("清屏取边界失败时保留原画面和游标", async () => {
  const h = monitorFixture({
    status: () => { throw new SerialIpcError(); },
    view: after => after === "0" ? page(after, [line(1, "RX", "41")], status(1))
      : page(after, [], status(1)),
  });
  h.monitor.setEnvironment(true, true);
  await h.advance();
  const before = h.monitor.snapshot().transcript;
  await h.monitor.clear();
  await h.advance();
  assert.equal(h.monitor.snapshot().transcript, before);
  assert.equal(h.monitor.snapshot().clearError, "未取得操作结果");
});

test("离开页面时使清屏边界失效，返回后从上次接纳的游标补拉", async () => {
  const boundary = deferred();
  const h = monitorFixture({
    status: () => boundary.promise,
    view: after => after === "0" ? page(after, [line(1, "RX", "41")], status(1))
      : page(after, [], status(1)),
  });
  h.monitor.setEnvironment(true, true);
  await h.advance();
  const clear = h.monitor.clear();
  await h.advance();
  assert.equal(h.callsOf("status").length, 1);
  h.monitor.setEnvironment(false, true);
  h.monitor.setEnvironment(true, true);
  boundary.resolve(status(7));
  await clear;
  await h.advance();
  assert.equal(h.monitor.snapshot().status.latestSeq, "1");
  assert.deepEqual(h.callsOf("view"), [["view", "0"], ["view", "1"]]);
  assert.equal(h.monitor.snapshot().transcript.rows[0].seq, "1");
});

test("超前游标清除旧水位，重新同步时拒绝旧操作快照", async () => {
  let restarted = false;
  const h = monitorFixture({
    view: after => {
      if (after === "7") throw invalidView;
      return restarted ? page(after, [line(1, "RX", "41")], status(1))
        : page(after, [line(7, "RX", "42")], status(7), { gap: "6" });
    },
  });
  h.monitor.setEnvironment(true, true);
  await h.advance();
  const oldEpoch = h.monitor.statusEpoch();
  restarted = true;
  await h.advance(250);
  assert.deepEqual(h.callsOf("view"), [["view", "0"], ["view", "7"], ["view", "0"]]);
  assert.equal(h.monitor.snapshot().transcript.rows[0].seq, "1");
  assert.equal(h.monitor.snapshot().transcript.gap, "0");
  h.monitor.adoptStatus(status(100), oldEpoch);
  assert.equal(h.monitor.snapshot().status.latestSeq, "1");
});

test("枚举保留故障前列表，身份缺项或替换后要求显式重选", async () => {
  let list = [];
  let failed = false;
  const h = monitorFixture({ list: () => {
    if (failed) throw { ...invalidView, stage: "list", code: "io", message: "枚举失败" };
    return list;
  }});
  h.monitor.setEnvironment(true, true);
  await h.advance();
  assert.equal(h.monitor.snapshot().portsReady, true);
  assert.deepEqual(h.monitor.snapshot().ports, []);
  list = [port("COM12"), port("COM2"), port("COM12")];
  h.monitor.refreshPorts();
  await h.advance();
  assert.deepEqual(h.monitor.snapshot().ports.map(value => value.portName), ["COM2", "COM12"]);
  h.monitor.selectPort("COM12");
  list = [port("COM12", { vid: 0x1234, serialNumber: "A" })];
  await h.advance(2000);
  assert.deepEqual(h.monitor.snapshot().selected,
    { portName: "COM12", vid: 0x1234, pid: null, serialNumber: "A" });
  failed = true;
  h.monitor.refreshPorts();
  await h.advance();
  assert.equal(h.monitor.snapshot().listError, "枚举失败");
  assert.equal(h.monitor.snapshot().ports[0].serialNumber, "A");
  failed = false;
  list = [port("COM12", { vid: 0x1234 })];
  h.monitor.refreshPorts();
  await h.advance();
  assert.equal(h.monitor.snapshot().listError, null);
  assert.equal(h.monitor.snapshot().selected, null);
  assert.match(h.monitor.snapshot().selectionNotice, /标识已更改/);
  h.monitor.selectPort("COM12");
  list = [];
  await h.advance(2000);
  assert.match(h.monitor.snapshot().selectionNotice, /已离开端口列表/);
  list = [port("COM12")];
  await h.advance(2000);
  assert.equal(h.monitor.snapshot().selected, null);
});

test("驱动断开立即作故障提示，定时活动优先于可恢复写失败", async () => {
  const h = monitorFixture();
  h.monitor.setEnvironment(true, true);
  await h.advance();
  h.monitor.selectPort("COM12");
  const epoch = h.monitor.statusEpoch();
  const lastError = { ...invalidView, code: "disconnected", stage: "read" };
  h.monitor.adoptStatus(status(4, { phase: "closing", lastError }), epoch);
  assert.equal(serialActivity(h.monitor.snapshot().status), "串口故障");
  assert.equal(h.monitor.snapshot().selected, null);
  h.monitor.selectPort("COM12");
  h.monitor.adoptStatus(status(5, { phase: "faulted", lastError }), epoch);
  assert.equal(h.monitor.snapshot().selected.portName, "COM12");
  const recoverable = { ...lastError, code: "writeTimeout", stage: "write" };
  const repeat = { repeatId: "1", state: "stopping", intervalMs: 1000, byteLength: 3 };
  assert.equal(serialActivity(status(6, { lastError: recoverable, repeat })), "定时停止中");
  assert.equal(serialActivity(status(7, { lastError: recoverable, repeat: { ...repeat, state: "running" } })), "定时发送中");
  assert.equal(serialActivity(status(8, { lastError: recoverable })), "串口发送失败");
  assert.equal(serialActivity(status(9, { lastError: recoverable, phase: "closing" })), "正在关闭");
  assert.equal(serialActivity(initial), null);

  h.monitor.adoptStatus(status(10, {
    sessionId: "2", phase: "closing", lastError: { ...lastError, code: "io", stage: "write" },
  }), epoch);
  assert.equal(h.monitor.snapshot().selected, null);
  assert.match(h.monitor.snapshot().selectionNotice, /收发发生故障/);
});
