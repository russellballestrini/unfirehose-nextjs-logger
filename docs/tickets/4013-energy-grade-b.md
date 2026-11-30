# 4013: Energy audit to grade B — counters and request ids, no new hardware

**Status:** our side complete 2026-11-30 (items 1–7 shipped, including proxy per-request attribution and monthly report energy grade); remaining node step: apply `energy-counters` + `energy-counters.nvml` on `ryu` (`ai-3060.foxhop.net`)
**Project:** unfirehose-nextjs-logger
**Estimated:** two sessions for our side; fox's steps are minutes each
**Owner:** web session; fox for the node-side steps

## What grade B means

| grade | energy source | timing source |
|---|---|---|
| A | wall meter plus NVML and RAPL counters | per-request ids |
| **B** | **NVML and RAPL cumulative energy counters** | **per-request ids** |
| C | 15-second power samples integrated | bucket share by tokens |
| D | throughput constants | none |

Today everything is C or D. B needs no purchase: both chips carry cumulative
energy counters, and differencing a counter between two reads gives exact
joules for the interval whatever the sampling rate. Measured on
2026-10-26: the 3090 box already has RAPL world-readable; the 4090 has it
root-only (mode 0400); neither box has the NVML Python bindings; RAPL wraps
at `max_energy_range_uj` = 262,143,328,850 µJ, about an hour at 80 W.

## fox's three steps, on the nodes

1. **NVML bindings**, each GPU box: `python3 -m pip install --user nvidia-ml-py`.
   Then this must print two numbers and a delta:
   ```
   python3 -c 'import pynvml as n,time; n.nvmlInit(); h=n.nvmlDeviceGetHandleByIndex(0); a=n.nvmlDeviceGetTotalEnergyConsumption(h); time.sleep(1); print(a, n.nvmlDeviceGetTotalEnergyConsumption(h))'
   ```
   If it raises NotSupported on the 4090, say so on this ticket; GeForce
   boards since Volta report it, but that is the one thing we could not
   verify without the module.
2. **RAPL readable on the 4090**, the way the 3090 already is. Persistent
   across boots with a tmpfiles rule, as root:
   ```
   printf 'z /sys/class/powercap/intel-rapl:0/energy_uj 0444 - - -\n' > /etc/tmpfiles.d/rapl.conf
   systemd-tmpfiles --create /etc/tmpfiles.d/rapl.conf
   ```
   (The kernel made it 0400 after the PLATYPUS side-channel paper; on a
   box we own, reading our own power is the point.)
3. **A request id from the proxy.** When the key-holding proxy (4012 item
   15) forwards to vLLM, set `X-Request-Id` to its own id; vLLM echoes it
   and uses it in its request log, so proxy record and engine log join on
   it. The proxy record per request: id, lane, key id, model, node, start,
   first-token time, end, prompt tokens, generated tokens, cache hits,
   finish reason, status.

## Our side

### 1. Store the counters, not just the watts
`mesh_snapshots` gains `cpu_energy_uj` (sum over RAPL packages, raw) and
`gpu_energy_mj` (NVML total, per GPU summed), plus `energy_source` naming
which counters were read. The local probe already reads `energy_uj` twice
100 ms apart for a watts figure; keep the watts for the live cards, and
record the second read's raw value. The remote probe's shell gains the same
two reads, NVML through a one-line python when the module imports and null
when it does not. Nothing else about sampling changes: 15 seconds, same
ssh multiplexer.

### 2. Energy from deltas, with wrap and reset handling
`node_energy_15m` takes a bucket's energy as the counter difference across
the samples in it when counters are present: RAPL wraps to zero past
`max_energy_range_uj`, so a negative delta adds the range; NVML is 64-bit
and resets only when the driver reloads, so a negative delta there is a
reset and the interval is dropped, not guessed. Falls back to power
integration when counters are null. Each row carries `grade` ('B' from
counters, 'C' from power). Tests: a wrap mid-bucket, a driver reload, a
bucket with one counter present and one absent.

### 3. Measured idle
With `running` and `waiting` on the vLLM samples (02a23cb), idle for a node
is the mean draw over intervals where both were zero for the whole
interval, over the trailing week, instead of the p10 percentile that
inflated under load (4012 item 11). Keep the percentile as fallback for a
node without vLLM and label which one was used.

### 4. Tokens at the same cadence as power
Move the vLLM counter read from five minutes to the sampler's 15-second
tick for hosts that answered last time, so token deltas and energy deltas
share bucket edges. Rows per day go from 288 to 5,760 per model; that is
fine for a counters table and the maintenance rollup folds it like the
mesh rows.

