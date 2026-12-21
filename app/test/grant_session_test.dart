import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/grant_view.dart';

typedef _Json = Map<String, dynamic>;

class _Service extends Api {
  _Service(this.name) : super('https://example.invalid', null);
  final String name;
  final requests = <String>[];
  Completer<_Json>? grants;
  Completer<_Json>? page;
  Completer<_Json>? summary;
  Completer<_Json>? revoke;

  _Json get data => {
    'generation': name,
    'policyRevision': 'policy-$name',
    'grants': [
      {
        'id': 'shared',
        'subject': {'botId': name},
        'actions': ['file.read'],
      },
    ],
  };
  _Json get entries => {
    'total': 4,
    'nextOffset': 1,
    'items': [
      {'at': 17, 'botId': name, 'action': 'action-$name', 'result': 'allow'},
    ],
  };
  @override
  Future<_Json> get(String path, {Map<String, String>? query}) async {
    requests.add(path);
    switch (path) {
      case '/api/grants':
        return grants?.future ?? data;
      case '/api/audit':
        return page?.future ?? entries;
      case '/api/audit/summary':
        return summary?.future ??
            {
              'total': 4,
              'byAction': {'action-$name': 4},
              'byResult': {'allow': 4},
            };
      default:
        throw StateError(path);
    }
  }

  @override
  Future<_Json> post(String path, [_Json? body, String? channel]) async {
    requests.add(path);
    return revoke?.future ?? {'revoked': 'shared'};
  }
}

void main() {
  late _Service first, second;
  late AppState app;
  setUp(() {
    first = _Service('first');
    second = _Service('second');
    app = AppState()..api = first;
  });
  tearDown(() => app.dispose());

  test('同一服务刷新保留筛选，换机和断开立即清空授权、筛选、统计和翻页游标', () async {
    for (final next in [second, null]) {
      await app.loadGrants();
      await app.loadGrantAudit(
        filter: const GrantAuditFilter(botId: 'first', windowMs: 100),
      );
      app.api = app.api;
      expect(app.grantsLoaded, isTrue);
      expect(app.grantAuditFilter.botId, 'first');
      app.api = next;
      expect(app.grants, isEmpty);
      expect(app.grantsLoaded, isFalse);
      expect(app.grantGeneration, isNull);
      expect(app.grantPolicyRevision, isNull);
      expect(app.grantAuditLoaded, isFalse);
      expect(app.grantAudit, isEmpty);
      expect(app.grantAuditFilter.isFiltered, isFalse);
      expect(app.grantAuditTotal, 0);
      expect(app.grantAuditNextOffset, isNull);
      expect(app.grantAuditSummary, isNull);
      expect(app.grantAuditLoading, isFalse);
    }
  });

  test('旧服务的授权列表或错误迟到不影响新服务', () async {
    for (final fail in [false, true]) {
      app.api = first;
      first.grants = Completer<_Json>();
      final pending = app.loadGrants();
      app.api = second;
      await app.loadGrants();
      app.lastError = 'current';
      if (fail) {
        first.grants!.completeError(ApiException('previous'));
      } else {
        first.grants!.complete(first.data);
      }
      await pending;
      expect(app.grants.single.botId, 'second');
      expect(app.grantGeneration, 'second');
      expect(app.grantPolicyRevision, 'policy-second');
      expect(app.lastError, 'current');
    }
  });

  test('刷新后旧请求不可将已经收回的授权加回来', () async {
    final gate = first.grants = Completer<_Json>();
    final initial = app.loadGrants();
    first.grants = Completer<_Json>()..complete({'grants': []});
    await app.loadGrants();
    gate.complete(first.data);
    await initial;
    expect(app.grantsLoaded, isTrue);
    expect(app.grants, isEmpty);
  });

  test('翻页途中切换服务端，旧页不触发汇总或写入新服务', () async {
    await app.loadGrantAudit();
    first.page = Completer<_Json>();
    first.requests.clear();
    final pending = app.loadMoreGrantAudit();
    expect(app.grantAuditLoading, isTrue);
    app.api = second;
    expect(app.grantAuditLoading, isFalse);
    first.page!.complete(first.entries);
    await pending;
    expect(first.requests, ['/api/audit']);
    expect(app.grantAudit, isEmpty);
    expect(app.grantAuditSummary, isNull);
    expect(app.grantAuditLoaded, isFalse);
  });

  test('旧汇总迟到失败不能清空新服务汇总', () async {
    first.summary = Completer<_Json>();
    final pending = app.loadGrantAudit();
    await Future<void>.delayed(Duration.zero);
    expect(first.requests, contains('/api/audit/summary'));
    app.api = second;
    await app.loadGrantAudit();
    first.summary!.completeError(ApiException('previous'));
    await pending;
    expect(app.grantAudit.single.botId, 'second');
    expect(app.grantAuditSummary?.byAction, {'action-second': 4});
  });

  test('旧收回请求完成时不会触发新服务刷新', () async {
    await app.loadGrants();
    first.revoke = Completer<_Json>();
    final pending = app.revokeGrant('shared');
    app.api = second;
    first.revoke!.complete({'revoked': 'shared'});
    await pending;
    expect(first.requests.last, '/api/grants/shared/revoke');
    expect(second.requests, isEmpty);
    expect(app.grants, isEmpty);
  });
}
