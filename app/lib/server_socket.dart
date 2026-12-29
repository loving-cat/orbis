import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import 'api.dart';
import 'pinned_http.dart';

/// 每次建立实时连接只使用当前服务的证书和凭据。Dart 的默认 WebSocket
/// 客户端会缓存首次创建时的 HttpOverrides，换机和重连时不能复用它。
final class ServerSocketConnection {
  ServerSocketConnection._(this._http, this._channel) {
    // ready 与 stream 都会上报握手异常。由 stream 统一通知界面和调度重连。
    unawaited(
      _channel.ready.then<void>(
        (_) => _http.close(),
        onError: (Object _) => _http.close(force: true),
      ),
    );
  }

  factory ServerSocketConnection.connect(Api api, String fingerprint) {
    final url = api.socketUri;
    final http = _HandshakeClient(url, fingerprint);
    final credential = api.token;
    try {
      final channel = IOWebSocketChannel.connect(
        url,
        customClient: http,
        connectTimeout: const Duration(seconds: 15),
        pingInterval: const Duration(seconds: 30), // 手机切网、电脑睡着时系统不一定报断线
        headers: {
          if (credential != null && credential.isNotEmpty)
            HttpHeaders.authorizationHeader: 'Bearer $credential',
        },
      );
      return ServerSocketConnection._(http, channel);
    } catch (_) {
      http.close(force: true);
      rethrow;
    }
  }

  final _HandshakeClient _http;
  final IOWebSocketChannel _channel;
  final _waiting = <Completer<bool>>[];

  Stream<dynamic> get stream => _channel.stream;
  WebSocketSink get sink => _channel.sink;

  /// 发一帧，等对方确认收到。对方按顺序处理，所以紧跟着的 ping 有了回音，前面那帧就到了。
  /// 4 秒没有回音就当连接已经断了。
  Future<bool> deliver([Map<String, Object?>? frame]) {
    if (frame != null) sink.add(jsonEncode(frame));
    sink.add(jsonEncode({'t': 'ping', 'ts': DateTime.now().millisecondsSinceEpoch}));
    final answer = Completer<bool>();
    _waiting.add(answer);
    return answer.future.timeout(const Duration(seconds: 4), onTimeout: () => false);
  }

  /// 收到 pong。
  void answered() {
    if (_waiting.isNotEmpty) _waiting.removeAt(0).complete(true);
  }

  void close() {
    for (final answer in _waiting) {
      answer.complete(false);
    }
    _waiting.clear();
    _http.close(force: true);
    unawaited(_channel.sink.close().then<void>((_) {}, onError: (Object _) {}));
  }
}

/// WebSocket.connect 通过 openUrl 发起 Upgrade。限制为这一跳，防止认证头随重定向转发。
final class _HandshakeClient implements HttpClient {
  _HandshakeClient(Uri target, String raw) {
    final pin = normalizeFingerprint(raw);
    final secure = target.scheme == 'wss';
    if (raw.isNotEmpty &&
        (!secure ||
            pin?.length != 64 ||
            !RegExp(r'^[0-9a-fA-F:\s]+$').hasMatch(raw))) {
      throw const HandshakeException('Invalid server fingerprint');
    }
    final port = target.hasPort ? target.port : (secure ? 443 : 80);
    // 有指纹时只接受这张证书。未固定时按系统信任链校验，不继承另一台服务器的回调。
    _client = HttpClient(context: pin == null ? null : SecurityContext())
      ..connectionTimeout = const Duration(seconds: 12)
      ..badCertificateCallback = pin == null
          ? null
          : (cert, host, remotePort) =>
                host.toLowerCase() == target.host.toLowerCase() &&
                remotePort == port &&
                fingerprintMatches(pinned: pin, der: cert.der);
  }

  late final HttpClient _client;

  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) async {
    final request = await _client.openUrl(method, url);
    return request..followRedirects = false;
  }

  @override
  void close({bool force = false}) => _client.close(force: force);

  // 只对 dart:io 的 WebSocket 握手提供上面两个操作。
  @override
  Never noSuchMethod(Invocation invocation) =>
      throw UnsupportedError('WebSocket handshake only');
}

/// 底层异常可能包含连接地址或认证信息，界面和日志只使用固定文案。
String serverSocketError(Object error) {
  final cause = error is WebSocketChannelException ? error.inner : error;
  if (cause is TlsException) {
    return '无法验证服务器证书。请核对电脑上的证书校验码，证书变更后请重新扫码配对。';
  }
  if (cause is WebSocketException &&
      (cause.httpStatusCode == 401 || cause.httpStatusCode == 403)) {
    return '服务器拒绝了实时连接，请检查配对或重新连接。';
  }
  if (cause is TimeoutException) return '实时连接超时，正在重试。';
  return '实时连接失败，请检查网络和服务端。';
}
