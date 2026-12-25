// 空间清单、管理动作和别的空间的提醒（SPEC-2.2-SPACES 第 5 节，S14）。
import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/spaces_controller.dart';

const ops = 's0123456789', dev = 'sabcdef0123';
Map<String, dynamic> row(String id, {String name = '运营', String state = 'running', int unread = 0, int pending = 0, Map<String, dynamic> more = const {}}) =>
    {'id': id, 'name': name, 'state': state, 'unread': unread, 'pending': pending, ...more};
Map<String, dynamic> me({int pending = 0}) => row('personal', name: '个人', pending: pending);

void main() {
  late List<http.Request> sent;
  late FutureOr<Object?> Function(http.Request request) reply;
  late List<SpaceInfo> notices;
  late SpacesController spaces;

  Future<T> online<T>(Future<T> Function() body) => http.runWithClient(body, () => MockClient((request) async {
    if (request.url.path.endsWith('/api/local-nonce')) {
      return http.Response(jsonEncode({'nonce': 'n${sent.length}'}), 200);
    }
    sent.add(request);
    final result = await reply(request);
    if (result is http.Response) return result;
    return http.Response.bytes(utf8.encode(jsonEncode(result)), 200);
  }));

  setUp(() {
    sent = [];
    notices = [];
    reply = (_) => {'spaces': [me(), row(ops)], 'canManage': true, 'problem': null};
    spaces = SpacesController(onNotice: notices.add, delay: const Duration(milliseconds: 20))
      ..bind(Api('http://host', 'token'), identity: 'host')
      ..setSupported(true);
  });
  tearDown(() => spaces.dispose());

  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 60));

  test('清单逐项核对：坏条目丢掉，不认识的状态不算能用，缺个人空间就整份不要', () {
    final rows = parseSpaces([
      me(),
      row(ops, state: '以后才有的状态', unread: -3, pending: 2),
      row(ops, name: '重复'),
      row('../../etc'),
      row(dev, name: '  '),
      {'id': 7},
      'x',
    ])!;
    expect([for (final r in rows) r.id], ['personal', ops]);
    expect((rows[1].name, rows[1].state, rows[1].running, rows[1].unread, rows[1].pending), ('运营', SpaceState.unknown, false, 0, 2));
    expect(parseSpaces([row(ops)]), isNull);
    expect(parseSpaces({'spaces': []}), isNull);
    expect(validSpaceId('personal'), isFalse);
    expect(validSpaceId('s0123456789/../x'), isFalse);
  });

  test('连不上的原因：认得出是空间的事，整台主机的问题不算', () {
    expect(SpaceTrouble.of(code: 'SPACE_STOPPED', status: 503), SpaceTrouble.stopped);
    expect(SpaceTrouble.of(code: 'SPACE_NOT_FOUND', status: 404), SpaceTrouble.missing);
    expect(SpaceTrouble.of(code: 'SPACE_REGISTRY', status: 503), SpaceTrouble.registry);
    expect(SpaceTrouble.of(status: 404), SpaceTrouble.unsupported);
    expect(SpaceTrouble.of(status: 401), isNull);
    expect(SpaceTrouble.of(status: 502), isNull);
    expect(SpaceTrouble.of(code: 'ROOM_NOT_FOUND', status: 404), isNull);
    expect([for (final t in SpaceTrouble.values) if (t.settling) t.name], ['starting', 'stopping', 'unavailable']);
  });

  test('老服务端没有空间能力时一个请求都不发', () => online(() async {
    spaces.setSupported(false);
    await spaces.refresh();
    spaces.applyEvent([me(), row(ops, pending: 3)]);
    expect((sent.length, spaces.items.length, spaces.hasMore, spaces.canManage), (0, 0, false, false));
  }));

  test('读清单；期间来了推送就以推送的状态为准，本机才有的设置照样补上', () => online(() async {
    await spaces.refresh();
    expect((spaces.hasMore, spaces.canManage, spaces.problem, sent.single.url.path), (true, true, null, '/api/spaces'));

    final gate = Completer<void>();
    reply = (_) async {
      await gate.future;
      return {'spaces': [me(), row(ops, state: 'stopped', more: {'workspace': r'D:\ops', 'commands': true})], 'canManage': true};
    };
    final reading = spaces.refresh();
    spaces.applyEvent([me(), row(ops, state: 'running', unread: 4)]);
    gate.complete();
    await reading;
    final space = spaces.find(ops)!;
    expect((space.state, space.unread, space.workspace, space.commands), (SpaceState.running, 4, r'D:\ops', true));
  }));

  test('推送里没有原因和目录：状态一变就自己补读，数字变了不用', () => online(() async {
    reply = (_) => {'spaces': [me(), row(ops, more: {'workspace': r'D:\ops'})], 'canManage': true};
    await spaces.refresh();
    spaces.applyEvent([me(), row(ops, unread: 2)]);
    await Future<void>.delayed(const Duration(milliseconds: 220));
    expect((sent.length, spaces.find(ops)!.workspace), (1, r'D:\ops'));

    reply = (_) => {'spaces': [me(), row(ops, state: 'failed', more: {'reason': '端口没起来'})], 'canManage': true};
    spaces.applyEvent([me(), row(ops, state: 'failed')]);
    await Future<void>.delayed(const Duration(milliseconds: 220));
    expect((sent.length, spaces.find(ops)!.reason), (2, '端口没起来'));
  }));

  test('别的空间待处理变多才提醒：第一次只亮红点，几条合成一次，写现在的总数', () => online(() async {
    reply = (_) => {'spaces': [me(), row(ops, pending: 1)], 'canManage': false};
    await spaces.refresh();
    await settle();
    expect((notices.length, spaces.pendingElsewhere), (0, 1));

    spaces.applyEvent([me(), row(ops, pending: 2)]);
    spaces.applyEvent([me(), row(ops, pending: 3)]);
    await settle();
    expect([for (final n in notices) (n.id, n.pending)], [(ops, 3)]);

    // 变少、不变都不提醒；提醒之前已经处理完的也不提醒
    spaces.applyEvent([me(), row(ops, pending: 1)]);
    spaces.applyEvent([me(), row(ops, pending: 2)]);
    spaces.applyEvent([me(), row(ops)]);
    await settle();
    expect(notices.length, 1);

    // 断线期间多出来的，重连后补一次
    reply = (_) => {'spaces': [me(), row(ops, pending: 2)], 'canManage': false};
    await spaces.refresh();
    await settle();
    expect([for (final n in notices) n.pending], [3, 2]);
  }));

  test('正在看的空间不走这条提醒，也不算进红点；切走以后才算', () => online(() async {
    spaces.current = ops;
    await spaces.refresh();
    spaces.applyEvent([me(pending: 1), row(ops, pending: 2)]);
    await settle();
    expect((notices.single.id, spaces.pendingElsewhere), ('personal', 1));
    spaces.current = personalSpaceId;
    expect(spaces.pendingElsewhere, 2);
    await settle();
    expect(notices.length, 1, reason: '在那边已经看到过的，切走时不再提醒');
  }));

  test('同一台主机换令牌、切空间不清空；换了主机清空，旧主机的回包作废', () => online(() async {
    await spaces.refresh();
    spaces.bind(Api('http://host', 'token2'), identity: 'host');
    expect((spaces.hasMore, spaces.supported), (true, true));

    final gate = Completer<void>();
    reply = (_) async {
      await gate.future;
      return {'spaces': [me(), row(dev, name: '旧主机的')], 'canManage': true};
    };
    final late = spaces.refresh();
    spaces.bind(Api('http://other', 'token'), identity: 'other');
    gate.complete();
    await late;
    expect((spaces.items.length, spaces.supported, spaces.loading), (0, false, false));
  }));

  test('管理动作发到主机本身，带一次性凭据；结果直接进清单', () => online(() async {
    await spaces.refresh();
    sent.clear();
    reply = (request) => {'space': row(dev, name: '开发', state: 'starting', more: {'defaultModel': 'g/m'})};
    final made = await spaces.create('op_12345678', const SpaceInput(name: '开发', defaultModel: 'g/m'));
    expect((made!.id, spaces.items.length, spaces.find(dev)!.defaultModel), (dev, 3, 'g/m'));
    expect((sent.single.method, sent.single.url.toString(), sent.single.headers['x-orbis-nonce']), ('POST', 'http://host/api/spaces', 'n0'));
    expect(jsonDecode(sent.single.body), {'opId': 'op_12345678', 'name': '开发', 'defaultModel': 'g/m', 'commands': false});

    sent.clear();
    reply = (request) => {'space': row(dev, name: '开发')};
    await spaces.rename(dev, '开发组');
    await spaces.setCommands(dev, true);
    await spaces.stop(dev);
    await spaces.start(dev);
    await spaces.restore(dev);
    expect([for (final r in sent) '${r.method} ${r.url.path} ${r.body}'], [
      'PATCH /api/spaces/$dev {"name":"开发组"}',
      'PATCH /api/spaces/$dev {"commands":true}',
      'POST /api/spaces/$dev/stop {}',
      'POST /api/spaces/$dev/start {}',
      'POST /api/spaces/$dev/restore {}',
    ]);
    expect([for (final r in sent) r.headers['x-orbis-nonce']], everyElement(isNotNull));
    await expectLater(spaces.stop('../devices'), throwsFormatException);
  }));

  test('管理失败把原因交给界面；中途换了主机不改新主机的清单', () => online(() async {
    await spaces.refresh();
    reply = (_) => http.Response(jsonEncode({'error': 'x', 'code': 'SPACE_NAME'}), 400);
    await expectLater(spaces.rename(ops, ''), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'SPACE_NAME')));

    final gate = Completer<void>();
    reply = (_) async {
      await gate.future;
      return {'space': row(ops, name: '迟到的')};
    };
    final late = spaces.rename(ops, '新名字');
    await Future<void>.delayed(const Duration(milliseconds: 10));
    spaces.bind(Api('http://other', 'token'), identity: 'other');
    gate.complete();
    expect((await late, spaces.items.length), (null, 0));
  }));

  test('手机不能管理，点了也不发请求', () => online(() async {
    reply = (_) => {'spaces': [me(), row(ops)], 'canManage': false};
    await spaces.refresh();
    sent.clear();
    expect((await spaces.stop(ops), sent.length), (null, 0));
  }));

  test('登记表坏了：清单里只剩个人空间，恢复以后重新读', () => online(() async {
    reply = (_) => {'spaces': [me()], 'canManage': true, 'problem': {'code': 'damaged', 'text': '空间登记表坏了', 'canRestore': true}};
    await spaces.refresh();
    expect((spaces.problem!.canRestore, spaces.hasMore), (true, false));
    reply = (request) => {'spaces': [me(), row(ops)], 'canManage': true, 'problem': null};
    await spaces.restoreRegistry();
    expect((spaces.problem, spaces.hasMore), (null, true));
    expect([for (final r in sent) '${r.method} ${r.url.path}'], ['GET /api/spaces', 'POST /api/spaces/restore', 'GET /api/spaces']);
  }));

  test('操作号：内容不变就不变，改了内容换新的，格式是服务端认的', () {
    final key = OperationKey();
    final first = key.of('a');
    expect(key.of('a'), first);
    expect(key.of('b'), isNot(first));
    expect(first, matches(RegExp(r'^[\w-]{8,64}$')));
    expect(OperationKey().of('a'), isNot(first));
  });
}