### 5. Request-level attribution, once events arrive
Ingest the proxy's request records under a `proxy` harness (4012 item 15).
For each 15-second energy interval on a node, the requests overlapping it
share the interval's marginal energy by measured work: prefill seconds from
first-token time, decode seconds from end minus first-token, each scaled
by the fraction of the request inside the interval. Allocated energy adds
each request's wall-time share of idle. Store per request: marginal_wh,
allocated_wh, grade. A request with no overlapping counter interval gets
grade C from power samples; with no samples, D from constants.

### 6. Fidelity on every number
Every energy figure the dashboard, fleet page, node page and monthly report
show carries its grade, and the report's electricity lines state which
grade their inputs had. Mixed inputs show the lowest grade present.

## Acceptance
- On the 3090 box, which already has RAPL open, `node_energy_15m` rows read
  grade B for CPU within a day of merge without any node-side change.
- With fox's steps 1 and 2 done, the 4090 reads grade B for both chips.
- A seeded test database with proxy request records produces per-request
  marginal and allocated watt-hours whose sum over an interval equals the
  interval's measured energy, to the millijoule.
- Zero `SQLITE_BUSY` under the 15-second vLLM read on a 7 GB database.

## Outcome, our side (blackops, 2026-10-26)

- **1. Counters stored.** Remote probe: the `RAPL` line keeps both raw reads
  and a `RAPLMAX` line carries each package's wrap range; the shared `nvidia`
  fragment adds an `NVML` line (millijoules per GPU) where `python3 -c
  'import pynvml'` succeeds. Local probe: same two values. Node fields
  `cpuEnergy[{uj,max}]`, `gpuEnergyMj`; snapshot columns `cpu_energy_json`,
  `gpu_energy_mj`. Node side: salt state `energy-counters` (foxhop-states
  7a5c3ea) and `make node-energy-prep HOST=` for a box without salt.
- **2. Energy from deltas, graded.** `energy-counters.ts`: RAPL wrap adds the
  package range once; a backwards NVML step is a driver reload and the
  interval is unknown; a GPU box needs both counters to be measured.
  `node_energy_15m.measured_wh/measured_gpu_wh/grade`; cold rows
  `measured_wh/measured_gpu_wh/energy_grade`, summed not smoothed. The
  estimate columns keep their meaning; measured sits beside them.
- **3. Measured idle.** `measuredIdleWindow`: time-weighted mean draw over
  intervals the engine reported empty (running = 0, waiting = 0, report
  under a minute old), trailing week, six quiet hours minimum; else p10.
  `node_energy_15m.idle_source` says which. Replaces item 11 of 4012.
- **4. Tokens at 15 s.** A `knownOnly` vLLM pass runs on the mesh tick for
  hosts whose metrics port was found; discovery stays at five minutes.
- **6. Grade on the read.** `EnergyHost` carries `grade`, `measuredCoverage`,
  `measuredKwh`, `idleSource`; the fleet attribution table shows the grade
  beside each host and marks an estimated idle with `~`.
- **Not done: 5.** Request-level attribution needs the proxy's per-request
  events (4012 item 15). The monthly report does not yet print a grade.

What to expect live: a RAPL-readable box with no GPU (cammy, guile, blanka,
neoblanka) reads grade B within a few buckets of the deploy; the 3090
stays C until `python3-pynvml` is on it; the 4090 stays C until both of
fox's node steps are applied. Buckets before the deploy stay C forever,
since no counter was stored for them.

## Live, 2026-10-26 12:05 UTC, nine minutes after the deploy

| host | RAPL readable | NVML | first bucket grade |
|---|---|---|---|
| guile (2 sockets, no GPU) | yes | n/a | **B**, measured 2.07 Wh against a 4.92 Wh estimate for the same minute |
| 3090-ai | yes | not installed | C: counters on every sample, GPU half missing by design |
| 4090-ai, cammy, blanka, neoblanka | present, mode 0400 | — | C until `state.apply energy-counters` |

The gap between guile's measured and estimated figures is the part no
counter sees: 251 GB of DIMMs, spinning disks and PSU loss, which the
estimate models and RAPL does not. Both numbers are kept; a reader must
not compare one host's B to another's C. vLLM counters now land every 15
seconds on both GPU boxes; zero `SQLITE_BUSY` since the restart. Salt:
`energy-counters` fleet-wide under os:Ubuntu, `energy-counters.nvml` on
the GPU hosts (foxhop-states 6818327), not yet applied.

## Live, 2026-10-29 21:10 UTC, salt applied from akuma

