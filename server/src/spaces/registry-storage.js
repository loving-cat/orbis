/**
 * 空间登记的两份文件：登记表和备份。
 *
 * 先写备份，再换登记表，登记表换上去才算数。所以备份不会比登记表旧：
 * 登记表坏了用它恢复，停用的空间不会又跑起来。
 */
import fs from 'node:fs';
import path from 'node:path';

import { renameWithRetry } from '../util.js';

/** 刷到磁盘再换名：断电最容易弄坏刚写的文件。 */
function replace(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  renameWithRetry(tmp, file);
}

/** `parse(text)` 返回 `{rows}`，看不懂就返回 `{problem}`。 */
export function registryStorage(home, parse) {
  const file = path.join(home, 'registry.json');
  const backup = path.join(home, 'registry.backup.json');

  function read(from) {
    try {
      const text = fs.readFileSync(from, 'utf8');
      return { text, ...parse(text) };
    } catch (err) {
      return { problem: err.code === 'ENOENT' ? 'missing' : 'locked' };
    }
  }

  return {
    load() {
      const found = read(file);
      // 上次停在两次写入中间，或者备份自己坏了：登记表是好的，就照它补一份
      if (found.rows && read(backup).text !== found.text) {
        try { replace(backup, found.text); } catch { /* 下次保存还会再写 */ }
      }
      return found;
    },
    backup: () => read(backup),
    save(text) {
      fs.mkdirSync(home, { recursive: true });
      replace(backup, text);
      replace(file, text);
    },
    /** 用备份恢复。坏的那份改名留着。 */
    restore(text) {
      if (fs.existsSync(file)) renameWithRetry(file, path.join(home, `registry.bad-${Date.now()}.json`));
      replace(file, text);
    },
  };
}
