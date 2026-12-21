/// 配对码和设备列表并行读取，独立报告错误，过期请求不影响当前主机。
part of 'app_state.dart';

extension _PairingInfo on AppState {
  Future<void> _readPairingInfo() async {
    final client = api;
    if (client == null) return;
    final read = ++_pairingRead;
    bool current() => _settingsCurrent(client) && read == _pairingRead;
    Future<void> load(
      String path,
      void Function(Map<String, dynamic>?) apply,
    ) async {
      Map<String, dynamic>? response;
      try {
        response = await client.get(path);
      } catch (_) {
        // 两个请求互不影响。旧二维码与设备列表仅在仍属同一服务端时保留。
      }
      if (!current()) return;
      apply(response);
      _notify();
    }

    await Future.wait([
      load('/api/pairing', (p) {
        pairingLoadFailed = p == null || p.isEmpty;
        if (!pairingLoadFailed) pairing = p!['static'] == true ? null : p;
      }),
      load('/api/devices', (d) {
        final rows = d?['devices'];
        devicesLoadFailed = rows is! List;
        if (rows is List)
          devices = rows.whereType<Map<String, dynamic>>().toList();
      }),
    ]);
  }
}
