import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/rooms_screen.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/task_run_models.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/extension_action_card.dart';
import 'package:pi_bot/widgets/extensions_section.dart';
import 'package:pi_bot/widgets/room_pending_banner.dart';
import 'package:pi_bot/widgets/task_run_card.dart';

final _action = {
  'id': "xa_${'a' * 64}",
  'extensionId': 'asset-library',
  'name': '素材库',
  'status': 'pending',
  'summary': '分享图片',
  'roomId': 'room1',
  'needsUser': true,
};
const _room = {'id': 'room1', 'name': '工作群', 'kind': 'group', 'botIds': <String>[]};

class _Mock extends Api {
  _Mock({this.error, String credential = 'fixture'}) : super('http://127.0.0.1:1', credential);
  final String? error;
  final reads = <String>[];
  List<Map<String, dynamic>> waiting = [_action];
  int total = 0;
  bool down = false;
  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    if (down) throw ApiException('服务端没有响应');
    reads.add(path);
    if (path == '/api/state') {
      return {'rooms': [_room], 'pendingConfirmationIds': [], 'extensionActions': waiting};
    }
    if (path == '/api/extensions') {
      return {'canManage': true, 'extensionActions': waiting, 'extensions': [
        {'id': 'asset-library', 'enabled': true, 'status': error == null ? 'running' : 'error', 'error': error,
          'logs': ['启动日志'], 'manifest': {'name': '素材库', 'settings': {'url': {'type':'string','title':'平台地址'}}}},
      ]};
    }
    if (!path.endsWith('/actions')) return {};
    final start = query!['before'] == null ? 0 : int.parse(query['before']!.substring(3), radix: 16);
    final end = (start + int.parse(query['limit']!)).clamp(0, total);
    return {'hasMore': end < total, 'actions': [
      for (var i = start + 1; i <= end; i++)
        {..._action, 'id': "xa_${i.toRadixString(16).padLeft(64, '0')}", 'status': 'done', 'needsUser': false},
    ]};
  }
}

