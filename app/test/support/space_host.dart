/// 空间用例共用的假主机：一台电脑上有个人、运营、开发三个空间，回包由用例随时改。
library;

import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/app_strings.dart';
import 'package:pi_bot/models.dart';
import 'package:shared_preferences/shared_preferences.dart';

const host = 'http://pc.invalid', other = 'http://other.invalid';
const ops = 's0123456789', dev = 'sabcdef0123';

Map<String, dynamic> snapshot(String name) => {
  'server': {'hostname': 'pc'},
  'user': {'name': '小林'},
  'bots': [{'id': 'chief', 'name': name}],
  'rooms': [
    {'id': 'dm_chief', 'kind': 'dm', 'name': name, 'botIds': ['chief']},
    {'id': 'team', 'kind': 'group', 'name': name, 'botIds': ['chief']},
  ],
  'pendingConfirmationIds': [],
  'modelGroups': [{'id': 'g', 'name': 'g', 'enabled': true, 'models': []}],
};

Map<String, dynamic> row(String id, String name, {String state = 'running', int unread = 0, int pending = 0, Map<String, dynamic> more = const {}}) =>
    {'id': id, 'name': name, 'state': state, 'unread': unread, 'pending': pending, ...more};

class SpaceHost {
  final requests = <http.Request>[];

  /// 路径 → 怎么答。别的主机在路径前面带上主机名，没写的一律 404。
  late final Map<String, FutureOr<Object?> Function()> on = {
    '/api/state': () => snapshot('个人'),
    '/s/$ops/api/state': () => snapshot('运营'),
    '/s/$dev/api/state': () => snapshot('开发'),
    'other.invalid/api/state': () => snapshot('另一台'),
    '/api/spaces': () => {'spaces': spaces, 'canManage': canManage, 'problem': problem},
    '/api/local-nonce': () => {'nonce': 'n'},
    '/s/$ops/api/local-nonce': () => {'nonce': 'n'},
    '/api/onboarding': () => {'firstRun': false},
  };
  List<Map<String, dynamic>> spaces = [row('personal', '个人'), row(ops, '运营'), row(dev, '开发')];
  bool canManage = true;
  Map<String, dynamic>? problem;

  static String _at(http.Request request) =>
      '${request.url.host == 'pc.invalid' ? '' : request.url.host}${request.url.path}';
  List<String> get sent => [for (final request in requests) _at(request)];
  List<String> get lines => [for (final request in requests) '${request.method} ${_at(request)}'];

  /// [path] 答一个错误。[code] 为空时和老服务端一样，只有状态码。
  void refuse(String path, int status, [String? code, String text = '原文']) => on[path] = () => http.Response.bytes(
    utf8.encode(jsonEncode({'error': text, if (code != null) 'code': code})), status,
  );

  Future<T> online<T>(Future<T> Function() body) => http.runWithClient(body, () => MockClient((request) async {
    requests.add(request);
    final answer = on[_at(request)];
    if (answer == null) return http.Response('{}', 404);
    final result = await answer();
    return result is http.Response ? result : http.Response.bytes(utf8.encode(jsonEncode(result)), 200);
  }));
}

/// 长连接只记下要连哪儿。连不上时那段「先问状态」照真的走。
class SpaceApp extends AppState {
  final dials = <String>[];
  int cuts = 0;
  bool gone = false;

  /// 真的去拨，走用例给的 HttpClient。
  bool dialing = false;

  /// 已经打开、停在 [space] 的应用。
  static Future<SpaceApp> open(SpaceHost server, {String? space, SpaceApp? app}) async {
    SharedPreferences.setMockInitialValues({'server_url': host, 'server_token': 'token', if (space != null) 'current_space': space});
    final state = (app ?? SpaceApp())..notificationStrings = () => const AppStrings(AppLanguage.zh);
    await state.bootstrap();
    return state;
  }

  @override
  void dispose() {
    if (gone) return;
    gone = true;
    super.dispose();
  }

  @override
  void disconnect({bool keepConfig = false}) {
    cuts++;
    super.disconnect(keepConfig: keepConfig);
  }

  @override
  void connect() {
    if (spaceTrouble != null || dialing) return super.connect();
    dials.add(api!.baseUrl);
    link = LinkState.online;
  }

  /// 长连接通了。
  void hello({bool spaces = true}) => applyServerEvent({
    't': 'hello', 'rooms': [for (final room in rooms) {'id': room.id, 'kind': room.kind, 'name': room.name, 'botIds': room.botIds}],
    'bots': [for (final bot in bots) {'id': bot.id, 'name': bot.name}], 'summaries': [], 'capabilities': {'spaces': spaces},
  });
}
