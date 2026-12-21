/// 常见模型服务商预设与发现模型排序逻辑（纯逻辑，无 Flutter 依赖）。
library;

/// 同一个服务商预设下的子协议通道（例如 OpenCode Go 同一把 Key 分多条通道）。
class ModelPresetVariant {
  const ModelPresetVariant({
    required this.id,
    required this.label,
    required this.baseUrl,
    required this.api,
    this.fallbackModels = const [],
    this.preferredModels = const [],
  });

  final String id;
  final String label;
  final String baseUrl;
  final String api;
  final List<String> fallbackModels;
  final List<String> preferredModels;
}

/// 一张服务商预设卡片。
class ModelPreset {
  const ModelPreset({
    required this.id,
    required this.name,
    required this.subtitle,
    required this.baseUrl,
    required this.api,
    this.requiresKey = true,
    this.editableBaseUrl = false,
    this.keyHint = 'sk-…',
    this.fallbackModels = const [],
    this.preferredModels = const [],
    this.variants = const [],
  });

  final String id;
  final String name;
  final String subtitle;
  final String baseUrl;
  final String api;
  final bool requiresKey;
  final bool editableBaseUrl;
  final String keyHint;
  final List<String> fallbackModels;
  final List<String> preferredModels;
  final List<ModelPresetVariant> variants;

  ModelPresetVariant? get defaultVariant =>
      variants.isEmpty ? null : variants.first;
}

const _openCodeOpenAiFallback = <String>[
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'glm-5.3',
  'glm-5.3-flash',
  'kimi-k3.1-pro',
  'kimi-k2.7-code',
  'minimax-m3.1-flash',
  'mimo-v2.6-pro',
];

const _openCodeOpenAiPreferred = <String>[
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'glm-5.3',
  'kimi-k3.1-pro',
  'minimax-m3.1-flash',
];

/// 内置 8 张常用服务商预设。
const List<ModelPreset> kModelPresets = [
  ModelPreset(
    id: 'opendesign',
    name: 'OpenDesign',
    subtitle: 'OpenDesign 聚合接口',
    baseUrl: 'https://amr-link.open-design.ai/v1',
    api: 'openai-completions',
    preferredModels: ['deepseek', 'claude', 'gpt-4o', 'gpt-5', 'gemini'],
  ),
  ModelPreset(
    id: 'opencode-go',
    name: 'OpenCode Go',
    subtitle: 'OpenCode Go 订阅计划',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    api: 'openai-completions',
    keyHint: 'oc_sk_…',
    fallbackModels: _openCodeOpenAiFallback,
    preferredModels: _openCodeOpenAiPreferred,
    variants: [
      ModelPresetVariant(
        id: 'openai',
        label: 'OpenAI 主力模型',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        api: 'openai-completions',
        fallbackModels: _openCodeOpenAiFallback,
        preferredModels: _openCodeOpenAiPreferred,
      ),
      ModelPresetVariant(
        id: 'anthropic',
        label: 'Anthropic (Claude / Qwen)',
        baseUrl: 'https://opencode.ai/inference/go/anthropic',
        api: 'anthropic-messages',
        fallbackModels: [
          'claude-haiku-5-5',
          'qwen4-max',
          'qwen3.8-max',
          'qwen3.8-flash',
          'qwen3.7-plus',
          'minimax-m3',
        ],
        preferredModels: [
          'claude-haiku-5-5',
          'qwen4-max',
          'qwen3.8-max',
          'minimax-m3',
        ],
      ),
      ModelPresetVariant(
        id: 'responses',
        label: 'Responses (GPT / Grok)',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        api: 'openai-responses',
        fallbackModels: ['gpt-6-luna', 'gpt-5.6-luna', 'grok-4.7'],
        preferredModels: ['gpt-6-luna', 'gpt-5.6-luna', 'grok-4.7'],
      ),
    ],
  ),
  ModelPreset(
    id: 'deepseek',
    name: 'DeepSeek',
    subtitle: '官方接口',
    baseUrl: 'https://api.deepseek.com/v1',
    api: 'openai-completions',
    fallbackModels: ['deepseek-chat', 'deepseek-reasoner'],
    preferredModels: ['deepseek-chat', 'deepseek-reasoner'],
  ),
  ModelPreset(
    id: 'openai',
    name: 'OpenAI',
    subtitle: '官方接口',
    baseUrl: 'https://api.openai.com/v1',
    api: 'openai-completions',
    fallbackModels: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
    preferredModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-5', 'o3-mini'],
  ),
  ModelPreset(
    id: 'anthropic',
    name: 'Anthropic',
    subtitle: 'Claude 官方接口',
    baseUrl: 'https://api.anthropic.com',
    api: 'anthropic-messages',
    keyHint: 'sk-ant-…',
    fallbackModels: [
      'claude-sonnet-4-5',
      'claude-opus-4-1',
      'claude-3-5-haiku-latest',
    ],
    preferredModels: ['claude-sonnet', 'claude-opus', 'claude-haiku'],
  ),
  ModelPreset(
    id: 'openrouter',
    name: 'OpenRouter',
    subtitle: '多厂商聚合',
    baseUrl: 'https://openrouter.ai/api/v1',
    api: 'openai-completions',
    keyHint: 'sk-or-…',
    fallbackModels: [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4o',
      'deepseek/deepseek-chat',
    ],
    preferredModels: [
      'anthropic/claude-sonnet',
      'openai/gpt-4o',
      'deepseek/deepseek',
    ],
  ),
  ModelPreset(
    id: 'custom',
    name: '中转站 / 自定义',
    subtitle: '兼容 OpenAI 或 Anthropic',
    baseUrl: '',
    api: 'openai-completions',
    editableBaseUrl: true,
  ),
  ModelPreset(
    id: 'ollama',
    name: 'Ollama 本地',
    subtitle: '免 Key · 本机运行',
    baseUrl: 'http://127.0.0.1:11434/v1',
    api: 'openai-completions',
    requiresKey: false,
    editableBaseUrl: true,
    keyHint: '可留空',
    fallbackModels: ['qwen2.5:14b', 'llama3.2'],
  ),
];

