/// 聊天和扩展历史共用的批准卡。只接受宿主台账投影，批准按钮必须等到详情返回。
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api.dart' show ApiException;
import '../extensions_controller.dart';
import '../l10n/l10n.dart';
import '../platform.dart';
import '../scope.dart';
import '../theme.dart';
import 'extension_action_preview.dart';

class ExtensionActionCard extends StatelessWidget {
  const ExtensionActionCard({super.key, required this.action, this.controller})
    : mobile = null,
      allowLocalApproval = null;

  @visibleForTesting
  const ExtensionActionCard.test({
    super.key,
    required this.action,
    required this.controller,
    required this.mobile,
    required this.allowLocalApproval,
  });

  final ExtensionAction action;
  final ExtensionsController? controller;
  final bool? mobile, allowLocalApproval;

  @override
  Widget build(BuildContext context) {
    final state = context.dependOnInheritedWidgetOfExactType<AppScope>()?.notifier;
    final model = controller ?? state?.extensions;
    if (model == null || !action.valid) return const SizedBox.shrink();
    final onDevice = mobile ?? isMobilePlatform;
    final approve = allowLocalApproval ?? (state?.desktopSettings['allowLocalApproval'] != false);
    return ListenableBuilder(
      listenable: model,
      builder: (context, _) {
        if (!model.supported) return const SizedBox.shrink();
        final updated = model.latest(action.id);
        return _Action(
          key: ValueKey((model, model.epoch, action.extensionId, action.id)),
          controller: model,
          original: action,
          event: updated?.extensionId == action.extensionId ? updated : null,
          mobile: onDevice,
          canApprove: onDevice || approve,
        );
      },
    );
  }
}

class _Action extends StatefulWidget {
  const _Action({
    super.key,
    required this.controller,
    required this.original,
    required this.event,
    required this.mobile,
    required this.canApprove,
  });
  final ExtensionsController controller;
  final ExtensionAction original;
  final ExtensionAction? event;
  final bool mobile, canApprove;

  @override
  State<_Action> createState() => _ActionState();
}

class _ActionState extends State<_Action> {
  late final int _epoch;
  int _generation = 0;
  bool _expanded = false, _busy = false, _loading = false;
  String? _error;
  Timer? _expiry;
  ExtensionAction? _loaded;
  ExtensionAction get _row => _loaded ?? widget.event ?? widget.original;
  String _t(String key) => L10n.s(context).t('extensionCard.$key');

  bool _valid(int generation) =>
      mounted && _epoch == widget.controller.epoch && generation == _generation && widget.controller.supported;

  @override
  void initState() {
    super.initState();
    // 必须在发请求前绑定身份，不能等异步回包后才懒取。
    _epoch = widget.controller.epoch;
    _prepare();
  }

  @override
  void didUpdateWidget(_Action oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 重连和下拉刷新会重建对象。状态没变就保留已读详情，不收起用户正在看的内容。
    final before = oldWidget.event ?? oldWidget.original, now = widget.event ?? widget.original;
    // 详情还没读到就来了新清单，多半是刚重连。断线时那次读取不论失败还是仍挂着，都马上重读。
    final renewed = _loaded == null && _requiresRead(now) && !identical(oldWidget.event, widget.event);
    if (renewed && !_loading) _error = null;
    if (renewed ||
        before.status != now.status ||
        before.needsUser != now.needsUser ||
        before.stale != now.stale ||
        (now.message.isNotEmpty && now.message != before.message)) {
      _prepare();
    }
  }

  bool _requiresRead(ExtensionAction item) => !item.hasDetail && (item.needsUser || item.status == 'approved');

  void _prepare() {
    _generation++;
    _loaded = null;
    _loading = false;
    _expanded = false;
    _expiry?.cancel();
    final row = _row;
    final now = DateTime.now().millisecondsSinceEpoch;
    if (row.expiredAt(now)) return;
    if (row.status == 'pending' && row.expiresAt != null) {
      _expiry = Timer(Duration(milliseconds: row.expiresAt! - now), () {
        if (mounted) setState(() {});
      });
    }
    if (!_requiresRead(row)) return;
    _loading = true;
    unawaited(_read(_generation));
  }

  @override
  void dispose() {
    _expiry?.cancel();
    super.dispose();
  }

  Future<void> _read(int generation) async {
    try {
      final result = await widget.controller.action(_row.extensionId, _row.id);
      if (!_valid(generation)) return;
      setState(() {
        _loaded = result;
        _loading = false;
        if (_requiresRead(result)) _error ??= _t('detailsError');
      });
    } catch (e) {
      if (!_valid(generation)) return;
      setState(() {
        _error ??= e is ApiException ? e.message : _t('detailsError');
        _loading = false;
      });
    }
  }

