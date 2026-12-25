/// 真的主机：主服务、运营和开发两个空间、HTTP 和长连接都是真的，只有模型和分享平台是本机替身。
///
/// 数据全在临时目录里。脚本在 `server/tests/fixtures/space-live.mjs`。
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';
import 'package:pi_bot/server/locate.dart';

/// 等到条件成立。真的进程在跑，慢机器上要留足时间。
Future<void> until(bool Function() ok, String what, {Duration limit = const Duration(seconds: 60)}) async {
  final waited = Stopwatch()..start();
  while (!ok()) {
    if (waited.elapsed > limit) fail('等不到：$what');
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

class LiveHost {
  LiveHost._(this._process, this._replies);

  final Process _process;
  final StreamIterator<String> _replies;
  final _errors = StringBuffer();
  late final String url, dataDir, ops, dev, model;

  /// 找不到 Node 或者服务端依赖没装时返回 null，用例跳过。
  static Future<LiveHost?> start() async {
    final server = Directory('../server').absolute.path;
    if (!Directory('$server/node_modules').existsSync()) return null;
    final node = await findNode(Directory.current.path);
    if (node == null) return null;
    final process = await Process.start(node, ['$server/tests/fixtures/space-live.mjs']);
    final lines = process.stdout.transform(utf8.decoder).transform(const LineSplitter());
    final host = LiveHost._(process, StreamIterator(lines.where((line) => line.startsWith('@'))));
    process.stderr.transform(utf8.decoder).listen(host._errors.write);
    final ready = await host._read();
    host
      ..url = ready['url'] as String
      ..dataDir = ready['dataDir'] as String
      ..ops = ready['ops'] as String
      ..dev = ready['dev'] as String
      ..model = ready['model'] as String;
    return host;
  }

  Future<Map<String, dynamic>> _read() async {
    if (!await _replies.moveNext()) throw StateError('主机没起来：$_errors');
    return jsonDecode(_replies.current.substring(1)) as Map<String, dynamic>;
  }

  /// 让主机那边做一件事，等它做完。
  Future<Object?> ask(String name, [Map<String, Object?> args = const {}]) async {
    _process.stdin.writeln(jsonEncode({'name': name, ...args}));
    final reply = await _read();
    if (reply['error'] != null) throw StateError('$name：${reply['error']}');
    return reply['ok'];
  }

  /// 关掉输入，它自己停掉所有进程、删掉临时目录。
  Future<void> stop() async {
    await _process.stdin.close();
    await _process.exitCode.timeout(const Duration(seconds: 30), onTimeout: () {
      _process.kill();
      return -1;
    });
  }
}

/// 真的网络，只是可以让某些回包晚点到：请求已经发出去，主机也已经处理完。
class LateReplies {
  final sent = <http.BaseRequest>[];
  final _gates = <String, Completer<void>>{};
  int waiting = 0;

  void hold(String path) => _gates[path] = Completer();
  void letGo() {
    for (final gate in _gates.values) {
      gate.complete();
    }
    _gates.clear();
  }

  Future<T> run<T>(Future<T> Function() body) => http.runWithClient(body, () => _LateClient(this));
}

class _LateClient extends http.BaseClient {
  _LateClient(this._late);
  final LateReplies _late;
  final _inner = IOClient();

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    _late.sent.add(request);
    final response = await _inner.send(request);
    final gate = _late._gates[request.url.path];
    if (gate != null) {
      _late.waiting++;
      await gate.future;
      _late.waiting--;
    }
    return response;
  }

  @override
  void close() => _inner.close();
}
