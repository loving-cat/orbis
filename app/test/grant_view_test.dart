import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/grant_view.dart';

/// 授权面板的展示口径（纯逻辑）。
///
/// 守的是两件“用户会直接误会”的事：
///   1. 空范围必须说成“不限范围”，不能整行空白 —— 空范围是**最宽**的一档，
///      界面把它画得像“没有范围”等于把最危险的授权藏起来。
///   2. 按旧规矩批的授权要能被识别出来。规矩一改，服务端会按
///      policyChanged 拒掉这些授权（grants.js）。界面上还画成正常授权，
///      用户会以为“我明明授权了，它怎么还报没权限”。
void main() {
  group('GrantView', () {
    test('空范围说成“不限范围”，不是空串', () {
      final g = GrantView.fromJson({
        'id': 'gr_1',
        'subject': {'botId': 'chief'},
        'actions': ['file.read', 'file.write'],
        'resources': [],
        'mode': 'host',
      });
      expect(g.scopeSummary, '不限范围');
      expect(g.actionSummary, '读文件、写文件');
    });

    test('动作名翻成人话，不认识的保留原名（不能让新动作整行消失）', () {
      final g = GrantView.fromJson({
        'id': 'gr_2',
        'subject': {'botId': 'b'},
        'actions': ['desktop.observe', 'future.action'],
        'resources': [{'kind': 'path', 'ref': '/proj/alpha'}],
        'mode': 'host',
      });
      expect(g.actionSummary, '看屏幕、future.action');
      expect(g.scopeSummary, 'path:/proj/alpha');
    });

    test('动作多时折叠，不把一张卡片撑满', () {
      final g = GrantView.fromJson({
        'id': 'gr_3',
        'subject': {'botId': 'b'},
        'actions': ['file.read', 'file.write', 'cmd.exec', 'git.read', 'net.fetch'],
        'mode': 'host',
      });
      expect(g.actionSummary, contains('等 5 项'));
    });

    test('次数用到上限时说得清用了多少', () {
      final g = GrantView.fromJson({
        'id': 'gr_4',
        'subject': {'botId': 'b'},
        'actions': ['file.read'],
        'maxUses': 3,
        'usedUses': 2,
      });
      expect(g.limitSummary, '已用 2/3 次');
    });

    test('规矩版本不一致 → 标为旧规矩批的', () {
      final g = GrantView.fromJson({
        'id': 'gr_5',
        'subject': {'botId': 'b'},
        'actions': ['file.read'],
        'policyRevision': 'aaaa1111',
      });
      expect(g.staleForPolicy('bbbb2222'), isTrue);
      expect(g.staleForPolicy('aaaa1111'), isFalse);
    });

    test('任一方没有版本号时不标旧（迁移来的老数据不该被误伤）', () {
      final g = GrantView.fromJson({
        'id': 'gr_6',
        'subject': {'botId': 'b'},
        'actions': ['file.read'],
      });
      expect(g.staleForPolicy('bbbb2222'), isFalse, reason: '没有版本号 = 老数据，不猜');
      expect(g.staleForPolicy(null), isFalse);
    });

    test('坏数据整条跳过，不让界面崩', () {
      final list = grantsFromResponse({
        'grants': [
          {'id': 'gr_ok', 'subject': {'botId': 'b'}, 'actions': ['file.read']},
          {'id': '', 'subject': {'botId': 'b'}},
          {'id': 'gr_no_bot'},
          'not-a-map',
        ],
      });
      expect(list.map((g) => g.id), ['gr_ok']);
    });

    test('整个响应缺失时给空列表', () {
      expect(grantsFromResponse(null), isEmpty);
    });
  });

  group('GrantAuditEntry', () {
    test('放行与拒绝的摘要分得清', () {
      final ok = GrantAuditEntry.fromJson({
        'at': 1, 'action': 'file.write', 'result': 'allow',
        'targets': ['path:/proj/alpha/a.js'], 'risk': 'low',
      });
      expect(ok.allowed, isTrue);
      expect(ok.summary, contains('写文件'));
      expect(ok.summary, contains('放行'));
      expect(ok.summary, contains('/proj/alpha/a.js'));

      final denied = GrantAuditEntry.fromJson({
        'at': 2, 'action': 'git.push', 'result': 'deny',
        'code': 'no_grant', 'detail': '没有覆盖它的授权', 'risk': 'high',
      });
      expect(denied.allowed, isFalse);
      expect(denied.summary, contains('拒绝'));
      expect(denied.code, 'no_grant');
    });

    test('不认识的动作保留原名，不能让新动作整行消失', () {
      final e = GrantAuditEntry.fromJson({
        'at': 1, 'action': 'future.action', 'result': 'deny',
      });
      expect(e.summary, contains('future.action'));
    });

    test('没有目标时不画空括号', () {
      final e = GrantAuditEntry.fromJson({
        'at': 1, 'action': 'net.send', 'result': 'allow', 'targets': [],
      });
      expect(e.summary.contains('（）'), isFalse, reason: e.summary);
    });

    test('坏数据整条跳过', () {
      final page = GrantAuditPage.fromJson({
        'items': [
          {'at': 1, 'action': 'file.read', 'result': 'allow'},
          {'at': 2},
          'not-a-map',
        ],
      });
      expect(page.items.map((e) => e.action), ['file.read']);
    });

    test('整个响应缺失时给空列表', () {
      expect(GrantAuditPage.fromJson(null).items, isEmpty);
    });
  });

  group('GrantAuditFilter（检索条件 → 查询参数）', () {
    test('默认条件只发分页，不发一堆空参数', () {
      expect(const GrantAuditFilter().toQuery(), {'limit': '50', 'offset': '0'});
    });

    test('只看被拒 → result=deny；清掉时不发这个参数', () {
      final f = const GrantAuditFilter().withDeniedOnly(true);
      expect(f.toQuery()['result'], 'deny');
      expect(f.withDeniedOnly(false).toQuery().containsKey('result'), isFalse);
    });

    test('Bot / 群 / 动作各自只影响自己那一位，不清掉别的', () {
      final f = const GrantAuditFilter()
          .withBot('chief')
          .withRoom('room_1')
          .withAction('file.write')
          .withDeniedOnly(true);
      final q = f.toQuery();
      expect(q['botId'], 'chief');
      expect(q['roomId'], 'room_1');
      expect(q['action'], 'file.write');
      expect(q['result'], 'deny');
      expect(f.withBot(null).toQuery().containsKey('botId'), isFalse,
          reason: '选回「全部 Bot」要把这个键去掉，不能发空串');
      expect(f.withBot(null).roomId, 'room_1', reason: '改一项不能把别的项洗掉');
    });

    test('时间窗是相对每次请求算的，不是点按钮那一刻算死的', () {
      const day = 24 * 60 * 60 * 1000;
      final f = const GrantAuditFilter().withWindow(day);
      final before = DateTime.now().millisecondsSinceEpoch;
      final from = int.parse(f.toQuery()['from']!);
      final after = DateTime.now().millisecondsSinceEpoch;
      // 落在 [before-day, after-day] 之间即可，不要求精确到毫秒
      expect(from >= before - day - 50, isTrue);
      expect(from <= after - day + 50, isTrue);
    });

    test('汇总用同一套条件但不带分页', () {
      final q = const GrantAuditFilter().withDeniedOnly(true).toSummaryQuery();
      expect(q['result'], 'deny');
      expect(q.containsKey('limit'), isFalse);
      expect(q.containsKey('offset'), isFalse);
    });

    test('isFiltered 只认真的在筛，默认条件不算', () {
      expect(const GrantAuditFilter().isFiltered, isFalse);
      expect(const GrantAuditFilter().withDeniedOnly(true).isFiltered, isTrue);
      expect(const GrantAuditFilter().withWindow(1000).isFiltered, isTrue);
    });
  });

  group('GrantAuditPage / GrantAuditSummary（/api/audit 的返回）', () {
    test('读分页：总数、下一页 offset、坏条目跳过', () {
      final page = GrantAuditPage.fromJson({
        'total': 120,
        'nextOffset': 50,
        'items': [
          {'at': 3, 'action': 'file.read', 'result': 'allow'},
          {'at': 2, 'action': 'file.write', 'result': 'deny', 'code': 'no_grant'},
          {'at': 1},
          'junk',
        ],
      });
      expect(page.total, 120);
      expect(page.nextOffset, 50);
      expect(page.items.map((e) => e.action), ['file.read', 'file.write']);
      expect(page.items.last.code, 'no_grant');
    });

    test('最后一页 nextOffset 是 null，响应缺失时给空页', () {
      expect(GrantAuditPage.fromJson({'total': 1, 'items': [], 'nextOffset': null}).nextOffset, isNull);
      final empty = GrantAuditPage.fromJson(null);
      expect(empty.total, 0);
      expect(empty.items, isEmpty);
    });

    test('读汇总：放行/拒绝/按动作，缺字段不炸', () {
      final sum = GrantAuditSummary.fromJson({
        'total': 9,
        'byResult': {'allow': 6, 'deny': 3},
        'byAction': {'file.read': 6, 'file.write': 3},
        'lastAt': 1700000000000,
      });
      expect(sum.total, 9);
      expect(sum.allow, 6);
      expect(sum.deny, 3);
      expect(sum.byAction['file.write'], 3);
      expect(sum.lastAt, 1700000000000);

      final missing = GrantAuditSummary.fromJson(null);
      expect(missing.total, 0);
      expect(missing.byAction, isEmpty);
    });
  });

  group('拒绝原因与时间标签', () {
    test('认识的码翻成文案 key，不认识的返回空串（界面退回原始码）', () {
      expect(auditDenyReasonKey('no_grant'), 'settings.audit.deny.noGrant');
      expect(auditDenyReasonKey('policy_changed'), 'settings.audit.deny.policyChanged');
      expect(auditDenyReasonKey('some_old_code'), '');
    });

    test('当天只给时分，跨天带月日，没有时间戳时不显示', () {
      final now = DateTime(2026, 12, 3, 15, 30);
      final today = DateTime(2026, 12, 3, 9, 5).millisecondsSinceEpoch;
      final yesterday = DateTime(2026, 12, 2, 23, 59).millisecondsSinceEpoch;
      expect(auditTimeLabel(today, now: now), '09:05');
      expect(auditTimeLabel(yesterday, now: now), '12-02 23:59');
      expect(auditTimeLabel(0, now: now), '');
    });
  });
}
