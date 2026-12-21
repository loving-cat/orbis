// 审计面板的检索与恢复体验。
//
// 这张卡回答的是用户最常问的那句：「这活为什么被拒」。
// 以前只有「全部 / 只看被拒」两个格子、最多 50 条，还翻不了页 ——
// 被拒的记录一多就消失在时间线里，用户只能猜。
//
// 这里钉五件事：
//   1. 筛选条件真的传到 AppState（不是只在界面上高亮）；
//   2. 被拒条目说清原因，不只是一个红色禁止图标；
//   3. 分页：还有下一页时给「加载更多」，到底了明确说「已全部载入」；
//   4. 筛空了与「一条记录都没有」不是同一句话；
//   5. 保留期限与时间筛选各自独立。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/grant_view.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/grants_section.dart';

/// 只劫持「拉审计」与「拉更多」：其余状态直接写在字段上。
/// 不发 HTTP —— 这些用例要守的是接线与文案，不是网络。
class _AuditState extends AppState {
  _AuditState({
    List<GrantAuditEntry> rows = const [],
    GrantAuditFilter filter = const GrantAuditFilter(),
    GrantAuditSummary? summary,
    int total = 0,
    int? nextOffset,
    bool loaded = true,
    List<Bot> bots = const [],
  }) {
    this.bots = bots;
    grantAudit = rows;
    grantAuditFilter = filter;
    grantAuditSummary = summary;
    grantAuditTotal = total;
    grantAuditNextOffset = nextOffset;
    grantAuditLoaded = loaded;
  }

  final List<(GrantAuditFilter, bool)> calls = [];

  @override
  Future<void> loadGrantAudit({GrantAuditFilter? filter, bool append = false}) async {
    calls.add((filter ?? grantAuditFilter, append));
    // 模拟服务端回包：筛选条件落到状态里，列表清空（测试只关心条件与文案）
    grantAuditFilter = filter ?? grantAuditFilter;
    notifyListeners();
  }

  @override
  Future<void> loadMoreGrantAudit() => loadGrantAudit(append: true);
}

