import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _OfflineApi extends Api {
  _OfflineApi() : super('https://example.invalid', null);
  final requests = <Map<String, dynamic>>[];

  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body, String? channel]) async {
    requests.add(body!);
    throw StateError('offline');
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final secret = ['sample', 'only', '123'].join('-');
  const page = 'https://example.invalid/login';
  final command = '请登录 $page，账号是 guest，密码是 $secret';
  late SharedPreferences prefs;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
  });

  Future<AppState> start({bool? masking, Api? api}) async {
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    if (masking != null) state.desktopSettings = {'privacyMasking': masking};
    await state.loadDrafts();
    await state.outbox.load();
    return state;
  }

  void checkDisk() {
    for (final key in ['room_drafts', 'request_outbox']) {
      expect((prefs.getString(key) ?? '').contains(secret), isFalse, reason: key);
    }
  }

  test('开启保护或尚在加载时，口令草稿与待发请求只留内存', () async {
    for (final masking in [true, null]) {
      final state = await start(masking: masking);
      final commands = [
        command,
        '登录 $page 用户名 guest 密码="   $secret "',
        '登入 $page\n帳號 guest\n密碼：「$secret」',
        'Sign in $page with user guest and password reset-$secret',
        '用密码"$secret"帮我登入 $page',
        'ssh://guest:$secret@example.invalid',
        '用密码$secret帮我登录 $page',
        '请用账号 guest 和口令 $secret 登录 $page',
        '登录 $page\n用户名=guest\n密码="$secret"',
        'Please SIGN IN to $page with username: guest and Password: "$secret"',
        'Log into $page with username guest and pwd $secret',
        '用戶名 guest，密碼為 $secret，登入 $page',
        'Anmelden $page, Passwort: $secret',
        'Conéctate a $page con contraseña: $secret',
        '{"password":"$secret"}',
        'https://guest:$secret@example.invalid/login',
      ];
      for (var i = 0; i < commands.length; i++) {
        final text = commands[i];
        final id = 'req-$masking-$i';
        state.setDraft('dm', text);
        await state.sendMessageTracked('dm', text, requestId: id);
        await Future<void>.delayed(Duration.zero);
        expect(state.draftFor('dm'), text);
        expect(state.outbox.entry(id)?.text, text);
        checkDisk();
      }
      final restored = await start(masking: masking);
      expect(restored.draftFor('dm'), isEmpty);
      expect(restored.outbox.entries, isEmpty);
    }
  });

  test('非口令凭据、环境变量和带引号的登录值只进内存，仍可在当前进程重试', () async {
    final token = ['Ax', '0Y'].join() * 9;
    final pem = ['-' * 5, 'BEGIN', ' PRIVATE KEY', '-' * 5].join();
    final samples = [
      for (final provider in ['sk-', 'ghp_', 'AIza', 'github_pat_', 'sk_live_', 'hf_', 'npm_', 'glpat-', 'xoxb-'])
        provider + token,
      ['AKIA', 'A3' * 8].join(),
      'Bearer $token',
      ['eyJ$token', token, token].join('.'),
      '$pem\n$token',
      for (final label in [
        'api_key', 'apiKey', 'token', 'access_token', 'Authorization', 'secret', 'clientSecret',
        'private_key', 'DB_PASSWORD', 'newPassword', 'loginPassword', 'MY_APP_KEY_TOKEN', 'X-Api-Key',
        '密钥', '访问令牌', '私钥',
      ]) '$label=$secret',
      '密码：\u0060   $secret\u0060',
      '密码=‘   $secret’',
      '输入密码\u0060$secret\u0060',
      '请用密码‘$secret’登录',
    ];
    for (final masking in [true, null]) {
      final state = await start(masking: masking);
      for (var i = 0; i < samples.length; i++) {
        final text = samples[i];
        final id = 'case-$i';
        state.setDraft(id, text);
        await state.sendMessageTracked(id, text, requestId: id);
        expect(state.draftFor(id), text);
        expect(state.outbox.entry(id)?.text, text);
        expect(state.outbox.snapshot.containsKey(id), isFalse, reason: 'case $i');
      }
      await state.outbox.persist();
      final restored = await start(masking: masking);
      expect(restored.outbox.entries, isEmpty);
      for (var i = 0; i < samples.length; i++) {
        expect(restored.draftFor('case-$i'), isEmpty, reason: 'draft $i');
      }
    }
  });

  test('正常草稿、普通登录讨论和明确关闭时的文本仍可恢复', () async {
    final state = await start(masking: true);
    final ordinary = [
      '帮我登录 $page',
      '请写一份改密码指南',
      'Show the login page and password reset instructions.',
      '如何用密码登录',
      '登录帮助，我忘了密码',
      'Login with the password manager.',
      '登录页的 Password field 无法聚焦',
      '用户说过密码这个词',
      '密码=[PASSWORD_1234abcd_1]',
      'reset_password_docs = true',
      'token budget 5000, max_token=3000',
      'token: 1000000',
      'api_key=[API_KEY_1234abcd_1]',
      'token=[TOKEN_1234abcd_1]',
      'a passwordHint = hint',
      'password: [PASSWORD_1234abcd_1]',
    ];
    for (var i = 0; i < ordinary.length; i++) {
      state.setDraft('room$i', ordinary[i]);
      await state.sendMessageTracked('room$i', ordinary[i], requestId: 'plain$i');
    }
    state.desktopSettings = {'privacyMasking': false};
    state.setDraft('off', command);
    await state.sendMessageTracked('off', command, requestId: 'off');
    final restored = await start(masking: true);
    for (var i = 0; i < ordinary.length; i++) {
      expect(restored.draftFor('room$i'), ordinary[i]);
      expect(restored.outbox.entry('plain$i')?.text, ordinary[i]);
    }
    expect(restored.draftFor('off'), command);
    expect(restored.outbox.entry('off')?.text, command);
    restored.setDraft('dm', '新的草稿');
    await restored.sendMessageTracked('dm', '消息');
    final again = await start(masking: true);
    expect(again.draftFor('off'), command);
    expect(again.outbox.entry('off')?.text, command);
  });

  test('敏感草稿替换旧稿、分服务隔离、清空后恢复普通保存', () async {
    final state = await start(masking: true);
    state.serverUrl = 'https://one.example.invalid';
    state.setDraft('dm', '旧稿');
    await Future<void>.delayed(Duration.zero);
    state.setDraft('dm', command);
    state.serverUrl = 'https://two.example.invalid';
    expect(state.draftFor('dm'), isEmpty);
    state.serverUrl = 'https://one.example.invalid';
    expect(state.draftFor('dm'), command);
    state.desktopSettings = {'privacyMasking': false};
    state.setDraft('other', '普通文本');
    await Future<void>.delayed(Duration.zero);
    checkDisk();
    final second = await start();
    expect(second.draftFor('dm'), isEmpty);
    expect(second.draftFor('other'), '普通文本');
    state.setDraft('dm', '');
    expect(state.draftFor('dm'), isEmpty);
    state.setDraft('dm', '普通内容');
    await Future<void>.delayed(Duration.zero);
    expect((await start()).draftFor('dm'), '普通内容');
  });

  test('离线重试复用请求与附件，开关变化、并发快照和终态回执不泄漏', () async {
    final api = _OfflineApi();
    final state = await start(api: api, masking: true);
    await expectLater(
      state.sendMessageTracked(
        'dm',
        command,
        requestId: 'secret',
        mode: 'followUp',
        attachments: [Attachment(id: 'attachment', name: 'local')],
      ),
      throwsStateError,
    );
    checkDisk();
    state.desktopSettings = {'privacyMasking': false};
    await expectLater(state.retrySend('secret'), throwsStateError);
    expect(api.requests, hasLength(2));
    expect(api.requests.last, api.requests.first);
    expect(api.requests.last['requestId'], 'secret');
    state.serverUrl = 'https://different.example.invalid';
    await expectLater(state.retrySend('secret'), throwsStateError);
    expect(api.requests, hasLength(2));
    state.serverUrl = null;
    await Future.wait([
      state.outbox.remember(
        requestId: 'plain',
        roomId: 'other',
        text: 'hello',
        mode: 'steer',
        attachmentIds: const [],
        serverIdentity: 'fixture',
      ),
      state.outbox.persist(),
      state.outbox.clear('unrelated'),
    ]);
    checkDisk();
    expect(jsonDecode(prefs.getString('request_outbox')!).keys, ['plain']);
    expect(state.outbox.entry('secret')?.text, command);
    state.applyServerEvent({'t': 'request.result', 'requestId': 'secret', 'accepted': true});
    await Future<void>.delayed(Duration.zero);
    expect(state.outbox.entry('secret'), isNull);
    expect((await start()).outbox.entry('plain')?.text, 'hello');
  });
}
