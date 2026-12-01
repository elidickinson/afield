// A pairing key is only worth anything if the cookie it gets reaches the
// WebSocket handshake, which is the thing basic auth cannot do.
import { test, expect } from './helpers.js'

test.use({ signIn: true })

const refused = 'That pairing key is wrong or was already used.'
const printed = (server, pattern) => server.output().match(pattern) ?? []

test('the terminal is behind a pairing key, typed as printed, and the cookie carries onto the socket', async ({ page, server }) => {
  await page.goto('/')
  await expect(page.locator('#screen')).toHaveCount(0)

  await page.fill('input[name=code]', 'wrong')
  await page.press('input[name=code]', 'Enter')
  await expect(page.locator('.refused')).toHaveText(refused)

  // In capitals and with spaces for dashes: neither counts.
  await expect.poll(() => printed(server, /pairing key: (\S+)/)[1]).toBeTruthy()
  const pairing = printed(server, /pairing key: (\S+)/)[1]
  await page.fill('input[name=code]', pairing.replaceAll('-', ' ').toUpperCase())
  await page.press('input[name=code]', 'Enter')
  await expect(page.locator('#screen')).toContainText('fake-pi ready')
})

test('a printed link signs in once, leaves no key in the address, and is replaced', async ({ page, browser, server }) => {
  const links = () => printed(server, /http:\S+\/login#[\w-]+/g)
  await expect.poll(() => links().length).toBe(1)

  await page.goto(links()[0])
  await expect(page.locator('#screen')).toContainText('fake-pi ready')
  expect(page.url()).toBe(`${server.url}/`)

  const other = await browser.newPage()
  await other.goto(links()[0])
  await expect(other.locator('.refused')).toHaveText(refused)
  await expect.poll(() => links().length).toBe(2)

  // A browser already signed in still spends the key it opens.
  await page.goto(links()[1])
  await expect.poll(() => links().length).toBe(3)
  expect(page.url()).toBe(`${server.url}/`)

  await other.goto(links()[2])
  // Signed in: the terminal page, not the sign-in page.
  await expect(other.locator('#screen')).toBeVisible()
  await other.close()
})
