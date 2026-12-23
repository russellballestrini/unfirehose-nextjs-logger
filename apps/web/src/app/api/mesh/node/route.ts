import { NextRequest, NextResponse } from 'next/server';
import { exec, spawn } from 'child_process';
import { parseProbeOutput } from '@/lib/node-probe';
import { buildProbeScript } from '@unturf/unfirehose/userland';
import { probeRemoteWire } from '@unturf/unfirehose/mesh-remote';
import { isValidHost } from '@/lib/security';


/**
 * Deep probe a single mesh node — returns ps aux, GPU info, CPU details,
 * disk usage, network interfaces, temperatures, and per-process resource usage.
 *
 * GET /api/mesh/node?host=localhost
 * GET /api/mesh/node?host=cammy.foxhop.net
 */

const PROBE_SCRIPT = `
# --- a 1979 Bourne shell can run this far: hand the rest to a POSIX one ---
# Solaris 10 and IRIX ship that shell as /bin/sh, and it has no $( ), which
# everything below the userland section uses. It reads a pipe one byte at
# a time, so the shell exec'd here picks up at exactly the next line. A
# POSIX shell must NOT do this — dash reads ahead and the handoff lands
# mid-buffer — and the tell is that old Bourne does not expand ~.
if [ -z "$UF_POSIX" ] && [ -n "$HOME" ] && [ "\`echo ~\`" = '~' ]; then
  UF_POSIX=1; export UF_POSIX
  for s in /usr/xpg4/bin/sh /usr/bin/ksh93 /usr/bin/ksh /bin/ksh /usr/local/bin/bash /bin/bash /usr/bin/bash; do
    if [ -x "$s" ]; then exec "$s" -s; fi
  done
fi

# --- the userland probe: what the mesh card reads, for every OS ---
# The sections after it are what Linux can add. On a BSD, a Solaris or a
# Mac most of them come back n/a and the page fills its basics from here.
echo '===SECTION:UF==='
${buildProbeScript()}

# Any command below that touches a filesystem or a device can block forever,
# and a blocked command does not fail — it hangs until our execSync timeout
# kills SSH, truncating every section after it. A single wedged FUSE mount on
# one node (a dead keybase-redirector, a stale NFS export) silently blanked
# that node's disk, sensors, topology and network. Bound the ones that can
# block so a stuck subsystem costs us that subsystem, not the whole probe.
T=''
command -v timeout >/dev/null 2>&1 && T='timeout 8'

# --- hostname ---
echo '===SECTION:HOSTNAME==='
hostname

# --- cpu info ---
echo '===SECTION:CPUINFO==='
# aarch64 boards name themselves in Model/Hardware lines AFTER every core's
# block, which head -30 never reaches on a 4-core Pi.
{ head -30 /proc/cpuinfo; grep -E '^(Model|Hardware|CPU implementer|CPU part)\s*:' /proc/cpuinfo | head -4; } 2>/dev/null || echo 'n/a'

# --- cpu arch ---
echo '===SECTION:ARCH==='
uname -m 2>/dev/null || echo 'n/a'

# --- kernel ---
echo '===SECTION:KERNEL==='
uname -r 2>/dev/null || echo 'n/a'

# --- os ---
echo '===SECTION:OS==='
cat /etc/os-release 2>/dev/null | head -5 || echo 'n/a'

# --- nproc ---
echo '===SECTION:NPROC==='
nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo '0'

# --- meminfo ---
echo '===SECTION:MEMINFO==='
cat /proc/meminfo 2>/dev/null || echo 'n/a'

# --- loadavg ---
echo '===SECTION:LOADAVG==='
cat /proc/loadavg 2>/dev/null || echo '0 0 0 0/0 0'

# --- uptime ---
echo '===SECTION:UPTIME==='
cat /proc/uptime 2>/dev/null || echo '0 0'

# --- disk ---
echo '===SECTION:DISK==='
# GNU df has --output; everyone else's -k prints the same six columns in
# kilobytes, which parseDisk renders.
\$T df -h --output=source,size,used,avail,pcent,target 2>/dev/null | grep -E '^(/dev|tmpfs)' || \$T df -k 2>/dev/null | grep -E '^/' || echo 'n/a'

# One ps aux, reused three times. It ran here, again for CLAUDE_PS, and a
# third time piped to hprocs in HARNESS_SESSIONS -- three full-table walks
# that on a 14,000-process host (cammy) cost a second each and helped push
# the whole probe past our SSH timeout, truncating everything after it.
# Captured once into PSAUX; the sections below read the variable. Empty on a
# System V ps with no aux, where each section keeps its own fallback.
PSAUX=\$(ps aux 2>/dev/null)

# --- processes (CPU-sorted, whole table) ---
echo '===SECTION:PS==='
# --sort is procps; a BSD ps sorts in the pipe, and a System V ps has no aux.
# The whole table, not a head: the Processes tab shows every row, so a head
# here is a truncation the tab cannot undo. It is bounded only by ps itself
# and our 16MB read buffer -- a few hundred KB even on a busy box.
if [ -n "\$PSAUX" ]; then
  { printf '%s\\n' "\$PSAUX" | sed -n 1p; printf '%s\\n' "\$PSAUX" | sed 1d | sort -k3 -rn; } | grep -v '===SECTION:'
else
  ps -eo user,pid,pcpu,pmem,vsz,rss,tty,s,stime,time,args 2>/dev/null | grep -v '===SECTION:' || echo 'n/a'
fi

# --- process tree (ps -ejH: job hierarchy, session/group ids) ---
# Our Processes tab shows this by default. The CPU-sorted list above answers
# "what is hot"; this answers "who spawned what" — which tmux server owns
# which shell owns which agent. Full table, no head: a truncated tree lies
# about parentage.
echo '===SECTION:PS_TREE==='
# -ejH is procps; the POSIX -eo form has the same columns without the tree.
{ ps -ejH 2>/dev/null || ps -eo pid,pgid,sid,tty,time,comm 2>/dev/null; } | grep -v '===SECTION:' || echo 'n/a'

# --- claude processes specifically ---
# Every agent harness, not just claude. uncloseai-cli is a Python console
# script and appears as "python3 .../unclose", so its basename is python3 —
# matching column 11 alone reported 0 while 5 agents were running. The rule
# (basename, then script name when the basename is an interpreter) lives in
# @unturf/unfirehose/harness-procs; we ship the whole table and apply it
# server-side so adding a harness never means editing an embedded shell string.
echo '===SECTION:CLAUDE_PS==='
{ [ -n "\$PSAUX" ] && printf '%s\\n' "\$PSAUX" || ps -eo user,pid,pcpu,pmem,vsz,rss,tty,s,stime,time,args 2>/dev/null; } | grep -v '===SECTION:' || echo 'none'

# --- GPU nvidia ---
echo '===SECTION:NVIDIA==='
\$T nvidia-smi --query-gpu=index,name,temperature.gpu,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,power.draw,power.limit,fan.speed,pstate --format=csv,noheader,nounits 2>/dev/null || echo 'none'

# --- GPU nvidia clocks + throttle reasons ---
# Deliberately a SECOND query rather than extra columns on the one above.
# clocks_throttle_reasons.active is not supported on every driver, and an
# unsupported field fails the WHOLE query — folding it in would blank our
# entire GPU panel on older boxes to gain one field.
echo '===SECTION:NVIDIA_CLOCKS==='
\$T nvidia-smi --query-gpu=index,clocks.current.graphics,clocks.max.graphics,clocks_throttle_reasons.active --format=csv,noheader,nounits 2>/dev/null || echo 'none'

# --- GPU nvidia processes ---
echo '===SECTION:NVIDIA_PS==='
\$T nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || echo 'none'

# --- GPU AMD ---
echo '===SECTION:AMD_GPU==='
\$T rocm-smi --showtemp --showuse --showmemuse --showpower --showfan --csv 2>/dev/null || echo 'none'

# --- temperatures (ACPI thermal zones) ---
# Emitted as type|millidegrees pairs on one line each. The old shape printed
# every temp then every type as two separate runs and rejoined them by index,
# which silently mispaired the moment one cat returned fewer lines than the
# other (a zone can vanish between the two globs).
echo '===SECTION:TEMPS==='
for z in /sys/class/thermal/thermal_zone*; do
  [ -d "\$z" ] || continue
  echo "\$(cat "\$z/type" 2>/dev/null)|\$(cat "\$z/temp" 2>/dev/null)"
done

# --- hwmon sensors (temps + fans, with per-sensor limits) ---
# hwmon is strictly richer than thermal_zone: it carries chip names, human
# labels (Core 0, Composite), fan RPM, and each sensor's own crit/max. We
# grade against those limits rather than a hardcoded threshold — 87C on a
# chip that crits at 100 is not the same story as 87C on an unbounded
# chassis zone.
# The hwmon instance is carried because a dual-socket box exposes ONE
# coretemp chip PER SOCKET, each publishing its own Core 0..N. Chip name
# plus sensor key is identical across them, so without the instance the two
# sockets' cores are indistinguishable and collide.
# Emits chip|instance|key|label|value|crit|max|pwm.
echo '===SECTION:HWMON==='
for d in /sys/class/hwmon/hwmon*; do
  [ -d "\$d" ] || continue
  n=\$(cat "\$d/name" 2>/dev/null)
  [ -n "\$n" ] || n=hwmon
  inst=\$(basename "\$d")
  for f in "\$d"/temp*_input "\$d"/fan*_input; do
    [ -e "\$f" ] || continue
    b=\${f%_input}
    k=\$(basename "\$b")
    v=\$(cat "\$f" 2>/dev/null)
    [ -n "\$v" ] || continue
    p=''
    case "\$k" in fan*) p=\$(cat "\$d/pwm\${k#fan}" 2>/dev/null) ;; esac
    echo "\$n|\$inst|\$k|\$(cat "\${b}_label" 2>/dev/null)|\$v|\$(cat "\${b}_crit" 2>/dev/null)|\$(cat "\${b}_max" 2>/dev/null)|\$p"
  done
done

# --- thermal throttling + clock ---
# The counters are the ground truth for "did this box actually throttle".
# Temperature says how hot; these say what the hot cost us. A rising
# package_throttle_count with the clock parked below cpuinfo_max_freq is
# exactly the state a human feels as a stuttering mouse and glitching audio.
echo '===SECTION:THROTTLE==='
echo "pkg_count|\$(cat /sys/devices/system/cpu/cpu*/thermal_throttle/package_throttle_count 2>/dev/null | sort -n | tail -1)"
echo "core_count|\$(cat /sys/devices/system/cpu/cpu*/thermal_throttle/core_throttle_count 2>/dev/null | sort -n | tail -1)"
echo "pkg_ms|\$(cat /sys/devices/system/cpu/cpu*/thermal_throttle/package_throttle_total_time_ms 2>/dev/null | sort -n | tail -1)"
echo "cur_khz|\$(cat /sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq 2>/dev/null | awk '{s+=\$1;n++} END{if(n)print int(s/n)}')"
echo "max_khz|\$(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null)"
echo "min_khz|\$(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_min_freq 2>/dev/null)"

# --- cpu topology (for physical core layout) ---
# core_id + package + die place a core on our chip. Cache sharing is what
# reveals a cluster, and WHICH level does it is vendor-specific: Intel
# hybrid parts put four E-cores behind one shared L2, while AMD keeps L2
# private and clusters at L3 (a CCX). So we read cache level explicitly
# rather than assuming index2 is L2 — that assumption holds on x86 but not
# everywhere, and picks the wrong level on AMD regardless.
# Max frequency separates core types without guessing from a model name.
# Emits cpu|core_id|pkg|die|l2_shared|l3_shared|max_khz.
echo '===SECTION:CPUTOPO==='
for c in /sys/devices/system/cpu/cpu[0-9]*; do
  [ -d "\$c/topology" ] || continue
  n=\$(basename "\$c")
  l2=''; l3=''
  for ci in "\$c"/cache/index*; do
    [ -d "\$ci" ] || continue
    case "\$(cat "\$ci/level" 2>/dev/null)" in
      2) l2=\$(cat "\$ci/shared_cpu_list" 2>/dev/null) ;;
      3) l3=\$(cat "\$ci/shared_cpu_list" 2>/dev/null) ;;
    esac
  done
  echo "\${n#cpu}|\$(cat "\$c/topology/core_id" 2>/dev/null)|\$(cat "\$c/topology/physical_package_id" 2>/dev/null)|\$(cat "\$c/topology/die_id" 2>/dev/null)|\$l2|\$l3|\$(cat "\$c/cpufreq/cpuinfo_max_freq" 2>/dev/null)"
done

# --- network interfaces ---
echo '===SECTION:NET==='
ip -brief addr 2>/dev/null | head -20 || ifconfig 2>/dev/null | head -40 || echo 'n/a'

# --- network throughput snapshot ---
echo '===SECTION:NETSTAT==='
cat /proc/net/dev 2>/dev/null | tail -n +3 || echo 'n/a'

# --- io stats ---
echo '===SECTION:IOSTAT==='
cat /proc/diskstats 2>/dev/null | head -20 || echo 'n/a'

# --- docker/containers ---
# Every container, stopped ones included: a node whose ten containers are
# all exited read as having none, and "running" is what the Status column says.
echo '===SECTION:DOCKER==='
\$T docker ps -a --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null | head -50 || echo 'none'

# --- container clocks, root pid and limits ---
# docker ps rounds its Status to one unit -- "Up 4 weeks" -- and never
# says since when. inspect has the instants; the page does the words.
# The root host PID is how our Containers tab sees inside from this side
# of the kernel: /proc/<pid>/cgroup names the cgroup, and the cgroup
# names every process, byte and cpu tick the container owns. PidsLimit
# is a nil pointer when unset and prints "<no value>"; Health is absent
# without a HEALTHCHECK, which a bare .State.Health.Status errors on.
echo '===SECTION:DOCKER_STATE==='
DSTATE=\$(\$T docker ps -aq 2>/dev/null | head -50 | \$T xargs -r docker inspect --format '{{.Id}}	{{.State.Status}}	{{.State.StartedAt}}	{{.State.FinishedAt}}	{{.State.ExitCode}}	{{.State.Pid}}	{{.HostConfig.NanoCpus}}	{{.HostConfig.Memory}}	{{.HostConfig.PidsLimit}}	{{.HostConfig.CpusetCpus}}	{{.RestartCount}}	{{.State.OOMKilled}}	{{with index .State "Health"}}{{.Status}}{{end}}' 2>/dev/null)
[ -n "\$DSTATE" ] && echo "\$DSTATE" || echo 'none'

# --- containers seen through the kernel, without the docker socket ---
# The docker CLI above needs the /var/run/docker.sock, and a user not in the
# docker group is refused it -- on cammy fox is in sudo, not docker, so
# \`docker ps\` returns nothing and a node running dozens of containers read
# as empty. But every running container has a cgroup, and those are
# world-readable: system.slice/docker-<id>.scope on the systemd driver,
# /sys/fs/cgroup[/ctrl]/docker/<id> on the cgroupfs one. We enumerate them
# straight from the filesystem, take each container's root pid from its
# cgroup.procs, and name it by that pid's command since the runtime's own
# names live behind the socket. This finds only RUNNING containers -- a
# stopped one has no cgroup -- which is exactly the set that has resources
# to show.
# Docker is not the only cgroup container. LXC/LXD name their cgroups
# lxc.payload.<name> or lxc/<name> or system.slice/lxc-<name>.scope;
# systemd-nspawn puts each machine at machine.slice/machine-<name>.scope.
# All are the same kind of thing -- a cgroup with processes -- so all read
# the same way. cammy runs hundreds of LXD containers, guile and blanka run
# nspawn machines; none showed here before. docker ids are hex, the others
# are names, and the runtime is carried so the tab can say which is which.
# The scope dir rides along so CGROUP_STATS reads it directly.
echo '===SECTION:DOCKER_CGROUP==='
CGSCAN=\$(for s in /sys/fs/cgroup/system.slice/docker-*.scope /sys/fs/cgroup/docker/* /sys/fs/cgroup/*/docker/* \\
                   /sys/fs/cgroup/lxc.payload.*/ /sys/fs/cgroup/lxc/*/ /sys/fs/cgroup/*/lxc/*/ /sys/fs/cgroup/system.slice/lxc-*.scope \\
                   /sys/fs/cgroup/machine.slice/machine-*.scope; do
  [ -d "\$s" ] || continue
  n=\$(basename "\$s"); rt=''; id="\$n"
  case "\$n" in
    docker-*.scope) rt=docker; id=\${n#docker-}; id=\${id%.scope} ;;
    lxc-*.scope)    rt=lxc;    id=\${n#lxc-};    id=\${id%.scope} ;;
    lxc.payload.*)  rt=lxc;    id=\${n#lxc.payload.} ;;
    machine-*.scope) rt=nspawn; id=\${n#machine-}; id=\${id%.scope} ;;
    *) case "\$s" in */docker/*) rt=docker ;; */lxc/*) rt=lxc ;; *) continue ;; esac ;;
  esac
  # A docker id is a 64-hex; an lxc or nspawn id is a human name.
  if [ "\$rt" = docker ]; then case "\$id" in *[!0-9a-f]*) continue ;; esac; [ \${#id} -ge 12 ] || continue; fi
  [ -n "\$id" ] || continue
  rp=\$(head -1 "\$s/cgroup.procs" 2>/dev/null)
  [ -n "\$rp" ] || rp=\$(cat "\$s"/*/cgroup.procs 2>/dev/null | head -1)
  [ -n "\$rp" ] || continue
  echo "\$rt|\$id|\$rp|\$(cat /proc/\$rp/comm 2>/dev/null)"
done | sort -u | head -400)
[ -n "\$CGSCAN" ] && echo "\$CGSCAN" || echo 'none'

# --- container resources, read from our host kernel's cgroups ---
# docker stats --no-stream costs 2.2s and docker top costs 200ms per
# container (snap CLI startup) on a probe that runs every six seconds.
# The cgroup files it reads cost microseconds and belong to the kernel,
# not the runtime: anything with a root pid slots in here. CPU is a
# usage_usec delta across one second, as docker stats samples it, so the
# per-container figure is real on the first probe rather than the second.
# Membership sweeps child cgroups: a container that runs an init or a
# supervisor nests its workers one level down, where the top-level
# cgroup.procs does not list them.
echo '===SECTION:CGROUP_STATS==='
CG_ROOT=/sys/fs/cgroup
NS0=\$(date +%s%N 2>/dev/null); case "\$NS0" in *N*|'') NS0='' ;; esac
CG_LIST=''
[ -n "\$DSTATE" ] && CG_LIST=\$(echo "\$DSTATE" | awk -F'\\t' '\$2=="running" && \$6>0 {print \$1"|"\$6}')
# Fold in the cgroup-discovered containers the socket did not report -- every
# one when the socket was denied, none extra when it answered (dedup by the
# 12-char id the running set already carries).
CGEXTRA=\$(printf '%s\\n' "\$CGSCAN" | while IFS='|' read -r rt cid rp comm; do
  [ -n "\$cid" ] && [ -n "\$rp" ] || continue
  short=\$(printf '%s' "\$cid" | cut -c1-12)
  case "\$CG_LIST" in *"\$short"*) continue ;; esac
  echo "\$cid|\$rp"
done)
[ -n "\$CGEXTRA" ] && CG_LIST="\$CG_LIST\${CG_LIST:+
}\$CGEXTRA"
# Live cpu/mem/pid stats for every container mean a per-container double read
# of cpu.stat around a one-second sleep, plus memory, pids, io and pressure.
# On a host running hundreds (cammy: ~395 LXD guests) that is thousands of
# forks in one probe, and the whole probe was truncated by our SSH timeout.
# Every container is still LISTED from the scan above; we compute live stats
# for a bounded slice so the probe always finishes. The rest render with
# their name, runtime and root command, no bars.
CG_LIST=\$(printf '%s\\n' "\$CG_LIST" | grep -v '^\$' | head -120)
cg_v2_dir() { rel=\$(sed -n 's/^0:://p' /proc/\$1/cgroup 2>/dev/null | head -1); [ -n "\$rel" ] && [ -d "\$CG_ROOT\$rel" ] && echo "\$CG_ROOT\$rel"; }
cg_v1_dir() { rel=\$(sed -n "s/^[0-9]*:[a-z,]*\$2[a-z,]*:\\(.*\\)\$/\\1/p" /proc/\$1/cgroup 2>/dev/null | head -1); [ -n "\$rel" ] || return; for c in "\$2" cpu,cpuacct cpuacct,cpu; do [ -d "\$CG_ROOT/\$c\$rel" ] && { echo "\$CG_ROOT/\$c\$rel"; return; }; done; }
cg_cpu() { d=\$(cg_v2_dir \$2); if [ -n "\$d" ]; then echo "\$1|\$3|\$(awk '\$1=="usage_usec"{u=\$2} \$1=="nr_throttled"{t=\$2} \$1=="throttled_usec"{s=\$2} END{print u"|"t"|"s}' \$d/cpu.stat 2>/dev/null)"; else d=\$(cg_v1_dir \$2 cpuacct); [ -n "\$d" ] && echo "\$1|\$3|\$(( \$(cat \$d/cpuacct.usage 2>/dev/null || echo 0) / 1000 ))|\$(awk '\$1=="nr_throttled"{t=\$2} \$1=="throttled_time"{s=int(\$2/1000)} END{print t"|"s}' \$d/cpu.stat 2>/dev/null)"; fi; }
for e in \$CG_LIST; do cg_cpu \${e%%|*} \${e##*|} a; done
[ -n "\$CG_LIST" ] && sleep 1
NS1=\$(date +%s%N 2>/dev/null); case "\$NS1" in *N*|'') NS1='' ;; esac
if [ -n "\$NS0" ] && [ -n "\$NS1" ]; then echo "elapsed_ms|\$(( (NS1 - NS0) / 1000000 ))"; else echo "elapsed_ms|1000"; fi
for e in \$CG_LIST; do
  id=\${e%%|*}; pid=\${e##*|}
  cg_cpu \$id \$pid b
  d=\$(cg_v2_dir \$pid)
  if [ -n "\$d" ]; then
    echo "\$id|mem|\$(cat \$d/memory.current 2>/dev/null)|\$(cat \$d/memory.max 2>/dev/null)|\$(cat \$d/memory.peak 2>/dev/null)|\$(awk '\$1=="anon"{a=\$2} \$1=="file"{f=\$2} \$1=="inactive_file"{i=\$2} END{print a"|"f"|"i}' \$d/memory.stat 2>/dev/null)|\$(cat \$d/memory.swap.current 2>/dev/null)|\$(awk '\$1=="oom_kill"{print \$2}' \$d/memory.events 2>/dev/null)"
    echo "\$id|pids|\$(cat \$d/pids.current 2>/dev/null)|\$(cat \$d/pids.max 2>/dev/null)"
    echo "\$id|cpumax|\$(cat \$d/cpu.max 2>/dev/null)|\$(cat \$d/cpuset.cpus.effective 2>/dev/null)"
    echo "\$id|io|\$(awk '{for(i=2;i<=NF;i++){split(\$i,kv,"=");s[kv[1]]+=kv[2]}} END{print s["rbytes"]+0"|"s["wbytes"]+0"|"s["rios"]+0"|"s["wios"]+0}' \$d/io.stat 2>/dev/null)"
    echo "\$id|psi|\$(awk '\$1=="some"{print \$2}' \$d/cpu.pressure 2>/dev/null)|\$(awk '\$1=="some"{print \$2}' \$d/memory.pressure 2>/dev/null)|\$(awk '\$1=="some"{print \$2}' \$d/io.pressure 2>/dev/null)"
    echo "\$id|procs|\$(cat \$d/cgroup.procs \$d/*/cgroup.procs \$d/*/*/cgroup.procs 2>/dev/null | tr '\\n' ' ')"
  else
    m=\$(cg_v1_dir \$pid memory); p=\$(cg_v1_dir \$pid pids)
    [ -n "\$m" ] && echo "\$id|mem|\$(cat \$m/memory.usage_in_bytes 2>/dev/null)|\$(cat \$m/memory.limit_in_bytes 2>/dev/null)|\$(cat \$m/memory.max_usage_in_bytes 2>/dev/null)|\$(awk '\$1=="total_rss"{a=\$2} \$1=="total_cache"{f=\$2} \$1=="total_inactive_file"{i=\$2} END{print a"|"f"|"i}' \$m/memory.stat 2>/dev/null)||\$(awk '\$1=="oom_kill"{print \$2}' \$m/memory.oom_control 2>/dev/null)"
    [ -n "\$p" ] && echo "\$id|pids|\$(cat \$p/pids.current 2>/dev/null)|\$(cat \$p/pids.max 2>/dev/null)"
    [ -n "\$m" ] && echo "\$id|procs|\$(cat \$m/cgroup.procs \$m/*/cgroup.procs 2>/dev/null | tr '\\n' ' ')"
  fi
done

# --- virtual machines: our host's view of its guests ---
# QEMU/KVM, Xen and VirtualBox guests are host processes, not cgroup
# containers -- though machined wraps a libvirt guest in a machine-qemu
# scope, which the cgroup scan above already lists with cpu/mem/tasks.
# What the cgroup cannot say, the hypervisor's own argv or tool can: guest
# name, configured memory and vcpus, disk images, uuid. Nothing here needs
# a guest agent and every command is read-only. One section carries every
# source, each line tagged: proc| for a qemu/VBoxHeadless process (pid,
# cpu%, mem%, rss, etimes, argv), virsh| xl| vbox| vboxrun| for each tool's
# own table, parsed on our side. virsh is asked for the system URI first
# (the host's guests), then its default; a host whose libvirt daemon is
# down answers nothing, which is the right answer, and \$T bounds a daemon
# that is up but wedged.
echo '===SECTION:VMS==='
VMOUT=\$({
  ps -eo pid,pcpu,pmem,rss,etimes,args 2>/dev/null | awk 'NR>1 && (index(\$6,"qemu-system-")>0 || \$6 ~ /qemu-kvm\$/ || \$6 ~ /VBoxHeadless\$/) { print "proc|" \$0 }'
  if command -v virsh >/dev/null 2>&1; then
    V=\$(\$T virsh -r -c qemu:///system list --all 2>/dev/null) || V=\$(\$T virsh -r list --all 2>/dev/null)
    [ -n "\$V" ] && printf '%s\\n' "\$V" | sed 's/^/virsh|/'
  fi
  command -v xl >/dev/null 2>&1 && \$T xl list 2>/dev/null | sed 's/^/xl|/'
  if command -v VBoxManage >/dev/null 2>&1; then
    \$T VBoxManage list runningvms 2>/dev/null | sed 's/^/vboxrun|/'
    \$T VBoxManage list vms 2>/dev/null | sed 's/^/vbox|/'
  fi
} | grep -v '===SECTION:' | head -300)
[ -n "\$VMOUT" ] && printf '%s\\n' "\$VMOUT" || echo 'none'

# --- every process with its parent ---
# ps -ejH draws a tree but carries no ppid, so nothing can be cut out of
# it. With pid and ppid a container's tree is rebuilt from the host pids
# its cgroup owns -- the view from this side of the kernel, where pid 1
# inside is pid 8354 outside. etimes is procps; etime is what everyone has.
echo '===SECTION:PS_PPID==='
{ ps -eo pid,ppid,user,pcpu,pmem,rss,etimes,args 2>/dev/null || ps -eo pid,ppid,user,pcpu,pmem,rss,etime,args 2>/dev/null; } | grep -v '===SECTION:' || echo 'n/a'

# --- which session file each harness process is writing ---
# A harness never holds its JSONL open; it appends and closes. So the tie
# is made from what the host can see: the process's cwd names the project
# dir under ~/.claude/projects (claude's encoding) or ~/.<harness>/unfirehose
# (the native one), and the session is the file there written since the
# process started. Every candidate goes out with its mtime and birth; the
# parser pairs processes to files, so two agents in one cwd get two files.
# The home is the process owner's, not ours: a root-run probe still finds
# fox's sessions.
echo '===SECTION:HARNESS_SESSIONS==='
NOW=\$(date +%s)
{ [ -n "\$PSAUX" ] && printf '%s\\n' "\$PSAUX" || ps aux 2>/dev/null; } | hprocs | while read -r _ user pid _; do
  cwd=\$(readlink /proc/\$pid/cwd 2>/dev/null) || continue
  et=\$(ps -o etimes= -p \$pid 2>/dev/null | tr -d ' ')
  home=\$(getent passwd "\$user" 2>/dev/null | cut -d: -f6)
  [ -n "\$home" ] || home=\$HOME
  # The process's OWN home, from its environ -- a fleet worker moves HOME per
  # task, and a resumed file can sit under it. Only HOME is read out; no other
  # env var is ever emitted, so no secret leaves the process. Searched only
  # when it differs from the passwd home.
  phome=\$(tr '\\0' '\\n' < /proc/\$pid/environ 2>/dev/null | sed -n 's/^HOME=//p' | head -1)
  [ "\$phome" = "\$home" ] && phome=''
  # unclose names its session on the command line: --resume <id>. That is the
  # authoritative tie -- a resumed session's file predates the process by days,
  # so no mtime heuristic can find it, but its id is right there in argv.
  cmd=\$(tr '\\0' ' ' < /proc/\$pid/cmdline 2>/dev/null)
  rid=\$(printf '%s' "\$cmd" | sed -n 's/.*--resume[= ]*\\([0-9A-Fa-f][0-9A-Fa-f-]\\{7,\\}\\).*/\\1/p')
  enc=\$(echo "\$cwd" | sed 's#[/.]#-#g')
  start=\$((NOW - \${et:-0}))
  echo "\$pid|proc|\$start|\$cwd"
  # The id-named file, wherever it lives, at any age -- every slug dir under
  # both homes. This is what tied a resumed unclose session that the cwd-slug
  # glob and the mtime window both missed.
  if [ -n "\$rid" ]; then
    for h in "\$home" "\$phome"; do
      [ -n "\$h" ] || continue
      for f in "\$h"/.claude/projects/*/"\$rid".jsonl "\$h"/.*/unfirehose/*/"\$rid".jsonl "\$h"/.gemini/antigravity-cli/brain/"\$rid"/.system_generated/logs/transcript.jsonl; do
        [ -f "\$f" ] || continue
        echo "\$pid|idfile|\$(stat -c %Y "\$f" 2>/dev/null || echo 0)|\$(stat -c %W "\$f" 2>/dev/null || echo 0)|\$f"
      done
    done
  fi
  # Otherwise the cwd's project dir, files touched around or after the start.
  # An hour of slack before it: a resumed session sits at its prompt with
  # nothing written yet, and the parser needs a nearest file to name.
  for h in "\$home" "\$phome"; do
    [ -n "\$h" ] || continue
    for f in "\$h/.claude/projects/\$enc"/*.jsonl "\$h"/.*/unfirehose/"\${enc#-}"/*.jsonl "\$h"/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl; do
      [ -f "\$f" ] || continue
      m=\$(stat -c %Y "\$f" 2>/dev/null) || m=\$(stat -f %m "\$f" 2>/dev/null) || continue
      [ "\$m" -ge "\$((start - 3600))" ] || continue
      echo "\$pid|file|\$m|\$(stat -c %W "\$f" 2>/dev/null || stat -f %B "\$f" 2>/dev/null)|\$f"
    done
  done
done

# --- tmux sessions ---
echo '===SECTION:TMUX==='
\$T tmux list-sessions 2>/dev/null || echo 'none'

# --- screen sessions ---
echo '===SECTION:SCREEN==='
\$T screen -ls 2>/dev/null | grep -E '^\s+\d+' || echo 'none'

echo '===SECTION:END==='
`.trim();


