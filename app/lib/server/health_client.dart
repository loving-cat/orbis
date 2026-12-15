/// 启动器和端口探测共用的健康检查请求，统一超时、正文上限和连接清理。
library;
import 'dart:io';

import 'health.dart';

/// 读一次 `/health` 正文。响应异常或超时均返回 null。
Future<String?> fetchHealthBody(
  String baseUrl, {
  Duration timeout = const Duration(seconds: 2),
}) async {
  final client = HttpClient()..connectionTimeout = timeout;
  try {
    final req = await client
        .getUrl(Uri.parse('$baseUrl/health'))
        .timeout(timeout);
    final res = await req.close().timeout(timeout);
    if (res.statusCode != 200 || res.contentLength > maxHealthResponseBytes) {
      return null;
    }
    return await readHealthResponseBody(res).timeout(timeout);
  } catch (_) {
    return null;
  } finally {
    client.close(force: true);
  }
}
