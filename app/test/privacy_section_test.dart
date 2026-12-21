import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/privacy_section.dart';
import 'package:pi_bot/widgets/settings_style.dart';

class _State extends AppState {
  int reads = 0;
  final writes = <Map<String, dynamic>>[];
  Completer<String?>? gate;
  @override
  Future<void> loadDesktopSettings() async => reads++;

  @override
  Future<String?> setDesktopSettings(Map<String, dynamic> patch) async {
    writes.add(Map.of(patch));
    final error = await gate?.future;
    if (error == null) {
      desktopSettings = {...desktopSettings, ...patch};
      notifyListeners();
    }
    return error;
  }
}

typedef _Json = Map<String, dynamic>;

class _Delayed extends Api {
  _Delayed() : super('https://fixture.invalid', null);
  final reads = <Completer<_Json>>[];
  final writes = <Completer<_Json>>[];
  @override
  Future<_Json> get(String path, {Map<String, String>? query}) {
    expect(path, '/api/desktop-settings');
    return (reads..add(Completer<_Json>())).last.future;
  }

  @override
  Future<_Json> patch(String path, _Json body) {
    expect(path, '/api/desktop-settings');
    return (writes..add(Completer<_Json>())).last.future;
  }
}

void main() {
  Finder key(String name) => find.byKey(ValueKey('privacy.$name'));

  Future<_State> mount(
    WidgetTester t, {
    Map<String, dynamic> settings = const {'privacyMasking': false},
    double width = 1024,
    AppLanguage language = AppLanguage.zh,
    double scale = 1,
  }) async {
    final state = _State()..desktopSettings = settings;
    final locale = LocaleController(initial: language);
    addTearDown(state.dispose);
    addTearDown(locale.dispose);
    await t.binding.setSurfaceSize(Size(width, 1050));
    addTearDown(() => t.binding.setSurfaceSize(null));
    await t.pumpWidget(
      AppScope(
        state: state,
        child: L10n(
          controller: locale,
          child: MaterialApp(
            theme: PB.theme(),
            home: Builder(
              builder: (context) => Theme(
                data: SettingsStyle.theme(context),
                child: MediaQuery(
                  data: MediaQuery.of(context)
                      .copyWith(textScaler: TextScaler.linear(scale)),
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
      ),
    );
    await t.pumpAndSettle();
    return state;
  }

  Future<void> click(WidgetTester t, String name) async {
    await t.ensureVisible(key(name));
    await t.tap(key(name));
    await t.pump();
    await t.pump(const Duration(milliseconds: 400));
  }

  testWidgets('脱敏默认关闭，联系方式保留默认选择，但必须先开总开关', (t) async {
    final state = await mount(t);
    SettingsToggleRow row(String name) =>
        t.widget<SettingsToggleRow>(key(name));
    expect(state.reads, 1);
    expect(row('masking').value, isFalse);
    expect(row('personal').value, isTrue);
    expect(row('personal').onChanged, isNull);
    await click(t, 'masking');
    expect(row('masking').value, isTrue);
    await click(t, 'personal');
    expect(row('personal').value, isFalse);
    await click(t, 'masking');
    expect(row('personal').onChanged, isNull);
    expect(row('personal').value, isFalse);
    expect(state.writes, [
      {'privacyMasking': true},
      {'privacyPersonal': false},
      {'privacyMasking': false},
    ]);
  });

  testWidgets('未提供布尔类型脱敏能力的服务端不能写入，演示仍可使用', (t) async {
    final state = await mount(t, settings: {});
    for (final value in [null, 'false', 1]) {
      state.desktopSettings = {if (value != null) 'privacyMasking': value};
      state.notifyListeners();
      await t.pump();
      expect(key('unsupported'), findsOneWidget);
      expect(t.widget<SettingsToggleRow>(key('masking')).onChanged, isNull);
      expect(t.widget<SettingsToggleRow>(key('personal')).onChanged, isNull);
    }
    await click(t, 'step.2');
    expect(key('sample.masked'), findsOneWidget);
    expect(state.writes, isEmpty);
  });

  testWidgets('保存途中锁定两个开关，失败后保留原值且可重试', (t) async {
    final state = await mount(
      t,
      settings: {'privacyMasking': true, 'privacyPersonal': true},
    );
    state.gate = Completer<String?>();
    await click(t, 'personal');
    expect(t.widget<SettingsToggleRow>(key('masking')).onChanged, isNull);
    expect(t.widget<SettingsToggleRow>(key('personal')).onChanged, isNull);
    await click(t, 'masking');
    expect(state.writes, hasLength(1));
    state.gate!.complete('fixture failure');
    await t.pumpAndSettle();
    expect(key('failed'), findsOneWidget);
    expect(t.widget<SettingsToggleRow>(key('personal')).value, isTrue);
    state.gate = null;
    await click(t, 'personal');
    expect(key('failed'), findsNothing);
    expect(t.widget<SettingsToggleRow>(key('personal')).value, isFalse);
  });

  testWidgets('快速往返不同演示步骤不会同时露出前一页账号', (t) async {
    final state = await mount(t);
    for (final index in [2, 0, 2, 0, 2]) {
      await t.tap(key('step.$index'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 12));
      expect(t.takeException(), isNull);
    }
    expect(find.text('demo-only'), findsNothing);
    expect(find.text('[PASSWORD_1]'), findsOneWidget);
    expect(state.writes, isEmpty);
  });

  testWidgets('演示仅在模型侧替换邮箱，切换对照和播放都不修改真实设置', (t) async {
    final state = await mount(t);
    expect(key('sample.original'), findsOneWidget);
    expect(find.text('demo-only'), findsOneWidget);
    await click(t, 'step.2');
    expect(find.text('[PASSWORD_1]'), findsOneWidget);
    expect(find.text('[EMAIL_1]'), findsOneWidget);
    expect(find.text('demo-only'), findsNothing);
    expect(key('sample.masked'), findsOneWidget);
    expect(
      find.textContaining('rui@example.com', findRichText: true),
      findsNothing,
    );
    await click(t, 'demo.off');
    expect(key('sample.original'), findsOneWidget);
    expect(
      find.textContaining('rui@example.com', findRichText: true),
      findsOneWidget,
    );
    await click(t, 'demo.on');
    await click(t, 'step.3');
    expect(key('sample.masked'), findsOneWidget);
    await click(t, 'step.4');
    expect(key('sample.original'), findsOneWidget);
    expect(find.text('[PASSWORD_1]'), findsOneWidget);
    expect(find.text('demo-only'), findsNothing);
    expect(find.text('rui@example.com'), findsOneWidget);
    await click(t, 'replay');
    expect(key('pause'), findsOneWidget);
    await t.pump(const Duration(seconds: 3));
    await click(t, 'pause');
    expect(key('sample.masked'), findsOneWidget);
    await t.pump(const Duration(seconds: 12));
    expect(key('sample.masked'), findsOneWidget);
    await click(t, 'play');
    await t.pump(const Duration(seconds: 16));
    await t.pumpAndSettle();
    expect(key('sample.original'), findsOneWidget);
    expect(key('replay'), findsOneWidget);
    expect(state.desktopSettings, {'privacyMasking': false});
    expect(state.reads, 1);
    expect(state.writes, isEmpty);
  });

  for (final language in AppLanguage.values) {
    testWidgets('窄屏大字号可逐步演示，离开后取消播放 ${language.name}', (t) async {
      await mount(t, language: language, width: 320, scale: 1.4);
      expect(
        find.text(language == AppLanguage.zh ? '隐私保护' : 'Privacy'),
        findsOneWidget,
      );
      for (int i = 0; i < 5; i++) {
        await click(t, 'step.$i');
        expect(t.takeException(), isNull);
        expect(find.textContaining('privacy.'), findsNothing);
      }
      await click(t, 'replay');
      await t.pumpWidget(const SizedBox.shrink());
      await t.pump(const Duration(seconds: 10));
      expect(t.takeException(), isNull);
    });
  }

  const on = {'privacyMasking': true, 'privacyPersonal': true};
  const off = {'privacyMasking': false, 'privacyPersonal': true};
  const old = {
    'trustPhantomInput': true,
    'awayAfterMs': 0,
    'allowLocalApproval': false,
  };

  testWidgets('页面切服立即禁用旧开关并读取新服务，迟到的保存结果不改新页面', (t) async {
    final a = _Delayed();
    final b = _Delayed();
    final state = AppState()..api = a;
    addTearDown(state.dispose);
    await t.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(
          home: Scaffold(body: SingleChildScrollView(child: PrivacySection())),
        ),
      ),
    );
    a.reads.single.complete({
      'settings': on,
      'environment': {'syntheticSource': true},
    });
    await t.pumpAndSettle();
    expect(t.widget<SettingsToggleRow>(key('masking')).value, isTrue);
    await click(t, 'personal');
    expect(a.writes, hasLength(1));
    state.api = b;
    expect(state.desktopSettings.containsKey('privacyMasking'), isFalse);
    expect(state.desktopEnvironment, isNull);
    await t.pump();
    await t.pump();
    b.reads.single.complete({'settings': old});
    await t.pumpAndSettle();
    a.writes.single.complete({
      'settings': {...on, 'privacyPersonal': false},
    });
    await t.pumpAndSettle();
    expect(state.desktopSettings, old);
    expect(key('unsupported'), findsOneWidget);
    expect(key('failed'), findsNothing);
    expect(t.widget<SettingsToggleRow>(key('masking')).onChanged, isNull);
  });

  test('切换服务后忽略上次连接的读取结果和请求异常', () async {
    final a = _Delayed();
    final state = AppState()..api = a;
    addTearDown(state.dispose);
    final read = state.loadDesktopSettings();
    final write = state.setDesktopSettings(on);
    state.api = _Delayed();
    a.reads.single.complete({'settings': on});
    a.writes.single.completeError(StateError('old response'));
    await read;
    expect(await write, isNot(contains('old response')));
    expect(state.desktopSettings.containsKey('privacyMasking'), isFalse);
    expect(state.lastError, isNull);
  });

  test('较早的 GET 不得覆盖新读、写确认或实时推送', () async {
    final api = _Delayed();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final first = state.loadDesktopSettings();
    final second = state.loadDesktopSettings();
    api.reads.last.complete({'settings': off});
    await second;
    api.reads.first.complete({'settings': on});
    await first;
    expect(state.desktopSettings, off);
    final stale = state.loadDesktopSettings();
    final save = state.setDesktopSettings({'privacyMasking': true});
    api.writes.single.complete({'settings': on});
    expect(await save, isNull);
    api.reads.last.complete({'settings': off});
    await stale;
    expect(state.desktopSettings, on);
    final slow = state.loadDesktopSettings();
    state.applyServerEvent({'t': 'desktop.settings', 'settings': off});
    api.reads.last.complete({'settings': on});
    await slow;
    expect(state.desktopSettings, off);
  });

  test('同源推送可确认写入，更新的推送优先于延迟的保存回执', () async {
    final api = _Delayed();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final first = state.setDesktopSettings(on);
    state.applyServerEvent({'t': 'desktop.settings', 'settings': on});
    api.writes.single.complete({'settings': on});
    expect(await first, isNull);
    final second = state.setDesktopSettings(off);
    state.applyServerEvent({'t': 'desktop.settings', 'settings': off});
    state.applyServerEvent({'t': 'desktop.settings', 'settings': on});
    api.writes.last.complete({'settings': off});
    expect(await second, isNotNull);
    expect(state.desktopSettings, on);
  });

  test('缺字段、类型错误和未确认值都不能伪装成保存成功', () async {
    final api = _Delayed();
    final state = AppState()
      ..api = api
      ..desktopSettings = off;
    addTearDown(state.dispose);
    for (final response in <_Json>[
      {'settings': old},
      {
        'settings': {'privacyMasking': 'true'},
      },
      {'settings': off},
      {'ok': false, 'settings': on},
    ]) {
      final save = state.setDesktopSettings({'privacyMasking': true});
      api.writes.last.complete(response);
      expect(await save, isNotNull);
      expect(state.desktopSettings, off);
    }
    final personal = state.setDesktopSettings({'privacyPersonal': true});
    api.writes.last.complete({
      'settings': {'privacyMasking': true},
    });
    expect(await personal, isNotNull);
    expect(state.desktopSettings, off);
  });

  test('保存已发出时，之前的读请求即使先返回也不能覆盖页面', () async {
    final api = _Delayed();
    final state = AppState()
      ..api = api
      ..desktopSettings = off;
    addTearDown(state.dispose);
    final read = state.loadDesktopSettings();
    final save = state.setDesktopSettings({'privacyMasking': true});
    api.reads.single.complete({'settings': on});
    await read;
    expect(state.desktopSettings, off);
    api.writes.single.completeError(StateError('fixture failure'));
    expect(await save, isNotNull);
    expect(state.desktopSettings, off);
  });

  test('旧服务的完整桌面配置仍支持读写，保留本机权限和环境诊断', () async {
    final api = _Delayed();
    final state = AppState()
      ..api = api
      ..desktopSettings = on;
    addTearDown(state.dispose);
    final read = state.loadDesktopSettings();
    api.reads.single.complete({
      'settings': old,
      'environment': {'syntheticSource': true},
    });
    await read;
    expect(state.desktopSettings, old);
    expect(state.desktopEnvironment?['syntheticSource'], isTrue);
    final save = state.setDesktopSettings({'awayAfterMs': 5400000});
    api.writes.single.complete({
      'settings': {...old, 'awayAfterMs': 3600000},
    });
    expect(await save, isNull);
    expect(state.desktopSettings['awayAfterMs'], 3600000);
    expect(state.desktopSettings['allowLocalApproval'], isFalse);
    expect(state.desktopSettings.containsKey('privacyMasking'), isFalse);
  });

  test('销毁后拒收迟到的读写结果，也不再发新请求', () async {
    final api = _Delayed();
    final state = AppState()
      ..api = api
      ..desktopSettings = off;
    final read = state.loadDesktopSettings();
    final write = state.setDesktopSettings(on);
    state.dispose();
    api.reads.single.complete({'settings': on});
    api.writes.single.complete({'settings': on});
    await read;
    expect(await write, isNotNull);
    expect(state.desktopSettings, off);
    await state.loadDesktopSettings();
    expect(await state.setDesktopSettings(on), isNotNull);
    expect(api.reads, hasLength(1));
    expect(api.writes, hasLength(1));
  });
}
