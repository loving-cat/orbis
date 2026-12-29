import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/pinned_http.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Remote extends AppState {
  final switches = <String>[];
  @override
  void disconnect({bool keepConfig = false}) {
    switches.add('disconnect $serverUrl');
    super.disconnect(keepConfig: keepConfig);
  }

  @override
  void connect() => switches.add('connect $serverUrl');
  @override
  Future<void> loadOnboarding() async {}
}

class _Late extends Api {
  _Late() : super('https://old.example.invalid', 'old');
  final pending = Completer<void>();
  @override
  Future<Map<String, dynamic>> post(
    String path, [
    Map<String, dynamic>? body,
    String? channel,
  ]) async {
    await pending.future;
    return {
      'room': {'id': 'dm_chief', 'name': 'stale', 'kind': 'dm'},
    };
  }

  @override
  Future<Map<String, dynamic>> delete(String path) async {
    await pending.future;
    return {};
  }

  @override
  Future<Map<String, dynamic>> patch(
    String path,
    Map<String, dynamic> body,
  ) async {
    await pending.future;
    return {
      'task': {'id': 'b', 'title': 'old'},
    };
  }

  @override
  Future<Map<String, dynamic>> get(
    String path, {
    Map<String, String>? query,
  }) async {
    await pending.future;
    final rows = [
      {'id': 'old'},
    ];
    return {
      'servers': rows,
      'items': rows,
      'lessons': rows,
      'automations': rows,
      'tasks': rows,
      'requests': rows,
      'devices': rows,
    };
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const before = 'https://old.example.invalid';
  const next = 'https://next.example.invalid';
  final oldPin = 'ab' * 32;
  final newPin = 'cd' * 32;
  late _Remote state;
  late _Late old;
  late SharedPreferences prefs;
  Map<String, dynamic> snapshot() => {
    'server': {'hostname': 'new'},
    'bots': [
      {'id': 'new', 'name': 'new'},
    ],
    'rooms': [
      {
        'id': 'dm_chief',
        'kind': 'dm',
        'name': 'new',
        'botIds': ['new'],
      },
    ],
    'pendingConfirmationIds': [],
    'modelGroups': [],
  };
  Future<void> move() => state.useToken(
    next,
    'new-device',
    fingerprint: newPin,
    device: 'new-name',
  );
  setUp(() async {
    final original = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = original);
    SharedPreferences.setMockInitialValues({
      'server_url': before,
      'server_token': 'old',
      'device_name': 'old-name',
      'server_tls_fingerprint': oldPin,
    });
    prefs = await SharedPreferences.getInstance();
    old = _Late();
    state = _Remote()
      ..serverUrl = before
      ..token = 'old'
      ..serverFingerprint = oldPin
      ..deviceName = 'old-name'
      ..api = old
      ..bots = [Bot(id: 'old', name: 'old')]
      ..link = LinkState.online;
    addTearDown(state.dispose);
  });

  void unchanged() {
    expect(state.api, same(old));
    expect(state.serverUrl, before);
    expect(state.serverFingerprint, oldPin);
    expect(state.token, 'old');
    expect(state.link, LinkState.online);
    expect(state.switches, isEmpty);
    expect(state.bots.single.id, 'old');
    expect(prefs.getString('server_url'), before);
    expect(prefs.getString('server_token'), 'old');
    expect(prefs.getString('server_tls_fingerprint'), oldPin);
    expect(prefs.getString('device_name'), 'old-name');
  }

  for (final status in [401, 302, 200]) {
    test('无效 token、重定向或非状态响应保持旧服务器与指纹 $status', () async {
      final original = HttpOverrides.current;
      await http.runWithClient(() async {
        await expectLater(move(), throwsA(isA<ApiException>()));
      }, () => MockClient((_) async => http.Response('{}', status)));
      unchanged();
      expect(HttpOverrides.current, same(original));
    });
  }

