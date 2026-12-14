// 日志 API 的独立读取器：记录由标准时间头开始，旧的无时间续行只属于同一批中的前条记录。
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';

export interface LogTail {
  lines: string[];
  fileSize: number;
  nextOffset: number;
}

const WINDOW_BYTES = 512 * 1024;
const RECORD_START = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{3})? \[(?:DEBUG|INFO|WARN|ERROR) *\] \[[^\]\r\n]+\] /;
// 字节游标无法携带 inode；记住本进程见过的文件以识别“新文件比旧游标还大”的轮转。
const identities = new Map<string, string>();

/**
 * limit 按记录计数，而非物理行；每个返回项仍是 string（旧记录内部可含换行）。
 * nextOffset 永远落在完整 LF 后；未完成的 UTF-8/末行留给下次。
 * 有界窗口被截断的首行以及首条时间头之前的续行全部丢弃，不会错粘到后一条。
 * 旧多行日志已停止写入，因此不等待下一条时间头来提交末条。
 * 若调用方游标恰在旧记录内部，跨批续行不重放、不显示孤儿、也不粘到上一批。
 */
export function readLogTail(file: string, limit: number, tailOffset: number, windowBytes = WINDOW_BYTES): LogTail {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    // 同一个 fd 上读大小和数据，避免 stat(path) 后轮转导致跨文件拼接。
    const st = fstatSync(fd);
    const fileSize = st.size;
    const key = resolve(file);
    const identity = `${st.dev}:${st.ino}`;
    const previous = identities.get(key);
    const rotated = previous !== undefined && previous !== identity;
    identities.delete(key);
    identities.set(key, identity);
    if (identities.size > 64) identities.delete(identities.keys().next().value!);

    const incremental = !rotated && Number.isSafeInteger(tailOffset) && tailOffset > 0 && tailOffset <= fileSize;
    const cursor = incremental ? tailOffset : 0;
    const window = Number.isSafeInteger(windowBytes) && windowBytes > 0 ? windowBytes : WINDOW_BYTES;
    const begin = Math.max(cursor, fileSize - window);
    if (begin >= fileSize) return { lines: [], fileSize, nextOffset: cursor };

    let atLineBoundary = begin === 0;
    if (begin > 0) {
      const previousByte = Buffer.alloc(1);
      atLineBoundary = readSync(fd, previousByte, 0, 1, begin - 1) === 1 && previousByte[0] === 0x0a;
    }
    const buffer = Buffer.alloc(fileSize - begin);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, begin + length);
      if (n === 0) break; // 同 inode 被截短时也不解码未读的零填充区域。
      length += n;
    }
    const bytes = buffer.subarray(0, length);
    const lastNl = bytes.lastIndexOf(0x0a);
    if (lastNl < 0) return { lines: [], fileSize, nextOffset: cursor };

    const parts = bytes.subarray(0, lastNl + 1).toString('utf8').split('\n');
    parts.pop(); // 最后 LF 的分隔空项，不是旧记录的空白续行。
    if (!atLineBoundary) parts.shift();
    const records: string[][] = [];
    for (const raw of parts) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (RECORD_START.test(line)) records.push([line]);
      else if (records.length > 0) records[records.length - 1]!.push(line);
    }
    const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    return {
      lines: count > 0 ? records.slice(-count).map(record => record.join('\n')) : [],
      fileSize,
      nextOffset: begin + lastNl + 1,
    };
  } catch {
    return { lines: [], fileSize: 0, nextOffset: 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
