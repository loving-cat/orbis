// 用 Orbis 自身生成的一次性测试证书做真实回环 WSS 握手，不读用户配置、不访问公网。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/pinned_http.dart';
import 'package:pi_bot/server_socket.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Host {
  _Host(this.server, this.pin);

  final HttpServer server;
  final String pin;
  final sockets = <WebSocket>[];
  final requests = <HttpRequest>[];
  final frames = <Map>[];
  final posts = <(String, Map)>[];
  bool mute = false; // 连着，但再也没有回音
  bool reject = false;
  bool redirect = false;
  String get base => 'https://127.0.0.1:${server.port}';

  static Future<_Host> create() async {
    final src = File('../server/src/tls.js').absolute.uri;
    final cert = await Process.run(
      Platform.environment['ORBIS_TEST_NODE'] ?? 'node',
      [
        '--input-type=module',
        '-e',
        "import {createSelfSignedCertificate as create} from '${src.toString()}';"
            "const {certPem,keyPem,fingerprint}=create({ips:[]});"
            "process.stdout.write(JSON.stringify([certPem,keyPem,fingerprint]))",
      ],
    );
    if (cert.exitCode != 0) throw StateError('未生成临时测试证书');
    final values = jsonDecode(cert.stdout as String) as List;
    final ctx = SecurityContext()
      ..useCertificateChainBytes(utf8.encode(values[0] as String))
      ..usePrivateKeyBytes(utf8.encode(values[1] as String));
    final server = await HttpServer.bindSecure(
      InternetAddress.loopbackIPv4,
      0,
      ctx,
    );
    final host = _Host(server, values[2] as String);
    server.listen(
      host.handle,
      onError: (Object e) {
        if (e is! HandshakeException && e is! SocketException) throw e;
      },
    );
    return host;
  }

  Future<void> handle(HttpRequest req) async {
    if (!WebSocketTransformer.isUpgradeRequest(req)) {
      if (req.method == 'POST') {
        posts.add((req.uri.path, jsonDecode(await utf8.decodeStream(req)) as Map));
      }
      req.response.headers.contentType = ContentType.json;
      req.response.write(
        jsonEncode({
          'settings': {},
          'requests': [],
          'server': {},
          'rooms': [],
          'bots': [],
        }),
      );
      await req.response.close();
      return;
    }
    requests.add(req);
    if (redirect && req.uri.path == '/ws') {
      await req.response.redirect(Uri.parse('$base/other'));
      return;
    }
    if (reject) {
      req.response.statusCode = 401;
      await req.response.close();
      return;
    }
    final socket = await WebSocketTransformer.upgrade(req);
    sockets.add(socket);
    socket.listen((raw) {
      final frame = jsonDecode(raw as String) as Map;
      frames.add(frame);
      if (frame['t'] == 'ping' && !mute) socket.add(jsonEncode({'t': 'pong'}));
    }, onError: (Object _) {});
    socket.add(
      jsonEncode({
        't': 'hello',
        'server': {},
        'rooms': [],
        'bots': [],
        'summaries': [],
      }),
    );
  }

  Future<void> stop() async {
    await server.close(force: true);
    for (final socket in sockets) {
      await socket.close();
    }
  }
}

