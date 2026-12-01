// 聊天里的链接判定：网页 / 外部协议 / 附件 / 本地文件 / 危险协议。
//
// 这一层是纯函数，先把所有写法钉死；再用真实 HomeShell / BrowserPane 验一次
// 「点了之后到底打开什么」—— 因为真机 bug 恰恰出在接线（点了变 Bing 搜索）。
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/browser_pane_state.dart';
import 'package:pi_bot/chat_link_resolver.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/markdown_inline.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/home_shell.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/browser_pane.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _roomId = 'r-links';
const _workspace = r'C:\fake-workspace';

Msg _msg({
  String text = '',
  List<Attachment> attachments = const [],
  Map<String, Object?>? meta,
  String id = 'm1',
}) {
  return Msg(
    id: id,
    roomId: _roomId,
    authorType: 'bot',
    authorId: 'b1',
    authorName: '助手',
    text: text,
    status: 'done',
    createdAt: 1,
    attachments: attachments,
    meta: meta,
  );
}

/// 默认只让下面这些路径「存在」；其余一律不存在（不碰真实磁盘）。
final _existing = <String>{
  for (final path in <String>[
    r'D:\work\demo.html',
    r'D:\work\report.pdf',
    r'D:\work\budget.xlsx',
    r'D:\my dir\demo.html',
    r'D:\work\demo.md',
    r'C:\work\demo.html',
    r'C:\work\report.pdf',
    r'C:\work\budget.xlsx',
    r'C:\work\my dir\demo.html',
    r'C:\work\demo.md',
    r'C:\fake-users\demo.html',
    r'/tmp/demo.html',
    r'C:\fake-workspace\README.md',
    r'C:\fake-workspace\docs\plan.md',
    r'C:\fake-workspace\src\app.js',
    r'C:\fake-workspace\app.js',
    r'C:\fake-workspace\output\chart.png',
    r'C:\fake-workspace\deploy.bat',
    r'C:\fake-workspace\demo.html',
    r'C:\fake-workspace\report.pdf',
  ])
    path,
};


ChatLinkResolution _resolve(
  String raw, {
  Msg? message,
  List<Msg> history = const [],
}) {
  return resolveChatLink(
    raw,
    message: message,
    history: history,
    workspace: _workspace,
    isDesktop: true,
    // ★ 这些用例全是 Windows 路径语义：显式钉死 isWindows，才能在
    //   macOS/Linux runner 上也真实验证 Windows 解析（否则分隔符跟着主机变，
    //   连 file:///D:/… 都会被 toFilePath(windows:false) 解析成 /D:/…）。
    isWindows: true,
    fileExists: (path) => _existing.contains(path),
    fileSize: (path) => 1234,
  );
}