  Future<bool> _checkUnsent(ExtensionAction row) async {
    final strings = L10n.s(context);
    final warning = _t(row.stale || row.corrupt ? 'repair' : 'resend');
    final title = _t('ask'), confirm = _t('confirm');
    return await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: Text(title),
            content: Text(warning),
            actions: [
              TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(strings.t('common.cancel'))),
              FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(confirm)),
            ],
          ),
        ) ==
        true;
  }

  Future<void> _submit(String decision) async {
    final row = _row;
    if (_busy || !_valid(_generation) || !row.hasDetail) return;
    if (decision == 'not_done' && !await _checkUnsent(row)) return;
    // 确认窗口开着时卡片可能重读过。用户的确认照常提交，别处已处理的由服务端说明。
    final generation = _generation;
    if (!_valid(generation) ||
        _busy ||
        (decision != 'deny' && !widget.canApprove) ||
        row.expiredAt(DateTime.now().millisecondsSinceEpoch))
      return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final next = await widget.controller.decide(
        row.extensionId,
        row.id,
        decision,
        channel: widget.mobile ? 'device' : 'local',
      );
      if (!_valid(generation)) return;
      final reload = _requiresRead(next);
      setState(() {
        _loaded = next;
        _expanded = false;
        _loading = reload;
      });
      if (reload) await _read(generation);
    } catch (e) {
      if (!mounted || _epoch != widget.controller.epoch) return;
      // 另一台设备可能先做出了决定。保留服务端原因，以重读结果取代原按钮。
      setState(() {
        _error = e is ApiException ? e.message : _t('transactionError');
        _loading = true;
        _loaded = null;
      });
      await _read(++_generation);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String _first(Iterable<String> values) => values.firstWhere((v) => v.isNotEmpty, orElse: () => '');

  String _time(int stamp) {
    final at = DateTime.fromMillisecondsSinceEpoch(stamp);
    String two(int n) => n.toString().padLeft(2, '0');
    return '${at.year}-${two(at.month)}-${two(at.day)} ${two(at.hour)}:${two(at.minute)}';
  }

  Widget _line(String text, {Color? color, int? max}) => Text(
    text,
    maxLines: max,
    overflow: max == null ? TextOverflow.visible : TextOverflow.ellipsis,
    style: TextStyle(color: color ?? PB.textSecondary, fontSize: PB.fsSm, height: 1.5),
  );

  Widget _errorLine() => Padding(
    padding: const EdgeInsets.only(top: 6),
    child: Row(
      children: [
        Expanded(child: _line(_error!, color: PB.danger)),
        if (!_loading && _requiresRead(_row))
          TextButton(
            onPressed: () {
              setState(() {
                _error = null;
                _loading = true;
              });
              unawaited(_read(++_generation));
            },
            child: Text(L10n.s(context).t('common.retry')),
          ),
      ],
    ),
  );

  Widget _buttons(ExtensionAction row) {
    final pending = row.status == 'pending';
    final cancel = row.status == 'approved';
    final stale = pending && row.stale;
    final manual = row.status == 'unknown' && row.needsUser;
    if (!cancel && !manual && !pending) return const SizedBox.shrink();
    final enabled = !_busy && !_loading;
    Widget button(String label, String action, {bool main = false}) {
      final press = enabled ? () => _submit(action) : null;
      final child = Text(label, maxLines: 1, overflow: TextOverflow.ellipsis);
      return main ? FilledButton(onPressed: press, child: child) : TextButton(onPressed: press, child: child);
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (stale) _line(_t('stale'), color: PB.warn),
        if (!cancel && !stale && !widget.canApprove) _line(_t(manual ? 'phoneCheck' : 'phone')),
        Wrap(
          alignment: WrapAlignment.end,
          spacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            if (pending) button(L10n.s(context).t('confirm.reject'), 'deny'),
            if (pending && !stale && widget.canApprove) button(_t('approve'), 'approve', main: true),
            if (cancel) button(_t('cancel'), 'deny'),
            if (manual && widget.canApprove) ...[
              button(_t('unsent'), 'not_done'),
              button(_t('sent'), 'done', main: true),
            ],
          ],
        ),
      ],
    );
  }

  Widget _preview(ExtensionAction row) {
    final payload = _expanded || row.preview.isEmpty ? const JsonEncoder.withIndent('  ').convert(row.payload) : '';
    return DecoratedBox(
      decoration: BoxDecoration(color: PB.bgApp, borderRadius: BorderRadius.circular(PB.rLg)),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _line(_t('preview'), color: PB.textTertiary),
            const SizedBox(height: 5),
            _line(row.preview.isNotEmpty ? row.preview : payload, color: PB.textPrimary, max: _expanded ? null : 5),
            if (row.files.isNotEmpty)
              ExtensionActionPreview(
                key: ValueKey((row.extensionId, row.id)),
                controller: widget.controller,
                action: row,
              ),
            if (_expanded && row.preview.isNotEmpty && row.payload.isNotEmpty) ...[
              const Divider(),
              SelectableText(
                payload,
                style: TextStyle(color: PB.textPrimary, fontFamily: PB.monoFamily, fontSize: PB.fsSm),
              ),
            ],
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(
                style: TextButton.styleFrom(padding: EdgeInsets.zero),
                onPressed: () => setState(() => _expanded = !_expanded),
                icon: Icon(_expanded ? LucideIcons.chevronUp : LucideIcons.chevronDown, size: 14),
                label: Text(_t(_expanded ? 'hide' : 'inspect')),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _open(String link) async {
    bool ok = false;
    try {
      ok = await launchUrl(Uri.parse(link), mode: LaunchMode.externalApplication);
    } catch (_) {
      /* 错误信息不回显参数。 */
    }
    if (mounted && !ok) setState(() => _error = _t('openError'));
  }

  Widget _terminal(String status, String label, ExtensionAction row, String name, String summary) {
    final link = _first([row.url, widget.original.url]);
    final reason = _first([row.message, widget.original.message]);
    final subject = status == 'failed' && reason.isNotEmpty ? reason : summary;
    final completed = status == 'done';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Icon(
              completed ? LucideIcons.circleCheck : LucideIcons.circleMinus,
              size: 15,
              color: completed ? PB.success : PB.textTertiary,
            ),
            const SizedBox(width: 7),
            Expanded(
              child: Tooltip(
                message: subject,
                child: _line([name, label, subject].where((e) => e.isNotEmpty).join(' · '), max: 1),
              ),
            ),
            if (completed && link.isNotEmpty)
              TextButton.icon(
                onPressed: () => _open(link),
                icon: const Icon(LucideIcons.externalLink, size: 14),
                label: Text(_t('view'), maxLines: 1),
              ),
          ],
        ),
        if (_error != null) _errorLine(),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final row = _row, base = widget.original;
    final now = DateTime.now().millisecondsSinceEpoch;
    final status = row.expiredAt(now) ? 'expired' : row.status;
    final name = _first([row.name, base.name, widget.controller.find(row.extensionId)?.name ?? '', row.extensionId]);
    final summary = row.corrupt ? _t('damaged') : _first([row.summary, base.summary, row.title, base.title]);
    final target = row.corrupt ? '' : _first([row.target, base.target]);
    final manual = status == 'unknown' && row.needsUser;
    final label = _t(status == 'unknown' ? (manual ? 'manual' : 'checking') : status);
    final open = const {'pending', 'approved', 'executing', 'unknown'}.contains(status);
    if (!open) return _terminal(status, label, row, name, summary);
    final runAt = row.runAt ?? base.runAt;
    final until = row.expiresAt ?? base.expiresAt;
    // 还不知道运行状态时不猜。
    final paused = (widget.controller.find(row.extensionId)?.status ?? 'running') != 'running';
    final color = row.needsUser
        ? PB.warn
        : isLightMode
        ? PB.accentHover
        : PB.accent;
    final title = _first([row.title, base.title, row.type]);
    final scheduled = status == 'pending' || status == 'approved';
    final ready = !_loading && row.hasDetail;
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 620),
        margin: const EdgeInsets.symmetric(vertical: 6),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
        decoration: BoxDecoration(
          color: PB.bgElevated,
          borderRadius: BorderRadius.circular(PB.rXl),
          border: Border.all(color: PB.borderPrimary),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(LucideIcons.blocks, size: 16, color: PB.textSecondary),
                const SizedBox(width: 7),
                Expanded(
                  child: Text(
                    name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: PB.textPrimary, fontSize: PB.fsBase, fontWeight: FontWeight.w600),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Align(
                    alignment: Alignment.centerRight,
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: color.withValues(alpha: .10),
                        borderRadius: BorderRadius.circular(PB.rBase),
                      ),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                        child: _line(label, color: color),
                      ),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            if (target.isNotEmpty || title.isNotEmpty)
              _line([title, target].where((s) => s.isNotEmpty).join('  ·  '), color: PB.textTertiary),
            if (summary.isNotEmpty && (summary != title || target.isEmpty))
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  summary,
                  style: TextStyle(color: PB.textPrimary, fontSize: PB.fsLg, height: 1.45, fontWeight: FontWeight.w500),
                ),
              ),
            if (row.message.isNotEmpty) _line(row.message),
            if (manual) _line(_t('platform'), color: PB.warn),
            if (status == 'pending' &&
                ready &&
                (row.preview.isNotEmpty || row.files.isNotEmpty || row.payload.isNotEmpty))
              Padding(padding: const EdgeInsets.only(top: 12), child: _preview(row)),
            if (scheduled) ...[
              const SizedBox(height: 8),
              if (!paused || (runAt != null && runAt > now))
                _line(
                  runAt != null && runAt > now
                      ? '${_t('schedule')}  ${_time(runAt)}'
                      : _t(status == 'pending' ? 'now' : 'soon'),
                ),
              if (paused) _line(_t('offline'), color: PB.warn),
              if (until != null) _line('${_t('until')}  ${_time(until)}', color: PB.textTertiary),
            ],
            if (_error != null) _errorLine(),
            if (_loading || _busy)
              const Padding(padding: EdgeInsets.only(top: 10), child: LinearProgressIndicator(minHeight: 2)),
            if (ready && (row.needsUser || status == 'approved'))
              Padding(padding: const EdgeInsets.only(top: 10), child: _buttons(row)),
          ],
        ),
      ),
    );
  }
}
