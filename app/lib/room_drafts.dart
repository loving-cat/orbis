/// 没发出去的草稿：按会话存取并落盘，带凭据的只放内存。
///
/// 每个会话各记一份。切换 bot/会话时输入框会被重建，草稿必须放在
/// 会话之外，切回来才能恢复；发送成功或清空时移除。
///
/// ★ 普通草稿必须落盘：只放内存的话，切换会话能保住，但**重启应用就全丢**。
///   用户写了一长段话，关一次 App 就没了 —— 这是最容易被骂的那类丢数据。
library;

import 'dart:async';
import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import 'models.dart' show Attachment;
import 'pinned_http.dart' show sha256Of;
import 'platform.dart' show isTestBinding;
import 'request_outbox.dart' show keepCredentialInMemory;

/// 草稿归谁：远程主机用地址加凭据的摘要，不把凭据写进键里。
String draftAddress(String? url, String? credential, String roomId) {
  if (url == null || url.isEmpty || credential == null || credential.isEmpty)
    return roomId;
  final key = sha256Of(utf8.encode('$url\u0000$credential'));
  return 'remote:$key:$roomId';
}

/// 一条草稿放在哪：[key] 用来落盘，[identity] 是眼下连着的服务，只管内存里的那份。
typedef DraftSlot = ({String key, String identity, String roomId});

class RoomDrafts {
  static const storageKey = 'room_drafts';

  final Map<String, String> _saved = {};
  final _private = <(String, String), String>{};
  final _files = <(String, String), List<Attachment>>{};
  Timer? _timer;
  bool _disposed = false;

  /// 是否已经从磁盘载入过草稿（避免用空表覆盖已存内容）。
  bool _loaded = false;
  bool get loaded => _loaded;

  /// 落盘用的整份内容。
  String get encoded => jsonEncode(_saved);

  /// 启动时载入草稿，返回有没有读到。重复调用无副作用。
  ///
  /// 旧版本的键只有会话编号，[claim] 说它该归哪台主机。
  Future<bool> load(String Function(SharedPreferences prefs, String roomId) claim) async {
    if (_loaded) return false;
    _loaded = true;
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(storageKey);
      if (raw == null || raw.isEmpty) return false;
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return false;
      for (final entry in decoded.entries) {
        final stored = entry.key?.toString() ?? '';
        final key = stored.startsWith('remote:') || stored.startsWith('space:') ? stored : claim(prefs, stored);
        final value = entry.value?.toString() ?? '';
        if (key.isNotEmpty && value.isNotEmpty) _saved[key] = value;
      }
      return true;
    } catch (_) {
      // 读不出来就当没有；草稿不值得阻塞启动
      return false;
    }
  }

  Future<void> save() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      if (_saved.isEmpty) {
        await prefs.remove(storageKey);
      } else {
        await prefs.setString(storageKey, encoded);
      }
    } catch (_) {
      // 写盘失败不影响当前会话继续输入
    }
  }

  /// 读取某会话的草稿；没有返回空串。
  String read(DraftSlot slot) =>
      _private[(slot.identity, slot.roomId)] ?? _saved[slot.key] ?? '';

  /// 保存某会话草稿；空内容即删除，避免留一堆空串。
  void write(DraftSlot slot, String text, {Object? masking}) {
    if (read(slot) == text) return;
    final key = (slot.identity, slot.roomId);
    _saved.remove(slot.key);
    _private.remove(key);
    if (keepCredentialInMemory(text, masking)) {
      _private[key] = text;
    } else if (text.isNotEmpty) {
      _saved[slot.key] = text;
    }
    // 防抖：输入每个字符都写盘既费电又没必要。
    //
    // ★ 但**不能留下悬挂的 Timer**：组件销毁后它还挂着，测试里会直接报
    //   「A Timer is still pending」，真机上则是销毁后仍可能触发写盘。
    //   在测试环境（binding 存在）直接同步写，不留定时器。
    void flush() {
      _timer = null;
      if (_disposed) return;
      unawaited(save());
    }

    _timer?.cancel();
    if (isTestBinding()) return flush();
    _timer = Timer(const Duration(milliseconds: 600), flush);
  }

  /// 选好还没发的附件，界面直接增删这一份。文件已经传到那台服务上，名单只在这次运行里记着。
  List<Attachment> files(DraftSlot slot) => _files[(slot.identity, slot.roomId)] ??= [];

  /// 换了服务：只放内存的草稿不留。
  void forgetPrivate() => _private.clear();

  /// 草稿落盘定时器必须一起取消，否则组件销毁后还挂着一个 Timer
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _timer = null;
  }
}
