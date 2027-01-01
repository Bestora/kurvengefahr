import { describe, expect, it, vi } from 'vitest'
import { BLE_CHUNK_BYTES, BLE_UART_PROFILES, WebBluetoothTransport } from './bluetooth'

interface FakeCharOptions {
  uuid: string
  props?: Partial<BluetoothCharacteristicProperties>
  onWrite?: (bytes: Uint8Array, mode: 'withResponse' | 'withoutResponse') => Promise<void> | void
}

function makeFakeChar({ uuid, props = {}, onWrite }: FakeCharOptions) {
  const listeners = new Map<string, Set<EventListener>>()
  const properties: BluetoothCharacteristicProperties = {
    write: props.write ?? false,
    writeWithoutResponse: props.writeWithoutResponse ?? false,
    notify: props.notify ?? false,
    indicate: props.indicate ?? false,
  }
  const char: BluetoothRemoteGATTCharacteristic & { emit: (data: Uint8Array | string) => void } = {
    uuid,
    properties,
    value: undefined,
    startNotifications: vi.fn(async () => char),
    stopNotifications: vi.fn(async () => char),
    writeValueWithResponse: vi.fn(async (buf: BufferSource) => {
      const view =
        buf instanceof ArrayBuffer
          ? new Uint8Array(buf)
          : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      await onWrite?.(new Uint8Array(view), 'withResponse')
    }),
    writeValueWithoutResponse: vi.fn(async (buf: BufferSource) => {
      const view =
        buf instanceof ArrayBuffer
          ? new Uint8Array(buf)
          : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      await onWrite?.(new Uint8Array(view), 'withoutResponse')
    }),
    addEventListener: (type: string, cb: EventListenerOrEventListenerObject) => {
      const fn = typeof cb === 'function' ? cb : cb.handleEvent.bind(cb)
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, cb: EventListenerOrEventListenerObject) => {
      const fn = typeof cb === 'function' ? cb : cb.handleEvent.bind(cb)
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent: () => true,
    emit: (data: Uint8Array | string) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
      ;(char as { value?: DataView }).value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      for (const fn of listeners.get('characteristicvaluechanged') ?? []) {
        fn({ target: char } as unknown as Event)
      }
    },
  }
  return char
}

