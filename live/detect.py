"""머리 검출을 맥에서 한 번만 돌려 모든 시청자와 나눈다. **기본은 꺼져 있다**(--detect).

켜면 방문자 기기는 가벼워지지만 맥의 GPU 를 쓴다. 끄면 맥은 영상만 중계하고
검출은 보는 사람의 브라우저가 한다.

모델     YOLO26n + P2 머리(작은 물체용), CrowdHuman 머리 학습 (docs/head.onnx, 브라우저와 같은 파일)
         huggingface.co/wesjos/YOLO26n-Crowdhuman-Head-Detection
         AGPL-3.0 + CC BY-NC-4.0 — **비상업 용도만**
입력     960x544

낮은 점수(KEEP)까지 내보낸다. 사람인지 아닌지는 추적기(docs/tracker.js)가 시간을
보고 정한다.
"""
from __future__ import annotations

import pathlib
import sys
import threading
import time

import numpy as np

MODEL = pathlib.Path(__file__).resolve().parent.parent / "docs" / "head.onnx"
KEEP = 0.08
NMS_IOU = 0.5
MAX_HEADS = 600


def nms(boxes: np.ndarray, scores: np.ndarray, thr: float = NMS_IOU, top: int = MAX_HEADS):
    """(x1,y1,x2,y2) → 남길 번호. 점수 높은 순."""
    order = np.argsort(-scores)[:3000]
    b = boxes[order]
    area = (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
    alive = np.ones(len(b), bool)
    keep = []
    for i in range(len(b)):
        if not alive[i]:
            continue
        keep.append(order[i])
        if len(keep) >= top:
            break
        lt = np.maximum(b[i, :2], b[i + 1:, :2])
        wh = np.clip(np.minimum(b[i, 2:], b[i + 1:, 2:]) - lt, 0, None)
        inter = wh[:, 0] * wh[:, 1]
        alive[i + 1:] &= inter < thr * (area[i] + area[i + 1:] - inter)
    return np.array(keep, int)


class HeadDetector:
    def __init__(self, path: pathlib.Path = MODEL):
        import onnxruntime as ort
        opt = ort.SessionOptions()
        opt.log_severity_level = 3
        ep: list = ["CPUExecutionProvider"]
        if sys.platform == "darwin" and "CoreMLExecutionProvider" in ort.get_available_providers():
            ep.insert(0, ("CoreMLExecutionProvider",
                          {"ModelFormat": "MLProgram", "MLComputeUnits": "CPUAndGPU"}))
        self.sess = ort.InferenceSession(str(path), opt, providers=ep)
        inp = self.sess.get_inputs()[0]
        self.name, (_, _, self.h, self.w) = inp.name, inp.shape
        self.backend = "GPU" if len(ep) > 1 else "CPU"
        self._x = np.full((1, 3, self.h, self.w), 114 / 255, np.float32)
        self.sess.run(None, {self.name: self._x})        # 첫 호출은 컴파일이라 느리다

    def detect(self, frame, keep: float = KEEP) -> list[list[float]]:
        """av.VideoFrame 또는 HxWx3 RGB → [[x, y, w, h, 점수], ...] (원본 좌표)"""
        if hasattr(frame, "reformat"):
            W, H = frame.width, frame.height
            r = min(self.w / W, self.h / H)
            nw, nh = round(W * r), round(H * r)
            rgb = frame.reformat(width=nw, height=nh, format="rgb24").to_ndarray()
        else:
            from PIL import Image
            H, W = frame.shape[:2]
            r = min(self.w / W, self.h / H)
            nw, nh = round(W * r), round(H * r)
            rgb = np.asarray(Image.fromarray(frame).resize((nw, nh), Image.BILINEAR))
        dx, dy = (self.w - nw) // 2, (self.h - nh) // 2
        self._x.fill(114 / 255)
        self._x[0, :, dy:dy + nh, dx:dx + nw] = rgb.transpose(2, 0, 1) * np.float32(1 / 255)
        out = self.sess.run(None, {self.name: self._x})[0][0]      # [5, N] cx cy w h 점수
        s = out[4]
        m = s >= keep
        cx, cy, w, h, s = out[0, m], out[1, m], out[2, m], out[3, m], s[m]
        if not len(s):
            return []
        b = np.stack([cx - w / 2 - dx, cy - h / 2 - dy, cx + w / 2 - dx, cy + h / 2 - dy], 1) / r
        b[:, 0::2] = b[:, 0::2].clip(0, W)
        b[:, 1::2] = b[:, 1::2].clip(0, H)
        k = nms(b, s)
        k = k[(b[k, 2] - b[k, 0] > 2) & (b[k, 3] - b[k, 1] > 2)]
        return [[round(float(x1), 1), round(float(y1), 1), round(float(x2 - x1), 1),
                 round(float(y2 - y1), 1), round(float(c), 3)]
                for (x1, y1, x2, y2), c in zip(b[k], s[k])]


class DetectWorker:
    """가장 최근 화면 한 장만 들고 되는 대로 검출한다. 밀린 화면은 버린다."""

    def __init__(self, publish, detector=None, max_fps: float = 8.0):
        self._publish = publish
        self._det = detector
        self._gap = 1.0 / max_fps
        self._cv = threading.Condition()
        self._job = None
        self._stop = False
        self.ms = 0.0
        self.count = 0
        self.error = None
        threading.Thread(target=self._run, daemon=True).start()

    def offer(self, t: float, frame):
        with self._cv:
            self._job = (t, frame)
            self._cv.notify()

    def stop(self):
        with self._cv:
            self._stop = True
            self._cv.notify()

    def _run(self):
        try:
            det = self._det or HeadDetector()
        except Exception as e:
            self.error = f"검출기를 올리지 못했습니다: {e}"
            print("  " + self.error, file=sys.stderr)
            return
        while True:
            with self._cv:
                self._cv.wait_for(lambda: self._job or self._stop)
                if self._stop:
                    return
                t, frame = self._job
                self._job = None
            t0 = time.perf_counter()
            try:
                d = det.detect(frame)
                self._publish(t, {"w": frame.width, "h": frame.height, "d": d})
                self.count += 1
            except Exception as e:
                self.error = str(e)
            dt = time.perf_counter() - t0
            self.ms = self.ms * 0.9 + dt * 100 if self.ms else dt * 1000
            if dt < self._gap:
                time.sleep(self._gap - dt)
