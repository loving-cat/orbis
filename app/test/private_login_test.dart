import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/privacy_section.dart';
import 'package:pi_bot/widgets/settings_navigation.dart';
import 'package:pi_bot/widgets/settings_panel.dart';
import 'package:pi_bot/widgets/settings_style.dart';

const _url = 'https://signin.example.com/login';
const _form = {
  'botId': 'b_alpha',
  'url': _url,
  'account': 'tester@example.invalid',
  'password': ' two words ',
};

const _receipt = {'ok': true, 'roomId': 'dm_alpha', 'messageId': 'm_login'};

class _Client extends Api {
  _Client([String url = 'http://127.0.0.1:8787']) : super(url, 'fixture');
  bool? transport = true;
  Map<String, dynamic> settings = {
    'privacyMasking': true,
    'privateLoginAvailable': true,
  };

  @override
  Future<Map<String, dynamic>> get(
    String path, {
    Map<String, String>? query,
  }) async {
    expect(path, '/api/desktop-settings');
    return {
      'settings': settings,
      if (transport != null) 'privateLoginTransportAllowed': transport,
    };
  }

  final writes = <Map<String, String>>[];
  Completer<String?>? result;

  @override
  Future<String?> requestPrivateLogin(
    Map<String, String> body, {
    required bool Function() current,
  }) async {
    expect(current(), isTrue);
    writes.add(Map.of(body));
    return result == null ? 'dm_alpha' : result!.future;
  }
}

