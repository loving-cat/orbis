// 重连恢复「谁在干活」：纯函数，按 lane 落回三张集合表。
//
// 为什么要测试：这是**兼容老服务端**的地方。字段缺失/形状不对时必须安静地什么都不做，
// 不能因为一次 hello 把已有状态清空或抛异常（那等于每次重连都白跑一遍）。
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/typing_restore.dart';

void main() {
  late Map<String, bool> typing;
  late Map<String, Set<String>> working;
  late Map<String, Set<String>> talking;
  late Map<String, Set<String>> typingBots;

  setUp(() {
    typing = {};
    working = {};
    talking = {};
    typingBots = {};
  });

  void restore(dynamic raw) => restoreActiveTyping(
    raw,
    typing: typing,
    workingBots: working,
    talkingBots: talking,
    typingBots: typingBots,
  );

  group('restoreActiveTyping', () {
    test('老服务端没有这个字段（null / 非 List / 空）→ 安全 no-op', () {
      restore(null);
      restore('not-a-list');
      restore(const []);
      expect(typing, isEmpty);
      expect(working, isEmpty);
      expect(talking, isEmpty);
      expect(typingBots, isEmpty);
    });

    test('work 轨恢复：进 workingBots + typingBots，房间打字态置 true', () {
      restore([
        {'roomId': 'r1', 'botId': 'b1', 'lane': 'work'},
      ]);
      expect(working['r1'], {'b1'});
      expect(talking['r1'], isNull);
      expect(typingBots['r1'], {'b1'});
      expect(typing['r1'], true);
    });

    test('talk 轨恢复：进 talkingBots，不混进 workingBots', () {
      restore([
        {'roomId': 'r1', 'botId': 'b2', 'lane': 'talk'},
      ]);
      expect(talking['r1'], {'b2'});
      expect(working['r1'], isNull);
      expect(typingBots['r1'], {'b2'});
    });

    test('多房间多 bot：去重、缺字段跳过', () {
      restore([
        {'roomId': 'r1', 'botId': 'b1', 'lane': 'work'},
        {'roomId': 'r1', 'botId': 'b1', 'lane': 'work'},
        {'roomId': 'r1', 'botId': 'b2', 'lane': 'talk'},
        {'roomId': 'r2', 'botId': 'b3'},
        {'roomId': '', 'botId': 'b4'},
        {'roomId': 'r2'},
        'junk',
      ]);
      expect(working['r1'], {'b1'});
      expect(talking['r1'], {'b2'});
      expect(working['r2'], {'b3'}, reason: '缺 lane 时按 work 处理');
      expect(typingBots['r2'], {'b3'});
      expect(typing['r1'], true);
      expect(typing['r2'], true);
    });
  });
}
