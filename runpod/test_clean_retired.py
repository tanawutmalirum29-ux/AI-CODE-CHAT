"""Real file actions on isolated test mounts. No deployed Volume or external download."""
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import sys

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_storage import volume, gv
import clean_retired as cleanup
import storage


def record(path, data):
    return dict(path=path,sha256=hashlib.sha256(data).hexdigest(),size=len(data))


def test_archived_hashes_have_no_origin_and_no_active_assets():
    rows=cleanup.retired()
    assert all(set(a)=={"path","size","sha256"} for a in rows)
    assert len(rows)>=20
    assert not {a["sha256"] for a in rows}.intersection(a.sha256 for group in storage.catalog().values() for a in group)
    assert not any("qwen4" in a["path"] or "coder" in a["path"] for a in rows)


@pytest.mark.parametrize("mode",["ephemeral","network","global"])
def test_confirmation_is_scoped_to_one_backend_and_unchanged_content(tmp_path, volume, monkeypatch, mode):
    local=tmp_path/"pod"
    local.mkdir()
    dest=gv.PodDisk(local) if mode=="ephemeral" else replace(volume,mode=mode)
    row=record("mali/models/old.gguf",b"old-gguf")
    monkeypatch.setattr(cleanup,"retired",lambda:[row])
    local_file=local/row["path"]
    local_file.parent.mkdir(parents=True)
    local_file.write_bytes(b"old-gguf")
    remote=volume.directory/f'{row["sha256"]}-{row["size"]}.model'
    remote.write_bytes(b"old-gguf")
    keep=volume.directory/"user.png"
    keep.write_bytes(b"user")
    target=local_file if mode=="ephemeral" else remote
    assert cleanup.clean(dest,lambda s:"")==0 and target.exists()
    def change(challenge):
        target.write_bytes(b"tampered")
        return challenge
    with pytest.raises(RuntimeError):
        cleanup.clean(dest,change)
    with pytest.raises(ValueError):
        cleanup.clean(dest,lambda s:s)
    target.write_bytes(b"old-gguf")
    assert cleanup.clean(dest,lambda s:s)==1
    assert not target.exists() and keep.read_bytes()==b"user"
    assert (remote if mode=="ephemeral" else local_file).exists()


def test_unrelated_ollama_tag_keeps_shared_blob(tmp_path,monkeypatch):
    model="runpod/story/models"
    data=b"shared layer"
    key=hashlib.sha256(data).hexdigest()
    blob=record(model+"/blobs/sha256-"+key,data)
    tag=json.dumps({"config":{"digest":"sha256:"+key},"layers":[]}).encode()
    removed=record(model+"/manifests/old",tag)
    monkeypatch.setattr(cleanup,"retired",lambda:[blob,removed])
    for a,value in [(blob,data),(removed,tag)]:
        file=tmp_path/a["path"]
        file.parent.mkdir(parents=True)
        file.write_bytes(value)
    other=file.with_name("custom")
    other.write_bytes(tag)
    assert cleanup.clean(gv.PodDisk(tmp_path),lambda s:s)==1
    assert other.exists() and not file.exists() and (tmp_path/blob["path"]).read_bytes()==data


def test_no_deletion_through_symlink_or_after_disconnect(tmp_path,volume,monkeypatch):
    item=record("mali/models/old.gguf",b"safe")
    monkeypatch.setattr(cleanup,"retired",lambda:[item])
    outside=tmp_path/"personal"
    outside.write_bytes(b"safe")
    remote=volume.directory/f'{item["sha256"]}-4.model'
    remote.symlink_to(outside)
    with pytest.raises(ValueError):
        cleanup.clean(volume,lambda s:s)
    remote.unlink()
    remote.write_bytes(b"safe")
    def detach(challenge):
        monkeypatch.setattr(gv,"mounts",lambda:{})
        return challenge
    with pytest.raises(RuntimeError):
        cleanup.clean(volume,detach)
    assert outside.exists() and remote.exists()
