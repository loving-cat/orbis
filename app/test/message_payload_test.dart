// 打开房间瘦身：Msg.stepCount 与统一解码（v2.1.4 手机端省流 · 提交 7）。
//   cd app && flutter test test/message_payload_test.dart
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/models.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Msg.stepCount', () {
    test('瘦身消息：steps 为空、stepCount 为服务端计数', () {
      final m = Msg.fromJson({
        'id': 'm1',
        'roomId': 'r1',
        'authorType': 'bot',
        'authorName': 'b',
        'text': '干完了',
        'status': 'done',
        'createdAt': 1,
        'steps': <dynamic>[],
        'stepCount': 37,
      });
      expect(m.steps, isEmpty);
      expect(m.stepCount, 37);
      expect(m.totalSteps, 37, reason: '「跑了多少步」要按服务端计数，不是按本地留下的条数');
    });

    test('未瘦身消息：stepCount 缺省为 null，totalSteps 回落 steps.length', () {
      final m = Msg.fromJson({
        'id': 'm2',
        'roomId': 'r1',
        'authorType': 'bot',
        'authorName': 'b',
        'text': '',
        'status': 'done',
        'createdAt': 1,
        'steps': [
          {'name': 'read_file', 'status': 'done'},
          {'name': 'run_tests', 'status': 'done'},
        ],
      });
      expect(m.stepCount, isNull);
      expect(m.totalSteps, 2);
    });

    test('两个字段都给时以 stepCount 为准（服务端是单一真源）', () {
      final m = Msg.fromJson({
        'id': 'm3',
        'roomId': 'r1',
        'authorType': 'bot',
        'authorName': 'b',
        'text': '',
        'status': 'streaming',
        'createdAt': 1,
        'steps': [
          {'name': 'read_file', 'status': 'running'},
        ],
        'stepCount': 9,
      });
      expect(m.totalSteps, 9);
    });
  });

  group('统一解码 decodeJsonBody', () {
    Map<String, dynamic> payload(int items) => {
          'messages': List.generate(items, (i) => {'id': 'm$i', 'text': 'x' * 40}),
        };

    test('小响应直接解（同步路径）', () async {
      final bytes = Uint8List.fromList(utf8.encode(jsonEncode(payload(2))));
      expect(bytes.length, lessThan(kIsolateDecodeThreshold));
      final out = await decodeJsonBody(bytes);
      expect((out['messages'] as List).length, 2);
    });

    test('大响应走 isolate 解码，结果与 jsonDecode 一致', () async {
      final src = payload(600); // 大约 27KB+，确保超过 64KB 门槛需更多条
      final bigger = payload(2000);
      final bytes = Uint8List.fromList(utf8.encode(jsonEncode(bigger)));
      expect(bytes.length, greaterThan(kIsolateDecodeThreshold),
          reason: '夹具必须真的超过 64KB，否则测不到 isolate 那条路');
      final out = await decodeJsonBody(bytes);
      expect(jsonEncode(out), jsonEncode(jsonDecode(utf8.decode(bytes))));
      expect((out['messages'] as List).length, 2000);
      expect(src.isNotEmpty, isTrue);
    });

    test('坏 JSON 一律返回空 map（不许把异常抛给界面）', () async {
      final out = await decodeJsonBody(Uint8List.fromList(utf8.encode('not json')));
      expect(out, isEmpty);
    });

    test('非对象 JSON（数组）返回空 map', () async {
      final out = await decodeJsonBody(Uint8List.fromList(utf8.encode('[1,2,3]')));
      expect(out, isEmpty);
    });
  });
}
