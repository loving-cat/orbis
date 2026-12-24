/// 只从动作台账读取审批时的文件副本。历史列表中未进入视口的图片不提前下载。
library;

import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../extensions_controller.dart';
import '../l10n/l10n.dart';
import '../theme.dart';

final _image = RegExp(r'\.(?:png|jpe?g|gif|webp|bmp|avif|heic)$', caseSensitive: false);

class ExtensionActionPreview extends StatelessWidget {
  const ExtensionActionPreview({super.key, required this.controller, required this.action});
  final ExtensionsController controller;
  final ExtensionAction action;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 10),
    child: Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        for (final (i, file) in action.files.indexed)
          if (file['name'] case final String name)
            if (_image.hasMatch(name))
              _Thumbnail(
                key: ValueKey((controller.epoch, action.id, i, file['sha256'])),
                name: name,
                read: () => controller.actionFile(action.extensionId, action.id, i),
              )
            else
              Text(
                name,
                style: TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
              ),
      ],
    ),
  );
}

class _Thumbnail extends StatefulWidget {
  const _Thumbnail({super.key, required this.name, required this.read});
  final String name;
  final Future<Uint8List> Function() read;

  @override
  State<_Thumbnail> createState() => _ThumbnailState();
}

class _ThumbnailState extends State<_Thumbnail> {
  Future<Uint8List>? _loading;

  void _load() {
    if (mounted && _loading == null)
      setState(() {
        _loading = widget.read();
      });
  }

  void _show(Uint8List bytes) {
    showDialog<void>(
      context: context,
      builder: (ctx) => Dialog(
        clipBehavior: Clip.antiAlias,
        child: Stack(
          alignment: Alignment.topRight,
          children: [
            SizedBox.expand(
              child: InteractiveViewer(
                maxScale: 5,
                child: Image.memory(
                  bytes,
                  fit: BoxFit.contain,
                  semanticLabel: widget.name,
                  errorBuilder: (_, _, _) => Center(child: Text(L10n.s(ctx).t('extensionCard.imageError'))),
                ),
              ),
            ),
            IconButton.filledTonal(
              tooltip: L10n.s(ctx).t('common.close'),
              onPressed: () => Navigator.pop(ctx),
              icon: const Icon(LucideIcons.x),
            ),
          ],
        ),
      ),
    );
  }

  Widget _retry() => IconButton(
    tooltip: L10n.s(context).t('extensionCard.imageError'),
    icon: const Icon(LucideIcons.imageOff),
    onPressed: () => setState(() {
      _loading = widget.read();
    }),
  );

  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(PB.rLg),
    child: SizedBox.square(
      dimension: 92,
      child: ColoredBox(
        color: PB.bgActive,
        child: _loading == null
            ? _FirstPaint(onShow: _load)
            : FutureBuilder<Uint8List>(
                future: _loading,
                builder: (_, snapshot) {
                  if (snapshot.hasError) return _retry();
                  final bytes = snapshot.data;
                  if (bytes == null) {
                    return const Center(
                      child: SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2)),
                    );
                  }
                  return Tooltip(
                    message: L10n.s(context).t('extensionCard.image'),
                    child: InkWell(
                      onTap: () => _show(bytes),
                      child: Image.memory(
                        bytes,
                        cacheWidth: 288,
                        semanticLabel: widget.name,
                        fit: BoxFit.cover,
                        errorBuilder: (_, _, _) => _retry(),
                      ),
                    ),
                  );
                },
              ),
      ),
    ),
  );
}

/// Sliver 会预建滚动缓存，整列滚动也会绘制视口外的孩子，因此同时检查实际可见区域。
class _FirstPaint extends SingleChildRenderObjectWidget {
  const _FirstPaint({required this.onShow});
  final VoidCallback onShow;

  @override
  RenderObject createRenderObject(BuildContext context) => _ViewportProbe(onShow);
}

class _ViewportProbe extends RenderProxyBox {
  _ViewportProbe(this.onShow);
  final VoidCallback onShow;
  bool seen = false;

  @override
  void paint(PaintingContext context, Offset offset) {
    if (seen) return;
    RenderObject? ancestor = parent;
    while (ancestor != null) {
      if (ancestor is RenderAbstractViewport) {
        final bounds = MatrixUtils.transformRect(getTransformTo(ancestor), paintBounds);
        if (!bounds.overlaps(ancestor.paintBounds)) return;
      }
      ancestor = ancestor.parent;
    }
    seen = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (attached) onShow();
    });
  }
}
