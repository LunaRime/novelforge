import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BookOpen, Layers, Moon, NotebookPen, Sparkles, Sun } from 'lucide-react'
import icon from '../../../build/icon.png'
import { switchLocale, useTranslation } from '../../hooks/useTranslation'
import { LOCALE_LABELS, SUPPORTED_LOCALES } from '../../shared/locale'
import { useThemeStore } from '../../stores/theme-store'
import { useEditorPrefsStore } from '../../stores/editor-prefs-store'
import { AppearanceScale } from '../settings/AppearanceScale'
import { Dialog, DialogContent, DialogTitle } from '../ui/Dialog'
import { OptionCards } from '../ui/ChoiceControls'
import { Button } from '../ui/Button'
import './first-launch.css'

const key = 'threadwren-setup'
function needsSetup() {
  // 命令行直达项目、升级用户与中途退出的首次引导分别处理。
  const params = new URLSearchParams(location.search)
  if (['project', 'devconsole', 'instance'].some(name => params.has(name))) return false
  try {
    const status = localStorage.getItem(key)
    if (status) return status === 'pending'
    return !['vela-theme', 'novelforge-locale', 'vela-first-run', 'novelforge:editor-prefs']
      .some(name => localStorage.getItem(name) !== null)
  } catch { return false }
}

export default function FirstLaunch({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(needsSetup)
  // 引导关闭后再挂载工作台，防止全局快捷键和自动恢复抢焦点。
  return open ? <Setup onDone={() => setOpen(false)} /> : children
}

function Setup({ onDone }: { onDone: () => void }) {
  const { t, locale } = useTranslation()
  const [step, setStep] = useState(0)
  const title = useRef<HTMLHeadingElement>(null)
  const theme = useThemeStore(s => s.theme)
  const size = useEditorPrefsStore(s => s.proseFontSize)
  useLayoutEffect(() => {
    try { localStorage.setItem(key, 'pending') } catch { onDone(); return }
    useThemeStore.getState().initTheme()
  }, [onDone])
  useLayoutEffect(() => { title.current?.focus() }, [step])
  function finish() {
    try { localStorage.setItem(key, 'done') } catch { /* 存储不可写时仍允许进入工作台。 */ }
    onDone()
  }
  return (
    <div className="nf-launch">
      <Dialog open onOpenChange={value => { if (!value) finish() }}>
        <DialogContent className="nf-setup" data-setup={step} preventOutsideClose hideCloseButton
          aria-describedby={undefined} onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus() }}>
          <header>
            <img src={icon} width={40} height={40} alt="" />
            <strong>Threadwren</strong>
            <span>{step + 1} / 3</span>
          </header>
          <DialogTitle tabIndex={-1} ref={title} className="outline-none">
            {t(step === 0 ? 'setup.language' : step === 1 ? 'setup.personal' : 'setup.intro')}
          </DialogTitle>
          {step === 0 && <OptionCards className="nf-languages" value={locale} onChange={switchLocale}
            items={SUPPORTED_LOCALES.map(value => ({ value, label: <span lang={value}>{LOCALE_LABELS[value]}</span> }))} />}
          {step === 1 && <>
            <OptionCards fill value={theme} onChange={useThemeStore.getState().setTheme} items={[
              { value: 'light', label: t('theme.light'), icon: <Sun size={16} /> },
              { value: 'paper', label: t('theme.paper'), icon: <BookOpen size={16} /> },
              { value: 'dark', label: t('theme.dark'), icon: <Moon size={16} /> },
            ]} />
            <p className="nf-sample" style={{ fontSize: size }}>{t('setup.sample')}</p>
            <AppearanceScale size={size} onSize={useEditorPrefsStore.getState().setProseFontSize} />
          </>}
          {step === 2 && <ul>
            {([
              [NotebookPen, 'setup.outline', 'setup.outlineBody'],
              [Layers, 'setup.memory', 'setup.memoryBody'],
              [Sparkles, 'setup.ai', 'setup.aiBody'],
            ] as const).map(([Icon, name, body]) => (
              <li key={name}><Icon size={19} /><div><b>{t(name)}</b><p>{t(body)}</p></div></li>
            ))}
          </ul>}
          <footer>
            <Button variant="ghost" onClick={() => step ? setStep(step - 1) : finish()}>
              {t(step ? 'setup.back' : 'setup.skip')}
            </Button>
            <Button onClick={() => step === 2 ? finish() : setStep(step + 1)}>
              {t(step === 2 ? 'setup.finish' : 'setup.next')}
            </Button>
          </footer>
        </DialogContent>
      </Dialog>
    </div>
  )
}
