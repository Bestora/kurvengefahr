// Byte transport under the serial protocols (EBB, GRBL, HP-GL): a line-oriented duplex channel.
// `WebSerialTransport` wraps a granted Web Serial port and `WebBluetoothTransport` (in
// `bluetooth.ts`) wraps a BLE GATT UART device; each machine family's mock fakes its device for
// tests and hardware-free development. The protocol layers (`Ebb`, `Grbl`) are transport-agnostic
// — anything line-based fits this interface.

export interface LineTransport {
  /** Write raw bytes (a terminated command line, or a bare real-time byte). Writes are ordered. */
  write(data: string): Promise<void>
  /** Register the single line consumer. Lines are delivered CR/LF-stripped, non-empty. */
  onLine(cb: (line: string) => void): void
  /** Register a disconnect consumer (unplug, or a fatal read/write error); several may be
   *  registered. Each fires once. */
  onDisconnect(cb: () => void): void
  close(): Promise<void>
}

/** A line transport that also surfaces XON/XOFF software flow-control bytes (used by HP-GL). */
export interface FlowLineTransport extends LineTransport {
  /** Register the XON (true) / XOFF (false) consumer — software flow control from the device. */
  onFlow(cb: (xon: boolean) => void): void
}

const XON = 0x11
const XOFF = 0x13

/** Incremental byte-stream framer shared by Web Serial and Web Bluetooth transports: strips
 *  XON/XOFF control bytes into `onFlow` and splits UTF-8 chunks on any run of CR/LF into lines. */
export class LineFramer {
  private decoder = new TextDecoder()
  private buffer = ''

  push(value: Uint8Array, onLine: (line: string) => void, onFlow: (xon: boolean) => void): void {
    // XON/XOFF are single control bytes, never part of a line.
    let bytes = value
    if (bytes.some((b) => b === XON || b === XOFF)) {
      for (const b of bytes) if (b === XON || b === XOFF) onFlow(b === XON)
      bytes = bytes.filter((b) => b !== XON && b !== XOFF)
    }
    this.buffer += this.decoder.decode(bytes, { stream: true })
    // Tolerant framing: the EBB's legacy replies mix <CR><NL> and <NL><CR> orders per
    // command, so split on any run of terminators and drop empties.
    const parts = this.buffer.split(/[\r\n]+/)
    this.buffer = parts.pop() ?? ''
    for (const line of parts) {
      if (line) onLine(line)
    }
  }
}

export function webSerialSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serial' in navigator
}

/** A line-splitting transport over an **already granted** `SerialPort` (callers do the
 *  `requestPort`/`getPorts` dance — that needs a user gesture and belongs to the store). */
export class WebSerialTransport implements FlowLineTransport {
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private encoder = new TextEncoder()
  private lineCb: (line: string) => void = () => {}
  private flowCb: (xon: boolean) => void = () => {}
  private disconnectCbs: (() => void)[] = []
  private disconnected = false
  private closing = false

  private constructor(private port: SerialPort) {}

  /** Open the port and start the read loop. The baud rate matters for real UARTs (GRBL boards);
   *  a USB-CDC device (the EBB) ignores it, but Web Serial requires one either way. `hardware` =
   *  RTS/CTS, done by the OS; XON/XOFF has no Web Serial support and is surfaced via `onFlow`. */
  static async open(port: SerialPort, baudRate: number, flowControl: 'none' | 'hardware' = 'none'): Promise<WebSerialTransport> {
    await port.open({ baudRate, flowControl })
    const t = new WebSerialTransport(port)
    t.writer = port.writable!.getWriter()
    port.addEventListener('disconnect', () => t.fireDisconnect())
    void t.readLoop()
    return t
  }

  private async readLoop(): Promise<void> {
    const framer = new LineFramer()
    try {
      while (this.port.readable && !this.closing) {
        const reader = this.port.readable.getReader()
        this.reader = reader
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            framer.push(value, this.lineCb, this.flowCb)
          }
        } finally {
          reader.releaseLock()
        }
      }
    } catch {
      // Fatal read error (device unplugged mid-read) — treated as a disconnect below.
    }
    if (!this.closing) this.fireDisconnect()
  }

  private fireDisconnect(): void {
    if (this.disconnected) return
    this.disconnected = true
    for (const cb of this.disconnectCbs) cb()
  }

  async write(data: string): Promise<void> {
    if (!this.writer) throw new Error('serial port not open')
    await this.writer.write(this.encoder.encode(data))
  }

  onLine(cb: (line: string) => void): void {
    this.lineCb = cb
  }

  onDisconnect(cb: () => void): void {
    this.disconnectCbs.push(cb)
  }

  /** Register the XON (true) / XOFF (false) consumer — software flow control from the device. */
  onFlow(cb: (xon: boolean) => void): void {
    this.flowCb = cb
  }

  async close(): Promise<void> {
    this.closing = true
    // Cancelling the reader resolves the pending read() as done, which lets the read loop
    // release its stream lock — a locked readable would make port.close() throw.
    try {
      await this.reader?.cancel()
    } catch {
      /* the stream may already be errored — closing is best-effort */
    }
    try {
      await this.writer?.close()
    } catch {
      /* ditto */
    }
    this.writer = null
    try {
      await this.port.close()
    } catch {
      /* ditto */
    }
  }
}
