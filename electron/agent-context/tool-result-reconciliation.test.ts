import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_RESULT_MAX_CHARS } from '../../src/shared/agent-result-reference'
import { agentToolResultReceiptPath, prepareToolResultInheritance, reconcileToolResult } from './tool-result-reconciliation'

describe('会话账本工具结果对账', () => {
  let workspace: string
  let directory: string
  let projectPath: string
  const body = Buffer.from('原始工具结果\n第二段\n', 'utf8')
  const sourceHash = createHash('sha256').update(body).digest('hex')
  const reference = { uri: `agent-result://${sourceHash}`, conversationId: 'parent-chat' }

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'nf-ledger-tool-result-'))
    directory = join(workspace, 'agent-results')
    projectPath = join(workspace, 'source-project')
    mkdirSync(directory)
  })

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  function publish() {
    const scope = { projectPath, conversationId: reference.conversationId }
    // 以线上已保存的授权布局构造夹具，避免测试与新函数共用同一处计算错误。
    const scopeHash = createHash('sha256').update(JSON.stringify([projectPath, scope.conversationId])).digest('hex')
    const receipt = join(directory, 'references', scopeHash, `${sourceHash}.ref`)
    mkdirSync(dirname(receipt), { recursive: true })
    writeFileSync(receipt, '')
    const path = join(directory, `${sourceHash}.txt`)
    writeFileSync(path, body)
    return { scope, receipt, path }
  }

  it('在来源作品和会话内按持久回执返回校验后的原始字节', () => {
    const { scope, path, receipt } = publish()
    expect(agentToolResultReceiptPath(directory, scope, sourceHash)).toBe(receipt)
    expect(reconcileToolResult(directory, scope, reference)).toEqual({ status: 'verified', sourceHash, bytes: body })
    expect(reconcileToolResult(directory, scope, path)).toEqual({ status: 'verified', sourceHash, bytes: body })
  })

  it('不将路径或内容哈希视为来源证明', () => {
    const { scope, path, receipt } = publish()
    expect(reconcileToolResult(directory, { ...scope, projectPath: join(workspace, 'other') }, reference)).toEqual({ status: 'ownership' })
    expect(reconcileToolResult(directory, { ...scope, conversationId: 'unrelated' }, reference)).toEqual({ status: 'ownership' })
    expect(reconcileToolResult(directory, scope, join(workspace, `${sourceHash}.txt`))).toEqual({ status: 'invalid-reference' })
    expect(reconcileToolResult(directory, scope, `${sourceHash}.txt`)).toEqual({ status: 'invalid-reference' })
    expect(reconcileToolResult(directory, scope, join(directory, `${sourceHash.slice(0, 12)}.txt`))).toEqual({ status: 'invalid-reference' })
    rmSync(receipt)
    expect(reconcileToolResult(directory, scope, path)).toEqual({ status: 'ownership' })
  })

  it('区分缺失原文、损坏原文以及超限文件', () => {
    const { scope, path } = publish()
    writeFileSync(path, '被修改的结果')
    expect(reconcileToolResult(directory, scope, reference)).toEqual({ status: 'integrity' })
    writeFileSync(path, Buffer.alloc(AGENT_RESULT_MAX_CHARS * 3 + 1))
    expect(reconcileToolResult(directory, scope, reference)).toEqual({ status: 'integrity' })
    rmSync(path)
    expect(reconcileToolResult(directory, scope, reference)).toEqual({ status: 'missing' })
  })

  it('拒绝经链接访问另一范围的授权目录', () => {
    const { scope, receipt } = publish()
    const otherScope = { ...scope, conversationId: 'linked-chat' }
    const linkedReceipt = agentToolResultReceiptPath(directory, otherScope, sourceHash)!
    symlinkSync(dirname(receipt), dirname(linkedReceipt), 'junction')
    expect(reconcileToolResult(directory, otherScope, { ...reference, conversationId: 'linked-chat' })).toEqual({ status: 'integrity' })
  })

  it('只为调用方提供的可达引用准备分支事务数据，并保留每项诊断', () => {
    const { scope } = publish()
    const unknownReference = { ...reference, uri: `agent-result://${'f'.repeat(64)}` }
    const result = prepareToolResultInheritance(directory, scope, [reference, unknownReference, reference])
    expect(result).toEqual([
      { status: 'verified', sourceHash, bytes: body },
      { status: 'ownership' },
      { status: 'verified', sourceHash, bytes: body },
    ])
    expect(result[2]).toBe(result[0])
  })
})
