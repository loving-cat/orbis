// app.log 里的敏感参数打码。
//
// 背景：本机 ws 连接串是 `ws://127.0.0.1:8787/ws?token=<本机凭据>`，
// 而 app.log 会被贴进 issue、也会被"打开日志目录"直接翻出来。
// 这里只钉**值**被打码、键与普通文本不受影响 —— 否则排查时反而看不懂。
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_log.dart';

void main() {
  group('redactAppLog', () {
    test('ws 连接串里的 token 打码，键与其余部分保留', () {
      expect(
        redactAppLog('连接 ws://127.0.0.1:8787/ws?token=abc123 失败'),
        '连接 ws://127.0.0.1:8787/ws?token=*** 失败',
      );
    });

    test('多参数：敏感的几个打码，无关参数原样留下', () {
      expect(
        redactAppLog('GET /x?token=t1&access_token=t2&api_key=k1&key=k2&secret=s1&page=2'),
        'GET /x?token=***&access_token=***&api_key=***&key=***&secret=***&page=2',
      );
    });

    test('忽略大小写', () {
      expect(redactAppLog('TOKEN=abc123 拒绝'), 'TOKEN=*** 拒绝');
      expect(redactAppLog('Api_Key=zzz'), 'Api_Key=***');
    });

    test('值的边界：引号 / 括号 / 换行都会截断，不会吞掉后半条日志', () {
      expect(redactAppLog('url="?token=abc" 后面还有话'), 'url="?token=***" 后面还有话');
      expect(redactAppLog('(?token=abc)'), '(?token=***)');
      expect(redactAppLog('token=abc\n下一行照旧'), 'token=***\n下一行照旧');
    });

    test('普通文本不受影响（只有 key= 才算参数）', () {
      const text = '构建失败：npm ERR! 找不到模块 keyring，检查 keychain';
      expect(redactAppLog(text), text);
    });

    test('前缀边界：hotkey / cache_key 这类结尾是 key 的字段不许误打码', () {
      expect(redactAppLog('hotkey=1 cache_key=abc'), 'hotkey=1 cache_key=abc');
      // 真正的 key= 仍然要打码
      expect(redactAppLog('hotkey=1&key=secret1'), 'hotkey=1&key=***');
    });

    test('一条日志里多个 token 都打码', () {
      expect(
        redactAppLog('先 token=a 再 token=b'),
        '先 token=*** 再 token=***',
      );
    });
  });
}
