// Line-oriented duplex transport over Web Bluetooth (BLE GATT UART). Fits the same
// `FlowLineTransport` / `LineTransport` contract as `WebSerialTransport` so EBB, GRBL and HP-GL
// run unchanged over Bluetooth Low Energy bridges (Nordic UART / NUS, HM-10, ESP-IDF BLE SPP,
// Microchip Transparent UART, u-blox SPS, generic FFF0).
//
// Two BLE constraints shape the implementation:
//   • ATT default MTU is 23 bytes (20 bytes payload) and Web Bluetooth does not expose the
//     negotiated MTU, so outgoing writes are chunked to `BLE_CHUNK_BYTES` (20) bytes.
//   • Web Bluetooth forbids concurrent GATT writes (`GATT operation already in progress`), so
//     all writes are serialized through a promise queue — multi-chunk lines never interleave with
//     real-time bytes like GRBL `?` status polls.
import { LineFramer, type FlowLineTransport } from './transport'

/** Safe BLE GATT write payload size for the default 23-byte ATT_MTU. */
export const BLE_CHUNK_BYTES = 20

export interface BleUartProfile {
  name: string
  service: BluetoothServiceUUID
  /** Characteristic the host writes to (device RX). */
  rx: BluetoothCharacteristicUUID
  /** Characteristic the device notifies on (device TX). May equal `rx` on single-char bridges. */
  tx: BluetoothCharacteristicUUID
}

/** Standard BLE serial-emulation GATT services, probed in priority order on connect. */
export const BLE_UART_PROFILES: readonly BleUartProfile[] = [
  // Nordic UART Service (NUS) — ESP32, nRF52, FluidNC, Grbl_ESP32, Arduino BLE, Adafruit Bluefruit.
  {
    name: 'Nordic UART',
    service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
    rx: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
    tx: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
  },
  // HM-10 / JDY-08 / CC2541 / AT-09 BLE-to-UART modules.
  {
    name: 'HM-10 UART',
    service: 0xffe0,
    rx: 0xffe1,
    tx: 0xffe1,
  },
  // ESP-IDF ble_spp_server example.
  {
    name: 'ESP BLE SPP',
    service: 0xabf0,
    rx: 0xabf1,
    tx: 0xabf2,
  },
  // Microchip / ISSC Transparent UART (RN4870 / BM70 / BM71).
  {
    name: 'Microchip Transparent UART',
    service: '49535343-fe7d-4ae5-8fa9-9fafd205e455',
    rx: '49535343-8841-43f4-a8d4-ecbe34729bb3',
    tx: '49535343-1e4d-4bd9-ba61-23c647249616',
  },
  // u-blox Serial Port Service (SPS — ODIN-W2, NINA, ANNA, NORA).
  {
    name: 'u-blox SPS',
    service: '2456e1b9-26e2-8f83-e744-f34f01e9d701',
    rx: '2456e1b9-26e2-8f83-e744-f34f01e9d703',
    tx: '2456e1b9-26e2-8f83-e744-f34f01e9d703',
  },
  // Generic FFF0 BLE serial modules.
  {
    name: 'Generic FFF0 UART',
    service: 0xfff0,
    rx: 0xfff2,
    tx: 0xfff1,
  },
]

/** All GATT service UUIDs requested via `optionalServices` so any supported BLE bridge can be
 *  discovered after picking a device with `acceptAllDevices: true` (many BLE firmwares omit the
 *  128-bit service UUID from their 31-byte advertisement packet to fit a longer device name). */
export const BLE_OPTIONAL_SERVICES: BluetoothServiceUUID[] = BLE_UART_PROFILES.map((p) => p.service)

export function webBluetoothSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.bluetooth?.requestDevice === 'function'
}

/** Resolve the write (RX) and notify (TX) characteristics of a discovered BLE UART service.
 *  Prefers the profile's canonical UUIDs, falling back to capability inspection if a vendor
 *  variant rearranges or shares characteristics inside the same service. */
async function resolveCharacteristics(
  service: BluetoothRemoteGATTService,
  profile: BleUartProfile,
): Promise<{ rx: BluetoothRemoteGATTCharacteristic; tx: BluetoothRemoteGATTCharacteristic } | null> {
  try {
    const rx = await service.getCharacteristic(profile.rx)
    const tx = profile.tx === profile.rx ? rx : await service.getCharacteristic(profile.tx)
    const canWrite = rx.properties.write || rx.properties.writeWithoutResponse
    const canNotify = tx.properties.notify || tx.properties.indicate
    if (canWrite && canNotify) return { rx, tx }
  } catch {
    // Fall through to capability-based lookup below.
  }

  try {
    const chars = await service.getCharacteristics()
    const writable = chars.filter((c) => c.properties.write || c.properties.writeWithoutResponse)
    const notifiable = chars.filter((c) => c.properties.notify || c.properties.indicate)
    if (!writable.length || !notifiable.length) return null
    const rx = writable[0]
    // Prefer a distinct TX characteristic when available, otherwise allow a shared char (HM-10).
    const tx = notifiable.find((c) => c !== rx) ?? notifiable[0]
    return { rx, tx }
  } catch {
    return null
  }
}

