import { _electron } from 'playwright'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// 生产构建实窗回放。用临时用户目录和空项目，不读取作者的项目或语言设置。
const root = mkdtempSync(join(tmpdir(), 'nf-locale-'))
const project = join(root, 'book')
const home = join(root, 'home')
const roaming = join(home, 'AppData', 'Roaming')
const local = join(home, 'AppData', 'Local')
for (const dir of [project, roaming, local]) mkdirSync(dir, { recursive: true })
const app = await _electron.launch({
  args: [process.cwd(), '--user-data-dir=' + join(root, 'profile'), '--disable-gpu'],
  env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, VITE_DEV_SERVER_URL: '' },
  timeout: 30000,
})

const cases = [
  ['en-US', 'No chapter data', 'Version history', 'Select a skill file', '编辑器', 'Interface Language'],
  ['ru-RU', 'Нет данных о главах', 'История версий', 'Выберите файл навыка', 'Editor', 'Язык интерфейса'],
  ['zh-CN', '暂无章节数据', '版本历史', '选择技能文件', 'Редактор', '界面语言'],
]
const samples = []
try {
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, project)
  const page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  // 在真实首启流程验证即时换语言、返回、个性化和重启。
  const setup = page.locator('[data-setup]')
  await setup.getByText('English', { exact: true }).click()
  await setup.getByRole('button', { name: 'Continue' }).click()
  await setup.getByRole('button', { name: 'Back' }).click()
  await setup.getByText('中文', { exact: true }).click()
  await setup.getByRole('button', { name: '下一步' }).click()
  await setup.getByRole('button', { name: '黑夜' }).click()
  await setup.getByRole('slider').first().press('End')
  await setup.getByRole('button', { name: '下一步' }).click()
  assert.equal(await setup.locator('a').count(), 0)
  await setup.getByRole('button', { name: '进入写作台' }).click()
  await page.waitForSelector('[data-workbench]')
  await page.reload()
  await page.waitForSelector('[data-workbench]')
  assert(await page.locator('html.dark').count())
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('novelforge:editor-prefs')).state.proseFontSize), 28)
  await page.getByRole('button', { name: '打开项目', exact: true }).first().click()
  await page.getByText('主线', { exact: true }).last().click()
  await page.getByText('暂无章节数据', { exact: true }).first().waitFor()
  // 拦住系统选取器，在主进程核对它实际收到的标题，不触碰任何文件。
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async (_win, options) => {
      globalThis.fixtureTitle = options.title
      return { canceled: true, filePaths: [] }
    }
  })
  const runs = process.argv.includes('--bench') ? 10 : 1
  for (let i = 0; i < runs; i++) {
    for (const [lang, empty, label, file, section, language] of cases) {
      await page.keyboard.press('ControlOrMeta+,')
      const modal = page.getByRole('dialog').first()
      await modal.getByRole('button', { name: new RegExp(section) }).first().click()
      await modal.locator('[role=combobox][aria-label]').filter({ hasText: /zh-CN|en-US|ru-RU/ }).first().click()
      const option = page.getByRole('option', { name: new RegExp(lang) })
      await option.waitFor()
      const begin = Date.now()
      await option.click()
      await page.getByText(empty, { exact: true }).first().waitFor({ state: 'attached' })
      await modal.getByRole('combobox', { name: language, exact: true }).waitFor()
      await page.evaluate(() => window.desktopAPI.invoke('dialog:select-skill-file'))
      assert.equal(await app.evaluate(() => globalThis.fixtureTitle), file)
      const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map(item => item.label) ?? [])
      if (process.platform === 'darwin') {
        const names = { 'zh-CN': ['文件', '帮助'], 'en-US': ['File', 'Help'], 'ru-RU': ['Файл', 'Справка'] }
        for (const name of names[lang]) assert(menu.includes(name))
      } else assert.deepEqual(menu, [])
      const ms = Date.now() - begin
      await page.keyboard.press('Escape')
      await modal.waitFor({ state: 'hidden' })
      await page.getByRole('tab', { name: label, exact: true }).waitFor()
      await page.getByText(empty, { exact: true }).first().waitFor()
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      samples.push({ lang, ms })
    }
  }
  // 小视口依次访问三个区域，切换期间保留原本的编辑器节点。
  const win = await app.browserWindow(page)
  await win.evaluate(w => {
    if (w.isMaximized()) w.unmaximize()
    w.setMinimumSize(320, 480)
    w.setSize(390, 760)
  })
  const editor = await page.locator('#main-editor-area').elementHandle()
  for (const [index, region] of [[0, 'sidebar'], [2, 'ai'], [1, 'editor']]) {
    await page.locator('.nf-region-switch button').nth(index).click()
    const panel = page.locator('[data-region="' + region + '"]')
    await panel.waitFor()
    assert(await panel.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1))
  }
  assert(await editor.evaluate(el => el.isConnected))
  console.log(JSON.stringify(samples))
} finally {
  await app.close()
}
