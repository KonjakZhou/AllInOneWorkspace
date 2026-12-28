import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { arkUsagePeriod, arkUsageUrl } from '../../src/shared/ark-usage'

async function addArkUsage(page: Page) {
  await page.getByRole('button', { name: '为工作区再添一点可能', exact: true }).click()
  await page
    .locator('.library-card')
    .filter({ has: page.getByRole('heading', { name: '方舟用量', exact: true }) })
    .getByRole('button', { name: '添加', exact: true })
    .click()
}

test('Ark usage applies custom ranges, warms both granularities and shares refreshes', async () => {
  test.setTimeout(155_000)
  const directory = await mkdtemp(join(tmpdir(), 'aio-ark-'))
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    app = await electron.launch({
      args: [process.env.WORKSPACE_TEST_APP ?? resolve('out/main/index.js')],
      executablePath: process.env.WORKSPACE_TEST_EXECUTABLE,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', WORKSPACE_DATA_DIR: directory },
    })
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '我的工作区.' })).toBeVisible()
    const account = await page.evaluate(
      async () => (await window.workspace.load()).workspace.accountId,
    )
    const fixture = await app.evaluateHandle(
      ({ app, BrowserWindow, session, shell }, input) => {
        let allowStartup!: () => void
        const startup = new Promise<void>((resolve) => {
          allowStartup = resolve
        })
        const state = {
          calls: 0,
          popups: 0,
          allowStartup,
          amount: '95.35',
          loginRequired: false,
          subframeRedirect: false,
          missingInitialRange: false,
          delayTotal: true,
          offline: false,
          opened: '',
        }
        shell.openExternal = async (url) => {
          state.opened = url
        }
        const partition = session.fromPartition(
          (app.isPackaged && process.platform === 'darwin' ? 'persist:' : '') +
            'ark-usage-' +
            input.account,
          { cache: false },
        )
        app.on('browser-window-created', (_event, window) => {
          if (window.webContents.session === partition)
            window.on('show', () => {
              state.popups++
            })
        })
        partition.protocol.handle('https', async (request) => {
          if (request.url === 'https://ark.byteintl.net/diagnostic-frame')
            return Response.redirect('https://ark-diagnostic.invalid/redirected', 302)
          if (request.url !== input.url) return new Response(null, { status: 404 })
          state.calls++
          if (state.calls === 1) await startup
          if (state.offline) return Response.error()
          const interactive = BrowserWindow.getAllWindows().some(
            (window) => window.webContents.session === partition && window.isVisible(),
          )
          const markup =
            state.loginRequired || (state.delayTotal && !interactive)
              ? '<button>Sign in</button>'
              : `
          <aside>Total quota used 999.00 USD</aside>
          <h1>Daily and hourly usage</h1>
          <div class="datePicker-fixture">
            <button class="shortcut-trigger-fixture"><span id="preset">Last 7 Days</span></button>
            <input aria-label="Start date" readonly value="${state.missingInitialRange ? '' : input.start}">
            <span aria-hidden="true">-</span>
            <input aria-label="End date" readonly value="${state.missingInitialRange ? '' : input.end}">
            <span>UTC+8</span>
          </div>
          <div class="usageDatePopup-fixture" hidden>
            <button>Last 7 Days</button><button>Last 30 Days</button>
            <div id="calendar"></div>
          </div>
          <button aria-pressed="true">Day</button><button aria-pressed="false">Hour</button>
          <section>
            <div id="total" aria-hidden="true"><span>Total&#8203;<span>quota used</span></span>
              <b>${state.delayTotal ? '' : '95.35'}</b> <span>USD</span>
            </div>
            <div><div>Base quota used</div><div><b>39.23</b> <span>USD</span></div></div>
            <div><div>Add-on quota used</div><div><b>8.50</b> <span>USD</span></div></div>
          </section>
          <div id="chart" _echarts_instance_="fixture" style="height:30px"></div>
          <footer>Historical report: 2026-01-01 - 2026-01-31</footer>
          ${state.subframeRedirect ? '<iframe src="https://ark.byteintl.net/diagnostic-frame"></iframe>' : ''}
          <script>
            history.replaceState(null, '', location.pathname + '/')
            const chart = document.querySelector('#chart')
            const picker = document.querySelector('.usageDatePopup-fixture')
            const start = document.querySelector('input')
            const end = document.querySelectorAll('input')[1]
            let days = 7
            let hourly = false
            const calendar = document.querySelector('#calendar')
            const today = new Date('${input.end}T00:00:00Z')
            let firstMonth = today.getUTCMonth()
            let selectedStart
            function apply(startDate, preset) {
              days = (today - new Date(startDate + 'T00:00:00Z')) / 86400000 + 1
              start.value = startDate
              end.value = '${input.end}'
              start.hidden = end.hidden = Boolean(preset)
              document.querySelector('#preset').textContent = preset ? preset + ' ' + start.value + ' - ' + end.value : ''
              picker.hidden = true
            }
            function renderCalendar() {
              calendar.replaceChildren()
              for (let index = 0; index < 2; index++) {
                const month = new Date(Date.UTC(today.getUTCFullYear(), firstMonth + index, 1))
                const section = document.createElement('div')
                section.innerHTML = '<div class="ark-picker-header">' +
                  (index === 0 ? '<button class="ark-picker-header-icon">«</button><button class="ark-picker-header-icon">‹</button>' : '') +
                  '<span class="ark-picker-header-label">' + month.toLocaleString('en', { month: 'short', timeZone: 'UTC' }) + '</span>' +
                  '<span class="ark-picker-header-label">' + month.getUTCFullYear() + '</span>' +
                  (index === 1 ? '<button class="ark-picker-header-icon">›</button><button class="ark-picker-header-icon">»</button>' : '') +
                  '</div>'
                const navigation = section.querySelectorAll('button')[index === 0 ? 1 : 0]
                navigation.onclick = () => { firstMonth += index === 0 ? -1 : 1; renderCalendar() }
                for (let day = 1; ; day++) {
                  const date = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), day))
                  if (date.getUTCMonth() !== month.getUTCMonth()) break
                  const cell = document.createElement('button')
                  cell.className = 'ark-picker-cell-in-view' + (date > today ? ' ark-picker-cell-disabled' : '')
                  cell.textContent = String(day)
                  cell.onclick = () => {
                    if (selectedStart && +date === +today) apply(selectedStart)
                    else selectedStart = date.toISOString().slice(0, 10)
                  }
                  section.append(cell)
                }
                calendar.append(section)
              }
            }
            document.querySelector('.shortcut-trigger-fixture').onclick = () => {
              picker.hidden = !picker.hidden
              if (!picker.hidden) {
                firstMonth = today.getUTCMonth()
                selectedStart = undefined
                renderCalendar()
              }
            }
            for (const button of picker.querySelectorAll('button')) {
              button.onclick = () => {
                apply(button.textContent.includes('30') ? '${input.monthStart}' : '${input.start}', button.textContent)
              }
            }
            for (const button of document.querySelectorAll('button[aria-pressed]')) {
              button.onclick = () => {
                hourly = button.textContent === 'Hour'
                for (const unit of document.querySelectorAll('button[aria-pressed]'))
                  unit.setAttribute('aria-pressed', String(unit === button))
              }
            }
            chart.__reactFiber$fixture = {
              return: { stateNode: { getEchartsInstance: () => ({
                getDom: () => chart,
                getOption: () => {
                  const base = Date.parse(start.value + 'T00:00:00Z')
                  const data = Array.from({ length: days * (hourly ? 24 : 1) }, (_, index) =>
                    new Date(base + index * (hourly ? 3600000 : 86400000)).toISOString().slice(0, 13).replace('T', '-'))
                  const recent = Number('${state.amount}') === 0 ? Array(7).fill(0) : [13.5, 13.5, 13.5, 13.5, 13.5, 13.5, 14.35]
                  const daily = [...Array(23).fill(9), 15.57, ...recent].slice(-days)
                  const amounts = hourly ? daily.flatMap((amount, day) => {
                    const hours = Array(24).fill(0)
                    hours[1] = days === 30 && day === 0 ? 3.456 : amount / 2
                    hours[2] = amount - hours[1]
                    return hours
                  }) : daily
                  return {
                    xAxis: [{data}],
                    series: [1, 2].map((factor) => ({
                      stack: 'usage-amount',
                      data: amounts.map((amount) => ({value: amount * factor / 3})),
                    })),
                  }
                },
              }) } },
            }
          </script>`
          if (interactive && state.delayTotal) {
            state.delayTotal = false
            state.missingInitialRange = true
          }
          return new Response(markup, { headers: { 'Content-Type': 'text/html' } })
        })
        return state
      },
      {
        account,
        url: arkUsageUrl,
        ...arkUsagePeriod(),
        monthStart: arkUsagePeriod(Date.now(), 30).start,
      },
    )
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 720))
    await addArkUsage(page)
    await addArkUsage(page)
    const cards = page.getByRole('article', { name: '方舟用量', exact: true })
    const first = cards.first()
    const zeroTotals = cards.locator('.ark-usage-value').getByText('0.00', { exact: true })
    await expect(cards.getByText('正在检查方舟登录…')).toHaveCount(2)
    await expect(cards.getByRole('button', { name: '连接方舟', exact: true })).toHaveCount(0)
    await expect.poll(() => fixture.evaluate((state) => state.calls)).toBe(1)
    await fixture.evaluate((state) => state.allowStartup())
    await expect(first.getByRole('button', { name: '连接方舟', exact: true })).toBeEnabled()
    expect(await fixture.evaluate(({ calls, popups }) => ({ calls, popups }))).toEqual({
      calls: 1,
      popups: 0,
    })
    await expect(zeroTotals).toHaveCount(0)
    await first.getByRole('button', { name: '连接方舟', exact: true }).click()
    const usageUrl = new URL(arkUsageUrl)
    const canonicalUrl = usageUrl.origin + usageUrl.pathname + '/'
    await expect
      .poll(() => app?.windows().some((window) => window.url() === canonicalUrl))
      .toBe(true)
    const login = app.windows().find((window) => window.url() === canonicalUrl)!
    await expect(login.locator('#total')).toBeVisible()
    await expect(first.getByRole('button', { name: '正在连接…' })).toBeDisabled()
    await app.evaluate(({ BrowserWindow }, url) => {
      const popup = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === url,
      )
      if (!popup) throw new Error('Ark usage window was not found')
      popup.close()
      if (popup.isDestroyed() || popup.isVisible())
        throw new Error('Ark reader did not continue in the background')
    }, canonicalUrl)
    await login.locator('#total b').evaluate((total) => {
      total.textContent = '95.35'
    })
    await expect(cards.getByText('95.35', { exact: true })).toHaveCount(2)
    await expect.poll(() => login.isClosed()).toBe(true)
    const waitForWarmedCache = async (days: number) => {
      await expect
        .poll(
          () =>
            page.evaluate(
              async ({ id, days }) => {
                const { results } = await window.workspace.arkUsage.cache(id)
                return [results[days + ':day'], results[days + ':hour']].filter(
                  (state) => state?.snapshot?.points?.length,
                ).length
              },
              { id: account, days },
            ),
          { timeout: 20_000 },
        )
        .toBe(2)
    }
    await waitForWarmedCache(7)
    expect(await fixture.evaluate((state) => state.calls)).toBe(4)
    const header = first.locator('.ark-usage-heading')
    await expect(header.getByRole('heading', { name: '方舟用量' })).toBeVisible()
    const daysInput = header.getByRole('textbox', { name: '统计天数' })
    await expect(daysInput).toHaveValue('7')
    const enterDays = async (days: string) => {
      await daysInput.fill(days)
      await daysInput.press('Enter')
    }
    await expect(header.getByRole('button', { name: '时间粒度' })).toBeVisible()
    await expect(header.getByRole('button', { name: '刷新方舟用量' })).toHaveCount(0)
    const daily = first.getByRole('img', { name: '按日统计的总用量柱状图' })
    const hours = first.getByRole('img', { name: '按小时统计的总用量柱状图' })
    const bars = (plot: typeof daily) => plot.locator('.ark-usage-trend-bar')
    await expect(daily).toBeVisible()
    await expect(bars(daily)).toHaveCount(7)
    await expect(bars(daily).first()).toHaveAttribute('d', / Q .* H .* Q .* V 56 Z$/)
    await bars(daily).first().hover()
    await expect(daily.locator('.ark-usage-trend-bar[data-selected]')).toHaveCount(1)
    await expect(first.locator('output')).toContainText('13.50 USD')
    await expect(daily.locator('.ark-usage-trend-guide')).toHaveCount(0)
    await header.hover()
    await expect(daily.locator('.ark-usage-trend-bar[data-selected]')).toHaveCount(0)
    const axisTicks = first.locator('.ark-usage-trend-date-tick')
    const assertGroups = async (plot: typeof daily, days: number, hourly: boolean) => {
      const start = Date.parse(arkUsagePeriod(Date.now(), days).start)
      const weekStarts = Array.from({ length: days - 1 }, (_, i) => i + 1).filter(
        (day) => new Date(start + day * 86_400_000).getUTCDay() === 1,
      )
      const splits = hourly ? Array.from({ length: days - 1 }, (_, i) => i + 1) : weekStarts
      const dividers = plot.locator('.ark-usage-trend-divider')
      await expect(dividers).toHaveCount(splits.length)
      expect(
        await dividers.evaluateAll((lines) => lines.map((line) => Number(line.getAttribute('x1')))),
      ).toEqual(splits.map((day) => (day / days) * 300))
      await expect(plot.locator('.ark-usage-trend-band')).toHaveCount(
        Math.ceil((splits.length + 1) / 2),
      )
      const box = (await plot.boundingBox())!
      await expect(axisTicks.first()).toBeVisible()
      const labels = await axisTicks.evaluateAll((nodes) =>
        nodes.map((node) => {
          const { left, right } = node.getBoundingClientRect()
          return { text: node.textContent!, left, right }
        }),
      )
      const dates = Array.from({ length: days }, (_, index) => {
        return new Date(start + index * 86_400_000).toISOString().slice(5, 10).replace('-', '/')
      })
      expect(labels[0].text).toBe(dates[0])
      expect(labels.at(-1)?.text).toBe(dates.at(-1))
      labels.forEach(({ text, left, right }, index) => {
        const day = dates.indexOf(text)
        expect(day).toBeGreaterThanOrEqual(0)
        if (index > 0 && index < labels.length - 1) {
          expect((left + right) / 2).toBeCloseTo(box.x + ((day + 0.5) / days) * box.width, 1)
        }
        expect(left).toBeGreaterThanOrEqual(index > 0 ? labels[index - 1].right : box.x)
        expect(right).toBeLessThanOrEqual(box.x + box.width)
      })
    }
    await assertGroups(daily, 7, false)
    await expect(first.getByLabel('纵轴刻度（USD）').locator('span')).toHaveText([
      '20.00',
      '10.00',
      '0.00',
    ])
    const footer = first.locator('.widget-scroll-footer')
    const footerButtons = footer.getByRole('button')
    await expect(footerButtons).toHaveCount(2)
    await expect(footerButtons.nth(0)).toHaveAccessibleName('查看明细')
    await expect(footerButtons.nth(1)).toHaveAccessibleName('刷新方舟用量')
    const updated = footer.getByText(/^更新于 \d{2}:\d{2}:\d{2}$/)
    await expect(updated).toBeVisible()
    expect((await updated.boundingBox())!.x).toBeLessThan(
      (await footerButtons.nth(0).boundingBox())!.x,
    )
    expect((await footerButtons.nth(0).boundingBox())!.x).toBeLessThan(
      (await footerButtons.nth(1).boundingBox())!.x,
    )
    await expect(first.locator('.widget-content')).toHaveJSProperty('scrollTop', 0)
    expect(
      await first
        .locator('.widget-content')
        .evaluate((node) => node.scrollHeight <= node.clientHeight),
    ).toBe(true)
    await test.info().attach('Ark usage card at minimum size', {
      body: await first.screenshot(),
      contentType: 'image/png',
    })
    await first.getByRole('button', { name: '查看明细' }).click()
    await expect.poll(() => fixture.evaluate((state) => state.opened)).toBe(arkUsageUrl)

    await fixture.evaluate((state) => {
      state.amount = '0.00'
      state.subframeRedirect = true
    })
    await page.evaluate(async (id) => {
      await Promise.all([
        window.workspace.arkUsage.refresh(id, true),
        window.workspace.arkUsage.refresh(id, true),
      ])
    }, account)
    await expect(zeroTotals).toHaveCount(2)
    expect(await fixture.evaluate((state) => state.calls)).toBe(5)
    await fixture.evaluate((state) => {
      state.loginRequired = true
      state.subframeRedirect = false
    })
    await first.getByRole('button', { name: '刷新方舟用量' }).click()
    await expect(first.getByRole('button', { name: '重新连接方舟' })).toBeEnabled()
    await expect(zeroTotals).toHaveCount(0)
    await fixture.evaluate((state) => {
      state.loginRequired = false
    })
    await first.getByRole('button', { name: '重新连接方舟' }).click()
    await expect(zeroTotals).toHaveCount(2)
    await waitForWarmedCache(7)
    const summary = first.locator('.ark-usage-summary')
    await summary.evaluate((node) => {
      const observe = new MutationObserver(() => {
        if (node.textContent?.includes('正在读取')) node.setAttribute('data-saw-loading', 'true')
      })
      observe.observe(node, { childList: true, subtree: true, characterData: true })
    })
    const surface = await first.evaluate((card) => {
      const probe = document.createElement('span')
      probe.style.backgroundColor = 'var(--peach-picker-surface)'
      card.append(probe)
      const value = getComputedStyle(probe).backgroundColor
      probe.remove()
      return value
    })
    const choose = async (label: string, option: string) => {
      const trigger = first.getByRole('button', { name: label, exact: true })
      if (label === '时间粒度') await trigger.press('ArrowDown')
      else await trigger.click()
      const menu = page.getByRole('listbox', { name: label, exact: true })
      await expect(menu).toBeVisible()
      const selected = menu.locator('[aria-selected="true"]')
      await expect(menu).toHaveCSS('background-color', surface)
      await expect(selected).toHaveCSS('color', 'rgb(169, 62, 36)')
      await expect(selected).toBeFocused()
      if (label === '时间粒度') await expect(selected).toHaveCSS('outline-style', 'solid')
      await expect(selected).toHaveCSS('outline-color', 'rgb(169, 62, 36)')
      expect(
        await menu
          .locator('[role="option"] > span')
          .evaluateAll((labels) =>
            labels.every((element) => element.scrollWidth <= element.clientWidth),
          ),
      ).toBe(true)
      if (label === '时间粒度' && option === '小时') {
        await test.info().attach('Ark granularity picker at minimum size', {
          body: await first.screenshot(),
          contentType: 'image/png',
        })
      }
      await menu.getByRole('option', { name: option, exact: true }).click()
    }
    await enterDays('32')
    await expect(daysInput).toHaveValue('7')
    await expect(summary).toContainText('请输入 1–31 的整数')
    await fixture.evaluate((state) => {
      state.offline = true
    })
    await first.getByRole('button', { name: '刷新方舟用量' }).click()
    await expect(first.getByText('同步失败 · 显示上次用量')).toBeVisible()
    await expect(first.getByText('用量页面未加载完成')).toBeVisible()
    await expect(first.locator('.ark-usage-value').getByText('0.00', { exact: true })).toBeVisible()
    const failedCalls = await fixture.evaluate((state) => {
      state.offline = false
      return state.calls
    })
    await enterDays('20')
    const twentyDays = arkUsagePeriod(Date.now(), 20)
    await expect(
      first.getByTitle(`${twentyDays.start} 至 ${twentyDays.end}（UTC+8）`),
    ).toBeVisible()
    await expect(summary.getByText('暂时无法读取，将自动重试')).toBeVisible()
    await expect(first.getByRole('button', { name: '刷新方舟用量' })).toBeDisabled()
    expect(await fixture.evaluate((state) => state.calls)).toBe(failedCalls)
    await expect(first.locator('.ark-usage-value strong')).toHaveText('123.57', { timeout: 74_000 })
    await waitForWarmedCache(20)
    const callsAfter20 = await fixture.evaluate((state) => state.calls)
    const timeFor = (days: number, interval: 'day' | 'hour') =>
      page.evaluate(
        async ({ account, days, interval }) =>
          (await window.workspace.arkUsage.state(account, { days, interval })).snapshot?.updatedAt,
        { account, days, interval },
      )
    await enterDays('15')
    const fifteenDays = arkUsagePeriod(Date.now(), 15)
    await expect(
      first.getByTitle(`${fifteenDays.start} 至 ${fifteenDays.end}（UTC+8）`),
    ).toBeVisible()
    await expect(first.locator('.ark-usage-value strong')).toHaveText('78.57')
    await expect(bars(daily)).toHaveCount(8)
    await assertGroups(daily, 15, false)
    await expect(axisTicks.filter({ hasText: '周一' })).toHaveCount(0)
    await test.info().attach('Endpoint dates in the 15-day view', {
      body: await first.screenshot(),
      contentType: 'image/png',
    })
    await waitForWarmedCache(15)
    expect(await timeFor(15, 'day')).toBe(await timeFor(20, 'day'))
    await choose('时间粒度', '小时')
    await expect(bars(hours)).toHaveCount(16)
    await expect(first.locator('.ark-usage-value strong')).toHaveText('78.57')
    expect(await timeFor(15, 'hour')).toBe(await timeFor(20, 'hour'))
    expect(await fixture.evaluate((state) => state.calls)).toBe(callsAfter20)
    await first.getByRole('button', { name: '刷新方舟用量' }).click()
    await expect.poll(() => fixture.evaluate((state) => state.calls)).toBe(callsAfter20 + 1)
    await expect(first.getByRole('button', { name: '刷新方舟用量' })).toBeEnabled()
    await choose('时间粒度', '日')
    await enterDays('30')
    await waitForWarmedCache(30)
    await summary.evaluate((node) => node.removeAttribute('data-saw-loading'))
    const warmedCalls = await fixture.evaluate((state) => state.calls)
    await expect(first.locator('.ark-usage-value strong')).toHaveText('213.57')
    const month = arkUsagePeriod(Date.now(), 30)
    await expect(first.getByTitle(`${month.start} 至 ${month.end}（UTC+8）`)).toBeVisible()
    await assertGroups(daily, 30, false)
    await choose('时间粒度', '小时')
    await expect(hours).toBeVisible()
    await expect(first.locator('.ark-usage-value strong')).toHaveText('213.57')
    await assertGroups(hours, 30, true)
    await expect(first.getByLabel('纵轴刻度（USD）').locator('span')).toHaveText([
      '10.00',
      '5.00',
      '0.00',
    ])
    await expect(bars(hours)).toHaveCount(46)
    await expect(hours.locator('circle')).toHaveCount(0)
    await hours.focus()
    await hours.press('ArrowRight')
    await expect(first.locator('output')).toContainText('3.46 USD')
    await expect(hours.locator('.ark-usage-trend-guide')).toHaveCount(0)
    await expect(hours.locator('.ark-usage-trend-bar[data-selected]')).toHaveCount(1)
    await test.info().attach('Ark usage selected bar and rounded amount', {
      body: await first.screenshot(),
      contentType: 'image/png',
    })
    await enterDays('7')
    await assertGroups(hours, 7, true)
    await expect(first.locator('.ark-usage-value').getByText('0.00', { exact: true })).toBeVisible()
    const week = arkUsagePeriod()
    await expect(first.getByTitle(`${week.start} 至 ${week.end}（UTC+8）`)).toBeVisible()
    await enterDays('1')
    await expect(hours).toBeVisible()
    await expect(axisTicks).toHaveText(['00:00', '23:00'])
    await choose('时间粒度', '日')
    await expect(daily).toBeVisible()
    await expect(axisTicks).toHaveText([week.end.slice(5).replace('-', '/')])
    await enterDays('7')
    await assertGroups(daily, 7, false)
    expect(await fixture.evaluate((state) => state.calls)).toBe(warmedCalls)
    expect(await summary.getAttribute('data-saw-loading')).toBeNull()
    await daysInput.fill('31')
    await daysInput.press('Tab')
    await expect(summary.getByText('正在读取…', { exact: true })).toBeVisible({ timeout: 4_000 })
    await waitForWarmedCache(31)
    const custom = arkUsagePeriod(Date.now(), 31)
    await expect(first.getByTitle(`${custom.start} 至 ${custom.end}（UTC+8）`)).toBeVisible()
    await expect(first.locator('.ark-usage-value strong')).toHaveText('222.57')
    await choose('时间粒度', '小时')
    await expect(hours).toBeVisible()
    await expect(bars(hours)).toHaveCount(48)
    await assertGroups(hours, 31, true)
    await expect(first.locator('.ark-usage-value strong')).toHaveText('222.57')
    await test.info().attach('Custom 31-day hourly view at minimum size', {
      body: await first.screenshot(),
      contentType: 'image/png',
    })

    await page.getByRole('button', { name: '管理账号' }).click()
    await page.getByLabel('创建一个新的空间').fill('另一个空间')
    await page.getByRole('button', { name: '创建账号', exact: true }).click()
    await page.getByRole('button', { name: '关闭对话框' }).click()
    const otherAccount = await page.evaluate(
      async () => (await window.workspace.load()).workspace.accountId,
    )
    expect(otherAccount).not.toBe(account)
    await app.evaluate(({ app, session }, id) => {
      const prefix = app.isPackaged && process.platform === 'darwin' ? 'persist:' : ''
      session
        .fromPartition(prefix + 'ark-usage-' + id, { cache: false })
        .protocol.handle(
          'https',
          () =>
            new Response('<button>Sign in</button>', { headers: { 'Content-Type': 'text/html' } }),
        )
    }, otherAccount)
    await addArkUsage(page)
    await expect(first.getByRole('button', { name: '连接方舟', exact: true })).toBeEnabled()
    await expect(zeroTotals).toHaveCount(0)
  } finally {
    await app?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the card automatically restores the packaged Ark session after app restart', async () => {
  test.skip(
    !process.env.WORKSPACE_TEST_EXECUTABLE || process.platform !== 'darwin',
    'Requires the macOS app',
  )
  const directory = await mkdtemp(join(tmpdir(), 'aio-ark-restart-'))
  const launch = () =>
    electron.launch({
      args: ['--use-mock-keychain', resolve(process.env.WORKSPACE_TEST_APP!)],
      executablePath: resolve(process.env.WORKSPACE_TEST_EXECUTABLE!),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', WORKSPACE_DATA_DIR: directory },
    })
  let app: Awaited<ReturnType<typeof launch>> | undefined
  try {
    app = await launch()
    let page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '我的工作区.' })).toBeVisible()
    const account = await page.evaluate(
      async () => (await window.workspace.load()).workspace.accountId,
    )
    const partitionName = 'persist:ark-usage-' + account
    await app.evaluate(
      async ({ session }, { partitionName, url }) => {
        const partition = session.fromPartition(partitionName, { cache: false })
        await partition.cookies.set({
          url,
          name: 'ark-session-fixture',
          value: 'synthetic-test-value',
          httpOnly: true,
          secure: true,
          expirationDate: Date.now() / 1000 + 3600,
        })
        await partition.cookies.flushStore()
      },
      { partitionName, url: arkUsageUrl },
    )
    await app.close()
    app = await launch()
    page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '我的工作区.' })).toBeVisible()
    const fixture = await app.evaluateHandle(
      ({ app, session }, input) => {
        const state = { popups: 0 }
        const partition = session.fromPartition(input.partitionName, { cache: false })
        app.on('browser-window-created', (_event, window) => {
          if (window.webContents.session === partition)
            window.on('show', () => {
              state.popups++
            })
        })
        partition.protocol.handle('https', async (request) => {
          if (request.url !== input.url) return new Response(null, { status: 404 })
          const cookies = await partition.cookies.get({
            url: input.url,
            name: 'ark-session-fixture',
          })
          const html =
            cookies[0]?.value === 'synthetic-test-value'
              ? `<p>${input.start} - ${input.end} UTC+8</p><p>Total quota used 15.75 USD</p>
                <button id="day" aria-pressed="true">Day</button>
                <button id="hour" aria-pressed="false">Hour</button>
                <div id="chart" _echarts_instance_="fixture" style="height:30px"></div>
                <script>
                  const chart = document.querySelector('#chart')
                  const day = document.querySelector('#day')
                  const hour = document.querySelector('#hour')
                  hour.onclick = () => {
                    hour.setAttribute('aria-pressed', 'true')
                    day.setAttribute('aria-pressed', 'false')
                  }
                  chart.__reactFiber$fixture = { stateNode: { getEchartsInstance: () => ({
                    getDom: () => chart,
                    getOption: () => {
                      const hourly = hour.getAttribute('aria-pressed') === 'true'
                      const count = hourly ? 168 : 7
                      const step = hourly ? 3600000 : 86400000
                      const start = Date.parse('${input.start}T00:00:00Z')
                      return {
                        xAxis: [{data: Array.from({length: count}, (_, index) =>
                          new Date(start + index * step).toISOString().slice(0, 13).replace('T', '-'))}],
                        series: [hourly ? 0.09375 : 2.25, 0].map(value =>
                          ({stack: 'usage-amount', data: Array(count).fill({value})})),
                      }
                    },
                  }) } }
                </script>`
              : '<button>Sign in</button>'
          return new Response(html, { headers: { 'Content-Type': 'text/html' } })
        })
        return state
      },
      { partitionName, url: arkUsageUrl, ...arkUsagePeriod() },
    )
    await addArkUsage(page)
    const card = page.getByRole('article', { name: '方舟用量', exact: true })
    await expect(card.getByText('15.75', { exact: true })).toBeVisible()
    await expect(card.getByRole('button', { name: '连接方舟', exact: true })).toHaveCount(0)
    const state = await page.evaluate(
      (account) => window.workspace.arkUsage.state(account),
      account,
    )
    expect(state.snapshot).toMatchObject({ amount: '15.75', ...arkUsagePeriod() })
    expect(await fixture.evaluate((state) => state.popups)).toBe(0)
    expect(await page.evaluate(() => 'disconnect' in window.workspace.arkUsage)).toBe(false)
    await page.evaluate(async (account) => {
      await window.workspace.createAccount('会话清理测试')
      await window.workspace.switchAccount(account)
      await window.workspace.deleteAccount(account)
    }, account)
    expect(
      await app.evaluate(
        ({ session }, { partitionName, url }) =>
          session.fromPartition(partitionName).cookies.get({ url, name: 'ark-session-fixture' }),
        { partitionName, url: arkUsageUrl },
      ),
    ).toHaveLength(0)
  } finally {
    await app?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