Future<AppState> _page(WidgetTester tester, _Mock api, {String? id}) async {
  final state = AppState()..api = api;
  state.extensions.setSupported(true);
  await state.extensions.refresh();
  await tester.binding.setSurfaceSize(const Size(1000, 9000));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(state.dispose);
  addTearDown(() => tester.pumpWidget(const SizedBox()));
  await tester.pumpWidget(const SizedBox());
  await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: Scaffold(body: ExtensionsSection(initialId: id)))));
  await tester.pumpAndSettle();
  return state;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('状态快照、WS 和换服务端同步待处理和角标，没有加载聊天也能处理', () async {
    final state = AppState()..api = _Mock();
    addTearDown(state.dispose);
    state.extensions.setSupported(true);
    await state.refresh();
    final room = state.rooms.single;
    expect(state.badgeSummary.pendingApprovals, 1);
    expect(detectRoomPendingAction(state, room)?.summary, '分享图片');
    state.applyServerEvent({..._action, 't': 'extension.action', 'status': 'done', 'needsUser': false, 'unreadCount': 0});
    expect(state.badgeSummary.pendingApprovals, 0);
    expect(detectRoomPendingAction(state, room), isNull);
    state.applyServerEvent({..._action, 't': 'extension.action', 'unreadCount': 2});
    expect(room.unreadCount, 2);
    expect(state.extensions.waiting, hasLength(1));
    state.api = _Mock();
    expect(state.extensions.waiting, isEmpty);
    expect(state.extensions.supported, false);
  });

  test('连上只读一次扩展列表，就补齐等待清单和运行状态，不多拉整份状态', () async {
    final api = _Mock();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    state.applyServerEvent({'t': 'hello', 'rooms': [_room], 'capabilities': {'extensions': true}});
    await pumpEventQueue();
    expect(api.reads.where((p) => p.startsWith('/api/extensions')), ['/api/extensions']);
    expect(api.reads, isNot(contains('/api/state')));
    expect(state.badgeSummary.pendingApprovals, 1);
    expect(state.extensions.find('asset-library')?.status, 'running');
  });

  testWidgets('动作记录开着时第一条新动作就刷新，已经翻开的页不收回', (tester) async {
    final api = _Mock()..total = 120..waiting = [];
    final state = await _page(tester, api);
    final cards = find.byType(ExtensionActionCard, skipOffstage: false);
    expect(cards, findsNWidgets(50));
    await tester.tap(find.text('加载更多'));
    await tester.pumpAndSettle();
    expect(cards, findsNWidgets(100));
    final before = api.reads.length;
    state.applyServerEvent({..._action, 't': 'extension.action', 'status': 'done', 'needsUser': false});
    await tester.pumpAndSettle();
    expect(api.reads.length, before + 1);
    expect(cards, findsNWidgets(100));
  });

  testWidgets('点异常通知直接看到原因和日志，有待处理的动作时先看待处理', (tester) async {
    await _page(tester, _Mock(error: '缺少令牌')..waiting = [], id: 'asset-library');
    expect(find.textContaining('缺少令牌'), findsWidgets);
    expect(find.text('启动日志'), findsOneWidget);
    expect(find.text('没有待处理的动作'), findsNothing);
    await _page(tester, _Mock(), id: 'asset-library');
    expect(find.text('查看全部'), findsOneWidget);
    expect(find.text('启动日志'), findsNothing);
  });

  test('读取本机令牌文件更新 API，不重置同一数据目录；切到其他端口后旧页面失效', () async {
    final dir = await Directory.systemTemp.createTemp('ext-reconnect-');
    final tokenFile = File('${dir.path}/local-token');
    addTearDown(() async {
      if (await tokenFile.exists()) await tokenFile.delete();
      await dir.delete();
    });
    final state = AppState()
      ..localMode = true
      ..serverUrl = 'http://127.0.0.1:1'
      ..serverDataDir = dir.path
      ..localTokenDirsOverride = [dir.path];
    addTearDown(state.dispose);
    await tokenFile.writeAsString('one');
    expect(state.refreshLocalTokenFromDisk(), isTrue);
    state.extensions.setSupported(true);
    final previous = state.api;
    final epoch = state.extensions.epoch;
    await tokenFile.writeAsString('two');
    expect(state.refreshLocalTokenFromDisk(), isTrue);
    expect(state.api, isNot(same(previous)));
    expect(state.api!.token, 'two');
    expect(state.extensions.epoch, epoch);
    expect(state.extensions.supported, isTrue);
    state.api = Api('http://127.0.0.1:2', 'two');
    expect(state.extensions.supported, isFalse);
    state.api = previous;
    expect(state.extensions.epoch, greaterThan(epoch));
  });

  testWidgets('同一本机服务在重连、自动换令牌和刷新失败时，保留扩展页和未保存的表单', (tester) async {
    final state = AppState()..localMode = true..serverUrl = 'http://127.0.0.1:1'..token = 'fixture'..api = _Mock();
    addTearDown(state.dispose);
    await tester.binding.setSurfaceSize(const Size(1420, 1150));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    const hello = {'t':'hello', 'rooms':[_room], 'capabilities':{'extensions':true}};
    state.applyServerEvent(hello);
    await tester.pumpWidget(AppScope(state: state, child: MaterialApp(theme: PB.theme(), home: const SettingsScreen())));
    await tester.pumpAndSettle();
    final item = find.byKey(const ValueKey('settings.page.extensions'));
    await tester.ensureVisible(item);
    await tester.tap(item);
    await tester.pumpAndSettle();
    final field = find.byKey(const ValueKey('ext.setting.url'));
    await tester.ensureVisible(field);
    await tester.enterText(field, 'draft');
    final epoch = state.extensions.epoch;
    for (final credential in ['fixture', 'new']) {
      final api = _Mock(credential: credential);
      state.token = credential;
      state.api = api;
      await tester.pumpAndSettle();
      expect(find.byType(ExtensionsSection), findsOneWidget);
      expect(find.text('draft'), findsOneWidget);
      state.applyServerEvent(hello);
      await tester.pumpAndSettle();
      expect(find.text('draft'), findsOneWidget);
      expect(state.extensions.epoch, epoch);
      expect(api.reads, contains('/api/extensions'));
    }
    // 断线时点刷新读不到列表。只报错，不改成只读，也不收走正在填的内容。
    (state.api! as _Mock).down = true;
    await state.extensions.refresh();
    await tester.pumpAndSettle();
    expect(state.extensions.error, '服务端没有响应');
    expect(state.extensions.canManage, isTrue);
    expect(find.text('draft'), findsOneWidget);
    state.serverDataDir = 'different';
    state.api = _Mock();
    await tester.pumpAndSettle();
    expect(find.text('draft'), findsNothing);
    expect(state.extensions.supported, false);
    expect(state.extensions.epoch, greaterThan(epoch));
  });

  testWidgets('仅新服务端显示扩展页，切回旧服务端清除入口', (tester) async {
    final state = AppState()..api = _Mock();
    addTearDown(state.dispose);
    await tester.binding.setSurfaceSize(const Size(1320, 940));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(AppScope(state: state, child: MaterialApp(theme: PB.theme(),home: const SettingsScreen())));
    await tester.pump();
    final item = find.byKey(const ValueKey('settings.page.extensions'));
    expect(item, findsNothing);
    state.applyServerEvent({'t':'hello','rooms': [_room], 'capabilities':{'extensions':true}});
    await tester.pumpAndSettle();
    expect(item, findsOneWidget);
    await tester.ensureVisible(item);
    await tester.tap(item);
    await tester.pumpAndSettle();
    state.applyServerEvent({'t':'hello','rooms':[_room]});
    await tester.pumpAndSettle();
    expect(item, findsNothing);
    expect(state.extensions.supported, isFalse);
  });

  testWidgets('任务来源只来自扩展投影，任务卡和详情共用来源行', (tester) async {
    const data = {'id':'job','title':'核验素材','state':'running'};
    final task = TaskRun.fromJson({...data,'source':{'kind':'extension','name':'素材库','id':'asset-library'}});
    expect(TaskRun.fromJson({...data, 'source':{'kind':'sdk','name':'忽略'}}).extensionName, isNull);
    expect(TaskRun.fromJson({...data, 'source':{'kind':'extension','name':123}}).extensionName, isNull);
    final locale = LocaleController();
    addTearDown(locale.dispose);
    await tester.pumpWidget(L10n(controller: locale, child: MaterialApp(home: Scaffold(body: TaskRunCard(task: task)))));
    expect(find.textContaining('来自扩展：素材库'), findsOneWidget);
  });
  testWidgets('新版会话列表不展示给旧版的升级提示', (tester) async {
    final state = AppState()..api = _Mock();
    addTearDown(state.dispose);
    state.extensions.setSupported(true);
    state.rooms = [Room.fromJson({
      ..._room,
      'lastMessage': {
        'id': 'ext_${_action['id']}', 'roomId': 'room1',
        'authorName': '素材库', 'authorType': 'system', 'status': 'done',
        'text': '待批准：分享图片\n素材库\n请用新版 App，或在电脑的扩展页处理',
        'meta': {..._action, 'extensionActionId': _action['id']},
      },
    })];
    await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: RoomsScreen())));
    await tester.pump(const Duration(milliseconds: 200));
    expect(find.textContaining('分享图片'), findsOneWidget);
    expect(find.textContaining('请用新版 App'), findsNothing);
  });

  testWidgets('通知按服务身份打开会话或详情，切服后旧通知失效', (tester) async {
    final state = AppState()..serverUrl = 'http://one.invalid'..api = _Mock();
    addTearDown(state.dispose);
    final opened = <String>[];
    state.onOpenExtension = opened.add;
    state.extensions.setSupported(true);
    state.rooms = [Room.fromJson(_room)];
    state.applyServerEvent({..._action, 't': 'extension.action', 'unreadCount': 1});
    await tester.pump(const Duration(seconds: 4));
    final alert = state.activeMobileAlert.value!;
    expect(alert.urgent, true);
    state.requestRoom(alert.roomId);
    expect(state.takePendingRoom(), 'room1');
    final payload = state.extensionNotificationRoute('asset-library', null);
    state.requestRoom(payload);
    expect(opened, ['asset-library']);
    state.serverUrl = 'http://two.invalid';
    state.api = _Mock();
    state.extensions.setSupported(true);
    state.requestRoom(payload);
    expect(opened, ['asset-library']);
    expect(state.activeMobileAlert.value, isNull);
  });
}
