/** 第一版文档地址兼容层。只转换已知前缀，不改动文件路径、正文或文件项目章 ID。 */
export function canonicalDocumentLocator(value: string): string {
  return value.replace(/^vela:\/\/(?=(?:draft|manuscript|core|revision|review|memory)\/)/, 'doc://')
}

export function isDatabaseLocator(value: string): boolean {
  return /^(?:vela|doc):\/\/(?:draft|manuscript|core|revision|review|memory)\//.test(value)
}
