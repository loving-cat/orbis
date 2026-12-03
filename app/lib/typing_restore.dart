// 断线重连后恢复「谁在干活」。
//
// 为什么要单独一个纯函数：hello 载荷是服务端快照，客户端原来只做 clear()。
// 清完就等下一次 typing 事件 —— 可那一轮可能已经跑了一半，再也不会发 true，
// 于是侧边栏/输入框在重连后"什么都没在跑"，用户以为任务丢了。
//
// 兼容：老服务端没有 activeTyping 字段，raw 不是 List 或为空时安全 no-op。
void restoreActiveTyping(
  dynamic raw, {
  required Map<String, bool> typing,
  required Map<String, Set<String>> workingBots,
  required Map<String, Set<String>> talkingBots,
  required Map<String, Set<String>> typingBots,
}) {
  if (raw is! List) return;
  for (final item in raw) {
    if (item is! Map) continue;
    final roomId = '${item['roomId'] ?? ''}';
    final botId = '${item['botId'] ?? ''}';
    if (roomId.isEmpty || botId.isEmpty) continue;
    final lane = '${item['lane'] ?? 'work'}';
    // typing 是按房间的粗粒度布尔（旧用法），其它三张表都是 roomId → botId 集合
    typing[roomId] = true;
    typingBots.putIfAbsent(roomId, () => <String>{}).add(botId);
    if (lane == 'talk') {
      talkingBots.putIfAbsent(roomId, () => <String>{}).add(botId);
    } else {
      workingBots.putIfAbsent(roomId, () => <String>{}).add(botId);
    }
  }
}
