// 连着真的主机切换空间：主服务和空间进程、HTTP、长连接都是真的（SPEC-2.2-SPACES 第 8 节，S13、S14）。
@Timeout(Duration(minutes: 3))
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/app_strings.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/pair_request.dart';
import 'package:pi_bot/spaces_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/live_host.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  LiveHost? host;
  late LateReplies net;
  setUpAll(() async {
    HttpOverrides.global = null;
    host = await LiveHost.start();
  });
  tearDownAll(() async => host?.stop());

  /// 电脑上的 App：和真的一样从数据目录读本机令牌。
  Future<AppState> onComputer(LiveHost host) async {
    final state = AppState()
      ..notificationStrings = (() => const AppStrings(AppLanguage.zh))
      ..localTokenDirsOverride = [host.dataDir]
      ..serverDataDir = host.dataDir;
    addTearDown(state.dispose);
    await state.loadDrafts();
    await state.connectLocal(url: host.url);
    await until(() => state.link == LinkState.online && state.spaces.items.length == 3, '电脑连上，读到三个空间');
    return state;
  }

  Future<void> enter(AppState state, String space) async {
    await state.switchSpace(space);
    expect(state.currentSpaceId, space);
    await until(() => state.link == LinkState.online, '切过去以后长连接接上');
  }

  List<String> texts(AppState state) => [for (final message in state.messages['dm_chief'] ?? const <Msg>[]) message.text];

  void live(String name, Future<void> Function(LiveHost host) body) => test(name, () async {
    final running = host;
    if (running == null) return markTestSkipped('没有 Node 或服务端依赖没装（cd server && npm install），跳过');
    SharedPreferences.setMockInitialValues({});
    net = LateReplies();
    await net.run(() => body(running));
  });

  live('切走以后原空间接着答完；草稿、传到一半的附件和迟到的回包都留在原处', (host) async {
    final state = await onComputer(host);
    net
      ..hold('/api/uploads')
      ..hold('/api/rooms/dm_chief/messages');
    final reading = state.loadMessages('dm_chief');
    final upload = state.uploadFile(utf8.encode('个人的附件'), '个人.txt');
    await until(() => net.waiting == 2, '主机都处理完了，回包还在路上');
    await state.sendMessage('dm_chief', '慢慢答');
    await until(() => state.typing['dm_chief'] == true, '个人空间开始回');
    state.setDraft('dm_chief', '个人没写完的');

    await enter(state, host.ops);
    await state.loadMessages('dm_chief');
    expect(state.draftFor('dm_chief'), isEmpty);
    expect(state.typing['dm_chief'], isNot(true));
    state.setDraft('dm_chief', '运营没写完的');
    net.letGo();
    expect(await upload, isNull, reason: '传完的附件不挂到新空间');
    await reading;
    await host.ask('release');
    await until(() => state.spaces.find(personalSpaceId)!.unread > 0, '个人空间答完了，在这里看得到有未读');
    expect(texts(state).join(), isNot(anyOf(contains('早上说的'), contains('慢慢答'))));

    await enter(state, personalSpaceId);
    await state.loadMessages('dm_chief');
    expect(texts(state), containsAllInOrder(['早上说的', '慢慢答', '慢慢答完了']));
    expect(state.draftFor('dm_chief'), '个人没写完的');
    await enter(state, host.ops);
    expect(state.draftFor('dm_chief'), '运营没写完的');
  });

  live('电脑看着运营时手机请求连接：在这里就能允许；手机连上后先进个人空间，切到运营批准动作，只发一次', (host) async {
    final computer = await onComputer(host);
    await enter(computer, host.ops);
    final ticket = await requestPairing(host.url, device: '小林的手机');
    await until(() => computer.pairRequests.isNotEmpty, '连接请求送到正在看的空间');
    expect(computer.pairRequests.single.device, '小林的手机');
    await computer.answerPairRequest(ticket.id, approve: true);
    final allowed = await awaitApproval(ticket: ticket);
    expect(allowed.ok, isTrue);

    final phone = AppState()..notificationStrings = () => const AppStrings(AppLanguage.zh);
    addTearDown(phone.dispose);
    await phone.useToken(host.url, allowed.token!);
    await until(() => phone.link == LinkState.online && phone.spaces.items.length == 3, '手机连上');
    expect((phone.currentSpaceId, phone.spaces.canManage), (personalSpaceId, false));

    await enter(computer, host.dev);
    await host.ask('share', {'id': 'spring'});
    for (final app in [computer, phone]) {
      await until(() => app.activeMobileAlert.value != null, '别的空间有动作等批准，提醒一声');
      expect(app.activeMobileAlert.value!.title, '运营空间有 1 条待批准');
      expect(app.spaces.pendingElsewhere, 1);
    }
    await phone.openNotification(phone.activeMobileAlert.value!.roomId);
    expect(phone.currentSpaceId, host.ops);
    await until(() => phone.extensions.waiting.isNotEmpty, '切过去看到等批准的动作');
    expect(await host.ask('posts'), isEmpty, reason: '没批准就不发');
    final action = phone.extensions.waiting.single;
    await phone.extensions.decide(action.extensionId, action.id, 'approve', channel: 'device');
    await until(() => phone.extensions.latest(action.id)?.status == 'done', '动作做完');
    expect(await host.ask('posts'), ['春季海报']);
    await until(() => computer.spaces.pendingElsewhere == 0, '电脑上的红点跟着灭');
    expect(computer.currentSpaceId, host.dev, reason: '手机切换不影响电脑停在哪儿');
  });

  live('在 App 里新建、改名、停用、启用：停的是正看着的空间就说清原因，不落回个人；启用后自己连上', (host) async {
    final state = await onComputer(host);
    final spaces = state.spaces;
    expect(spaces.canManage, isTrue);
    final input = SpaceInput(name: '客服', defaultModel: host.model);
    final made = (await spaces.create('live-test-op-1', input))!;
    expect((await spaces.create('live-test-op-1', input))!.id, made.id, reason: '同一次操作只建一个');
    expect(spaces.items.length, 4);
    await until(() => spaces.find(made.id)!.state == SpaceState.running, '新空间起好');
    await spaces.rename(made.id, '售后');
    expect(spaces.find(made.id)!.name, '售后');

    await enter(state, made.id);
    expect(state.rooms.map((room) => room.id), contains('dm_chief'));
    await spaces.stop(made.id);
    await until(() => state.spaceTrouble == SpaceTrouble.stopped, '说得清是停用了');
    expect((state.currentSpaceId, state.spaceBlocked), (made.id, true));
    await spaces.start(made.id);
    await state.recheckSpace();
    await until(() => state.spaceTrouble == null && state.link == LinkState.online, '启用后自己连上');
    await enter(state, personalSpaceId);
    await spaces.stop(made.id);
    await until(() => spaces.find(made.id)!.state == SpaceState.stopped, '停好');
    await expectLater(state.switchSpace(made.id), throwsA(anything));
    expect((state.currentSpaceId, state.link), (personalSpaceId, LinkState.online), reason: '切不过去就留在原处');
  });
}
