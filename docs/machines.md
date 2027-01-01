# Machines

The editor itself targets an abstract pen plotter: everything upstream of output speaks
machine-neutral terms - positions in page millimeters, a pen index, a pressure from 0 to 1.
A **machine profile** is what turns that into physical motion. Profiles are editable copies seeded
from a preset, and a profile's *kind* (G-code plotter, AxiDraw, GRBL, or HP-GL) comes from that preset.
This page is about setting a machine up; day-to-day plotting - pens, stroke order, preview,
exports - is covered in [plotting](plotting.md).

Common to all kinds:

- **Bed** - the plottable area in mm. The canvas page is exactly the bed.
- **Pens** - the palette. Each pen has a display color, name, and stroke width in mm (used on the
  canvas, in previews, in SVG/PDF/PNG exports, and for flood-fill boundaries; a plotter draws with
  whatever you clamp into it). List order is plot order, and the job pauses between pens so you can
  swap.
- **Fiducial** - an optional registration point. The plot first travels there and pauses, so you
  can line up the paper before the first stroke.

## G-code plotters (`prusa` kind)

Built for a 3D printer with a pen in a spring-loaded holder, but any G-code machine with X/Y motion
and a Z axis fits.

- **Pen offset.** The pen sits away from the nozzle; G-code commands the nozzle, so every commanded
  coordinate is `pen target − offset`, including Z. The area the pen can actually reach (the bed
  intersected with its offset copy) is the drawable region - anything outside is greyed out in the
  editor and clipped from the job.
- **Pen Z.** `up` is travel height, `down` is full pressure. An optional `downLight` (the lightest
  touch) switches per-element pressure on: pressure 0..1 interpolates `downLight` to `down`, and Z
  ramps along a stroke only where pressure actually changes. Without `downLight`, the pen is
  strictly up/down and the pressure control is disabled.
- **Origin.** Bottom-left for most printers; the page-to-machine transform flips Y accordingly. The
  editor always shows top-left/+Y-down page space - only the emitted coordinates and the status-bar
  readout are origin-aware.
- **Preamble / postamble** - machine init and shutdown, verbatim. The initial pen-up is emitted by
  the app (offset-correct); the postamble ends with a high clearance lift on purpose.
- **Pause** - an operator-pause macro with a `{message}` placeholder (e.g. `M0`), used for pen
  swaps and the fiducial stop. Leave it empty for machines with no way to pause.

## EBB plotters (`axidraw` kind)

AxiDraw machines and EBB-compatible plotters like the iDraw family. The app is the whole
toolchain for this kind: it plans the motion itself - trapezoidal acceleration,
junction-deviation cornering - and streams it to the EBB board live over Web Serial. Plotting
happens with the Plot button; there is no exported file in between.

- **No endstops.** Home is wherever you park the carriage (top-left, against both stops); the
  board's step counters are zeroed there when a plot starts, and position is dead-reckoned from
  then on.
  Every job - including a cancelled one - ends by walking back to home. If the connection drops
  mid-plot, re-park before plotting again.
