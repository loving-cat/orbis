// 「待迁移」状态的解析与命令拼装（P0-2 的 App 侧）。
//
// 服务端在旧目录有数据、新目录还没有时只回 /health；用户看到的那一页
// 完全依赖这两个路径拼出来的命令，拼错就等于把人指去一个不存在的目录。
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/server/health.dart';

void main() {
  test('needsMigration 为 false / 缺字段 → 不需要迁移', () {
    expect(MigrationStatus.fromHealth('{"ok":true}').needed, isFalse);
    expect(
      MigrationStatus.fromHealth('{"ok":true,"needsMigration":false}').needed,
      isFalse,
    );
    expect(MigrationStatus.fromHealth('not json').needed, isFalse);
  });

  test('★ needed + 两个路径都解析出来', () {
    final s = MigrationStatus.fromHealth(
      '{"ok":true,"needsMigration":true,'
      '"legacyDataDir":"/old/legacy/data","targetDataDir":"/new/orbis/data"}',
    );
    expect(s.needed, isTrue);
    expect(s.legacyDataDir, '/old/legacy/data');
    expect(s.targetDataDir, '/new/orbis/data');
  });

  test('★ 命令带引号（Windows 路径有空格），两个路径都在', () {
    const s = MigrationStatus(
      needed: true,
      legacyDataDir: r'C:\Users\A B\AppData\Local\legacy\data',
      targetDataDir: r'C:\Users\A B\AppData\Local\orbis\data',
    );
    expect(
      s.migrateCommand,
      'orbis migrate --from "C:\\Users\\A B\\AppData\\Local\\legacy\\data" '
      '--to "C:\\Users\\A B\\AppData\\Local\\orbis\\data"',
    );
  });

  test('★ 服务端给的真实命令优先（桌面安装包没有 orbis 在 PATH 上）', () {
    const raw = r'"C:\Program Files\Orbis\orbis.exe" '
        r'"C:\Program Files\Orbis\resources\server\src\index.js" '
        r'migrate --from "C:\old" --to "C:\new"';
    final s = MigrationStatus.fromHealth(
      '{"ok":true,"needsMigration":true,'
      '"legacyDataDir":"/old","targetDataDir":"/new",'
      '"migrateCommand":${const JsonEncoder().convert(raw)}}',
    );
    expect(s.migrateCommand, raw, reason: '要原样用服务端下发的命令');
    expect(s.migrateCommand.contains('orbis.exe'), isTrue);
  });

  test('服务端没给命令时回落到旧拼接（老服务端 / CLI 安装）', () {
    final s = MigrationStatus.fromHealth(
      '{"ok":true,"needsMigration":true,'
      '"legacyDataDir":"/old","targetDataDir":"/new"}',
    );
    expect(s.migrateCommand, 'orbis migrate --from "/old" --to "/new"');
  });

  test('★ 恢复模式：原因、目录、备份时间都解析出来，和迁移分得开', () {
    final at = DateTime(2026, 12, 22, 9, 30);
    final s = MigrationStatus.fromHealth(jsonEncode({
      'ok': true,
      'stateProblem': 'damaged',
      'dataDir': r'C:\Users\A B\AppData\Local\orbis\data',
      'backupAt': at.millisecondsSinceEpoch,
      'hint': '数据文件坏了',
    }));
    expect(s.needed, isTrue, reason: '进不去，要先处理');
    expect(s.problem!.kind, 'damaged');
    expect(s.problem!.dataDir, r'C:\Users\A B\AppData\Local\orbis\data');
    expect(s.problem!.backupAt, at);
    expect(s.problem!.hint, '数据文件坏了');

    // 没有备份；从别的机器访问时，服务端不给目录
    final remote = MigrationStatus.fromHealth('{"ok":true,"stateProblem":"locked","backupAt":null,"hint":"去电脑上处理"}');
    expect(remote.problem!.backupAt, isNull);
    expect(remote.problem!.dataDir, isEmpty);

    expect(MigrationStatus.fromHealth('{"ok":true,"needsMigration":true}').problem, isNull);
    expect(MigrationStatus.fromHealth('{"ok":true,"stateProblem":null}').needed, isFalse);
  });

  test('缺路径时不拼出半条命令（宁可不给，也不给错的）', () {
    const onlyFrom = MigrationStatus(needed: true, legacyDataDir: '/old');
    expect(onlyFrom.migrateCommand, 'orbis migrate --from "/old"');
    const empty = MigrationStatus(needed: true);
    expect(empty.migrateCommand, 'orbis migrate');
  });
}
