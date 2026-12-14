import { beforeEach, expect, it, vi } from 'vitest'
import { atomCatalog, connectWordPress, extendCatalog, sourceText } from './publication-adapters'
import { readSource } from './publication-network'
import { authorPortal, domesticCatalog } from './publication-domestic'

vi.mock('./publication-network', async original => ({ ...await original<typeof import('./publication-network')>(), readSource: vi.fn() }))
const response = (data: unknown, pages = 1) => ({ text: JSON.stringify(data), pages, validators: { etag: undefined, modified: undefined } })
const read = vi.mocked(readSource)
beforeEach(() => { read.mockReset() })

it('授权分类分页按文章 ID 对应章节，保留中文分段，拒绝跨账户和预览后变更', async () => {
  read.mockResolvedValueOnce(response({ id: 8, name: '作者' })).mockResolvedValueOnce(response({ id: 9, name: '作品' }))
  const client = await connectWordPress({ address: 'https://example.org', username: 'author', password: 'fixture', category: 9 })
  const post = { id: 31, title: { rendered: '江湖' }, author: 8, categories: [9], status: 'publish', modified_gmt: 'v1',
    content: { protected: false, rendered: '<p>　　风起</p><script>坏</script><p>船来<br>人散<img src="/x"></p>' } }
  read.mockResolvedValueOnce(response([post], 2)).mockResolvedValueOnce(response([{ ...post, id: 33 }], 2))
  const first = extendCatalog({ book: client.book, page: 0, pages: 0, chapters: [] }, await client.page(1))
  const all = extendCatalog(first, await client.page(2))
  expect(all.chapters.map(c => c.id)).toEqual(['31', '33'])
  expect(read.mock.calls[3][0].searchParams.get('page')).toBe('2')
  read.mockResolvedValueOnce(response([{ ...post, id: 33 }, post]))
  const result = await client.download(all.chapters)
  expect(result[0].clean).toBe('　　风起\n船来\n人散')
  expect(read.mock.calls[4][0].searchParams.get('include')).toBe('31,33')
  expect(JSON.stringify(all)).not.toContain('Basic')
  for (const change of [{ author: 9 }, { categories: [2] }, { modified_gmt: 'v2' }]) {
    read.mockResolvedValueOnce(response([{ ...post, ...change }]))
    await expect(client.download([all.chapters[0]])).rejects.toThrow('identity')
  }
})

it('Atom 仅内嵌全文可拉取，外部资源、跳转和摘要不变成正文', async () => {
  const values = ['<summary>摘要</summary>', '<content src="https://example.org/x"/>', '<content type="html">&lt;p&gt;甲&amp;amp;乙&lt;/p&gt;</content>']
  const text = '<feed xmlns="http://www.w3.org/2005/Atom"><id>book</id><title>书</title>' + values.map((v,i) =>
    '<entry><id>' + i + '</id><title>章</title><updated>2026-01-01T00:00:00Z</updated>' + v + '</entry>').join('') + '</feed>'
  read.mockResolvedValueOnce({ ...response(null), text })
  const { catalog, bodies } = await atomCatalog('https://example.org/atom', 's', 'book')
  expect(catalog.chapters.map(c => c.available)).toEqual([false, false, true])
  expect(sourceText(bodies.get('2')!.raw, true).clean).toBe('甲&乙')
  expect(read).toHaveBeenCalledTimes(1)
})