/**
 * Run a command off the event loop, and on timeout kill its whole process
 * tree — not just the shell we spawned.
 *
 * This route used execSync. The probe is a shell script that takes 4 to 10
 * seconds on a loaded node, and for that whole time the process that answers
 * every request answered nothing — the node page polls it every six seconds,
 * so with that page open the server was frozen for most of every interval
 * and every other page felt it. Measured 2026-09-06: a 25ms endpoint took
 * 10.9s, 5.7s, 5.2s while one probe ran.
 *
 * Why the process GROUP, not exec's `timeout` option. Node's timeout — like
 * busybox's `timeout` on Alpine, and unlike GNU coreutils' on Ubuntu —
 * signals only the direct child, here the shell. Its children (a `df` wedged
 * on a stale mount, an `ssh` to a black-holed host, the whole PROBE_SCRIPT
 * mid-run) are reparented and keep running. arborist measured the same on
 * its first Alpine fleets: a `timeout` that killed the runner left two dozen
 * orphaned interpreters and drove a 32GB host into swap. So the child gets
 * its own process group (`detached` makes spawn call setsid), and on expiry
 * `kill(-pid)` reaches every descendant — TERM, then KILL. This holds whether
 * the base is Alpine or Ubuntu, and whatever `timeout` the script itself has.
 *
 * A killed command still yields what it wrote before the signal, as execSync's
 * e.stdout did; the parser flags the truncation.
 */
