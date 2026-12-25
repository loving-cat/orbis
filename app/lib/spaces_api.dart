/// 空间接口：读清单谁都能用，其余只有运行 Orbis 的电脑能用。
library;

import 'api.dart';
import 'spaces_models.dart';

/// [_api] 要指向主机本身，不带空间前缀：当前空间连不上时也得能管。
class SpacesApi {
  const SpacesApi(this._api);
  final Api _api;
  static const _base = '/api/spaces';

  String _item(String id, [String action = '']) {
    if (!validSpaceId(id)) throw const FormatException('Invalid space id');
    return '$_base/$id$action';
  }

  Future<Map<String, dynamic>> list() => _api.get(_base);
  Future<Map<String, dynamic>> create(String opId, SpaceInput input) =>
      _api.post(_base, {'opId': opId, ...input.toJson()});
  Future<Map<String, dynamic>> update(String id, {String? name, bool? commands}) =>
      _api.patch(_item(id), {if (name != null) 'name': name, if (commands != null) 'commands': commands});
  Future<Map<String, dynamic>> start(String id) => _api.post(_item(id, '/start'));
  Future<Map<String, dynamic>> stop(String id) => _api.post(_item(id, '/stop'));
  Future<Map<String, dynamic>> restore(String id) => _api.post(_item(id, '/restore'));
  Future<Map<String, dynamic>> restoreRegistry() => _api.post('$_base/restore');
}

/// 新建空间时用户填的几项。
class SpaceInput {
  const SpaceInput({required this.name, required this.defaultModel, this.workspace = '', this.commands = false});
  final String name, defaultModel, workspace;
  final bool commands;

  Map<String, dynamic> toJson() => {
    'name': name, 'defaultModel': defaultModel, 'commands': commands, if (workspace.isNotEmpty) 'workspace': workspace,
  };
}
