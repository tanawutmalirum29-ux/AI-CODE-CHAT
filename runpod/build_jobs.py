"""Bound first-time CUDA compilation by the Pod's actual CPU and RAM."""
import math
import os
from pathlib import Path
import sys

from bridge.resource_manager import GIB, memory_info


def choose(cores, available, *, duo=False, override=None):
    if override:
        jobs = int(override)
        if jobs < 1:
            raise ValueError("AICC_BUILD_JOBS ต้องมากกว่า 0")
        return jobs
    # NVCC/C++ translation units are memory-heavy. Leave four GiB for the
    # operating system and use the smaller of CPU, memory, and build ceilings.
    reserve = 4 * GIB
    per_job = (8 if duo else 4) * GIB
    memory_jobs = max(1, (available-reserve)//per_job) if available is not None else 1
    return max(1, min(cores, memory_jobs, 3 if duo else 8))


def cpu_limit(root=Path("/sys/fs/cgroup")):
    cores = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
    # Also honor cgroup v2 CPU quotas, including any more restrictive parent.
    candidates = {root}
    try:
        for line in Path("/proc/self/cgroup").read_text().splitlines():
            _, controllers, relative = line.split(":", 2)
            if not controllers and ".." not in Path(relative).parts:
                path = root / relative.lstrip("/")
                while path.is_relative_to(root):
                    candidates.add(path)
                    if path == root:
                        break
                    path = path.parent
    except (OSError, ValueError):
        pass
    for path in candidates:
        try:
            quota, period = (path / "cpu.max").read_text().split()
            if quota != "max":
                cores = min(cores, max(1, math.floor(int(quota)/int(period))))
        except (OSError, ValueError, ZeroDivisionError):
            pass
    try:
        quota = int((root/"cpu/cpu.cfs_quota_us").read_text())
        period = int((root/"cpu/cpu.cfs_period_us").read_text())
        if quota > 0:
            cores = min(cores, max(1, quota//period))
    except (OSError, ValueError, ZeroDivisionError):
        pass
    return max(1, cores)


if __name__ == "__main__":
    print(choose(cpu_limit(),memory_info().get("availableBytes"),duo="--duo" in sys.argv,
                 override=os.environ.get("AICC_BUILD_JOBS")))
