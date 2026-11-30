import 'dart:convert';
import 'dart:io' show File;
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import '../attachment_preview_request.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'html_attachment_preview.dart';
import 'md_text.dart';

/// 附件的阅读内容；HTML 始终使用离线沙箱，文本与图片使用原生 Flutter 阅读组件。
class AttachmentPreviewContent extends StatefulWidget {
  const AttachmentPreviewContent({super.key, required this.request});
  final AttachmentPreviewRequest request;

  @override
  State<AttachmentPreviewContent> createState() =>
      _AttachmentPreviewContentState();
}

class _AttachmentPreviewContentState extends State<AttachmentPreviewContent> {
  static const _textLimit = 512 * 1024;
  http.Client? _client;
  int _generation = 0;
  bool _loading = false;
  String? _text;
  String? _error;

  @override
  void initState() {
    super.initState();
    // ★ L10n.s(context) 要读 InheritedWidget，不能在 initState 里同步调；
    //   推到第一帧之后再读（页面一样是一打开就出现在读数中）。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _load();
    });
  }

  @override
  void didUpdateWidget(AttachmentPreviewContent oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.request != widget.request) _load();
  }

  @override
  void dispose() {
    _generation++;
    _client?.close();
    super.dispose();
  }

  Future<void> _load() async {
    final generation = ++_generation;
    _client?.close();
    _client = null;
    _text = null;
    _error = null;
    _loading = false;
    final request = widget.request;
    if (request.kind != AttachmentPreviewKind.markdown &&
        request.kind != AttachmentPreviewKind.text)
      return;
    final strings = L10n.s(context);
    // ★ 本地文件直达磁盘：没有服务端地址，走 http 只会报错。
    final localPath = request.localPath;
    if (localPath != null) {
      _loading = true;
      try {
        final text = await _readLocalText(localPath, strings);
        if (!mounted || generation != _generation) return;
        setState(() {
          _text = text;
          _loading = false;
        });
      } catch (_) {
        if (!mounted || generation != _generation) return;
        setState(() {
          _error = strings.t('preview.readFailed');
          _loading = false;
        });
      }
      return;
    }
    final client = http.Client();
    _client = client;
    _loading = true;
    try {
      final text = await _readText(
        client,
        request.sourceUrl,
        strings,
      ).timeout(const Duration(seconds: 30));
      if (!mounted || generation != _generation) return;
      setState(() {
        _text = text;
        _loading = false;
      });
    } catch (_) {
      if (!mounted || generation != _generation) return;
      setState(() {
        _error = strings.t('preview.readFailed');
        _loading = false;
      });
    } finally {
      client.close();
      if (identical(_client, client)) _client = null;
    }
  }

  /// 本机文本/代码/Markdown：最多读 512KB，超长追加提示，严格按 UTF-8 解。
  ///
  /// ★ 不整读：几十 MB 的日志 readAsBytes() 会直接 OOM —— 只开一个
  ///   `_textLimit + 1` 字节的有界读取流，多出来的那 1 字节用来判“被截断”。
  Future<String> _readLocalText(String path, AppStrings strings) async {
    final builder = BytesBuilder(copy: false);
    var total = 0;
    var truncated = false;
    await for (final chunk in File(path).openRead(0, _textLimit + 1)) {
      final room = _textLimit + 1 - total;
      if (chunk.length >= room) {
        builder.add(chunk.sublist(0, room));
        total += room;
        truncated = true;
        break;
      }
      builder.add(chunk);
      total += chunk.length;
    }
    final bytes = builder.takeBytes();
    final slice = bytes.length > _textLimit
        ? bytes.sublist(0, _textLimit)
        : bytes;
    final text = utf8.decode(slice, allowMalformed: true);
    return truncated
        ? '$text\n\n${strings.t('preview.truncated')}'
        : text;
  }

  Future<String> _readText(
    http.Client client,
    String sourceUrl,
    AppStrings strings,
  ) async {
    final response = await client.send(
      http.Request('GET', Uri.parse(sourceUrl))..followRedirects = false,
    );
    if (response.statusCode < 200 || response.statusCode >= 300)
      throw StateError('Attachment read failed');
    final bytes = <int>[];
    var truncated = false;
    await for (final chunk in response.stream) {
      final available = _textLimit - bytes.length;
      if (chunk.length > available) {
        bytes.addAll(chunk.take(available));
        truncated = true;
        break;
      }
      bytes.addAll(chunk);
    }
    final text = utf8.decode(bytes, allowMalformed: true);
    return truncated ? '$text\n\n${strings.t('preview.truncated')}' : text;
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final request = widget.request;
    if (request.kind == AttachmentPreviewKind.html) {
      return HtmlAttachmentPreview(
        key: ValueKey(request),
        source: Uri.parse(request.sourceUrl),
        declaredSize: request.file.size,
      );
    }
    if (request.kind == AttachmentPreviewKind.image) {
      return Padding(
        padding: const EdgeInsets.all(14),
        child: InteractiveViewer(
          key: ValueKey(request),
          minScale: 0.6,
          maxScale: 5,
          child: Center(
            child: request.localPath != null
                ? Image.file(
                    File(request.localPath!),
                    fit: BoxFit.contain,
                    errorBuilder: (_, _, _) =>
                        _PreviewMessage(strings.t('preview.imageFailed')),
                  )
                : Image.network(
                    request.sourceUrl,
                    fit: BoxFit.contain,
                    errorBuilder: (_, _, _) =>
                        _PreviewMessage(strings.t('preview.imageFailed')),
                  ),
          ),
        ),
      );
    }
    if (_loading)
      return const Center(
        child: SizedBox(
          width: 22,
          height: 22,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
      );
    if (_error != null) return _PreviewMessage(_error!);
    if (_text != null) {
      return SingleChildScrollView(
        key: ValueKey(request),
        padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
        child: request.kind == AttachmentPreviewKind.markdown
            ? MdText(
                _text!,
                selectable: true,
                style: TextStyle(
                  fontSize: PB.fsSm,
                  height: 1.6,
                  color: PB.textPrimary,
                ),
              )
            : SelectableText(
                _text!,
                style: TextStyle(
                  fontSize: PB.fsXs,
                  height: 1.5,
                  fontFamily: PB.monoFamily,
                  fontFamilyFallback: PB.monoFallback,
                  color: PB.textSecondary,
                ),
              ),
      );
    }
    return _PreviewMessage(strings.t('preview.unsupported'));
  }
}

class _PreviewMessage extends StatelessWidget {
  const _PreviewMessage(this.message);
  final String message;
  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(20),
      child: Text(
        message,
        textAlign: TextAlign.center,
        style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary),
      ),
    ),
  );
}
