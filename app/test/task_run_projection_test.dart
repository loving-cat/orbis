// Node 在 task-transport.mjs 中校验每条投影，Flutter 用同一份数据回放各入口。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/task_run_controller.dart';
import 'package:pi_bot/task_run_merge.dart';
import 'package:pi_bot/task_run_models.dart';
import 'package:pi_bot/widgets/task_run_card.dart';
import 'package:pi_bot/widgets/task_run_sheet.dart';

typedef _Json = Map<String, dynamic>;
final _fixture = jsonDecode(File('../server/tests/fixtures/task-transport.json').readAsStringSync()) as _Json;

_Json _frame(String name, {int version = 2, int revision = 1, int? detail}) => {
  ..._fixture['parent'] as _Json,
  ..._fixture['frames'][name] as _Json,
  'storeVersion': version,
  'revision': revision,
  if (detail != null) 'waterfall': {'durationMs': detail, 'items': []},
};

class _DelayedApi extends Api {
  _DelayedApi(this.response) : super('http://127.0.0.1:1', 'fixture');
  final Future<_Json> response;

  @override
  Future<_Json> get(String path, {Map<String, String>? query}) => response;
}

class _PageApi extends Api {
  _PageApi(this.pages) : super('http://127.0.0.1:1', 'fixture');
  final List<_Json> pages;
  final calls = <String?>[];
  final details = <String>[];

  @override
  Future<_Json> get(String path, {Map<String, String>? query}) async {
    if (path != '/api/task-runs') {
      details.add(path);
      return {};
    }
    calls.add(query?['cursor']);
    return pages[calls.length - 1];
  }
}