Future<void> _waitFor(bool Function() condition) async {
  final clock = Stopwatch()..start();
  while (!condition() && clock.elapsed < const Duration(seconds: 5)) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
  expect(condition(), isTrue);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late _Host a, b;
  late AppState state;
  const credential = 'wss-fixture-only';
  void open(_Host server, String pin) {
    state.disconnect();
    state.serverUrl = server.base;
    state.token = credential;
    state.serverFingerprint = pin;
    state.api = Api(server.base, credential);
    state.connect();
  }

  setUpAll(() async {
    HttpOverrides.global = null;
    a = await _Host.create();
    b = await _Host.create();
  });
  tearDownAll(() async {
    HttpOverrides.global = null;
    await a.stop();
    await b.stop();
  });
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    state = AppState();
  });
  tearDown(() {
    state.dispose();
    HttpOverrides.global = null;
    a.reject = false;
    a.redirect = false;
  });

  test('换服后使用新证书并在断线后恢复，旧的全局客户端不能干扰新握手', () async {
    await state.useToken(a.base, credential, fingerprint: a.pin);
    await _waitFor(() => state.link == LinkState.online);
    final before = b.sockets.length;
    await state.useToken(b.base, credential, fingerprint: b.pin);
    await _waitFor(() => state.link != LinkState.connecting);
    expect(state.link, LinkState.online);
    expect(b.sockets.length, before + 1);
    await b.sockets.last.close();
    await _waitFor(
      () => b.sockets.length == before + 2 && state.link == LinkState.online,
    );
    expect(state.lastError, isNull);
  });

  test('连着但没有回音：发送和停止改走普通请求，编号不变，再重新连上；有回音就只走长连接', () async {
    await state.useToken(a.base, credential, fingerprint: a.pin);
    await _waitFor(() => state.link == LinkState.online);
    await state.sendMessage('r1', '在吗');
    await state.abort('r1');
    expect(a.posts, isEmpty);
    a.mute = true;
    addTearDown(() => a.mute = false);
    final before = a.sockets.length;
    await Future.wait([state.sendMessage('r1', '还在吗'), state.abort('r1')]);
    expect(a.posts.map((p) => p.$1), unorderedEquals(['/api/rooms/r1/send', '/api/rooms/r1/abort']));
    final sent = a.frames.where((f) => f['t'] == 'send');
    expect(sent.map((f) => f['text']), ['在吗', '还在吗']);
    final again = a.posts.firstWhere((p) => p.$1.endsWith('/send')).$2;
    expect([again['text'], again['requestId']], ['还在吗', sent.last['requestId']]);
    await _waitFor(() => a.sockets.length > before && state.link == LinkState.online);
  });

  test('另一个 http 客户端与当前主机的指纹不同时仍能收到 hello', () async {
    installPinnedFingerprint(a.pin);
    final connection = ServerSocketConnection.connect(
      Api(b.base, credential),
      b.pin,
    );
    addTearDown(connection.close);
    final raw = await connection.stream.first.timeout(
      const Duration(seconds: 5),
    );
    expect(jsonDecode(raw as String)['t'], 'hello');
  });

  test('错误或缺失的指纹不能借用全局信任，错误不包含原始 URL 和异常', () async {
    installPinnedFingerprint(a.pin);
    final count = a.requests.length;
    for (final pin in [b.pin, '', a.pin.substring(0, 6)]) {
      open(a, pin);
      await _waitFor(() => state.link != LinkState.connecting);
      expect(state.link, LinkState.offline);
      expect(a.requests.length, count);
      expect(state.lastError, contains('证书'));
      expect(state.lastError, isNot(contains('Exception')));
      expect(state.lastError, isNot(contains(credential)));
    }
  });

  test('升级失败不泄露凭据，并保留中转路径', () async {
    a.reject = true;
    installPinnedFingerprint(a.pin);
    state.api = Api('${a.base}/route', credential);
    state.serverFingerprint = a.pin;
    state.connect();
    await _waitFor(() => state.link != LinkState.connecting);
    expect(state.link, LinkState.offline);
    expect(a.requests.last.uri.path, '/route/ws');
    expect(a.requests.last.uri.query, isEmpty);
    expect(
      a.requests.last.headers.value('authorization'),
      'Bearer $credential',
    );
    expect(state.lastError, isNot(contains(credential)));
    expect(state.lastError, isNot(contains('/route')));
  });

  test('握手不跟随重定向到其他路径', () async {
    a.redirect = true;
    installPinnedFingerprint(a.pin);
    final count = a.requests.length;
    open(a, a.pin);
    await _waitFor(() => state.link != LinkState.connecting);
    expect(state.link, LinkState.offline);
    expect(a.requests.length, count + 1);
  });
}