Future<void> _pump(
  WidgetTester tester,
  AppState state, {
  AppLanguage language = AppLanguage.zh,
  double width = 900,
}) async {
  final locale = LocaleController(initial: language);
  addTearDown(locale.dispose);
  tester.view.physicalSize = Size(width, 1600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: AnimatedBuilder(
                animation: state,
                builder: (context, _) => L10n(
                  controller: locale,
                  child: const GrantAuditSection(),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

GrantAuditEntry _denied({
  int at = 1700000000000,
  String action = 'file.write',
  String code = 'no_grant',
}) => GrantAuditEntry(
  at: at,
  botId: 'b1',
  role: 'main',
  action: action,
  result: 'deny',
  code: code,
  detail: '',
);

void main() {
  group('GrantAuditSection', () {
    for (final language in AppLanguage.values) {
      testWidgets('${language.name} 时间筛选不会改变 7 天和 500 条自动清理提示', (tester) async {
        final state = _AuditState();
        addTearDown(state.dispose);
        await _pump(tester, state, language: language, width: 320);
        final zh = language == AppLanguage.zh;
        final hint = find.textContaining(zh ? '自动删除' : 'automatically');
        expect(hint, findsOneWidget);
        final message = tester.widget<Text>(hint).data!;
        expect(message, contains(zh ? '7 天' : '7 days'));
        expect(message, contains('500'));
        expect(message, contains(zh ? '不影响授权' : 'permissions'));
        expect(message, contains(zh ? '筛选' : 'Filters'));

        state.calls.clear();
        for (final (label, days) in [
          (zh ? '近 24 小时' : 'Last 24h', 1),
          (zh ? '近 7 天' : 'Last 7 days', 7),
          (zh ? '近 7 天' : 'Last 7 days', null),
        ]) {
          await tester.tap(find.text(label));
          await tester.pumpAndSettle();
          expect(state.calls.last.$1.windowMs,
              days == null ? null : Duration(days: days).inMilliseconds);
          expect(find.text(message), findsOneWidget);
          expect(tester.takeException(), isNull);
        }
      });
    }

    testWidgets('被拒条目给出可读原因，不是只有图标', (tester) async {
      await _pump(
        tester,
        _AuditState(
          rows: [_denied()],
          total: 1,
          summary: const GrantAuditSummary(total: 1, allow: 0, deny: 1),
        ),
      );
      expect(find.text('写文件 · 拒绝'), findsOneWidget);
      expect(find.text('没有任何授权覆盖这个动作'), findsOneWidget,
          reason: '光一个红叉等于让用户去翻服务端日志');
    });

    testWidgets('不认识的拒绝码原样显示（比“未知原因”有用）', (tester) async {
      await _pump(
        tester,
        _AuditState(
          rows: [_denied(code: 'some_old_code', at: 0)],
          total: 1,
          summary: const GrantAuditSummary(total: 1, allow: 0, deny: 1),
        ),
      );
      expect(find.text('some_old_code'), findsOneWidget);
    });

    testWidgets('点「只看被拒的」把条件传下去，再点「全部」清掉', (tester) async {
      final state = _AuditState(rows: [_denied()], total: 1);
      await _pump(tester, state);
      state.calls.clear();

      await tester.tap(find.text('只看被拒的'));
      await tester.pumpAndSettle();
      expect(state.calls.single.$1.deniedOnly, isTrue);
      expect(state.calls.single.$1.toQuery()['result'], 'deny');

      await tester.tap(find.text('全部'));
      await tester.pumpAndSettle();
      expect(state.calls.last.$1.deniedOnly, isFalse);
      expect(state.calls.last.$1.toQuery().containsKey('result'), isFalse,
          reason: '选回全部要把 result 去掉，不能发一个空 result');
    });

    testWidgets('时间窗是切换式：点「近 24 小时」开，再点关掉', (tester) async {
      final state = _AuditState(rows: [_denied()], total: 1);
      await _pump(tester, state);
      state.calls.clear();

      await tester.tap(find.text('近 24 小时'));
      await tester.pumpAndSettle();
      expect(state.calls.last.$1.windowMs, 24 * 60 * 60 * 1000);

      await tester.tap(find.text('近 24 小时'));
      await tester.pumpAndSettle();
      expect(state.calls.last.$1.windowMs, isNull);
    });

    testWidgets('还有下一页时给「加载更多」，到底了明说已全部载入', (tester) async {
      final state = _AuditState(rows: [_denied()], total: 120, nextOffset: 50);
      await _pump(tester, state);
      expect(find.textContaining('加载更多（已显示 1 / 120）'), findsOneWidget);

      state.calls.clear();
      await tester.tap(find.textContaining('加载更多'));
      await tester.pumpAndSettle();
      expect(state.calls.single.$2, isTrue, reason: '必须是 append，不能把已加载的冲掉');

      final done = _AuditState(rows: [_denied()], total: 1);
      await _pump(tester, done);
      expect(find.textContaining('已全部载入（1 条）'), findsOneWidget);
    });

    testWidgets('汇总行给出命中/放行/拒绝', (tester) async {
      await _pump(
        tester,
        _AuditState(
          rows: [_denied()],
          total: 9,
          summary: const GrantAuditSummary(total: 9, allow: 6, deny: 3),
        ),
      );
      expect(find.text('命中 9 条 · 放行 6 · 拒绝 3'), findsOneWidget);
    });

    testWidgets('筛空了说「没有符合条件的记录」，不是「还没有判定记录」', (tester) async {
      await _pump(
        tester,
        _AuditState(
          rows: const [],
          loaded: true,
          filter: const GrantAuditFilter(deniedOnly: true),
        ),
      );
      expect(find.text('没有符合条件的记录'), findsOneWidget);
      expect(find.text('还没有判定记录'), findsNothing);

      await _pump(tester, _AuditState(rows: const [], loaded: true));
      expect(find.text('还没有判定记录'), findsOneWidget);
    });

    testWidgets('Bot 下拉能真的选中，也能真的选回「全部 Bot」', (tester) async {
      // 钉的是 PopupMenuButton 的一个坑：item 的 value 为 null 时不会走
      // onSelected（走 onCanceled），表现是「点『全部 Bot』毫无反应」。
      // 所以「全部」用的是空串哨兵，这里两头都验一遍。
      final state = _AuditState(
        rows: [_denied()],
        total: 1,
        bots: [
          Bot(id: 'b1', name: '主控'),
          Bot(id: 'b2', name: '运维'),
        ],
      );
      await _pump(tester, state);
      state.calls.clear();

      await tester.tap(find.text('全部 Bot'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('运维').last);
      await tester.pumpAndSettle();
      expect(state.calls.last.$1.botId, 'b2');

      // 选中后标签变成 Bot 名字，再点开选回全部
      state.grantAuditFilter = state.calls.last.$1;
      await _pump(tester, state);
      await tester.tap(find.text('运维'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('全部 Bot').last);
      await tester.pumpAndSettle();
      expect(state.calls.last.$1.botId, isNull, reason: '「全部 Bot」必须真的清掉过滤');
    });

    testWidgets('筛选条件跨重建保留（去别的标签页看一眼再回来还在原处）', (tester) async {
      // 条件存在 AppState 上而不是 State 里 —— 组件重建后应当照样是「只看被拒」
      final state = _AuditState(
        rows: [_denied()],
        total: 1,
        filter: const GrantAuditFilter(deniedOnly: true),
      );
      await _pump(tester, state);
      expect(find.text('命中 1 条 · 放行 0 · 拒绝 1'), findsNothing,
          reason: '没有 summary 时不该画汇总行');
      // 只看被拒的 chip 处于选中态：用文本颜色区分，这里只确认它还在
      expect(find.text('只看被拒的'), findsOneWidget);
      expect(state.grantAuditFilter.deniedOnly, isTrue);
    });
  });
}