void main() {
  group('独立的子任务摘要版本', () {
    test('相同父版本经事件、列表推进和暂停恢复，重复及倒序均无效', () {
      final merge = TaskRunMerge();
      TaskRunMergeResult event(String frame) => merge.applyEvent({'taskRun': _frame(frame)});
      TaskRunMergeResult page(String frame) => merge.applySnapshot({
        'tasks': [_frame(frame)],
      });
      TaskRun current() => merge.byId('root')!;
      expect(event('running').changed, isTrue);
      expect(event('paused').changed, isTrue);
      expect(current().childrenSummary!.waiting, 1);
      expect(page('running').changed, isFalse);
      expect(page('resumed').changed, isTrue);
      expect(current().childrenSummary!.waiting, 0);
      expect(event('paused').changed, isFalse);
      expect(page('finished').changed, isTrue, reason: '子版本相同，非终态到终态');
      expect(event('resumed').changed, isFalse);
      expect(event('finished').changed, isFalse);
      expect(current().childrenSummary!.done, 1);
      expect(current().sequence, 7);
      expect(current().storeVersion, 2);
      expect(merge.cursor, 2);
      expect(page('mixed').changed, isTrue, reason: '新增分工也能推进');
      expect(current().childrenSummary!.total, 3);
      expect(page('empty').changed, isFalse);
      expect(event('finished').changed, isFalse);
    });

    test('同一子版本不能在非终态之间猜顺序，终态之间也不能互相覆盖', () {
      final merge = TaskRunMerge();
      merge.applyEvent({'taskRun': _frame('running')});
      final tiedPause = _frame('paused')
        ..['childrenVersion'] = [
          ['a', 1, 'paused_user'],
        ];
      expect(merge.applyEvent({'taskRun': tiedPause}).changed, isFalse);
      expect(merge.applyEvent({'taskRun': _frame('cancelled')}).changed, isTrue);
      final tie = _frame('finished')
        ..['childrenVersion'] = [
          ['a', 4, 'completed'],
        ];
      expect(
        merge.applySnapshot({
          'tasks': [tie],
        }).changed,
        isFalse,
      );
      expect(merge.byId('root')!.childrenSummary!.done, 0);
      expect(merge.byId('root')!.childrenSummary!.cancelled, 1);
      expect(merge.byId('root')!.childrenSummary!.participants.single.following, isFalse);
    });

    test('同父版本只刷新摘要和分工状态，迟到详情不覆盖当前摘要或明细', () {
      final merge = TaskRunMerge();
      _Json planned(String status) => {
        'steps': [
          {'index': 1, 'title': '调查', 'status': status},
        ],
      };
      final first = _frame('running', detail: 10)..['plan'] = planned('dispatched');
      merge.applyDetail(TaskRun.fromJson(first));
      final update = _frame('finished')
        ..['plan'] = planned('completed')
        ..['title'] = '旧标题'
        ..['state'] = 'queued';
      merge.applyEvent({'taskRun': update});
      final current = merge.byId('root')!;
      expect(current.childrenSummary!.done, 1);
      expect(current.title, '报告');
      expect(current.state, 'running');
      expect(current.plan!.steps.single.status, 'completed');
      expect(current.waterfall!.durationMs, 10);
      expect(current.departmentId, 'dept');
      expect(current.withDetail().departmentId, 'dept');
      expect(current.childrenComplete, isTrue);
      expect(current.withDetail().childrenVersion, same(current.childrenVersion));
      merge.applyDetail(TaskRun.fromJson(_frame('finished', detail: 20)));
      merge.applyDetail(TaskRun.fromJson(_frame('running', detail: 30)));
      expect(merge.byId('root')!.waterfall!.durationMs, 20);
      expect(merge.byId('root')!.childrenSummary!.done, 1);
      merge.applyDetail(TaskRun.fromJson(_frame('mixed', detail: 40)));
      expect(merge.byId('root')!.waterfall!.durationMs, 40);
      expect(merge.byId('root')!.childrenSummary!.total, 3);
    });

    test('部分扫描、缺分量和分量交叉倒退都不能清除缓存，父记录仍独立前进', () {
      final merge = TaskRunMerge();
      merge.applyDetail(TaskRun.fromJson(_frame('mixed', detail: 10)));
      final crossing = _frame('mixed')
        ..['childrenVersion'] = [
          ['a', 2, 'completed'],
          ['b', 9, 'running'],
          ['c', 2, 'cancelled'],
        ];
      expect(merge.applyEvent({'taskRun': crossing}).changed, isFalse);
      final broken = _frame('partial', version: 3, detail: 1)..['state'] = 'blocked';
      merge.applyDetail(TaskRun.fromJson(broken));
      expect(merge.byId('root')!.state, 'blocked');
      expect(merge.byId('root')!.childrenSummary?.total, 3);
      expect(merge.byId('root')!.waterfall?.durationMs, 10);
      merge.applySnapshot({
        'tasks': [_frame('running', version: 4)],
      });
      expect(merge.byId('root')!.storeVersion, 4);
      expect(merge.byId('root')!.childrenSummary?.total, 3);
      merge.applySnapshot({
        'tasks': [_frame('empty', version: 5, revision: 2)],
      });
      expect(merge.byId('root')!.childrenSummary, isNull);
      expect(merge.byId('root')!.waterfall, isNull);
      expect(merge.applyEvent({'taskRun': _frame('mixed', version: 6)}).stale, isTrue);
    });

    test('缺失、重复、损坏的版本信息和非完整来源都不能证明摘要较新', () {
      final merge = TaskRunMerge();
      merge.applySnapshot({
        'tasks': [_frame('running')],
      });
      for (final bad in [
        null,
        '9',
        [],
        [
          ['a', '9', 'completed'],
        ],
        [
          ['a', -1, 'completed'],
        ],
        [
          ['a', 10, 'completed'],
          ['a', 10, 'completed'],
          ['c', 10, 'cancelled'],
        ],
      ]) {
        final invalid = _frame('mixed')..['childrenVersion'] = bad;
        expect(merge.applyEvent({'taskRun': invalid}).changed, isFalse);
      }
      final partial = _frame('paused')..['childrenComplete'] = false;
      final mismatched = _frame('finished')
        ..['childrenVersion'] = [
          ['a', 3, 'running'],
        ];
      expect(merge.applyEvent({'taskRun': mismatched}).changed, isFalse);
      expect(merge.applyEvent({'taskRun': partial}).changed, isFalse);
      expect(merge.byId('root')!.childrenSummary!.running, 1);
    });

    test('列表里别的任务有坏文件，不影响自己标了完整的任务更新分工', () {
      final merge = TaskRunMerge();
      merge.applySnapshot({'tasks': [_frame('running')]});
      expect(merge.byId('root')!.childrenSummary!.running, 1);
      merge.applySnapshot({
        'sourceComplete': false,
        'tasks': [_frame('paused')],
      });
      expect(merge.byId('root')!.childrenSummary!.waiting, 1);
      merge.applySnapshot({
        'sourceComplete': false,
        'tasks': [_frame('resumed')..remove('childrenComplete')],
      });
      expect(merge.byId('root')!.childrenSummary!.waiting, 1, reason: '没标完整的仍按整个目录算');
    });

    test('坏扫描的明细不能混入新父记录，同一父版本也不能改版', () {
      final merge = TaskRunMerge();
      merge.applyEvent({'taskRun': _frame('mixed')});
      final broken = _frame('running', version: 3, detail: 20);
      merge.applyEvent({'sourceComplete': false, 'taskRun': broken});
      expect(merge.byId('root')!.childrenSummary!.total, 3);
      expect(merge.byId('root')!.waterfall, isNull);
      merge.applyEvent({'taskRun': _frame('empty', version: 3, revision: 2)});
      expect(merge.byId('root')!.revision, 1);
      expect(merge.byId('root')!.childrenSummary!.total, 3);
    });

    test('先发的分页响应不能覆盖其后 WS 报告的不完整扫描，下一次完整查询才恢复', () async {
      final response = Completer<_Json>();
      final controller = TaskRunController(api: _DelayedApi(response.future));
      addTearDown(controller.dispose);
      controller.applyEvent({'taskRun': _frame('paused')});
      final refresh = controller.refresh();
      controller.applyEvent({'taskRun': _frame('partial'), 'sourceComplete': false});
      expect(controller.activeComplete, isFalse);
      response.complete({
        'sourceComplete': true,
        'complete': true,
        'hasMore': false,
        'tasks': [_frame('running')],
      });
      await refresh;
      expect(controller.activeComplete, isFalse);
      expect(controller.loading, isFalse);
      expect(controller.tasks.single.childrenSummary!.waiting, 1);
      await controller.refresh();
      expect(controller.activeComplete, isTrue);
    });

    test('WS 坏扫描不标完整，较新 hello 不受上次分页影响', () async {
      final response = Completer<_Json>();
      final controller = TaskRunController(api: _DelayedApi(response.future));
      addTearDown(controller.dispose);
      void hello(String frame) => controller.applyHello({
        'serverInstanceId': 'server',
        'taskRuns': [_frame(frame)],
        'taskRunMeta': {'activeComplete': true, 'activeCount': 1},
      });
      hello('running');
      controller.applyEvent({'taskRun': _frame('paused'), 'sourceComplete': false});
      expect(controller.activeComplete, isFalse);
      expect(controller.tasks.single.childrenSummary!.running, 1);
      final refresh = controller.refresh();
      hello('resumed');
      response.complete({
        'sourceComplete': false,
        'complete': false,
        'tasks': [_frame('partial')],
      });
      await refresh;
      expect(controller.activeComplete, isTrue);
      expect(controller.loading, isFalse);
      expect(controller.tasks.single.childrenSummary!.running, 1);
    });

    test('旧协议同版本去重，新版本可用，旧详情只能补明细', () {
      final merge = TaskRunMerge();
      final legacy = _frame('legacy');
      merge.applyEvent({'taskRun': legacy});
      final late = _frame('legacy', detail: 8)..['childrenSummary'] = null;
      merge.applyDetail(TaskRun.fromJson(late));
      expect(merge.byId('root')!.childrenSummary?.running, 1);
      expect(merge.byId('root')!.waterfall!.durationMs, 8);
      expect(
        merge.applySnapshot({
          'tasks': [legacy],
        }).changed,
        isFalse,
      );
      expect(merge.applyEvent({'taskRun': _frame('legacy', version: 3)}).changed, isTrue);
      expect(merge.applyEvent({'taskRun': _frame('paused', version: 4)}).changed, isTrue);
      expect(merge.applyEvent({'taskRun': _frame('legacy', version: 4)}).changed, isFalse);
      expect(merge.byId('root')!.childrenSummary!.waiting, 1);
    });

    test('重连沿用版本顺序，部分摘要不能覆盖，恢复后同一父版本可补全', () {
      final controller = TaskRunController();
      addTearDown(controller.dispose);
      void hello(String name) => controller.applyHello({
        'serverInstanceId': 'server',
        'taskRuns': [_frame(name)],
        'taskRunMeta': {'activeComplete': name != 'partial', 'activeCount': 1},
      });
      hello('running');
      hello('paused');
      hello('running');
      hello('partial');
      expect(controller.activeComplete, isFalse);
      expect(controller.tasks.single.childrenSummary!.waiting, 1);
      hello('resumed');
      expect(controller.tasks.single.childrenSummary!.running, 1);
      expect(controller.activeComplete, isTrue);
      controller.resetForServer('server');
      hello('partial');
      hello('paused');
      expect(controller.tasks.single.childrenSummary!.waiting, 1);
    });
  });

  group('多页活跃任务', () {
    test('坏页即使后面有完整尾页也不能标全，不以缺席推断删除或发起补拉', () async {
      final api = _PageApi([
        {
          'sourceComplete': false,
          'complete': false,
          'hasMore': true,
          'nextCursor': 'n',
          'tasks': [_frame('partial')],
        },
        {'sourceComplete': true, 'complete': true, 'hasMore': false, 'tasks': []},
        {
          'sourceComplete': true,
          'complete': true,
          'hasMore': false,
          'tasks': [_frame('paused')],
        },
      ]);
      final controller = TaskRunController(api: api);
      addTearDown(controller.dispose);
      controller.merge.applySnapshot({
        'tasks': [
          _frame('running'),
          {..._frame('running'), 'id': 'other'},
        ],
      });
      await controller.refresh();
      expect(api.calls, [null, 'n']);
      expect(controller.activeComplete, isFalse);
      expect(api.details, isEmpty);
      expect(controller.tasks.length, 2);
      await controller.refresh();
      expect(controller.activeComplete, isTrue);
      expect(controller.merge.byId('root')!.childrenSummary!.waiting, 1);
      expect(api.details, ['/api/task-runs/other']);
    });

    test('无下页、没有有效游标、游标打转或超过页限都停止，旧协议仍能翻页', () async {
      Future<void> check(List<_Json> pages, List<String?> cursors, {bool complete = false}) async {
        final api = _PageApi(pages);
        final controller = TaskRunController(api: api);
        addTearDown(controller.dispose);
        await controller.refresh();
        expect(api.calls, cursors);
        expect(controller.error, isNull);
        expect(controller.activeComplete, complete);
      }

      await check(
        [
          {'sourceComplete': false, 'complete': false, 'hasMore': false, 'nextCursor': 'old'},
        ],
        [null],
      );
      await check(
        [
          {'complete': false, 'hasMore': true},
        ],
        [null],
      );
      await check(
        [
          {'complete': false, 'hasMore': true, 'nextCursor': ' '},
        ],
        [null],
      );
      await check(
        [
          for (final c in ['a', 'b', 'a']) {'hasMore': true, 'nextCursor': c},
        ],
        [null, 'a', 'b'],
      );
      await check(
        [
          for (var i = 0; i < 10; i++) {'hasMore': true, 'nextCursor': '$i'},
        ],
        [null, for (var i = 0; i < 9; i++) '$i'],
      );
      await check(
        [
          {'complete': false, 'nextCursor': 'v1'},
          {'complete': true},
        ],
        [null, 'v1'],
        complete: true,
      );
    });
  });

  testWidgets('卡片只显示仍在跟进的成员，详情区分人数、任务数和取消', (tester) async {
    final state = AppState();
    addTearDown(state.dispose);
    state.taskRuns.applyHello({
      'taskRuns': [_frame('mixed')],
    });
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          home: Scaffold(
            body: TaskRunDetailInline(state: state, taskRunId: 'root'),
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.textContaining('甲 在跟'), findsOneWidget);
    expect(find.textContaining('乙 在跟'), findsNothing);
    expect(find.textContaining('子任务已完成 1/3'), findsWidgets);
    expect(find.textContaining('已取消 1'), findsWidgets);
    expect(find.textContaining('2 人参与'), findsOneWidget);
    expect(find.textContaining('· 乙　已取消'), findsOneWidget);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: TaskRunCard(task: TaskRun.fromJson(_frame('cancelled')))),
      ),
    );
    expect(find.textContaining('在跟'), findsNothing);
    expect(find.textContaining('已取消 1'), findsOneWidget);
  });
}
