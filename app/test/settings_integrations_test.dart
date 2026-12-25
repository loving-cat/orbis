import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/connections_controller.dart';
import 'package:pi_bot/connections_models.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/connections_detail.dart';
import 'package:pi_bot/widgets/connections_editor.dart';
import 'package:pi_bot/widgets/connections_section.dart';
import 'package:pi_bot/widgets/sites_section.dart';

class _Connections extends ConnectionsController {
  _Connections() : super(apiProvider: () => null);
  final server = McpServer(
    id: 'tools',
    name: 'Reports',
    url: 'https://example.org/mcp',
    type: 'http',
  );
  final changes = <bool>[];
  int checks = 0;

  @override
  Future<void> load() async {
    loaded = true;
    snapshot = ConnectionsSnapshot(
      catalog: const [
        ConnectionCatalogItem(
          id: 'import_local',
          name: 'Import',
          description: '',
          category: 'local',
          action: 'import',
        ),
      ],
      connections: [AppConnection(server: server)],
    );
    notifyListeners();
  }

  @override
  Future<String?> setEnabled(String id, bool enabled) async {
    expect(id, server.id);
    changes.add(enabled);
    server.enabled = enabled;
    await load();
    return null;
  }

  @override
  Future<String?> verify(String id) async {
    expect(id, server.id);
    checks++;
    return null;
  }
}

class _Sites extends AppState {
  int probes = 0;
  int checks = 0;
  String? team;
  String? probeError;

  @override
  Future<Map<String, dynamic>> testSite(String id) async {
    checks++;
    if (wait != null) await wait!.future;
    return {'ok': true};
  }

  @override
  Future<String?> bindSiteTeam(String id, String siteName) async {
    team = '$siteName 团队';
    return null;
  }

  int writes = 0;
  String? saved;
  Map<String, dynamic>? savedAuth;
  Object? malformed;
  Completer<void>? wait;
  String? saveError;

  @override
  Future<void> loadSites() async {}

  @override
  Future<Map<String, dynamic>> probeSite({
    required String baseUrl,
    required String account,
    required String password,
    String loginPath = '',
    String accountField = '',
    String passwordField = '',
  }) async {
    probes++;
    if (probeError != null) return {'ok': false, 'reason': probeError};
    if (wait != null) await wait!.future;
    return {
      'ok': true,
      'reason': 'untrusted message with credentials',
      'auth':
          malformed ??
          {
            'kind': 'json',
            'loginPath': loginPath,
            'accountField': accountField,
            'passwordField': passwordField,
            'tokenPath': 'data.token',
            'header': 'Authorization',
            'scheme': 'Bearer',
            'private': 'not for persistence',
          },
    };
  }

  @override
  Future<String?> addSite({
    required String baseUrl,
    required String account,
    required String password,
    String name = '',
    Map<String, dynamic>? auth,
  }) async {
    writes++;
    saved = account;
    savedAuth = auth;
    return saveError;
  }
}

