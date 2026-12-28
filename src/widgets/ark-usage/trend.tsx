import { useEffect, useRef, useState } from 'react'
import type { ArkUsagePoint, ArkUsageQuery } from '../../shared/ark-usage'

const width = 300
const height = 62
const inset = 6
const dateLabelHalfWidth = 18
const amountPrecision = { minimumFractionDigits: 2, maximumFractionDigits: 2 }
const valueFormat = new Intl.NumberFormat('en-US', amountPrecision)
const tickFormat = new Intl.NumberFormat('en-US', {
  ...amountPrecision,
  notation: 'compact',
})

function axisStep(peak: number) {
  const target = Math.max(0.005, peak / 2)
  const magnitude = 10 ** Math.floor(Math.log10(target))
  const multiple = [1, 2, 2.5, 5, 10].find((value) => value * magnitude >= target) ?? 10
  return multiple * magnitude
}

function dateLabel(time: string, withHour = false) {
  const day = time.slice(5, 10).replace('-', '/')
  return withHour ? `${day} ${time.slice(11)}:00` : day
}

// Keys already represent UTC+8 wall time. Compute the weekday from the date alone.
function isMonday(time: string) {
  return new Date(time.slice(0, 10)).getUTCDay() === 1
}

export function ArkUsageTrend({
  points,
  interval,
}: {
  points: ArkUsagePoint[]
  interval: ArkUsageQuery['interval']
}) {
  const [selectedIndex, setSelected] = useState<number>()
  const [plotWidth, setPlotWidth] = useState(0)
  const plot = useRef<SVGSVGElement>(null)
  useEffect(() => {
    if (!plot.current) return
    const observer = new ResizeObserver(([entry]) => setPlotWidth(entry.contentRect.width))
    observer.observe(plot.current)
    return () => observer.disconnect()
  }, [])

  const hourly = interval === 'hour'
  const last = points.length - 1
  const step = axisStep(Math.max(...points.map(({ amount }) => amount)))
  const ticks = [2 * step, step, 0]
  const boundaryX = (index: number) => (index / points.length) * width
  const x = (index: number) => boundaryX(index + 0.5)
  const y = (amount: number) => height - inset - (amount / ticks[0]) * (height - 2 * inset)
  const selected = selectedIndex === undefined ? undefined : points[selectedIndex]
  const unitsPerPixel = width / (plotWidth || width)
  const slotWidth = width / points.length
  const barWidth = Math.min(
    32 * unitsPerPixel,
    slotWidth * (hourly && slotWidth < 2 * unitsPerPixel ? 0.92 : 0.58),
  )
  const base = y(0)
  const boundaries = points.flatMap(({ time }, index) =>
    index && (hourly ? time.endsWith('-00') : isMonday(time)) ? [index] : [],
  )
  const groups = [0, ...boundaries, points.length]
  const centerOf = (start: number, end: number) => (start + end) / 2 / points.length
  const positionOf = (center: number) =>
    Math.min(plotWidth - dateLabelHalfWidth, Math.max(dateLabelHalfWidth, center * plotWidth))
  const labels: { center: number; text: string }[] = []
  function addInteriorLabel(start: number, end: number) {
    const center = centerOf(start, end)
    const position = center * plotWidth
    if (position < dateLabelHalfWidth || position > plotWidth - dateLabelHalfWidth) return
    if (
      labels.some((label) => Math.abs(positionOf(label.center) - position) < 2 * dateLabelHalfWidth)
    )
      return
    labels.push({ center, text: dateLabel(points[start].time) })
  }
  // Reserve the endpoints first; only interior ticks are filtered for space.
  if (hourly && groups.length === 2) {
    labels.push(
      { center: centerOf(0, 1), text: `${points[0].time.slice(11)}:00` },
      { center: centerOf(last, last + 1), text: `${points[last].time.slice(11)}:00` },
    )
  } else {
    const lastStart = hourly ? groups[groups.length - 2] : last
    labels.push({ center: centerOf(0, hourly ? groups[1] : 1), text: dateLabel(points[0].time) })
    if (last > 0) {
      labels.push({
        center: centerOf(lastStart, last + 1),
        text: dateLabel(points[last].time),
      })
    }
    if (hourly) {
      groups.slice(1, -2).forEach((start, index) => addInteriorLabel(start, groups[index + 2]))
    } else {
      boundaries.forEach((index) => {
        if (index < last) addInteriorLabel(index, index + 1)
      })
    }
  }
  labels.sort((first, second) => first.center - second.center)

  return (
    <figure className="ark-usage-trend" aria-label="总用量趋势">
      <div className="ark-usage-trend-caption">
        <span>{hourly ? '每小时' : '每日'}用量 · USD</span>
        {selected && (
          <output>
            {dateLabel(selected.time, interval === 'hour')} · {valueFormat.format(selected.amount)}{' '}
            USD
          </output>
        )}
      </div>
      <div className="ark-usage-trend-plot">
        <div className="ark-usage-trend-axis" aria-label="纵轴刻度（USD）">
          {ticks.map((tick) => (
            <span key={tick}>{tickFormat.format(tick)}</span>
          ))}
        </div>
        <svg
          ref={plot}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={hourly ? '按小时统计的总用量柱状图' : '按日统计的总用量柱状图'}
          tabIndex={0}
          onPointerMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect()
            setSelected(
              Math.min(
                last,
                Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * points.length)),
              ),
            )
          }}
          onPointerLeave={() => setSelected(undefined)}
          onBlur={() => setSelected(undefined)}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            setSelected((index) =>
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? last
                  : Math.min(
                      last,
                      Math.max(0, (index ?? 0) + (event.key === 'ArrowLeft' ? -1 : 1)),
                    ),
            )
          }}
        >
          {groups
            .slice(0, -1)
            .map(
              (start, index) =>
                index % 2 === 0 && (
                  <rect
                    key={start}
                    className="ark-usage-trend-band"
                    x={boundaryX(start)}
                    y={y(ticks[0])}
                    width={boundaryX(groups[index + 1]) - boundaryX(start)}
                    height={y(0) - y(ticks[0])}
                  />
                ),
            )}
          {boundaries.map((index) => (
            <line
              key={index}
              className="ark-usage-trend-divider"
              x1={boundaryX(index)}
              x2={boundaryX(index)}
              y1={y(ticks[0])}
              y2={y(0)}
            />
          ))}
          {ticks.map((tick) => (
            <line key={tick} x1={0} x2={width} y1={y(tick)} y2={y(tick)} />
          ))}
          <line x1={0} x2={0} y1={y(ticks[0])} y2={y(0)} className="ark-usage-trend-axis-line" />
          {points.map(({ time, amount }, index) => {
            if (amount === 0) return null
            const top = y(amount)
            const left = x(index) - barWidth / 2
            const right = left + barWidth
            const radiusX = Math.min(
              5 * unitsPerPixel,
              barWidth * 0.45,
              (base - top) * unitsPerPixel * 0.6,
            )
            const radiusY = radiusX / unitsPerPixel
            return (
              <path
                key={time}
                className="ark-usage-trend-bar"
                data-selected={index === selectedIndex || undefined}
                d={`M ${left} ${base} V ${top + radiusY} Q ${left} ${top} ${left + radiusX} ${top} H ${right - radiusX} Q ${right} ${top} ${right} ${top + radiusY} V ${base} Z`}
              />
            )
          })}
        </svg>
      </div>
      <figcaption className="ark-usage-trend-dates">
        {labels.map(({ center, text }) => (
          <span
            key={center}
            className="ark-usage-trend-date-tick"
            style={{
              left: `clamp(${dateLabelHalfWidth}px, ${center * 100}%, calc(100% - ${dateLabelHalfWidth}px))`,
            }}
          >
            {text}
          </span>
        ))}
      </figcaption>
    </figure>
  )
}
