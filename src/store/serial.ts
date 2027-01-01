// Shared state for the direct machine connection (AxiDraw/EBB, GRBL or HP-GL — one at a time,
// over either Web Serial or Web Bluetooth / BLE). The machine inspector renders connect/disconnect
// from it, and the toolbar gates the Plot button on the same `connected` flag. The live protocol
// instance is module state here — it's a transport handle, never persisted (Web Serial grants
// persist per-origin via `getPorts()`; Web Bluetooth connects on explicit user gesture).
//
// Port identification differs by kind: the EBB has a fixed USB id (filterable, probe-able); GRBL
// boards hide behind a zoo of CH340/FTDI/Arduino bridges, so the picker is unfiltered and the
// handshake — wait for the `Grbl 1.1x` banner the DTR auto-reset prints, poke with a soft reset
// if it doesn't come (no-DTR adapters or BLE bridges) — is what tells a GRBL board from
// everything else.
import { create } from 'zustand'
import { Ebb } from '../output/ebb/protocol'
import { EBB_USB, isEbbPort } from '../output/ebb/transport'
import { Grbl } from '../output/grbl/protocol'
import {
  BLE_OPTIONAL_SERVICES,
  WebBluetoothTransport,
  webBluetoothSupported,
} from '../output/serial/bluetooth'
import {
  WebSerialTransport,
  webSerialSupported,
  type FlowLineTransport,
} from '../output/serial/transport'
import { toast } from './toast'

export type SerialKind = 'axidraw' | 'grbl' | 'hpgl'
export type DirectTransportKind = 'webserial' | 'webbluetooth'

type Device =
  | { kind: 'axidraw'; ebb: Ebb }
  | { kind: 'grbl'; grbl: Grbl }
  | { kind: 'hpgl'; link: FlowLineTransport }

let device: Device | null = null

/** The live EBB connection, or null. The plot session and the inspector's servo-test use this. */
export function currentEbb(): Ebb | null {
  return device?.kind === 'axidraw' ? device.ebb : null
}

/** The live GRBL connection, or null. The plot session and the inspector's pen-test use this. */
export function currentGrbl(): Grbl | null {
  return device?.kind === 'grbl' ? device.grbl : null
}

/** The live HP-GL port, or null. */
export function currentHpgl(): FlowLineTransport | null {
  return device?.kind === 'hpgl' ? device.link : null
}

/** How to open a port: baud for real UARTs, plus flow control for HP-GL devices. */
export interface PortSettings {
  baudRate?: number
  flowControl?: 'software' | 'hardware' | 'none'
}

interface SerialStore {
  /** Does this browser support Web Serial at all? */
  supported: boolean
  /** Does this browser support Web Bluetooth (BLE) at all? */
  bleSupported: boolean
  connected: boolean
  /** Active transport when connected, or null. */
  transport: DirectTransportKind | null
  /** Friendly device name when known (e.g. BLE advertised name), or null. */
  deviceName: string | null
  /** The board's firmware banner, e.g. `EBBv13… Version 3.0.3` or `Grbl 1.1h ['$' for help]`. */
  version: string | null
  connecting: boolean
  /** Which transport is currently in the middle of connecting, or null. */
  connectingVia: DirectTransportKind | null
  /** An HP-GL head was sent off its job start (go-to-fiducial) and hasn't come back — plotting
   *  now would start from the wrong point. Cleared on return or disconnect. */
  headAway: boolean
  setHeadAway: (away: boolean) => void
  /** Re-open an already-granted Web Serial port of this kind — no permission prompt. Idempotent. */
  probe: (kind: SerialKind, settings?: PortSettings) => Promise<void>
  /** Ask the user to grant a Web Serial port (needs a user gesture), then open it. */
  connect: (kind: SerialKind, settings?: PortSettings) => Promise<void>
  /** Ask the user to pick a BLE device via Web Bluetooth (needs a user gesture), then open it. */
  connectBluetooth: (kind: SerialKind) => Promise<void>
  disconnect: () => Promise<void>
}

const DISCONNECTED_STATE: Partial<SerialStore> = {
  connected: false,
  transport: null,
  deviceName: null,
  version: null,
  headAway: false,
}

