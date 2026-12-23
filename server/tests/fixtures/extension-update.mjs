/** 使用管理端实际收到的指纹确认更新，避免测试绕过权限变化检查。 */
import assert from 'node:assert/strict';

export async function confirmUpdate(system, source, options = {}) {
  let confirm;
  await assert.rejects(system.install(source, options), error => {
    assert.equal(error.code, 'E_CONFIRM');
    assert.equal(error.status, 403);
    assert.match(error.fingerprint, /^[0-9a-f]{64}$/);
    confirm = error.fingerprint;
    return true;
  });
  return system.install(source, { ...options, confirm });
}