- **Pausing lands at rest.** The plan guarantees zero-velocity points at least every few seconds;
  pause (from the app or the board's button) takes effect at the next one, so resume is exact.
- **Pauses prompt in the app.** There is no LCD, so pen swaps and the fiducial stop drain the
  motion queue and raise a dialog instead.
- **Motion and servo settings** - speeds, acceleration, cornering tolerance, servo up/down
  positions and timing - live on the profile and are editable like everything else.

## GRBL plotters (`grbl` kind)

Covers the wide world of GRBL 1.1 machines - EleksDraw-style servo plotters, CNC conversions,
homebuilt CoreXY frames. Two outputs from the same job: download GRBL-flavored G-code for any
sender, or stream it live over Web Serial (the file and the stream are byte-for-byte the same
moves). Unlike the AxiDraw, the firmware does its own motion planning - the app just streams
lines and follows along.

- **Pen actuation is a choice.** A real Z axis (with the same `up`/`down`/`downLight` pressure
  model as G-code plotters), or a servo on the spindle-PWM pin driven with `M3 S…` - the common
  cheap-plotter setup. Servo `S` semantics vary between firmware forks; the profile's pen-test
  button is there to dial the values in.
- **Homing is a choice.** With limit switches, enable *Home first* and every job starts from `$H`.
  Without them (most hobby plotters), the job's origin is wherever the pen sits when it starts -
  park it at the page origin, like an AxiDraw. Either way the work zero is written with `G10 L20`,
  so even a cancelled job can walk back home.
- **Diode lasers work too.** On GRBL in laser mode (`$32=1`) the servo pen's `M3 S` is laser
  power: up `S0` = off, down = power (out of `$30`), settle times 0 so no dwell burns a dot. Pick
  *Atomstack A5 Pro+ (dry run, laser off)* to trace a job with the beam off - every pen-down is
  sent as `S0`, whatever the power setting says - and *Atomstack A5 Pro+ (LASER)* to burn. Both
  home first (endstops front-left; switch the origin to top-left for back-left switches). The
  *Dry run* checkbox in Machine settings flips any laser profile between the two. While the laser
  is armed, a red banner sits in Machine settings, the plot bar shows *Laser on*, and plotting,
  generating G-code and the pen test each ask you to confirm a red warning first. Laser output is
  on/off only - no pressure, no per-pen power.
- **The live view follows the machine.** While streaming, the board's own position reports drive
  the playhead and progress - what you see is where the pen actually is, not an estimate.
- **Pausing lands between strokes** (pen up, queue drained), so resume is exact. Stopping a plot
  feed-holds, resets the controller, lifts the pen, and returns to the origin.
- **Connection.** Streaming uses Web Serial at the profile's baud rate (default 115200), or Web
  Bluetooth for Bluetooth Low Energy (BLE) serial bridges (Nordic UART / NUS, HM-10, ESP BLE SPP,
  Microchip Transparent UART, u-blox SPS, and FFF0). GRBL boards have no fixed USB identity, so the
  port picker shows every serial device - the app verifies it's talking to GRBL by its welcome
  banner.

## HP-GL cutters (`hpgl` kind)

Vinyl cutters such as the SK-720T speak HP-GL. With a pen holder in place of the blade they plot
like any pen plotter. Two outputs from the same job: download a `.plt` file for the cutter's own
software, or stream it live over Web Serial.

- **Setup on the cutter.** Fit the pen holder and set the blade offset to 0 on the cutter's panel.
  Pens need far less force than a blade - start low.
- **Online, not Leave.** The cutter takes data only from its normal screen (speed and force
  shown). In Leave mode it is offline and ignores the computer.
- **The job starts at the cutter's origin.** Coordinates are absolute from the cutter's own origin,
  and the cutter returns there by itself at the end of every job - so place the artwork on the page
  relative to that corner, and use the fiducial to line the paper up.
- **Orientation.** HP-GL counts up from the origin corner, so the default origin is bottom-left.
  If a test plot comes out mirrored, switch the origin to top-left. Which axis runs along the
  carriage varies by cutter - keep both bed sides within the cut width.
- **Speed and force** go out as `VS` and `FS` at the start of the job. Leave them at 0 to use the
  cutter's panel settings.
- **The cutter reports nothing back.** Progress shows what has been sent, and the pen trails it by
  the cutter's buffer. Pen swaps and the fiducial stop prompt in the app once everything before
  them has been sent - wait until the cutter has stopped moving before you continue. Pausing
  stops sending at the next stroke; stopping a plot sends pen-up and the walk home, which run
  once the cutter has drawn what it already received.
- **Holding still.** Cutters read a gap in the data as the end of the job and drive back to their
  origin. While a plot is paused or waiting at a prompt, the app keeps re-sending the head's
  current position twice a second so it stays put.
- **Go to fiducial.** With the cutter connected, this button moves the head (pen up) to the
  fiducial without plotting and holds it there, so you can check where it lands on the medium and
  line up the paper; *Back to origin* returns it. Plot stays disabled while the head
  is away.
- **Several pens in a downloaded file.** HP-GL has no operator pause; the file selects the next
  pen with `SP`, which multi-pen plotters follow and single-tool cutters ignore. For several colors
  on a cutter, plot live.
- **Connection.** The cutter must show up as a serial port - over USB (usually a CH340 USB-serial
  chip; macOS may need its driver) or a USB-RS232 adapter on its COM port. Some cutters present
  their USB port as a printer instead; Web Serial can't see those, so use the COM port or the
  `.plt` download. Baud rate (default 9600) and flow control (default XON/XOFF) must match the
  cutter's settings, or its buffer overflows mid-job. The cutter sends no greeting, so the app
  can't check what it is talking to - pick the right port.
- **XON/XOFF vs. RTS/CTS.** The browser has no XON/XOFF of its own, so under XON/XOFF the app
  sends at the baud rate and keeps only a few bytes ahead of the cable. A cutter that cuts
  straight lines across the sheet or crashes mid-job lost bytes to an overflowing buffer. If your
  cable carries RTS/CTS, choose hardware flow control: the operating system then stops the data
  the moment the cutter asks.

### Camera registration

A small ESP32-CAM clamped in the tool holder can find three printed registration marks
(Silhouette-style: a square and two L-shaped corners) on a sheet, so the cutter cuts a printed
design in the right place even when the sheet is shifted, rotated, or slightly skewed. It works
with live streaming only.

**Requirements**

- Run Kurvengefahr on `http://localhost`. The HTTPS site cannot load an HTTP camera.
- The camera runs the standard ESP32 `CameraWebServer` firmware; its still-image URL looks like
  `http://<ip>/capture`. VGA resolution is recommended. Focus the lens to the working distance.

**One-time setup** (Machine tab, *Camera registration*)

1. Set *Mode* to *Registration mode* (all camera controls, calibration, offsets, and mark layout
   settings are hidden in *Manual mode*).
2. Enter the *Camera URL*.
3. Set the *Soft limit*: the furthest carriage travel with the camera fitted. It applies to camera
   moves and to cut jobs, and only in *Registration mode*.
4. Before the first search, check the carriage direction: *Jog* +Y must move the head left.
5. Load a printed sheet and press *Calibrate camera*. It uses the square under the camera, or
   sweeps along the carriage in rows to find it, then moves 3 mm along X and Y to learn the camera
   scale. You can skip this step: *Measure sheet* calibrates first when there is no calibration.
6. Set the *Mark layout* if your print differs from the Proxies at Home sheet. The picture shows
   the printed sheet with the square and the two corner marks. Click the sheet corner where your
   print has the square: the layout flips across the sheet. *Rotate 90°* turns sheet and marks a
   quarter turn, for a sheet printed the other way up (the long side of the marks becomes the
   short one). *Mark inset* is the template's registration inset (Proxies at Home puts it in the
   file name, `5mm_inset`; the default is 10) and places all three marks for it. *Mark positions* holds the sheet size (A4 by default) and the exact numbers from
   the template: moving the square moves all three marks, a corner moves alone. The sheet's
   top-left corner is the page origin. If *Measure sheet* stops because a corner lies a few mm off
   the layout's distance, the mark inset is wrong or the print is not at 100 % scale. Set the
   template's inset rather than editing the positions to match: a print that came out a little
   small is then measured at its real scale and cut to match it. When the positions match no
   inset, the panel says so.

