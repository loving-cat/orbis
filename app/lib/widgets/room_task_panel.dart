import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import 'lesson_adoption_banner.dart';

import '../app_state.dart';
import '../scope.dart';
import '../task_bot_name.dart';
import '../task_run_models.dart';
import '../theme.dart';

/// 右侧面板里的任务区：这个会话当前的根任务与跟进情况。
///
/// 放在右侧面板而不是输入框上方：任务是一条持续状态，不是每次输入都要看的东西，
/// 贴在输入框上方会随消息滚动挤占视线；放面板里可以一直挂着、点开看详情。
class RoomTaskPanel extends StatelessWidget {
  const RoomTaskPanel({
    super.key,
    required this.roomId,
    required this.onOpen,
    this.onOpenHistory,
  });

  final String roomId;
  final void Function(TaskRun task) onOpen;

  /// 打开任务历史（已结束/取消的任务）。为空时不显示入口。
  final VoidCallback? onOpenHistory;

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    return ListenableBuilder(
      listenable: state.taskRuns,
      builder: (context, _) {
        // ★ C5：候选经验卡常驻在这个侧栏顶部。
        //   没有任务时就只渲染它（0 条候选时它自己是 0 像素，不会占位）。
        final banner = LessonAdoptionBanner(roomId: roomId);
        final tasks = state.taskRuns.forRoom(roomId);
        if (tasks.isEmpty) return banner;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            banner,
            _taskList(context, state, tasks),
          ],
        );
      },
    );
  }

  Widget _taskList(BuildContext context, AppState state, List<TaskRun> tasks) {
        return Padding(
          padding: const EdgeInsets.fromLTRB(18, 12, 18, 4),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(LucideIcons.listChecks, size: 13, color: PB.textTertiary),
                  const SizedBox(width: 6),
                  Text(
                    '任务',
                    style: TextStyle(
                      fontSize: PB.fsXs,
                      fontWeight: FontWeight.w600,
                      color: PB.textSecondary,
                    ),
                  ),
                  const Spacer(),
                  // 历史入口：之前这个面板是死代码，没有任何调用方，
                  // 用户没法回看已经结束的任务。
                  if (onOpenHistory != null)
                    InkWell(
                      onTap: onOpenHistory,
                      borderRadius: BorderRadius.circular(4),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                        child: Text(
                          '历史',
                          style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
                        ),
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 6),
              for (final task in tasks.take(3))
                _TaskRow(
                  task: task,
                  state: state,
                  currentRoomId: roomId,
                  onTap: () => onOpen(task),
                ),
            ],
          ),
        );
  }
}

class _TaskRow extends StatelessWidget {
  const _TaskRow({
    required this.task,
    required this.state,
    required this.onTap,
    this.currentRoomId = '',
  });

  final TaskRun task;
  final AppState state;
  final VoidCallback onTap;

  /// 当前看的是哪个房间：任务执行部门与它不同时，要标出来。
  final String currentRoomId;

  /// 任务实际执行部门（发起会话 ≠ 执行部门时才返回，空串=不用标）。
  String get _departmentLabel {
    final id = task.departmentId;
    if (id == null || id.isEmpty || id == currentRoomId) return '';
    for (final room in state.rooms) {
      if (room.id == id) return '执行部门 ${room.name}';
    }
    return '执行部门 $id';
  }

  @override
  Widget build(BuildContext context) {
    final children = task.childrenSummary;
    final subtitle = <String>[task.stateText];
    final dept = _departmentLabel;
    if (dept.isNotEmpty) subtitle.add(dept);
    if (children != null && !children.isEmpty) {
      subtitle.add(children.progressText);
      // 同 TaskRunCard：先按 id 解析成真名，再判空 —— 不能因为 name 为空就把人抹掉。
      final following = children.participants
          .where((p) => p.following)
          .map((p) => resolveTaskBotName(state, botId: p.botId, name: p.name))
          .where((name) => name.isNotEmpty)
          .take(2)
          .toList();
      if (following.isNotEmpty) subtitle.add('${following.join('、')} 在跟');
    } else {
      // 负责人可能只剩 id（服务端解析不到那只 bot 时），也要显示出来。
      final lead = resolveTaskBotName(state, botId: task.leadBotId, name: task.leadBotName);
      if (lead.isNotEmpty) subtitle.add(lead);
    }
    return InkWell(
      borderRadius: BorderRadius.circular(6),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 7),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              task.title.isEmpty ? '任务' : task.title,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: PB.fsXs, color: PB.textPrimary),
            ),
            const SizedBox(height: 2),
            Text(
              subtitle.join(' · '),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: PB.fsXs,
                color: task.state == 'blocked' ? PB.danger : PB.textTertiary,
              ),
            ),
            // ★ 受阻必须给出原因。
            //
            //   用户原话：「这些任务我都不知道是完成了还是失败了。」
            //   只显示「阻塞」两个字，等于没说 —— 得让他知道为什么停、
            //   是缺信息、缺验收、还是执行出错。
            if (task.blockedReason.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  task.blockedReason,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: PB.fsXxs, color: PB.danger),
                ),
              ),
          ],
        ),
      ),
    );
  }
}