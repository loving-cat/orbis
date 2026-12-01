// 「用系统程序打开」的最后一道闸：文件名能不能落盘、落哪儿、会不会把脚本交出去。
//
// 两个真问题：
//   1. 远程附件以前 `localPath == null → return true`，于是 .bat / .exe 这类附件
//      在「用系统程序打开」按钮上是放行的 —— 点一下就是「下载 + 执行」一步到位；
//   2. 落盘用的是服务端给的 name，`../../.bashrc`、`C:\Windows\win.ini`
//      这类值能直接拼出任意路径（往任意位置写字节，再交给 ShellExecute）。
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/open_file.dart';

/// tempDir 拼出来的目标路径（与 openWithSystemApp 内部同一套规则）。
String _landingPath(String tempDir, String raw) =>
    '$tempDir${Platform.pathSeparator}${sanitizeAttachmentFileName(raw)}';

bool _inside(String root, String child) {
  final base = root.endsWith(Platform.pathSeparator) ? root : '$root${Platform.pathSeparator}';
  return child.length > base.length && child.startsWith(base);
}

/// Uri 的 path 在 Windows 上会多一个前导斜杠（`/C:/Users/…`），
/// 用它判断包含关系前先归一化：统一分隔符、去掉前导斜杠、小写。
String _norm(String p) {
  var s = p.replaceAll(Platform.pathSeparator, '/');
  while (s.startsWith('/')) {
    s = s.substring(1);
  }
  return s.toLowerCase();
}

/// 和 root 比较前先把 root 也解析成真实路径。
///
/// ★ CI 的 Windows runner 上 `Directory.systemTemp.path` 是 8.3 **短名**
///   （形如 `C:\Users\RUNNER~1\…`），而落盘用的是 `resolveSymbolicLinksSync()`
///   出来的**长名**。拿短名去 startsWith 长名必假 —— 这不是实现的问题，
///   是测试辅助函数没把两边放进同一套坐标系。
bool _insideUri(String root, Uri child) {
  var realRoot = root;
  try {
    realRoot = Directory(root).resolveSymbolicLinksSync();
  } catch (_) {/* 解析不了就用原样 */}
  return _norm(child.path).startsWith('${_norm(realRoot)}/');
}