async function discoverUart(
  server: BluetoothRemoteGATTServer,
): Promise<{ rx: BluetoothRemoteGATTCharacteristic; tx: BluetoothRemoteGATTCharacteristic } | null> {
  for (const profile of BLE_UART_PROFILES) {
    let service: BluetoothRemoteGATTService
    try {
      service = await server.getPrimaryService(profile.service)
    } catch {
      continue
    }
    const pair = await resolveCharacteristics(service, profile)
    if (pair) return pair
  }
  return null
}

async function writeChunk(
  char: BluetoothRemoteGATTCharacteristic,
  chunk: Uint8Array<ArrayBuffer>,
): Promise<void> {
  // Prefer write-with-response when supported: ATT Write Response gives natural link-layer
  // backpressure so bursts of G-code / HP-GL chunks aren't silently dropped.
  if (char.properties.write && typeof char.writeValueWithResponse === 'function') {
    await char.writeValueWithResponse(chunk)
  } else if (char.properties.writeWithoutResponse && typeof char.writeValueWithoutResponse === 'function') {
    await char.writeValueWithoutResponse(chunk)
  } else if (typeof char.writeValue === 'function') {
    await char.writeValue(chunk)
  } else {
    throw new Error('BLE UART characteristic is not writable')
  }
}

/** A line-splitting transport over an **already granted** `BluetoothDevice` (callers invoke
 *  `navigator.bluetooth.requestDevice` from a user gesture and pass the device here). */
export class WebBluetoothTransport implements FlowLineTransport {
  private encoder = new TextEncoder()
  private framer = new LineFramer()
  private writeQueue: Promise<void> = Promise.resolve()
  private lineCb: (line: string) => void = () => {}
  private flowCb: (xon: boolean) => void = () => {}
  private disconnectCbs: (() => void)[] = []
  private disconnected = false
  private closing = false

  private readonly onNotify = (ev: Event) => {
    const view = (ev.target as BluetoothRemoteGATTCharacteristic | null)?.value
    if (!view || view.byteLength === 0) return
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    this.framer.push(bytes, this.lineCb, this.flowCb)
  }

  private readonly onGattDisconnected = () => {
    if (!this.closing) this.fireDisconnect()
  }

  private constructor(
    private device: BluetoothDevice,
    private rx: BluetoothRemoteGATTCharacteristic,
    private tx: BluetoothRemoteGATTCharacteristic,
  ) {}

  static async open(device: BluetoothDevice): Promise<WebBluetoothTransport> {
    if (!device.gatt) throw new Error('Selected Bluetooth device does not support GATT (BLE).')
    const server = await device.gatt.connect()
    const uart = await discoverUart(server)
    if (!uart) {
      try {
        server.disconnect()
      } catch {
        /* best-effort cleanup */
      }
      throw new Error(
        `No compatible BLE UART service found on ${device.name || 'this device'} (expected Nordic UART, HM-10, ESP BLE SPP, Microchip, u-blox SPS, or FFF0).`,
      )
    }

    const t = new WebBluetoothTransport(device, uart.rx, uart.tx)
    device.addEventListener('gattserverdisconnected', t.onGattDisconnected)
    uart.tx.addEventListener('characteristicvaluechanged', t.onNotify)
    try {
      await uart.tx.startNotifications()
    } catch (e) {
      device.removeEventListener('gattserverdisconnected', t.onGattDisconnected)
      uart.tx.removeEventListener('characteristicvaluechanged', t.onNotify)
      try {
        server.disconnect()
      } catch {
        /* best-effort cleanup */
      }
      throw e
    }
    return t
  }

  private fireDisconnect(): void {
    if (this.disconnected) return
    this.disconnected = true
    for (const cb of this.disconnectCbs) cb()
  }

  write(data: string): Promise<void> {
    const bytes = this.encoder.encode(data)
    const run = async () => {
      if (this.closing || this.disconnected || !this.device.gatt?.connected) {
        throw new Error('Bluetooth device not connected')
      }
      for (let offset = 0; offset < bytes.length; offset += BLE_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + BLE_CHUNK_BYTES)
        await writeChunk(this.rx, chunk)
      }
    }
    const next = this.writeQueue.then(run)
    // Keep the queue alive for subsequent callers even if one write fails.
    this.writeQueue = next.catch(() => {})
    return next
  }

  onLine(cb: (line: string) => void): void {
    this.lineCb = cb
  }

  onDisconnect(cb: () => void): void {
    this.disconnectCbs.push(cb)
  }

  onFlow(cb: (xon: boolean) => void): void {
    this.flowCb = cb
  }

  async close(): Promise<void> {
    this.closing = true
    this.device.removeEventListener('gattserverdisconnected', this.onGattDisconnected)
    this.tx.removeEventListener('characteristicvaluechanged', this.onNotify)
    try {
      await this.tx.stopNotifications()
    } catch {
      /* already disconnected — closing is best-effort */
    }
    try {
      if (this.device.gatt?.connected) this.device.gatt.disconnect()
    } catch {
      /* ditto */
    }
  }
}
