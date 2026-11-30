import 'package:flutter/widgets.dart';

import '../attachment_preview_request.dart';
import '../browser_pane_state.dart';
import '../models.dart';
import '../scope.dart';
import 'attachment_preview_scope.dart';
import 'attachment_preview_surface.dart';

/// 附件正文与展示按钮共用入口，按真实栏宽选择侧栏或二级预览。
Future<void> openAttachmentPreview(
  BuildContext context,
  Attachment file,
  String sourceUrl,
) {
  return openAttachmentPreviewRequest(
    context,
    AttachmentPreviewRequest(file: file, sourceUrl: sourceUrl),
  );
}

/// 已经解析好的请求也走同一条路（本地 HTML / 聊天里的附件链接都需要）。
///
/// ★ 本地 HTML 没有服务端访问地址，不能拼 URL —— 由调用方先建好
///   [AttachmentPreviewRequest.localHtml]，这里只负责决定进侧栏还是弹窗。
Future<void> openAttachmentPreviewRequest(
  BuildContext context,
  AttachmentPreviewRequest request,
) async {
  final state = context.getInheritedWidgetOfExactType<AppScope>()?.notifier;
  if (state != null &&
      AttachmentPreviewScope.maybeOf(context)?.inlineAvailable == true) {
    state.showAttachmentRequest(request);
    return;
  }
  if (state != null &&
      state.browser.open &&
      state.browser.kind == PaneContentKind.file) {
    state.closeBrowserPane();
  }
  await showAttachmentSecondary(context, request);
}
