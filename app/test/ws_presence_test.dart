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

    test('重连：带 initialVisible=false / initialRoomId 构造，hello 立即上报正确状态', () {
      final sent = <Map<String, dynamic>>[];
      final activated = <String?>[];
      final r = PresenceReporter(
        send: sent.add,
        onActivate: activated.add,
        debounce: Duration.zero,
        initialVisible: false,
        initialRoomId: 'r1',
      );
      expect(activated, isEmpty, reason: '构造不触发 onActivate（重连不是"刚变可见"）');
      r.onHello();
      expect(sent.length, 1, reason: 'hello 必须补发一次');
      expect(sent.single['visible'], isFalse, reason: '后台重连不许错报成前台（否则整场后台白烧流量）');
      expect(sent.single['roomId'], isNull, reason: '后台时 roomId 一律 null');
      // 回到前台后，之前记住的房间还在（不该丢成 null）
      r.setVisible(true);
      expect(sent.last['visible'], isTrue);
      expect(sent.last['roomId'], 'r1', reason: '重连后切回前台要接着上次的房间，不能丢成 null');
      r.dispose();
    });

    test('重连：前台 + 房间不变时 hello 也要补发（服务端那边是空的）', () {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(
        send: sent.add,
        onActivate: (_) {},
        debounce: Duration.zero,
        initialVisible: true,
        initialRoomId: 'r9',
      );
      r.onHello();
      expect(sent.single, {'t': 'presence', 'visible': true, 'roomId': 'r9'});
      r.dispose();
    });

    test('dispose 后不再发（断开连接时会 dispose）', () async {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(send: sent.add);
      r.setRoom('r1');
      r.dispose();
      r.setRoom('r2'); // 定时器已被清掉，不应该再冒出一次上报
      await Future<void>.delayed(const Duration(milliseconds: 320));
      expect(sent.length, 1, reason: 'dispose 必须把 250ms 定时器也清掉');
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

  group('④ 老服务端兼容（hello.capabilities.presence）', () {
    test('serverSupportsPresence：只认 capabilities.presence === true', () {
      expect(serverSupportsPresence(<String, dynamic>{'t': 'hello'}), isFalse);
      expect(serverSupportsPresence(<String, dynamic>{'t': 'hello', 'version': '2.1.3'}), isFalse);
      expect(serverSupportsPresence(<String, dynamic>{'capabilities': null}), isFalse);
      expect(serverSupportsPresence(<String, dynamic>{'capabilities': <String, dynamic>{}}), isFalse);
      expect(serverSupportsPresence(<String, dynamic>{'capabilities': <String, dynamic>{'presence': 'true'}}),
          isFalse, reason: '字符串不算真（服务端只会发布尔）');
      expect(serverSupportsPresence(<String, dynamic>{'capabilities': <String, dynamic>{'presence': false}}),
          isFalse);
      expect(serverSupportsPresence(<String, dynamic>{'capabilities': <String, dynamic>{'presence': true}}),
          isTrue);
    });

    test('(a) initialSupported=false：收到 hello 之前一帧都不发', () {
      final sent = <Map<String, dynamic>>[];
      final activated = <String?>[];
      final r = PresenceReporter(
        send: sent.add,
        onActivate: activated.add,
        debounce: Duration.zero,
        initialSupported: false,
      );
      r.setRoom('r1');
      r.setVisible(false);
      r.setVisible(true);
      expect(sent, isEmpty, reason: '还不知道对端认不认 presence，绝不先偷发一帧');
      expect(activated, isEmpty, reason: '老服务端本来就全量推 delta，不需要补拉');
      r.dispose();
    });

    test('(b) 老服务端 hello（没有 capabilities）：之后一律不发 presence', () {
      final sent = <Map<String, dynamic>>[];
      final activated = <String?>[];
      final r = PresenceReporter(
        send: sent.add,
        onActivate: activated.add,
        debounce: Duration.zero,
        initialSupported: false,
        initialRoomId: 'r1',
      );
      r.onHello(<String, dynamic>{'t': 'hello', 'version': '2.1.3', 'server': <String, dynamic>{}});
      expect(sent, isEmpty, reason: 'hello 本身也不补发（对端没有这条命令）');
      r.setRoom('r2');
      r.setVisible(false);
      r.setVisible(true);
      r.onHello(<String, dynamic>{'t': 'hello', 'version': '2.1.2'});
      expect(sent, isEmpty, reason: '≤2.1.3 的服务端收到 presence 就是 unknown command 弹窗');
      expect(activated, isEmpty, reason: '不支持时不补拉（老服务端全量推）');
      r.dispose();
    });

    test('(c) 新服务端 hello（capabilities.presence=true）：立即补发并恢复正常上报', () {
      final sent = <Map<String, dynamic>>[];
      final activated = <String?>[];
      final r = PresenceReporter(
        send: sent.add,
        onActivate: activated.add,
        debounce: Duration.zero,
        initialSupported: false,
        initialRoomId: 'r1',
      );
      r.onHello(<String, dynamic>{'t': 'hello', 'capabilities': <String, dynamic>{'presence': true}});
      expect(sent.length, 1, reason: '重连后服务端手里的 presence 是空的，必须补发一次');
      expect(sent.single, {'t': 'presence', 'visible': true, 'roomId': 'r1'});

      r.setRoom('r2');
      expect(sent.length, 2, reason: '支持之后按原逻辑正常上报');
      expect(sent.last['roomId'], 'r2');
      expect(activated, ['r2'], reason: '支持时切进房间要补拉');

      r.setVisible(false);
      expect(sent.length, 3);
      expect(sent.last, {'t': 'presence', 'visible': false, 'roomId': null});
      r.dispose();
    });

    test('(d) 重连回老服务端：切回不支持并停止上报', () {
      final sent = <Map<String, dynamic>>[];
      final r = PresenceReporter(
        send: sent.add,
        debounce: Duration.zero,
        initialSupported: false,
        initialRoomId: 'r1',
      );
      r.onHello(<String, dynamic>{'t': 'hello', 'capabilities': <String, dynamic>{'presence': true}});
      expect(sent.length, 1);

      // 同一台手机换到一台老服务端上：能力要跟着 hello 走，不是一次性决定
      r.onHello(<String, dynamic>{'t': 'hello', 'version': '2.1.3'});
      expect(sent.length, 1, reason: '对面不支持，hello 不补发');
      r.setRoom('r2');
      r.setVisible(false);
      expect(sent.length, 1, reason: '切回老服务端后必须彻底停发');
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
