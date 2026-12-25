// 切换空间：先确认再切、只认最后一次、草稿和迟到的回包各归各的空间，
// 连不上时分得清是空间的事还是整台主机的事（SPEC-2.2-SPACES 第 5 节，S13、S14）。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/error_text.dart';
import 'package:pi_bot/l10n/app_strings.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/request_outbox.dart';
import 'package:pi_bot/spaces_models.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/space_host.dart';

class _App extends SpaceApp {
  final box = _Outbox();
  @override
  RequestOutbox get outbox => box;
}

/// 发送记录写到一半停住。
class _Outbox extends RequestOutbox {
  Completer<void>? gate;
  @override
  Future<void> remember({
    required String requestId, required String roomId, required String text, required String mode,
    required List<String> attachmentIds, required String serverIdentity, String? askId, Object? privacyMasking,
  }) async {
    await super.remember(
      requestId: requestId, roomId: roomId, text: text, mode: mode, attachmentIds: attachmentIds,
      serverIdentity: serverIdentity, askId: askId, privacyMasking: privacyMasking,
    );
    await gate?.future;
  }
}

/// 请求停在半路，切走以后才有结果。
class _Slow extends Api {
  _Slow() : super(host, 'token');
  final gate = Completer<void>();
  int calls = 0;
  Future<Map<String, dynamic>> _reply() async {
    calls++;
    await gate.future;
    return {
      'tasks': [{'id': 'old', 'title': 'old'}],
      'automations': [{'id': 'old'}],
      'bot': {'id': 'old', 'name': 'old'},
      'room': {'id': 'dm_chief', 'name': 'old', 'kind': 'dm'},
      'reactions': {'👍': ['user']},
      'probe': {'ok': true},
      'requests': [], 'devices': [{'id': 'old'}],
      'id': 'old', 'name': 'old.txt', 'revoked': true,
    };
  }

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) => _reply();
  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body, String? channel]) => _reply();
  @override
  Future<Map<String, dynamic>> patch(String path, Map<String, dynamic> body) => _reply();
  @override
  Future<Map<String, dynamic>> delete(String path) => _reply();
  @override
  Future<Map<String, dynamic>> upload(List<int> bytes, String name) => _reply();
}

