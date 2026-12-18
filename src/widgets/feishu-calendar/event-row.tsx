import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Clock3, MapPin } from 'lucide-react'
import type { CalendarEvent } from '../../shared/feishu'
import { clockTime, eventDetailRange } from './presentation'

function hoverBridge(anchor: DOMRectReadOnly, detail: DOMRectReadOnly) {
  const sharedTop = Math.max(anchor.top, detail.top)
  const sharedBottom = Math.min(anchor.bottom, detail.bottom)
  if (sharedTop < sharedBottom && (anchor.right < detail.left || detail.right < anchor.left)) {
    const left = Math.min(anchor.right, detail.right)
    const right = Math.max(anchor.left, detail.left)
    return new DOMRect(left, sharedTop, right - left, sharedBottom - sharedTop)
  }

  const sharedLeft = Math.max(anchor.left, detail.left)
  const sharedRight = Math.min(anchor.right, detail.right)
  if (sharedLeft < sharedRight && (anchor.bottom < detail.top || detail.bottom < anchor.top)) {
    const top = Math.min(anchor.bottom, detail.bottom)
    const bottom = Math.max(anchor.top, detail.top)
    return new DOMRect(sharedLeft, top, sharedRight - sharedLeft, bottom - top)
  }

  return null
}

export function CalendarEventRow({
  event,
  day,
  tag,
  past,
}: {
  event: CalendarEvent
  day: Date
  tag: string
  past: boolean
}) {
  const id = useId()
  const row = useRef<HTMLButtonElement>(null)
  const tooltip = useRef<HTMLDivElement>(null)
  const retainedFocus = useRef(false)
  const selectingDetails = useRef(false)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ left: 0, top: 0 })
  const show = () => setOpen(true)
  useLayoutEffect(() => {
    const trigger = row.current
    const details = tooltip.current
    if (!open || !trigger || !details) return
    const anchor = trigger.getBoundingClientRect()
    const panel = details.getBoundingClientRect()
    const margin = 12
    let left = anchor.right + 8
    if (left + panel.width > window.innerWidth - margin) left = anchor.left - panel.width - 8
    let top = anchor.top + (anchor.height - panel.height) / 2
    if (left < margin) {
      left = anchor.left
      top = anchor.bottom + 8
      if (top + panel.height > window.innerHeight - margin) top = anchor.top - panel.height - 8
    }
    const placed = {
      left: Math.max(margin, Math.min(left, window.innerWidth - panel.width - margin)),
      top: Math.max(margin, Math.min(top, window.innerHeight - panel.height - margin)),
    }
    setPosition(placed)
    const bridge = hoverBridge(
      anchor,
      new DOMRect(placed.left, placed.top, panel.width, panel.height),
    )
    let crossingBridge = false
    const dismiss = () => {
      selectingDetails.current = false
      setOpen(false)
    }
    const contains = (target: EventTarget | null) =>
      target instanceof Node && (trigger.contains(target) || details.contains(target))
    const followPointer = (target: EventTarget | null, x: number, y: number) => {
      crossingBridge =
        target !== null &&
        bridge !== null &&
        x >= bridge.left &&
        x < bridge.right &&
        y >= bridge.top &&
        y < bridge.bottom
      if (!crossingBridge && !contains(target)) dismiss()
    }
    const onMouseOut = (e: MouseEvent) => {
      if (!selectingDetails.current && (crossingBridge || contains(e.target)))
        followPointer(e.relatedTarget, e.clientX, e.clientY)
    }
    const onMouseMove = (e: MouseEvent) => {
      // Follow movement across the gap without placing an element over nearby controls.
      if (crossingBridge && !selectingDetails.current) followPointer(e.target, e.clientX, e.clientY)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss()
    }
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || !details.contains(e.target)) dismiss()
    }
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && details.contains(e.target)) {
        selectingDetails.current = e.button === 0
      } else if (!contains(e.target)) {
        dismiss()
      }
    }
    const onPointerUp = (e: PointerEvent) => {
      if (!selectingDetails.current) return
      selectingDetails.current = false
      if (contains(e.target)) return
      const selection = details.ownerDocument.getSelection()
      if (selection && !selection.isCollapsed && details.contains(selection.anchorNode)) {
        // Keep an out-of-bounds drag selection available to copy until the pointer moves again.
        crossingBridge = true
      } else {
        followPointer(e.target, e.clientX, e.clientY)
      }
    }
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('mouseout', onMouseOut)
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', dismiss)
    return () => {
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('mouseout', onMouseOut)
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', dismiss)
    }
  }, [open, event])
  const highlight = tag === 'ONGOING' ? 'is-ongoing' : tag === 'NEXT' ? 'is-next' : ''
  return (
    <>
      <button
        ref={row}
        type="button"
        className={`calendar-event ${highlight} ${past ? 'is-past' : ''}`}
        aria-describedby={open ? id : undefined}
        // Scrolling a row under a stationary pointer should not reopen its tooltip.
        onMouseMove={show}
        onFocus={(focusEvent) => {
          const restored = retainedFocus.current
          retainedFocus.current = false
          if (!restored && focusEvent.currentTarget.matches(':focus-visible')) show()
        }}
        onBlur={(focusEvent) => {
          // When the window blurs, Chromium retains this button as the active element.
          retainedFocus.current = focusEvent.currentTarget === document.activeElement
          if (!selectingDetails.current) setOpen(false)
        }}
        onClick={show}
      >
        <time>
          {event.allDay ? '全天' : event.start < day.getTime() ? '跨天' : clockTime(event.start)}
        </time>
        <span className="calendar-event-title">{event.title}</span>
        {tag && <span className="calendar-event-tag">{tag}</span>}
      </button>
      {open &&
        createPortal(
          <div
            ref={tooltip}
            id={id}
            role="tooltip"
            className="calendar-event-details"
            style={position}
          >
            <span className="calendar-detail-kicker">日程详情</span>
            <strong>{event.title}</strong>
            <div className="calendar-detail-line">
              <Clock3 size={15} aria-hidden="true" />
              <div>
                <span>时间</span>
                <p>{eventDetailRange(event)}</p>
              </div>
            </div>
            <div className="calendar-detail-line">
              <MapPin size={15} aria-hidden="true" />
              <div>
                <span>会议室</span>
                {event.rooms?.length ? (
                  event.rooms.map((room) => <p key={room}>{room}</p>)
                ) : (
                  <p className="calendar-detail-empty">飞书未提供会议室信息</p>
                )}
                {event.location && <p>地点：{event.location}</p>}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