Future<void> _show(
  WidgetTester tester,
  AppState state,
  Widget body, {
  double width = 940,
  AppLanguage language = AppLanguage.zh,
}) async {
  await tester.binding.setSurfaceSize(Size(width, 780));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(state.dispose);
  final locale = LocaleController(initial: language);
  addTearDown(locale.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: locale,
        child: MaterialApp(
          theme: PB.theme(),
          home: Scaffold(
            body: SingleChildScrollView(
              padding: const EdgeInsets.all(16),
              child: body,
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _open(
  WidgetTester tester,
  _Sites state, {
  double width = 940,
}) async {
  state.sitesLoaded = true;
  await _show(tester, state, const SitesSection(), width: width);
  await tester.tap(find.text('接入第一个系统'));
  await tester.pumpAndSettle();
  final fields = find.byType(TextField);
  await tester.enterText(fields.at(0), 'https://example.test');
  await tester.enterText(fields.at(1), 'demo');
  await tester.enterText(fields.at(2), 'fixture-value');
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, Finder element) async {
  await tester.ensureVisible(element);
  await tester.pumpAndSettle();
  await tester.tap(element);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('MCP 直接启停、验证、编辑，点击名称仍可管理分配', (tester) async {
    final controller = _Connections();
    addTearDown(controller.dispose);
    await _show(tester, AppState(), ConnectionsSection(controller: controller));
    await _tap(tester, find.byType(Switch));
    expect(controller.changes, [true]);
    expect(find.byType(ConnectionsDetail), findsNothing);
    await _tap(tester, find.text('验证'));
    expect(controller.checks, 1);
    await _tap(tester, find.byTooltip('编辑配置'));
    expect(find.byType(ConnectionsDetail), findsNothing);
    expect(find.byType(ConnectionsEditor), findsOneWidget);
    expect(find.text('https://example.org/mcp'), findsOneWidget);
    await _tap(tester, find.text('取消'));
    await _tap(tester, find.text('Reports'));
    expect(find.byType(ConnectionsDetail), findsOneWidget);
    expect(find.text('分配给 Bot'), findsOneWidget);
  });

  for (final dangerous in ['ask', 'allow']) {
    testWidgets('分配时写明谁用外部工具要批准（$dangerous）', (tester) async {
      final controller = _Connections();
      addTearDown(controller.dispose);
      final state = AppState()..policy = {'dangerous': dangerous};
      await _show(tester, state, ConnectionsSection(controller: controller));
      await _tap(tester, find.text('Reports'));
      expect(
        find.text('成员和部门 Bot 每次调用外部工具都要你批准，助手可以直接用。'),
        findsOneWidget,
      );
    });
  }

  testWidgets('MCP 搜索不隐藏创建和导入入口，窄屏可直接编辑', (tester) async {
    final controller = _Connections();
    addTearDown(controller.dispose);
    await _show(
      tester,
      AppState(),
      ConnectionsSection(controller: controller),
      width: 320,
      language: AppLanguage.en,
    );
    await tester.enterText(find.byType(TextField), 'missing');
    await tester.pumpAndSettle();
    expect(find.text('No connections match'), findsOneWidget);
    expect(find.text('Add a connection'), findsOneWidget);
    expect(find.text('Import from this computer'), findsOneWidget);
    await _tap(tester, find.byTooltip('Clear search'));
    await _tap(tester, find.byTooltip('Edit settings'));
    expect(find.byType(ConnectionsEditor), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('网址、账号、口令、登录路径和字段名全部可编辑，验证成功才接入', (tester) async {
    final state = _Sites();
    await _open(tester, state, width: 340);
    final fields = find.byType(TextField);
    expect(fields, findsNWidgets(6));
    expect(tester.widget<TextField>(fields.at(2)).obscureText, isTrue);
    expect(
      tester.widget<TextField>(fields.at(3)).controller!.text,
      '/api/auth/login',
    );
    await tester.enterText(fields.at(3), '/auth/session');
    await tester.enterText(fields.at(4), 'email');
    await tester.enterText(fields.at(5), 'pass');
    await _tap(tester, find.text('验证并接入'));
    expect(state.probes, 1);
    expect(state.writes, 1);
    expect(state.saved, 'demo');
    expect(state.savedAuth?['loginPath'], '/auth/session');
    expect(state.savedAuth?['accountField'], 'email');
    expect(state.savedAuth?['passwordField'], 'pass');
    expect(state.savedAuth, isNot(contains('private')));
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });

  testWidgets('修改已验证输入后旧授权无效，新提交重新验证当前表单', (tester) async {
    final state = _Sites();
    await _open(tester, state);
    await _tap(tester, find.text('试连接'));
    expect(state.probes, 1);
    expect(state.writes, 0);
    expect(find.textContaining('untrusted'), findsNothing);
    await tester.enterText(find.byType(TextField).at(1), 'changed');
    await tester.pumpAndSettle();
    expect(find.text('保存'), findsNothing);
    await _tap(tester, find.text('验证并接入'));
    expect(state.probes, 2);
    expect(state.saved, 'changed');
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });

  testWidgets('请求中途修改表单后丢弃迟到的验证结果', (tester) async {
    final state = _Sites()..wait = Completer<void>();
    await _open(tester, state);
    await tester.tap(find.text('验证并接入'));
    await tester.pump();
    await tester.enterText(find.byType(TextField).at(1), 'other');
    state.wait!.complete();
    await tester.pumpAndSettle();
    expect(state.probes, 1);
    expect(state.writes, 0);
    expect(find.text('other'), findsOneWidget);
    expect(find.text('配置已修改，请重新验证'), findsOneWidget);
  });

  testWidgets('探测返回异常配置不会提交，失败后保留输入', (tester) async {
    final state = _Sites();
    await _open(tester, state);
    for (final value in [
      false,
      42,
      {'loginPath': '//example.org'},
      {'kind': [], 'scheme': true},
    ]) {
      state.malformed = value;
      await _tap(tester, find.text('验证并接入'));
      expect(state.writes, 0);
      expect(find.text('登录信息不完整，请重新验证'), findsOneWidget);
      expect(find.text('demo'), findsOneWidget);
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('保存失败保留已验证状态，重试不重复发送登录请求', (tester) async {
    final state = _Sites()..saveError = 'untrusted save response';
    await _open(tester, state);
    await _tap(tester, find.text('验证并接入'));
    expect(state.probes, 1);
    expect(state.writes, 1);
    expect(find.text('demo'), findsOneWidget);
    expect(find.textContaining('untrusted'), findsNothing);
    state.saveError = null;
    await _tap(tester, find.text('保存'));
    expect(state.writes, 2);
    expect(state.probes, 1);
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });

  testWidgets('换服务端后已验证表单不能将凭据提交给新目标', (tester) async {
    final state = _Sites();
    await _open(tester, state);
    await _tap(tester, find.text('试连接'));
    state.api = Api('https://example.invalid', null);
    await _tap(tester, find.text('保存'));
    expect(state.writes, 0);
    expect(find.text('服务端已切换，请重新打开配置'), findsOneWidget);
  });

  testWidgets('创建团队显示实际名称，确认之前不发送请求', (tester) async {
    final state = _Sites()
      ..sitesLoaded = true
      ..sites = [
        SiteSystem(id: 'one', name: 'Reports', baseUrl: 'https://example.test'),
      ];
    await _show(tester, state, const SitesSection());
    await _tap(tester, find.text('建团队'));
    expect(find.byType(TextField), findsNothing);
    expect(find.text('Reports 团队'), findsOneWidget);
    expect(state.team, isNull);
    await _tap(tester, find.text('创建'));
    expect(state.team, 'Reports 团队');
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });

  testWidgets('网站测试连接期间不能连续发起重复验证', (tester) async {
    final state = _Sites()
      ..sitesLoaded = true
      ..wait = Completer<void>()
      ..sites = [
        SiteSystem(id: 'one', name: 'Reports', baseUrl: 'https://example.test'),
      ];
    await _show(tester, state, const SitesSection());
    await tester.tap(find.text('测试连接'));
    await tester.pump();
    await tester.tap(find.text('测试连接'));
    await tester.pump();
    expect(state.checks, 1);
    state.wait!.complete();
    await tester.pump();
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('本地校验拦截异常网址、空口令和重复登录字段', (tester) async {
    final state = _Sites();
    await _open(tester, state);
    final fields = find.byType(TextField);
    final button = find.text('验证并接入');
    await tester.enterText(fields.at(0), 'https://example.test?token=x');
    await _tap(tester, button);
    expect(state.probes, 0);
    await tester.enterText(fields.at(0), 'https://example.test');
    await tester.enterText(fields.at(2), '  ');
    await _tap(tester, button);
    expect(state.probes, 0);
    await tester.enterText(fields.at(2), 'fixture');
    await tester.enterText(fields.at(5), 'account');
    await _tap(tester, button);
    expect(state.probes, 0);
    expect(state.writes, 0);
  });

  testWidgets('验证失败时显示可信状态码，不回显任意服务端错误', (tester) async {
    final state = _Sites()..probeError = '验证未通过（HTTP 401）';
    await _open(tester, state);
    await _tap(tester, find.text('验证并接入'));
    expect(find.textContaining('HTTP 401'), findsOneWidget);
    state.probeError = 'unexpected private response';
    await _tap(tester, find.text('验证并接入'));
    expect(find.textContaining('private response'), findsNothing);
    expect(state.writes, 0);
    expect(find.text('demo'), findsOneWidget);
  });

  testWidgets('软键盘压缩可用高度后仍在原字段编辑，点击遮罩不丢输入', (tester) async {
    final state = _Sites();
    await _open(tester, state, width: 360);
    final input = find.byType(TextField).at(1);
    await tester.enterText(input, 'typing');
    final editable = find.descendant(
      of: input,
      matching: find.byType(EditableText),
    );
    expect(tester.widget<EditableText>(editable).focusNode.hasFocus, isTrue);
    await tester.binding.setSurfaceSize(const Size(360, 330));
    await tester.pumpAndSettle();
    expect(tester.widget<EditableText>(editable).focusNode.hasFocus, isTrue);
    await tester.tapAt(const Offset(4, 4));
    await tester.pumpAndSettle();
    expect(find.text('typing'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('在验证中取消，迟到的结果不触发接入', (tester) async {
    final state = _Sites()..wait = Completer<void>();
    await _open(tester, state);
    await tester.tap(find.text('验证并接入'));
    await tester.pump();
    await tester.tap(find.text('取消'));
    await tester.pump();
    state.wait!.complete();
    await tester.pumpAndSettle();
    expect(state.probes, 1);
    expect(state.writes, 0);
    expect(find.text('接入第一个系统'), findsOneWidget);
  });

  testWidgets('网站连接常用操作在桌面直接显示名称', (tester) async {
    final state = _Sites()
      ..sitesLoaded = true
      ..sites = [
        SiteSystem(id: 'one', name: 'Reports', baseUrl: 'https://example.test'),
      ];
    await _show(tester, state, const SitesSection());
    expect(find.text('测试连接'), findsOneWidget);
    expect(find.text('建团队'), findsOneWidget);
    expect(find.byTooltip('移除'), findsOneWidget);
  });
}
