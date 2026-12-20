# การใช้งานและสิทธิ์ของ HyperSwap

**จำกัดไว้สำหรับการทดสอบและการวิจัยที่ได้รับอนุญาต** ยังไม่อนุมัติให้ใช้เชิงพาณิชย์ เปิดเป็นบริการสาธารณะ หรือแจกจ่ายน้ำหนักโมเดล สิทธิ์ของตัวโปรแกรมกับน้ำหนักโมเดลต่างกัน การมีสิทธิ์ใช้ภาพและการยินยอมของทุกคนเป็นเงื่อนไขเพิ่มเติม

## โปรแกรมและน้ำหนัก

[FaceFusion 3.10.1](https://github.com/facefusion/facefusion/tree/816ece1dace81bb70ba670e35f5cc997dfb490a0) ระบุ [OpenRAIL-AS](https://github.com/facefusion/facefusion/blob/816ece1dace81bb70ba670e35f5cc997dfb490a0/LICENSE.md) ตรวจชื่อผู้พัฒนาและสัญญาอนุญาตตาม metadata ในซอร์สเวอร์ชันนี้ [รายการไฟล์และแฮช](hyperswap-models.json) ตรงกับไฟล์ที่ทดสอบจาก [FaceFusion Assets](https://github.com/facefusion/facefusion-assets/releases)

| ไฟล์ | ผู้พัฒนาตามรายการต้นทาง | สิทธิ์ที่ระบุ |
|---|---|---|
| `2dfan4.onnx` | breadbread1984 | MIT |
| `arcface_w600k_r50.onnx` | InsightFace | Non-Commercial |
| `bisenet_resnet_34.onnx` | yakhyo | MIT |
| `fairface.onnx` | dchen236 | CC-BY-4.0 |
| `fan_68_5.onnx` | FaceFusion | OpenRAIL-M |
| `gfpgan_1.4.onnx` | TencentARC | Apache-2.0 |
| `hyperswap_1a_256.onnx` | FaceFusion | ResearchRAIL |
| `kim_vocal_2.onnx` | KimberleyJensen | Non-Commercial |
| `nsfw_1.onnx` | EraX | Apache-2.0 |
| `nsfw_2.onnx` | Marqo | Apache-2.0 |
| `nsfw_3.onnx` | Freepik | MIT |
| `xseg_1.onnx` | DeepFaceLab | GPL-3.0 |
| `yoloface_8n.onnx` | derronqi | GPL-3.0 |

- HyperSwap 1a มีข้อจำกัด ResearchRAIL ส่วน ArcFace และ Kim Vocal ระบุ Non-Commercial ต้องตรวจสิทธิ์เพิ่มเติมกับเจ้าของก่อนนำไปหารายได้ แม้โหลดเฉพาะบางโมเดลระหว่างประมวลผล
- รักษาข้อกำหนดการให้เครดิตของ FairFace รวมถึงสัญญาอนุญาตและประกาศลิขสิทธิ์เมื่อส่งต่อ ตรวจเงื่อนไข GPL สำหรับ YOLOFace, XSeg, libx264 และ FFmpeg ตามการแจกจ่ายจริง ตัวติดตั้งดึงโมเดลจากต้นทางโดยไม่บรรจุไว้ใน Git
- FFmpeg และ FFprobe บนเครื่องตรวจสอบใช้ GPL v2 หรือใหม่กว่าและ libx264 ตรวจซ้ำบน Pod ด้วย `ffmpeg -L` และ `ffmpeg -buildconf` ตรวจสิทธิบัตร H.264, AAC และตัวถอดรหัสตามประเทศและรูปแบบการส่งมอบด้วย
- CUDA, cuDNN, ไดรเวอร์และไลบรารี NVIDIA อยู่ภายใต้เงื่อนไข [CUDA](https://docs.nvidia.com/cuda/eula/index.html) และ [cuDNN](https://docs.nvidia.com/deeplearning/cudnn/backend/latest/reference/eula.html) แยกจาก ONNX Runtime
- Python 3.12 ใช้ PSF License, Node.js ใช้ MIT พร้อมประกาศของส่วนประกอบย่อย เครื่องมือระบบ Git, Bash, curl, util-linux และ iproute2 ใช้ของระบบปฏิบัติการของ Pod ตรวจเวอร์ชันและไฟล์ลิขสิทธิ์ประจำแพ็กเกจก่อนแจกจ่ายอิมเมจ

## บัญชีแพ็กเกจ

ตารางจัดกลุ่มจาก metadata ของแพ็กเกจและ lockfile ระบุเวอร์ชันที่ตรวจได้ ไม่แทนข้อความสัญญาอนุญาตฉบับเต็ม ไฟล์ไบนารีอาจมีไลบรารีรวมอยู่ด้วย เช่น NumPy, SciPy, OpenCV และ Pillow ให้เก็บ NOTICE และ LICENSE ของแต่ละ wheel ไว้ด้วย ตัวติดตั้งเขียน `/workspace/runpod/hyperswap/licenses.json` จากแพ็กเกจที่ติดตั้งจริงเพื่อเทียบอีกครั้งเมื่อมี Pod

### Python บนเครื่องทดสอบ CPU รวมเครื่องมือ QA และ Bridge

| สิทธิ์ตาม metadata | แพ็กเกจ |
|---|---|
| Apache-2.0 | `aiofiles@24.1.0`, `flatbuffers@26.12.11`, `gradio@5.50.0`, `gradio_client@1.14.0`, `gradio_rangeslider@0.0.8`, `hf-xet@1.8.2`, `huggingface_hub@1.33.0`, `ml_dtypes@0.7.0`, `onnx@1.23.2`, `opencv-python-headless@5.1.0.95`, `opennsfw-onnx@0.1.0`, `opentelemetry-api@1.46.2`, `python-multipart@0.0.37`, `tzdata@2026.6` |
| Apache-2.0 OR BSD-2-Clause | `packaging@26.4` |
| BSD | `semantic-version@2.10.0` |
| BSD License | `Jinja2@3.1.6` |
| BSD-2-Clause | `imageio-ffmpeg@0.6.0`, `Pygments@2.21.0` |
| BSD-3-Clause | `click@8.5.1`, `fsspec@2026.9.0`, `httpcore@1.0.9`, `httpx@0.29.0`, `idna@3.22`, `MarkupSafe@3.0.4`, `protobuf@7.37.1`, `psutil@7.2.2`, `python-dateutil@4.0.0`, `segno@1.6.6`, `starlette@0.52.1`, `starlette@1.11.2`, `uvicorn@0.58.0`, `websockets@15.0.1` |
| BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | `numpy@2.5.5` |
| BSD-3-Clause และเงื่อนไขใน wheel | `pandas@2.3.3`, `scipy@1.18.1` |
| ISC | `shellingham@1.5.4` |
| MIT | `annotated-doc@0.0.7`, `annotated-types@0.8.0`, `anyio@4.16.0`, `ast_serialize@0.13.1`, `brotli@1.2.1`, `fastapi@0.163.2`, `fastapi@0.168.3`, `ffmpy@1.0.0`, `filelock@4.7.0`, `groovy@0.1.2`, `h11@0.16.0`, `iniconfig@2.3.1`, `librt@0.17.0`, `markdown-it-py@4.4.0`, `mdurl@0.1.2`, `mypy@2.5.0`, `mypy_extensions@1.2.0`, `onnxruntime@1.32.0`, `pip@25.0.1`, `pluggy@1.7.0`, `pydantic@2.12.3`, `pydantic@2.14.4`, `pydantic_core@2.41.4`, `pydub@0.25.1`, `pytest@9.2.0`, `pytz@2026.6`, `PyYAML@6.0.5`, `rich@15.0.0`, `ruff@0.17.8`, `safehttpx@0.1.9`, `tomlkit@0.13.3`, `typer@0.29.5`, `typing-inspection@0.4.5` |
| MIT-CMU | `pillow@11.3.0` |
| MPL-2.0 | `certifi@2026.11.20`, `pathspec@1.1.1` |
| MPL-2.0 AND (Apache-2.0 OR MIT) | `orjson@3.13.0` |
| MPL-2.0 AND MIT | `tqdm@4.70.1` |
| PSF-2.0 | `typing_extensions@4.16.0` |

### ส่วนที่เพิ่มหรือเปลี่ยนสำหรับ GPU ตามผล pip dry-run

ONNX Runtime GPU แทนแพ็กเกจ CPU เมื่อเลือก CUDA 12 ยังไม่ได้ติดตั้งยืนยันบน GPU จริง

| สิทธิ์ตาม metadata | แพ็กเกจ |
|---|---|
| BSD | `mpmath@1.3.0`, `sympy@1.14.0` |
| LicenseRef-NVIDIA-Proprietary | `nvidia-cublas-cu12@12.9.3.13`, `nvidia-cuda-nvrtc-cu12@12.9.86`, `nvidia-cuda-runtime-cu12@12.9.79`, `nvidia-cudnn-cu12@9.29.0.40`, `nvidia-cufft-cu12@11.4.1.4`, `nvidia-nvjitlink-cu12@12.9.86` |
| MIT | `onnxruntime-gpu@1.24.4` |
| NVIDIA Proprietary Software | `nvidia-curand-cu12@10.3.10.19` |

### เว็บตาม package-lock.json

| สิทธิ์ตาม metadata | แพ็กเกจ |
|---|---|
| (MIT AND Zlib) | `pako@2.2.0` |
| Apache-2.0 | `jsqr@1.4.0` |
| BSD-3-Clause | `qs@6.16.2` |
| ISC | `inherits@2.0.4`, `pg-int8@1.0.1`, `setprototypeof@1.2.0`, `split2@4.2.0` |
| LGPL-3.0 | `heic-to@1.6.7` |
| MIT | `@types/pako@2.0.4`, `accepts@1.3.8`, `acorn@8.19.0`, `array-flatten@1.1.1`, `body-parser@1.20.9`, `bytes@3.1.2`, `call-bind-apply-helpers@1.0.2`, `call-bound@1.0.4`, `content-disposition@0.5.4`, `content-type@1.0.5`, `cookie-signature@1.0.7`, `cookie@0.7.2`, `debug@2.6.9`, `depd@2.0.0`, `destroy@1.2.0`, `dunder-proto@1.0.1`, `ee-first@1.1.1`, `encodeurl@2.0.3`, `es-define-property@1.0.1`, `es-errors@1.3.0`, `es-object-atoms@1.1.2`, `escape-html@1.0.3`, `etag@1.8.1`, `express@4.22.3`, `fast-png@6.4.0`, `finalhandler@1.3.2`, `forwarded@0.2.0`, `fresh@0.5.2`, `function-bind@1.1.2`, `get-intrinsic@1.3.0`, `get-proto@1.0.1`, `gopd@1.2.0`, `has-symbols@1.1.0`, `hasown@2.0.4`, `http-errors@2.0.1`, `iconv-lite@0.4.24`, `iobuffer@5.4.0`, `ipaddr.js@1.9.1`, `math-intrinsics@1.1.0`, `media-typer@0.3.0`, `merge-descriptors@1.0.3`, `methods@1.1.2`, `mime-db@1.52.0`, `mime-types@2.1.35`, `mime@1.6.0`, `ms@2.0.0`, `ms@2.1.3`, `negotiator@0.6.3`, `object-inspect@1.14.0`, `on-finished@2.4.2`, `parseurl@1.3.3`, `path-to-regexp@0.1.13`, `pg-cloudflare@1.4.1`, `pg-connection-string@2.14.1`, `pg-pool@3.14.0`, `pg-protocol@1.16.1`, `pg-types@2.2.0`, `pg@8.23.1`, `pgpass@1.0.5`, `postgres-array@2.0.0`, `postgres-bytea@1.0.1`, `postgres-date@1.0.7`, `postgres-interval@1.2.0`, `proxy-addr@2.0.8`, `range-parser@1.2.1`, `raw-body@2.5.3`, `safe-buffer@5.2.1`, `safer-buffer@2.1.2`, `send@0.19.2`, `serve-static@1.16.3`, `side-channel-list@1.0.1`, `side-channel-map@1.0.1`, `side-channel-weakmap@1.0.2`, `side-channel@1.1.1`, `statuses@2.0.2`, `toidentifier@1.0.1`, `type-is@1.6.18`, `unpipe@1.0.0`, `utils-merge@1.0.1`, `vary@1.1.2`, `xtend@4.0.2` |