final RegExp _nonChatRe = RegExp(
  r'(?:^|[/._-])(embedding|embed|whisper|tts|dall-e|moderation|rerank|babbage|davinci|omni-moderation|audio|image|sora|flux|stable-diffusion)(?:$|[/._-])',
  caseSensitive: false,
);

/// 判断模型 ID 是否像可用于对话/agent 的聊天模型（过滤嵌入/语音/图像等）。
bool isLikelyChatModel(String id) => !_nonChatRe.hasMatch(id.trim());

/// 把探测到的模型列表去重并排序：偏好精确匹配 > 偏好子串匹配 > 其他聊天模型 > 非聊天模型。
List<String> rankDiscoveredModels(
  List<String> discovered, {
  List<String> preferred = const [],
}) {
  final unique = <String>[];
  final seen = <String>{};
  for (final raw in discovered) {
    final id = raw.trim();
    if (id.isEmpty || !seen.add(id)) continue;
    unique.add(id);
  }
  final prefs = preferred
      .map((p) => p.trim().toLowerCase())
      .where((p) => p.isNotEmpty)
      .toList(growable: false);

  final picked = <String>[];
  final used = <String>{};
  void take(String id) {
    if (used.add(id)) picked.add(id);
  }

  for (final pref in prefs) {
    for (final id in unique) {
      if (id.toLowerCase() == pref) take(id);
    }
  }
  for (final pref in prefs) {
    for (final id in unique) {
      if (isLikelyChatModel(id) && id.toLowerCase().contains(pref)) take(id);
    }
  }
  for (final id in unique) {
    if (isLikelyChatModel(id)) take(id);
  }
  for (final id in unique) {
    take(id);
  }
  return picked;
}

/// 挑选默认预选模型：优先探测列表里的首个聊天模型，空列表时回退到预设常用模型。
String? pickInitialModel(
  List<String> discovered, {
  List<String> preferred = const [],
  List<String> fallback = const [],
}) {
  final ranked = rankDiscoveredModels(discovered, preferred: preferred);
  if (ranked.isNotEmpty) {
    return ranked.firstWhere(isLikelyChatModel, orElse: () => ranked.first);
  }
  for (final item in fallback) {
    final trimmed = item.trim();
    if (trimmed.isNotEmpty) return trimmed;
  }
  return null;
}