void main() {
  final open = find.byKey(const ValueKey('privateLogin.open'));
  Finder field(String key) => find.byKey(ValueKey('privateLogin.$key'));
  Future<void> tap(WidgetTester t, Finder node) async {
    await t.ensureVisible(node);
    await t.pumpAndSettle();
    await t.tap(node);
    await t.pumpAndSettle();
  }

  Future<AppState> show(
    WidgetTester t,
    _Client client, {
    double width = 980,
    AppLanguage language = AppLanguage.zh,
    double scale = 1,
  }) async {
    final state = AppState()
      ..api = client
      ..bots = [
        Bot(id: 'b_alpha', name: 'Alpha', role: 'main'),
        Bot(id: 'b_beta', name: 'Bravo'),
        Bot(id: 'disabled', name: 'Disabled', enabled: false),
        Bot(id: 'clone', name: 'Clone', role: 'clone'),
      ]
      ..rooms = [
        Room(id: 'dm_alpha', name: 'Alpha', kind: 'dm', botIds: ['b_alpha']),
      ];
    addTearDown(state.dispose);
    final locale = LocaleController(initial: language);
    addTearDown(locale.dispose);
    await t.binding.setSurfaceSize(Size(width, 960));
    addTearDown(() => t.binding.setSurfaceSize(null));
    await t.pumpWidget(
      AppScope(
        state: state,
        child: L10n(
          controller: locale,
          child: MaterialApp(
            theme: PB.theme(),
            builder: (ctx, child) => MediaQuery(
              data: MediaQuery.of(ctx)
                  .copyWith(textScaler: TextScaler.linear(scale)),
              child: child!,
            ),
            home: Builder(
              builder: (ctx) => Theme(
                data: SettingsStyle.theme(ctx),
                child: const Scaffold(
                  body: SingleChildScrollView(
                    child: SettingsStyle(
                      primary: true,
                      child: PrivacySection(),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    await t.pumpAndSettle();
    return state;
  }

  Future<void> fill(WidgetTester t) async {
    await tap(t, open);
    await tap(t, field('bot'));
    expect(find.text('Disabled'), findsNothing);
    expect(find.text('Clone'), findsNothing);
    expect(find.textContaining('Bravo'), findsWidgets);
    await tap(t, find.textContaining('Alpha').last);
    for (final key in ['url', 'account', 'password']) {
      await t.enterText(field(key), _form[key]!);
    }
    await t.pumpAndSettle();
    expect(t.widget<TextField>(field('password')).obscureText, isTrue);
  }

  testWidgets('未开启、旧服、能力类型无效和远程 HTTP 均不可打开登录表单', (t) async {
    final client = _Client()..settings['privacyMasking'] = false;
    final state = await show(t, client);
    for (final next in [
      client,
      _Client()..settings.remove('privateLoginAvailable'),
      _Client()..settings['privateLoginAvailable'] = 'true',
      _Client('http://10.3.2.1:8787'),
      _Client('http://127.0.0.1.example.com'),
    ]) {
      state.api = next;
      await t.pumpAndSettle();
      expect(t.widget<SettingsAction>(open).onPressed, isNull);
      expect(next.writes, isEmpty);
    }
    state.api = _Client('https://orbis.example.org:8443');
    await t.pumpAndSettle();
    expect(t.widget<SettingsAction>(open).onPressed, isNotNull);
  });

  testWidgets('中转与未知连接一律禁用，连接改变后重新获取许可', (t) async {
    final state = await show(t, _Client('https://relay.example.org/tunnel/site'));
    expect(t.widget<SettingsAction>(open).onPressed, isNull);
    for (final transport in [false, null, true]) {
      final next = _Client('https://orbis.example.org')..transport = transport;
      state.api = next;
      await t.pumpAndSettle();
      expect(t.widget<SettingsAction>(open).onPressed, transport == true ? isNotNull : isNull);
      expect(next.writes, isEmpty);
    }
  });

  testWidgets('只读策略不能发起登录，显示实际接收凭据的服务端', (t) async {
    final client = _Client('https://orbis.example.org:8443');
    final state = await show(t, client);
    await tap(t, open);
    expect(find.textContaining('orbis.example.org:8443'), findsOneWidget);
    state.policy = {'dangerous': 'deny'};
    await state.loadDesktopSettings();
    await t.pumpAndSettle();
    expect(field('submit'), findsNothing);
    expect(t.widget<SettingsAction>(open).onPressed, isNull);
    expect(client.writes, isEmpty);
  });

  testWidgets('只让指定 Bot 收到按次确认，密码保留空格且不回显，可直接跳转私聊', (t) async {
    final client = _Client();
    final state = await show(t, client);
    await fill(t);
    await tap(t, field('submit'));
    expect(client.writes, [_form]);
    expect(field('password'), findsNothing);
    expect(find.textContaining('5 分钟'), findsOneWidget);
    expect(find.textContaining(_form['password']!), findsNothing);
    await tap(t, field('room'));
    expect(state.takePendingRoom(), 'dm_alpha');
    expect(client.writes, hasLength(1));
  });

  testWidgets('拒绝含账号、片段、查询、私网、IP 和非 HTTPS 的登录页', (t) async {
    final client = _Client();
    await show(t, client);
    await fill(t);
    for (final url in [
      'http://example.com',
      'https://user@example.invalid',
      'https://localhost/login',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://example.com/?token=x',
      'https://example.com/#/signin',
      'https://example.com/\\other',
    ]) {
      await t.enterText(field('url'), url);
      await tap(t, field('submit'));
      expect(client.writes, isEmpty);
      expect(field('error'), findsOneWidget);
    }
  });

  testWidgets('忙时只能发一笔，失败不回显服务端原文，重试需要重填密码', (t) async {
    final client = _Client()..result = Completer<String?>();
    await show(t, client);
    await fill(t);
    await t.tap(field('submit'));
    await t.tap(field('submit'));
    await t.pump();
    expect(client.writes, hasLength(1));
    client.result!.completeError(Exception(_form['password']));
    await t.pumpAndSettle();
    expect(field('error'), findsOneWidget);
    expect(find.textContaining(_form['password']!), findsNothing);
    expect(t.widget<TextField>(field('password')).controller!.text, isEmpty);
    await tap(t, field('submit'));
    expect(client.writes, hasLength(1));
    await tap(t, field('cancel'));
    await tap(t, open);
    expect(t.widget<TextField>(field('account')).controller!.text, isEmpty);
    expect(t.widget<TextField>(field('password')).controller!.text, isEmpty);
  });

  testWidgets('切服或撤销脱敏能力即卸载表单，迟到结果不触发跳转', (t) async {
    final client = _Client()..result = Completer<String?>();
    final state = await show(t, client);
    await fill(t);
    await t.tap(field('submit'));
    await t.pump();
    final other = _Client();
    state.api = other;
    await t.pumpAndSettle();
    client.result!.complete('dm_alpha');
    await t.pumpAndSettle();
    expect(field('password'), findsNothing);
    expect(field('room'), findsNothing);
    expect(state.takePendingRoom(), isNull);
    expect(other.writes, isEmpty);
    await fill(t);
    other.settings['privacyMasking'] = false;
    await state.loadDesktopSettings();
    await t.pumpAndSettle();
    expect(field('password'), findsNothing);
    expect(t.takeException(), isNull);
  });

  testWidgets('网站登录演示从临时保存到专用提交，全程离线且不显示口令', (t) async {
    final client = _Client();
    await show(t, client);
    await tap(t, field('demo'));
    expect(find.byKey(const ValueKey('privacy.demo.off')), findsNothing);
    for (final step in [0, 1, 2, 3, 4]) {
      await tap(t, find.byKey(ValueKey('privacy.step.$step')));
      expect(find.text('demo-only'), findsNothing);
      expect(find.textContaining('privacy.'), findsNothing);
      if (step == 2) {
        expect(find.textContaining('login_demo'), findsOneWidget);
        expect(find.textContaining('rui@example.com'), findsNothing);
      }
      if (step == 3) expect(find.textContaining('私聊确认'), findsWidgets);
    }
    await tap(t, find.byKey(const ValueKey('privacy.demo.chat')));
    expect(find.text('demo-only'), findsOneWidget);
    expect(client.writes, isEmpty);
  });

  test('登录页不能含路径跳转、歧义编码、内网主机或无效端口', () {
    for (final u in [
      'https://user@example.invalid',
      'https://example.com/#/a',
      'https://foo.internal/login',
      'https://foo.example.org/../bad',
      'https://example.com/abc/%2e%2e/b',
      'https://example.org/%2fa',
      'https://example.org:99999/login',
    ]) {
      expect(validPrivateLoginUrl(u), isFalse, reason: u);
    }
    expect(validPrivateLoginUrl(_url), isTrue);
  });

  for (final language in AppLanguage.values) {
    testWidgets('窄屏大字号表单可滚动，演示无需发请求 ${language.name}', (t) async {
      final client = _Client();
      await show(t, client, width: 320, scale: 1.35, language: language);
      expect(
        SettingsPage.privacy.matches(
          language == AppLanguage.zh ? '网站登录' : 'website',
          AppStrings(language),
        ),
        isTrue,
      );
      await tap(t, open);
      expect(find.textContaining('privateLogin.'), findsNothing);
      expect(
        find.textContaining(
          language == AppLanguage.zh ? '验证码' : 'verification',
        ),
        findsOneWidget,
      );
      await tap(t, field('cancel'));
      expect(client.writes, isEmpty);
      expect(t.takeException(), isNull);
    });
  }

  test('实际 HTTP 客户端仅向指定服务提交一次，带 policy nonce、禁止重定向并严格校验回执', () async {
    final api = Api('https://server.example.invalid', 'fixture');
    final calls = <http.Request>[];
    var status = 200;
    var receipt = Map<String, dynamic>.of(_receipt);
    await http.runWithClient(
      () async {
        Future<String?> submit({bool active = true}) =>
            api.requestPrivateLogin(_form, current: () => active);
        expect(await submit(), 'dm_alpha');
        expect(calls.map((r) => r.url.path), [
          '/api/local-nonce',
          '/api/private-login',
        ]);
        expect(calls.every((r) => !r.followRedirects), isTrue);
        expect(jsonDecode(calls.first.body), {
          'purpose': 'policy',
          'privateLogin': {'botId': 'b_alpha', 'url': 'https://signin.example.com'},
        });
        expect(calls.last.headers[Api.nonceHeader], 'single');
        expect(jsonDecode(calls.last.body), _form);
        expect(calls.last.headers[Api.clientHeader], Api.clientHeaderValue);
        status = 307;
        expect(await submit(), isNull);
        status = 200;
        receipt['messageId'] = false;
        expect(await submit(), isNull);
        expect(await submit(active: false), isNull);
      },
      () => MockClient((req) async {
        calls.add(req);
        if (req.url.path == '/api/local-nonce')
          return http.Response('{"nonce":"single","privateLoginAllowed":true}', 200);
        return http.Response(jsonEncode(receipt), status);
      }),
    );
  });

  test('一次性授权返回前切服，或校验失败，均不发送密码', () async {
    var current = true;
    final seen = <String>[];
    await http.runWithClient(
      () async {
        for (final url in [
          'http://remote.invalid:8787',
          'https://user@server.invalid',
          'https://server.invalid',
        ]) {
          final result = await Api(
            url,
            'fixture',
          ).requestPrivateLogin(_form, current: () => current);
          expect(result, isNull);
        }
      },
      () => MockClient((req) async {
        seen.add(req.url.path);
        current = false;
        return http.Response('{"nonce":"single"}', 200);
      }),
    );
    expect(seen, ['/api/local-nonce']);
  });

  test('拒绝中转、未获网络授权和旧版预检，口令不会进入申请', () async {
    final api = Api('https://server.example.invalid', 'fixture');
    final sent = <http.Request>[];
    var code = 'LOGIN_TRANSPORT';
    await http.runWithClient(
      () async {
        for (final error in ['LOGIN_TRANSPORT', 'LOGIN_NETWORK']) {
          code = error;
          await expectLater(
            api.requestPrivateLogin(_form, current: () => true),
            throwsA(predicate((e) => e.toString() == error)),
          );
        }
        code = 'old';
        expect(await api.requestPrivateLogin(_form, current: () => true), isNull);
        expect(sent, hasLength(3));
        for (final r in sent) {
          expect(r.url.path, '/api/local-nonce');
          expect(r.body, isNot(contains(_form['account']!)));
          expect(r.body, isNot(contains('two words')));
        }
      },
      () => MockClient((req) async {
        sent.add(req);
        if (code == 'old') return http.Response('{"nonce":"legacy"}', 200);
        return http.Response(jsonEncode({'code': code, 'error': 'unsafe'}), 403);
      }),
    );
  });

  test('原有策略与 MCP 路由各自保留授权目的、方法和对应的 nonce', () async {
    final paths = <String>[];
    final api = Api('https://server.example.invalid', 'fixture');
    await http.runWithClient(
      () async {
        await api.patchPolicy({'dangerous': 'ask'});
        await api.addMcpServer({'name': 'test'});
      },
      () => MockClient((req) async {
        if (req.url.path == '/api/local-nonce') {
          final purpose = jsonDecode(req.body)['purpose'];
          paths.add('nonce:$purpose');
          return http.Response(jsonEncode({'nonce': 'once-$purpose'}), 200);
        }
        paths.add(
          '${req.method} ${req.url.path} ${req.headers[Api.nonceHeader]}',
        );
        return http.Response('{"ok":true}', 200);
      }),
    );
    expect(paths, [
      'nonce:policy',
      'PATCH /api/policy once-policy',
      'nonce:mcp',
      'POST /api/mcp once-mcp',
    ]);
  });
}
