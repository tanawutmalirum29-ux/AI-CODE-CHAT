from video_models import VideoModelSpec
from workflows import build_sulphur_video_workflow, SULPHUR_ID, SULPHUR_LORA

def test_sulphur_graph_audio_and_reference():
    model = VideoModelSpec(SULPHUR_ID, "Sulphur", "sulphur_dev_fp8mixed.safetensors", "gemma_3_12B_it_fp4_mixed.safetensors", "sulphur_dev_fp8mixed.safetensors")
    for image in (None, "reference.png"):
        graph = build_sulphur_video_workflow(model, prompt="a kite", negative="", seed=42,
                                             seconds=1, width=720, height=720, image_name=image)
        assert graph["8"]["inputs"]["length"] == 25
        assert graph["8"]["inputs"]["width"] == 704
        assert graph["4"]["inputs"]["lora_name"] == SULPHUR_LORA
        assert graph["19"]["inputs"]["audio"] == ["18", 0]
        assert graph["10"]["inputs"]["video_latent"] == (["21", 0] if image else ["8", 0])
        assert ("20" in graph) == bool(image)
        for node in graph.values():
            for value in node["inputs"].values():
                if isinstance(value, list):
                    assert value[0] in graph
