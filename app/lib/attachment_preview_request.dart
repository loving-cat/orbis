import 'html_preview_loader.dart';
import 'models.dart';

enum AttachmentPreviewKind {
  pdf,
  document,
  html,
  markdown,
  text,
  image,
  unsupported,
}

/// 站内文本阅读支持的扩展名（代码 / 配置 / 表格都按纯文本读）。
const _localTextExtensions = <String>{
  '.txt',
  '.json',
  '.log',
  '.yml',
  '.yaml',
  '.xml',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.dart',
  '.py',
  '.sh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.toml',
  '.ini',
  '.env',
  '.csv',
  '.tsv',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.java',
  '.kt',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.swift',
  '.vue',
  '.svelte',
  '.gradle',
  '.conf',
  '.cfg',
};

const _imageExtensions = <String>{
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
};

const _documentExtensions = <String>{
  '.xlsx',
  '.xls',
  '.xlsm',
  '.ods',
  '.docx',
  '.csv',
  '.tsv',
};

String _localMimeFor(String name) {
  final lower = name.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return 'text/markdown';
  }
  for (final extension in _imageExtensions) {
    if (!lower.endsWith(extension)) continue;
    final subtype = extension == '.jpg' ? 'jpeg' : extension.substring(1);
    return 'image/$subtype';
  }
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.tsv')) return 'text/tab-separated-values';
  return 'text/plain';
}

/// 附件阅读请求；原始地址用于下载，展示地址按文件种类派生。
class AttachmentPreviewRequest {
  const AttachmentPreviewRequest({
    required this.file,
    required this.sourceUrl,
    this.localPath,
  });

  /// 本机文件（聊天里的 `./report.html`、`D:\work\plan.md`）。
  ///
  /// 这类文件不在服务端，没有附件 id：直接读本机字节，走同一条离线预览通道。
  /// 顶栏的「用系统程序打开」还会用它去泡系统浏览器（保留相对 CSS/JS/图片）。
  factory AttachmentPreviewRequest.localFile({
    required String path,
    required String name,
    int size = 0,
  }) {
    return AttachmentPreviewRequest(
      file: Attachment(
        id: 'local:$path',
        name: name,
        kind: 'file',
        mime: _localMimeFor(name),
        size: size,
      ),
      sourceUrl: Uri.file(path).toString(),
      localPath: path,
    );
  }

  /// 兼容旧名字（2.0.3 的聊天本地 HTML 链接只走这条路）。
  factory AttachmentPreviewRequest.localHtml({
    required String path,
    required String name,
    int size = 0,
  }) {
    return AttachmentPreviewRequest.localFile(
      path: path,
      name: name,
      size: size,
    );
  }

  final Attachment file;
  final String sourceUrl;

  /// 非空 = 数据来自本机文件（不经过服务端 / HTTP）。
  final String? localPath;

  AttachmentPreviewKind get kind {
    final name = file.name.toLowerCase();
    final mime = file.mime.split(';').first.trim().toLowerCase();
    final extension = name.contains('.') ? name.substring(name.lastIndexOf('.')) : '';
    if (isHtmlAttachment(file.name, file.mime))
      return AttachmentPreviewKind.html;
    if (name.endsWith('.pdf') || mime == 'application/pdf') {
      return AttachmentPreviewKind.pdf;
    }
    // 本地 CSV/TSV 按纯文本读（服务端附件的表格仍走 document/html 渲染）
    if (localPath != null && (extension == '.csv' || extension == '.tsv')) {
      return AttachmentPreviewKind.text;
    }
    if (_documentExtensions.any(name.endsWith)) {
      return AttachmentPreviewKind.document;
    }
    if (file.isImage ||
        mime.startsWith('image/') ||
        _imageExtensions.any(name.endsWith)) {
      return AttachmentPreviewKind.image;
    }
    if (name.endsWith('.md') ||
        name.endsWith('.markdown') ||
        mime == 'text/markdown') {
      return AttachmentPreviewKind.markdown;
    }
    if (mime.startsWith('text/') ||
        _localTextExtensions.any(name.endsWith)) {
      return AttachmentPreviewKind.text;
    }
    return AttachmentPreviewKind.unsupported;
  }

  /// ★ file:// 永远不交给 WebView：PDF / Office 的预览地址是服务端的 /html，
  ///   本地文件只走原生组件（HTML 走 OfflineHtmlView 沙箱）。
  bool get usesWebView =>
      localPath == null &&
      (kind == AttachmentPreviewKind.pdf ||
          kind == AttachmentPreviewKind.document);

  String get viewUrl {
    if (kind != AttachmentPreviewKind.document) return sourceUrl;
    final uri = Uri.tryParse(sourceUrl);
    return uri == null
        ? sourceUrl
        : uri.replace(path: '${uri.path}/html').toString();
  }

  @override
  bool operator ==(Object other) =>
      other is AttachmentPreviewRequest &&
      sourceUrl == other.sourceUrl &&
      localPath == other.localPath &&
      file.id == other.file.id &&
      file.name == other.file.name &&
      file.mime == other.file.mime &&
      file.kind == other.file.kind &&
      file.size == other.file.size;

  @override
  int get hashCode => Object.hash(
    sourceUrl,
    localPath,
    file.id,
    file.name,
    file.mime,
    file.kind,
    file.size,
  );
}