async function attachTransport(
  kind: SerialKind,
  link: FlowLineTransport,
  meta: { via: DirectTransportKind; deviceName?: string | null },
  set: (p: Partial<SerialStore>) => void,
): Promise<void> {
  const deviceName = meta.deviceName ?? null
  if (kind === 'axidraw') {
    const next = new Ebb(link)
    next.onDisconnect(() => {
      if (device?.kind === 'axidraw' && device.ebb === next) {
        device = null
        set(DISCONNECTED_STATE)
      }
    })
    let version: string
    try {
      version = await next.version()
    } catch {
      await next.close()
      toast.error(
        meta.via === 'webbluetooth'
          ? 'No EBB response from that BLE device — check that it is an AxiDraw/EBB plotter.'
          : 'No EBB response from that port.',
      )
      return
    }
    device = { kind, ebb: next }
    set({ connected: true, transport: meta.via, deviceName, version })
    return
  }
  if (kind === 'hpgl') {
    // HP-GL devices are silent — there's no banner to identify them by, so any device the user
    // picks is taken at its word.
    link.onDisconnect(() => {
      if (device?.kind === 'hpgl' && device.link === link) {
        device = null
        set(DISCONNECTED_STATE)
      }
    })
    device = { kind, link }
    set({ connected: true, transport: meta.via, deviceName, version: null })
    return
  }
  const next = new Grbl(link)
  next.onDisconnect(() => {
    if (device?.kind === 'grbl' && device.grbl === next) {
      device = null
      set(DISCONNECTED_STATE)
    }
  })
  // Identity handshake: opening a USB serial port toggles DTR, which resets most boards → banner.
  // A no-DTR adapter or a BLE bridge (no DTR line) stays silent; a soft reset provokes the banner.
  let banner: string
  try {
    banner = await next.waitBanner(meta.via === 'webbluetooth' ? 300 : 2500)
  } catch {
    try {
      banner = await next.softReset(2500)
    } catch {
      await next.close()
      toast.error(
        meta.via === 'webbluetooth'
          ? "No GRBL banner from that BLE device — doesn't look like a GRBL board."
          : "No GRBL banner from that port — doesn't look like a GRBL board (check the baud rate).",
      )
      return
    }
  }
  device = { kind, grbl: next }
  set({ connected: true, transport: meta.via, deviceName, version: banner })
}

async function openSerialPort(
  kind: SerialKind,
  port: SerialPort,
  { baudRate, flowControl }: PortSettings,
  set: (p: Partial<SerialStore>) => void,
): Promise<void> {
  const rate = kind === 'axidraw' ? 9600 : kind === 'hpgl' ? (baudRate ?? 9600) : (baudRate ?? 115200)
  const flow = kind === 'hpgl' && flowControl === 'hardware' ? 'hardware' : 'none'
  const link = await WebSerialTransport.open(port, rate, flow)
  await attachTransport(kind, link, { via: 'webserial' }, set)
}

export const useSerial = create<SerialStore>((set, get) => ({
  supported: webSerialSupported(),
  bleSupported: webBluetoothSupported(),
  connected: false,
  transport: null,
  deviceName: null,
  version: null,
  connecting: false,
  connectingVia: null,
  headAway: false,
  setHeadAway: (headAway) => set({ headAway }),

  probe: async (kind, settings = {}) => {
    const s = get()
    if (!s.supported || s.connected || s.connecting) return
    set({ connecting: true, connectingVia: 'webserial' })
    try {
      // The EBB is identified by USB id. For GRBL any granted non-EBB port is a candidate — with
      // several grants the first one wins; an explicit Connect resolves any ambiguity.
      const ports = await navigator.serial.getPorts()
      const port = kind === 'axidraw' ? ports.find(isEbbPort) : ports.find((p) => !isEbbPort(p))
      if (port) await openSerialPort(kind, port, settings, set)
    } catch {
      // Port already held elsewhere (another tab?) or vanished — stay disconnected; the user can
      // hit Connect explicitly.
    } finally {
      set({ connecting: false, connectingVia: null })
    }
  },

  connect: async (kind, settings = {}) => {
    const s = get()
    if (!s.supported || s.connected || s.connecting) return
    set({ connecting: true, connectingVia: 'webserial' })
    try {
      // GRBL boards and HP-GL devices have no reliable USB identity — show every port.
      const port = await navigator.serial.requestPort(kind === 'axidraw' ? { filters: [EBB_USB] } : {})
      await openSerialPort(kind, port, settings, set)
    } catch {
      // user dismissed the picker, or the port failed to open — leave state as-is
    } finally {
      set({ connecting: false, connectingVia: null })
    }
  },

  connectBluetooth: async (kind) => {
    const s = get()
    if (!s.bleSupported || s.connected || s.connecting || !navigator.bluetooth) return
    set({ connecting: true, connectingVia: 'webbluetooth' })
    let btDevice: BluetoothDevice
    try {
      btDevice = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: BLE_OPTIONAL_SERVICES,
      })
    } catch {
      // User dismissed the BLE device chooser (NotFoundError) or permission denied.
      set({ connecting: false, connectingVia: null })
      return
    }
    try {
      const link = await WebBluetoothTransport.open(btDevice)
      await attachTransport(kind, link, { via: 'webbluetooth', deviceName: btDevice.name ?? null }, set)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to connect to BLE device.')
    } finally {
      set({ connecting: false, connectingVia: null })
    }
  },

  disconnect: async () => {
    const gone = device
    device = null
    set(DISCONNECTED_STATE)
    if (gone?.kind === 'axidraw') await gone.ebb.close()
    else if (gone?.kind === 'grbl') await gone.grbl.close()
    else if (gone?.kind === 'hpgl') await gone.link.close()
  },
}))
