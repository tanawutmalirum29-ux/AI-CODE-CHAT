FROM nvidia/cuda:12.9.1-cudnn-runtime-ubuntu24.04

ARG FACEFUSION_VERSION=3.9.2
ENV FACEFUSION_VERSION=${FACEFUSION_VERSION}
ENV FACEFUSION_ROOT=/facefusion
ENV PYTHONUNBUFFERED=1
ENV PIP_BREAK_SYSTEM_PACKAGES=1
ENV GRADIO_SERVER_NAME=0.0.0.0

WORKDIR /facefusion
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3.12 python-is-python3 python3-pip git curl ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch ${FACEFUSION_VERSION} https://github.com/facefusion/facefusion.git . \
    && python install.py cuda@12 --skip-conda

COPY requirements.txt /tmp/facefusion-worker-requirements.txt
RUN python -m pip install --no-cache-dir -r /tmp/facefusion-worker-requirements.txt
# Pin the same native-Python store in the standalone image (build context is this directory).
# Keep Git metadata and all unrelated repository files out of the final layer.
ARG STORE_REV=de2a280678469f135861cac3fc57ff9e7d8c208b
RUN git init -q /opt/aicc-store \
    && git -C /opt/aicc-store fetch --depth=1 https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git "$STORE_REV" \
    && git -C /opt/aicc-store checkout "$STORE_REV" -- runpod \
    && rm -rf /opt/aicc-store/.git
COPY cloud_api.py /facefusion/cloud_api.py

EXPOSE 8080
CMD ["python", "-m", "uvicorn", "cloud_api:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1"]