  test('校验成功才断旧连接、安装指纹并清理所有旧服务数据', () async {
    state
      ..pairing = {'code': '123456'}
      ..pairingLoadFailed = true
      ..devices = [
        {'id': 'old'},
      ]
      ..skills = [LibrarySkill(id: 'old', title: 'old')]
      ..skillsLoaded = true
      ..lessons = [
        LibraryLesson.fromJson({'id': 'old'}),
      ]
      ..lessonsLoaded = true
      ..lessonEdges = [
        LessonEdge.fromJson({'from': 'old'}),
      ]
      ..sites = [
        SiteSystem.fromJson({'id': 'old'}),
      ]
      ..sitesLoaded = true
      ..mcpServers = [
        McpServer.fromJson({'id': 'old'}),
      ]
      ..mcpLoaded = true
      ..summaries = [
        ChiefSummary.fromJson({'id': 'old'}),
      ]
      ..automations = [
        Automation.fromJson({'id': 'old'}),
      ]
      ..localCapabilities = LocalCapabilities()
      ..onboardingLoaded = true
      ..onboardingSkipped = true
      ..onboardingSavedProjectId = 'old'
      ..modelSetupSkipped = true
      ..decision = {'enabled': true}
      ..messages['dm_chief'] = []
      ..typing['dm_chief'] = true
      ..workingBots['dm_chief'] = {'old'}
      ..retryingBots['old'] = {}
      ..setDraft('dm_chief', '旧主机的内容');
    var observed = false;
    await http.runWithClient(
      move,
      () => MockClient((request) async {
        expect((HttpOverrides.current as FingerprintPin).fingerprint, newPin);
        expect(request.url.toString(), '$next/api/state');
        expect(request.followRedirects, isFalse);
        expect(request.headers['authorization'], 'Bearer new-device');
        unchanged();
        observed = true;
        return http.Response(jsonEncode(snapshot()), 200);
      }),
    );
    expect(observed, isTrue);
    expect(state.switches, ['disconnect $before', 'connect $next']);
    expect(prefs.getString('server_token'), 'new-device');
    expect(state.serverUrl, next);
    expect(state.serverFingerprint, newPin);
    expect(state.bots.single.id, 'new');
    expect(state.rooms.single.name, 'new');
    for (final list in [
      state.skills,
      state.lessons,
      state.lessonEdges,
      state.mcpServers,
      state.sites,
      state.devices,
      state.summaries,
      state.automations,
    ]) {
      expect(list, isEmpty);
    }
    for (final flag in [
      state.pairingLoadFailed,
      state.sitesLoaded,
      state.mcpLoaded,
      state.skillsLoaded,
      state.lessonsLoaded,
      state.onboardingLoaded,
      state.onboardingSkipped,
      state.modelSetupSkipped,
    ]) {
      expect(flag, isFalse);
    }
    expect(state.onboardingSavedProjectId, isNull);
    expect(state.localCapabilities, isNull);
    expect(state.decision['enabled'], isFalse);
    expect(state.pairing, isNull);
    expect(state.draftFor('dm_chief'), isEmpty);
    for (final map in [
      state.messages,
      state.typing,
      state.workingBots,
      state.retryingBots,
    ]) {
      expect(map, isEmpty);
    }
  });

  test('旧格式普通草稿归属原主机，换机后即使重启也不会串到同名私聊', () async {
    await prefs.setString('room_drafts', jsonEncode({'dm_chief': '旧草稿'}));
    await state.loadDrafts();
    expect(state.draftFor('dm_chief'), '旧草稿');
    await http.runWithClient(
      move,
      () => MockClient((_) async => http.Response(jsonEncode(snapshot()), 200)),
    );
    expect(state.draftFor('dm_chief'), isEmpty);
    final restarted = _Remote()
      ..serverUrl = next
      ..token = 'new-device';
    addTearDown(restarted.dispose);
    await restarted.loadDrafts();
    expect(restarted.draftFor('dm_chief'), isEmpty);
    await http.runWithClient(
      () => restarted.useToken(before, 'old', fingerprint: oldPin),
      () => MockClient((_) async => http.Response(jsonEncode(snapshot()), 200)),
    );
    expect(restarted.draftFor('dm_chief'), '旧草稿');
  });

