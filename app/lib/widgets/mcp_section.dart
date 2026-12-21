import 'package:flutter/material.dart';

import '../connections_controller.dart';
import 'connections_section.dart';

/// 兼容已有 MCP 面板入口，统一展示应用连接中心。
class McpSection extends StatelessWidget {
  const McpSection({super.key, this.controller});

  final ConnectionsController? controller;

  @override
  Widget build(BuildContext context) => ConnectionsSection(controller: controller);
}
