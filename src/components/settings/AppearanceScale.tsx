import { useTranslation } from '../../hooks/useTranslation'
import { FONT_MIN, FONT_MAX } from '../../stores/editor-prefs-store'
import { useThemeStore, ZOOM_MIN, ZOOM_MAX, ZOOM_STEP } from '../../stores/theme-store'

// 界面用整数百分比显示，避免拖动时把浮点误差读给屏幕阅读器。
export function AppearanceScale({ size, onSize }: { size: number; onSize: (value: number) => void }) {
  const { t } = useTranslation()
  const zoom = useThemeStore(s => s.zoom)
  const setZoom = useThemeStore(s => s.setZoom)
  return (
    <div className="grid gap-3 text-xs">
      <label className="grid gap-1">
        <span className="flex justify-between gap-2">{t('setup.font')} <b>{size + 'px'}</b></span>
        <input type="range" className="w-full min-w-0" min={FONT_MIN} max={FONT_MAX}
          value={size} aria-label={t('setup.font')} onChange={e => onSize(e.target.valueAsNumber)} />
      </label>
      <label className="grid gap-1">
        <span className="flex justify-between gap-2">{t('setup.scale')} <b>{Math.round(zoom * 100)}%</b></span>
        <input type="range" className="w-full min-w-0" min={ZOOM_MIN * 100} max={ZOOM_MAX * 100}
          step={ZOOM_STEP * 100} value={Math.round(zoom * 100)} aria-label={t('setup.scale')}
          aria-valuetext={Math.round(zoom * 100) + '%'} onChange={e => setZoom(e.target.valueAsNumber / 100)} />
      </label>
    </div>
  )
}
