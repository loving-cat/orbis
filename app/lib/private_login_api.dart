/// 网站登录仅限已认证的当前连接。账号和密码只在点击提交后送往专用接口。
part of 'api.dart';

const _loginRoute = '/api/private-login';
final _invalidAddress = RegExp(r'[\s\\\x00-\x1F\x7F]');
final _unsafeSite = RegExp(
  r'@|%(?:0[ad]|00|2f|5c)|(?:^|/)(?:\.|%2e){1,2}(?:/|$)',
  caseSensitive: false,
);
final _invalidEntry = RegExp(r'[\x00\r\n]');
final _receiptId = RegExp(r'^[a-zA-Z0-9_-]{1,128}$');
final _numericHost = RegExp(r'(^|\.)(?:[0-9]+|0[xX][0-9a-fA-F]+)$');

Uri? _address(String raw) {
  if (_invalidAddress.hasMatch(raw) || !raw.contains('://')) return null;
  final uri = Uri.tryParse(raw);
  if (uri == null ||
      !uri.hasAuthority ||
      uri.host.isEmpty ||
      uri.hasQuery ||
      uri.hasFragment ||
      uri.userInfo.isNotEmpty ||
      raw.split('://')[1].split('/').first.contains('@')) {
    return null;
  }
  return uri;
}

extension PrivateLoginTransport on Api {
  bool get canSendPrivateLogin {
    if (token == null || token!.isEmpty) return false;
    final address = _address(baseUrl);
    if (address == null || (address.path.isNotEmpty && address.path != '/')) {
      return false;
    }
    return address.scheme == 'https' ||
        (address.scheme == 'http' &&
            (address.host == '127.0.0.1' || address.host == '::1'));
  }
}

/// 仅在客户端提前拒绝明显无效的目标。域名解析和页面来源由服务端再次校验。
bool validPrivateLoginUrl(String raw) {
  if (raw.length > 512 || _unsafeSite.hasMatch(raw)) return false;
  final uri = _address(raw);
  if (uri == null || uri.scheme != 'https' || uri.port < 1 || uri.port > 65535)
    return false;
  final host = uri.host;
  return host.contains('.') &&
      !host.contains(':') &&
      !host.endsWith('.') &&
      !host.endsWith('.localhost') &&
      !host.endsWith('.local') &&
      !host.endsWith('.internal') &&
      !host.contains('..') &&
      !_numericHost.hasMatch(host);
}

bool validPrivateLoginValue(String text, {required int limit}) =>
    text.trim().isNotEmpty &&
    text.length <= limit &&
    !_invalidEntry.hasMatch(text);

/// 只传递允许展示的固定错误码，不回显服务端错误内容。
enum PrivateLoginFailure implements Exception {
  transport('LOGIN_TRANSPORT'), network('LOGIN_NETWORK');

  const PrivateLoginFailure(this.code);
  final String code;
  @override
  String toString() => code;
}

/// 不走通用 post。只解析成功响应的白名单字段，异常中可能含原始请求或响应。
Future<String?> _submitLogin(
  Api api,
  Map<String, String> fields,
  bool Function() current,
) async {
  final auth = api.token;
  final payload = Map<String, String>.of(fields);
  bool ready() => current() && api.token == auth && api.canSendPrivateLogin;
  if (!ready() ||
      payload.length != 4 ||
      !_receiptId.hasMatch(payload['botId'] ?? '') ||
      !validPrivateLoginUrl(payload['url'] ?? '') ||
      !validPrivateLoginValue(payload['account'] ?? '', limit: 320) ||
      !validPrivateLoginValue(payload['password'] ?? '', limit: 1024))
    return null;
  final client = http.Client();
  Future<Map<String, dynamic>?> send(
    String path,
    Map<String, dynamic> body, {
    String? nonce,
  }) async {
    final request = http.Request('POST', api._uri(path))
      ..followRedirects = false
      ..headers.addAll({
        ...api._headers,
        if (nonce != null) Api.nonceHeader: nonce,
      })
      ..bodyBytes = utf8.encode(jsonEncode(body));
    final response = await client.send(request);
    final denied = response.statusCode == 403;
    if (!denied && (response.statusCode < 200 || response.statusCode >= 300)) return null;
    final bytes = BytesBuilder();
    await for (final chunk in response.stream) {
      if (bytes.length + chunk.length > 8192) return null;
      bytes.add(chunk);
    }
    final json = await decodeJsonBody(bytes.takeBytes());
    if (denied) {
      for (final failure in PrivateLoginFailure.values) {
        if (failure.code == json['code']) throw failure;
      }
      return null;
    }
    return json;
  }

  try {
    final purpose = Api._noncePurposeFor('POST', _loginRoute);
    if (purpose != 'policy') return null;
    final ticket = await send('/api/local-nonce', {
      'purpose': purpose!,
      // 先让当前连接核验站点与执行模式，旧端无明确许可时不发送账号密码。
      'privateLogin': {
        'botId': payload['botId'],
        'url': Uri.parse(payload['url']!).origin,
      },
    }).timeout(const Duration(seconds: 10));
    final nonce = ticket?['nonce'];
    if (ticket?['privateLoginAllowed'] != true ||
        nonce is! String || nonce.isEmpty || !ready()) return null;
    final receipt = await send(
      _loginRoute,
      payload,
      nonce: nonce,
    ).timeout(const Duration(seconds: 30));
    final room = receipt?['roomId'];
    final id = receipt?['messageId'];
    if (!ready() ||
        receipt?['ok'] != true ||
        receipt?['error'] != null ||
        room is! String ||
        !_receiptId.hasMatch(room) ||
        !room.startsWith('dm_') ||
        id is! String ||
        !_receiptId.hasMatch(id))
      return null;
    return room;
  } on PrivateLoginFailure {
    rethrow;
  } catch (_) {
    return null;
  } finally {
    payload.clear();
    client.close();
  }
}
