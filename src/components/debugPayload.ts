import type { ChecksumAlgo } from "../api";

export type DebugFormat = "hex" | "text";
const encoder = new TextEncoder();
const hexDigit = /^[0-9a-f]$/i;
const escapes: Record<string, number> = { r: 13, n: 10, t: 9, "0": 0, "\\": 92 };

function inputError(content: string, offset: number, message: string): never {
  const lines = content.slice(0, offset).split(/\r\n|\r|\n/);
  const column = Array.from(lines[lines.length - 1]).length + 1;
  throw Error("第 " + lines.length + " 行第 " + column + " 列，" + message);
}

function hexBytes(content: string): number[] {
  const bytes: number[] = [];
  let first = -1;
  for (let i = 0; i < content.length; i++) {
    if (/\s/.test(content[i])) continue;
    if (!hexDigit.test(content[i])) inputError(content, i, "需要十六进制数字 0–9 或 A–F");
    if (first < 0) first = i;
    else {
      bytes.push(parseInt(content[first] + content[i], 16));
      first = -1;
    }
  }
  if (first >= 0) inputError(content, first, "此 HEX 字节缺少第二位数字");
  if (!bytes.length) inputError(content, 0, "请至少输入一个 HEX 字节");
  return bytes;
}

/** 与 debug_send 的 data 参数一致，校验由 Rust 追加。 */
export function payload(content: string, format: DebugFormat, end: string, parseEscapes = false): number[] {
  if (format === "hex") return hexBytes(content);
  if (!parseEscapes) return Array.from(encoder.encode(content + end));
  const bytes: number[] = [];
  for (const match of content.matchAll(/[^\\]+|\\x[0-9a-fA-F]{2}|\\[\s\S]?/g)) {
    const token = match[0];
    if (token[0] !== "\\") {
      for (const byte of encoder.encode(token)) bytes.push(byte);
    } else if (token.length === 4) bytes.push(parseInt(token.slice(2), 16));
    else if (token[1] === "x") {
      const start = match.index! + 2;
      const bad = hexDigit.test(content.charAt(start)) ? start + 1 : start;
      inputError(content, bad, "\\x 后需要两位十六进制数字");
    } else if (token[1] in escapes) bytes.push(escapes[token[1]]);
    else inputError(content, match.index!, "无效转义 " + token);
  }
  return bytes.concat(Array.from(encoder.encode(end)));
}

// 参数与 mutate/checksum.rs 的 CRC 标准一致，字节序由 debug_net::debug_send 决定。
function checksumBytes(data: number[], algorithm: ChecksumAlgo | ""): number[] {
  switch (algorithm) {
    case "": return [];
    case "sum8": return [data.reduce((sum, b) => (sum + b) & 0xff, 0)];
    case "sum16": {
      const sum = data.reduce((value, b) => (value + b) & 0xffff, 0);
      return [sum >>> 8, sum & 0xff];
    }
    case "xor8": return [data.reduce((value, b) => value ^ b, 0)];
    case "crc16Ccitt":
    case "crc16Xmodem": {
      let crc = algorithm === "crc16Ccitt" ? 0xffff : 0;
      for (const byte of data) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
      }
      return [crc >>> 8, crc & 0xff];
    }
    case "crc16Modbus":
    case "crc32": {
      const modbus = algorithm === "crc16Modbus";
      const poly = modbus ? 0xa001 : 0xedb88320;
      let crc = modbus ? 0xffff : 0xffffffff;
      for (const byte of data) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? poly : 0);
      }
      if (modbus) return [crc & 0xff, crc >>> 8];
      crc ^= 0xffffffff;
      return [crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff];
    }
    default: throw Error("未知校验算法");
  }
}

export function previewPayload(content: string, format: DebugFormat, end: string, parseEscapes = false, checksum: ChecksumAlgo | "" = "") {
  const data = payload(content, format, end, parseEscapes);
  const endingLength = format === "text" ? encoder.encode(end).length : 0;
  const trailer = checksumBytes(data, checksum);
  return { data, bodyLength: data.length - endingLength, trailer, total: data.length + trailer.length };
}
