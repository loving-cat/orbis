// 扩展中心的桌面、窄屏和管理边界。
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/extensions_controller.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/extensions_section.dart';
import 'package:pi_bot/widgets/settings_style.dart';

const _manifest = <String, dynamic>{
  'id': 'asset-library',
  'name': '素材库',
  'version': '1.0.0',
  'description': '整理项目素材，确认后分享。',
  'permissions': ['tasks'],
  'settings': {
    'folder': {'type': 'folder', 'title': '素材目录', 'required': true, 'write': true},
    'token': {'type': 'string', 'title': '令牌', 'secret': true},
    'url': {'type': 'string', 'title': '平台地址'},
    'size': {'type': 'number', 'title': '预览尺寸'},
    'audit': {'type': 'boolean', 'title': '审阅'},
    'quality': {
      'type': 'select',
      'title': '质量',
      'options': [
        {'value': 'low', 'label': '普通'},
        {'value': 'high', 'label': '高清'},
      ],
    },
  },
  'tools': {
    'search': {'title': '查找素材', 'effect': 'read'},
  },
  'actions': {
    'share': {'title': '分享素材'},
  },
};

class _Picker extends FilePicker {
  @override
  Future<String?> getDirectoryPath({
    String? dialogTitle,
    bool lockParentWindow = false,
    String? initialDirectory,
  }) async => 'asset-library';
  @override
  Future<FilePickerResult?> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    bool allowCompression = true,
    int compressionQuality = 30,
    bool allowMultiple = false,
    bool withData = false,
    bool withReadStream = false,
    bool lockParentWindow = false,
    bool readSequential = false,
  }) async {
    expect(type, FileType.custom);
    expect(allowedExtensions, ['zip']);
    return FilePickerResult([PlatformFile(name: 'asset.zip', size: 1, path: 'asset.zip')]);
  }
}

class _Extensions extends ChangeNotifier implements ExtensionsController {
  _Extensions({this.canManage = true, this.enabled = false});
  @override
  final bool canManage;
  @override
  int epoch = 1;
  @override
  int revision = 0;
  @override
  bool supported = true;
  @override
  bool loading = false;
  @override
  String? error;
  bool enabled;
  var risky = false;
  var empty = false;
  final saves = <Map<String, dynamic>>[];
  final toggles = <bool>[];
  final installs = <Map<String, String?>>[];
  int removals = 0;
  bool oldActions = false;
  String url = 'local';
  bool remoteAssigned = false;
  void assign() {
    remoteAssigned = true;
    notifyListeners();
  }

  void setUrl(String value) {
    url = value;
    notifyListeners();
  }

  List<ExtensionAction> records = [];
  final cursors = <String?>[];
  bool hidden = false;
  @override
  ExtensionAction? latest(String id) => null;
  @override
  List<ExtensionInfo> get items => empty
      ? []
      : [
          ExtensionInfo.fromJson({
            'id': 'asset-library',
            'version': '1.0.0',
            'manifest': {
              ..._manifest,
              if (oldActions) 'actions': {},
              if (risky) 'permissions': ['tasks', 'processes'],
            },
            'status': enabled ? 'running' : 'stopped',
            'enabled': enabled,
            'source': {'kind': 'folder', 'path': 'asset-library'},
            'settings': {'url': url, 'folder': 'images', 'size': 32, 'quality': 'low', 'audit': false},
            'secretKeys': ['token'],
            'botIds': remoteAssigned
                ? ['writer']
                : hidden
                ? []
                : ['deletedBot'],
            'rooms': remoteAssigned
                ? ['team']
                : hidden
                ? []
                : ['deletedRoom'],
            'maxOpen': 3,
            'toolTokens': 320,
          }),
        ];
  @override
  List<ExtensionAction> get waiting => [];
  @override
  ExtensionInfo? find(String id) => items.where((e) => e.id == id).firstOrNull;
  @override
  int pendingFor(String id) => oldActions ? 0 : 2;
  @override
  Future<void> refresh() async {}
  @override
  Future<ExtensionInfo> detail(String id) async => find(id)!;
  @override
  Future<ExtensionActionPage> actions(String id, {String? before, bool open = false, int limit = 50}) async {
    if (!open || records.isEmpty) return ExtensionActionPage(actions: [], hasMore: false);
    cursors.add(before);
    return before == null
        ? ExtensionActionPage(actions: records.take(2).toList(), hasMore: true)
        : ExtensionActionPage(actions: records.skip(2).toList(), hasMore: false);
  }

