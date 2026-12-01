// The streaming plot session for HP-GL devices: writes a GrblTape as HP-GL, one command per
// segment. The device reports nothing back — no acks, no position — so this is send-only:
//   • Flow control is the device's: XON/XOFF bytes gate every write here (RTS/CTS, when chosen,
//     is the OS's job and needs nothing from us). With no flow control at all, the OS buffers
//     the whole job and the device must keep up.
//   • Under XON/XOFF, writes are paced to the baud rate: whatever sits in the OS / adapter buffer
//     when the XOFF arrives still goes out, and past the device's headroom it drops bytes - a lost
//     `PU;` cuts a travel move, a mangled number sends the head anywhere. Keeping only
//     SOFT_FLOW_AHEAD bytes ahead of the wire bounds that, however late the main thread reads the
//     XOFF (e.g. busy redrawing the preview).
//   • Progress is what has been *sent*; the pen trails it by the device's buffer.
//   • Pause stops sending at the next stroke start; the device finishes its buffer first.
//   • Operator prompts (fiducial / pen swap) likewise appear once the commands before them are
//     sent, not when the pen gets there — the prompt copy tells the operator to wait.
//   • While paused or prompting, the hold command repeats at the head's position: a gap in the
//     data would read as the end of the job and send the head back to the origin.
//   • Cancel stops sending and appends pen-up + walk home, which run after the buffer drains.
import { SEG } from '../../core/pipeline/planTypes'
import type { GrblTape } from '../../core/pipeline/grblTape'
import { HPGL_HOLD_MS, hpglHoldCommand, hpglInitCommands, hpglSegmentCommand } from '../../core/pipeline/emitHpgl'
import type { HpglProfile } from '../../core/types'
import type { PlotDriver, SessionHooks } from '../session'

/** What the session needs from the port — `WebSerialTransport` fits. */
export interface HpglLink {
  write(data: string): Promise<void>
  onFlow(cb: (xon: boolean) => void): void
  onDisconnect(cb: () => void): void
}

/** Bytes the port may hold beyond what the wire has sent, under XON/XOFF. */
export const SOFT_FLOW_AHEAD = 64

export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
}
const realClock: Clock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
}

export class HpglRun implements PlotDriver {
  /** When (clock ms) the wire will have sent everything written so far. */
  private wireFreeAt = 0
  private pauseFlag = false
  private cancelFlag = false
  private xoff = false
  private fatal: Error | null = null
  private wake: (() => void) | null = null

  constructor(
    private tape: GrblTape,
    private link: HpglLink,
    private profile: HpglProfile,
    private hooks: SessionHooks,
    private clock: Clock = realClock,
  ) {
    link.onFlow((xon) => {
      this.xoff = !xon
      this.wake?.()
    })
    link.onDisconnect(() => {
      this.fatal ??= new Error('plotter disconnected')
      this.wake?.()
    })
  }

  requestPause(): void {
    this.pauseFlag = true
  }

  requestResume(): void {
    this.pauseFlag = false
    this.wake?.()
  }

  requestCancel(): void {
    this.cancelFlag = true
    this.wake?.()
  }

  async run(): Promise<'done' | 'cancelled'> {
    const { tape, hooks } = this
    if (tape.length === 0) return 'done'
    await this.send(hpglInitCommands(this.profile).join(''))
    for (let i = 0; i < tape.length && !this.cancelFlag; i++) {
      if (this.pauseFlag && tape.blockStart[i]) {
        hooks.onPaused()
        await this.hold(i - 1, this.until(() => !this.pauseFlag || this.cancelFlag))
        if (this.cancelFlag) break
        hooks.onResumed()
      }
      const kind = tape.kind[i]
      if (kind === SEG.pauseFiducial || kind === SEG.pausePenswap) {
        const go = await this.hold(i, hooks.prompt(kind === SEG.pauseFiducial ? 'fiducial' : 'penSwap', tape.pen[i]))
        if (!go) this.cancelFlag = true
        continue
      }
      const cmd = hpglSegmentCommand(tape, i)
      if (cmd) await this.send(cmd)
      hooks.onProgress(i)
    }
    if (!this.cancelFlag) return 'done'
    await this.send('PU;PU0,0;')
    return 'cancelled'
  }

  /** Await `wait` while repeating the hold command at segment `at`'s position (every segment
   *  carries where the head is when it runs). Ticks skip while the device has said XOFF. */
  private async hold<T>(at: number, wait: Promise<T>): Promise<T> {
    const cmd = hpglHoldCommand(this.tape.x[at], this.tape.y[at])
    const timer = setInterval(() => {
      if (!this.xoff) this.link.write(cmd).catch(() => {})
    }, HPGL_HOLD_MS)
    try {
      return await wait
    } finally {
      clearInterval(timer)
    }
  }

  private async send(data: string): Promise<void> {
    for (;;) {
      await this.until(() => !this.xoff)
      const wait = this.paceMs(data.length)
      if (wait <= 0) break
      await this.clock.sleep(wait) // then re-check: an XOFF may have come in meanwhile
    }
    await this.link.write(data)
  }

  /** How long to wait before `n` more bytes keep within SOFT_FLOW_AHEAD of the wire; books the
   *  bytes when it is 0. Only under XON/XOFF - RTS/CTS and no flow control leave pacing to the OS. */
  private paceMs(n: number): number {
    if (this.profile.flowControl !== 'software') return 0
    const perMs = this.profile.baudRate / 10 / 1000 // 8N1: 10 bits a byte
    const now = this.clock.now()
    const ahead = Math.max(0, this.wireFreeAt - now) * perMs
    // A command longer than the window goes out alone once the wire is idle.
    // Waits under a byte's time are rounding (a clock step that small may not even advance).
    if (ahead > 0 && ahead + n - SOFT_FLOW_AHEAD >= 0.5) return (ahead + n - SOFT_FLOW_AHEAD) / perMs
    this.wireFreeAt = Math.max(now, this.wireFreeAt) + n / perMs
    return 0
  }

  /** Resolve once `ready()` holds; every flag change wakes the check. Throws on disconnect. */
  private async until(ready: () => boolean): Promise<void> {
    for (;;) {
      if (this.fatal) throw this.fatal
      if (ready()) return
      await new Promise<void>((r) => (this.wake = r))
      this.wake = null
    }
  }
}
