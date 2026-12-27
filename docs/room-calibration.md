# Room calibration

Open **Client → Room calibration** on the Manager that owns the speakers
or use the Manager on the shared Snapserver. Connect a USB measurement microphone to the computer running
the browser. Use HTTPS or localhost and a browser with AudioWorklet.
CamillaDSP must be enabled and running on each selected output.

For LAN testing, [enable local HTTPS](installation.md#local-https-for-testing)
in **Security** on each Manager. Verify both certificates and sign in on
both HTTPS origins before linking. Set up the room plan on the HTTPS origin
you will use for measurement.

## Find Managers automatically

Update the Managers to v0.11.3 or later and enable local HTTPS on the
hosts you want to find. Opening calibration asks the local Manager to
look for nearby Managers. **Find Managers** repeats the search.

- **Matches Snapcast** means an announcement matches a configured server
  address or the IP of a connected or authorized output.
- **Detected** means a Manager replied on the LAN. Select its card to
  fill the HTTPS address, including any custom port.
- **Suggested** means only the Snapcast address is known. The wizard
  suggests HTTPS port 3443. Confirm the address or edit it before use.

A unique match is filled in automatically. Verify the host before signing
in or granting access. Discovery does not authorize playback or DSP edits.
For a separate Snapserver and two speaker Managers, first authorize both
sets of outputs on the server. Then expand **Add outputs from another
Manager** and choose the subwoofer host. Only IPs of authorized clients
are shared by the playback window for matching.

Discovery uses IPv4 mDNS on the local network (UDP 5353, service
`_snapmanager._tcp.local`). Managers with native HTTPS active reply with
their hostname, local IP, installation mode and HTTPS port. Set
`SNAPMANAGER_DISCOVERY=0` in the Manager service environment and restart
it to disable mDNS announcements and browsing on that host. Address
suggestions from Snapcast still work. For NPMplus, use your HTTPS proxy
address. If multicast is filtered or the hosts are on separate networks,
the manual connection fields remain available.

## Start from a Snapclient-only Manager

The browser captures the microphone and calculates proposals. CamillaDSP on
the Snapclient processes the sound and stores the correction. Snapserver
temporarily delivers the same test signal to the chosen outputs on their
normal synchronized playback path. It does not store EQ filters.

1. Update both Managers to v0.11.2 or later. Sign in to the Manager on
   the Snapserver host from the same browser before connecting.
2. Under **Sweep playback**, check **Snapserver runs on another Manager**
   (selected automatically in client-only mode). Use the HTTPS address of
   that **Manager**, such as `https://192.168.1.20:3443`. Select
   **Connect Snapserver**. Allow popups.
3. In the popup check the origin, select only the Snapclient IDs to
   measure and select **Authorize sweeps**. Leave this window open.
   Permission ends when you disconnect, close the window or reach 30 minutes.
4. Return to the Snapclient Manager. Select the corresponding zones on the
   plan. Use **Find microphones → Test microphone** and speak for three
   seconds. This checks input only and plays nothing. A built-in mic can
   help check connectivity. Use a measurement mic for actual corrections.
5. Lower playback volume and select **Measure**. If you hear nothing,
   check that Snapserver has the correct connected clients, that the
   amplifier and CamillaDSP are unmuted and that audio reaches the speakers.
   The Snapserver host needs its local HTTP JSON-RPC service on port 1780.
   The browser communicates with the two Managers using separate sessions.

## Link another Manager for additional speakers

1. Sign in to both Managers in the same browser. Each needs its own origin.
   With NPMplus, use two HTTPS hostnames, each proxying the Manager at the
   root path including its own `/api`. Allow popups for the coordinator.
2. Expand **Calibrate with a second Manager** or **Add outputs from another Manager** from the measuring window. Enter
   the other Manager's HTTPS address and select **Connect Manager**.
3. In the popup, verify the requesting origin and share only the required
   outputs. Keep the window open. Each Manager uses its own signed-in
   session. The popup shares output identities, DSP settings and approval
   results over a temporary browser MessageChannel.
4. Select the shared subwoofer output alone or alongside local outputs.
   All selected Snapclients must be connected to the **same Snapserver**
   with distinct client IDs. Mute other audible outputs in those groups
   before starting. Keep unrelated sources in the room quiet.

If the popup cannot connect, reopen calibration from the sidebar after
signing in. Check that the reverse proxy preserves the app's
`Cross-Origin-Opener-Policy` headers. The coordinator uses
`same-origin-allow-popups` on `/client/calibration` and the second window
uses `unsafe-none` on `/client/calibration/link`. Keep other routes unchanged.
The automatic sweep uses a temporary loopback stream on the Snapserver
host. The browser needs no direct access to Snapcast or CamillaDSP ports.

## Align mains and subwoofers before EQ

Select at least two outputs and enable **Align subwoofer phase, polarity and
delay**. Mark each subwoofer output. Unmarked outputs form a single reference
for the mains, preserving the balance and timing between those zones. Use
the sub's active low-pass frequency, a common high-pass on the mains, or
enter a crossover from 45 to 225 Hz. This value only selects the analysis
band. Use the same Manager version on both machines.

Lower the volume. Keep the microphone still until **all** sweeps for a seat
are complete. Each sweep takes about 20 seconds. Two short 700–3100 Hz chirps
play through the full system around each 25–450 Hz sweep. The shared
acoustic reference lets the browser compensate for different recording
starts and estimate clock drift. During isolated sweeps Snapserver temporarily
mutes the other clients between chirps. These outputs must support Snapcast
mute. Avoid changing volume or routing during a sequence.

The browser checks the measured combined response against the complex sum
of the isolated responses. Unstable timing, inconsistent sums or insufficient
overlap block the proposal. For each sub output, the assistant searches
relative delays of ±20 ms in 0.1 ms steps and both polarities over an octave
around the crossover. It prefers simpler corrections and can add a single
second-order all-pass on that sub when the extra phase rotation helps. It
skips that option if an enabled all-pass is present or no EQ slot is free.
The final check requires a mean increase of at least 0.2 dB in the predicted
sum and rejects a loss greater than 0.5 dB at any measured seat.

Each sub shows its mean absolute phase difference from the summed mains
before and after the proposed change. These angles use the overlapping
frequency samples across the measured seats. Zero degrees indicates
agreement. The change in dB is the predicted effect on the combined
level around the crossover, with a separate value for each seat when
there are multiple measurements.

The result is a relative alignment for the measured seats. A late sub can
require delaying the mains instead. Each change applies equally to both
channels on an output, preserving existing channel differences. Review the
increments before saving. Improved summation can increase playback level.
After automatic verification, turn off alignment and take fresh measurements
for EQ. Recheck alignment after EQ since filters can also affect phase.

## Measure and review EQ

1. Set the actual crossovers and playback levels before measuring. Enter the
   room dimensions, surface finishes and each speaker's location and model.
   Identical models share one editable profile. A wired group gets one EQ
   per DSP output. Plans and profiles persist in the coordinator's browser.
2. Lower playback volume before the first sweep. Select the microphone,
   move it to M1 and press **Measure**. Keep the mic still for the combined
   sweep and all the individual sweeps at that position. Repeat at other
   seats. Maintain the same gain throughout. Audio stays in the browser.
3. Review each output. In separate mode, a peak must appear both in that
   output and in the combined response. Linked multi-output measurements
   always use separate mode. Toggle the room estimate to compare cuts on
   the same recording. The green curve predicts the individual EQ response.
4. Save only after reviewing the proposed filters. Approve remote cuts in
   the second window first. Each Manager saves independently. If the link
   drops or either save fails, check both EQs before measuring again. A
   completed remote save remains in effect if the local save fails.
5. Leave the mic in place for automatic verification. Keep the second
   window open until all measurements are complete. Closing it ends the
   link. Reconnect to reuse remote speaker locations.

## Compare the measurements

Saving EQ or alignment repeats the full sweep sequence at the last measured
position once all required saves succeed. Check the position named in the
confirmation. Keep the microphone position, input gain and playback levels
fixed. If you stop verification or the recording fails, use **Verify** to
retry without applying the changes a second time. Stopping keeps the saved
DSP settings.

For multiple positions, move the microphone to each remaining point and
select **Verify** there. The comparison includes only paired positions. View
one position or the power average of all verified positions. Separate EQ
measurements also offer a zone selector.

The dashed line shows the original recording and the solid line shows the
new recording. Both use the original median in the shaded band as 0 dB.
The values describe relative response, not calibrated sound pressure.

- For EQ, the change is the reduction in peak-to-trough variation in the
  shaded band. A negative value indicates more variation.
- For alignment, the change is the measured combined level difference
  across the union of the crossover octaves. The average gives each position
  equal weight. A negative value indicates less level there.

Measurements stay in memory. Changing the plan, microphone or measurement
mode, leaving the page or disconnecting a selected Manager clears them.

## Interpretation

The 25–450 Hz sweep supports analysis from about 32 to 323 Hz. Active
high-pass and low-pass crossovers and speaker ranges limit filter centres.
The built-in [QSC profiles](https://www.qsys.com/products-solutions/loudspeakers/installed/passive/surface-mount/acousticcoverage-series/)
use the −10 dB frequency limits and 2.83 V sensitivity. Unknown models
default to the full analysis band and unit weight. Diameter is descriptive.

The rectangular model estimates first reflections from six surfaces using
[representative absorption coefficients](https://pyroomacoustics.readthedocs.io/en/latest/pyroomacoustics.materials.database.html).
Below 125 Hz it uses the 125 Hz values. It assumes equal drive, sums the
direct and reflected pressures for each speaker and averages energy across
speakers and measured seats. Treat the result as a heuristic. It can reduce
the strength of measured cuts and cannot create filters by itself.
The assistant proposes up to five peaking cuts per output, limited to 6 dB
each. The EQ step leaves crossover, delay and polarity settings unchanged.