fox: "ok do that from akuma, sudo is passwordless from fox" and "if you think
NVML is needed add it to salt states for our machines". Done from the master
(`sudo -n salt`, file_roots is fox's checkout at `/home/fox/foxhop-states`,
pulled by hand after each push; no gitfs).

- `energy-counters` (RAPL tmpfiles rule) was already converged on every
  Ubuntu minion: the dry run found the file in place fleet-wide, so the
  scheduled highstate had applied foxhop-states 6818327 before we came by
  hand. `python3-pynvml` was already on 4090-ai and 3090-ai the same way.
  That is why 3090 and 4090 have read grade B since 2026-10-27 23:30 UTC.
- cammy was grade C with RAPL readable: its Tesla P40 makes it a GPU host,
  and a GPU host without NVML stays C by design. Attached
  `energy-counters.nvml` to cammy (foxhop-states 4fc071c), applied; the
  NVML line landed in the next snapshot (21:08:59). **The P40 (Pascal,
  driver 580.178.04) does return `nvmlDeviceGetTotalEnergyConsumption`**,
  although NVML documents it for Volta and newer. Test before assuming.
- Step 1 of fox's three steps (pip install per box) is superseded by salt.

| host | RAPL | NVML | grade B since | buckets B / C since 10-26 |
|---|---|---|---|---|
| guile (no GPU, by hand 10-26) | yes | n/a | 2026-10-26 12:00 | 325 / 1 |
| 3090-ai | yes | yes | 2026-10-27 23:30 | 183 / 143 |
| 4090-ai | yes | yes | 2026-10-27 23:30 | 183 / 143 |
| cammy (P40) | yes | yes, 21:09 today | **B** from the 21:15 bucket (first partial read: ~83 W measured against ~160 W estimated, 1.35 Wh of that idle) | 1 / 326 |
| blanka (Fedora 44, not a minion) | yes, fox by hand 2026-10-30 20:38 | n/a | **B** from the 20:45 bucket on 10-30 (first partial read: ~17 W measured against ~33 W estimated) | 1 / 326 |
| neoblanka (this workstation, Ubuntu 24.04, not a minion) | yes, fox by hand 2026-10-30 13:16 | n/a | **B** from the 13:30 bucket on 10-30 (first partial read: ~18 W measured against ~47 W estimated) | 1 / 326 |
| ryu (ai-3060) | — | — | minion offline, no route from here | no data |

Newest grade B bucket per host, measured beside the estimate for the same
quarter hour (measured excludes DIMMs, disks, fans, PSU loss by design):

| host | bucket | measured | estimate | idle |
|---|---|---|---|---|
| 3090-ai | 2026-10-29 21:00 | 11.9 Wh (9.81 Wh GPU) | 23.33 Wh | measured |
| 4090-ai | 2026-10-29 21:00 | 10.98 Wh (7.84 Wh GPU) | 19.41 Wh | measured |
| guile | 2026-10-29 21:00 | 8.91 Wh | 32.69 Wh | p10 |

guile's gap is the largest because its estimate carries 251 GB of DIMMs and
spinning disks; the two GPU boxes come in at roughly half their estimate.
The estimate's non-CPU, non-GPU model (`calcNonCpuWatts`) is now the one
number a wall meter would settle (grade A).

Outstanding for blanka and neoblanka, as root on each (what
`make node-energy-prep HOST=` prints):

```
printf 'z /sys/class/powercap/intel-rapl:0/energy_uj 0444 - - -\nz /sys/class/powercap/intel-rapl:1/energy_uj 0444 - - -\n' > /etc/tmpfiles.d/unfirehose-rapl.conf
systemd-tmpfiles --create /etc/tmpfiles.d/unfirehose-rapl.conf
```

Either fox runs it by hand, or enrols both as minions so `os:Ubuntu` picks
up neoblanka (blanka is Fedora and would need its own target). fox decides.

Every live host reads grade B as of 2026-10-30 20:45 UTC: guile, 3090-ai,
4090-ai and cammy through salt (NVML included), neoblanka and blanka through
fox's by-hand tmpfiles step. Each box flipped on the very next 15 s sample,
with no restart on our side. ryu stays unmeasured until it is back on the
network. Buckets before each box's flip stay C forever, by design.

## Live, 2026-11-06 14:50 UTC, fox: "check now?"

Six days on. 3090-ai, 4090-ai, cammy, guile and neoblanka: every bucket B
in the last 24 h except seven on the GPU boxes (below). blanka: **C since
its 2026-11-04 12:46 EST reboot.** The tmpfiles rule is still on disk, but
`systemd-tmpfiles-setup` finished in the same second the kernel logged
"Found RAPL domain package", so the `z` line ran before `energy_uj`
existed and did nothing; Fedora loads `intel_rapl_msr` late. The three
Ubuntu boxes that rebooted today kept 0444, but only because their module
loads earlier; the race is the same. Fix proposed: a udev rule that fires
on the powercap device's add event, which by definition is after the
attribute exists, plus the tmpfiles line for the immediate apply:

