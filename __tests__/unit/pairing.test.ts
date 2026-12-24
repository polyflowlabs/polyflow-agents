import { PairingError, pairingFromParams, parsePairingLink, redeemPairingCode } from '@/ui/pairing'

const CODE = 'abcDEF123_-abcDEF123_-abcDEF1234'

describe('pairing links', () => {
  it('reads the host, the side door and the code', () => {
    expect(parsePairingLink(`polyflowagents://pair?h=192.168.1.20:9119&p=9121&c=${CODE}`)).toEqual({
      host: '192.168.1.20:9119',
      door: '192.168.1.20:9121',
      code: CODE
    })
    expect(parsePairingLink(`  polyflowagents:///pair?h=host.lan%3A9120&p=9121&c=${CODE}\n`)?.door).toBe('host.lan:9121')
    expect(pairingFromParams({ h: '[fd7a::1]:9119', p: '9121', c: CODE })?.door).toBe('[fd7a::1]:9121')
    expect(pairingFromParams({ h: ['host.lan'], p: '9121', c: CODE })).toEqual({ host: 'host.lan', door: 'host.lan:9121', code: CODE })
  })

  it('takes nothing that is not a pairing link', () => {
    for (const text of [
      '',
      'host.lan:9119',
      'https://host.lan:9119/pair?h=a&p=1&c=' + CODE,
      `polyflowagents://chat/1?h=host.lan&p=9121&c=${CODE}`,
      `polyflowagents://pair?h=host.lan&p=9121`,
      `polyflowagents://pair?h=host.lan&p=0&c=${CODE}`,
      `polyflowagents://pair?h=host.lan&p=99999&c=${CODE}`,
      `polyflowagents://pair?h=host.lan:99999&p=9121&c=${CODE}`,
      `polyflowagents://pair?h=host.lan/evil&p=9121&c=${CODE}`,
      `polyflowagents://pair?h=user@host.lan&p=9121&c=${CODE}`,
      `polyflowagents://pair?h=host.lan&p=9121&c=short`,
      `polyflowagents://pair?h=host.lan&p=9121&c=${CODE}%`,
      `polyflowagents://pair?h=host.lan&p=9121%2Fx&c=${CODE}`
    ]) {
      expect(parsePairingLink(text)).toBeNull()
    }
  })
})

describe('trading a code', () => {
  const link = { host: 'host.lan:9119', door: 'host.lan:9121', code: CODE }
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  it('posts the code to the side door and returns the token', async () => {
    const calls: [string, RequestInit][] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push([url, init])

      return new Response(JSON.stringify({ token: 'the-token', id: 'phone-1' }), { status: 200 })
    }) as unknown as typeof fetch

    await expect(redeemPairingCode(link, 'iPhone', fetchImpl)).resolves.toBe('the-token')
    expect(calls[0][0]).toBe('http://host.lan:9121/pair')
    expect(JSON.parse(String(calls[0][1].body))).toEqual({ code: CODE, name: 'iPhone' })
  })

  it('says so when the code is spent, the host is not there, or the answer is not a host’s', async () => {
    await expect(redeemPairingCode(link, 'x', answer(403, { error: 'code_not_valid' }))).rejects.toThrow(/used or has run out/)
    await expect(redeemPairingCode(link, 'x', answer(200, {}))).rejects.toThrow(PairingError)
    await expect(redeemPairingCode(link, 'x', answer(500, 'no'))).rejects.toThrow(PairingError)
    await expect(
      redeemPairingCode(link, 'x', (async () => {
        throw new TypeError('Network request failed')
      }) as unknown as typeof fetch)
    ).rejects.toThrow(/same network/)
  })
})
