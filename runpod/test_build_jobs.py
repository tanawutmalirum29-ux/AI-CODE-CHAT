import os
from pathlib import Path
import sys
import pytest

sys.path.insert(0,str(Path(__file__).resolve().parent))
from build_jobs import choose, cpu_limit, GIB


def test_first_build_scales_to_a40_pod_without_overcommitting():
    assert choose(8,46*GIB)==8
    assert choose(4,46*GIB)==4
    assert choose(32,12*GIB)==2
    assert choose(32,46*GIB,duo=True)==3
    assert choose(32,None)==1
    assert choose(32,46*GIB,override="6")==6
    with pytest.raises(ValueError):
        choose(8,46*GIB,override="0")


def test_cpu_quota_is_respected(tmp_path):
    (tmp_path/"cpu.max").write_text("200000 100000")
    assert 1<=cpu_limit(tmp_path)<=2
