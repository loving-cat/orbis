import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/model_presets.dart';

void main() {
  test('预设清单包含 OpenDesign 与 OpenCode Go 三协议变体', () {
    final openDesign = kModelPresets.firstWhere((p) => p.id == 'opendesign');
    expect(openDesign.baseUrl, 'https://amr-link.open-design.ai/v1');
    expect(openDesign.api, 'openai-completions');

    final openCode = kModelPresets.firstWhere((p) => p.id == 'opencode-go');
    expect(openCode.baseUrl, 'https://opencode.ai/inference/go/openai/v1');
    expect(openCode.api, 'openai-completions');
    expect(openCode.variants.length, 3);
    expect(
      openCode.variants.map((v) => v.api).toList(),
      ['openai-completions', 'anthropic-messages', 'openai-responses'],
    );
    expect(
      openCode.variants.firstWhere((v) => v.id == 'anthropic').baseUrl,
      'https://opencode.ai/inference/go/anthropic',
    );
  });

  test('rankDiscoveredModels：去重、偏好前置、非聊天模型垫底', () {
    final ranked = rankDiscoveredModels(
      [
        'text-embedding-3-small',
        'whisper-1',
        'random-chat',
        'deepseek-v4.1-flash',
        'deepseek-v4.1-flash',
        'deepseek-chat',
      ],
      preferred: ['deepseek-chat', 'deepseek-v4'],
    );
    expect(ranked, [
      'deepseek-chat',
      'deepseek-v4.1-flash',
      'random-chat',
      'text-embedding-3-small',
      'whisper-1',
    ]);
  });

  test('pickInitialModel：跳过非聊天模型，空列表回退常用模型', () {
    expect(
      pickInitialModel(
        ['text-embedding-3-small', 'claude-haiku-5-5'],
        preferred: ['claude-sonnet'],
      ),
      'claude-haiku-5-5',
    );
    expect(
      pickInitialModel(const [], fallback: ['deepseek-v4.1-flash', 'glm-5.3']),
      'deepseek-v4.1-flash',
    );
    expect(pickInitialModel(const []), isNull);
  });
}
