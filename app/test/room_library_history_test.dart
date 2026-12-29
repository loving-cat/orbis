// 资料库：很久以前的文件也要列得出来。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/library_dedup.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/room_library.dart';

import 'support/history_api.dart';

Map<String, dynamic> _file(int i) => {'id': 'f$i', 'name': '文件$i.pdf', 'mime': 'application/pdf', 'size': 10, 'kind': 'file'};

/// 会列文件、会删文件的假服务端
class _FilesApi extends HistoryApi {
  _FilesApi(super.rooms, this.files);

  /// 新的在前
  List<Map<String, dynamic>> files;
  bool knowsFiles = true;
  int listed = 0;
  final deletions = <List<String>>[];

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    if (path != '/api/rooms/r/files') return super.get(path, query: query);
    listed++;
    if (!knowsFiles) throw ApiException('not found', status: 404);
    return {'files': files};
  }

  @override
  Future<Map<String, dynamic>> deleteFiles(List<String> ids) async {
    deletions.add(ids);
    files = files.where((f) => !ids.contains(f['id'])).toList();
    return {'deleted': ids};
  }
}

void main() {
  late _FilesApi server;
  late AppState state;

  Future<void> open(WidgetTester tester, int count, {bool knowsFiles = true}) async {
    tester.view.physicalSize = const Size(500, 1000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    server = _FilesApi(
      {
        'r': [
          for (var i = 0; i < 300; i++)
            HistoryApi.msg(i, extra: i == 299 ? {'attachments': [_file(0)]} : const {}),
        ],
      },
      [for (var i = 0; i < count; i++) {..._file(i), 'fromUser': true}],
    )..knowsFiles = knowsFiles;
    state = AppState()
      ..rooms = [Room(id: 'r', name: '会话', kind: 'group', botIds: const [])]
      ..api = server
      ..link = LinkState.online;
    addTearDown(state.dispose);
    await state.loadMessages('r');
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          home: Scaffold(body: SingleChildScrollView(child: RoomLibrary(room: state.rooms.first))),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('以前的文件都列出来，刚到的排最前，不重复', (tester) async {
    await open(tester, 3);
    expect(find.text('文件0.pdf'), findsOneWidget);
    expect(find.text('文件2.pdf'), findsOneWidget);

    state.applyServerEvent({
      't': 'msg.new',
      'msg': HistoryApi.msg(300, extra: {'attachments': [_file(9)]}),
    });
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.text('文件9.pdf')).dy, lessThan(tester.getTopLeft(find.text('文件0.pdf')).dy));
    expect(server.listed, 1, reason: '来消息不用重新要清单');
  });

  testWidgets('删掉马上不见，也不会再冒出来', (tester) async {
    await open(tester, 3);
    await tester.tap(find.byKey(const ValueKey('library-delete-f2')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('删除').last);
    await tester.pumpAndSettle(const Duration(seconds: 1));
    expect(server.deletions, [['f2']]);
    expect(find.text('文件2.pdf'), findsNothing);
    expect(find.text('文件1.pdf'), findsOneWidget);
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('很多时先列 100 个；全选只选列出来的；再点继续列', (tester) async {
    await open(tester, 250);
    expect(find.text('还有 150 个更早的，点一下继续列出'), findsOneWidget);
    expect(find.text('文件99.pdf'), findsOneWidget);
    expect(find.text('文件100.pdf'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('library-select')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('library-select-all')));
    await tester.pumpAndSettle();
    expect(find.text('已选 100'), findsOneWidget);

    await tester.ensureVisible(find.textContaining('继续列出'));
    await tester.tap(find.textContaining('继续列出'));
    await tester.pumpAndSettle();
    expect(find.text('文件199.pdf'), findsOneWidget);
    expect(find.text('还有 50 个更早的，点一下继续列出'), findsOneWidget);
  });

  testWidgets('旧版服务端没有清单：手上消息里的照样列', (tester) async {
    await open(tester, 3, knowsFiles: false);
    expect(find.text('文件0.pdf'), findsOneWidget);
    expect(find.text('文件2.pdf'), findsNothing);
  });

  test('几千个文件归并一次很快', () {
    final files = [
      for (var i = 0; i < 4000; i++)
        Attachment(id: 'a$i', name: '报告$i.md', relPath: i.isEven ? 'out/报告$i.md' : null, size: 1),
    ];
    final watch = Stopwatch()..start();
    expect(deduplicateLibraryAttachments(files).length, 4000);
    expect(watch.elapsedMilliseconds, lessThan(300));
  });
}
