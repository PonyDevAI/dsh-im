// dsh-im · API 错误类型（带 HTTP 状态 + 稳定错误码）
export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor (status, code, message) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export function createApiError (status, code, message) {
  return new ApiError(status, code, message)
}
