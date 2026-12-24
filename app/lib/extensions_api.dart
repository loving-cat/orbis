/// 扩展中心的用户操作只走主服务，所有写请求均在发起时申请单次凭据。
part of 'api.dart';

final _manifestFingerprint = RegExp(r'^[0-9a-f]{64}$');

class ExtensionsApi {
  ExtensionsApi(this._api, this._current);

  final Api _api;
  final bool Function() _current;
  static const _base = '/api/extensions';

  String _item(String id) {
    if (!validExtensionId(id)) throw const FormatException('Invalid extension id');
    return '$_base/$id';
  }

  String _action(String id, String ref) {
    if (!validActionId(ref)) throw const FormatException('Invalid action id');
    return '${_item(id)}/actions/$ref';
  }

  Future<Map<String, dynamic>> list() => _api.get(_base);
  Future<Map<String, dynamic>> detail(String id) => _api.get(_item(id));

  Future<Map<String, dynamic>> actions(String id, {String? before, bool open = false, int limit = 50}) => _api.get(
    '${_item(id)}/actions',
    query: {if (open) 'open': '1', if (before != null) 'before': before, 'limit': limit.clamp(1, 200).toString()},
  );

  Future<Map<String, dynamic>> action(String id, String ref) => _api.get(_action(id, ref));

  Future<Uint8List> actionFile(String id, String ref, int index) async {
    if (index < 0 || index > 999) throw RangeError.range(index, 0, 999);
    final bytes = await _api.bytes('${_action(id, ref)}/files/$index');
    return bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
  }

  Future<Map<String, dynamic>> install(String source, {String? expect, String? confirm}) async {
    final res = await _send('POST', '$_base/install', {
      'source': source,
      if (expect != null) 'expect': expect,
      if (confirm != null) 'confirm': confirm,
    }, timeout: const Duration(minutes: 3));
    if (res.statusCode == 403) {
      final body = await decodeJsonBody(res.bodyBytes);
      final manifest = body['manifest'];
      final fingerprint = body['fingerprint'];
      if (body['code'] == 'E_CONFIRM' &&
          manifest is Map<String, dynamic> &&
          manifest['id'] is String &&
          validExtensionId(manifest['id']) &&
          (expect == null || expect == manifest['id']) &&
          fingerprint is String &&
          _manifestFingerprint.hasMatch(fingerprint)) {
        throw ExtensionConfirmation(manifest: manifest, fingerprint: fingerprint);
      }
    }
    return _api._decode(res);
  }

  Future<Map<String, dynamic>> configure(String id, Map<String, dynamic> patch) async =>
      _api._decode(await _send('PATCH', _item(id), patch));

  Future<Map<String, dynamic>> setEnabled(String id, bool enabled) async =>
      _api._decode(await _send('POST', '${_item(id)}/${enabled ? 'enable' : 'disable'}', const {}));

  Future<void> uninstall(String id) async {
    await _api._decode(await _send('DELETE', _item(id), null));
  }

  Future<Map<String, dynamic>> decide(String id, String ref, String decision, {required String channel}) async {
    if (!const {'local', 'device'}.contains(channel) ||
        !const {'approve', 'deny', 'done', 'not_done'}.contains(decision)) {
      throw const FormatException('Invalid action decision');
    }
    return _api._decode(
      await _send('POST', '${_action(id, ref)}/decide', {'decision': decision}, channel: channel),
    );
  }

  Future<http.Response> _send(
    String method,
    String path,
    Map<String, dynamic>? body, {
    String? channel,
    Duration timeout = const Duration(seconds: 30),
  }) async {
    if (!_current()) throw const ExtensionServiceChanged();
    final request = http.Request(method, _api._uri(path));
    request.headers.addAll(await _api._adminHeaders(method, path));
    // 申请 nonce 也可能跨过切服。不能等响应返回时才判断。
    if (!_current()) throw const ExtensionServiceChanged();
    if (channel != null) request.headers[Api.channelHeader] = channel;
    if (body != null) request.body = jsonEncode(body);
    return request.send().then(http.Response.fromStream).timeout(timeout);
  }
}
