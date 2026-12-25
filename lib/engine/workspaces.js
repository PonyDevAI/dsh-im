// dsh-im · 工作区目录解析
//
// DSH 0.4 起 Workspace 不再带 path：目录归 defaultEnvironmentId 指向的
// environment（workspaceRegistry.environments.mainDirectory(id)）。0.3 及更早
// 只有 workspace.path；这里两种形状都读，读不到返回 undefined。

/** @returns {string|undefined} 工作区主目录（0.4+ environment API，旧版回退 path） */
export function workspaceDirectory (registry, workspace) {
  if (!workspace) return undefined
  if (typeof workspace.path === 'string' && workspace.path) return workspace.path
  try {
    const id = workspace.defaultEnvironmentId
    const environments = registry && registry.environments
    if (id != null && environments && typeof environments.mainDirectory === 'function') {
      const dir = environments.mainDirectory(id)
      if (typeof dir === 'string' && dir) return dir
    }
  } catch { /* environment API 不可用时降级 */ }
  return undefined
}