it('番茄与阅文同号隔离，长编号不丢精度，不请求平台、不允许任意外链或重号', () => {
  const data = { type: 'manual', title: '江湖', author: '笔名', status: 'published',
    chapters: [{ number: 7, title: '渡口', content: '甲\r\n乙' }] } as const
  const fan = domesticCatalog({ ...data, site: 'fanqie', work: 'https://fanqienovel.com/page/7777777777777777777', chapters: [...data.chapters] })
  const yue = domesticCatalog({ ...data, site: 'yuewen', work: '7777777777777777777', chapters: [...data.chapters] })
  expect(fan.catalog.book.work).toBe('7777777777777777777')
  expect(fan.catalog.book.key).not.toBe(yue.catalog.book.key)
  expect(fan.texts.get('7')?.clean).toBe('甲\n乙')
  expect(authorPortal('yuewen')).toMatch(/^https:\/\/www\.yuewen\.com\//)
  expect(() => domesticCatalog({ ...data, site: 'fanqie', work: 'https://example.org', chapters: [...data.chapters] })).toThrow()
  expect(() => domesticCatalog({ ...data, site: 'fanqie', work: '123', chapters: [...data.chapters, ...data.chapters] })).toThrow()
  expect(read).not.toHaveBeenCalled()
})

it('投稿必须有对应权限，按原文、账号、分类、文章号和操作标识核实回执', async () => {
  const input = { address: 'https://example.org', username: 'author', password: 'fixture', category: 9 }
  const user = { id: 8, name: '作者', capabilities: { edit_posts: true } }
  read.mockResolvedValueOnce(response(user))
  await expect(connectWordPress(input, 'publish')).rejects.toThrow('permission')
  read.mockResolvedValueOnce(response(user)).mockResolvedValueOnce(response({ id: 9, name: '作品' }))
  const client = await connectWordPress(input, 'pending')
  const post = { id: 10, author: 8, categories: [9], title: { raw: '江湖' }, content: { raw: '风' }, slug: 'nf-1', status: 'pending' }
  const expected = { title: '江湖', slug: 'nf-1', hash: (await import('./publication-shelf')).digest('风') }
  read.mockResolvedValueOnce(response(post))
  expect(await client.article(expected, undefined, { text: '风', beforeSend: vi.fn() })).toEqual({ remote: 10, state: 'pending' })
  expect(JSON.parse(read.mock.calls[3][2]?.json ?? '{}')).toMatchObject({ author: 8, status: 'pending', categories: [9] })
  for (const change of [{ id: 11 }, { author: 9 }, { categories: [1] }, { slug: 'other' }, { content: { raw: '雨' } }]) {
    read.mockResolvedValueOnce(response({ ...post, ...change }))
    await expect(client.article(expected, 10)).rejects.toThrow('identity')
  }
})

it('封面上传绑定作者、格式与文章特色图像，拒绝错图和无媒体权限账号', async () => {
  const input = { address: 'https://example.org', username: 'writer', password: 'fixture', category: 9 }
  for (const upload_files of [false, true]) {
    read.mockResolvedValueOnce(response({ id: 8, name: '作者', capabilities: { edit_posts: true, upload_files } }))
      .mockResolvedValueOnce(response({ id: 9, name: '作品' }))
    const client = await connectWordPress(input, 'draft')
    const cover = Buffer.from('fixture')
    if (!upload_files) {
      await expect(client.uploadCover(cover, 'jpeg', vi.fn())).rejects.toThrow('permission')
      continue
    }
    read.mockResolvedValueOnce(response({ id: 11, author: 8, mime_type: 'image/jpeg' }))
    expect(await client.uploadCover(cover, 'jpeg', vi.fn())).toBe(11)
    expect(read.mock.calls.at(-1)?.[0].pathname).toBe('/wp-json/wp/v2/media')
    const expected = { title: '渡口', hash: (await import('./publication-shelf')).digest('风'), slug: 'nf-1', mediaId: 11 }
    const article = { id: 31, author: 8, categories: [9], status: 'draft', title: { raw: '渡口' }, content: { raw: '风' }, slug: 'nf-1' }
    read.mockResolvedValueOnce(response({ ...article, featured_media: 12 }))
    await expect(client.article(expected, 31)).rejects.toThrow('identity')
    read.mockResolvedValueOnce(response({ ...article, featured_media: 11 }))
    expect((await client.article(expected, undefined, { text: '风', beforeSend: vi.fn() })).remote).toBe(31)
    expect(JSON.parse(read.mock.calls.at(-1)?.[2]?.json ?? '{}').featured_media).toBe(11)
  }
})