  test('状态嵌套结构错误时保留旧身份', () async {
    for (final malformed in [
      {'policy': 'invalid'},
      {
        'tasks': [
          {'id': 1},
        ],
      },
      {
        'context': {'r:b': false},
      },
      {
        'rooms': [
          {'id': 'r', 'botIds': false},
        ],
      },
    ]) {
      await http.runWithClient(
        () async {
          await expectLater(move(), throwsA(isA<ApiException>()));
        },
        () => MockClient(
          (_) async =>
              http.Response(jsonEncode({...snapshot(), ...malformed}), 200),
        ),
      );
      unchanged();
    }
  });

  test('旧主机挂起的能力、汇总与任务响应不会污染新连接', () async {
    final loads = [
      state.loadMcpServers(),
      state.loadLessons(),
      state.loadSummaries(),
      state.refreshTasks(),
      state.refreshAutomations(),
      state.loadPairRequests(),
    ];
    await http.runWithClient(
      move,
      () => MockClient((_) async => http.Response(jsonEncode(snapshot()), 200)),
    );
    old.pending.complete();
    await Future.wait(loads);
    for (final list in [
      state.mcpServers,
      state.lessons,
      state.summaries,
      state.tasks,
      state.automations,
      state.pairRequests,
    ]) {
      expect(list, isEmpty);
    }
    expect(state.lastError, isNull);
  });

  for (final action in [
    'ensureDm',
    'createGroup',
    'resetSession',
    'deleteRoom',
    'records',
  ]) {
    test('切换后丢弃旧服务同 ID 的写入回执 $action', () async {
      const room = 'dm_chief';
      final actionFuture = switch (action) {
        'ensureDm' => state.ensureDm('chief'),
        'createGroup' => state.createGroup('stale'),
        'resetSession' => state.resetSession(room, keepMemory: true),
        'deleteRoom' => state.deleteRoom(room),
        _ => Future.wait([
          state.deleteTask('a'),
          state.updateTask('b', {'title': 'old'}),
          state.deleteAutomation('auto'),
          state.decideConfirmation('approval', approve: true),
        ]),
      };
      await http.runWithClient(
        move,
        () =>
            MockClient((_) async => http.Response(jsonEncode(snapshot()), 200)),
      );
      state.messages[room] = [
        Msg.fromJson({'id': 'new'}),
      ];
      state.tasks = [
        for (final id in ['a', 'b'])
          TaskItem.fromJson({'id': id, 'title': 'new'}),
      ];
      state.automations = [
        Automation.fromJson({'id': 'auto'}),
      ];
      state.setPendingConfirmationIdsForTest({'approval'});
      old.pending.complete();
      await actionFuture;
      expect(state.rooms.single.name, 'new');
      expect(state.messages[room]?.single.id, 'new');
      expect(state.tasks.map((t) => t.title), ['new', 'new']);
      expect(state.automations.single.id, 'auto');
      expect(state.isConfirmationStillPending('approval'), isTrue);
    });
  }

  test('较慢校验不会在新连接确认后覆盖它', () async {
    final delayed = Completer<http.Response>();
    final requested = Completer<void>();
    await http.runWithClient(
      () async {
        final slow = move();
        await requested.future;
        await state.useToken('https://fast.example.invalid', 'fast');
        delayed.complete(http.Response(jsonEncode(snapshot()), 200));
        await slow;
      },
      () => MockClient((request) async {
        if (request.url.host == 'next.example.invalid' &&
            !requested.isCompleted) {
          requested.complete();
          return delayed.future;
        }
        return http.Response(jsonEncode(snapshot()), 200);
      }),
    );
    expect(state.token, 'fast');
    expect(prefs.getString('server_token'), 'fast');
    expect(state.serverFingerprint, isEmpty);
    expect(state.switches.where((v) => v.startsWith('connect ')), hasLength(1));
  });
}
