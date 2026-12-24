"""Only fixture-owned sockets, no actual Pod services."""
import contextlib
import socket
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import port_cleanup
import pod_ports


class TestReclaimPort(unittest.TestCase):
    def test_default_preserves_explicit_reclaim_releases_only_target(self):
        code = "import socket, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('0.0.0.0',0)); s.listen(); print(s.getsockname()[1],flush=True); time.sleep(60)"
        with socket.socket() as unrelated:
            unrelated.bind(("127.0.0.1", 0))
            unrelated.listen()
            p = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
            try:
                port = int(p.stdout.readline())
                with self.assertRaises(port_cleanup.ProtectedListener):
                    port_cleanup.ensure_free(port)
                self.assertIsNone(p.poll())
                def bind():
                    with socket.socket() as s:
                        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        s.bind(("0.0.0.0", port))
                        s.listen()
                port_cleanup.acquire(port, bind, reclaim=True)
                p.wait(timeout=5)
                self.assertIsNotNone(p.returncode)
                with socket.create_connection(unrelated.getsockname(), timeout=1):
                    pass
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait()
                p.stdout.close()

    def test_reclaim_refuses_current_process_listener(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            s.listen()
            with self.assertRaises(port_cleanup.ProtectedListener):
                port_cleanup.release(s.getsockname()[1], reclaim=True, force=True)

    def test_requires_explicit_public_port(self):
        with self.assertRaises(ValueError):
            pod_ports.choose({"RUNPOD_POD_ID":"mypod123","AICC_PROFILE":"qwen4","AICC_HTTP_PORTS":"8001","AICC_RECLAIM_PORT":"1"})
        with self.assertRaises(ValueError):
            pod_ports.choose({"RUNPOD_POD_ID":"mypod123","AICC_PROFILE":"qwen4","AICC_PORT":"8888","AICC_RECLAIM_PORT":"1"})

if __name__ == "__main__":
    unittest.main()
