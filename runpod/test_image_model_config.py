import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "bridge"))

from models_config import load_models  # noqa: E402


class QwenOnlyProfileTests(unittest.TestCase):
    PRESET = ROOT / "bridge" / "config" / "models.qwen-rapid-aio-nsfw-v23.json"
    RUNTIME = ROOT / "bridge" / "config" / "models.json"

    def test_runtime_config_exposes_only_qwen(self):
        default, models = load_models(self.RUNTIME)
        self.assertEqual(default, "qwen-rapid-aio-nsfw-v23")
        self.assertEqual(list(models), ["qwen-rapid-aio-nsfw-v23"])
        self.assertTrue(models[default].enabled)
        self.assertEqual(models[default].checkpoint, "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors")

    def test_qwen_profile_uses_rapid_aio_defaults_and_family(self):
        default, models = load_models(self.PRESET)
        model = models[default]
        self.assertEqual(default, "qwen-rapid-aio-nsfw-v23")
        self.assertEqual((model.family, model.checkpoint), ("qwen", "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"))
        self.assertEqual((model.steps, model.cfg_scale, model.sampler, model.scheduler),
                         (4, 1.0, "euler_ancestral", "beta"))


if __name__ == "__main__":
    unittest.main()