In *Registration mode*, every live HP-GL cut is refused until the sheet is measured. Switch back to
*Manual mode* for plain plotting (your saved camera URL and calibration settings are kept).
Recalibrate after moving the camera or changing its resolution.

While calibrating or measuring, the section lists each step (where it looks, what it found, why a
mark was skipped) and ends with the result or the reason it stopped. A map of the cutter, seen
from the front with the origin bottom right, follows the head live: the red dot is the head, the
ring the camera's view, faint marks the last sheet, solid marks the ones measured so far.

The arrow pad jogs the head by the chosen step (1 to 250 mm) as seen from the front; the Ø in its
middle sends it back to the origin. *Go to X / Y* moves it to a machine position (*Here* fills in
the current one), and once a sheet is measured, one button per mark moves the camera over that
mark of the last sheet. Moves past the soft limit, below the carriage origin, or more than 300 mm
along the feed are refused.

**Per sheet**

1. Import the template SVG with *Keep original position*, so the artwork sits where the marks
   expect it.
2. Load the printed sheet and press *Measure sheet*. The head searches for the three marks, centers
   on each, and measures it. The first sheet scans the carriage in rows 5 mm apart; later sheets start where the marks
   were last time. To start from a different spot, jog onto a mark first.
3. Optional, once after setup: run a *Test cut* (it needs a measured sheet). It cuts a 7.99 mm
   square 1 mm around the square mark. Measure the white rim left around the cut. Knife offset X
   and Y use the jog axes: a positive value shifts the cut the way the *Jog* +X / +Y button moves
   the head. If the rim is wider on one side, shift the cut towards that side by half the
   difference. The picture under the two fields shows the shift as seen from the front: the
   print grey, the cut red, the shift drawn 8 times larger.
4. Swap the camera for the knife at the origin and cut.

Each registration is used by one cut job, so measure again for the next sheet. To cut the same
sheet again without moving it, press *Plot* and confirm *Cut again*: it reuses the last
measurement. Test cuts do not use it up.

The head never goes below the carriage origin (it would hit the frame) or past the *Soft limit*.
Behind the feed origin is fine: a mark printed right at the sheet edge or a slightly skewed sheet's
far corner is still measured.

**Limits**

- Three marks only: an affine fit. Scale must be within 0.98 to 1.02 and shear within 0.5 degrees.
  You get a warning when a sheet's distortion differs noticeably from the previous sheet's.
- Live streaming only; the `.plt` download is not registered.
- Camera settings are stored per browser, not in the document.
- Holographic and glitter stock work, but the marks need contrast: print them solid black, and
  keep strong reflections off the marks.

### Scan mode and lens distortion

Switch *Mode* to *Scan mode* to sweep the camera across a rectangular area of the workplace (page
mm: *Scan X*, *Scan Y*, *Width*, *Height*, and *Overlap %*) and stitch the frames into one image
displayed underneath your artwork on the canvas.

- Uses the same camera URL, calibration, jog pad, knife offset, and soft limit as *Registration
  mode*, without sheet measuring or registration mark searching.
- The configured scan region is outlined in blue on the canvas before scanning, and the stitched
  image updates live after each captured tile.
- **Lens distortion correction** lives in both *Registration mode* and *Scan mode* under *Lens
  distortion* and is saved per machine profile in browser storage. Adjust `k1` / `k2` with the
  optional reference grid enabled until straight lines look straight, or run *Auto-calibrate lens*
  over the square mark to fit `k1` and the camera matrix automatically. Negative `k1` corrects
  barrel distortion.