void main() {
  group('解析：网页', () {
    test('http/https 原样交给浏览器', () {
      expect(
        _resolve('https://example.com/a.html'),
        isA<ChatLinkWebUrl>().having(
          (r) => r.url,
          'url',
          'https://example.com/a.html',
        ),
      );
    });

    test('★ example.com/guide.md 与 localhost:3000/a.html 仍是网址', () {
      expect(_resolve('example.com/guide.md'), isA<ChatLinkWebUrl>());
      expect(_resolve('localhost:3000/a.html'), isA<ChatLinkWebUrl>());
      expect(_resolve('example.com/a.html'), isA<ChatLinkWebUrl>());
    });

    test('普通搜索词仍回落到 webUrl（交给 normalizeUrl 拼 Bing）', () {
      expect(_resolve('怎么改这段代码'), isA<ChatLinkWebUrl>());
    });
  });

  group('解析：本地文件（站内预览）', () {
    test('相对路径与行号尾缀', () {
      final relative = _resolve('./docs/plan.md#L12');
      expect(relative, isA<ChatLinkLocalPreview>());
      expect((relative as ChatLinkLocalPreview).name, 'plan.md');
      expect(relative.path, r'C:\fake-workspace\docs\plan.md');

      final codeRef = _resolve('src/app.js:42');
      expect(codeRef, isA<ChatLinkLocalPreview>());
      expect((codeRef as ChatLinkLocalPreview).name, 'app.js');
    });

    test('裸文件名：README.md / demo.html / output/chart.png', () {
      for (final raw in ['README.md', 'demo.html', 'output/chart.png']) {
        final hit = _resolve(raw);
        expect(hit, isA<ChatLinkLocalPreview>(), reason: raw);
      }
      expect(
        _resolve('README.md'),
        isA<ChatLinkLocalPreview>().having(
          (r) => r.path,
          'path',
          r'C:\fake-workspace\README.md',
        ),
      );
      // 中文文件名走解码后的 basename
      final chinese = resolveChatLink(
        '中文报告.html',
        workspace: _workspace,
        isDesktop: true,
        isWindows: true,
        fileExists: (path) => path.endsWith(r'\中文报告.html'),
        fileSize: (_) => 9,
      );
      expect(chinese, isA<ChatLinkLocalPreview>());
    });

    test('★ macOS/POSIX 语义（isWindows: false）：分隔符与前导斜杠都对', () {
      // 用放行名单里的样例用户名（check-secrets 会把 /Users/<别人的名字> 当泄漏）
      final ws = '/Users/example/workspace';
      // 与 Windows 用例完全对称的一套断言：证明同一个解析器在两个平台
      // 都按该平台的路径规则工作（这正是 macOS runner 上曾经红掉的地方）。
      ChatLinkResolution posix(String raw, {bool Function(String)? exists}) =>
          resolveChatLink(
            raw,
            workspace: ws,
            isDesktop: true,
            isWindows: false,
            fileExists: exists ?? (p) => true,
            fileSize: (_) => 1234,
          );

      final relative = posix('./docs/plan.md#L12');
      expect(relative, isA<ChatLinkLocalPreview>());
      expect((relative as ChatLinkLocalPreview).path, '$ws/docs/plan.md');
      expect(relative.name, 'plan.md');

      expect(
        posix('README.md'),
        isA<ChatLinkLocalPreview>().having((r) => r.path, 'path', '$ws/README.md'),
      );

      // 中文文件名：POSIX 上同样用正斜杠拼接
      expect(
        posix('中文报告.html'),
        isA<ChatLinkLocalPreview>().having(
          (r) => r.path,
          'path',
          '$ws/中文报告.html',
        ),
      );

      // file:///tmp/demo.html：POSIX 下 toFilePath(windows: false) 就是 /tmp/demo.html
      final abs = posix('file:///tmp/demo.html');
      expect(abs, isA<ChatLinkLocalPreview>());
      expect((abs as ChatLinkLocalPreview).path, '/tmp/demo.html');
    });

    test('Windows 反斜杠 / 正斜杠 / 编码过的 file:// URI', () {
      expect(_resolve(r'D:\work\demo.html'), isA<ChatLinkLocalPreview>());
      expect(_resolve('D:/work/report.pdf'), isA<ChatLinkLocalSystemOpen>());
      expect(_resolve('file:///D:/work/demo.html'), isA<ChatLinkLocalPreview>());
      final encoded = _resolve('file:///D:/my%20dir/demo.html');
      expect(encoded, isA<ChatLinkLocalPreview>());
      expect((encoded as ChatLinkLocalPreview).name, 'demo.html');
    });

    test('Markdown 尖括号目标 [报告](<D:\\my dir\\demo.html>)', () {
      final tokens = markdownInlineTokens(
        r'[报告](<D:\my dir\demo.html>)',
      );
      final link = tokens.firstWhere((t) => t.kind == MarkdownInlineKind.link);
      expect(link.target, r'D:\my dir\demo.html');
      expect(_resolve(link.target!), isA<ChatLinkLocalPreview>());
    });

    test('脚本只读预览，绝不系统执行', () {
      final hit = _resolve('deploy.bat');
      expect(hit, isA<ChatLinkLocalPreview>());
      expect(hit, isNot(isA<ChatLinkLocalSystemOpen>()));
    });

    test('★ 裸文件名带行号/锚点/查询参数仍按文件解析', () {
      for (final raw in [
        'app.js:42',
        'README.md#安装',
        'demo.html?v=1',
        'plan.md#L12-L40',
      ]) {
        final hit = _resolve(raw);
        expect(
          hit,
          anyOf(isA<ChatLinkLocalPreview>(), isA<ChatLinkMissingLocalFile>()),
          reason: '$raw 不能变成网址/搜索/拒绝',
        );
      }
      // 扩展名保留、锚点不掉进 Bing
      final anchored = _resolve('README.md#安装');
      expect((anchored as ChatLinkLocalPreview).name, 'README.md');
      expect(_resolve('app.js:42'), isA<ChatLinkLocalPreview>());
    });

    test('★ 系统程序打开只放行数据类文件（脚本/代码禁用）', () {
      for (final raw in [
        'deploy.bat',
        'app.js',
        'run.ps1',
        'deploy.sh',
        'setup.exe',
      ]) {
        expect(isSafeSystemOpenLocalFile(raw), isFalse, reason: raw);
      }
      for (final raw in [
        'report.pdf',
        'demo.html',
        'plan.md',
        'data.csv',
        'chart.png',
      ]) {
        expect(isSafeSystemOpenLocalFile(raw), isTrue, reason: raw);
      }
    });
    test('本地不存在 → missingLocalFile（绝不搜 Bing、绝不拼 https://）', () {
      final hit = _resolve('不存在的文档.md');
      expect(hit, isA<ChatLinkMissingLocalFile>());
      expect((hit as ChatLinkMissingLocalFile).label, '不存在的文档.md');
    });
  });

  group('解析：系统程序白名单', () {
    test('PDF / Office → localSystemOpen', () {
      expect(_resolve(r'D:\work\report.pdf'), isA<ChatLinkLocalSystemOpen>());
      expect(_resolve(r'D:\work\budget.xlsx'), isA<ChatLinkLocalSystemOpen>());
    });

    test('白名单之外的可执行文件一律 rejected', () {
      for (final raw in [
        r'C:\Windows\System32\calc.exe',
        'foo.msi',
        'foo.lnk',
        r'D:\work\setup.exe',
      ]) {
        expect(_resolve(raw), isA<ChatLinkRejected>(), reason: raw);
      }
    });
  });



  group('解析：本地目录（Mac 真机「页面流程熟悉」误报找不到文件）', () {
    /// 目录判定用例的统一入口：文件一律不存在，目录由 dirExists 说了算。
    ChatLinkResolution dirOf(
      String raw, {
      required bool windows,
      String? workspace,
      String? home,
      bool Function(String)? dirExists,
    }) =>
        resolveChatLink(
          raw,
          workspace: workspace,
          isDesktop: true,
          isWindows: windows,
          homeDir: home,
          fileExists: (_) => false,
          dirExists: dirExists ?? (_) => true,
        );

    test('POSIX（isWindows: false）：绝对 / 相对 / 尾斜杠 / ~ / file:// 都认', () {
      const ws = '/Users/example/workspace';
      const home = '/Users/example';
      const target = '$ws/页面流程熟悉';
      ChatLinkResolution posix(String raw, {bool Function(String)? dirExists}) =>
          dirOf(raw, windows: false, workspace: ws, home: home, dirExists: dirExists);

      final cases = <String, String>{
        // 真机里被点的那条（绝对路径）
        target: target,
        // 相对路径（带 ./）
        './页面流程熟悉': target,
        // 尾部多一个斜杠：同一目录，不该判成「找不到」
        '页面流程熟悉/': target,
        // 家目录相对路径
        '~/work/页面流程熟悉': '$home/work/页面流程熟悉',
        // 家目录里带空格（以前会掉进「像目录」兜底那条路）
        '~/My Docs/页面流程熟悉': '$home/My Docs/页面流程熟悉',
        // file:// URI
        'file://$target': target,
      };
      cases.forEach((raw, expected) {
        final hit = posix(raw);
        expect(hit, isA<ChatLinkLocalDirectory>(), reason: raw);
        final dir = hit as ChatLinkLocalDirectory;
        expect(dir.path, expected, reason: raw);
        expect(dir.name, '页面流程熟悉', reason: raw);
      });
    });

    test('Windows（isWindows: true）：盘符绝对路径与反斜杠都对', () {
      ChatLinkResolution win(String raw, {bool Function(String)? dirExists}) => dirOf(
            raw,
            windows: true,
            workspace: r'C:\fake-workspace',
            dirExists: dirExists,
          );

      final hit = win(r'D:\work\页面流程熟悉');
      expect(hit, isA<ChatLinkLocalDirectory>());
      expect((hit as ChatLinkLocalDirectory).path, r'D:\work\页面流程熟悉');
      expect(hit.name, '页面流程熟悉');

      // 相对目录 + 尾部反斜杠：拼到 workspace 下，分隔符用 Windows 的
      final rel = win(r'./页面流程熟悉\');
      expect(rel, isA<ChatLinkLocalDirectory>());
      expect((rel as ChatLinkLocalDirectory).path, r'C:\fake-workspace\页面流程熟悉');
    });

    test('磁盘上真不存在的目录仍报「找不到本地文件」', () {
      final miss = dirOf(
        './不存在目录',
        windows: false,
        workspace: '/Users/example/workspace',
        dirExists: (_) => false,
      );
      expect(miss, isA<ChatLinkMissingLocalFile>());
      expect((miss as ChatLinkMissingLocalFile).label, '不存在目录');
    });

    test('安全红线不放宽：敏感系统路径与可执行文件仍是 rejected', () {
      // 不是目录、也不在白名单扩展名里 → 必须拒绝（绝不能因为「看起来像目录」就放行）
      for (final raw in [
        'file:///etc/passwd',
        'file:///C:/Windows/System32/drivers/etc/hosts',
      ]) {
        expect(
          dirOf(raw, windows: true, dirExists: (_) => false),
          isA<ChatLinkRejected>(),
          reason: raw,
        );
      }
      // 可执行文件优先级最高：即使同名的目录真的存在，也不许交给系统
      expect(
        dirOf('./setup.exe', windows: false, workspace: '/Users/example/workspace'),
        isA<ChatLinkRejected>(),
      );
    });
  });

  group('解析：安全红线', () {
    test('敏感系统路径与危险协议 rejected', () {
      for (final raw in [
        'file:///etc/passwd',
        'file:///C:/Windows/System32/drivers/etc/hosts',
        'javascript:alert(1)',
        'data:text/html,<b>x</b>',
        'content://media/external/images/1',
      ]) {
        expect(_resolve(raw), isA<ChatLinkRejected>(), reason: raw);
      }
    });

    test('外部协议交给系统应用', () {
      expect(_resolve('mailto:someone@example.com'), isA<ChatLinkExternalUrl>());
      expect(_resolve('tel:+8613800000000'), isA<ChatLinkExternalUrl>());
    });
  });

  group('解析：附件优先', () {
    test('当前消息里有同名附件 → attachment（不再看磁盘）', () {
      final file = Attachment(id: 'a1', name: 'demo.html', mime: 'text/html');
      final hit = resolveChatLink(
        'demo.html',
        message: _msg(attachments: [file]),
        workspace: _workspace,
        isDesktop: true,
        fileUrl: (f) => 'https://server/files/${f.id}',
        fileExists: (_) => true,
        fileSize: (_) => 10,
      );
      expect(hit, isA<ChatLinkAttachment>());
      expect((hit as ChatLinkAttachment).url, 'https://server/files/a1');
    });

    test('近期消息里的附件也算（大小写不敏感）', () {
      final file = Attachment(id: 'a2', name: 'Report.PDF');
      final hit = resolveChatLink(
        'report.pdf',
        history: [_msg(id: 'old', attachments: [file])],
        workspace: _workspace,
        isDesktop: true,
        fileUrl: (f) => 'https://server/files/${f.id}',
        fileExists: (_) => false,
      );
      expect(hit, isA<ChatLinkAttachment>());
    });
  });

  group('接线：真实 ChatScreen 点链接不开 Bing', () {
    setUp(() {
      BlobAvatar.animationsEnabled = false;
      SharedPreferences.setMockInitialValues({});
    });
    tearDown(() => BlobAvatar.animationsEnabled = true);

    testWidgets('★ 点 [报告](./demo.html) → 右侧栏打开本地 HTML 预览', (tester) async {
      addTearDown(tester.view.reset);
      tester.view.physicalSize = const Size(1600, 900);
      tester.view.devicePixelRatio = 1.0;

      final dir = Directory.systemTemp.createTempSync('orbis-link');
      addTearDown(() {
        try {
          dir.deleteSync(recursive: true);
        } catch (_) {
          // Windows 上预览可能还握着文件句柄；测试本身已经断言完了
        }
      });
      File('${dir.path}/demo.html').writeAsStringSync('<h1>hi</h1>');

      final room = Room(
        id: _roomId,
        name: '测试群',
        kind: 'dm',
        botIds: const ['b1'],
        lastMessageAt: 1,
      );
      final state = _FakeState()
        ..rooms = [room]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')]
        ..serverInfo = ServerInfo(workspace: dir.path)
        ..messages[_roomId] = [_msg(text: '[报告](./demo.html)')];
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: const MaterialApp(home: HomeShell(initialRoomId: _roomId)),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 300));

      await tester.tapOnText(find.textRange.ofSubstring('报告'));
      await tester.pump(const Duration(milliseconds: 300));

      expect(state.browser.open, isTrue, reason: '应该打开右侧栏');
      expect(state.browser.kind, PaneContentKind.file);
      expect(state.browser.fileRequest?.localPath, isNotNull);
      expect(state.browser.url, isNot(contains('bing.com')));
    });

    testWidgets('★ 点「改动 N 个文件」里的文件行也走同一套解析', (tester) async {
      addTearDown(tester.view.reset);
      tester.view.physicalSize = const Size(1600, 900);
      tester.view.devicePixelRatio = 1.0;

      final dir = Directory.systemTemp.createTempSync('orbis-changed');
      addTearDown(() {
        try {
          dir.deleteSync(recursive: true);
        } catch (_) {
          // Windows 上预览可能还握着文件句柄；测试本身已经断言完了
        }
      });
      File('${dir.path}/demo.html').writeAsStringSync('<h1>hi</h1>');

      final room = Room(
        id: _roomId,
        name: '测试群',
        kind: 'dm',
        botIds: const ['b1'],
        lastMessageAt: 1,
      );
      final state = _FakeState()
        ..rooms = [room]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')]
        ..serverInfo = ServerInfo(workspace: dir.path)
        ..messages[_roomId] = [
          _msg(
            text: '改完了',
            meta: {
              'changed': {
                'added': [
                  {'path': './demo.html', 'size': 12},
                ],
                'total': 1,
              },
            },
          ),
        ];
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: const MaterialApp(home: HomeShell(initialRoomId: _roomId)),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 300));

      await tester.tapOnText(find.textRange.ofSubstring('改动 1 个文件'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tapOnText(find.textRange.ofSubstring('./demo.html'));
      await tester.pump(const Duration(milliseconds: 300));

      expect(state.browser.open, isTrue);
      expect(state.browser.kind, PaneContentKind.file);
      expect(state.browser.fileRequest?.localPath, isNotNull);
    });

    testWidgets('★ 地址栏粘本地 .md 路径回车 → 直接预览，不搜 Bing', (tester) async {
      final dir = Directory.systemTemp.createTempSync('orbis-pane');
      addTearDown(() {
        try {
          dir.deleteSync(recursive: true);
        } catch (_) {
          // Windows 上预览可能还握着文件句柄；测试本身已经断言完了
        }
      });
      final file = File('${dir.path}/plan.md')..writeAsStringSync('# 计划');

      final state = _FakeState()..serverInfo = ServerInfo(workspace: dir.path);
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: Scaffold(body: BrowserPane(state: state.browser)),
            ),
          ),
        ),
      );
      await tester.pump();

      await tester.enterText(find.byType(TextField).first, file.path);
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump(const Duration(milliseconds: 300));

      expect(state.browser.kind, PaneContentKind.file);
      final local = state.browser.fileRequest?.localPath ?? '';
      expect(local.replaceAll('\\', '/'), file.path.replaceAll('\\', '/'));
      expect(state.browser.url, isNot(contains('bing.com')));
    });

    testWidgets('★ 地址栏粘本机不存在的 .html → 提示，不搜 Bing', (tester) async {
      final state = _FakeState();
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: Scaffold(body: BrowserPane(state: state.browser)),
            ),
          ),
        ),
      );
      await tester.pump();

      await tester.enterText(
        find.byType(TextField).first,
        '/nowhere/missing.html',
      );
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump(const Duration(milliseconds: 100));

      expect(state.browser.open, isFalse, reason: '不能拿本地路径去开网页');
      expect(state.browser.url, isEmpty);
    });
  });
}

class _FakeState extends AppState {
  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}
}