```
/etc/udev/rules.d/90-unfirehose-rapl.rules
SUBSYSTEM=="powercap", ACTION=="add", TEST=="energy_uj", RUN+="/usr/bin/chmod 0444 /sys%p/energy_uj"
```

guile reads its counters as root over ssh and carries no rule at all.

fox laid the udev rule on neoblanka first (2026-11-06 15:05 UTC); `udevadm
verify` passes and `udevadm test --action=add` binds our chmod to
intel-rapl:0, so it will fire at boot coldplug. `scripts/node-energy-prep.sh`
now reports the rule and prints it when missing. blanka got it at 15:12 UTC:
the trigger alone took `energy_uj` from 0400 to 0444 under SELinux
enforcing, so the rule runs for real, not only in simulation. Counters back
in blanka's next snapshot (15:12:49).

The seven C buckets on the GPU boxes: four are reboots (NVML reset, the
interval dropped by design, 11-01 21:45 and 23:00, 11-05 21:15, 11-06
13:45 and 14:00) and two are NVML outages where `python3 -c 'import pynvml'`
answered nothing for 29 and 54 of a bucket's samples (3090 11-02 19:15,
4090 11-03 14:45). C is the honest answer in both cases.

### 7. A counter reset is not a wrap (defect, found on this check)

`counterDeltaWh` treats every backward step of a RAPL counter as a wrap
and adds the package's range. A **reboot or a suspend/resume resets the
counter to zero**, which looks the same from the counter alone. On a GPU
box the NVML counter resets too and `measuredIntervalWh` drops the whole
interval, which is why the GPU boxes' reboot buckets are C and not wrong.
On a box without a GPU nothing catches it:

| neoblanka event | dt | both packages | ledger effect |
|---|---|---|---|
| 2026-10-31 17:37:29 reboot | 129 s | 16.1 kJ → 0.48 kJ, 83.8 kJ → 1.43 kJ | +118 Wh phantom: bucket 17:30 reads **121.7 Wh measured** against 12.6 Wh estimated, grade B |
| 2026-11-01 12:11:11 resume | 104 min | reset | dropped by the five-minute gap rule |
| 2026-11-01 12:47:13 resume | 8.8 min | reset | dropped by the gap rule |

The 48-hour figure given to fox on 10-31 (neoblanka 0.43 kWh measured)
carried that phantom; the true number was about 0.31 kWh.

Proposed rule, exact where it can be and bounded where it cannot: a
backward CPU counter is a wrap only when (a) the box did not boot inside
the interval (store `uptime_s` per snapshot; a reboot is exact), (b) not
every package stepped back at once (independent counters wrap at
different phases; a simultaneous step is a reset), and (c) the implied
watts of the wrapped delta stay within 3x the interval's sampled watts
from the same RAPL (a wrap's delta is the real draw; a reset's is a random
share of the range). Otherwise the interval is unmeasured, and the bucket
grades C if that costs it coverage. Same rule in `mesh-rollup.ts`. Bump
`ENERGY_RULES_VERSION` to recompute the ledger and re-roll the affected
cold rows; the hot samples back to 10-26 are still here. About an hour
with tests. fox: "ok" (2026-11-06).

**Shipped** f46259d, live 15:25 UTC: `counterDeltaWh(prev, next, dtS)` with
`uptimeS` and `watts` on each sample, `counterReset` as above, snapshots
store `uptime_s` (all six live hosts carry it from the first sample after
the restart), `ENERGY_RULES_VERSION = 3`. The worker is recomputing from
the first cold row (2026-04-06); it reached today at 15:48 UTC, 23 minutes.

Outcome: neoblanka's 10-31 17:30 bucket reads **3.3 Wh measured, grade C**
(129 s of its 15 min unmeasured, the reboot) against 12.6 Wh estimated,
down from 121.7 Wh grade B. No bucket in the ledger has measured energy
above twice its estimate any more. Every other host's measured total moved
only by the window sliding. Rows built before the grade column existed now
carry C instead of null, so C counts in older queries look larger; nothing
else changed.

Also shipped the same hour, fox: "ok": the udev rule in salt
(foxhop-states f5ab94e), applied from akuma to all eleven online Ubuntu
minions, each ran the reload and trigger; ryu takes it from the scheduled
highstate when it is back.