function makeFakeDevice(services: Map<BluetoothServiceUUID, BluetoothRemoteGATTService>, name = 'Odin BLE Plotter') {
  const listeners = new Map<string, Set<EventListener>>()
  let connected = false
  const server: BluetoothRemoteGATTServer = {
    get connected() {
      return connected
    },
    connect: vi.fn(async () => {
      connected = true
      return server
    }),
    disconnect: vi.fn(() => {
      connected = false
    }),
    getPrimaryService: vi.fn(async (id: BluetoothServiceUUID) => {
      const svc = services.get(id)
      if (!svc) throw new Error(`Service ${String(id)} not found`)
      return svc
    }),
  }
  const device: BluetoothDevice = {
    id: 'fake-ble-id',
    name,
    gatt: server,
    addEventListener: (type, cb) => {
      if (!cb) return
      const fn = typeof cb === 'function' ? cb : cb.handleEvent.bind(cb)
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type, cb) => {
      if (!cb) return
      const fn = typeof cb === 'function' ? cb : cb.handleEvent.bind(cb)
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent: () => true,
  }
  const disconnect = () => {
    connected = false
    for (const fn of listeners.get('gattserverdisconnected') ?? []) {
      fn({ target: device } as unknown as Event)
    }
  }
  return { device, server, disconnect }
}

function makeFakeService(uuid: string, chars: Map<BluetoothCharacteristicUUID, BluetoothRemoteGATTCharacteristic>): BluetoothRemoteGATTService {
  const list = [...new Set(chars.values())]
  return {
    uuid,
    getCharacteristic: vi.fn(async (id: BluetoothCharacteristicUUID) => {
      const c = chars.get(id)
      if (!c) throw new Error(`Characteristic ${String(id)} not found`)
      return c
    }),
    getCharacteristics: vi.fn(async () => list),
  }
}

describe('WebBluetoothTransport', () => {
  it('connects to Nordic UART, frames split lines and XON/XOFF bytes', async () => {
    const nus = BLE_UART_PROFILES[0]
    const rx = makeFakeChar({ uuid: String(nus.rx), props: { write: true } })
    const tx = makeFakeChar({ uuid: String(nus.tx), props: { notify: true } })
    const svc = makeFakeService(String(nus.service), new Map([[nus.rx, rx], [nus.tx, tx]]))
    const { device } = makeFakeDevice(new Map([[nus.service, svc]]))

    const transport = await WebBluetoothTransport.open(device)
    const lines: string[] = []
    const flows: boolean[] = []
    transport.onLine((l) => lines.push(l))
    transport.onFlow((xon) => flows.push(xon))

    tx.emit('Grbl 1.1h ')
    tx.emit("['$' for help]\r\nok\n")
    tx.emit(new Uint8Array([0x13, 0x6f, 0x6b, 0x11, 0x0a])) // XOFF, "ok", XON, \n

    expect(lines).toEqual(["Grbl 1.1h ['$' for help]", 'ok', 'ok'])
    expect(flows).toEqual([false, true])
    await transport.close()
  })

  it('chunks writes to BLE_CHUNK_BYTES and serializes overlapping writes in order', async () => {
    const nus = BLE_UART_PROFILES[0]
    const chunks: string[] = []
    const dec = new TextDecoder()
    const rx = makeFakeChar({
      uuid: String(nus.rx),
      props: { write: true },
      onWrite: async (bytes) => {
        expect(bytes.length).toBeLessThanOrEqual(BLE_CHUNK_BYTES)
        // Yield a microtask so overlapping writes would interleave if not queued.
        await Promise.resolve()
        chunks.push(dec.decode(bytes))
      },
    })
    const tx = makeFakeChar({ uuid: String(nus.tx), props: { notify: true } })
    const svc = makeFakeService(String(nus.service), new Map([[nus.rx, rx], [nus.tx, tx]]))
    const { device } = makeFakeDevice(new Map([[nus.service, svc]]))

    const transport = await WebBluetoothTransport.open(device)
    const longLine = 'G1 X123.456 Y234.567 F3000\n'
    await Promise.all([transport.write(longLine), transport.write('?')])

    expect(chunks.length).toBe(3)
    expect(chunks.join('')).toBe(longLine + '?')
    expect(chunks[2]).toBe('?')
    await transport.close()
  })

  it('falls back to writeValueWithoutResponse when write-with-response is unsupported', async () => {
    const hm10 = BLE_UART_PROFILES[1]
    const modes: string[] = []
    const shared = makeFakeChar({
      uuid: '0000ffe1-0000-1000-8000-00805f9b34fb',
      props: { writeWithoutResponse: true, notify: true },
      onWrite: (_bytes, mode) => {
        modes.push(mode)
      },
    })
    const svc = makeFakeService('0000ffe0-0000-1000-8000-00805f9b34fb', new Map([[hm10.rx, shared]]))
    const { device } = makeFakeDevice(new Map([[hm10.service, svc]]))

    const transport = await WebBluetoothTransport.open(device)
    await transport.write('V\r')
    expect(modes).toEqual(['withoutResponse'])
    await transport.close()
  })

  it('notifies disconnect consumers once on unexpected drop, and never on deliberate close', async () => {
    const nus = BLE_UART_PROFILES[0]
    const rx = makeFakeChar({ uuid: String(nus.rx), props: { write: true } })
    const tx = makeFakeChar({ uuid: String(nus.tx), props: { notify: true } })
    const svc = makeFakeService(String(nus.service), new Map([[nus.rx, rx], [nus.tx, tx]]))
    const { device, disconnect } = makeFakeDevice(new Map([[nus.service, svc]]))

    const transport = await WebBluetoothTransport.open(device)
    const a = vi.fn()
    const b = vi.fn()
    transport.onDisconnect(a)
    transport.onDisconnect(b)
    disconnect()
    disconnect()
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)

    const { device: d2, disconnect: disc2 } = makeFakeDevice(new Map([[nus.service, svc]]))
    const t2 = await WebBluetoothTransport.open(d2)
    const c = vi.fn()
    t2.onDisconnect(c)
    await t2.close()
    disc2()
    expect(c).not.toHaveBeenCalled()
  })

  it('rejects cleanly and disconnects when no compatible BLE UART service exists', async () => {
    const { device, server } = makeFakeDevice(new Map(), 'Odin BLE Plotter')
    await expect(WebBluetoothTransport.open(device)).rejects.toThrow(/No compatible BLE UART service found on Odin BLE Plotter/)
    expect(server.disconnect).toHaveBeenCalled()
  })
})
