import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/model_group_capacity.dart';
import 'package:pi_bot/models.dart';

void main() {
  const blank = ModelCardDraft(rowId: 0);
  const configured = ModelCardDraft(rowId: 1, id: 'existing', name: 'Mine');

  test('自动填入重复执行不增空行，去重并保留原顺序和已设置的参数', () {
    var nextId = 10;
    final existing = modelCardDrafts([
      ModelSpec(
        id: 'old',
        contextWindow: 64000,
        maxTokens: 8192,
        reasoning: true,
      ),
    ]).single;
    final source = [blank, configured, existing];
    final discovered = [' new ', 'old', 'new', ' ', 'bad\r\nid', 'other'];
    final rows = mergeDiscoveredModels(
      source,
      discovered,
      nextRowId: () => nextId++,
    );
    expect(rows.map((r) => r.id), ['existing', 'old', 'new', 'other']);
    expect(rows[0], same(configured));
    expect(rows[1], same(existing));
    expect(
      mergeDiscoveredModels(rows, discovered, nextRowId: () => nextId++),
      rows,
    );
    expect(nextId, 12);
    expect(source.length, 3);
    final payload = buildModelCardModels(rows);
    expect(payload.error, isNull);
    expect(payload.models[1]['contextWindow'], 64000);
    expect(payload.models[1]['reasoning'], true);
    expect(payload.models.length, 4);
  });

  test('空探测结果保留输入入口，有未完成的配置不能静默删除', () {
    expect(mergeDiscoveredModels([blank], [' '], nextRowId: () => 9), [blank]);
    final partial = blank.copyWith(name: 'draft');
    final duplicate = configured.copyWith(id: 'existing ');
    final rows = mergeDiscoveredModels(
      [blank, partial, configured, duplicate],
      ['existing', 'new'],
      nextRowId: () => 9,
    );
    expect(rows.take(3), [partial, configured, duplicate]);
    expect(rows.last.id, 'new');
    expect(buildModelCardModels(rows).error, isNotNull);
  });

  test('有效模型和纯占位行一起保存时不多出一个必填模型', () {
    final result = buildModelCardModels([
      blank,
      configured,
      blank.copyWith(id: '  '),
    ]);
    expect(result.error, isNull);
    expect(result.models, [
      {'id': 'existing', 'name': 'Mine'},
    ]);
    expect(buildModelCardModels([blank]).error, isNotNull);
  });

  test('未完成的自定义配置以及用户清掉 ID 的旧模型仍提示补全', () {
    for (final draft in [
      blank.copyWith(name: 'Alias'),
      blank.copyWith(capacity: const ModelCapacityInput(maxTokens: '4K')),
      blank.copyWith(thinking: const ModelThinkingInput(reasoning: false)),
      modelCardDrafts([ModelSpec(id: 'old')]).single.copyWith(id: ''),
    ]) {
      expect(buildModelCardModels([configured, draft]).error, contains('ID'));
    }
  });
}
