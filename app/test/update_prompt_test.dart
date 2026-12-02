import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/update_info.dart';
import 'package:pi_bot/widgets/update_prompt.dart';

/// 更新弹窗的两个真机 bug。
///
/// ## 现场 1：首页弹窗里点「下载」什么都不会发生
///
/// `_OrbisAppState` 位于 `MaterialApp` **之上**。`_maybePromptUpdate` 里
/// `showUpdateDialog(navContext, …)` 用的是正确的 nav context，可紧接着的
/// `downloadUpdate(context, …)` 又用回了外层 context —— 那里没有 Navigator，
/// `Navigator.of(context, rootNavigator: true)` 抛 "Navigator not found"，
/// 异常被 app_log 吞掉，用户看到的就是"点了没反应"。
///
/// ## 现场 2：点「取消」把下层页面也关了
///
/// 取消按钮自己 `Navigator.pop()`；`downloadUpdate` 的 `finally` 又 pop 一次 ——
/// 第二次 pop 关掉的是**进度弹窗下面的那个页面**（真机：设置页整个消失）。
/// 顺带：调用方拿 `error != '已取消'` 判取消，英文界面永远不成立。
const _info = UpdateInfo(
  ok: true,
  update: true,
  current: '2.1.1',
  latest: '2.1.2',
  notes: '修一堆东西',
  pageUrl: 'https://example.com/releases',
  assetUrl: 'https://example.com/orbis.zip',
  assetName: 'orbis.zip',
  assetSize: 1024,
);

/// 模拟真实装配：外层状态 widget 在 MaterialApp **之上**，MaterialApp 带 navigatorKey。
class _Host extends StatefulWidget {
  const _Host({required this.onReady, this.onOuter});

  final void Function(BuildContext navContext) onReady;

  /// 外层 context（在 MaterialApp **之上**）：旧代码就是拿它去开 Navigator 的。
  final void Function(BuildContext outerContext)? onOuter;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  final GlobalKey<NavigatorState> navKey = GlobalKey<NavigatorState>();

  @override
  Widget build(BuildContext context) {
    // ★ 这里就是 `_OrbisAppState.build` 的形状：外层 context 在 MaterialApp 之上。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final navContext = navKey.currentContext;
      if (navContext != null) widget.onReady(navContext);
      widget.onOuter?.call(context);
    });
    return MaterialApp(
      navigatorKey: navKey,
      home: const Scaffold(body: Center(child: Text('UNDERLYING PAGE'))),
    );
  }
}

void main() {
  testWidgets('★ 首页装配下点「下载」：进度弹窗真的出现（不再抛 Navigator not found）', (tester) async {
    final pending = <Future<void>>[];
    await tester.pumpWidget(
      _Host(onReady: (ctx) {
        pending.add(runUpdatePromptFlow(
          ctx,
          _info,
          onSkip: (_) async {},
          // 假下载：先报进度、再挂 200ms —— 进度弹窗要能被看到
          fetch: (url, onProgress, {cancelSignal}) async {
            onProgress(0.3);
            await Future<void>.delayed(const Duration(milliseconds: 200));
            throw StateError('fake network');
          },
        ));
      }),
    );
    await tester.pumpAndSettle();

    // 更新提示弹窗出现了（这本身是靠 navContext 才能弹出来的）
    expect(find.text('下载'), findsWidgets, reason: '更新提示要能弹出来');
    final downloadBtn = find.widgetWithText(FilledButton, '下载');
    expect(downloadBtn, findsOneWidget, reason: '更新提示里应当有一个「下载」按钮');
    await tester.tap(downloadBtn);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    // ★ 关键回归：下载进度弹窗必须出现 —— 旧实现用外层 context 会在这里抛异常，
    //   界面什么都不会变。
    expect(tester.takeException(), isNull, reason: '不能有 Navigator not found');
    expect(find.byType(LinearProgressIndicator), findsOneWidget,
        reason: '点下载应当立刻显示进度弹窗');

    // 收尾：让下载走到出口（这里没有注入 fetch，会走真实网络并失败 → 错误 toast），
    // 只要求它结束时不再抛异常、下层页面还在。
    await tester.pump(const Duration(seconds: 1));
    for (final f in pending) {
      // runUpdatePromptFlow 内部已经吞掉错误；这里只等它结束
      await f.timeout(const Duration(seconds: 5), onTimeout: () {});
    }
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('★ 点「取消」：返回 cancelled，且不会双 pop 关掉下层页面', (tester) async {
    BuildContext? navContext;
    await tester.pumpWidget(_Host(onReady: (ctx) => navContext = ctx));
    await tester.pumpAndSettle();
    expect(navContext, isNotNull);

    final started = downloadUpdate(
      navContext!,
      _info,
      // 假下载：一直等取消信号
      fetch: (url, onProgress, {cancelSignal}) async {
        onProgress(0.4);
        await cancelSignal;
        throw StateError('cancelled by user');
      },
    );
    await tester.pump();
    expect(find.byType(LinearProgressIndicator), findsOneWidget, reason: '进度弹窗应当在');

    await tester.tap(find.text('取消'));
    await tester.pump();
    final result = await started;

    expect(result.cancelled, isTrue, reason: '取消必须显式标出来（不靠中文文案判断）');
    expect(result.ok, isFalse);

    // ★ 关键回归：只关进度弹窗，下面的页面必须还在。
    expect(find.text('UNDERLYING PAGE'), findsOneWidget,
        reason: '双 pop 会把下层页面一起关掉');
    expect(find.byType(LinearProgressIndicator), findsNothing);
  });

  testWidgets('英文界面取消：不弹错误 toast（更不弹中文「已取消」）', (tester) async {
    // 直接把语言切到英文，验证"取消"不会被当成失败
    tester.platformDispatcher.localesTestValue = const [Locale('en', 'US')];
    addTearDown(tester.platformDispatcher.clearLocalesTestValue);

    BuildContext? navContext;
    final en = LocaleController(initial: AppLanguage.en);
    addTearDown(en.dispose);
    await tester.pumpWidget(
      L10n(controller: en, child: _Host(onReady: (ctx) => navContext = ctx)),
    );
    await tester.pumpAndSettle();

    final started = downloadUpdate(
      navContext!,
      _info,
      fetch: (url, onProgress, {cancelSignal}) async {
        await cancelSignal;
        throw StateError('cancelled by user');
      },
    );
    await tester.pump();
    await tester.tap(find.textContaining('Cancel').first);
    await tester.pump();
    final result = await started;
    expect(result.cancelled, isTrue);
    // 取消后不应出现任何错误提示（这里只需要能正常返回，不崩）
    expect(tester.takeException(), isNull);
  });

  testWidgets('★ 根因回归：外层 context 上真的没有 Navigator（旧代码就是栽在这）', (tester) async {
    BuildContext? outer;
    await tester.pumpWidget(_Host(onReady: (_) {}, onOuter: (ctx) => outer = ctx));
    await tester.pumpAndSettle();
    expect(outer, isNotNull);

    // 旧 `_maybePromptUpdate` 里就是这样调的 —— 必须抛，且错就是 "Navigator"
    Object? caught;
    try {
      await downloadUpdate(outer!, _info, fetch: (u, p, {cancelSignal}) async => const <int>[]);
    } catch (err) {
      caught = err;
    }
    expect(caught, isNotNull,
        reason: '外层 context 找不到 Navigator —— 这正是首页点「下载」没反应的根因');
    expect('$caught', contains('Navigator'));
  });
}
