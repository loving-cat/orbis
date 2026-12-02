import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/confirmation_card.dart';

/// 确认卡片的**谁能批**（v2.1.2 起的权限模型）。
///
/// 现场（真机）：
///   · PC 桌面端点了「批准」没反应 —— `decideConfirmation` 里写着
///     `if (!isMobilePlatform) return;`，请求根本没发出去；
///   · 更糟的是卡片本身：`canApproveHere: isMobilePlatform` 写死，
///     桌面端直接**不画按钮**，只留一句「去手机上批准」。
///   而产品模型已经改成「PC 桌面端默认拥有最高控制权、手机端是远程遥控端」。
///
/// 所以这里守两条：
///   1. `canApproveHere: true`（桌面端默认）→ 有「拒绝 / 确认批准」两个按钮，
///      点得动、回调收到正确布尔值，标题是中性文案；
///   2. `canApproveHere: false`（用户显式开了「仅限手机确认」）→ 不画按钮，
///      显示去手机端批准的说明。
void main() {
  Msg confirmationMsg({
    bool irreversible = true,
    Map<String, dynamic>? metaExtra,
  }) =>
      Msg(
        id: 'm_cf',
        roomId: 'r1',
        authorType: 'bot',
        authorName: '助手',
        text: '想把 3 个提交推到 origin/main',
        status: 'done',
        kind: 'confirmation',
        createdAt: DateTime.now().millisecondsSinceEpoch,
        meta: {
          'confirmationId': 'cf_1',
          'summary': 'main → origin/main（3 个提交）',
          'irreversible': irreversible,
          'minChannel': 'device',
          ...?metaExtra,
        },
      );

  Future<void> pumpCard(
    WidgetTester tester, {
    required bool canApproveHere,
    required void Function(bool) onDecide,
    Msg? msg,
    bool stillPending = true,
  }) async {
    final state = AppState();
    addTearDown(state.dispose);
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 600,
              child: ConfirmationCard(
                msg: msg ?? confirmationMsg(),
                canApproveHere: canApproveHere,
                stillPending: stillPending,
                onDecide: onDecide,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets('★ 本机能批（桌面端默认）：画出拒绝 / 确认批准，点得动', (tester) async {
    final decisions = <bool>[];
    await pumpCard(tester, canApproveHere: true, onDecide: decisions.add);

    // 两个按钮都在
    final approve = find.text('确认批准');
    final reject = find.text('拒绝');
    expect(approve, findsOneWidget, reason: '桌面端默认必须有批准按钮');
    expect(reject, findsOneWidget, reason: '也要能拒绝');

    // 标题是中性文案（不能写「必须在手机上」——那会让用户以为按钮没用）
    expect(find.text('这一步不可撤销，请确认'), findsOneWidget);
    expect(find.textContaining('手机上打开'), findsNothing,
        reason: '能在这里批的时候不该再让用户去手机上');

    await tester.tap(approve);
    await tester.pump();
    expect(decisions, [true], reason: '点批准要回调 approve=true');

    // 点过之后按钮要禁用（一次一用，防连点）
    await tester.tap(approve, warnIfMissed: false);
    await tester.pump();
    expect(decisions, [true], reason: '已经发出去的确认不该被重复提交');
  });

  testWidgets('★ 拒绝按钮回调 approve=false（不是同一个坑的另一种表现）', (tester) async {
    final decisions = <bool>[];
    await pumpCard(tester, canApproveHere: true, onDecide: decisions.add);
    await tester.tap(find.text('拒绝'));
    await tester.pump();
    expect(decisions, [false]);
  });

  testWidgets('本机能批时图标用 shieldAlert（不是手机图标 —— 那会误导）', (tester) async {
    await pumpCard(tester, canApproveHere: true, onDecide: (_) {});
    expect(find.byIcon(LucideIcons.shieldAlert), findsOneWidget);
    expect(find.byIcon(LucideIcons.smartphone), findsNothing);
  });

  testWidgets('普通（可撤销）确认：标题用「需要你确认」', (tester) async {
    await pumpCard(
      tester,
      canApproveHere: true,
      onDecide: (_) {},
      msg: confirmationMsg(irreversible: false),
    );
    expect(find.text('需要你确认'), findsOneWidget);
  });

  testWidgets('★ 本机不够格（显式仅限手机）：不画按钮 + 明确说去哪儿批', (tester) async {
    final decisions = <bool>[];
    await pumpCard(tester, canApproveHere: false, onDecide: decisions.add);

    expect(find.text('确认批准'), findsNothing, reason: '不能给一个按了会被 403 的按钮');
    expect(find.text('拒绝'), findsNothing);
    expect(find.textContaining('已开启仅限手机确认'), findsOneWidget,
        reason: '要明确告诉用户：这是设置里开的限制，去手机端批');
    expect(find.byIcon(LucideIcons.smartphone), findsOneWidget);
    expect(find.byIcon(LucideIcons.shieldAlert), findsNothing);
    expect(decisions, isEmpty);
  });

  testWidgets('★ 已过期（decision == expired）：灰态、无按钮、不标红', (tester) async {
    final decisions = <bool>[];
    await pumpCard(
      tester,
      canApproveHere: true,
      onDecide: decisions.add,
      msg: confirmationMsg(metaExtra: {'decision': 'expired'}),
    );
    expect(find.text('已过期'), findsOneWidget);
    expect(find.text('确认批准'), findsNothing, reason: '过期了不能再点');
    expect(find.text('拒绝'), findsNothing);
    expect(find.text('不可撤销'), findsNothing, reason: '过期卡不该继续标红吓人');
    expect(decisions, isEmpty);
  });

  testWidgets('★ 本地就能看出过期（expiresAt 已过）：同样灰态、无按钮', (tester) async {
    await pumpCard(
      tester,
      canApproveHere: true,
      onDecide: (_) {},
      msg: confirmationMsg(metaExtra: {
        'expiresAt': DateTime.now().millisecondsSinceEpoch - 1000,
      }),
    );
    expect(find.text('已过期'), findsOneWidget,
        reason: '服务端清单可能还没刷新，本地也要能判过期');
    expect(find.text('确认批准'), findsNothing);
  });

  testWidgets('★ 权威清单说它不在了（stillPending == false）：同样灰态、无按钮', (tester) async {
    await pumpCard(
      tester,
      canApproveHere: true,
      onDecide: (_) {},
      stillPending: false,
      msg: confirmationMsg(),
    );
    expect(find.text('已过期'), findsOneWidget,
        reason: '被别处处理掉的卡片不能再挂在这里诱用户反复点');
    expect(find.text('确认批准'), findsNothing);
  });

  testWidgets('已决的确认：显示结果、不再画按钮', (tester) async {
    await pumpCard(
      tester,
      canApproveHere: true,
      onDecide: (_) {},
      msg: confirmationMsg(metaExtra: {'decision': 'approved'}),
    );
    expect(find.text('已批准'), findsOneWidget);
    expect(find.text('确认批准'), findsNothing, reason: '已经批过了，不该还能点');
  });
}
