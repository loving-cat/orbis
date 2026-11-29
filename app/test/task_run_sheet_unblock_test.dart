// 任务详情：「只子任务受阻」时也要能解除阻塞，点击有反馈、不连点。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/task_run_sheet.dart';

Map<String, dynamic> _task({
  required String id,
  String? parentTaskId,
  String state = 'running',
  String roomId = 'r_1',
  String? departmentId,
}) => {
  'id': id,
  'rootTaskId': parentTaskId ?? id,
  'parentTaskId': parentTaskId,
  'revision': 1,
  'sequence': 2,
  'state': state,
  'phase': state == 'blocked' ? 'needs_user' : 'active',
  'roomId': roomId,
  if (departmentId != null) 'departmentId': departmentId,
  'goal': {'requirement': '把 ERP 对接做完', 'verification': []},
  'progress': {'evidence': [], 'unmet': []},
  'flags': {},
  'openGates': [],
  'attempts': [],
  'budget': {'maxRuns': null, 'usedRuns': 0},
  'storeVersion': 1,
  'updatedAt': 1,
};

/// 只记录调用的假 Api：不碰网络。
class _FakeApi extends Api {
  _FakeApi() : super('http://127.0.0.1:1', 't');

  int controls = 0;
  int details = 0;
  String? lastControlType;

  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body, String? channel]) async {
    if (path.endsWith('/control')) {
      controls += 1;
      lastControlType = body?['type'] as String?;
    }
    return {'ok': true, 'accepted': true, 'applied': true, 'taskRun': null};
  }

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    if (path.startsWith('/api/task-runs/')) details += 1;
    return {'taskRun': null};
  }
}

class _State extends AppState {
  _State() {
    rooms = [
      Room(id: 'r_1', name: 'ERP 开发组', kind: 'group', botIds: const []),
    ];
  }

  @override
  Future<void> refresh() async {}
}

Future<void> _pumpSheet(WidgetTester tester, _State state, String taskRunId) async {
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(body: TaskRunSheet(state: state, taskRunId: taskRunId)),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('★ 只有子任务受阻时也显示「解除阻塞」；点击有提示且会刷新详情', (tester) async {
    final state = _State();
    final api = _FakeApi();
    state.taskRuns.bindApi(api);
    state.taskRuns.merge.applySnapshot({
      'tasks': [
        _task(id: 'tr_root'),
        _task(id: 'tr_kid', parentTaskId: 'tr_root', state: 'blocked'),
      ],
    });
    addTearDown(state.dispose);

    await _pumpSheet(tester, state, 'tr_root');

    final unblock = find.text('解除阻塞');
    expect(unblock, findsOneWidget, reason: '父任务没 blocked、但子任务受阻也必须能解除');

    await tester.tap(unblock);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(api.controls, 1, reason: '只发一条命令（防连点）');
    expect(api.lastControlType, 'unblock');
    expect(find.text('已解除阻塞，正在继续推进'), findsOneWidget, reason: '成功要有清晰反馈');
    expect(api.details, greaterThanOrEqualTo(1), reason: '完成后要强制刷新详情让瀑布流更新');
  });

  testWidgets('没有任何受阻（自己和子任务都正常）→ 不显示解除按钮', (tester) async {
    final state = _State();
    state.taskRuns.bindApi(_FakeApi());
    state.taskRuns.merge.applySnapshot({
      'tasks': [
        _task(id: 'tr_root'),
        _task(id: 'tr_kid', parentTaskId: 'tr_root', state: 'running'),
      ],
    });
    addTearDown(state.dispose);

    await _pumpSheet(tester, state, 'tr_root');
    expect(find.text('解除阻塞'), findsNothing);
  });
}
