// 扩展动作卡走真实组件与异步交互，服务端仅用可控的台账替身。
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/extensions_controller.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/api.dart' show ApiException;
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/extension_action_card.dart';
import 'package:pi_bot/widgets/message_cards.dart';

final _id = 'xa_${'a' * 64}';
const _ext = 'assets';
Map<String, dynamic> _row(String status, {bool manual = false}) => {
  'extensionId': _ext,
  'id': _id,
  'status': status,
  'name': 'Studio',
  'title': 'Share',
  'target': '@studio',
  'summary': 'Summer 2026',
  'needsUser': status == 'pending' || manual,
  'manual': manual,
  'runAt': 1800000000000,
  'expiresAt': 4102444800000,
};
ExtensionAction _parse(Map<String, dynamic> row) => ExtensionAction.fromJson(row);

class _Ledger extends ChangeNotifier implements ExtensionsController {
  _Ledger(this.record);
  Map<String, dynamic> record;
  int reads = 0;
  final choices = <String>[];
  final images = <int>[];
  ExtensionAction? current;
  Completer<ExtensionAction>? pending;
  bool fail = false, malformed = false;
  String? host;
  @override
  int epoch = 0;
  @override
  bool get supported => true;
  @override
  int get revision => 0;
  @override
  ExtensionInfo? find(String id) =>
      host == null ? null : ExtensionInfo.fromJson({'id': id, 'enabled': true, 'status': host});
  @override
  ExtensionAction? latest(String actionId) => current;
  @override
  Future<ExtensionAction> action(String extensionId, String actionId) async {
    reads++;
    expect([extensionId, actionId], [_ext, _id]);
    if (pending != null) return pending!.future;
    if (malformed) return _parse(record);
    return _parse({
      ...record,
      'payload': {'caption': 'Full caption'},
      'preview': 'Preview',
    });
  }

  @override
  Future<ExtensionAction> decide(
    String extensionId,
    String actionId,
    String decision, {
    required String channel,
  }) async {
    expect([extensionId, actionId], [_ext, _id]);
    choices.add('$decision/$channel');
    if (fail) {
      record = _row('denied');
      throw ApiException('Another device rejected this action');
    }
    final status = switch (decision) {
      'approve' || 'not_done' => 'approved',
      'deny' => record['status'] == 'approved' ? 'cancelled' : 'denied',
      _ => 'done',
    };
    record = _row(status);
    return _parse(record);
  }