  @override
  Future<ExtensionInfo> configure(String id, Map<String, dynamic> patch) async {
    saves.add(patch);
    return find(id)!;
  }

  @override
  Future<ExtensionInfo> setEnabled(String id, bool value) async {
    toggles.add(value);
    enabled = value;
    notifyListeners();
    return find(id)!;
  }

  @override
  Future<ExtensionInfo> install(String source, {String? expect, String? confirm}) async {
    installs.add({'source': source, 'expect': expect, 'confirm': confirm});
    if (empty) {
      empty = false;
      notifyListeners();
      return items.single;
    }
    if (confirm == null)
      throw ExtensionConfirmation(
        manifest: {
          ..._manifest,
          'permissions': ['tasks', 'workspace'],
          'actions': {
            'post': {'title': '新增发布'},
          },
        },
        fingerprint: 'new-digest',
      );
    return items.single;
  }

  @override
  Future<void> uninstall(String id) async {
    removals++;
  }

  void changeServer() {
    empty = true;
    epoch++;
    notifyListeners();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Future<void> _open(
  WidgetTester tester,
  _Extensions c, {
  double width = 930,
  bool en = false,
  String? initialId,
}) async {
  tester.view.physicalSize = Size(width, 720);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final state = AppState()
    ..bots = [Bot(id: 'writer', name: '写作助手')]
    ..rooms = [
      Room(id: 'team', name: '设计部', kind: 'group', botIds: ['writer']),
    ];
  final lang = LocaleController(initial: en ? AppLanguage.en : AppLanguage.zh);
  addTearDown(state.dispose);
  addTearDown(c.dispose);
  addTearDown(lang.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: lang,
        child: MaterialApp(
          theme: PB.theme(),
          home: Scaffold(
            body: SettingsStyle(
              primary: true,
              child: ExtensionsSection(controller: c, initialId: initialId),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Finder by(String part) => find.byKey(ValueKey('ext.$part'));
Future<void> tap(WidgetTester t, Finder f) async {
  await t.ensureVisible(f);
  await t.pumpAndSettle();
  await t.tap(f);
  await t.pumpAndSettle();
}

Future<void> reveal(WidgetTester t, Finder target) async {
  final detail = find.descendant(of: find.byType(ListView).last, matching: find.byType(Scrollable)).first;
  await t.scrollUntilVisible(target, 250, scrollable: detail);
  await t.pumpAndSettle();
}

void main() {
  testWidgets('编辑设置时其他设备刚分配的 Bot 和会话不能被旧表单覆盖', (t) async {
    final c = _Extensions()..hidden = true;
    await _open(t, c);
    await t.enterText(by('setting.url'), 'url');
    await t.pumpAndSettle();
    c.assign();
    await t.pumpAndSettle();
    await tap(t, by('save'));
    expect(c.saves.single, {
      'settings': {'url': 'url'},
    });
  });
  testWidgets('同版本配置变更时刷新未编辑的表单，保留编辑中的草稿', (t) async {
    final c = _Extensions();
    await _open(t, c);
    c.setUrl('remote');
    await t.pumpAndSettle();
    String value() => t.widget<TextFormField>(by('setting.url')).controller!.text;
    expect(value(), 'remote');
    await t.enterText(by('setting.url'), 'draft');
    await t.pumpAndSettle();
    c.setUrl('again');
    await t.pumpAndSettle();
    expect(value(), 'draft');
  });
  for (final zip in [false, true]) {
    testWidgets('空列表选择本地来源后打开新装的扩展，先保存再启用 zip=$zip', (t) async {
      FilePicker.platform = _Picker();
      final c = _Extensions()
        ..empty = true
        ..hidden = true;
      await _open(t, c);
      await tap(t, find.text(zip ? '选择 ZIP' : '从文件夹加载'));
      expect(c.installs.single, {'source': zip ? 'asset.zip' : 'asset-library', 'expect': null, 'confirm': null});
      expect(find.textContaining('先填写设置'), findsOneWidget);
      expect(c.toggles, isEmpty);
      await tap(t, by('pick.botIds'));
      await tap(t, find.text('写作助手'));
      await tap(t, find.text('完成'));
      expect(t.widget<Switch>(by('toggle')).onChanged, isNull);
      await tap(t, by('save'));
      expect(c.saves.single, {
        'botIds': ['writer'],
      });
      await tap(t, by('toggle'));
      expect(c.toggles, [true]);
    });
  }

  testWidgets('桌面窗口变窄不丢当前编辑草稿', (t) async {
    final c = _Extensions()..hidden = true;
    await _open(t, c);
    await t.enterText(by('maxOpen'), '6');
    await t.pumpAndSettle();
    t.view.physicalSize = const Size(620, 720);
    await t.pumpAndSettle();
    expect(by('save'), findsOneWidget);
    await tap(t, by('save'));
    expect(c.saves.single, {'maxOpen': 6});
  });

  testWidgets('通知带来的扩展编号只属于原连接，换到同编号服务也回列表', (t) async {
    final c = _Extensions(canManage: false, enabled: true);
    await _open(t, c, width: 350, initialId: 'asset-library');
    expect(by('back'), findsOneWidget);
    c.changeServer();
    c.empty = false;
    await t.pumpAndSettle();
    expect(by('back'), findsNothing);
    expect(find.text('素材库'), findsOneWidget);
  });

  testWidgets('只修改令牌时只提交一个字段，清除使用 null', (t) async {
    final c = _Extensions()..hidden = true;
    await _open(t, c);
    await tap(t, find.text('更换'));
    await t.enterText(by('setting.token'), 'sample');
    final input = t.widget<TextFormField>(by('setting.token'));
    expect(input.controller!.text, 'sample');
    expect(
      find
          .descendant(of: by('setting.token'), matching: find.byType(EditableText))
          .evaluate()
          .map((e) => (e.widget as EditableText).obscureText),
      [true],
    );
    await t.pumpAndSettle();
    await tap(t, by('save'));
    expect(c.saves.single, {
      'settings': {'token': 'sample'},
    });
    await tap(t, find.text('清除'));
    await tap(t, by('save'));
    expect(c.saves.last, {
      'settings': {'token': null},
    });
    expect(t.takeException(), isNull);
  });
  testWidgets('卸载前分页查未结束动作，只数等待批准和已批准', (t) async {
    final c = _Extensions();
    c.oldActions = true; // 新清单已不声明对外动作，台账仍保留旧记录。
    c.records = [
      for (final status in ['pending', 'executing', 'unknown', 'approved'])
        ExtensionAction.fromJson({'status': status, 'id': status, 'extensionId': 'asset-library'}),
    ];
    await _open(t, c);
    await reveal(t, by('uninstall'));
    await tap(t, by('uninstall'));
    expect(find.textContaining('将取消 2 条'), findsOneWidget);
    expect(c.cursors, [null, 'executing']);
    expect(c.removals, 0);
    await tap(t, by('confirm'));
    expect(c.removals, 1);
  });
  testWidgets('同名业务页面跨服务时清空草稿，离开窄屏详情前确认', (t) async {
    final c = _Extensions();
    await _open(t, c, width: 665);
    await tap(t, find.text('素材库'));
    await t.enterText(by('maxOpen'), '4');
    await t.pumpAndSettle();
    await tap(t, by('back'));
    expect(find.text('放弃未保存的更改？'), findsOneWidget);
    await tap(t, find.text('取消'));
    expect(by('save'), findsOneWidget);
    c.epoch++;
    c.changeServer();
    await t.pumpAndSettle();
    expect(by('save'), findsNothing);
    expect(c.saves, isEmpty);
  });
  testWidgets('不支持扩展的连接不展示页面', (t) async {
    await _open(t, _Extensions()..supported = false);
    expect(find.text('素材库'), findsNothing);
    expect(find.text('从文件夹加载'), findsNothing);
  });
  testWidgets('安装入口与等待数并列，设置、名单、上限只发一次变更', (t) async {
    final c = _Extensions();
    await _open(t, c);
    expect(find.text('从文件夹加载'), findsOneWidget);
    expect(find.text('选择 ZIP'), findsOneWidget);
    expect(find.text('2'), findsOneWidget);
    expect(find.text('已填写'), findsOneWidget);
    await tap(t, by('pick.botIds'));
    await tap(t, find.text('写作助手'));
    await tap(t, find.text('完成'));
    await tap(t, by('pick.rooms'));
    await tap(t, find.text('设计部'));
    await tap(t, find.text('完成'));
    await t.enterText(by('maxOpen'), '5');
    await t.enterText(by('setting.url'), 'changed');
    await t.pumpAndSettle();
    await tap(t, by('save'));
    expect(c.saves, [
      {
        'botIds': ['writer'],
        'rooms': ['team'],
        'maxOpen': 5,
        'settings': {'url': 'changed'},
      },
    ]);
    expect(t.takeException(), isNull);
  });
  testWidgets('窄屏远程只可停用，需要告知只能从电脑重启', (t) async {
    final c = _Extensions(canManage: false, enabled: true);
    await _open(t, c, width: 320, en: true);
    expect(find.text('素材库'), findsOneWidget);
    await tap(t, find.text('素材库'));
    for (final key in ['save', 'pick.botIds', 'reload', 'uninstall', 'setting.token']) {
      expect(by(key), findsNothing);
    }
    await tap(t, by('toggle'));
    expect(c.toggles, isEmpty);
    await tap(t, by('confirm'));
    expect(c.toggles, [false]);
    await tap(t, by('back'));
    expect(find.text('素材库'), findsOneWidget);
    expect(t.takeException(), isNull);
  });
  testWidgets('更新只展示变更，指纹与预期编号一起重提', (t) async {
    final c = _Extensions();
    await _open(t, c);
    await reveal(t, by('reload'));
    await tap(t, by('reload'));
    expect(c.installs.length, 1);
    expect(find.descendant(of: find.byType(AlertDialog), matching: find.textContaining('查找素材')), findsNothing);
    expect(find.descendant(of: find.byType(AlertDialog), matching: find.textContaining('新增发布')), findsOneWidget);
    await tap(t, by('confirm'));
    expect(c.installs.last, {'source': 'asset-library', 'expect': 'asset-library', 'confirm': 'new-digest'});
    expect(t.takeException(), isNull);
  });
  testWidgets('高风险扩展启用前确认，切换服务端阻断旧对话框', (t) async {
    final c = _Extensions()..risky = true;
    await _open(t, c);
    await tap(t, by('toggle'));
    expect(c.toggles, isEmpty);
    expect(find.textContaining('冒充'), findsWidgets);
    c.changeServer();
    await t.pumpAndSettle();
    if (by('confirm').evaluate().isNotEmpty) await tap(t, by('confirm'));
    expect(c.toggles, isEmpty);
    expect(find.text('素材库'), findsNothing);
    expect(t.takeException(), isNull);
  });
}