void main() {
  group('sanitizeAttachmentFileName：只留安全单段名', () {
    test('路径穿越一律塌成最后一段', () {
      expect(sanitizeAttachmentFileName('../../.bashrc'), 'bashrc');
      expect(sanitizeAttachmentFileName(r'..\..\evil.pdf'), 'evil.pdf');
      expect(sanitizeAttachmentFileName(r'C:\Windows\win.ini'), 'win.ini');
      expect(sanitizeAttachmentFileName(r'\\server\share\a.pdf'), 'a.pdf');
      expect(sanitizeAttachmentFileName('/etc/passwd'), 'passwd');
      expect(sanitizeAttachmentFileName('a/b/c/report.md'), 'report.md');
    });

    test('前导点的隐藏文件、纯点点、空白都变成可落盘的名字', () {
      expect(sanitizeAttachmentFileName('.hidden'), 'hidden');
      expect(sanitizeAttachmentFileName('..'), 'attachment');
      expect(sanitizeAttachmentFileName('...'), 'attachment');
      expect(sanitizeAttachmentFileName('   '), 'attachment');
      expect(sanitizeAttachmentFileName(''), 'attachment');
    });

    test('控制字符与 NUL 被剔除，Windows 保留字符换成下划线', () {
      expect(sanitizeAttachmentFileName('re\u0000po\u001Frt.pdf'), 'report.pdf');
      expect(sanitizeAttachmentFileName('a<b>c|d?e*f.txt'), 'a_b_c_d_e_f.txt');
      expect(sanitizeAttachmentFileName('x:y.pdf'), 'x_y.pdf');
    });

    test('超长名字封顶，但扩展名要保住', () {
      final long = '${'a' * 400}.pdf';
      final out = sanitizeAttachmentFileName(long);
      expect(out.length, lessThanOrEqualTo(120));
      expect(out.endsWith('.pdf'), isTrue, reason: '系统靠扩展名选程序，不能把扩展名切掉');
    });

    test('普通名字原样保留（别把正常附件改坏）', () {
      for (final name in ['report.pdf', '季度报表.xlsx', 'a b.png', 'README.md']) {
        expect(sanitizeAttachmentFileName(name), name);
      }
    });
  });

  group('落盘路径永远出不了 tempDir', () {
    final tempDir = Directory.systemTemp
        .createTempSync('orbit-open-test-')
        .path;

    test('恶意文件名全部落在 tempDir 之内', () {
      for (final raw in [
        '../escape.pdf',
        r'..\escape.pdf',
        r'C:\Windows\win.ini',
        r'\\server\share\a.pdf',
        '/etc/passwd',
        '../../../../etc/passwd',
      ]) {
        final landed = _landingPath(tempDir, raw);
        expect(_inside(tempDir, landed), isTrue, reason: '$raw 落到了 $landed');
        expect(landed.contains('..'), isFalse, reason: '$raw 仍带 ..');
        expect(File(landed).parent.path, tempDir);
      }
    });
  });

  group('openWithSystemApp：脚本/可执行文件绝不交给系统', () {
    late Directory tempDir;
    setUp(() => tempDir = Directory.systemTemp.createTempSync('orbit-open-run-'));
    tearDown(() {
      try {
        tempDir.deleteSync(recursive: true);
      } catch (_) {/* 占着就留着 */}
    });

    test('远程 .bat / .cmd / .ps1 / .sh / .js / .exe / .lnk 直接被拒，且一个字节都不落盘', () async {
      for (final name in ['a.bat', 'a.cmd', 'a.ps1', 'a.sh', 'a.js', 'a.exe', 'a.lnk']) {
        final err = await openWithSystemApp(
          name: name,
          bytes: const [1, 2, 3],
          tempDir: tempDir.path,
        );
        expect(err, isNotNull, reason: '$name 不该交给系统程序');
        expect(err, contains('安全'));
      }
      // 拒绝发生在写盘之前：目录里不该出现这些文件
      final left = tempDir.listSync().map((e) => e.path.split(Platform.pathSeparator).last).toList();
      expect(left, isEmpty);
    });

    test('合法附件（pdf / png）落盘后用注入的 launcher 打开', () async {
      final opened = <Uri>[];
      for (final name in ['report.pdf', 'chart.png']) {
        final err = await openWithSystemApp(
          name: name,
          bytes: const [9, 9, 9],
          tempDir: tempDir.path,
          launch: (uri) async {
            opened.add(uri);
            return true;
          },
        );
        expect(err, isNull);
      }
      expect(opened.length, 2);
      expect(opened.first.path.endsWith('report.pdf'), isTrue);
      expect(opened.last.path.endsWith('chart.png'), isTrue);
      // 每次一个独立随机子目录，且都在 tempDir 里
      for (final uri in opened) {
        expect(_insideUri(tempDir.path, uri), isTrue, reason: uri.path);
      }
    });

    test('★ tempDir 经过符号链接解析（macOS /var → /private/var 那类）也不误报越界', () async {
      // 造一个「真目录 + 指向它的软链接」，用软链接当 tempDir：
      // 这就是 macOS 上 /var → /private/var 的形态 —— 解析前后是两个不同的字符串。
      final real = Directory.systemTemp.createTempSync('orbit-open-real-');
      final linkPath = '${Directory.systemTemp.path}'
          '${Platform.pathSeparator}orbit-open-link-${DateTime.now().microsecondsSinceEpoch}';
      final link = Link(linkPath)..createSync(real.path);
      addTearDown(() {
        try {
          link.deleteSync();
        } catch (_) {}
        try {
          real.deleteSync(recursive: true);
        } catch (_) {}
      });

      Uri? opened;
      final err = await openWithSystemApp(
        name: 'report.pdf',
        bytes: const [1, 2, 3],
        // 故意用**软链接**路径当 tempDir：未解析时它是 /tmp/xxx，解析后是真实目录
        tempDir: linkPath,
        launch: (uri) async {
          opened = uri;
          return true;
        },
      );
      expect(err, isNull, reason: '解析后仍应在 tempDir 之内，不该报越界：$err');
      expect(opened, isNotNull);
      // 落盘确实发生了（不是被「越界」拦掉的那种静默失败）
      expect(File(opened!.toFilePath()).existsSync() || File(Uri.decodeFull(opened!.path)).existsSync(), isTrue);
    });

    test('穿越用的文件名落盘后仍在 tempDir 里（不会写到外面去）', () async {
      Uri? hit;
      final err = await openWithSystemApp(
        name: '../../escape.pdf',
        bytes: const [7],
        tempDir: tempDir.path,
        launch: (uri) async {
          hit = uri;
          return true;
        },
      );
      expect(err, isNull);
      expect(hit, isNotNull);
      expect(_insideUri(tempDir.path, hit!), isTrue, reason: hit!.path);
    });
  });
}
