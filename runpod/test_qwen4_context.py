import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent / "bridge"))
from pod_chat import output_budget


def test_output_budget_uses_runtime_context():
    assert output_budget(32768, 4145, 65536) == 28607
    assert output_budget(32768, 4145, 1000) == 1000
    assert output_budget(32768, 4145) == 28607


def test_output_budget_rejects_overflow_and_bad_limits():
    with pytest.raises(HTTPException) as err:
        output_budget(4096, 4145, 65536)
    assert err.value.status_code == 400
    assert "context size" in err.value.detail
    for value in (0, -1, True, "12"):
        with pytest.raises(HTTPException):
            output_budget(4096, 200, value)