function run(cmd: string, opts: { timeout: number; shell?: string }): Promise<string> {
  return new Promise((resolve) => {
    const shell = opts.shell ?? '/bin/sh';
    const child = spawn(shell, ['-c', cmd], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let size = 0;
    const MAX = 16 * 1024 * 1024;
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(out); };

    // Kill the group: -pid, because the child is its own group leader.
    const killGroup = (sig: NodeJS.Signals) => {
      try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 2000).unref();
      finish();
    }, opts.timeout);

    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (d: string) => { size += d.length; if (size <= MAX) out += d; });
    child.on('close', finish);
    child.on('error', finish);
  });
}

function probeLocal(): Promise<string> {
  // UF_POSIX set: the script is an argument here, not stdin, so its
  // re-exec-a-POSIX-shell preamble must not fire (it would read nothing).
  return run(`UF_POSIX=1 bash -c '${PROBE_SCRIPT.replace(/'/g, "'\\''")}'`, { timeout: 30000 });
}

function probeRemote(host: string): Promise<string> {
  // `sh`, not `bash`: a BSD, a Solaris or an AIX has no bash to hand the
  // script to, and the script's own first lines find a POSIX shell.
  //
  // 45s, not 25: a host running hundreds of containers on tens of thousands
  // of processes (cammy: ~395 LXD guests, 14k procs) takes ~30s to walk its
  // cgroups and process table, and a shorter cap truncated the whole probe --
  // losing every section after the cut. The route answers off the event loop,
  // so a slow probe delays only its own card, not the server.
  return run(
    `ssh -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new -o BatchMode=yes -- ${host} sh << 'PROBE_EOF'\n${PROBE_SCRIPT}\nPROBE_EOF`,
    { timeout: 45000, shell: '/bin/bash' },
  );
}

