import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';

class _Backend extends Api {
  _Backend() : super('https://example.invalid', null);
  final responses = <String, Map<String, dynamic>>{};
  final requests = <String>[];
  Completer<void>? pending;
  Completer<void>? reading;
  int policyRequests = 0;

  Future<Map<String, dynamic>> _fetch(String path, {bool read = false}) async {
    requests.add(path);
    await (read ? reading : pending)?.future;
    final response = responses[path];
    if (response == null) throw ApiException('offline');
    return response;
  }

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) =>
      _fetch(path, read: true);
  @override
  Future<Map<String, dynamic>> patch(String path, Map<String, dynamic> body) =>
      _fetch(path);
  @override
  Future<Map<String, dynamic>> post(
    String path, [
    Map<String, dynamic>? body,
    String? channel,
  ]) => _fetch(path);
  @override
  Future<Map<String, dynamic>> patchPolicy(Map<String, dynamic> body) {
    policyRequests++;
    return _fetch('/api/policy');
  }
}

void main() {
  late _Backend api;
  late AppState state;
  setUp(() {
    api = _Backend();
    state = AppState()
      ..api = api
      ..userName = 'start';
  });
  tearDown(() => state.dispose());
  final models = [
    {'id': 'a'},
  ];
  final patch = {
    'name': 'New group',
    'baseUrl': 'https://example.invalid',
    'api': 'openai-completions',
    'models': models,
  };
  Map<String, dynamic> group(String name) => {
    ...patch,
    'name': name,
    'id': 'demo',
    'hasKey': true,
    'keyMasked': 'a…b',
  };

  test('读取和保存模型组时只显示服务端约定的密钥掩码', () async {
    for (final mask in ['xy…', 'abcdef…1234']) {
      expect(
        ModelGroup.fromJson({...group('demo'), 'keyMasked': mask}).keyMasked,
        mask,
      );
    }
    for (final bad in [
      'plaintext',
      'prefix-too-long…1234',
      'ab…cd…',
      2,
      null,
    ]) {
      final response = {...group('demo'), 'keyMasked': bad};
      expect(ModelGroup.fromJson(response).keyMasked, '••••');
      api.responses['/api/model-groups/demo'] = {'group': response};
      expect(await state.saveModelGroup({...patch, 'id': 'demo'}), isNull);
      expect(state.modelGroups.single.keyMasked, '••••');
    }
    expect(ModelGroup.fromJson({'id': 'none'}).keyMasked, isEmpty);
  });

  test('PATCH 以已确认的规范化结果更新四类设置，不依赖第二次全量读取', () async {
    api.responses.addAll({
      '/api/user': {
        'user': {'name': 'Alex'},
      },
      '/api/policy': {
        'policy': {'dangerous': 'ask', 'requireProof': true},
      },
      '/api/group-limits': {
        'limits': {'leadTurns': 48, 'maxSteps': 120},
      },
      '/api/decision': {
        'decision': {
          'mode': 'typesafe',
          'enabled': true,
          'hasApiKey': true,
          'extra': 'ignored',
        },
      },
    });
    state.groupLimits = {'memberTurns': 5};
    expect(await state.saveUserName(' Alex '), isTrue);
    expect(state.userName, 'Alex');
    expect(await state.savePolicy({'dangerous': 'ask'}), isTrue);
    expect(api.policyRequests, 1);
    expect(state.policy['dangerous'], 'ask');
    expect(
      await state.saveGroupLimits({'leadTurns': 48, 'maxSteps': 120}),
      isTrue,
    );
    expect(state.groupLimits, {
      'memberTurns': 5,
      'leadTurns': 48,
      'maxSteps': 120,
    });
    final result = await state.saveDecision({
      'enabled': true,
      'apiKey': 'draft',
    });
    expect(result?['hasApiKey'], isTrue);
    expect(state.decision['enabled'], isTrue);
    expect(state.decision['hasApiKey'], isTrue);
    expect(state.decision.containsKey('apiKey'), isFalse);
    expect(state.decision.containsKey('extra'), isFalse);
    expect(api.requests, isNot(contains('/api/state')));
  });

  test('损坏响应、无关字段、越界整数和密钥未确认均不算成功', () async {
    api.responses.addAll({
      '/api/user': {
        'user': {'name': 123},
      },
      '/api/policy': {
        'policy': {'dangerous': 'always'},
      },
      '/api/group-limits': {
        'limits': {'maxRuns': 51},
      },
      '/api/decision': {
        'decision': {'enabled': true, 'hasApiKey': false},
      },
    });
    final old = state.decision;
    expect(await state.saveUserName('other'), isFalse);
    expect(await state.savePolicy({'dangerous': 'ask'}), isFalse);
    expect(await state.saveGroupLimits({'maxRuns': 31}), isFalse);
    expect(await state.saveDecision({'apiKey': 'draft'}), isNull);
    api.responses['/api/decision'] = {
      'decision': {
        'mode': 'typesafe',
        'apiKey': 'should-not-be-used',
        'hasApiKey': true,
      },
    };
    expect(await state.saveDecision({'mode': 'typesafe'}), isNull);
    api.responses['/api/group-limits'] = {
      'limits': {'maxRuns': 4},
    };
    expect(await state.saveGroupLimits({'leadTurns': 5}), isFalse);
    expect(state.userName, 'start');
    expect(state.decision, same(old));
    expect(state.groupLimits, isEmpty);
  });

  test('新增与编辑模型组直接采用已脱敏响应，不依赖重拉且不重复插入', () async {
    api.responses['/api/model-groups'] = {'group': group('New group')};
    expect(await state.saveModelGroup(patch), isNull);
    expect(state.modelGroupsLoaded, isTrue);
    expect(state.modelGroups.single.name, 'New group');
    api.responses['/api/model-groups/demo'] = {'group': group('Updated')};
    expect(
      await state.saveModelGroup({...patch, 'name': 'Updated', 'id': 'demo'}),
      isNull,
    );
    expect(state.modelGroups.single.name, 'Updated');
    expect(state.modelGroups.single.models.single.id, 'a');
    expect(api.requests, ['/api/model-groups', '/api/model-groups/demo']);
  });

  test('断线、模型组详情损坏、编辑响应 ID 不一致均拒绝关闭编辑器', () async {
    state.api = null;
    expect(await state.saveModelGroup(patch), isNotNull);
    state.api = api;
    for (final data in [
      {},
      {'id': 'x'},
      {...group('name'), 'models': []},
      {
        ...group('name'),
        'models': [1],
      },
      {
        ...group('name'),
        'models': [
          {'id': ''},
        ],
      },
      {...group('name'), 'apiKey': 'do-not-store'},
    ]) {
      api.responses['/api/model-groups'] = {'group': data};
      expect(await state.saveModelGroup(patch), isNotNull);
    }
    api.responses['/api/model-groups/demo'] = {
      'group': {...group('bad'), 'id': 'other'},
    };
    expect(await state.saveModelGroup({...patch, 'id': 'demo'}), isNotNull);
    expect(state.modelGroups, isEmpty);
    expect(state.modelGroupsLoaded, isFalse);
  });

  test('在途保存切换主机后迟到的确认和报错都丢弃', () async {
    api.pending = Completer<void>();
    api.responses['/api/user'] = {
      'user': {'name': 'Old'},
    };
    api.responses['/api/model-groups'] = {'group': group('Old')};
    final username = state.saveUserName('Old');
    final saving = state.saveModelGroup(patch);
    final failure = state.saveGroupLimits({'maxRuns': 4});
    state.api = _Backend();
    state.lastError = 'new error';
    api.pending!.complete();
    expect(await username, isFalse);
    expect(await saving, isNotNull);
    expect(await failure, isFalse);
    expect(state.userName, 'start');
    expect(state.modelGroups, isEmpty);
    expect(state.lastError, 'new error');
  });

  test('切换主机后忽略旧服务端的技能、网站和本机能力列表', () async {
    api.reading = Completer<void>();
    api.responses.addAll({
      '/api/skills': {
        'skills': [
          {'id': 'old', 'title': 'old'},
        ],
      },
      '/api/sites': {
        'sites': [
          {'id': 'old', 'name': 'old', 'baseUrl': 'https://old.example'},
        ],
      },
      '/api/local-capabilities': {
        'skills': [
          {'title': 'old'},
        ],
      },
    });
    final pending = [
      state.loadSkills(),
      state.loadSites(),
      state.loadLocalCapabilities(),
    ];
    state.api = _Backend();
    state.skills = [LibrarySkill(id: 'new', title: 'new')];
    state.sites = [
      SiteSystem(id: 'new', name: 'new', baseUrl: 'https://new.example'),
    ];
    final newest = LocalCapabilities();
    state.localCapabilities = newest;
    api.reading!.complete();
    await Future.wait(pending);
    expect(state.skills.single.id, 'new');
    expect(state.sites.single.id, 'new');
    expect(state.localCapabilities, same(newest));
  });

  test('保存前发出的旧状态刷新不能覆盖之后成功保存的设置', () async {
    api.reading = Completer<void>();
    api.responses.addAll({
      '/api/state': {
        'user': {'name': 'older'},
      },
      '/api/user': {
        'user': {'name': 'Alex'},
      },
    });
    final stale = state.refresh();
    final update = state.saveUserName('Alex');
    await Future<void>.delayed(Duration.zero);
    api.reading!.complete();
    await stale;
    expect(await update, isTrue);
    expect(state.userName, 'Alex');
  });

  test('保存发出后新的 WS 用户、策略和预算不能被迟到的确认覆盖', () async {
    api.pending = Completer<void>();
    api.responses.addAll({
      '/api/user': {
        'user': {'name': 'Old'},
      },
      '/api/policy': {
        'policy': {'dangerous': 'ask'},
      },
      '/api/group-limits': {
        'limits': {'maxRuns': 5},
      },
    });
    final saves = [
      state.saveUserName('Old'),
      state.savePolicy({'dangerous': 'ask'}),
      state.saveGroupLimits({'maxRuns': 5}),
    ];
    state.applyServerEvent({
      't': 'user.updated',
      'user': {'name': 'New'},
    });
    state.applyServerEvent({
      't': 'policy.updated',
      'policy': {'dangerous': 'deny'},
    });
    state.applyServerEvent({
      't': 'groupLimits.updated',
      'limits': {'maxRuns': 9},
    });
    api.pending!.complete();
    final results = await Future.wait(saves);
    expect(state.userName, 'New');
    expect(state.policy['dangerous'], 'deny');
    expect(state.groupLimits['maxRuns'], 9);
    expect(results, [false, false, false]);
  });

  test('相同的推送先于 PATCH 到达可确认成功，保留推送中的其他字段', () async {
    api.pending = Completer<void>();
    api.responses['/api/group-limits'] = {
      'limits': {'maxRuns': 5, 'maxSteps': 40},
    };
    final save = state.saveGroupLimits({'maxRuns': 5});
    state.applyServerEvent({
      't': 'groupLimits.updated',
      'limits': {'maxRuns': 5, 'maxSteps': 80},
    });
    api.pending!.complete();
    expect(await save, isTrue);
    expect(state.groupLimits, {'maxRuns': 5, 'maxSteps': 80});
  });

  test('迟到的错误不能覆盖推送后的状态', () async {
    api.pending = Completer<void>();
    final save = state.saveUserName('Old');
    state.applyServerEvent({
      't': 'user.updated',
      'user': {'name': 'New'},
    });
    api.pending!.complete();
    expect(await save, isFalse);
    expect(state.lastError, isNull);
  });

  test('同时发起两次刷新，先完成的读取不阻止后一次采用更新的结果', () async {
    final first = Completer<void>();
    final second = Completer<void>();
    api.reading = first;
    final a = state.refresh();
    api.reading = second;
    final b = state.refresh();
    api.responses['/api/state'] = {
      'user': {'name': 'A'},
    };
    first.complete();
    await a;
    api.responses['/api/state'] = {
      'user': {'name': 'B'},
    };
    second.complete();
    await b;
    expect(state.userName, 'B');
  });
}
