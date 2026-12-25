// 手机端「前台强提醒」浮层：App 在前台时，别的房间来消息或出现审批/拍板，
// 用一张从顶部滑出的卡片提醒，而不是只靠系统通知（前台时不弹系统通知）。
//
// 设计约束：
//   · 消息和审批只在移动端弹（桌面端有任务栏角标 + 托盘，不需要挡屏幕），
//     扩展和别的空间的提醒两边都弹；
//   · 只订阅 AppState.activeMobileAlert 这一个信号源（唯一入口）；
//   · 自动收起用可取消 Timer，测试里 pump 完不留 pending timer。
import 'dart:async';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../mobile_alert.dart';
import '../scope.dart';
import '../space_route.dart';
import '../theme.dart';

class MobileAlertBanner extends StatefulWidget {
  const MobileAlertBanner({
    super.key,
    required this.child,
    this.forceMobile,
  });

  final Widget child;

  /// 测试用：强制按移动端渲染（避免依赖真实平台）。
  final bool? forceMobile;

  @override
  State<MobileAlertBanner> createState() => _MobileAlertBannerState();
}

class _MobileAlertBannerState extends State<MobileAlertBanner> {
  AppState? _state;
  Timer? _hideTimer;
  MobileAlert? _alert;

  bool get _mobile {
    final forced = widget.forceMobile;
    if (forced != null) return forced;
    if (kIsWeb) return false;
    return Platform.isAndroid || Platform.isIOS;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.maybeOf(context);
    if (identical(state, _state)) return;
    _state?.activeMobileAlert.removeListener(_onAlert);
    _state = state;
    _state?.activeMobileAlert.addListener(_onAlert);
  }

  @override
  void dispose() {
    _hideTimer?.cancel();
    _hideTimer = null;
    _state?.activeMobileAlert.removeListener(_onAlert);
    super.dispose();
  }

  void _onAlert() {
    if (!mounted) return;
    final next = _state?.activeMobileAlert.value;
    if (next == null) {
      setState(() => _alert = null);
      _hideTimer?.cancel();
      return;
    }
    _hideTimer?.cancel();
    setState(() => _alert = next);
    // 普通消息 4.5s，审批/拍板 8s（用户要读得完）
    _hideTimer = Timer(
      Duration(milliseconds: next.urgent ? 8000 : 4500),
      _dismiss,
    );
  }

  void _dismiss() {
    _hideTimer?.cancel();
    _hideTimer = null;
    if (!mounted) return;
    _state?.activeMobileAlert.value = null;
    setState(() => _alert = null);
  }

  void _open(MobileAlert alert) {
    final state = _state;
    _dismiss();
    if (state == null) return;
    requestRoom(context, alert.roomId);
  }

  @override
  Widget build(BuildContext context) {
    final alert = _alert, id = alert?.id ?? '';
    final show = _mobile || id.startsWith('extension:') || isSpaceRoute(id);
    // 有没有提醒都用同一层结构：提醒一出现就换结构的话，下面整个页面要重新挂一遍
    return Stack(
      children: [
        widget.child,
        if (alert != null && show)
          Positioned(
            left: 12,
            right: 12,
            top: 0,
            child: SafeArea(
              bottom: false,
              child: _AlertCard(
                alert: alert,
                onTap: () => _open(alert),
                onClose: _dismiss,
              ),
            ),
          ),
      ],
    );
  }
}

class _AlertCard extends StatelessWidget {
  const _AlertCard({
    required this.alert,
    required this.onTap,
    required this.onClose,
  });

  final MobileAlert alert;
  final VoidCallback onTap;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final accent = alert.urgent ? PB.danger : PB.colors(context).accent;
    return Dismissible(
      key: ValueKey('mobile-alert-${alert.id}'),
      direction: DismissDirection.up,
      onDismissed: (_) => onClose(),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(PB.rXl),
          child: Container(
            margin: const EdgeInsets.only(top: 6),
            padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
            decoration: BoxDecoration(
              color: PB.bgElevated,
              borderRadius: BorderRadius.circular(PB.rXl),
              border: Border.all(color: accent.withValues(alpha: 0.55)),
              boxShadow: PB.shadow(y: 6, blur: 18, alpha: 0.35),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(
                  alert.urgent ? LucideIcons.badgeAlert : LucideIcons.messageSquare,
                  size: 16,
                  color: accent,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              alert.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: PB.fsSm,
                                fontWeight: FontWeight.w600,
                                color: PB.textPrimary,
                              ),
                            ),
                          ),
                          if (alert.urgent)
                            Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 1,
                              ),
                              decoration: BoxDecoration(
                                color: accent.withValues(alpha: 0.18),
                                borderRadius: BorderRadius.circular(PB.rFull),
                              ),
                              child: Text(
                                strings.t('alert.urgent'),
                                style: TextStyle(
                                  fontSize: 10,
                                  fontWeight: FontWeight.w700,
                                  color: accent,
                                ),
                              ),
                            ),
                        ],
                      ),
                      if (alert.body.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          alert.body,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: PB.fsXxs,
                            height: 1.35,
                            color: PB.textTertiary,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                InkWell(
                  key: const ValueKey('mobile-alert-close'),
                  onTap: onClose,
                  borderRadius: BorderRadius.circular(PB.rFull),
                  child: Padding(
                    padding: const EdgeInsets.all(6),
                    child: Icon(
                      LucideIcons.x,
                      size: 14,
                      color: PB.textQuaternary,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