/// 长连接一拨就被拒，也不说原因：老服务端不认识空间的地址时就是这样。
class _Refused extends Fake implements HttpClient {
  @override
  set connectionTimeout(Duration? value) {}
  @override
  set badCertificateCallback(bool Function(X509Certificate, String, int)? value) {}
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) async => throw const WebSocketException('refused');
  @override
  void close({bool force = false}) {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const zh = AppStrings(AppLanguage.zh);
  late SpaceHost server;
  late _App state;
  late SharedPreferences prefs;
  Future<T> online<T>(Future<T> Function() body) => server.online(body);

  _App app() {
    final made = _App()..notificationStrings = () => zh;
    addTearDown(made.dispose);
    return made;
  }

  /// 走假时钟：一秒一秒地过，中间的回包也跟着处理。
  Future<void> wait(WidgetTester tester, int seconds) async {
    for (var i = 0; i < seconds; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
  }

  setUp(() async {
    server = SpaceHost();
    state = app();
    await online(() => SpaceApp.open(server, app: state));
    prefs = await SharedPreferences.getInstance();
    await online(pumpEventQueue);
    server.requests.clear();
    state.dials.clear();
    state.cuts = 0;
  });

  String here() => '${state.currentSpaceId} ${state.api!.baseUrl} ${state.rooms.first.name}';
  const atHome = 'personal $host 个人', atOps = '$ops $host/s/$ops 运营', atDev = '$dev $host/s/$dev 开发';

  for (final (status, code, text) in [
    (503, 'SPACE_STOPPED', '这个空间已停用'),
    (404, 'SPACE_NOT_FOUND', '已经没有这个空间了'),
    (401, null, '连接凭据无效'),
    (404, null, '无法验证目标服务，请检查连接'),
    (200, null, '无法验证目标服务，请检查连接和证书指纹'),
  ]) {
    test('那边不能用就留在原处，原因交给界面 $status $code', () => online(() async {
      server.refuse('/s/$ops/api/state', status, code);
      final before = state.api;
      var dropped = 0;
      state.onSpaceSwitched = () => dropped++;
      Object? failure;
      final going = state.switchSpace(ops).catchError((Object error) => failure = error);
      expect(state.switchingSpace, ops);
      await going;
      expect(describeError(failure!, zh), text);
      expect((here(), identical(state.api, before), state.link), (atHome, true, LinkState.online));
      expect((state.cuts, state.dials.length, dropped, state.switchingSpace, prefs.getString('current_space')), (0, 0, 0, null, null));
    }));
  }

  test('确认能用才切：地址、内容和这台设备的选择都换过去，切回来还在原来的会话', () => online(() async {
    var dropped = 0;
    state
      ..openRoom('team')
      ..onboardingSkipped = true
      ..onSpaceSwitched = () {
        dropped++;
        expect((state.rooms.length, state.messages.length), (0, 0), reason: '收页面时旧内容已经清掉');
      };
    final epoch = state.connectionEpoch;
    await state.switchSpace(ops);
    expect(server.sent, ['/s/$ops/api/state']);
    expect((here(), state.dials.join(), dropped), (atOps, '$host/s/$ops', 1));
    expect(state.connectionEpoch, greaterThan(epoch));
    expect((state.serverUrl, state.token, state.onboardingSkipped), (host, 'token', true));
    expect((prefs.getString('current_space'), prefs.getString('server_url')), (ops, host));
    expect(state.takePendingRoom(), isNull);

    await state.switchSpace(personalSpaceId);
    expect((here(), prefs.containsKey('current_space'), state.takePendingRoom()), (atHome, false, 'team'));
  }));

  test('连点几次只认最后一次，点回当前空间等于取消', () => online(() async {
    final slow = Completer<void>();
    server.on['/s/$ops/api/state'] = () => slow.future.then((_) => snapshot('运营'));
    final first = state.switchSpace(ops), second = state.switchSpace(dev);
    await second;
    slow.complete();
    await first;
    expect((here(), prefs.getString('current_space')), (atDev, dev));

    final late = Completer<void>();
    server.on['/s/$ops/api/state'] = () => late.future.then((_) => throw StateError('断了'));
    final going = state.switchSpace(ops);
    await state.switchSpace(dev);
    expect(state.switchingSpace, isNull);
    late.complete();
    await going;
    expect((here(), state.switchingSpace), (atDev, null));
  }));

  test('认不出的编号不去连，也不会当成别的空间', () => online(() async {
    for (final id in ['', '../x', 's0', '$ops/../$dev']) {
      await state.switchSpace(id);
    }
    expect((server.sent.length, here()), (0, atHome));
  }));

  test('下次打开还在上次的空间；坏掉的记录当作个人空间', () => online(() async {
    await state.switchSpace(ops);
    server.requests.clear();
    final again = app();
    await again.bootstrap();
    await pumpEventQueue();
    expect((again.currentSpaceId, again.api!.baseUrl, again.rooms.first.name), (ops, '$host/s/$ops', '运营'));
    expect(server.sent.first, '/s/$ops/api/state');

    await prefs.setString('current_space', '../../api');
    final broken = app();
    await broken.bootstrap();
    expect((broken.currentSpaceId, broken.api!.baseUrl), (personalSpaceId, host));
  }));

  test('换一台电脑或断开连接，都从那边的个人空间开始', () => online(() async {
    await state.switchSpace(ops);
    await state.useToken(other, 'token');
    expect((state.currentSpaceId, state.api!.baseUrl, state.rooms.first.name), (personalSpaceId, other, '另一台'));
    expect(validSpaceId(prefs.getString('current_space')), isFalse);

    await state.useToken(host, 'token');
    await state.switchSpace(ops);
    await state.signOut();
    expect((state.currentSpaceId, prefs.containsKey('current_space')), (personalSpaceId, false));
  }));

  for (final local in [false, true]) {
    test('草稿按空间分开，带口令的只在内存里也能切回来；重开以后普通草稿还在（${local ? '本机' : '远程'}）', () => online(() async {
      state.localMode = local;
      if (local) await prefs.setString('server_token', ''); // 本机的凭据每次从文件里读，不写进偏好
      state.setDraft('dm_chief', '个人的草稿');
      state.setDraft('team', '密码：hunter2');
      await state.switchSpace(ops);
      expect((state.draftFor('dm_chief'), state.draftFor('team')), ('', ''));
      state.setDraft('dm_chief', '运营的草稿');
      await state.switchSpace(personalSpaceId);
      expect((state.draftFor('dm_chief'), state.draftFor('team')), ('个人的草稿', '密码：hunter2'));
      await state.switchSpace(ops);
      expect(state.draftFor('dm_chief'), '运营的草稿');
      await pumpEventQueue();
      expect(prefs.getString('room_drafts'), isNot(contains('hunter2')));

      final again = app()..localMode = local;
      await again.bootstrap();
      again.token = 'token';
      expect(again.draftFor('dm_chief'), '运营的草稿');
      await again.switchSpace(personalSpaceId);
      expect(again.draftFor('dm_chief'), '个人的草稿');
    }));
  }

  test('电脑正连着别的主机时重开，本机空间的草稿不会归到那台主机', () => online(() async {
    await prefs.setString('room_drafts', jsonEncode({'space:$ops:dm_chief': '本机运营的草稿'}));
    await prefs.setString('current_space', ops);
    final again = app();
    await again.bootstrap();
    expect(again.draftFor('dm_chief'), '');
    again.localMode = true;
    expect(again.draftFor('dm_chief'), '本机运营的草稿');
  }));

  test('按下发送的同时切走了：不会发到新空间，内容回到原空间的草稿', () => online(() async {
    state.box.gate = Completer<void>();
    final failed = expectLater(state.sendMessage('dm_chief', '给个人主控的话'), throwsStateError);
    await state.switchSpace(ops);
    state.box.gate!.complete();
    await failed;
    expect((here(), state.draftFor('dm_chief')), (atOps, ''));
    expect(server.sent.where((p) => p.endsWith('/send')), isEmpty);
    await state.switchSpace(personalSpaceId);
    expect(state.draftFor('dm_chief'), '给个人主控的话');
  }));

  for (final fails in [false, true]) {
    test('切走以后才回来的${fails ? '失败' : '结果'}，不写进新空间，也不替新空间重新拉数据', () => online(() async {
      final slow = _Slow();
      state
        ..api = slow
        ..link = LinkState.offline
        ..messages['dm_chief'] = [Msg.fromJson({'id': 'm', 'roomId': 'dm_chief', 'authorType': 'bot', 'text': '在', 'status': 'done'})];
      final waiting = <Future<Object?>>[
        state.refreshTasks(), state.refreshAutomations(),
        state.createAutomation(roomId: 'team', title: 't', prompt: 'p'), state.updateAutomation('keep', {'enabled': false}),
        state.runAutomationNow('keep'), state.deleteAutomation('keep'),
        state.updateRoom('team', {'name': 'old'}), state.addBotsToRoom('team', ['b']), state.removeBotFromRoom('team', 'chief'),
        state.saveTemplateFromRoom('team', 't'), state.deleteModelGroup('g'), state.probeDecision(),
        state.createBot(name: 'old'), state.deleteBot('chief'), state.decideApproval('a', approve: true),
        state.answerPairRequest('p', approve: true), state.revokeDevice('d'), state.loadPairRequests(),
        state.toggleReaction('dm_chief', 'm', '👍'), state.abort('dm_chief'), state.loadMessages('team'),
        state.uploadFile([1, 2, 3], 'a.txt'),
        state.sendMessage('team', '已经发出的').then((_) => null, onError: (_) => null),
      ];
      await pumpEventQueue();
      expect(slow.calls, waiting.length, reason: '每个请求都停在半路');
      await state.switchSpace(ops);
      state
        ..tasks = [TaskItem.fromJson({'id': 'keep', 'title': 'keep'})]
        ..automations = [Automation.fromJson({'id': 'keep'})]
        ..devices = [{'id': 'keep'}];
      server.requests.clear();
      fails ? slow.gate.completeError(ApiException('迟到的失败')) : slow.gate.complete();
      final results = await Future.wait(waiting);
      expect((here(), state.lastError), (atOps, null));
      expect((state.bots.single.name, state.rooms.length, state.messages.length), ('运营', 2, 0));
      expect((state.tasks.single.id, state.automations.single.id, state.devices.single['id']), ('keep', 'keep', 'keep'));
      expect(results.whereType<Attachment>(), isEmpty, reason: '附件属于原空间，不能挂到新空间的输入框');
      expect(server.sent, isEmpty);
    }));
  }

  testWidgets('空间正在启动：说得清原因，清单向主机本身要，好了自己进去', (tester) => online(() async {
    await state.switchSpace(ops);
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STARTING');
    state.dials.clear();
    server.requests.clear();
    await state.refresh();
    await tester.pump();
    expect((state.spaceTrouble, state.currentSpaceId), (SpaceTrouble.starting, ops));
    expect(server.sent, ['/s/$ops/api/state', '/api/spaces']);
    expect(state.spaces.find(ops)?.name, '运营', reason: '说明页要写得出名字');

    server.requests.clear();
    state.connect();
    await wait(tester, 30);
    expect(state.dials, isEmpty, reason: '没开着就不拨长连接');
    expect(server.sent.where((p) => p == '/s/$ops/api/state').length, inInclusiveRange(8, 14), reason: '正在变的状态最长隔 3 秒问一次');

    server.on['/s/$ops/api/state'] = () => snapshot('运营');
    await wait(tester, 4);
    expect((state.spaceTrouble, state.dials.join(), state.rooms.first.name), (null, '$host/s/$ops', '运营'));
    state.dispose();
  }));

  testWidgets('停用这类不会自己变的，照旧越问越慢', (tester) => online(() async {
    await state.switchSpace(ops);
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STOPPED');
    await state.refresh();
    server.requests.clear();
    state.connect();
    await wait(tester, 60);
    expect(server.sent.where((p) => p == '/s/$ops/api/state').length, inInclusiveRange(5, 9));
    expect(state.spaceTrouble, SpaceTrouble.stopped);
    state.dispose();
  }));

  test('长连接被拒时先说原因；整台主机连不上不怪空间，个人空间不受这些影响', () => online(() async {
    state.applyServerEvent({'t': 'error', 'error': '已停用', 'code': 'SPACE_STOPPED'});
    expect(state.spaceTrouble, isNull, reason: '个人空间没有这种原因');

    await state.switchSpace(ops);
    state.applyServerEvent({'t': 'error', 'error': '别的错', 'code': 'ROOM_NOT_FOUND'});
    expect(state.spaceTrouble, isNull);
    state.applyServerEvent({'t': 'error', 'error': '数据有问题', 'code': 'SPACE_PROBLEM'});
    expect(state.spaceTrouble, SpaceTrouble.problem);

    server.on['/s/$ops/api/state'] = () => throw StateError('断网');
    await state.refresh();
    expect((state.spaceTrouble, state.currentSpaceId), (null, ops));
  }));

  testWidgets('老服务端没有空间：不问空间接口；停在那边的空间上时说清楚要更新', (tester) => online(() async {
    state.hello(spaces: false);
    await tester.pump();
    expect((server.sent.where((p) => p.endsWith('/api/spaces')).length, state.spaces.supported), (0, false));

    await state.switchSpace(ops);
    server.refuse('/s/$ops/api/state', 404);
    await state.refresh();
    expect((state.spaceTrouble, state.currentSpaceId), (SpaceTrouble.unsupported, ops));
    expect(server.sent.where((p) => p.endsWith('/api/spaces')), isEmpty);
    state.dispose();
  }));

  testWidgets('正停在新空间，电脑换回了老版本：长连接接不上又没说原因，也讲得清要更新', (tester) => online(() async {
    void dial() => HttpOverrides.runZoned(state.connect, createHttpClient: (_) => _Refused());
    await state.switchSpace(ops);
    server.on['/s/$ops/health'] = () => throw StateError('断网');
    state.dialing = true;
    dial();
    await wait(tester, 3);
    expect((state.link, state.spaceTrouble), (LinkState.offline, null), reason: '整台主机连不上，不怪空间');

    server.refuse('/s/$ops/health', 404);
    server.refuse('/s/$ops/api/state', 404);
    await wait(tester, 6);
    expect((state.spaceTrouble, state.spaceBlocked), (SpaceTrouble.unsupported, true));

    await state.switchSpace('personal');
    server.requests.clear();
    dial();
    await wait(tester, 6);
    expect((state.link, state.spaceTrouble), (LinkState.offline, null));
    expect(server.sent.where((p) => p.endsWith('/health')), isEmpty, reason: '个人空间照旧，不多问');
    state.dispose();
    await wait(tester, 15); // 拨号各有 15 秒的时限
  }));

  group('别的空间的提醒', () {
    Future<void> push(WidgetTester tester, int pending, {String name = '运营'}) async {
      server.spaces = [row('personal', '个人'), row(ops, name, pending: pending)];
      state.applyServerEvent({'t': 'spaces.changed', 'spaces': server.spaces});
      await wait(tester, 4);
    }

    testWidgets('写清哪个空间有几条，角标算上它，点开先切过去', (tester) => online(() async {
      state.hello();
      await tester.pump();
      await push(tester, 2);
      final alert = state.activeMobileAlert.value!;
      expect((alert.title, alert.body, alert.urgent), ('运营空间有 2 条待批准', '点开切过去处理', true));
      expect((state.badgeSummary.pendingApprovals, state.badgeSummary.hasUrgent), (2, true));

      state.requestRoom(alert.roomId);
      await wait(tester, 1);
      expect((here(), state.activeMobileAlert.value, state.takePendingRoom()), (atOps, null, null));
      expect(state.badgeSummary.pendingApprovals, 0, reason: '已经在看的空间不重复算');
      state.dispose();
    }));

    testWidgets('名字本来就带「空间」的不重复写；没变多就不再提醒', (tester) => online(() async {
      state.hello();
      await tester.pump();
      await push(tester, 1, name: '运营空间');
      expect(state.activeMobileAlert.value!.title, '运营空间有 1 条待批准');
      state.activeMobileAlert.value = null;
      await push(tester, 1, name: '运营空间');
      expect(state.activeMobileAlert.value, isNull);
      state.dispose();
    }));
  });

  test('点系统通知：没有前缀的是个人空间的会话，带前缀的先切过去再打开', () => online(() async {
    await state.openNotification('space:$ops:team');
    expect((here(), state.takePendingRoom()), (atOps, 'team'));
    await state.openNotification('space:$ops:dm_chief');
    expect((here(), state.takePendingRoom()), (atOps, 'dm_chief'));
    // 每个空间都有自己的主控私聊，编号一样，不能开成眼前这个空间的
    await state.openNotification('dm_chief');
    expect((here(), state.takePendingRoom()), (atHome, 'dm_chief'));

    for (final route in ['space:', 'space:$ops', 'space:../x:team']) {
      await state.openNotification(route);
      expect((here(), state.takePendingRoom()), (atHome, null));
    }
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STOPPED');
    await state.openNotification('space:$ops:team');
    expect((here(), state.takePendingRoom(), state.lastError), (atHome, null, '这个空间已停用'));
  }));

  test('扩展的通知要等那边的长连接报过能力才能打开', () => online(() async {
    final opened = <String>[];
    state.onOpenExtension = opened.add;
    server.on['/s/$ops/api/extensions'] = () => {'canManage': true, 'extensions': []};
    // 通知里带着发出它的那条连接，先到那边取一条真的
    await state.switchSpace(ops);
    final route = 'space:$ops:${state.extensionNotificationRoute('asset-library', null)}';
    await state.switchSpace(personalSpaceId);

    await state.openNotification(route);
    expect((here(), opened.length), (atOps, 0));
    state.applyServerEvent({'t': 'hello', 'rooms': [], 'bots': [], 'summaries': [], 'capabilities': {'extensions': true, 'spaces': true}});
    expect(opened, ['asset-library']);
  }));
}