  @override
  Future<Uint8List> actionFile(String extensionId, String actionId, int index) async {
    expect([extensionId, actionId], [_ext, _id]);
    images.add(index);
    return base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvqeAAAAABJRU5ErkJggg==',
    );
  }

  void update(ExtensionAction value) {
    current = value;
    notifyListeners();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Future<_Ledger> _pump(
  WidgetTester tester,
  Map<String, dynamic> row, {
  bool mobile = false,
  bool approve = true,
  bool en = false,
  _Ledger? ledger,
  double top = 0,
}) async {
  final model = ledger ?? _Ledger(row);
  await tester.pumpWidget(
    L10n(
      controller: LocaleController(initial: en ? AppLanguage.en : AppLanguage.zh),
      child: MaterialApp(
        theme: en ? ThemeData.light() : ThemeData.dark(),
        home: Scaffold(
          body: SizedBox(
            width: 300,
            child: SingleChildScrollView(
              child: Column(
                children: [
                  SizedBox(height: top),
                  ExtensionActionCard.test(
                    key: ObjectKey(model),
                    action: _parse(row),
                    controller: model,
                    mobile: mobile,
                    allowLocalApproval: approve,
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump();
  return model;
}

Future<void> _tap(WidgetTester tester, String label) async {
  final target = find.text(label).last;
  await tester.ensureVisible(target);
  await tester.tap(target);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('桌面端批准前能看到副本与完整内容，按钮如实传 local', (tester) async {
    final model = await _pump(tester, _row('pending'));
    for (final text in ['Studio', '@studio', 'Summer 2026', 'Preview', '批准', '拒绝']) {
      expect(find.textContaining(text), findsWidgets);
    }
    await _tap(tester, '查看完整内容');
    expect(find.textContaining('Full caption'), findsOneWidget);
    await _tap(tester, '批准');
    expect(model.choices, ['approve/local']);
    expect(find.text('取消发出'), findsOneWidget);
    await _tap(tester, '取消发出');
    expect(model.choices, ['approve/local', 'deny/local']);
    expect(find.textContaining('已取消'), findsOneWidget);
  });

  testWidgets('仅限手机批准时电脑仍能拒绝，手机批准用 device', (tester) async {
    final desk = await _pump(tester, _row('pending'), approve: false);
    expect(find.text('批准'), findsNothing);
    expect(find.textContaining('手机'), findsWidgets);
    await _tap(tester, '拒绝');
    expect(desk.choices, ['deny/local']);
    final phone = await _pump(tester, _row('pending'), mobile: true, approve: false, en: true);
    await _tap(tester, 'Approve');
    expect(phone.choices, ['approve/device']);
    expect(tester.takeException(), isNull);
  });

  testWidgets('替换过的待批动作只可拒绝', (tester) async {
    final model = await _pump(tester, _row('pending'), ledger: _Ledger({..._row('pending'), 'stale': true}));
    expect(find.text('批准'), findsNothing);
    await _tap(tester, '拒绝');
    expect(model.choices, ['deny/local']);
  });

  testWidgets('确知扩展没运行才提示等恢复，执行中、自动核对中无额外按钮', (tester) async {
    for (final host in [null, 'running', 'stopped']) {
      for (final status in ['pending', 'approved']) {
        await _pump(tester, _row(status), ledger: _Ledger(_row(status))..host = host);
        expect(find.textContaining('恢复运行'), host == 'stopped' ? findsOneWidget : findsNothing);
      }
      expect(find.text('取消发出'), findsOneWidget);
    }
    for (final status in ['executing', 'unknown']) {
      final model = await _pump(tester, _row(status));
      expect(find.textContaining(status == 'executing' ? '执行中' : '核对中'), findsOneWidget);
      expect(find.text('取消发出'), findsNothing);
      expect(find.text('没发出'), findsNothing);
      expect(model.reads, 0);
    }
  });

  testWidgets('人工核对需要提示重发，损坏或替换过则提示重新提交', (tester) async {
    for (final flag in ['', 'corrupt', 'stale']) {
      final row = {..._row('unknown', manual: true), 'message': 'Check platform', if (flag != '') flag: true};
      final model = await _pump(tester, row, mobile: true);
      expect(find.textContaining('平台'), findsWidgets);
      expect(find.textContaining('Check platform'), findsWidgets);
      expect(find.text('已经发出'), findsOneWidget);
      await _tap(tester, '没发出');
      expect(model.choices, isEmpty);
      expect(find.textContaining(flag.isEmpty ? '重新发送' : '重新提交'), findsOneWidget);
      await _tap(tester, '确认没发出');
      expect(model.choices, ['not_done/device']);
    }
  });

  testWidgets('人工核对已发出及仅限手机确认', (tester) async {
    final row = _row('unknown', manual: true);
    await _pump(tester, row, approve: false);
    expect(find.text('没发出'), findsNothing);
    expect(find.text('已经发出'), findsNothing);
    final model = await _pump(tester, row);
    await _tap(tester, '已经发出');
    expect(model.choices, ['done/local']);
  });
  testWidgets('结束卡只看 meta，安全链接可点击，失败保留原因', (tester) async {
    for (final pair in {'done': '已完成', 'failed': '失败', 'denied': '已拒绝', 'cancelled': '已取消', 'expired': '已过期'}.entries) {
      final model = await _pump(tester, {
        ..._row(pair.key),
        'message': 'Upload refused',
        'url': 'https://example.org/result/1',
      });
      expect(model.reads, 0);
      expect(find.textContaining(pair.value), findsOneWidget);
      if (pair.key == 'done') expect(find.text('查看结果'), findsOneWidget);
      if (pair.key == 'failed') expect(find.textContaining('Upload refused'), findsOneWidget);
    }
    await _pump(tester, {..._row('done'), 'url': 'javascript:alert(1)'});
    expect(find.text('查看结果'), findsNothing);
  });

  testWidgets('详情对应的台账图片进入视口才读，不能拿其它文件的序号', (tester) async {
    final ledger = _Ledger({
      ..._row('pending'),
      'files': [
        {'name': 'file.txt', 'size': 42},
        {'name': 'photo.PNG', 'size': 68},
      ],
    });
    await _pump(tester, _row('pending'), ledger: ledger, top: 1250);
    expect(ledger.images, isEmpty);
    await tester.drag(find.byType(SingleChildScrollView).first, const Offset(0, -1230));
    await tester.pumpAndSettle();
    expect(ledger.images, [1]);
  });

  testWidgets('失败展示服务端原因并重读，状态改成新结果', (tester) async {
    final model = await _pump(tester, _row('pending'));
    model.fail = true;
    await _tap(tester, '批准');
    expect(model.reads, 2);
    expect(find.textContaining('Another device rejected'), findsOneWidget);
    expect(find.textContaining('已拒绝'), findsOneWidget);
    expect(find.text('批准'), findsNothing);
  });

  testWidgets('重连只换了对象时不收起内容，确认窗口开着时刷新也不丢用户的决定', (tester) async {
    final row = _row('pending');
    final reading = await _pump(tester, row);
    await _tap(tester, '查看完整内容');
    reading.update(_parse(row));
    await tester.pumpAndSettle();
    expect(find.text('收起内容'), findsOneWidget);
    expect(reading.reads, 1);
    // 用户按提示切出去核对，回来时已经重连过，说明也更新了。
    final doubt = _row('unknown', manual: true);
    final model = await _pump(tester, doubt);
    await _tap(tester, '没发出');
    model.update(_parse({...doubt, 'message': 'Checked again'}));
    await tester.pumpAndSettle();
    await _tap(tester, '确认没发出');
    expect(model.choices, ['not_done/local']);
  });

  testWidgets('断线时没读成的卡片，连上后自己再读一次，不用点重试', (tester) async {
    final row = _row('pending');
    final ledger = _Ledger(row)
      ..pending = (Completer()
        ..future.ignore()
        ..completeError(ApiException('连接已断开')));
    await _pump(tester, row, ledger: ledger);
    await tester.pumpAndSettle();
    expect(find.text('连接已断开'), findsOneWidget);
    // 断线期间界面也会重建，没有新清单就不反复去读。
    ledger.notifyListeners();
    await tester.pumpAndSettle();
    expect(ledger.reads, 1);
    ledger.pending = null;
    ledger.update(_parse(row));
    await tester.pumpAndSettle();
    expect(ledger.reads, 2);
    expect(find.text('批准'), findsOneWidget);
    expect(find.text('连接已断开'), findsNothing);
  });

  testWidgets('断线时发出的读取还挂着就连上了，马上重读，迟到的失败不再盖上来', (tester) async {
    final row = _row('pending');
    final stuck = Completer<ExtensionAction>();
    final ledger = _Ledger(row)..pending = stuck;
    await _pump(tester, row, ledger: ledger);
    ledger.pending = null;
    ledger.update(_parse(row));
    await tester.pumpAndSettle();
    expect(find.text('批准'), findsOneWidget);
    stuck.completeError(ApiException('连接已断开'));
    await tester.pumpAndSettle();
    expect(ledger.reads, 2);
    expect(find.text('批准'), findsOneWidget);
    expect(find.text('连接已断开'), findsNothing);
  });

  testWidgets('等详情时收到完成事件，迟到的旧详情不能恢复批准按钮', (tester) async {
    final row = _row('pending');
    final ledger = _Ledger(row)..pending = Completer();
    await _pump(tester, row, ledger: ledger);
    expect(find.text('批准'), findsNothing);
    ledger.update(_parse(_row('done')));
    await tester.pump();
    ledger.pending!.complete(_parse({...row, 'payload': {}}));
    await tester.pumpAndSettle();
    expect(find.textContaining('已完成'), findsOneWidget);
    expect(find.text('批准'), findsNothing);
  });

  testWidgets('切服后已发出的详情不能在新身份下显示或落按钮', (tester) async {
    final row = _row('pending');
    final ledger = _Ledger(row)..pending = Completer();
    await _pump(tester, row, ledger: ledger);
    expect(ledger.reads, 1);
    ledger.epoch++;
    ledger.pending!.complete(_parse({...row, 'preview': 'Old platform text', 'payload': {}}));
    await tester.pump();
    expect(find.text('Old platform text'), findsNothing);
    expect(find.text('批准'), findsNothing);
  });

  testWidgets('已经过期的待批摘要不查详情，不允许点批准', (tester) async {
    final ledger = await _pump(tester, {..._row('pending'), 'expiresAt': 1});
    expect(find.textContaining('已过期'), findsOneWidget);
    expect(find.text('批准'), findsNothing);
    expect(ledger.reads, 0);
  });

  testWidgets('桌面聊天按能力开关渲染动作卡，老服务端保持原来的系统消息', (tester) async {
    final state = AppState();
    addTearDown(state.dispose);
    final msg = Msg(
      id: 'ext_$_id',
      roomId: 'r1',
      authorType: 'system',
      authorName: 'Studio',
      text: '旧版系统文字',
      status: 'done',
      createdAt: 1,
      meta: {..._row('done')..remove('id'), 'extensionActionId': _id},
    );
    Future<void> render() async {
      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            home: Scaffold(
              body: Builder(builder: (context) => messageCard(context, msg, onAnswer: (_) async {}) ?? Text(msg.text)),
            ),
          ),
        ),
      );
    }

    await render();
    expect(find.text('旧版系统文字'), findsOneWidget);
    state.extensions.setSupported(true);
    await render();
    expect(find.byType(ExtensionActionCard), findsOneWidget);
    expect(find.textContaining('已完成'), findsOneWidget);
  });

  testWidgets('英文浅色窄屏覆盖所有状态，长标题和账号不越界', (tester) async {
    final old = pbColorMode.value;
    addTearDown(() => pbColorMode.value = old);
    pbColorMode.value = PBColorMode.light;
    const labels = {
      'pending': 'Awaiting approval',
      'approved': 'Approved',
      'executing': 'Sending',
      'unknown': 'Checking delivery',
      'manual': 'Check delivery',
      'done': 'Completed',
      'cancelled': 'Cancelled',
      'denied': 'Rejected',
      'expired': 'Expired',
      'failed': 'Failed',
    };
    for (final e in labels.entries) {
      await _pump(
        tester,
        {
          ..._row(e.key == 'manual' ? 'unknown' : e.key, manual: e.key == 'manual'),
          'target': '@abcdef' * 12,
          'name': 'Long name' * 6,
        },
        en: true,
        mobile: true,
      );
      expect(find.textContaining(e.value), findsWidgets);
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('详情响应只有列表字段时拒绝批准并显示可重试提示', (tester) async {
    final row = _row('pending');
    final ledger = _Ledger(row)..malformed = true;
    await _pump(tester, row, ledger: ledger);
    expect(find.text('批准'), findsNothing);
    expect(find.text('无法读取动作详情'), findsOneWidget);
    ledger.malformed = false;
    await _tap(tester, '重试');
    expect(ledger.reads, 2);
    expect(find.text('批准'), findsOneWidget);
  });

  testWidgets('普通系统消息以及伪造的用户卡仍交给原消息组件', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) {
            for (final who in ['user', 'bot', 'system']) {
              final msg = Msg(
                id: 'id',
                roomId: 'r1',
                authorType: who,
                authorName: 'actor',
                text: '普通消息',
                status: 'done',
                createdAt: 1,
                meta: who == 'system' ? null : {'extensionActionId': _id, 'extensionId': _ext},
              );
              expect(messageCard(context, msg, onAnswer: (_) async {}), isNull);
            }
            return const SizedBox();
          },
        ),
      ),
    );
  });
}
