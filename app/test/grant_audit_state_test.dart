// 审计检索的**接线**（真起一个假服务端，真发 HTTP）。
//
// 纯解析在 grant_view_test.dart 里守；这里守的是容易「看起来对、其实没生效」的部分：
//
//   · 筛选条件真的变成查询串（botId / roomId / action / result / from）；
//   · 「加载更多」用的是服务端给的 nextOffset，追加而不是覆盖，且不重复；
//   · 慢请求期间换筛选：后发的接管，先发的迟到响应不许覆盖新结果；
//   · 拉失败时保留已有列表、筛选条件不前进（否则界面会显示"筛了但没筛"的假象）。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/grant_view.dart';

void main() {
  late HttpServer server;
  late AppState state;

  /// 收到的 /api/audit 查询串（按顺序）。
  final queries = <Map<String, String>>[];

  /// 按 action 当闸门：测试想让哪个请求卡住，就往这里塞一个没完成的 Completer。
  final gates = <String, Completer<void>>{};
  final gateReady = <String, Completer<void>>{};

  /// 下一次 /api/audit 回什么。
  Map<String, dynamic> Function(Map<String, String> q) responder = (q) => {
    'total': 1,
    'nextOffset': null,
    'items': [
      {
        'at': 1700000000000,
        'botId': q['botId'] ?? 'b1',
        'action': q['action'] ?? 'file.read',
        'result': q['result'] ?? 'allow',
        'code': q['result'] == 'deny' ? 'no_grant' : '',
      },
    ],
  };

  /// action=boom 时返回 500，用来测失败路径。
  setUpAll(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final uri = req.uri;
      req.response.headers.contentType = ContentType.json;
      if (uri.path == '/api/audit/summary') {
        req.response.write(jsonEncode({
          'total': 3,
          'byResult': {'allow': 2, 'deny': 1},
          'byAction': {'file.read': 2, 'file.write': 1},
          'lastAt': 1700000000000,
        }));
        await req.response.close();
        return;
      }
      if (uri.path != '/api/audit') {
        req.response.statusCode = 404;
        await req.response.close();
        return;
      }
      final q = uri.queryParameters;
      queries.add(q);
      final action = q['action'];
      if (action == 'boom') {
        req.response.statusCode = 500;
        req.response.write(jsonEncode({'error': '炸了'}));
        await req.response.close();
        return;
      }
      if (action != null && gates.containsKey(action)) {
        gateReady[action]?.complete();
        await gates[action]!.future;
      }
      req.response.write(jsonEncode(responder(q)));
      await req.response.close();
    });
  });

  tearDownAll(() async {
    await server.close(force: true);
  });

  setUp(() {
    queries.clear();
    gates.clear();
    gateReady.clear();
    state = AppState()..api = Api('http://127.0.0.1:${server.port}', 'test-token');
    addTearDown(state.dispose);
  });

  /// 等到某个 action 的请求真的到了服务端再继续，避免"测试比请求快"。
  Future<void> waitArrived(String action) async {
    gateReady[action] ??= Completer<void>();
    final c = gateReady[action]!;
    if (c.isCompleted) return;
    await c.future;
  }

  test('默认加载走 /api/audit，只发分页参数', () async {
    await state.loadGrantAudit();
    expect(queries, hasLength(1));
    expect(queries.single['limit'], '50');
    expect(queries.single['offset'], '0');
    expect(queries.single.containsKey('botId'), isFalse);
    expect(state.grantAudit, hasLength(1));
    expect(state.grantAuditSummary?.deny, 1, reason: '汇总也顺手拉了一次');
  });

  test('筛选条件真的变成查询串', () async {
    const day = 24 * 60 * 60 * 1000;
    final before = DateTime.now().millisecondsSinceEpoch;
    await state.loadGrantAudit(
      filter: const GrantAuditFilter()
          .withBot('chief')
          .withRoom('room_1')
          .withAction('file.write')
          .withDeniedOnly(true)
          .withWindow(day),
    );
    final q = queries.single;
    expect(q['botId'], 'chief');
    expect(q['roomId'], 'room_1');
    expect(q['action'], 'file.write');
    expect(q['result'], 'deny');
    final from = int.parse(q['from']!);
    expect(from >= before - day - 100, isTrue);
    expect(from <= DateTime.now().millisecondsSinceEpoch - day + 100, isTrue);
    expect(state.grantAuditFilter.deniedOnly, isTrue);
  });

  test('加载更多用 nextOffset 追加，不覆盖也不重复', () async {
    var page = 0;
    responder = (q) => {
      'total': 2,
      'nextOffset': page == 0 ? 1 : null,
      'items': [
        {'at': 2 - page, 'action': 'file.read', 'result': 'allow'},
      ],
    };
    await state.loadGrantAudit();
    page = 1;
    await state.loadMoreGrantAudit();

    expect(queries, hasLength(2));
    expect(queries.first['offset'], '0');
    expect(queries.last['offset'], '1', reason: '要用服务端给的 nextOffset，不是 rows.length');
    expect(state.grantAudit, hasLength(2));
    expect(state.grantAuditNextOffset, isNull);

    // 到底了再点「加载更多」不该再发请求
    await state.loadMoreGrantAudit();
    expect(queries, hasLength(2));
  });

  test('慢请求期间换筛选：后发的接管，迟到的响应不许覆盖', () async {
    gates['file.write'] = Completer<void>();
    final slow = state.loadGrantAudit(
      filter: const GrantAuditFilter().withAction('file.write'),
    );
    await waitArrived('file.write');

    final fast = state.loadGrantAudit(
      filter: const GrantAuditFilter().withAction('file.read'),
    );
    await fast;
    expect(state.grantAudit.single.action, 'file.read');
    expect(state.grantAuditFilter.action, 'file.read');

    // 先发的这时才回来 —— 必须被丢弃，否则界面会跳回旧筛选的内容
    gates['file.write']!.complete();
    await slow;
    expect(state.grantAudit.single.action, 'file.read', reason: '迟到响应覆盖了新结果');
    expect(state.grantAuditFilter.action, 'file.read');
    expect(state.grantAuditLoading, isFalse, reason: '被接管后 loading 不能被旧请求关掉又开着');
  });

  test('拉失败保留已有列表，筛选条件不前进，错误记下来', () async {
    await state.loadGrantAudit();
    final before = state.grantAudit;
    expect(before, hasLength(1));

    await state.loadGrantAudit(filter: const GrantAuditFilter().withAction('boom'));
    expect(state.grantAudit, same(before), reason: '失败不该清空已有记录');
    expect(state.grantAuditFilter.action, isNull, reason: '失败的条件不能装作生效了');
    expect(state.lastError, contains('授权审计加载失败'));
    expect(state.grantAuditLoading, isFalse);
  });
}
