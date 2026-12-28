import type { ArkUsageFailure } from '../../src/shared/ark-usage'

// Serialized into the isolated world of the Ark page. Keep this function self-contained.
export function readArkUsagePage() {
  const fail = (reason: ArkUsageFailure) => ({ reason })
  const text = (element: HTMLElement) =>
    element.innerText
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  const visible = (element: HTMLElement) =>
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === 'visible' &&
    !element.closest('[aria-hidden="true"]')
  if (!document.body) return fail('page-load')
  const body = text(document.body)
  const heading = /(?:Daily\s+and\s+hourly\s+usage|每日和每小时用量|每日\/小时用量统计)/i.exec(body)
  const usage = heading ? body.slice(heading.index + heading[0].length) : body
  const totalLabel = /(?:\bTotal\s*quota\s*used|已用总额度|总额度已用|总用量)/i
  if (!totalLabel.test(usage)) {
    return !heading &&
      Array.from(document.querySelectorAll<HTMLElement>('button,a,[role="button"]')).some(
        (element) => visible(element) && /^(sign in|log in|登录|请登录)$/i.test(text(element)),
      )
      ? { signIn: true as const }
      : fail('total-label')
  }
  const loadingTotal = Array.from(
    document.querySelectorAll<HTMLElement>('[aria-busy="true"]'),
  ).some(
    (element) =>
      element instanceof HTMLElement &&
      element.getClientRects().length &&
      totalLabel.test(text(element)),
  )
  if (loadingTotal) return fail('settling')
  // Read the rendered label/value pair, regardless of how the page divides it into elements.
  const pairs = new RegExp(
    totalLabel.source +
      String.raw`\s*[:：]?\s*((?:\d{1,3}(?:\s*,\s*\d{3})+|\d+)\s*\.\s*\d{2})\s*USD\b`,
    'gi',
  )
  const amounts = new Set(
    Array.from(usage.matchAll(pairs), (match) => match[1].replace(/\s+/g, '')),
  )
  if (amounts.size > 1) return fail('total-label')
  const [amount] = amounts
  if (!amount) return fail('amount')
  if (!/\bUTC\s*\+\s*0?8\b/i.test(body)) return fail('timezone')

  const elements = Array.from(document.querySelectorAll('body *')).filter(
    (element): element is HTMLElement => element instanceof HTMLElement,
  )
  const matchingLabels = (pattern: RegExp) => {
    const matches = elements.filter((element) => pattern.test(text(element)) && visible(element))
    return matches.filter(
      (element) => !matches.some((child) => child !== element && element.contains(child)),
    )
  }
  const readRanges = (scope: HTMLElement) => {
    const values = Array.from(scope.querySelectorAll('input'))
      .filter(visible)
      .map((input) => input.value.trim())
    const ranges = new Set(
      Array.from(
        [text(scope), ...values]
          .join(' ')
          .matchAll(/(\d{4}-\d{2}-\d{2})\s*[-–—−~至]\s*(\d{4}-\d{2}-\d{2})/g),
        (match) => match[1] + '/' + match[2],
      ),
    )
    const dates = values.filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))
    if (dates.length === 2) ranges.add(dates.join('/'))
    return ranges
  }
  const presets = matchingLabels(/^(Last\s+(?:7|30)\s+Days|(?:最近|近)\s*(?:7|30)\s*天)$/i)
  const pickerPresets = presets.filter((item) => item.closest('[class*="shortcut-trigger-"]'))
  const preset =
    pickerPresets.length === 1 ? pickerPresets[0] : presets.length === 1 ? presets[0] : undefined
  let dateRanges: Set<string> | undefined
  const title =
    heading &&
    Array.from(document.querySelectorAll<HTMLElement>('h1,h2,h3')).find(
      (element) => text(element) === heading[0] && visible(element),
    )
  const usageSection = (title && title.closest('section')) || document.body
  const dateControls = Array.from(
    usageSection.querySelectorAll<HTMLElement>(
      '[class*="datePicker-"],[class*="shortcut-trigger-"]',
    ),
  ).filter(
    (control) =>
      visible(control) &&
      (!title ||
        Boolean(title.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING)),
  )
  if (dateControls.length) {
    dateRanges = new Set(dateControls.flatMap((control) => [...readRanges(control)]))
  } else if (preset) {
    for (
      let scope = preset.parentElement;
      scope && scope !== document.body;
      scope = scope.parentElement
    ) {
      const ranges = readRanges(scope)
      if (ranges.size) {
        dateRanges = ranges
        break
      }
    }
  }
  dateRanges ??= readRanges(document.body)
  if (dateRanges.size !== 1) return fail('date-range')
  const [range] = dateRanges
  const [start, end] = range.split('/')
  return { start, end, amount, currency: 'USD' as const }
}

export function retryAfter(value: string | undefined, now: number) {
  const delay = value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? '') - now
  return now + (Number.isFinite(delay) ? Math.max(60_000, delay) : 60_000)
}
