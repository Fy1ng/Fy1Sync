export type BrowserImportErrorCode =
  | 'browser-import-unsupported' | 'browser-import-profile-missing' | 'browser-import-browser-in-use'
  | 'browser-import-decryption-failed' | 'browser-import-helper-missing' | 'browser-import-helper-invalid'
  | 'browser-import-uac-cancelled' | 'browser-import-cancelled' | 'browser-import-timeout'
  | 'browser-import-invalid-request' | 'browser-import-busy' | 'browser-import-preview-expired'
  | 'browser-import-verification-failed' | 'browser-import-storage-failed' | 'browser-import-close-failed'
  | 'manual-cookie-too-large' | 'manual-cookie-invalid-format' | 'manual-cookie-missing-auth' | 'manual-cookie-expired'

const messages: Record<BrowserImportErrorCode, string> = {
  'browser-import-unsupported': '当前系统不支持导入浏览器账号',
  'browser-import-profile-missing': '浏览器用户已不存在，请刷新浏览器列表后重试',
  'browser-import-browser-in-use': '此浏览器用户正在使用中。请先保存浏览内容，完全退出浏览器后重试。',
  'browser-import-decryption-failed': '无法读取浏览器登录凭据。请检查 Windows 授权或使用平台官网登录。',
  'browser-import-helper-missing': '浏览器导入组件缺失，请重新安装应用',
  'browser-import-helper-invalid': '浏览器导入组件未通过校验，请重新安装应用',
  'browser-import-uac-cancelled': '授权已取消，原账号未更改',
  'browser-import-cancelled': '已取消导入',
  'browser-import-timeout': '读取浏览器账号超时，请关闭浏览器后重试',
  'browser-import-invalid-request': '导入参数无效，请重新打开导入窗口',
  'browser-import-busy': '正在导入账号，请等待当前操作结束',
  'browser-import-preview-expired': '账号预览已过期，请重新识别后导入',
  'browser-import-verification-failed': '暂时无法确认平台登录身份，原有账号未更改',
  'browser-import-storage-failed': '账号保存失败，请重试',
  'browser-import-close-failed': '未能完全关闭对应浏览器，请先保存浏览内容，手动完全退出浏览器后重试。',
  'manual-cookie-too-large': '导入内容过大（上限 1 MB），请仅导出对应平台的 Cookie 后重试',
  'manual-cookie-invalid-format': '无法识别的 Cookie 格式，支持浏览器 Cookie 请求头、JSON 导出或 Netscape cookies.txt',
  'manual-cookie-missing-auth': '未找到所选平台的完整有效登录凭据，请确认已登录并导出全部 Cookie（含 HttpOnly 项）',
  'manual-cookie-expired': 'Cookie 中的登录态已失效或过期，请在浏览器重新登录后再次导出',
}
export class BrowserImportError extends Error {
  constructor(readonly code: BrowserImportErrorCode) { super(messages[code]) }
}
export function importAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new BrowserImportError('browser-import-cancelled')
}