/** Our own names, or null when the machine cannot say — then nothing is local. */
async function ownNames(): Promise<{ short: string; fqdn: string } | null> {
  return new Promise((resolve) => {
    exec('hostname', { encoding: 'utf-8' }, (err, short) => {
      if (err) return resolve(null);
      exec('hostname -f 2>/dev/null || echo ""', { encoding: 'utf-8' }, (err2, fqdn) => {
        if (err2) return resolve(null);
        resolve({ short: String(short).trim(), fqdn: String(fqdn).trim() });
      });
    });
  });
}

export async function GET(req: NextRequest) {
  const host = req.nextUrl.searchParams.get('host');
  if (!host) {
    return NextResponse.json({ error: 'Missing host parameter' }, { status: 400 });
  }

  // Sanitize host to prevent command and option injection
  if (!isValidHost(host)) {
    return NextResponse.json({ error: 'Invalid host' }, { status: 400 });
  }

  // Detect if the requested host is actually localhost
  let isLocal = host === 'localhost';
  if (!isLocal) {
    const names = await ownNames();
    isLocal = !!names && (host === names.short || host === names.fqdn);
  }

  let raw = isLocal ? await probeLocal() : await probeRemote(host);

  // No sh on the far side — Windows, network gear. The mesh card already
  // reaches those through core's speaker chain (PowerShell, cmd, a network
  // OS's own command line); ask it for the wire and wrap it as our
  // userland section, so this page gets what the card gets.
  let chainError: string | undefined;
  if (!isLocal && !raw.includes('===SECTION:HOSTNAME===')) {
    const a = await probeRemoteWire(host);
    if (a.wire !== null) {
      const name = a.wire.match(/^hostname=(.*)$/m)?.[1]?.trim() || host;
      raw = `===SECTION:UF===\n${a.wire}\n===SECTION:HOSTNAME===\n${name}\n===SECTION:END===\n`;
    } else {
      chainError = a.error;
    }
  }

  if (!raw.includes('===SECTION:HOSTNAME===')) {
    return NextResponse.json({
      hostname: host,
      reachable: false,
      error: chainError ? `Probe failed — ${chainError}` : 'Probe failed — host unreachable or timed out',
      probedAt: new Date().toISOString(),
    });
  }

  return NextResponse.json(parseProbeOutput(raw, host));
}
