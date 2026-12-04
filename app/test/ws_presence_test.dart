// 手机端可见性上报（presence）：
//   cd app && flutter test test/ws_presence_test.dart
//
// 守三件事：
//   ① 可见性口径（手机 / 桌面）——尤其「桌面失焦仍算可见」，别和 foreground 混用；
//   ② 上报去抖 + 内容不变不重发 + hello 强制补发（重连后服务端手里是空的）；
//   ③ 回到前台 / 切进正在跑的房间时要补拉一次（后台期间服务端不给流式帧）。
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/ws_presence.dart';

/// 只记录调用的假 Api：不碰网络。
class _FakeApi extends Api {
  _FakeApi() : super('http://127.0.0.1:1', 't');

  final List<String> gets = [];

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    gets.add(path);
    return {'messages': <dynamic>[]};
  }

  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body, String? channel]) async =>
      {'ok': true};
}

class _State extends AppState {
  _State() {
    rooms = [Room(id: 'r_1', name: '开发组', kind: 'group', botIds: const [])];
  }

  @override
  Future<void> refresh() async {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('① 可见性口径', () {
    test('手机：只有 resumed 算可见', () {
      expect(mobileVisibleFor(AppLifecycleState.resumed), isTrue);
      for (final s in [
        AppLifecycleState.inactive,
        AppLifecycleState.paused,
        AppLifecycleState.hidden,
        AppLifecycleState.detached,
      ]) {
        expect(mobileVisibleFor(s), isFalse, reason: '$s 在手机上不算可见');
      }
    });

    test('桌面：失焦（inactive）仍算可见 —— 不能和 foreground 混用', () {
      expect(desktopVisibleFor(lifecycle: AppLifecycleState.inactive, minimized: false, hiddenInTray: false),
          isTrue);
    });

    test('桌面：最小化 / 藏进托盘 / 系统藏窗口都算不可见', () {
      expect(desktopVisibleFor(lifecycle: AppLifecycleState.resumed, minimized: true, hiddenInTray: false),
          isFalse);
      expect(desktopVisibleFor(lifecycle: AppLifecycleState.resumed, minimized: false, hiddenInTray: true),
          isFalse);
      expect(desktopVisibleFor(lifecycle: AppLifecycleState.hidden, minimized: false, hiddenInTray: false),
          isFalse);
      expect(desktopVisibleFor(lifecycle: AppLifecycleState.detached, minimized: false, hiddenInTray: false),
          isFalse);
    });

    test('visibleForPlatform 按平台选口径', () {
      expect(visibleForPlatform(mobile: true, lifecycle: AppLifecycleState.inactive), isFalse);
      expect(visibleForPlatform(mobile: false, lifecycle: AppLifecycleState.inactive), isTrue);
      expect(visibleForPlatform(mobile: false, lifecycle: AppLifecycleState.resumed, minimized: true), isFalse);
    });
  });

  group('② PresenceReporter', () {
    test('去抖：连续切房间只发最后一帧', () async {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(send: sent.add);
      r.setRoom('r1');
      r.setRoom('r2');
      r.setRoom('r3');
      expect(sent, isEmpty, reason: '去抖窗口内不许发');
      await Future<void>.delayed(const Duration(milliseconds: 320));
      expect(sent.length, 1);
      expect(sent.single['roomId'], 'r3');
      expect(sent.single['visible'], isTrue);
      r.dispose();
    });

    test('内容不变不重发（省电：心跳式上报只是白烧电量）', () async {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(send: sent.add, debounce: Duration.zero);
      r.setRoom('r1');
      r.setRoom('r1');
      r.setVisible(true); // 已经是 true
      expect(sent.length, 1);
      r.setRoom('r2');
      expect(sent.length, 2);
      r.dispose();
    });

    test('后台时 roomId 一律报 null（切房间也不必让服务端记住）', () {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(send: sent.add, debounce: Duration.zero);
      r.setRoom('r1');
      r.setVisible(false);
      expect(sent.last, {'t': 'presence', 'visible': false, 'roomId': null});
      r.dispose();
    });

    test('hello（含重连）强制补发一次，即使内容没变', () async {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(send: sent.add, debounce: Duration.zero);
      r.setRoom('r1');
      expect(sent.length, 1);
      r.onHello();
      expect(sent.length, 2, reason: '重连后服务端手里的 presence 是空的');
      r.onHello();
      expect(sent.length, 3);
      r.dispose();
    });

    test('变可见 / 切进房间会回调 onActivate（AppState 据此补拉）', () async {
      final activated = <String?>[];
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(send: sent.add, onActivate: activated.add, debounce: Duration.zero);
      r.setRoom('r1');
      expect(activated, ['r1'], reason: '可见时切进房间要补拉');
      r.setVisible(false);
      expect(activated.length, 1, reason: '后台不补拉');
      r.setVisible(true);
      expect(activated, ['r1', 'r1'], reason: '回到前台要补拉一次');
      r.setVisible(false);
      r.setRoom('r2');
      expect(activated.length, 2, reason: '后台切房间不补拉（还看不见）');
      r.dispose();
    });
  });

  group('③ AppState 接线', () {
    test('refreshVisibleRoom：房间有在跑的消息才 force 拉取', () async {
      final state = _State();
      final api = _FakeApi();
      state.api = api;

      // 没有消息：不该白拉
      state.refreshVisibleRoom('r_1');
      await Future<void>.delayed(Duration.zero);
      expect(api.gets, isEmpty, reason: '房间里没有任何活动就不该拉');

      // 有在跑的消息 → force 拉（缓存里有也要再拉）
      state.messages['r_1'] = [Msg(id: 'm1', roomId: 'r_1', authorType: 'bot', authorName: 'b', text: '', status: 'streaming', createdAt: 0)];
      state.refreshVisibleRoom('r_1');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(api.gets.where((p) => p.contains('/api/rooms/r_1/messages')), isNotEmpty,
          reason: '后台期间服务端没给 delta，回来必须和服务端对齐一次');
    });

    test('refreshVisibleRoom：roomId 为 null 直接返回（不炸）', () {
      final state = _State();
      state.api = _FakeApi();
      state.refreshVisibleRoom(null);
      expect(state.api, isNotNull);
    });
  });
}
