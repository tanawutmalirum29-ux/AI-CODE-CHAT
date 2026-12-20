"""Isolated FaceFusion 3.10.1 preflight. Run with the official checkout as cwd."""
import base64
import json
import sys
from pathlib import Path


def inspect_faces(provider, target, frame_number, sources):
    # Use the same decoder, face order, content analyser and model defaults as headless-run.
    sys.path.insert(0, str(Path.cwd()))
    import cv2
    from facefusion import content_analyser, core, logger, state_manager
    from facefusion.args import apply_args
    from facefusion.face_creator import get_static_faces
    from facefusion.face_selector import compare_faces, sort_faces_by_order
    from facefusion.program import create_program
    from facefusion.vision import read_static_image, read_static_video_frame

    args = create_program().parse_args([
        "headless-run", "--processors", "face_swapper", "face_enhancer",
        "--execution-providers", provider, "--face-selector-mode", "reference",
        "--face-selector-order", "left-right", "--log-level", "error",
    ])
    apply_args(vars(args), state_manager.init_item)
    logger.init("error")
    if not core.pre_check() or not core.common_pre_check() or not core.processors_pre_check():
        raise SystemExit(10)
    if target == "check":
        if provider == "cuda":
            from facefusion.processors.modules.face_swapper import core as swapper
            if "CUDAExecutionProvider" not in swapper.get_inference_pool()["face_swapper"].get_providers():
                raise SystemExit(10)
        return []
    first = None
    for path in sources:
        if content_analyser.analyse_image(path):
            raise SystemExit(11)
        found = get_static_faces([read_static_image(path)])
        if len(found) != 1 or (first is not None and not compare_faces(first, found[0], 0.3)):
            raise SystemExit(12)
        first = found[0]
    frame = read_static_video_frame(target, frame_number) if target.endswith(".mp4") else read_static_image(target)
    if frame is None or content_analyser.analyse_frame(frame):
        raise SystemExit(11)
    faces = sort_faces_by_order(get_static_faces([frame]), "left-right")
    if not faces or len(faces) > 12:
        raise SystemExit(13)
    result = []
    for index, face in enumerate(faces):
        x, y, right, bottom = (max(0, int(n)) for n in face.bounding_box)
        crop = frame[y:bottom, x:right]
        ok, encoded = cv2.imencode(".jpg", cv2.resize(crop, (96, 112)))
        if not ok:
            raise SystemExit(13)
        result.append({"index": index, "box": [x, y, right, bottom],
                       "thumbnail": base64.b64encode(encoded).decode("ascii")})
    return result


if __name__ == "__main__":
    print(json.dumps(inspect_faces(sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4:])))
