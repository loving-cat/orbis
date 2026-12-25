// Bot 能选哪几档思考：跟着它用的模型走。
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/bot_thinking_levels.dart';
import 'package:pi_bot/model_group_capacity.dart';
import 'package:pi_bot/models.dart';

ModelGroup _group(String id, List<Map<String, dynamic>> models) =>
    ModelGroup.fromJson({'id': id, 'name': id, 'enabled': true, 'models': models});

void main() {
  final groups = [
    _group('a', [
      {'id': 'plain', 'reasoning': false},
      {'id': 'deep', 'reasoning': true},
      {'id': 'vendor/some', 'reasoning': true, 'thinkingLevels': ['max', 'low', '别的']},
      {'id': 'same', 'reasoning': false},
    ]),
    _group('b', [{'id': 'same', 'reasoning': false}]),
  ];

  test('模型关了思考就一档都没有，没声明档位给全部，声明了按界面的顺序给', () {
    expect(thinkingLevelsFor(groups, 'a/plain'), isEmpty);
    expect(thinkingLevelsFor(groups, 'a/deep'), kThinkingLevels);
    expect(thinkingLevelsFor(groups, ' a/vendor/some '), ['low', 'max']);
  });

  test('只写后半截时，唯一匹配才认', () {
    expect(thinkingLevelsFor(groups, 'plain'), isEmpty);
    expect(thinkingLevelsFor(groups, 'same'), kThinkingLevels);
  });

  test('没选、已经没有的模型都给全部，不瞎猜', () {
    for (final slug in [null, '', '  ', 'a/gone', 'gone/plain', 'gone']) {
      expect(thinkingLevelsFor(groups, slug), kThinkingLevels);
    }
  });
}
