import assert from "node:assert/strict";
import test from "node:test";
import { payload, previewPayload } from "../src/components/debugPayload.ts";

test("七种校验对标准向量追加指定线序的字节", () => {
  const vectors = {
    sum8: [0xdd], sum16: [0x01, 0xdd], xor8: [0x31],
    crc16Ccitt: [0x29, 0xb1], crc16Modbus: [0x37, 0x4b],
    crc16Xmodem: [0x31, 0xc3], crc32: [0xcb, 0xf4, 0x39, 0x26],
  };
  for (const [algorithm, expected] of Object.entries(vectors)) {
    const frame = previewPayload("123456789", "text", "", false, algorithm);
    assert.deepEqual(frame.trailer, expected, algorithm);
    assert.equal(frame.total, 9 + expected.length);
    assert.equal(frame.data.length, 9);
  }
});

test("文本按 UTF-8 编码，原始转义字节与自动行尾都参与校验", () => {
  for (const [end, suffix] of [["", []], ["\n", [10]], ["\r\n", [13, 10]]]) {
    const frame = previewPayload("中\\xFF\\r\\n\\t\\0\\\\", "text", end, true, "sum8");
    const body = [0xe4, 0xb8, 0xad, 255, 13, 10, 9, 0, 92];
    assert.deepEqual(frame.data, [...body, ...suffix]);
    assert.equal(frame.bodyLength, body.length);
    assert.deepEqual(frame.trailer, [frame.data.reduce((a, b) => a + b) & 255]);
  }
  assert.deepEqual(payload("\\n", "text", "\n"), [92, 110, 10]);
});

test("HEX 接受跨空白数字对，忽略文本行尾和转义设置", () => {
  assert.deepEqual(previewPayload("F \nF\t02", "hex", "\r\n", true, "sum16"),
    { data: [255, 2], bodyLength: 2, trailer: [1, 1], total: 4 });
  assert.deepEqual(previewPayload("", "text", "\r\n"),
    { data: [13, 10], bodyLength: 0, trailer: [], total: 2 });
});

test("错误精确定位到原始行与字符列", () => {
  for (const [content, format, position] of [
    ["11\r\n  G1", "hex", "第 2 行第 3 列"], ["12 A ", "hex", "第 1 行第 4 列"],
    [" ", "hex", "第 1 行第 1 列"], ["🎈\\q", "text", "第 1 行第 2 列"],
    ["好\n\\x9Z", "text", "第 2 行第 4 列"], ["\\xZ1", "text", "第 1 行第 3 列"],
    ["\\x0", "text", "第 1 行第 4 列"], ["\\", "text", "第 1 行第 1 列"],
  ]) {
    assert.throws(() => payload(content, format, "", true), new RegExp(position));
  }
});
