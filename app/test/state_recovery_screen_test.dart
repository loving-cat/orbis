// 数据文件用不了时的说明页：说清楚原因，能一键用备份恢复，处理好之后自己离开。
import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/main.dart' show OrbisThemedApplication;
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/migration_gate.dart';
import 'package:pi_bot/screens/state_recovery_screen.dart';
import 'package:pi_bot/server/health.dart';
import 'package:pi_bot/server/launcher.dart';
import 'package:pi_bot/server/state_problem.dart';

const _dataDir = '/srv/orbis/data';

class _Launcher extends LocalServerLauncher {
  _Launcher(Directory directory) : super(stateDir: directory);

  final commands = <List<String>>[];

  /// 这条命令什么时候结束、结果怎样，由用例决定。
  late Completer<({bool ok, String output, String error})> result;

  @override
  Future<({bool ok, String output, String error})> runCommand(
    List<String> args, {
    Duration timeout = const Duration(minutes: 10),
  }) {
    commands.add(args);
    result = Completer();
    return result.future;
  }
}

class _State extends AppState {
  _State(this.launcher);

  final _Launcher launcher;
  int rechecks = 0;

  /// 重新检查之后服务端给的状态；null = 还没有变化。
  MigrationStatus? next;

  @override
  LocalServerLauncher get serverLauncher => launcher;

  @override
  Future<bool> recheckMigration() async {
    rechecks++;
    migrationStatus = next ?? migrationStatus;
    return !migrationStatus.needed;
  }
}

void main() {
  late Directory temp;
  late _Launcher launcher;
  late _State state;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('orbis-recovery-');
    launcher = _Launcher(temp);
    state = _State(launcher)..localMode = true;
  });
  tearDown(() {
    state.dispose();
    temp.deleteSync(recursive: true);
  });

  Future<List<String>> show(
    WidgetTester tester, {
    String kind = 'damaged',
    DateTime? backupAt,
    String dataDir = _dataDir,
    String hint = '服务端的说明',
  }) async {
    state.migrationStatus = MigrationStatus(
      needed: true,
      problem: StateProblem(kind: kind, dataDir: dataDir, backupAt: backupAt, hint: hint),
    );
    final opened = <String>[];
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(home: StateRecoveryScreen(openDir: (dir) async => opened.add(dir))),
      ),
    );
    return opened;
  }

  final restore = find.text('用上次正常的备份');
  final retry = find.text('重试');
  bool enabled(WidgetTester tester, Finder label) => tester
      .widget<ButtonStyleButton>(find.ancestor(of: label, matching: find.bySubtype<ButtonStyleButton>()))
      .enabled;

  testWidgets('四种原因各说各的；认不出的新原因显示服务端给的说明', (tester) async {
    for (final (kind, words) in const [
      ('damaged', '坏了'),
      ('missing', '不见了'),
      ('newer', '更新到最新版'),
      ('locked', '占用'),
      ('something-new', '服务端的说明'),
    ]) {
      await show(tester, kind: kind);
      expect(find.textContaining(words), findsOneWidget, reason: kind);
    }
  });

  testWidgets('有备份：写明是什么时候的，点一下就恢复，处理期间不能重复点', (tester) async {
    await show(tester, backupAt: DateTime(2026, 12, 22, 9, 5, 7));
    expect(find.text('2026-12-22 09:05'), findsOneWidget);
    expect(find.textContaining('聊天记录不受影响'), findsOneWidget);

    await tester.tap(restore);
    await tester.pump();
    expect(launcher.commands, [
      ['restore-state', '--data', _dataDir],
    ]);
    expect(find.text('正在恢复…'), findsOneWidget);
    expect(enabled(tester, restore), isFalse);
    expect(enabled(tester, retry), isFalse);
    expect(state.rechecks, 0, reason: '没恢复完不能重启服务端');

    launcher.result.complete((ok: true, output: '✓', error: ''));
    await tester.pump();
    await tester.pump();
    expect(state.rechecks, 1);
    expect(find.text('已经恢复，正在接着启动…'), findsOneWidget);
    expect(enabled(tester, retry), isTrue, reason: '服务端不是这个 App 拉起来的时候，要留条路');
  });

  testWidgets('文件没坏（被占用、更新的版本写的）：备份是最后的办法，不当主按钮', (tester) async {
    for (final (kind, primary) in const [('damaged', true), ('missing', true), ('newer', false), ('locked', false)]) {
      await show(tester, kind: kind, backupAt: DateTime(2026, 12, 22));
      expect(find.ancestor(of: restore, matching: find.byType(FilledButton)), primary ? findsOneWidget : findsNothing, reason: kind);
    }
  });

  testWidgets('恢复失败：显示原因，按钮放开，不去重启服务端', (tester) async {
    await show(tester, backupAt: DateTime(2026, 12, 22));
    await tester.tap(restore);
    launcher.result.complete((ok: false, output: '', error: '✗ 恢复没有完成：磁盘满了'));
    await tester.pump();
    await tester.pump();
    expect(find.textContaining('磁盘满了'), findsOneWidget);
    expect(state.rechecks, 0);
    expect(enabled(tester, restore), isTrue);
  });

  testWidgets('没有备份：不给恢复按钮，说清楚还能怎么办', (tester) async {
    final opened = await show(tester, kind: 'missing');
    expect(restore, findsNothing);
    expect(find.textContaining('放回数据目录'), findsOneWidget);
    await tester.tap(find.text('打开数据目录'));
    expect(opened, [_dataDir]);
  });

  testWidgets('重试：还是不行就说一声；好了就离开这一页', (tester) async {
    await show(tester, kind: 'locked');
    await tester.tap(retry);
    await tester.pump();
    expect(find.textContaining('还是用不了'), findsOneWidget);

    state.next = MigrationStatus.none;
    await tester.tap(retry);
    await tester.pump();
    expect(find.textContaining('还是用不了'), findsNothing);
    expect(state.migrationNeeded, isFalse);
  });

  testWidgets('不在本机：只有说明和重试，没有目录、恢复这些点了也没用的东西', (tester) async {
    state.localMode = false;
    await show(tester, kind: 'damaged', dataDir: '', backupAt: DateTime(2026));
    expect(restore, findsNothing);
    expect(find.text('打开数据目录'), findsNothing);
    expect(retry, findsOneWidget);
  });

  testWidgets('App 首页：数据文件用不了走这一页，要迁移的还是走迁移页', (tester) async {
    final locale = LocaleController();
    addTearDown(locale.dispose);
    Future<void> home(MigrationStatus status) async {
      state
        ..ready = true
        ..migrationStatus = status;
      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: locale,
            child: OrbisThemedApplication(key: UniqueKey(), navigatorKey: GlobalKey<NavigatorState>()),
          ),
        ),
      );
      await tester.pump();
    }

    await home(const MigrationStatus(needed: true, problem: StateProblem(kind: 'damaged', dataDir: _dataDir)));
    expect(find.byType(StateRecoveryScreen), findsOneWidget);
    await home(const MigrationStatus(needed: true, legacyDataDir: '/old', targetDataDir: '/new'));
    expect(find.byType(MigrationGateScreen), findsOneWidget);
  });
}
