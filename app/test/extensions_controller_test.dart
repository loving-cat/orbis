import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/extensions_controller.dart';

const key = 'asset-library';
final ref = 'xa_${'a' * 64}';
final fingerprint = 'b' * 64;
final manifest = {
  'id': key,
  'name': '素材库',
  'settings': {
    'token': {'type': 'string', 'secret': true},
  },
  'permissions': ['tasks'],
};
final info = {'id': key, 'manifest': manifest, 'enabled': true, 'status': 'running'};
Map<String, dynamic> action([String status = 'pending', String? id]) => {
  'id': id ?? ref,
  'extensionId': key,
  'name': '素材库',
  'roomId': 'team',
  'status': status,
  'summary': '分享',
  'needsUser': status == 'pending',
};
Map<String, dynamic> event([String status = 'pending', String? id]) => {
  't': 'extension.action',
  ...action(status, id),
};

void main() {
  late HttpServer server;
  Future<void> Function()? holdNonce;
  late ExtensionsController controller;
  late Api api;
  late List<ExtensionNotice> notices;
  late List<Map<String, dynamic>> writes;
  late List<String> nonces;
  late FutureOr<Map<String, dynamic>> Function(HttpRequest) respond;

  setUp(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    api = Api('http://127.0.0.1:${server.port}', 'test');
    writes = [];
    notices = [];
    nonces = [];
    holdNonce = null;
    respond = (req) => {
      'extensions': [info],
      'canManage': true,
    };
    server.listen((req) async {
      final body = await utf8.decodeStream(req);
      final data = body.isEmpty ? <String, dynamic>{} : jsonDecode(body) as Map<String, dynamic>;
      Map<String, dynamic> result;
      if (req.uri.path == '/api/local-nonce') {
        expect(data['purpose'], 'mcp');
        await holdNonce?.call();
        nonces.add('issued-${nonces.length}');
        result = {'nonce': nonces.last};
      } else {
        if (req.method != 'GET') {
          expect(req.headers.value(Api.nonceHeader), nonces.last);
          writes.add({'method': req.method, 'channel': req.headers.value(Api.channelHeader), ...data});
        }
        result = await respond(req);
      }
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(result));
      await req.response.close();
    });
    controller = ExtensionsController(onNotice: notices.add, delay: const Duration(milliseconds: 60));
    controller.bindApi(api, identity: 'home');
    controller.setSupported(true);
  });
  tearDown(() async {
    controller.dispose();
    await server.close(force: true);
  });

  /// 等到有提醒为止，机器忙时多等一会儿。
  Future<void> untilNoticed() async {
    for (var i = 0; i < 300 && notices.isEmpty; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
  }

  test('hello 开关与服务身份边界，慢响应和待通知均不能进入新服务', () async {
    final gate = Completer<Map<String, dynamic>>();
    final started = Completer<void>();
    respond = (_) {
      started.complete();
      return gate.future;
    };
    final request = controller.refresh();
    await started.future;
    controller.applyEvent(event());
    controller.bindApi(api, identity: 'office');
    gate.complete({
      'extensions': [info],
      'canManage': true,
    });
    await request;
    expect(controller.supported, isFalse);
    expect(controller.items, isEmpty);
    expect(controller.waiting, isEmpty);
    expect(controller.canManage, isFalse);
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(notices, isEmpty);
  });

  test('过期、清单省略、事件先于快照、动作再次需要处理', () async {
    final before = controller.revision;
    controller.applyEvent(event());
    controller.applySnapshot([], since: before);
    controller.applySnapshot(null);
    expect(controller.pendingForRoom('team'), 1);
    final old = controller.revision;
    controller.applyEvent(event('approved'));
    controller.applySnapshot([action()], since: old);
    expect(controller.pendingFor(key), 0);
    controller.applyEvent({...event(), 'expiresAt': DateTime.now().millisecondsSinceEpoch + 40});
    expect(controller.pendingFor(key), 1);
    await Future<void>.delayed(const Duration(milliseconds: 90));
    expect(controller.waiting, isEmpty);
    expect(notices.where((n) => n.highPriority), isEmpty);
  });

  test('20 条动作合并一次，处理掉的移除，重复失败不重响', () async {
    final ids = List.generate(20, (i) => "xa_${i.toRadixString(16).padLeft(64, '0')}");
    for (final id in ids) {
      controller.applyEvent(event('pending', id));
    }
    await Future<void>.delayed(const Duration(milliseconds: 95));
    expect(notices.single.count, 20);
    expect(notices.single.highPriority, isTrue);
    expect(notices.single.roomId, 'team');
    controller.applyEvent(event('failed', ids.first));
    controller.applyEvent(event('failed', ids.first));
    await Future<void>.delayed(const Duration(milliseconds: 95));
    expect(notices.length, 2);
    expect(notices.last.highPriority, isFalse);
    expect(controller.waiting.length, 19);
    // 隔一会儿又来一条。新通知会顶掉旧的，写的是现在一共有几条。
    controller.applyEvent(event('pending', "xa_${'c' * 64}"));
    await Future<void>.delayed(const Duration(milliseconds: 95));
    expect(notices.last.count, 20);
  });

  test('读扩展列表时一并对齐等待清单，读取期间处理掉的不放回来', () async {
    final other = "xa_${'c' * 64}";
    final started = Completer<void>(), gate = Completer<void>();
    respond = (_) async {
      started.complete();
      await gate.future;
      return {'extensions': [info], 'canManage': true, 'extensionActions': [action(), action('pending', other)]};
    };
    final request = controller.refresh();
    await started.future;
    controller.applyEvent(event('approved'));
    gate.complete();
    await request;
    expect(controller.waiting.map((a) => a.id), [other]);
    expect(controller.find(key)?.status, 'running');
    await Future<void>.delayed(const Duration(milliseconds: 95));
    expect(notices, isEmpty, reason: '补齐清单不发通知');
  });

  test('安装确认、配置和审批走不同的一次凭据，决定携带真实通道', () async {
    await controller.refresh();
    expect(controller.find(key)?.name, '素材库');
    respond = (req) {
      if (writes.length == 1) {
        req.response.statusCode = 403;
        return {'code': 'E_CONFIRM', 'manifest': manifest, 'fingerprint': fingerprint, 'error': '确认'};
      }
      if (req.uri.path.endsWith('/decide')) return action('approved');
      return {'extension': info};
    };
    await expectLater(
      controller.install('sample', expect: key),
      throwsA(isA<ExtensionConfirmation>().having((e) => e.fingerprint, 'fingerprint', fingerprint)),
    );
    await controller.install('sample', expect: key, confirm: fingerprint);
    await controller.configure(key, {
      'rooms': ['r1'],
      'botIds': ['b1'],
    });
    await controller.decide(key, ref, 'approve', channel: 'device');
    expect(writes.length, 4);
    expect(writes[1]['confirm'], fingerprint);
    expect(writes[2]['method'], 'PATCH');
    expect(writes.last['channel'], 'device');
    expect(nonces.toSet().length, 4);
    expect(controller.latest(ref)?.status, 'approved');
  });

  test('旧服务隐藏入口，远端仅允许停用和批准，不向拒绝的接口申请 nonce', () async {
    controller.setSupported(false);
    controller.applyEvent(event());
    expect(controller.waiting, isEmpty);
    controller.setSupported(true);
    respond = (req) => req.method == 'GET'
        ? {
            'extensions': [info],
            'canManage': false,
          }
        : {
            'extension': {...info, 'enabled': false},
          };
    await controller.refresh();
    expect(controller.canManage, isFalse);
    await expectLater(controller.install('example'), throwsA(isA<ExtensionServiceChanged>()));
    await expectLater(controller.setEnabled(key, true), throwsA(isA<ExtensionServiceChanged>()));
    await expectLater(controller.uninstall(key), throwsA(isA<ExtensionServiceChanged>()));
    expect(nonces, isEmpty);
    expect((await controller.setEnabled(key, false)).state, 'disabled');
    expect(writes.length, 1);
    expect(nonces.length, 1);
  });

  test('停用和恢复运行后不再提醒异常，持续异常只提醒一次', () async {
    final broken = {...info, 'status': 'error', 'reason': 'not available'};
    var item = broken;
    final changed = {'t': 'extension.changed', 'status': 'error', 'id': key};
    respond = (_) => {
      'extension': item,
      'extensions': [item],
      'canManage': true,
    };
    controller.applyEvent(changed);
    item = info;
    await Future<void>.delayed(const Duration(milliseconds: 110));
    expect(notices, isEmpty);
    item = broken;
    controller.applyEvent(changed);
    await untilNoticed();
    controller.applyEvent(changed);
    await Future<void>.delayed(const Duration(milliseconds: 105));
    expect(notices.single.kind, 'error');
    expect(notices.single.highPriority, isFalse);
    controller.applyEvent({...changed, 'status': 'running'});
    item = {...broken, 'enabled': false};
    controller.applyEvent(changed);
    await Future<void>.delayed(const Duration(milliseconds: 105));
    expect(notices.length, 1);
  });

  test('复核还没回来又报一次异常，照样提醒一次', () async {
    await controller.refresh();
    final gate = Completer<void>(), checking = Completer<void>();
    final broken = {...info, 'status': 'error'};
    respond = (_) async {
      if (!checking.isCompleted) checking.complete();
      await gate.future;
      return {
        'extension': broken,
        'extensions': [broken],
        'canManage': true,
      };
    };
    final changed = {'t': 'extension.changed', 'status': 'error', 'id': key};
    controller.applyEvent(changed);
    await checking.future;
    controller.applyEvent(changed);
    gate.complete();
    await untilNoticed();
    await Future<void>.delayed(const Duration(milliseconds: 105));
    expect(notices.single.kind, 'error');
  });

  test('并发批准期间更晚的完成事件优先，旧详情不能恢复批准按钮', () async {
    controller.applyEvent(event());
    final gate = Completer<void>(), fetching = Completer<void>();
    respond = (_) async {
      if (!fetching.isCompleted) fetching.complete();
      await gate.future;
      return action('approved');
    };
    final request = controller.decide(key, ref, 'approve', channel: 'local');
    await fetching.future;
    controller.applyEvent(event('done'));
    gate.complete();
    expect((await request).status, 'done');
    expect(controller.latest(ref)?.status, 'done');
    expect(controller.waiting, isEmpty);
    expect(writes.single['channel'], 'local');
  });

  test('同服务迟到详情不能覆盖新客户端刚读到的状态', () async {
    final ready = Completer<void>(), gate = Completer<void>();
    respond = (req) async {
      if (req.headers.value(HttpHeaders.authorizationHeader) == 'Bearer test') {
        ready.complete();
        await gate.future;
        return {'extension': {...info, 'status': 'error'}};
      }
      return {'extension': info, 'canManage': true};
    };
    final epoch = controller.epoch;
    final late = controller.detail(key);
    await ready.future;
    controller.bindApi(Api(api.baseUrl, 'new'), identity: 'home');
    expect((await controller.detail(key)).state, 'running');
    gate.complete();
    await expectLater(late, throwsA(isA<ExtensionServiceChanged>()));
    expect(controller.find(key)?.state, 'running');
    expect(controller.canManage, isTrue);
    expect(controller.epoch, epoch);
  });

  test('同一服务换 API 后不能复用旧请求持有的 nonce', () async {
    final ready = Completer<void>(), gate = Completer<void>();
    holdNonce = () async {
      ready.complete();
      await gate.future;
    };
    final epoch = controller.epoch;
    final result = controller.decide(key, ref, 'approve', channel: 'local');
    await ready.future;
    controller.bindApi(Api(api.baseUrl, 'new'), identity: 'home');
    gate.complete();
    await expectLater(result, throwsA(isA<ExtensionServiceChanged>()));
    expect(writes, isEmpty);
    expect(controller.epoch, epoch);
    expect(controller.supported, isTrue);
  });

  test('切走又切回，前一代次取得的 nonce 不得用于新一代次', () async {
    final ready = Completer<void>(), gate = Completer<void>();
    holdNonce = () async {
      ready.complete();
      await gate.future;
    };
    final result = controller.decide(key, ref, 'approve', channel: 'local');
    await ready.future;
    controller.bindApi(api, identity: 'other');
    controller.setSupported(true);
    controller.bindApi(api, identity: 'home');
    controller.setSupported(true);
    gate.complete();
    await expectLater(result, throwsA(isA<ExtensionServiceChanged>()));
    expect(writes, isEmpty);
  });

  test('清单本地过期，随后服务端重放事件，普通通知仅一次', () async {
    controller.applySnapshot([
      {...action(), 'expiresAt': DateTime.now().millisecondsSinceEpoch + 25},
    ]);
    await Future<void>.delayed(const Duration(milliseconds: 130));
    expect(notices.single.kind, 'expired');
    controller.applyEvent(event('expired'));
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(notices.length, 1);
  });

  test('动作分页参数、详情与文件都使用台账地址，越界 ID 拒绝发送', () async {
    respond = (req) {
      if (req.uri.path.endsWith('/actions')) {
        expect(req.uri.queryParameters, {'limit': '200', 'before': ref, 'open': '1'});
        return {
          'actions': [action()],
          'hasMore': true,
        };
      }
      if (req.uri.path.endsWith('/files/1')) {
        expect(req.uri.path, '/api/extensions/$key/actions/$ref/files/1');
        return {'sample': true};
      }
      expect(req.uri.path, '/api/extensions/$key/actions/$ref');
      return {...action(), 'preview': 'test'};
    };
    final page = await controller.actions(key, open: true, before: ref, limit: 999);
    expect(page.actions.single.hasDetail, isFalse);
    expect(page.hasMore, isTrue);
    expect((await controller.action(key, ref)).preview, 'test');
    expect(jsonDecode(utf8.decode(await controller.actionFile(key, ref, 1))), {'sample': true});
    await expectLater(controller.actionFile(key, '../escape', 1), throwsFormatException);
    await expectLater(controller.action(key, '$ref/..'), throwsFormatException);
    expect(nonces, isEmpty);
  });

  test('外部错误输入不变成操作权限、密钥明文或危险链接', () {
    final bad = ExtensionInfo.fromJson({
      ...info,
      'settings': {'token': 'example'},
      'logs': [1, null],
    });
    expect(bad.settings, isEmpty);
    expect(bad.logs, isEmpty);
    controller.applyEvent({...event(), 'status': 123});
    controller.applyEvent({...event(), 'needsUser': 'true'});
    controller.applyEvent({...event(), 'id': '../wrong'});
    expect(controller.waiting, isEmpty);
    expect(ExtensionAction.fromJson({...action(), 'url': 'file:///test'}).url, isEmpty);
    expect(ExtensionAction.fromJson({...action(), 'url': 'https://example.org'}).url, 'https://example.org');
  });

  test('先来的刷新不得逆转新鲜详情，更新状态不能退回旧值', () async {
    final gate = Completer<void>(), fetching = Completer<void>();
    respond = (req) async {
      if (req.uri.path.endsWith('/$key'))
        return {
          'extension': {...info, 'status': 'error'},
          'canManage': true,
        };
      fetching.complete();
      await gate.future;
      return {
        'extensions': [info],
        'canManage': true,
      };
    };
    final read = controller.refresh();
    await fetching.future;
    await controller.detail(key);
    gate.complete();
    await read;
    expect(controller.find(key)?.state, 'error');
  });

  test('切服务立刻通知独立监听的控件，尚未返回的异常详情不能覆盖恢复事件', () async {
    await controller.refresh();
    final gate = Completer<void>(), reading = Completer<void>();
    respond = (req) async {
      if (req.uri.path.endsWith('/$key')) {
        if (!reading.isCompleted) reading.complete();
        await gate.future;
        return {
          'extension': {...info, 'status': 'error'},
          'canManage': true,
        };
      }
      return {
        'extensions': [info],
        'canManage': true,
      };
    };
    controller.applyEvent({'t': 'extension.changed', 'status': 'error', 'id': key});
    await reading.future;
    controller.applyEvent({'t': 'extension.changed', 'status': 'running', 'id': key});
    gate.complete();
    await Future<void>.delayed(const Duration(milliseconds: 40));
    expect(notices, isEmpty);
    expect(controller.find(key)?.state, 'running');
    var changed = false;
    controller.addListener(() {
      if (!controller.supported) changed = true;
    });
    controller.bindApi(api, identity: 'different');
    expect(changed, isTrue);
  });

  test('动作更新后旧快照不能把已清除的待办再放回去', () async {
    final revision = controller.revision;
    controller.applyEvent(event('done'));
    controller.applySnapshot([action()], since: revision);
    expect(controller.waiting, isEmpty);
    controller.applySnapshot([action('unknown')]);
    expect(controller.waiting.single.needsUser, isTrue);
    controller.applySnapshot([]);
    expect(controller.waiting, isEmpty);
    await Future<void>.delayed(const Duration(milliseconds: 95));
    expect(notices, isEmpty);
  });
}
