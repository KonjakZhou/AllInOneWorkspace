import type { ArkUsagePoint, ArkUsageQuery, ArkUsageRange } from '../../src/shared/ark-usage'

// Runs inside the authenticated Ark page and returns only the visible chart's numeric series.
export function readArkUsageChart(
  query: ArkUsageQuery,
  range: ArkUsageRange,
  rangeMatches: boolean,
  canAdjust: boolean,
  maxPoints: number,
) {
  type Axis = { data?: unknown[] }
  type Series = { stack?: string; data?: unknown[] }
  type Chart = { getDom: () => HTMLElement; getOption: () => { xAxis?: Axis[]; series?: Series[] } }
  type Fiber = { return?: Fiber; stateNode?: { getEchartsInstance?: () => Chart } }

  const label = (element: HTMLElement) => element.innerText.replace(/\s+/g, ' ').trim()
  const visible = (element: HTMLElement) =>
    element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible'
  const heading = Array.from(document.querySelectorAll<HTMLElement>('h1,h2,h3')).find((element) =>
    /^(Daily and hourly usage|每日和每小时用量|每日\/小时用量统计)$/i.test(label(element)),
  )
  const scope = heading?.closest('section') ?? document.body

  if (!rangeMatches) {
    if (!canAdjust) return null
    const matches = new RegExp(
      `^(?:(?:Last|Past) ${query.days} Days|(?:最近|近)\\s*${query.days}\\s*天${query.days === 1 ? '|Today|今天|今日' : ''})$`,
      'i',
    )
    const popup = Array.from(
      document.querySelectorAll<HTMLElement>('[class*="usageDatePopup-"]'),
    ).find(visible)
    const options = Array.from(
      popup?.querySelectorAll<HTMLElement>(
        'button,[role="option"],[role="menuitem"],[class*="shortcut"]',
      ) ?? [],
    )
    const option = options.find(
      (element) =>
        visible(element) &&
        !element.closest('[class*="shortcut-trigger-"]') &&
        matches.test(label(element)),
    )
    const picker = scope.querySelector<HTMLElement>(
      '[class*="shortcut-trigger-"], [class*="datePicker-"] [role="button"], [class*="datePicker-"] [class$="-picker-range"]',
    )
    if (option) option.click()
    else if (!popup && picker && visible(picker)) picker.click()
    else if (popup) {
      // The desktop range picker renders two adjacent calendar months with day-number cells.
      const phase = popup.dataset.workspaceRange
      if (phase === 'done') return null
      const date = phase === 'end' ? range.end : range.start
      const [year, month, day] = date.split('-').map(Number)
      const headers = Array.from(
        popup.querySelectorAll<HTMLElement>('[class$="-picker-header"]'),
      ).filter(visible)
      const months = [
        'jan',
        'feb',
        'mar',
        'apr',
        'may',
        'jun',
        'jul',
        'aug',
        'sep',
        'oct',
        'nov',
        'dec',
      ]
      const panels = headers.flatMap((header) => {
        const labels = Array.from(
          header.querySelectorAll<HTMLElement>('[class$="-header-label"]'),
          label,
        )
        const yearLabel = labels.find((text) => /^\d{4}\D*$/.test(text))
        const monthLabel = labels.find((text) => text !== yearLabel)
        const panelMonth =
          monthLabel &&
          (Number(/^\d{1,2}/.exec(monthLabel)?.[0]) ||
            months.indexOf(monthLabel.slice(0, 3).toLowerCase()) + 1)
        if (!yearLabel || !panelMonth) return []
        return [{ header, month: parseInt(yearLabel, 10) * 12 + panelMonth }]
      })
      const target = year * 12 + month
      const panel = panels.find((panel) => panel.month === target)
      if (panel) {
        const cell = Array.from(
          panel.header.parentElement?.querySelectorAll<HTMLElement>(
            '[class*="-cell-in-view"]:not([class*="-cell-disabled"])',
          ) ?? [],
        ).find((item) => visible(item) && label(item) === String(day))
        if (!cell) return null
        popup.dataset.workspaceRange = phase === 'end' ? 'done' : 'end'
        cell.click()
      } else {
        const edge = target < (panels[0]?.month ?? 0) ? panels[0] : panels.at(-1)
        const icons = edge?.header.querySelectorAll<HTMLElement>(
          '[class$="-header-icon"]:not([class*="-header-icon-hidden"])',
        )
        // On the left panel, single-month back follows year back. On the right it comes first.
        const direction = edge && target < edge.month ? 1 : 0
        const navigation = icons?.[direction]
        if (!navigation || !visible(navigation)) return null
        navigation.click()
      }
    } else return null
    return 'adjusted'
  }

  const unitPattern = query.interval === 'day' ? /^(Day|日|天)$/i : /^(Hour|小时)$/i
  const unit = Array.from(scope.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).find(
    (element) => visible(element) && unitPattern.test(label(element)),
  )
  if (unit?.getAttribute('aria-pressed') === 'false') {
    if (canAdjust) unit.click()
    return 'adjusted'
  }

  for (const element of scope.querySelectorAll<HTMLElement>('[_echarts_instance_]')) {
    if (!visible(element)) continue
    const key = Object.keys(element).find((name) => name.startsWith('__reactFiber$'))
    if (!key) continue
    let fiber = (element as unknown as Record<string, Fiber>)[key]
    for (let depth = 0; fiber && depth < 16; depth++) {
      const chart = fiber.stateNode?.getEchartsInstance?.()
      if (chart?.getDom() === element) {
        const option = chart.getOption()
        const keys = option.xAxis?.[0]?.data
        const series = option.series?.filter((item) => item.stack === 'usage-amount')
        if (
          keys?.length &&
          keys.length <= maxPoints &&
          series?.length === 2 &&
          series.every((item) => item.data?.length === keys.length)
        ) {
          const values = series.map((item) =>
            item.data!.map((point) =>
              point && typeof point === 'object' ? (point as { value?: unknown }).value : point,
            ),
          )
          return keys.map((time, index) => {
            const [base, extra] = values.map((line) => line[index])
            return typeof base === 'number' && typeof extra === 'number' && base >= 0 && extra >= 0
              ? { time, amount: base + extra }
              : null
          })
        }
        break
      }
      fiber = fiber.return!
    }
  }
  return null
}

const totalFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

export function summarizeArkUsage(
  value: unknown,
  range: ArkUsageRange,
  interval: ArkUsageQuery['interval'],
): { points: ArkUsagePoint[]; amount: string } | undefined {
  const day = 86_400_000
  const first = Date.parse(range.start + 'T00:00:00Z')
  const end = Date.parse(range.end + 'T00:00:00Z')
  const step = interval === 'hour' ? 3_600_000 : day
  const expectedCount = (end - first + day) / step
  if (!Array.isArray(value) || expectedCount < 1 || value.length !== expectedCount) return

  const points: ArkUsagePoint[] = []
  let total = 0
  for (let index = 0; index < value.length; index++) {
    const row = value[index]
    const time = new Date(first + index * step).toISOString().slice(0, 13).replace('T', '-')
    if (
      !row ||
      row.time !== time ||
      typeof row.amount !== 'number' ||
      !Number.isFinite(row.amount) ||
      row.amount < 0
    )
      return
    points.push({ time, amount: row.amount })
    total += row.amount
  }
  if (Number.isFinite(total)) return { points, amount: totalFormat.format(total) }
}
